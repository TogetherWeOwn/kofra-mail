//! Port of `workers/mail-content/src/urls.ts`. Every function reads UTF-16 code units, as the
//! TypeScript reads JavaScript strings. The signatures below are the contract the sanitiser
//! (`sanitise.rs`) and CSS port (`css.rs`) are written against. Behaviour matches the TypeScript
//! for every input, including lone surrogates; the differential tests in
//! `workers/mail-content/test-rust/urls.test.ts` prove it against Node's own `URL.parse`,
//! `atob`, `decodeURIComponent` and `String.prototype` functions.
//!
//! Where the Rust `url` crate and the WHATWG parser in Node (ada) can disagree, the extra checks
//! live in [`host`]; each is described there.

use crate::abi;

mod host;

/// JavaScript string helpers shared with `css.rs`.
pub mod js {
    /// The JavaScript whitespace set: what `\s` matches and `String.prototype.trim` strips.
    pub fn is_ws(unit: u16) -> bool {
        matches!(
            unit,
            0x09..=0x0d
                | 0x20
                | 0xa0
                | 0x1680
                | 0x2000..=0x200a
                | 0x2028
                | 0x2029
                | 0x202f
                | 0x205f
                | 0x3000
                | 0xfeff
        )
    }

    /// `String.prototype.trim`.
    pub fn trim(value: &[u16]) -> &[u16] {
        trim_end(trim_start(value))
    }

    /// `String.prototype.trimStart`.
    pub fn trim_start(value: &[u16]) -> &[u16] {
        let start = value.iter().position(|&u| !is_ws(u)).unwrap_or(value.len());
        value.get(start..).unwrap_or(&[])
    }

    /// `String.prototype.trimEnd`.
    pub fn trim_end(value: &[u16]) -> &[u16] {
        let end = value.iter().rposition(|&u| !is_ws(u)).map_or(0, |i| i + 1);
        value.get(..end).unwrap_or(&[])
    }

    /// ASCII letters and digits.
    pub fn is_alnum(unit: u16) -> bool {
        matches!(unit, 0x30..=0x39 | 0x41..=0x5a | 0x61..=0x7a)
    }

    /// `\w`: ASCII letters, digits and `_` (also under the `i` flag without `u`).
    pub fn is_word(unit: u16) -> bool {
        is_alnum(unit) || unit == 0x5f
    }

    /// An ASCII letter.
    pub fn is_alpha(unit: u16) -> bool {
        matches!(unit, 0x41..=0x5a | 0x61..=0x7a)
    }

    /// `[\da-f]` under the `i` flag.
    pub fn is_hex(unit: u16) -> bool {
        matches!(unit, 0x30..=0x39 | 0x41..=0x46 | 0x61..=0x66)
    }

    /// The value of a hex digit that `is_hex` accepted.
    pub fn hex_value(unit: u16) -> u32 {
        match unit {
            0x30..=0x39 => u32::from(unit) - 0x30,
            0x41..=0x46 => u32::from(unit) - 0x41 + 10,
            _ => u32::from(unit).wrapping_sub(0x61).wrapping_add(10),
        }
    }

    /// The case-insensitive (`i` flag, no `u` flag) match of `unit` against an ASCII `lower` letter or
    /// character: non-ASCII characters that uppercase to ASCII (U+017F, U+0131, the ligatures) never match.
    pub fn eq_fold(unit: u16, lower: u8) -> bool {
        unit == u16::from(lower) || (lower.is_ascii_lowercase() && unit == u16::from(lower - 32))
    }

    /// Whether `value` starts with the ASCII `prefix` (given in lowercase), under the `i` flag.
    pub fn starts_with_fold(value: &[u16], prefix: &str) -> bool {
        let bytes = prefix.as_bytes();
        value.len() >= bytes.len() && value.iter().zip(bytes).all(|(&u, &b)| eq_fold(u, b))
    }

    /// Whether `value` equals the ASCII `text`.
    pub fn eq_ascii(value: &[u16], text: &str) -> bool {
        value.len() == text.len()
            && value
                .iter()
                .zip(text.bytes())
                .all(|(&u, b)| u == u16::from(b))
    }

