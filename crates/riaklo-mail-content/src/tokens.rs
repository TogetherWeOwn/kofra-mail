//! Port of `workers/mail-content/src/tokens.ts` minus the HMAC, which stays in the Worker.
//!
//! The signing key never enters this module: the Worker verifies and signs with `crypto.subtle`
//! and keeps `keys.ts` as it is. The module owns the rest: the token structure and size limits,
//! strict canonical unpadded base64url, UTF-8 and JSON decoding of the claims (`JSON.parse`
//! semantics), the claim rules of `validClaims`, the `JSON.stringify` serialisation of minted
//! claims, the domain-separated signing input and the `iat` / `exp` time rule.
//!
//! Every refusal is the same `None` (the TypeScript returns `undefined` or throws one error with
//! no reason), so the order of independent checks is not observable.
//!
//! Tokens and claims carry workspace, mailbox and user ids. Scratch buffers that hold them are
//! zeroed when dropped, and the published result lives in this module's own slot
//! (`rmc_token_result_*`), which is zeroed when the Worker releases it. The module logs nothing and
//! no refusal carries a claim value.

use std::cell::RefCell;
use std::ops::Deref;
use std::sync::atomic::{compiler_fence, Ordering};

use crate::abi;

const MAX_PAYLOAD_UNITS: usize = 4096;
const MAX_ID_UNITS: usize = 256;
const MAC_UNITS: usize = 43;
const MAC_BYTES: usize = 32;
const MAX_KID_UNITS: usize = 32;
/// `MAX_TOKEN_CHARS`: kid, dot, payload, dot, MAC.
const MAX_TOKEN_UNITS: usize = MAX_KID_UNITS + 1 + MAX_PAYLOAD_UNITS + 1 + MAC_UNITS;
const MAX_IMAGE_URL_BYTES: usize = 2048;
const CONTENT_URL_SECONDS: f64 = 300.0;
const IAT_SKEW_SECONDS: f64 = 30.0;
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const DOMAIN: &[u8] = b"kofra-mail-content/v1";
/// The claim names every purpose has, in `COMMON_CLAIMS` order; the purpose's own claim is slot 8.
const COMMON_CLAIMS: [&str; 8] = ["v", "ws", "mb", "msg", "sub", "ep", "iat", "exp"];
const EXTRA_SLOT: usize = 8;

// Scratch buffers --------------------------------------------------------------------------

/// A buffer that is overwritten with zeros when it is dropped (the writes are volatile, so the
/// compiler cannot remove them).
pub struct Scratch<T: Copy + Default>(Vec<T>);

impl<T: Copy + Default> Drop for Scratch<T> {
    fn drop(&mut self) {
        for slot in self.0.iter_mut() {
            // SAFETY: `slot` is a valid, aligned, exclusive reference to an initialised `T`.
            unsafe { std::ptr::write_volatile(slot, T::default()) };
        }
        compiler_fence(Ordering::SeqCst);
    }
}

impl<T: Copy + Default> Deref for Scratch<T> {
    type Target = [T];
    fn deref(&self) -> &[T] {
        &self.0
    }
}

// Purposes ---------------------------------------------------------------------------------

/// `Purpose`; the Worker passes the code (`body` 0, `cid` 1, `att` 2, `img` 3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Purpose {
    Body,
    Cid,
    Att,
    Img,
}

impl Purpose {
    pub fn from_code(code: u32) -> Option<Self> {
        match code {
            0 => Some(Self::Body),
            1 => Some(Self::Cid),
            2 => Some(Self::Att),
            3 => Some(Self::Img),
            _ => None,
        }
    }

    fn name(self) -> &'static [u8] {
        match self {
            Self::Body => b"body",
            Self::Cid => b"cid",
            Self::Att => b"att",
            Self::Img => b"img",
        }
    }

    /// `EXTRA_CLAIM`.
    fn extra(self) -> &'static str {
        match self {
            Self::Body => "ri",
            Self::Cid | Self::Att => "part",
            Self::Img => "u",
        }
    }
}

// Claim rules ------------------------------------------------------------------------------

/// `isId`: non-empty (the pattern has `+`), at most 256 units, no U+0000-U+001F or U+007F unit.
fn is_id(units: &[u16]) -> bool {
    !units.is_empty() && units.len() <= MAX_ID_UNITS && units.iter().all(|&u| u > 0x1f && u != 0x7f)
}

/// `isCount`: `Number.isSafeInteger(value) && value >= 0` (`-0` passes).
fn is_count(value: f64) -> bool {
    value.is_finite() && value.trunc() == value && value.abs() <= MAX_SAFE_INTEGER && value >= 0.0
}

/// UTF-8 length as `TextEncoder` counts it: a lone surrogate is U+FFFD, three bytes.
fn encoded_len(units: &[u16]) -> usize {
    char::decode_utf16(units.iter().copied()).fold(0usize, |total, unit| {
        total.saturating_add(unit.map_or(3, char::len_utf8))
    })
}

/// `isImageUrl` rule of `validClaims` for `u`: non-empty and at most 2,048 UTF-8 bytes.
fn is_image_url(units: &[u16]) -> bool {
    !units.is_empty() && encoded_len(units) <= MAX_IMAGE_URL_BYTES
}

/// Step 3: `iat - 30 <= now < exp`, and `0 < exp - iat <= 300`. Plain IEEE-754 doubles, as in
/// JavaScript, so a NaN `now` is never in time.
pub fn in_time(iat: f64, exp: f64, now: f64) -> bool {
    iat - IAT_SKEW_SECONDS <= now && now < exp && exp > iat && exp - iat <= CONTENT_URL_SECONDS
}