    /// `ascii` as code units.
    pub fn units(ascii: &str) -> Vec<u16> {
        ascii.bytes().map(u16::from).collect()
    }

    /// `String.prototype.toLowerCase`, but only as far as the callers can tell: ASCII letters and the
    /// Kelvin sign U+212A (the only non-ASCII character whose lowercase is pure ASCII) are mapped, every
    /// other unit is left alone. Callers only look at results that are pure ASCII (a property name, a
    /// keyword): any result that contains another non-ASCII unit fails their ASCII check either way.
    pub fn lower_for_ascii_match(value: &[u16]) -> Vec<u16> {
        value
            .iter()
            .map(|&u| match u {
                0x41..=0x5a => u + 32,
                0x212a => 0x6b,
                other => other,
            })
            .collect()
    }

    /// `String.fromCodePoint(code)` appended as code units (a surrogate code point is one lone unit).
    /// `code` must be at most 0x10ffff.
    pub fn push_code_point(out: &mut Vec<u16>, code: u32) {
        if let Ok(unit) = u16::try_from(code) {
            out.push(unit);
        } else {
            let offset = code.wrapping_sub(0x1_0000);
            out.push(0xd800 | ((offset >> 10) & 0x3ff) as u16);
            out.push(0xdc00 | (offset & 0x3ff) as u16);
        }
    }
}

use js::{eq_ascii, eq_fold, hex_value, is_alnum, is_alpha, is_hex, starts_with_fold};

/// `HtmlEscape` in urls.ts: which characters `escape_html` and `measure_html` rewrite.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HtmlEscape {
    Text,
    Attribute,
    EncodedAttribute,
    RewriterText,
}

/// `badUrlChar`: `/[\u0000- \u007f-\u009f\\]/u` over a string. A lone surrogate is one code point
/// that matches nothing, so the test is a plain scan of the units.
fn has_bad_url_char(value: &[u16]) -> bool {
    value
        .iter()
        .any(|&u| matches!(u, 0x00..=0x20 | 0x7f..=0x9f | 0x5c))
}

/// The UTF-8 length of the string `TextEncoder` makes from `value` (a lone surrogate encodes as U+FFFD).
fn utf8_len(value: &[u16]) -> usize {
    let mut size = 0usize;
    let mut i = 0;
    while let Some(&unit) = value.get(i) {
        let paired = (0xd800..0xdc00).contains(&unit)
            && value
                .get(i + 1)
                .is_some_and(|low| (0xdc00..0xe000).contains(low));
        if paired {
            size += 4;
            i += 2;
        } else {
            size += match unit {
                0..=0x7f => 1,
                0x80..=0x7ff => 2,
                _ => 3,
            };
            i += 1;
        }
    }
    size
}

// The 106 case-sensitive HTML named character references defined without a semicolon in the WHATWG
// entity table (sorted, for binary search).
const LEGACY_NAMED: [&str; 106] = [
    "AElig", "AMP", "Aacute", "Acirc", "Agrave", "Aring", "Atilde", "Auml", "COPY", "Ccedil",
    "ETH", "Eacute", "Ecirc", "Egrave", "Euml", "GT", "Iacute", "Icirc", "Igrave", "Iuml", "LT",
    "Ntilde", "Oacute", "Ocirc", "Ograve", "Oslash", "Otilde", "Ouml", "QUOT", "REG", "THORN",
    "Uacute", "Ucirc", "Ugrave", "Uuml", "Yacute", "aacute", "acirc", "acute", "aelig", "agrave",
    "amp", "aring", "atilde", "auml", "brvbar", "ccedil", "cedil", "cent", "copy", "curren", "deg",
    "divide", "eacute", "ecirc", "egrave", "eth", "euml", "frac12", "frac14", "frac34", "gt",
    "iacute", "icirc", "iexcl", "igrave", "iquest", "iuml", "laquo", "lt", "macr", "micro",
    "middot", "nbsp", "not", "ntilde", "oacute", "ocirc", "ograve", "ordf", "ordm", "oslash",
    "otilde", "ouml", "para", "plusmn", "pound", "quot", "raquo", "reg", "sect", "shy", "sup1",
    "sup2", "sup3", "szlig", "thorn", "times", "uacute", "ucirc", "ugrave", "uml", "uuml",
    "yacute", "yen", "yuml",
];
const LONGEST_LEGACY_NAME: usize = 6;

fn is_legacy_named(name: &[u16]) -> bool {
    if name.is_empty() || name.len() > LONGEST_LEGACY_NAME {
        return false;
    }
    // `name` is at most six units, so the key is a short ASCII string or not a name at all.
    let mut key = [0u8; LONGEST_LEGACY_NAME];
    for (slot, &unit) in key.iter_mut().zip(name) {
        let Ok(byte) = u8::try_from(unit) else {
            return false;
        };
        *slot = byte;
    }
    let key = &key[..name.len()];
    LEGACY_NAMED
        .binary_search_by(|probe| probe.as_bytes().cmp(key))
        .is_ok()
}

/// `semicolonlessIsLiteral(input, offset, token)`; `token` is `input[offset..offset + token_len]`.
fn semicolonless_is_literal(input: &[u16], offset: usize, token_len: usize) -> bool {
    let mut length = LONGEST_LEGACY_NAME.min(token_len - 1);
    while length > 0 {
        let name = input.get(offset + 1..offset + 1 + length).unwrap_or(&[]);
        if is_legacy_named(name) {
            // `/^[a-z\d=]$/i.test(input[offset + length + 1] ?? '')`
            return input
                .get(offset + length + 1)
                .is_some_and(|&u| is_alnum(u) || u == 0x3d);
        }
        length -= 1;
    }
    true
}

/// A single-unit replacement for a semicolon-terminated named reference in `named`.
fn named_reference(name: &[u16]) -> Option<u16> {
    const NAMED: [(&str, u16); 15] = [
        ("amp", 0x26),
        ("AMP", 0x26),
        ("lt", 0x3c),
        ("LT", 0x3c),
        ("gt", 0x3e),
        ("GT", 0x3e),
        ("quot", 0x22),
        ("QUOT", 0x22),
        ("apos", 0x27),
        ("nbsp", 0xa0),
        ("colon", 0x3a),
        ("sol", 0x2f),
        ("bsol", 0x5c),
        ("Tab", 0x09),
        ("NewLine", 0x0a),
    ];
    NAMED
        .iter()
        .find(|(text, _)| eq_ascii(name, text))
        .map(|&(_, unit)| unit)
}

/// The value `parseInt` gives a run of digits, saturated just above the largest code point. The caller
/// only asks whether it is zero, above 0x10ffff, or a particular code point, and `parseInt` rounds
/// monotonically to the nearest double, so every value above 0x10ffff stays above it (infinity included).
fn digits_value(digits: &[u16], radix: u32) -> u32 {
    const CAP: u32 = 0x11_0000;
    let mut value = 0u32;
    for &digit in digits {
        value = value
            .saturating_mul(radix)
            .saturating_add(hex_value(digit))
            .min(CAP);
    }
    value
}

/// `decodeAttribute`: decodes the known character-reference subset, or `None` for an ambiguous or invalid one.
pub fn decode_attribute(input: &[u16]) -> Option<Vec<u16>> {
    let mut out = Vec::with_capacity(input.len());
    let mut valid = true;
    let mut i = 0;
    while let Some(&unit) = input.get(i) {
        if unit != 0x26 {
            out.push(unit);
            i += 1;
            continue;
        }
        let Some((end, numeric)) = match_reference(input, i) else {
            out.push(unit);
            i += 1;
            continue;
        };
        let token = input.get(i..end).unwrap_or(&[]);
        if let Some((radix, digits_from)) = numeric {
            let digits_end = if token.last() == Some(&0x3b) {
                end - 1
            } else {
                end
            };
            let digits = input.get(digits_from..digits_end).unwrap_or(&[]);
            let point = digits_value(digits, radix);
            // Reject invalid scalars and the HTML legacy numeric-control rewrites.
            if point == 0
                || point > 0x10ffff
                || (0x80..=0x9f).contains(&point)
                || (0xd800..=0xdfff).contains(&point)
            {
                valid = false;
            } else {
                js::push_code_point(&mut out, point);
            }
        } else if token.last() == Some(&0x3b) {
            let name = token.get(1..token.len() - 1).unwrap_or(&[]);
            match named_reference(name) {
                Some(unit) => out.push(unit),
                None => valid = false,
            }
        } else if semicolonless_is_literal(input, i, token.len()) {
            out.extend_from_slice(token);
        } else {
            valid = false;
        }
        i = end;
    }
    valid.then_some(out)
}