// Base64url --------------------------------------------------------------------------------

fn sextet(unit: u16) -> Option<u32> {
    match u8::try_from(unit).ok()? {
        c @ b'A'..=b'Z' => Some(u32::from(c - b'A')),
        c @ b'a'..=b'z' => Some(u32::from(c - b'a') + 26),
        c @ b'0'..=b'9' => Some(u32::from(c - b'0') + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

/// `decode`: strict unpadded base64url. Only the canonical spelling of a non-empty byte string
/// decodes (no padding, no leftover bits set, length not 1 mod 4).
fn decode_base64url(text: &[u16]) -> Option<Scratch<u8>> {
    if text.is_empty() || text.len() % 4 == 1 {
        return None;
    }
    let mut out = Scratch(Vec::with_capacity(text.len() / 4 * 3 + 3));
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for &unit in text {
        acc = (acc << 6) | sextet(unit)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.0.push(u8::try_from((acc >> bits) & 0xff).ok()?);
            acc &= (1 << bits) - 1;
        }
    }
    // The bits that do not fill a byte must be zero, or the text is not the canonical encoding.
    (acc == 0).then_some(out)
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// `encode`: unpadded base64url.
fn encode_base64url(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() / 3 * 4 + 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).map_or(0, |&b| u32::from(b));
        let b2 = chunk.get(2).map_or(0, |&b| u32::from(b));
        let word = (b0 << 16) | (b1 << 8) | b2;
        let take = chunk.len() + 1;
        for i in 0..take {
            let index = (word >> (18 - 6 * i)) & 0x3f;
            out.push(ALPHABET.get(index as usize).copied().unwrap_or(b'A'));
        }
    }
    out
}

// JSON.parse -------------------------------------------------------------------------------

enum Value {
    Num(f64),
    Str(Scratch<u16>),
    Bool,
    /// `null`, an array or an object: none of them is a valid claim, but a later duplicate key
    /// can replace it, so it must still parse.
    Other,
}

/// A strict RFC 8259 reader over text that is already valid UTF-8, matching V8's `JSON.parse`:
/// only space, tab, line feed and carriage return are whitespace (so a byte order mark is a
/// syntax error), no trailing commas, no leading zeros, no raw control characters in strings.
/// Nesting is walked with an explicit stack, so depth costs heap, never call stack.
struct Json<'a> {
    text: &'a str,
    bytes: &'a [u8],
    at: usize,
}

impl Json<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, expected: u8) -> Option<()> {
        if self.peek()? == expected {
            self.at += 1;
            Some(())
        } else {
            None
        }
    }

    fn literal(&mut self, word: &[u8]) -> Option<()> {
        let end = self.at.checked_add(word.len())?;
        if self.bytes.get(self.at..end)? == word {
            self.at = end;
            Some(())
        } else {
            None
        }
    }

    fn hex4(&mut self) -> Option<u16> {
        let end = self.at.checked_add(4)?;
        let mut value: u16 = 0;
        for &digit in self.bytes.get(self.at..end)? {
            let nibble = char::from(digit).to_digit(16)?;
            value = (value << 4) | u16::try_from(nibble).ok()?;
        }
        self.at = end;
        Some(value)
    }

    /// A string, as UTF-16 code units (a `\ud800` escape is one lone unit, as in JavaScript).
    fn string(&mut self) -> Option<Scratch<u16>> {
        self.eat(b'"')?;
        let mut out = Scratch(Vec::new());
        loop {
            let byte = self.peek()?;
            match byte {
                b'"' => {
                    self.at += 1;
                    return Some(out);
                }
                b'\\' => {
                    self.at += 1;
                    let escape = self.peek()?;
                    self.at += 1;
                    let unit = match escape {
                        b'"' => 0x22,
                        b'\\' => 0x5c,
                        b'/' => 0x2f,
                        b'b' => 0x08,
                        b'f' => 0x0c,
                        b'n' => 0x0a,
                        b'r' => 0x0d,
                        b't' => 0x09,
                        b'u' => self.hex4()?,
                        _ => return None,
                    };
                    out.0.push(unit);
                }
                0x00..=0x1f => return None,
                0x20..=0x7f => {
                    out.0.push(u16::from(byte));
                    self.at += 1;
                }
                _ => {
                    let c = self.text.get(self.at..)?.chars().next()?;
                    self.at += c.len_utf8();
                    let mut buf = [0u16; 2];
                    out.0.extend_from_slice(c.encode_utf16(&mut buf));
                }
            }
        }
    }

    /// `-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?`, converted to the nearest double.
    fn number(&mut self) -> Option<f64> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        match self.peek()? {
            b'0' => self.at += 1,
            b'1'..=b'9' => self.digits(),
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.at += 1;
            self.some_digits()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            self.some_digits()?;
        }
        self.text.get(start..self.at)?.parse::<f64>().ok()
    }

    fn digits(&mut self) {
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
    }

    fn some_digits(&mut self) -> Option<()> {
        if !matches!(self.peek(), Some(b'0'..=b'9')) {
            return None;
        }
        self.digits();
        Some(())
    }

    /// An object member's key and colon.
    fn member_key(&mut self) -> Option<()> {
        self.string()?;
        self.skip_ws();
        self.eat(b':')
    }

    fn value(&mut self) -> Option<Value> {
        match self.peek()? {
            b'"' => Some(Value::Str(self.string()?)),
            b'-' | b'0'..=b'9' => Some(Value::Num(self.number()?)),
            b't' => self.literal(b"true").map(|()| Value::Bool),
            b'f' => self.literal(b"false").map(|()| Value::Bool),
            b'n' => self.literal(b"null").map(|()| Value::Other),
            b'{' | b'[' => self.skip_container().map(|()| Value::Other),
            _ => None,
        }
    }

    /// Checks one array or object (at the opening bracket) and everything inside it.
    fn skip_container(&mut self) -> Option<()> {
        let mut open: Vec<u8> = Vec::new();
        loop {
            // A value starts here.
            self.skip_ws();
            match self.peek()? {
                b'{' => {
                    self.at += 1;
                    self.skip_ws();
                    if self.peek()? == b'}' {
                        self.at += 1;
                    } else {
                        open.push(b'{');
                        self.member_key()?;
                        continue;
                    }
                }
                b'[' => {
                    self.at += 1;
                    self.skip_ws();
                    if self.peek()? == b']' {
                        self.at += 1;
                    } else {
                        open.push(b'[');
                        continue;
                    }
                }
                b'"' => {
                    self.string()?;
                }
                b'-' | b'0'..=b'9' => {
                    self.number()?;
                }
                b't' => self.literal(b"true")?,
                b'f' => self.literal(b"false")?,
                b'n' => self.literal(b"null")?,
                _ => return None,
            }
            // A value is complete: close what it ends, or move on to the next element.
            loop {
                let Some(&top) = open.last() else {
                    return Some(());
                };
                self.skip_ws();
                let next = self.peek()?;
                if next == b',' {
                    self.at += 1;
                    self.skip_ws();
                    if top == b'{' {
                        self.member_key()?;
                    }
                    break;
                }
                if (top == b'{' && next == b'}') || (top == b'[' && next == b']') {
                    self.at += 1;
                    open.pop();
                    continue;
                }
                return None;
            }
        }
    }
}