/// The reference token that `/&(?:#(?:x[\da-f]+|\d+);?|[a-z][a-z\d]*;?)/gi` matches at `at` (a `&`):
/// its end, and for a numeric one its radix and where its digits start.
fn match_reference(input: &[u16], at: usize) -> Option<(usize, Option<(u32, usize)>)> {
    let mut j = at + 1;
    let semicolon = |j: usize| j + usize::from(input.get(j) == Some(&0x3b));
    match *input.get(j)? {
        0x23 => {
            j += 1;
            let first = *input.get(j)?;
            if eq_fold(first, b'x') && input.get(j + 1).is_some_and(|&u| is_hex(u)) {
                let digits = j + 1;
                j = digits;
                while input.get(j).is_some_and(|&u| is_hex(u)) {
                    j += 1;
                }
                Some((semicolon(j), Some((16, digits))))
            } else if (0x30..=0x39).contains(&first) {
                let digits = j;
                while input.get(j).is_some_and(|u| (0x30..=0x39).contains(u)) {
                    j += 1;
                }
                Some((semicolon(j), Some((10, digits))))
            } else {
                None
            }
        }
        letter if is_alpha(letter) => {
            j += 1;
            while input.get(j).is_some_and(|&u| is_alnum(u)) {
                j += 1;
            }
            Some((semicolon(j), None))
        }
        _ => None,
    }
}

/// The replacement `escapeRules[mode].values` makes for `unit`, if any (U+0000 becomes U+FFFD).
fn escape_of(mode: HtmlEscape, unit: u16) -> Option<&'static str> {
    match (mode, unit) {
        (_, 0) => Some("\u{fffd}"),
        (HtmlEscape::Text | HtmlEscape::Attribute, 0x26) => Some("&amp;"),
        (_, 0x3c) => Some("&lt;"),
        (HtmlEscape::Text | HtmlEscape::Attribute | HtmlEscape::EncodedAttribute, 0x3e) => {
            Some("&gt;")
        }
        (HtmlEscape::Attribute | HtmlEscape::EncodedAttribute, 0x22) => Some("&quot;"),
        (HtmlEscape::Attribute, 0x27) => Some("&#39;"),
        _ => None,
    }
}

/// `escapeHtml`.
pub fn escape_html(value: &[u16], mode: HtmlEscape) -> Vec<u16> {
    let mut out = Vec::with_capacity(value.len());
    for &unit in value {
        match escape_of(mode, unit) {
            Some(text) => out.extend(text.encode_utf16()),
            None => out.push(unit),
        }
    }
    out
}

/// `measureHtml`: the UTF-8 byte size of `value` (escaped by `mode`, if any), or `None` once it passes `limit`.
/// `limit` may be negative (the TypeScript passes `left`, which can go below zero), which always gives `None`
/// for a non-empty value and for an empty one too, as `0 > limit` does there.
pub fn measure_html(value: &[u16], limit: i64, mode: Option<HtmlEscape>) -> Option<usize> {
    if i64::try_from(value.len()).map_or(true, |len| len > limit) {
        return None;
    }
    // `limit` is at least `value.len()`, so it is not negative here.
    let limit = u64::try_from(limit).unwrap_or(0);
    let mut size = 0u64;
    let mut i = 0;
    while let Some(&unit) = value.get(i) {
        let paired = (0xd800..0xdc00).contains(&unit)
            && value
                .get(i + 1)
                .is_some_and(|low| (0xdc00..0xe000).contains(low));
        let escaped = mode.and_then(|mode| escape_of(mode, unit));
        size += match escaped {
            // `escaped === '�' ? 3 : escaped.length`
            Some("\u{fffd}") => 3,
            Some(text) => text.len() as u64,
            None if paired => 4,
            None => match unit {
                0..=0x7f => 1,
                0x80..=0x7ff => 2,
                _ => 3,
            },
        };
        i += if paired && escaped.is_none() { 2 } else { 1 };
        if size > limit {
            return None;
        }
    }
    usize::try_from(size).ok()
}

/// `trimUrl`: strips leading and trailing U+0020 only.
pub fn trim_url(value: &[u16]) -> &[u16] {
    let start = value.iter().position(|&u| u != 0x20).unwrap_or(value.len());
    let value = value.get(start..).unwrap_or(&[]);
    let end = value.iter().rposition(|&u| u != 0x20).map_or(0, |i| i + 1);
    value.get(..end).unwrap_or(&[])
}

/// `isWebUrl`: an `http:` or `https:` URL that WHATWG URL parsing accepts, with no control character, space or backslash.
pub fn is_web_url(value: &[u16]) -> bool {
    // `/^https?:\/\/[^/]/i`
    let Some(rest) = strip_web_scheme(value) else {
        return false;
    };
    if !rest.first().is_some_and(|&u| u != 0x2f) || has_bad_url_char(value) {
        return false;
    }
    host::parses_as_web_url(value)
}

/// What follows `https?://` (case-insensitively), if the value starts with it.
fn strip_web_scheme(value: &[u16]) -> Option<&[u16]> {
    if !starts_with_fold(value, "http") {
        return None;
    }
    let mut at = 4;
    if value.get(at).is_some_and(|&u| eq_fold(u, b's')) {
        at += 1;
    }
    if value.get(at..at + 3)? == [0x3a, 0x2f, 0x2f] {
        value.get(at + 3..)
    } else {
        None
    }
}

/// `isRemoteImageUrl`.
pub fn is_remote_image_url(value: &[u16]) -> bool {
    value.len() <= 2048 && is_web_url(value) && utf8_len(value) <= 2048
}

/// `isAnchorUrl`.
pub fn is_anchor_url(value: &[u16]) -> bool {
    if is_web_url(value) {
        return true;
    }
    // `/^mailto:[^?]/i.test(value) && !badUrlChar.test(value) && URL.parse(value)?.protocol === 'mailto:'`
    starts_with_fold(value, "mailto:")
        && value.get(7).is_some_and(|&u| u != 0x3f)
        && !has_bad_url_char(value)
        && host::parses_as_mailto_url(value)
}

/// `getContentId`: the decoded id of a `cid:` URL.
pub fn get_content_id(value: &[u16]) -> Option<Vec<u16>> {
    if !starts_with_fold(value, "cid:") {
        return None;
    }
    let id = decode_uri_component(value.get(4..)?)?;
    let bad = id.is_empty() || has_bad_url_char(&id) || id.iter().any(|&u| u == 0x3c || u == 0x3e);
    (!bad).then_some(id)
}

/// `decodeURIComponent`, or `None` where it throws a `URIError`.
fn decode_uri_component(input: &[u16]) -> Option<Vec<u16>> {
    let mut out = Vec::with_capacity(input.len());
    let mut k = 0;
    while let Some(&unit) = input.get(k) {
        if unit != 0x25 {
            out.push(unit);
            k += 1;
            continue;
        }
        let first = percent_byte(input, k)?;
        k += 3;
        if first < 0x80 {
            out.push(u16::from(first));
            continue;
        }
        let count = first.leading_ones() as usize;
        if !(2..=4).contains(&count) {
            return None;
        }
        let mut bytes = [first, 0, 0, 0];
        for slot in bytes.iter_mut().take(count).skip(1) {
            let byte = percent_byte(input, k)?;
            if byte & 0xc0 != 0x80 {
                return None;
            }
            *slot = byte;
            k += 3;
        }
        // Rejects overlong forms, surrogates and values above U+10FFFF, as `Decode` does.
        let text = std::str::from_utf8(bytes.get(..count)?).ok()?;
        let mut chars = text.chars();
        let code = chars.next()?;
        if chars.next().is_some() {
            return None;
        }
        js::push_code_point(&mut out, u32::from(code));
    }
    Some(out)
}