/// The slot of a claim name for this purpose, or `None` for a name `validClaims` refuses.
fn slot_index(purpose: Purpose, key: &[u16]) -> Option<usize> {
    let is = |name: &str| {
        name.len() == key.len() && name.bytes().zip(key).all(|(b, &u)| u16::from(b) == u)
    };
    COMMON_CLAIMS
        .iter()
        .position(|name| is(name))
        .or_else(|| is(purpose.extra()).then_some(EXTRA_SLOT))
}

/// Parses `text` as `JSON.parse` would and applies `validClaims` for `purpose`: a plain object
/// with exactly the nine claims (the last of any duplicate key wins), each with its type and bound.
fn claims_valid(purpose: Purpose, text: &str) -> bool {
    parse_claims(purpose, text).is_some()
}

fn parse_claims(purpose: Purpose, text: &str) -> Option<()> {
    let mut json = Json {
        text,
        bytes: text.as_bytes(),
        at: 0,
    };
    let mut slots: [Option<Value>; 9] = std::array::from_fn(|_| None);
    json.skip_ws();
    json.eat(b'{')?;
    json.skip_ws();
    if json.peek()? == b'}' {
        json.at += 1;
    } else {
        loop {
            json.skip_ws();
            let key = json.string()?;
            json.skip_ws();
            json.eat(b':')?;
            json.skip_ws();
            let value = json.value()?;
            // A name outside the claim set makes `Object.keys` differ from it: refused either way.
            *slots.get_mut(slot_index(purpose, &key)?)? = Some(value);
            json.skip_ws();
            match json.peek()? {
                b',' => json.at += 1,
                b'}' => {
                    json.at += 1;
                    break;
                }
                _ => return None,
            }
        }
    }
    json.skip_ws();
    if json.at != json.bytes.len() {
        return None;
    }
    let [v, ws, mb, msg, sub, ep, iat, exp, extra] = slots;
    let count = |slot: &Option<Value>| matches!(slot, Some(Value::Num(n)) if is_count(*n));
    let id = |slot: &Option<Value>| matches!(slot, Some(Value::Str(s)) if is_id(s));
    let common = matches!(v, Some(Value::Num(n)) if n == 1.0)
        && id(&ws)
        && id(&mb)
        && id(&msg)
        && id(&sub)
        && count(&ep)
        && count(&iat)
        && count(&exp);
    let own = match purpose {
        Purpose::Body => matches!(extra, Some(Value::Bool)),
        Purpose::Cid | Purpose::Att => count(&extra),
        Purpose::Img => matches!(&extra, Some(Value::Str(s)) if is_image_url(s)),
    };
    (common && own).then_some(())
}

// Verify: steps 1 of docs/content-origin.md 2.3 ----------------------------------------------

/// What `checkToken` needs from a well-formed token before it asks `crypto.subtle`.
pub struct ParsedToken {
    kid: Vec<u16>,
    text: Scratch<u16>,
    signed: Scratch<u8>,
    mac: Scratch<u8>,
}

fn is_kid(kid: &[u16]) -> bool {
    !kid.is_empty() && kid.len() <= MAX_KID_UNITS && kid.iter().all(|&u| sextet(u).is_some())
}

/// Every format check of step 1 that needs no key: size, three parts, kid pattern, payload and MAC
/// lengths, strict base64url, MAC byte length, UTF-8 (a byte order mark is kept, so it later fails
/// as JSON), JSON and the claim rules for `purpose`.
pub fn parse_token(purpose: Purpose, token: &[u16]) -> Option<ParsedToken> {
    if token.len() > MAX_TOKEN_UNITS {
        return None;
    }
    let mut parts = token.split(|&unit| unit == u16::from(b'.'));
    let (kid, payload, mac) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some()
        || !is_kid(kid)
        || payload.len() > MAX_PAYLOAD_UNITS
        || mac.len() != MAC_UNITS
    {
        return None;
    }
    let payload_bytes = decode_base64url(payload)?;
    let mac_bytes = decode_base64url(mac)?;
    if mac_bytes.len() != MAC_BYTES {
        return None;
    }
    let text = std::str::from_utf8(&payload_bytes).ok()?;
    if !claims_valid(purpose, text) {
        return None;
    }
    let mut utf16 = Scratch(Vec::with_capacity(text.len()));
    utf16.0.extend(text.encode_utf16());
    Some(ParsedToken {
        kid: kid.to_vec(),
        text: utf16,
        signed: signing_input(purpose, payload)?,
        mac: mac_bytes,
    })
}