/// The byte of the `%XX` at `at`, or `None` for a `%` without two hex digits after it.
fn percent_byte(input: &[u16], at: usize) -> Option<u8> {
    if input.get(at) != Some(&0x25) {
        return None;
    }
    let high = *input.get(at + 1)?;
    let low = *input.get(at + 2)?;
    if !is_hex(high) || !is_hex(low) {
        return None;
    }
    u8::try_from(hex_value(high) * 16 + hex_value(low)).ok()
}

const DATA_LIMIT: usize = 64 * 1024;

/// `isDataImage`.
pub fn is_data_image(value: &[u16]) -> bool {
    if value.len() > DATA_LIMIT * 3 + 32 {
        return false;
    }
    let Some(payload) = data_image_payload(value) else {
        return false;
    };
    let (payload, base64) = payload;
    if base64 {
        if payload.len() > DATA_LIMIT.div_ceil(3) * 4 || !is_base64_text(payload) {
            return false;
        }
        atob_length(payload).is_some_and(|bytes| bytes <= DATA_LIMIT)
    } else {
        // `/^(?:%[\da-f]{2}|[a-z\d!$&'()*+,./:;=?_~-])+$/i`, then `%XX` counted as one unit.
        let mut count = 0usize;
        let mut i = 0;
        while let Some(&unit) = payload.get(i) {
            if unit == 0x25 {
                if !(payload.get(i + 1).is_some_and(|&u| is_hex(u))
                    && payload.get(i + 2).is_some_and(|&u| is_hex(u)))
                {
                    return false;
                }
                i += 3;
            } else if is_alnum(unit) || b"!$&'()*+,./:;=?_~-".iter().any(|&b| u16::from(b) == unit)
            {
                i += 1;
            } else {
                return false;
            }
            count += 1;
        }
        count <= DATA_LIMIT
    }
}

/// `/^data:image\/(?:png|jpeg|gif|webp)(;base64)?,(.+)$/i`: the payload, and whether `;base64` was there.
fn data_image_payload(value: &[u16]) -> Option<(&[u16], bool)> {
    if !starts_with_fold(value, "data:image/") {
        return None;
    }
    let mut at = "data:image/".len();
    let kind = ["png", "jpeg", "gif", "webp"].into_iter().find(|kind| {
        value
            .get(at..)
            .is_some_and(|rest| starts_with_fold(rest, kind))
    })?;
    at += kind.len();
    let mut base64 = false;
    if value
        .get(at..)
        .is_some_and(|rest| starts_with_fold(rest, ";base64"))
    {
        base64 = true;
        at += ";base64".len();
    }
    if value.get(at) != Some(&0x2c) {
        return None;
    }
    let payload = value.get(at + 1..)?;
    // `.+`: at least one unit and no line terminator.
    if payload.is_empty()
        || payload
            .iter()
            .any(|&u| matches!(u, 0x0a | 0x0d | 0x2028 | 0x2029))
    {
        return None;
    }
    Some((payload, base64))
}

/// `/^[a-z\d+/]+={0,2}$/i`.
fn is_base64_text(payload: &[u16]) -> bool {
    let body = payload
        .iter()
        .take_while(|&&u| is_alnum(u) || u == 0x2b || u == 0x2f)
        .count();
    let padding = payload.len() - body;
    body > 0
        && payload
            .get(body..)
            .is_some_and(|rest| rest.iter().all(|&u| u == 0x3d))
        && padding <= 2
}

/// The length `atob(payload).length` has, or `None` where `atob` throws (forgiving-base64 decode).
/// `payload` is already known to match `/^[a-z\d+/]+={0,2}$/i`, so it holds no ASCII whitespace.
fn atob_length(payload: &[u16]) -> Option<usize> {
    let mut length = payload.len();
    if length.is_multiple_of(4) {
        // Up to two trailing `=` are removed, once.
        length -= payload
            .iter()
            .rev()
            .take(2)
            .take_while(|&&u| u == 0x3d)
            .count();
    }
    if length % 4 == 1 {
        return None;
    }
    // A remaining `=` is not in the alphabet.
    if payload.get(..length)?.contains(&0x3d) {
        return None;
    }
    Some(length * 3 / 4)
}

/// `cssUrl`: `url("...")` with the characters that could end the string or the style element escaped.
pub fn css_url(url: &[u16]) -> Vec<u16> {
    let mut out = js::units("url(\"");
    for &unit in url {
        if matches!(unit, 0x22 | 0x5c | 0x3c | 0x3e | 0x00..=0x1f | 0x7f) {
            out.push(0x5c);
            out.extend(format!("{unit:x} ").encode_utf16());
        } else {
            out.push(unit);
        }
    }
    out.extend("\")".encode_utf16());
    out
}

// ---- wasm exports (used by the differential tests; the sanitiser calls the functions above) ----
//
// Results that are strings are published with `abi::publish`. A result that may be absent
// (`decodeAttribute`, `getContentId`) is published as one tag unit, `1`, followed by the string, or
// as nothing at all for absent.

fn publish_option(result: Option<Vec<u16>>) {
    abi::publish(match result {
        Some(mut text) => {
            text.insert(0, 1);
            text
        }
        None => Vec::new(),
    });
}

fn escape_mode(mode: u32) -> Option<HtmlEscape> {
    match mode {
        0 => Some(HtmlEscape::Text),
        1 => Some(HtmlEscape::Attribute),
        2 => Some(HtmlEscape::EncodedAttribute),
        3 => Some(HtmlEscape::RewriterText),
        _ => None,
    }
}

/// Publishes `decodeAttribute(input)`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_decode_attribute(ptr: *const u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    publish_option(decode_attribute(unsafe { abi::input(ptr, units) }));
}

/// Publishes `escapeHtml(input, mode)`; `mode` 0 to 3 is text, attribute, encodedAttribute, rewriterText.
/// An unknown mode publishes nothing.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_escape_html(ptr: *const u16, units: usize, mode: u32) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    abi::publish(
        escape_mode(mode)
            .map(|mode| escape_html(input, mode))
            .unwrap_or_default(),
    );
}

/// `measureHtml(input, limit, mode)`: the size, or -1 for `null`. `mode` is as for `rmc_url_escape_html`,
/// and anything else is the TypeScript's `undefined` (no escaping). `limit` is a JavaScript number.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_measure_html(
    ptr: *const u16,
    units: usize,
    limit: f64,
    mode: u32,
) -> f64 {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    // For an integer size `n`, `n > x` is `n > floor(x)`; `NaN` compares false with everything.
    let limit = if limit.is_nan() {
        i64::MAX
    } else {
        limit.floor() as i64
    };
    measure_html(input, limit, escape_mode(mode)).map_or(-1.0, |size| size as f64)
}

/// Publishes `trimUrl(input)`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_trim(ptr: *const u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    abi::publish(trim_url(unsafe { abi::input(ptr, units) }).to_vec());
}

/// `isWebUrl(input)` as 0 or 1.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_is_web_url(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(is_web_url(unsafe { abi::input(ptr, units) }))
}

/// `isRemoteImageUrl(input)` as 0 or 1.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_is_remote_image_url(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(is_remote_image_url(unsafe { abi::input(ptr, units) }))
}

/// `isAnchorUrl(input)` as 0 or 1.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_is_anchor_url(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(is_anchor_url(unsafe { abi::input(ptr, units) }))
}

/// Publishes `getContentId(input)`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_get_content_id(ptr: *const u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    publish_option(get_content_id(unsafe { abi::input(ptr, units) }));
}

/// `isDataImage(input)` as 0 or 1.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_is_data_image(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(is_data_image(unsafe { abi::input(ptr, units) }))
}