/// `signed`: `"kofra-mail-content/v1\n" + purpose + "\n" + payload` as bytes. The payload is
/// base64url text, so every unit is one ASCII byte.
fn signing_input(purpose: Purpose, payload: &[u16]) -> Option<Scratch<u8>> {
    let mut bytes = Scratch(Vec::with_capacity(DOMAIN.len() + 8 + payload.len()));
    bytes.0.extend_from_slice(DOMAIN);
    bytes.0.push(b'\n');
    bytes.0.extend_from_slice(purpose.name());
    bytes.0.push(b'\n');
    for &unit in payload {
        bytes.0.push(u8::try_from(unit).ok()?);
    }
    Some(bytes)
}

// Mint -------------------------------------------------------------------------------------

/// The values `sign` hands over after its own JavaScript-side handling: the type checks are done,
/// the ranges are not.
pub struct MintInput<'a> {
    pub purpose: Purpose,
    pub ws: &'a [u16],
    pub mb: &'a [u16],
    pub msg: &'a [u16],
    pub sub: &'a [u16],
    /// `u`, for an `img` token.
    pub url: &'a [u16],
    /// `ri`, for a `body` token.
    pub ri: bool,
    /// `part`, for a `cid` or `att` token.
    pub part: f64,
    pub ep: f64,
    pub iat: f64,
    pub exp: f64,
    pub now: f64,
    /// The latest `iat` this signer may issue: `floor(now)`, or infinity for a derived token.
    pub latest_iat: f64,
}

/// A minted payload and its signing input.
pub struct Minted {
    payload: Scratch<u8>,
    signed: Scratch<u8>,
}