/// Publishes `cssUrl(input)`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_url_css_url(ptr: *const u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    abi::publish(css_url(unsafe { abi::input(ptr, units) }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn s(units: &[u16]) -> String {
        String::from_utf16_lossy(units)
    }

    #[test]
    fn the_legacy_list_is_sorted_and_complete() {
        assert!(LEGACY_NAMED.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(
            LEGACY_NAMED.iter().map(|name| name.len()).max(),
            Some(LONGEST_LEGACY_NAME)
        );
        assert!(is_legacy_named(&u("frac12")));
        assert!(!is_legacy_named(&u("frac")));
        assert!(!is_legacy_named(&[0x101]));
    }

    #[test]
    fn character_references_decode_as_in_the_typescript() {
        assert_eq!(
            decode_attribute(&u("a&amp;b")).map(|v| s(&v)).as_deref(),
            Some("a&b")
        );
        assert_eq!(decode_attribute(&u("&amp")), None);
        assert_eq!(
            decode_attribute(&u("&ampx")).map(|v| s(&v)).as_deref(),
            Some("&ampx")
        );
        assert_eq!(
            decode_attribute(&u("&amp=")).map(|v| s(&v)).as_deref(),
            Some("&amp=")
        );
        assert_eq!(
            decode_attribute(&u("&#x41;&#66")).map(|v| s(&v)).as_deref(),
            Some("AB")
        );
        assert_eq!(decode_attribute(&u("&#0;")), None);
        assert_eq!(decode_attribute(&u("&#x80;")), None);
        assert_eq!(decode_attribute(&u("&#xd800;")), None);
        assert_eq!(
            decode_attribute(&u(&format!("&#{};", "9".repeat(400)))),
            None
        );
        assert_eq!(
            decode_attribute(&u("&#x1F600;")),
            Some(vec![0xd83d, 0xde00])
        );
        assert_eq!(
            decode_attribute(&[0x26, 0xd800, 0x26]),
            Some(vec![0x26, 0xd800, 0x26])
        );
    }

    #[test]
    fn measure_matches_the_typescript_for_pairs_and_lone_surrogates() {
        assert_eq!(measure_html(&[0xd83d, 0xde00], 10, None), Some(4));
        assert_eq!(measure_html(&[0xd83d], 10, None), Some(3));
        assert_eq!(measure_html(&[0xde00, 0xd83d], 10, None), Some(6));
        assert_eq!(measure_html(&[], -1, None), None);
        assert_eq!(measure_html(&u("\0"), 3, Some(HtmlEscape::Text)), Some(3));
        assert_eq!(measure_html(&u("&"), 4, Some(HtmlEscape::Text)), None);
        assert_eq!(measure_html(&u("&"), 5, Some(HtmlEscape::Text)), Some(5));
    }

    #[test]
    fn content_ids_decode_like_decode_uri_component() {
        assert_eq!(get_content_id(&u("CID:a%20b")), None);
        assert_eq!(
            get_content_id(&u("cid:abc%C3%A9"))
                .map(|v| s(&v))
                .as_deref(),
            Some("abcé")
        );
        assert_eq!(get_content_id(&u("cid:%C0%80")), None);
        assert_eq!(get_content_id(&u("cid:%ED%A0%80")), None);
        assert_eq!(
            get_content_id(&u("cid:%F0%9F%98%80")),
            Some(vec![0xd83d, 0xde00])
        );
        assert_eq!(get_content_id(&u("cid:")), None);
        assert_eq!(get_content_id(&u("cid:a<")), None);
    }

    #[test]
    fn data_images_follow_the_forgiving_base64_rules() {
        assert!(is_data_image(&u("data:image/png;base64,AAAA")));
        assert!(is_data_image(&u("DATA:IMAGE/PNG;BASE64,AA==")));
        assert!(!is_data_image(&u("data:image/png;base64,AAAAA=")));
        assert!(!is_data_image(&u("data:image/png;base64,A")));
        assert!(!is_data_image(&u("data:image/svg+xml,aa")));
        assert!(is_data_image(&u("data:image/gif,a%41b")));
        assert!(!is_data_image(&u("data:image/gif,a%4")));
    }

    #[test]
    fn css_url_escapes_the_dangerous_characters() {
        assert_eq!(
            s(&css_url(&u("a\"b\\<>\u{1}\u{7f}"))),
            "url(\"a\\22 b\\5c \\3c \\3e \\1 \\7f \")"
        );
    }

    #[test]
    fn web_urls_need_a_valid_host() {
        assert!(is_web_url(&u("https://example.com/a?b#c")));
        assert!(!is_web_url(&u("https:///x")));
        assert!(!is_web_url(&u("https://a b")));
        assert!(!is_web_url(&u("ftp://example.com")));
        assert!(is_anchor_url(&u("mailto:someone@example.com")));
        assert!(!is_anchor_url(&u("mailto:?x")));
    }
}