/// `JSON.stringify` of a string (well-formed: a lone surrogate is a lower-case `\udXXX` escape).
fn push_json_string(out: &mut Vec<u8>, units: &[u16]) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'"');
    for unit in char::decode_utf16(units.iter().copied()) {
        match unit {
            Ok('"') => out.extend_from_slice(b"\\\""),
            Ok('\\') => out.extend_from_slice(b"\\\\"),
            Ok('\u{8}') => out.extend_from_slice(b"\\b"),
            Ok('\u{c}') => out.extend_from_slice(b"\\f"),
            Ok('\n') => out.extend_from_slice(b"\\n"),
            Ok('\r') => out.extend_from_slice(b"\\r"),
            Ok('\t') => out.extend_from_slice(b"\\t"),
            Ok(c) if u32::from(c) < 0x20 => {
                let n = usize::try_from(u32::from(c)).unwrap_or(0);
                out.extend_from_slice(b"\\u00");
                out.push(HEX.get(n >> 4).copied().unwrap_or(b'0'));
                out.push(HEX.get(n & 15).copied().unwrap_or(b'0'));
            }
            Ok(c) => {
                let mut buf = [0u8; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
            Err(lone) => {
                let n = lone.unpaired_surrogate();
                out.extend_from_slice(b"\\u");
                for shift in [12, 8, 4, 0] {
                    out.push(
                        HEX.get(usize::from((n >> shift) & 15))
                            .copied()
                            .unwrap_or(b'0'),
                    );
                }
            }
        }
    }
    out.push(b'"');
}

/// A claim number the rules above accept (a safe integer, `-0` included), as `JSON.stringify`
/// prints it: plain decimal.
fn push_count(out: &mut Vec<u8>, value: f64) {
    // Truncation is exact: the value is a non-negative safe integer.
    let mut n = value as u64;
    let mut digits = [0u8; 20];
    let mut at = digits.len();
    loop {
        at -= 1;
        digits[at] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    out.extend_from_slice(&digits[at..]);
}

/// `sign`'s validation, serialisation and encoding: refuses anything the verifier would refuse at
/// `now`, or an `iat` after `latest_iat`, or a payload over 4,096 characters.
pub fn mint(input: &MintInput) -> Option<Minted> {
    let extra_valid = match input.purpose {
        Purpose::Body => true,
        Purpose::Cid | Purpose::Att => is_count(input.part),
        Purpose::Img => is_image_url(input.url),
    };
    if !input.now.is_finite()
        || !(is_id(input.ws) && is_id(input.mb) && is_id(input.msg) && is_id(input.sub))
        || !(is_count(input.ep) && is_count(input.iat) && is_count(input.exp))
        || !extra_valid
        || !in_time(input.iat, input.exp, input.now)
        || !matches!(
            input.iat.partial_cmp(&input.latest_iat),
            Some(std::cmp::Ordering::Less | std::cmp::Ordering::Equal)
        )
    {
        return None;
    }
    // At most six bytes per unit (a control character or a lone surrogate escape).
    let units = [input.ws, input.mb, input.msg, input.sub, input.url]
        .iter()
        .map(|s| s.len())
        .sum::<usize>();
    let mut json = Scratch(Vec::with_capacity(units.checked_mul(6)?.checked_add(160)?));
    json.0.extend_from_slice(br#"{"v":1,"ws":"#);
    push_json_string(&mut json.0, input.ws);
    json.0.extend_from_slice(br#","mb":"#);
    push_json_string(&mut json.0, input.mb);
    json.0.extend_from_slice(br#","msg":"#);
    push_json_string(&mut json.0, input.msg);
    match input.purpose {
        Purpose::Body => json.0.extend_from_slice(if input.ri {
            br#","ri":true"#
        } else {
            br#","ri":false"#
        }),
        Purpose::Cid | Purpose::Att => {
            json.0.extend_from_slice(br#","part":"#);
            push_count(&mut json.0, input.part);
        }
        Purpose::Img => {
            json.0.extend_from_slice(br#","u":"#);
            push_json_string(&mut json.0, input.url);
        }
    }
    json.0.extend_from_slice(br#","sub":"#);
    push_json_string(&mut json.0, input.sub);
    json.0.extend_from_slice(br#","ep":"#);
    push_count(&mut json.0, input.ep);
    json.0.extend_from_slice(br#","iat":"#);
    push_count(&mut json.0, input.iat);
    json.0.extend_from_slice(br#","exp":"#);
    push_count(&mut json.0, input.exp);
    json.0.push(b'}');
    let payload = Scratch(encode_base64url(&json));
    if payload.len() > MAX_PAYLOAD_UNITS {
        return None;
    }
    let mut signed = Scratch(Vec::with_capacity(DOMAIN.len() + 8 + payload.len()));
    signed.0.extend_from_slice(DOMAIN);
    signed.0.push(b'\n');
    signed.0.extend_from_slice(input.purpose.name());
    signed.0.push(b'\n');
    signed.0.extend_from_slice(&payload);
    Some(Minted { payload, signed })
}

// Result slot and exports ------------------------------------------------------------------

thread_local! {
    /// The last result. It is this module's own slot, not `abi::publish`, so releasing it can
    /// zero it: the result carries ids and claims.
    static RESULT: RefCell<Scratch<u16>> = const { RefCell::new(Scratch(Vec::new())) };
}

fn set_result(result: Vec<u16>) {
    // Assigning drops (and zeroes) the previous result.
    RESULT.with(|slot| *slot.borrow_mut() = Scratch(result));
}

fn widen(bytes: &[u8]) -> Scratch<u16> {
    let mut wide = Scratch(Vec::with_capacity(bytes.len()));
    wide.0.extend(bytes.iter().map(|&b| u16::from(b)));
    wide
}

/// Where the last token result starts.
#[no_mangle]
pub extern "C" fn rmc_token_result_ptr() -> *const u16 {
    RESULT.with(|slot| slot.borrow().as_ptr())
}

/// How many UTF-16 code units the last token result has.
#[no_mangle]
pub extern "C" fn rmc_token_result_len() -> usize {
    RESULT.with(|slot| slot.borrow().len())
}

/// Zeroes and drops the last token result.
#[no_mangle]
pub extern "C" fn rmc_token_release() {
    set_result(Vec::new());
}

/// Step 1 of verification for the token at `ptr` (`units` code units) on the `purpose` path. On
/// success it returns 1 and the result holds four fields (see [`abi::pack`]): the kid, the payload
/// text, the signed bytes and the 32 MAC bytes, the byte fields one byte per code unit. Any
/// refusal returns 0 and an empty result.
///
/// # Safety
/// `ptr` must come from `rmc_alloc(units)` (or be null with `units == 0`) and hold `units`
/// initialised code units.
#[no_mangle]
pub unsafe extern "C" fn rmc_token_parse(ptr: *const u16, units: usize, purpose: u32) -> u32 {
    set_result(Vec::new());
    // SAFETY: the caller upholds the contract above.
    let token = unsafe { abi::input(ptr, units) };
    let Some(parsed) = Purpose::from_code(purpose).and_then(|purpose| parse_token(purpose, token))
    else {
        return 0;
    };
    let signed = widen(&parsed.signed);
    let mac = widen(&parsed.mac);
    let packed = abi::pack(&[&parsed.kid, &parsed.text, &signed, &mac]);
    set_result(packed);
    1
}

/// Step 3: 1 when `iat - 30 <= now < exp` and `0 < exp - iat <= 300`, else 0.
#[no_mangle]
pub extern "C" fn rmc_token_in_time(iat: f64, exp: f64, now: f64) -> u32 {
    u32::from(in_time(iat, exp, now))
}

/// Mints claims. `ptr` holds five fields (see [`abi::pack`]): `ws`, `mb`, `msg`, `sub`, `u`
/// (empty unless `img`). `ri` is 0 or 1 for `body`; `part` is the number for `cid` and `att`.
/// On success it returns 1 and the result holds two fields: the payload (base64url of the
/// compact JSON claims) and the signing bytes, one byte per code unit. A refusal returns 0.
///
/// # Safety
/// `ptr` must come from `rmc_alloc(units)` (or be null with `units == 0`) and hold `units`
/// initialised code units.
#[no_mangle]
#[allow(clippy::too_many_arguments)] // numbers cross as wasm f64 parameters, which keeps them exact
pub unsafe extern "C" fn rmc_token_mint(
    ptr: *const u16,
    units: usize,
    purpose: u32,
    ri: u32,
    ep: f64,
    iat: f64,
    exp: f64,
    part: f64,
    now: f64,
    latest_iat: f64,
) -> u32 {
    set_result(Vec::new());
    // SAFETY: the caller upholds the contract above.
    let framed = unsafe { abi::input(ptr, units) };
    let Some(purpose) = Purpose::from_code(purpose) else {
        return 0;
    };
    let Some(fields) = abi::unpack(framed) else {
        return 0;
    };
    let [ws, mb, msg, sub, url] = fields[..] else {
        return 0;
    };
    let input = MintInput {
        purpose,
        ws,
        mb,
        msg,
        sub,
        url,
        ri: ri == 1,
        part,
        ep,
        iat,
        exp,
        now,
        latest_iat,
    };
    if purpose == Purpose::Body && ri > 1 {
        return 0;
    }
    let Some(minted) = mint(&input) else {
        return 0;
    };
    let payload = widen(&minted.payload);
    let signed = widen(&minted.signed);
    set_result(abi::pack(&[&payload, &signed]));
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn units(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn b64(bytes: &[u8]) -> String {
        String::from_utf8(encode_base64url(bytes)).unwrap()
    }

    const NOW: f64 = 1_800_000_000.0;

    fn input<'a>(purpose: Purpose, ids: &'a [Vec<u16>; 5]) -> MintInput<'a> {
        MintInput {
            purpose,
            ws: &ids[0],
            mb: &ids[1],
            msg: &ids[2],
            sub: &ids[3],
            url: &ids[4],
            ri: true,
            part: 2.0,
            ep: 1.0,
            iat: NOW,
            exp: NOW + 300.0,
            now: NOW,
            latest_iat: NOW,
        }
    }

    fn ids() -> [Vec<u16>; 5] {
        [
            units("ws-1"),
            units("mb-1"),
            units("msg-1"),
            units("usr-1"),
            units("https://sender.example/a.png"),
        ]
    }

    fn token_for(payload: &str) -> Vec<u16> {
        units(&format!(
            "k1.{}.{}",
            b64(payload.as_bytes()),
            "A".repeat(42) + "A"
        ))
    }

    #[test]
    fn base64url_is_strict_and_canonical() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg");
        assert_eq!(b64(b"fo"), "Zm8");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(&[0xfb, 0xff]), "-_8");
        assert_eq!(&*decode_base64url(&units("Zg")).unwrap(), b"f");
        assert!(
            decode_base64url(&units("Zh")).is_none(),
            "non-zero leftover bits"
        );
        assert!(decode_base64url(&units("Zg==")).is_none(), "padding");
        assert!(decode_base64url(&units("Z")).is_none());
        assert!(decode_base64url(&units("")).is_none());
        assert!(decode_base64url(&units("Zm9v+")).is_none());
        assert!(
            decode_base64url(&[0x5a, 0x100]).is_none(),
            "a unit above 0xff is not an alphabet byte"
        );
        assert!(decode_base64url(&units("Zm9v\n")).is_none());
    }

    #[test]
    fn mint_matches_json_stringify() {
        let ids = ids();
        let minted = mint(&input(Purpose::Body, &ids)).unwrap();
        let json = r#"{"v":1,"ws":"ws-1","mb":"mb-1","msg":"msg-1","ri":true,"sub":"usr-1","ep":1,"iat":1800000000,"exp":1800000300}"#;
        assert_eq!(&*minted.payload, b64(json.as_bytes()).as_bytes());
        let mut expected = b"kofra-mail-content/v1\nbody\n".to_vec();
        expected.extend_from_slice(&minted.payload);
        assert_eq!(&*minted.signed, &expected[..]);
        let cid = mint(&input(Purpose::Cid, &ids)).unwrap();
        let json = r#"{"v":1,"ws":"ws-1","mb":"mb-1","msg":"msg-1","part":2,"sub":"usr-1","ep":1,"iat":1800000000,"exp":1800000300}"#;
        assert_eq!(&*cid.payload, b64(json.as_bytes()).as_bytes());
    }

    #[test]
    fn mint_escapes_like_json_stringify() {
        let mut ids = ids();
        ids[4] = vec![
            0x22, 0x5c, 0x7f, 0x2028, 0xd800, 0x61, 0xdc00, 0xd83d, 0xde00, 0xd83d, 0x62,
        ];
        let minted = mint(&input(Purpose::Img, &ids)).unwrap();
        let json = "{\"v\":1,\"ws\":\"ws-1\",\"mb\":\"mb-1\",\"msg\":\"msg-1\",\"u\":\"\\\"\\\\\u{7f}\u{2028}\\ud800a\\udc00\u{1f600}\\ud83db\",\"sub\":\"usr-1\",\"ep\":1,\"iat\":1800000000,\"exp\":1800000300}";
        assert_eq!(&*minted.payload, b64(json.as_bytes()).as_bytes());
    }

    #[test]
    fn mint_enforces_the_rules() {
        let ids = ids();
        assert!(mint(&input(Purpose::Body, &ids)).is_some());
        let mut bad = input(Purpose::Body, &ids);
        bad.exp = NOW + 301.0;
        assert!(mint(&bad).is_none());
        bad.exp = NOW + 300.0;
        bad.iat = NOW + 1.0;
        bad.exp = NOW + 301.0;
        assert!(mint(&bad).is_none(), "iat after latest_iat");
        bad.latest_iat = f64::INFINITY;
        assert!(mint(&bad).is_some());
        let mut bad = input(Purpose::Body, &ids);
        bad.now = f64::NAN;
        assert!(mint(&bad).is_none());
        let mut bad = input(Purpose::Body, &ids);
        bad.ep = 9_007_199_254_740_992.0;
        assert!(mint(&bad).is_none());
        bad.ep = -0.0;
        assert!(mint(&bad).is_some());
        let mut long = ids.clone();
        long[0] = vec![0x61; 257];
        assert!(mint(&input(Purpose::Body, &long)).is_none());
        long[0] = vec![0x61; 256];
        assert!(mint(&input(Purpose::Body, &long)).is_some());
        let mut urls = ids.clone();
        urls[4] = vec![0xe9; 1025];
        assert!(mint(&input(Purpose::Img, &urls)).is_none(), "2050 bytes");
        urls[4] = vec![0xe9; 1024];
        assert!(mint(&input(Purpose::Img, &urls)).is_some(), "2048 bytes");
        urls[4] = vec![0xd800; 700];
        assert!(
            mint(&input(Purpose::Img, &urls)).is_none(),
            "2100 bytes, and the escapes alone pass 4096 characters"
        );
        urls[4] = Vec::new();
        assert!(mint(&input(Purpose::Img, &urls)).is_none());
    }

    #[test]
    fn a_minted_token_parses() {
        let ids = ids();
        for purpose in [Purpose::Body, Purpose::Cid, Purpose::Att, Purpose::Img] {
            let minted = mint(&input(purpose, &ids)).unwrap();
            let token = units(&format!(
                "k1.{}.{}",
                String::from_utf8_lossy(&minted.payload),
                "A".repeat(43)
            ));
            let parsed = parse_token(purpose, &token).unwrap();
            assert_eq!(parsed.kid, units("k1"));
            assert_eq!(&*parsed.signed, &*minted.signed);
            assert_eq!(&*parsed.mac, &[0u8; 32][..]);
            assert_eq!(
                String::from_utf16(&parsed.text).unwrap().len(),
                decode_base64url(&units(&String::from_utf8_lossy(&minted.payload)))
                    .unwrap()
                    .len()
            );
        }
        let body = mint(&input(Purpose::Body, &ids)).unwrap();
        let token = units(&format!(
            "k1.{}.{}",
            String::from_utf8_lossy(&body.payload),
            "A".repeat(43)
        ));
        assert!(
            parse_token(Purpose::Cid, &token).is_none(),
            "a body payload is not a cid payload"
        );
    }

    const BODY: &str =
        r#"{"v":1,"ws":"w","mb":"m","msg":"g","ri":false,"sub":"s","ep":0,"iat":5,"exp":6}"#;

    fn accepts(purpose: Purpose, json: &str) -> bool {
        parse_token(purpose, &token_for(json)).is_some()
    }

    #[test]
    fn json_follows_json_parse() {
        assert!(accepts(Purpose::Body, BODY));
        assert!(accepts(Purpose::Body, &format!(" \t\r\n{BODY}\n ")));
        // Duplicate keys: the last wins.
        assert!(accepts(
            Purpose::Body,
            r#"{"v":2,"v":1,"ws":"w","mb":"m","msg":"g","ri":false,"sub":"s","ep":0,"iat":5,"exp":6}"#
        ));
        assert!(!accepts(
            Purpose::Body,
            r#"{"v":1,"v":2,"ws":"w","mb":"m","msg":"g","ri":false,"sub":"s","ep":0,"iat":5,"exp":6}"#
        ));
        assert!(accepts(
            Purpose::Body,
            r#"{"v":[1,{"a":[]}],"v":1,"ws":"w","mb":"m","msg":"g","ri":false,"sub":"s","ep":0,"iat":5,"exp":6}"#
        ));
        // Numbers in other spellings.
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""v":1"#, r#""v":1.0"#)
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""v":1"#, r#""v":1e0"#)
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""v":1"#, r#""v":10E-1"#)
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":-0"#)
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":1e2"#)
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":9007199254740991"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":9007199254740992"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":9007199254740993"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":1e400"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":-1"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":1.5"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":01"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":1."#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":+1"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, r#""ep":"0""#)
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""ep":0"#, &format!(r#""ep":0e{}"#, "9".repeat(40)))
        ));
        // Syntax errors.
        assert!(!accepts(Purpose::Body, &format!("\u{feff}{BODY}")));
        assert!(!accepts(Purpose::Body, &format!("{BODY}x")));
        assert!(!accepts(Purpose::Body, &format!("{BODY}\u{0}")));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""exp":6}"#, r#""exp":6,}"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""exp":6}"#, r#""exp":6/**/}"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, "\"ws\":\"w\u{1}\"")
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, r#""ws":"w\x""#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, r#""ws":"\u00zz""#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, r#""ws":'w'"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ri":false"#, r#""ri":False"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ri":false"#, r#""ri":nul"#)
        ));
        assert!(!accepts(Purpose::Body, ""));
        assert!(!accepts(Purpose::Body, "{}"));
        assert!(!accepts(Purpose::Body, "[]"));
        // Escapes.
        assert!(accepts(Purpose::Body, BODY));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, r#""ws":"\ud800""#)
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, r#""ws":"\/\"\\""#)
        ));
        assert!(
            !accepts(
                Purpose::Body,
                &BODY.replace(r#""ws":"w""#, r#""ws":"\u0000""#)
            ),
            "control in an id"
        );
        assert!(
            !accepts(
                Purpose::Body,
                &BODY.replace(r#""ws":"w""#, r#""ws":"\u007f""#)
            ),
            "DEL in an id"
        );
        assert!(
            !accepts(Purpose::Body, &BODY.replace(r#""ws":"w""#, r#""ws":"""#)),
            "empty id"
        );
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, "\"ws\":\"\u{2028}\u{a0}\u{1f600}\"")
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ws":"w""#, &format!("\"ws\":\"{}\"", "a".repeat(257)))
        ));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(
                r#""ws":"w""#,
                &format!("\"ws\":\"{}\"", "\u{1f600}".repeat(128))
            )
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(
                r#""ws":"w""#,
                &format!("\"ws\":\"{}\"", "\u{1f600}".repeat(129))
            )
        ));
        // Keys.
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""sub":"s""#, r#""sub":"s","extra":1"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ri":false"#, r#""part":1"#)
        ));
        assert!(!accepts(Purpose::Body, &BODY.replace(r#""ri":false,"#, "")));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ri":false"#, r#""__proto__":{}"#)
        ));
        // Nesting is walked iteratively and bounded by the payload size.
        let deep = format!("{}1{}", "[".repeat(1400), "]".repeat(1400));
        assert!(accepts(
            Purpose::Body,
            &BODY.replace(r#""v":1"#, &format!(r#""v":{deep},"v":1"#))
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""v":1"#, &format!(r#""v":{deep},"v":2"#))
        ));
        let unbalanced = format!("{}1{}", "[".repeat(1400), "]".repeat(1399));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""v":1"#, &format!(r#""v":{unbalanced},"v":1"#))
        ));
    }

    #[test]
    fn claim_shapes_by_purpose() {
        let part = BODY.replace(r#""ri":false"#, r#""part":3"#);
        assert!(accepts(Purpose::Cid, &part));
        assert!(accepts(Purpose::Att, &part));
        assert!(!accepts(Purpose::Body, &part));
        let img = BODY.replace(r#""ri":false"#, r#""u":"https://a.example/""#);
        assert!(accepts(Purpose::Img, &img));
        assert!(!accepts(
            Purpose::Img,
            &BODY.replace(r#""ri":false"#, r#""u":"""#)
        ));
        assert!(!accepts(
            Purpose::Img,
            &BODY.replace(r#""ri":false"#, r#""u":1"#)
        ));
        assert!(!accepts(
            Purpose::Body,
            &BODY.replace(r#""ri":false"#, r#""ri":0"#)
        ));
    }

    #[test]
    fn token_structure_is_enforced() {
        let mac = "A".repeat(43);
        let payload = b64(BODY.as_bytes());
        let good = format!("k1.{payload}.{mac}");
        assert!(parse_token(Purpose::Body, &units(&good)).is_some());
        for bad in [
            format!("k1.{payload}.{mac}.x"),
            format!("k1.{payload}"),
            format!(".{payload}.{mac}"),
            format!("k 1.{payload}.{mac}"),
            format!("{}.{payload}.{mac}", "k".repeat(33)),
            format!("k1.{payload}.{}", "A".repeat(42)),
            format!("k1.{payload}.{}B", "A".repeat(42)),
            format!("k1..{mac}"),
            format!("k1.{payload}=.{mac}"),
            format!("k1.{payload}\n.{mac}"),
            format!("\u{e9}.{payload}.{mac}"),
        ] {
            assert!(parse_token(Purpose::Body, &units(&bad)).is_none(), "{bad}");
        }
        assert!(parse_token(
            Purpose::Body,
            &units(&format!("{}.{payload}.{mac}", "k".repeat(32)))
        )
        .is_some());
        assert!(parse_token(Purpose::Body, &units(&good.to_uppercase())).is_none());
        // Invalid UTF-8 and a lone surrogate encoding are refused.
        for bytes in [
            &b"{\"v\":1}\xff"[..],
            b"\xed\xa0\x80",
            b"\xc0\x80",
            b"\xf4\x90\x80\x80",
        ] {
            let token = units(&format!("k1.{}.{mac}", b64(bytes)));
            assert!(parse_token(Purpose::Body, &token).is_none());
        }
        // The limits: payload 4096 characters, token 4173 units.
        assert!(parse_token(
            Purpose::Body,
            &units(&format!("k1.{}.{mac}", "A".repeat(4097)))
        )
        .is_none());
        assert!(parse_token(Purpose::Body, &units(&"x".repeat(4174))).is_none());
        assert!(Purpose::from_code(4).is_none());
    }

    #[test]
    fn time_rule_is_a_plain_double_comparison() {
        assert!(in_time(100.0, 400.0, 70.0));
        assert!(!in_time(100.0, 400.0, 69.5));
        assert!(in_time(100.0, 400.0, 399.5));
        assert!(!in_time(100.0, 400.0, 400.0));
        assert!(!in_time(100.0, 401.0, 100.0));
        assert!(!in_time(100.0, 100.0, 100.0));
        assert!(!in_time(100.0, 400.0, f64::NAN));
        assert!(!in_time(100.0, 400.0, f64::INFINITY));
        assert!(!in_time(100.0, 400.0, f64::NEG_INFINITY));
        assert!(in_time(
            9_007_199_254_740_000.0,
            9_007_199_254_740_300.0,
            9_007_199_254_740_100.0
        ));
    }

    #[test]
    fn exports_publish_and_zero_their_result() {
        let ids = ids();
        let fields = abi::pack(&[&ids[0], &ids[1], &ids[2], &ids[3], &[]]);
        // SAFETY: `fields` is a live slice of the stated length.
        let ok = unsafe {
            rmc_token_mint(
                fields.as_ptr(),
                fields.len(),
                0,
                1,
                1.0,
                NOW,
                NOW + 300.0,
                0.0,
                NOW,
                NOW,
            )
        };
        assert_eq!(ok, 1);
        let len = rmc_token_result_len();
        assert!(len > 0);
        let result = RESULT.with(|slot| slot.borrow().to_vec());
        let parts = abi::unpack(&result).unwrap();
        assert_eq!(parts.len(), 2);
        rmc_token_release();
        assert_eq!(rmc_token_result_len(), 0);
        // SAFETY: as above.
        let refused = unsafe {
            rmc_token_mint(
                fields.as_ptr(),
                fields.len(),
                9,
                1,
                1.0,
                NOW,
                NOW + 300.0,
                0.0,
                NOW,
                NOW,
            )
        };
        assert_eq!(refused, 0);
        assert_eq!(rmc_token_result_len(), 0);
        assert_eq!(rmc_token_in_time(NOW, NOW + 300.0, NOW), 1);
    }
}
