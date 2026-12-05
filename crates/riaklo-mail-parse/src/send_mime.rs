//! Outbound MIME: the Rust port of `send-mime.ts` and `mailbox-send-mime.ts`
//! (docs/rust-port-plan.md, slice 2).
//!
//! The TypeScript stays the specification. Every function here mirrors the TypeScript function of
//! the same name, step for step and in the same order, so that a rejected input fails with the same
//! error and an accepted one builds the same bytes (the frozen v1 and linked v2 layouts).
//!
//! Strings arrive as UTF-8 written by `TextEncoder`, which turns a lone surrogate into U+FFFD
//! exactly as the TypeScript builder's own `encode` calls do, and every length the builder checks
//! is the same in UTF-8 or UTF-16 for the ASCII text it can accept, so a `&str` is enough.
//!
//! Sizes are `f64`, as in JavaScript, so a size over 2^53 sums to the same rounded value.

/// Byte-for-byte the TypeScript `CRLF`.
const CRLF: &str = "\r\n";
const TEXT_TYPE: &str = "Content-Type: text/plain; charset=UTF-8\r\n";
const HTML_TYPE: &str = "Content-Type: text/html; charset=UTF-8\r\n";
const QP_HEADER: &str = "Content-Transfer-Encoding: quoted-printable\r\n";
const BASE64_HEADER: &str = "Content-Transfer-Encoding: base64\r\n";
const OPAQUE_TYPE: &str = "application/octet-stream";
/// `998 - 'In-Reply-To: '.length`, `MESSAGE_ID_MAX` in `contracts/mail-api/src/headers.ts`.
const MESSAGE_ID_MAX: usize = 985;
/// `REFERENCES_RECENT` in the same file.
const REFERENCES_RECENT: usize = 10;

pub const SEND_MIME_VERSION: f64 = 1.0;
pub const LINK_SEND_MIME_VERSION: f64 = 2.0;

/// What the caller wants back.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    /// `encodedSentCopySize`: the exact size, with no size limit applied.
    Size,
    /// `buildSentCopy` and `buildSentCopyFromParts`: the size limit applies, and the message
    /// skeleton (everything but the attachment base64) is returned.
    Build,
    /// `buildSendRequest`: the size limit applies; the headers and file names are returned.
    Request,
}

/// The numeric limits of `LIMITS` the builder reads. The caller passes them, because a test
/// changes `LIMITS.outboundMessageBytes` in its own process.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub outbound_message_bytes: f64,
    pub recipients_per_message: f64,
    pub attachments_per_message: f64,
    pub header_value_bytes: f64,
    pub subject_bytes: f64,
    pub display_name_bytes: f64,
    pub address_bytes: f64,
}

#[derive(Clone, Debug)]
pub struct Addr<'a> {
    pub name: Option<&'a str>,
    pub email: &'a str,
}

#[derive(Clone, Debug)]
pub struct Attachment {
    pub name: String,
    pub kind: String,
    pub size: f64,
}

#[derive(Clone, Debug)]
pub struct Input<'a> {
    pub mode: Mode,
    /// `cleanMimeMessageV1` of `mailbox-send-mime.ts` runs first.
    pub clean: bool,
    pub version: f64,
    pub limits: Limits,
    pub date_at: f64,
    pub send_id: Option<&'a str>,
    pub message_id: Option<&'a str>,
    pub boundary: Option<&'a str>,
    pub from: Addr<'a>,
    pub to: Vec<Addr<'a>>,
    pub cc: Vec<Addr<'a>>,
    pub bcc: Vec<Addr<'a>>,
    /// More than one is a frozen-record invariant failure in the mailbox adapter; the direct
    /// builder passes at most its `frozenReplyTo`.
    pub reply_to: Vec<Addr<'a>>,
    pub subject: &'a str,
    pub text: &'a str,
    pub html: Option<&'a str>,
    pub in_reply_to: Option<&'a str>,
    pub references: Option<&'a str>,
    pub attachments: Vec<Attachment>,
}

/// A rejected input, as the TypeScript throws it.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    /// `SendMimeError`: a problem code, optionally one field error and a limit.
    Mime {
        code: &'static str,
        field: Option<(String, &'static str)>,
        limit: Option<f64>,
    },
    /// `SendMimeInvariantError`.
    Invariant(&'static str),
    /// An input the TypeScript would crash on (a missing frozen wire value). The caller runs the
    /// TypeScript, which throws what it has always thrown.
    Unsupported,
}

type Res<T> = Result<T, Failure>;

fn fail<T>(code: &'static str) -> Res<T> {
    Err(Failure::Mime {
        code,
        field: None,
        limit: None,
    })
}

fn fail_limit<T>(code: &'static str, limit: f64) -> Res<T> {
    Err(Failure::Mime {
        code,
        field: None,
        limit: Some(limit),
    })
}

fn invalid<T>(field: String, code: &'static str) -> Res<T> {
    Err(Failure::Mime {
        code: "invalid_request",
        field: Some((field, code)),
        limit: None,
    })
}

/// The skeleton of a built message: the bytes up to and including every part's header, with the
/// places the attachment base64 goes.
#[derive(Debug, Default)]
pub struct Plan {
    pub encoded_size: f64,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    /// Each attachment's name (cleaned when `clean`) and the `attachmentType` of its type.
    pub files: Vec<(String, String)>,
    /// Everything but the parts, in order.
    pub literal: Vec<u8>,
    /// Where each part's base64 goes: an offset into `literal`, the attachment index, its size.
    pub parts: Vec<(usize, u32, f64)>,
}

// ---------------------------------------------------------------------------------------------
// Character classes

/// `hasHeaderControl`: Unicode Cc other than horizontal tab.
pub fn has_header_control(text: &str) -> bool {
    text.chars()
        .any(|c| matches!(c, '\u{0}'..='\u{8}' | '\u{a}'..='\u{1f}' | '\u{7f}'..='\u{9f}'))
}

/// `isSafeMessageId`.
pub fn is_safe_message_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() <= MESSAGE_ID_MAX
        && b.len() >= 3
        && b[0] == b'<'
        && b[b.len() - 1] == b'>'
        && b[1..b.len() - 1]
            .iter()
            .all(|&c| matches!(c, 0x21..=0x3b | 0x3d | 0x3f..=0x7e))
}

/// JavaScript's `\s`: WhiteSpace and LineTerminator.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `exceedsUtf8`.
fn exceeds_utf8(value: &str, max: f64) -> bool {
    utf16_len(value) as f64 > max || value.len() as f64 > max
}

/// `indexedAttachmentName`: Cc, Bidi_Control, `/` and `\` removed, at most 255 UTF-8 bytes.
fn indexed_attachment_name(name: &str) -> String {
    let mut clean = String::new();
    let mut size = 0usize;
    for c in name.chars() {
        if matches!(
            c,
            '\u{0}'..='\u{1f}'
                | '\u{7f}'..='\u{9f}'
                | '\u{61c}'
                | '\u{200e}'
                | '\u{200f}'
                | '\u{202a}'..='\u{202e}'
                | '\u{2066}'..='\u{2069}'
                | '/'
                | '\\'
        ) {
            continue;
        }
        size += c.len_utf8();
        if size > 255 {
            break;
        }
        clean.push(c);
    }
    if clean.is_empty() {
        "attachment".to_string()
    } else {
        clean
    }
}

// ---------------------------------------------------------------------------------------------
// mailbox-send-mime.ts

/// `fileName`.
fn clean_file_name(name: &str) -> String {
    if !name.is_empty() && name.len() <= 255 && !has_header_control(name) && !name.contains('\t') {
        name.to_string()
    } else {
        indexed_attachment_name(name)
    }
}

/// `fileType`.
fn clean_file_type(kind: &str) -> String {
    let trimmed = kind.trim_start_matches(is_js_space);
    let starts = |prefix: &str| {
        trimmed.len() >= prefix.len()
            && trimmed.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    };
    if utf16_len(kind) <= 255
        && !has_header_control(kind)
        && !(starts("multipart/") || starts("message/"))
    {
        kind.to_string()
    } else {
        OPAQUE_TYPE.to_string()
    }
}

/// `cleanMimeMessageV1`, on the fields it changes (the subject's `toWellFormed` is already done
/// by the caller's `TextEncoder`). Returns the cleaned `References`, which are a new string.
fn clean_message(input: &mut Input) -> Option<String> {
    for a in &mut input.attachments {
        a.name = clean_file_name(&a.name);
        a.kind = clean_file_type(&a.kind);
    }
    input.in_reply_to = input.in_reply_to.filter(|id| is_safe_message_id(id));
    let safe: Vec<&str> = input
        .references
        .map(|r| r.split(' ').filter(|id| is_safe_message_id(id)).collect())
        .unwrap_or_default();
    (!safe.is_empty()).then(|| safe.join(" "))
}

// ---------------------------------------------------------------------------------------------
// Address and header checks

fn check_header(value: &str, field: String, allow_tab: bool) -> Res<()> {
    if has_header_control(value) || (!allow_tab && value.contains('\t')) {
        return Err(Failure::Mime {
            code: "invalid_header",
            field: Some((field, "invalid")),
            limit: None,
        });
    }
    Ok(())
}

fn is_atext(c: u8) -> bool {
    c.is_ascii_alphanumeric()
        || matches!(
            c,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'/'
                | b'='
                | b'?'
                | b'^'
                | b'_'
                | b'`'
                | b'{'
                | b'|'
                | b'}'
                | b'~'
                | b'-'
        )
}

fn is_dot_atom(local: &str) -> bool {
    !local.is_empty()
        && local
            .split('.')
            .all(|atom| !atom.is_empty() && atom.bytes().all(is_atext))
}

fn is_dns_label(label: &str) -> bool {
    let b = label.as_bytes();
    (1..=63).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[b.len() - 1].is_ascii_alphanumeric()
        && b.iter().all(|&c| c.is_ascii_alphanumeric() || c == b'-')
}

fn check_address(a: &Addr, field: &str, code: &'static str, limits: &Limits) -> Res<()> {
    check_header(a.email, format!("{field}/email"), true)?;
    if let Some(name) = a.name {
        check_header(name, format!("{field}/name"), true)?;
        if exceeds_utf8(name, limits.display_name_bytes) {
            return invalid(format!("{field}/name"), "too_long");
        }
    }
    // A bare ASCII dot-atom and DNS domain, matching the mail-core send contract.
    let mut parts = a.email.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next();
    let extra = parts.next();
    let labels: Option<Vec<&str>> = domain.map(|d| d.split('.').collect());
    let bad = extra.is_some()
        || local.contains("=?")
        || utf16_len(local) > 64
        || utf16_len(a.email) as f64 > limits.address_bytes
        || labels.as_ref().is_none_or(|l| l.len() < 2)
        || !is_dot_atom(local)
        || !labels
            .as_ref()
            .is_some_and(|l| l.iter().all(|label| is_dns_label(label)));
    if bad {
        return fail(code);
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Encodings

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn push_group(out: &mut Vec<u8>, chunk: &[u8]) {
    let a = chunk[0];
    let b = chunk.get(1).copied();
    let c = chunk.get(2).copied();
    out.push(ALPHABET[(a >> 2) as usize]);
    out.push(ALPHABET[(((a & 3) << 4) | (b.unwrap_or(0) >> 4)) as usize]);
    match b {
        Some(b) => out.push(ALPHABET[(((b & 15) << 2) | (c.unwrap_or(0) >> 6)) as usize]),
        None => out.push(b'='),
    }
    match c {
        Some(c) => out.push(ALPHABET[(c & 63) as usize]),
        None => out.push(b'='),
    }
}

/// `btoa` of bytes (no line breaks).
fn base64_plain(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        push_group(&mut out, chunk);
    }
    String::from_utf8(out).unwrap_or_default()
}

/// `writeBase64`: frozen v1's 76-column base64, each line ending in CRLF. The empty input is one
/// CRLF. `source` must be a whole attachment or a run of whole 57-byte lines followed by the
/// attachment's last bytes, which is how the module's caller chunks a large attachment.
pub fn write_base64_lines(source: &[u8], out: &mut Vec<u8>) {
    if source.is_empty() {
        out.extend_from_slice(b"\r\n");
        return;
    }
    out.reserve(source.len().div_ceil(3) * 4 + source.len().div_ceil(57) * 2);
    // A whole line is 19 groups of three bytes: 76 columns and a CRLF, built on the stack and
    // appended in one copy.
    let mut line = [0u8; 78];
    line[76] = b'\r';
    line[77] = b'\n';
    let (lines, rest) = source.as_chunks::<57>();
    for chunk in lines {
        let columns = line.as_chunks_mut::<4>().0;
        for (group, column) in chunk.as_chunks::<3>().0.iter().zip(columns) {
            let [a, b, c] = *group;
            column[0] = ALPHABET[(a >> 2) as usize];
            column[1] = ALPHABET[(((a & 3) << 4) | (b >> 4)) as usize];
            column[2] = ALPHABET[(((b & 15) << 2) | (c >> 6)) as usize];
            column[3] = ALPHABET[(c & 63) as usize];
        }
        out.extend_from_slice(&line);
    }
    if !rest.is_empty() {
        for group in rest.chunks(3) {
            push_group(out, group);
        }
        out.extend_from_slice(b"\r\n");
    }
}

/// `base64Size`.
fn base64_size(length: f64) -> f64 {
    (length / 3.0).ceil() * 4.0 + (1.0f64).max((length / 57.0).ceil()) * 2.0
}

/// `encodedWords`: at most 42 UTF-8 bytes per RFC 2047 word, never splitting a code point.
fn encoded_words(value: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut chunk: Vec<u8> = Vec::new();
    let flush = |chunk: &mut Vec<u8>, words: &mut Vec<String>| {
        words.push(format!("=?UTF-8?B?{}?=", base64_plain(chunk)));
        chunk.clear();
    };
    for c in value.chars() {
        let mut buf = [0u8; 4];
        let bytes = c.encode_utf8(&mut buf).as_bytes();
        if chunk.len() + bytes.len() > 42 {
            flush(&mut chunk, &mut words);
        }
        chunk.extend_from_slice(bytes);
    }
    if !chunk.is_empty() {
        flush(&mut chunk, &mut words);
    }
    words
}

fn ascii_header(value: &str) -> bool {
    value.bytes().all(|b| (0x20..=0x7e).contains(&b))
        && !value.starts_with(' ')
        && !value.ends_with(' ')
        && !value.contains("=?")
}

fn address_words(a: &Addr) -> Vec<String> {
    let name = match a.name {
        Some(name) if !name.is_empty() => name,
        _ => return vec![a.email.to_string()],
    };
    let mut quoted = String::from("\"");
    for c in name.chars() {
        if c == '"' || c == '\\' {
            quoted.push('\\');
        }
        quoted.push(c);
    }
    quoted.push('"');
    let mut words = if utf16_len(&quoted) <= 68 && ascii_header(name) {
        vec![quoted]
    } else {
        encoded_words(name)
    };
    words.push(format!("<{}>", a.email));
    words
}

fn address_list(addresses: &[Addr]) -> Vec<String> {
    let mut out = Vec::new();
    for (i, address) in addresses.iter().enumerate() {
        let mut words = address_words(address);
        if i + 1 < addresses.len() {
            if let Some(last) = words.last_mut() {
                last.push(',');
            }
        }
        out.extend(words);
    }
    out
}

/// `fold`: only between complete tokens; a long address or Message-ID stays intact.
fn fold(name: &str, words: &[String]) -> Res<String> {
    let bare = format!("{name}:");
    let mut line = bare.clone();
    let mut lines: Vec<String> = Vec::new();
    let mut encoded_line = false;
    for word in words {
        let encoded_word = word.starts_with("=?UTF-8?B?") && word.ends_with("?=");
        let limit = if encoded_line || encoded_word {
            76
        } else if line == bare {
            998
        } else {
            78
        };
        if line.len() + 1 + word.len() > limit {
            lines.push(std::mem::take(&mut line));
            encoded_line = false;
        }
        line.push(' ');
        line.push_str(word);
        encoded_line = encoded_line || encoded_word;
        if line.len() > if encoded_line { 76 } else { 998 } {
            return Err(Failure::Invariant("MIME header line too long"));
        }
    }
    lines.push(line);
    let mut out = lines.join(CRLF);
    out.push_str(CRLF);
    Ok(out)
}

fn is_plain_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')
}

/// `contentDisposition`: a plain token, or an RFC 2231 name with an ASCII fallback.
fn content_disposition(name: &str) -> String {
    if !name.is_empty() && name.chars().all(is_plain_name_char) {
        return format!("Content-Disposition: attachment; filename={name}{CRLF}");
    }
    let fallback: String = name
        .chars()
        .map(|c| if is_plain_name_char(c) { c } else { '_' })
        .collect();
    let mut chunks: Vec<String> = Vec::new();
    let mut chunk = String::from("UTF-8''");
    for c in name.chars() {
        let token = if is_plain_name_char(c) {
            c.to_string()
        } else {
            let mut buf = [0u8; 4];
            c.encode_utf8(&mut buf)
                .as_bytes()
                .iter()
                .map(|b| format!("%{b:02X}"))
                .collect()
        };
        if chunk.len() + token.len() > 60 {
            chunks.push(std::mem::take(&mut chunk));
        }
        chunk.push_str(&token);
    }
    chunks.push(chunk);
    let extended = if chunks.len() == 1 {
        format!(" filename*={}", chunks[0])
    } else {
        chunks
            .iter()
            .enumerate()
            .map(|(i, value)| format!(" filename*{i}*={value}"))
            .collect::<Vec<_>>()
            .join(&format!(";{CRLF}"))
    };
    format!("Content-Disposition: attachment;{CRLF} filename={fallback};{CRLF}{extended}{CRLF}")
}

/// `quotedPrintable`: the encoding when it is smaller than `ceiling`, else `None`.
fn quoted_printable(bytes: &[u8], ceiling: f64, framing: &str) -> Option<Vec<u8>> {
    let mut out: Vec<u8> = Vec::new();
    let mut line: Vec<u8> = Vec::with_capacity(80);
    let mut i = 0usize;
    macro_rules! flush {
        ($suffix:expr) => {{
            out.extend_from_slice(&line);
            out.extend_from_slice($suffix);
            out.extend_from_slice(b"\r\n");
            line.clear();
        }};
    }
    while i < bytes.len() {
        let byte = bytes[i];
        if byte == 13 && bytes.get(i + 1) == Some(&10) {
            flush!(b"");
            i += 1;
        } else {
            let white = byte == 9 || byte == 32;
            // Whitespace cannot end a physical line. A soft break itself ends in '='.
            let literal = if white {
                i + 1 < bytes.len() && bytes[i + 1] != 13
            } else {
                (33..=126).contains(&byte) && byte != 61
            };
            let mut escape = [0u8; 3];
            let token: &[u8] = if literal {
                escape[0] = byte;
                &escape[..1]
            } else {
                escape = [b'=', hex(byte >> 4), hex(byte & 15)];
                &escape
            };
            if line.len() + token.len() > 75 {
                flush!(b"=");
            }
            line.extend_from_slice(token);
        }
        if (out.len() + line.len()) as f64 >= ceiling {
            return None;
        }
        i += 1;
    }
    // A multipart delimiter owns its framing CRLF (RFC 2046). Never use it to complete a soft
    // break, or add a newline to the content of a single part.
    if ((out.len() + line.len() + framing.len()) as f64) < ceiling {
        out.extend_from_slice(&line);
        out.extend_from_slice(framing.as_bytes());
        Some(out)
    } else {
        None
    }
}

fn hex(nibble: u8) -> u8 {
    b"0123456789ABCDEF"[nibble as usize]
}

/// `canonicalMailText`, on UTF-8: CRLF, CR and LF all become CRLF.
fn canonical_text(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() + bytes.len() / 16 + 2);
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                out.extend_from_slice(b"\r\n");
                if bytes.get(i + 1) == Some(&b'\n') {
                    i += 1;
                }
            }
            b'\n' => out.extend_from_slice(b"\r\n"),
            b => out.push(b),
        }
        i += 1;
    }
    out
}

// ---------------------------------------------------------------------------------------------
// Date

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// `Number.isSafeInteger`.
fn is_safe_integer(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
}

/// `date.toUTCString().replace('GMT', '+0000')` for a year in 1900..=9999, or `None` otherwise.
fn http_date(date_at: f64) -> Option<String> {
    if !is_safe_integer(date_at) || date_at.abs() > 8.64e15 {
        return None;
    }
    let ms = date_at as i64;
    let days = ms.div_euclid(86_400_000);
    let of_day = ms.rem_euclid(86_400_000) / 1000;
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    if !(1900..=9999).contains(&year) {
        return None;
    }
    let weekday = (days + 4).rem_euclid(7) as usize;
    Some(format!(
        "{}, {:02} {} {:04} {:02}:{:02}:{:02} +0000",
        WEEKDAYS[weekday],
        day,
        MONTHS[(month - 1) as usize],
        year,
        of_day / 3600,
        of_day % 3600 / 60,
        of_day % 60
    ))
}

// ---------------------------------------------------------------------------------------------
// Threading

/// `threadingHeaders`: `(In-Reply-To, References)`.
fn threading_headers(input: &[&str], max: f64) -> (Option<String>, Option<String>) {
    let chain: Vec<&str> = input
        .iter()
        .copied()
        .filter(|id| is_safe_message_id(id))
        .collect();
    if chain.is_empty() {
        return (None, None);
    }
    let parent_safe = input.last().is_some_and(|id| is_safe_message_id(id));
    let parent = chain.len() - 1;
    let mut recent: Vec<usize> = Vec::new();
    let mut i = parent;
    while i >= 1 && recent.len() < REFERENCES_RECENT {
        recent.push(i);
        i -= 1;
    }
    let order: Vec<usize> = if parent == 0 {
        vec![0]
    } else {
        let mut order = vec![parent, 0];
        order.extend(recent.iter().skip(1));
        order
    };
    let mut kept = vec![false; chain.len()];
    let mut total: i64 = -1; // No separator before the first id.
    for i in order {
        let size = chain[i].len() as i64;
        if size as f64 > max {
            continue;
        }
        if (total + 1 + size) as f64 > max {
            if i == 0 {
                continue; // The first id did not fit next to the parent; the recent run may still.
            }
            break;
        }
        kept[i] = true;
        total += 1 + size;
    }
    let references: Vec<&str> = chain
        .iter()
        .enumerate()
        .filter(|(i, _)| kept[*i])
        .map(|(_, id)| *id)
        .collect();
    let in_reply_to =
        (parent_safe && chain[parent].len() as f64 <= max).then(|| chain[parent].to_string());
    let references = (!references.is_empty()).then(|| references.join(" "));
    (in_reply_to, references)
}

/// `requestHeaders`.
fn request_headers(input: &Input, references: Option<&str>) -> (Option<String>, Option<String>) {
    let mut chain: Vec<&str> = references
        .map(|r| r.split(' ').filter(|id| !id.is_empty()).collect())
        .unwrap_or_default();
    let parent = input.in_reply_to.unwrap_or("");
    // The stored snapshot may already end in the parent. Keep an empty last slot when the parent
    // is unknown so no ancestor becomes In-Reply-To.
    if chain.last().copied() != Some(parent) {
        chain.push(parent);
    }
    threading_headers(&chain, input.limits.header_value_bytes)
}

// ---------------------------------------------------------------------------------------------
// Wire values

/// `sendMimeBoundary`.
fn send_mime_boundary(send_id: &str) -> String {
    format!("=_km_{send_id}")
}

/// `sendMimeMessageId`.
fn send_mime_message_id(send_id: &str, email: &str) -> String {
    let domain = match email.rfind('@') {
        Some(at) => &email[at + 1..],
        None => email,
    };
    format!("<{send_id}@{domain}>")
}

/// `isSendMimeBoundary`.
pub fn is_send_mime_boundary(boundary: &str) -> bool {
    let b = boundary.as_bytes();
    let bchar = |c: u8| c.is_ascii_alphanumeric() || b"'()+_,./:=?-".contains(&c);
    boundary.contains("=_")
        && !has_header_control(boundary)
        && (1..=70).contains(&b.len())
        && bchar(b[b.len() - 1])
        && b[..b.len() - 1].iter().all(|&c| bchar(c) || c == b' ')
}

fn valid_send_id(send_id: &str) -> bool {
    (1..=64).contains(&send_id.len())
        && send_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

/// `attachmentType`.
fn attachment_type(kind: &str) -> String {
    let ok = utf16_len(kind) <= 127 && {
        let mut halves = kind.splitn(2, '/');
        let (a, b) = (halves.next().unwrap_or(""), halves.next().unwrap_or("\0"));
        let token = |s: &str| {
            !s.is_empty()
                && s.bytes().all(|c| {
                    c.is_ascii_alphanumeric()
                        || matches!(
                            c,
                            b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
                        )
                })
        };
        token(a) && token(b)
    };
    if ok {
        kind.to_string()
    } else {
        OPAQUE_TYPE.to_string()
    }
}

/// `storedAttachmentType`.
fn stored_attachment_type(kind: &str) -> String {
    let lower = kind.to_ascii_lowercase();
    if lower.starts_with("multipart/")
        || lower.starts_with("message/")
        || lower == "text/calendar"
        || lower == "application/ics"
    {
        OPAQUE_TYPE.to_string()
    } else {
        kind.to_string()
    }
}

// ---------------------------------------------------------------------------------------------
// The plan

/// Collects the pieces of the message in order, counting their encoded size the way `planV1`'s
/// `encodedSize` reduction does.
struct Pieces {
    keep: bool,
    total: f64,
    literal: Vec<u8>,
    parts: Vec<(usize, u32, f64)>,
}

impl Pieces {
    fn str(&mut self, s: &str) {
        self.total += s.len() as f64;
        if self.keep {
            self.literal.extend_from_slice(s.as_bytes());
        }
    }

    fn bytes(&mut self, b: &[u8]) {
        self.total += b.len() as f64;
        if self.keep {
            self.literal.extend_from_slice(b);
        }
    }

    /// A text body sent as base64.
    fn base64(&mut self, source: &[u8]) {
        self.total += base64_size(source.len() as f64);
        if self.keep {
            write_base64_lines(source, &mut self.literal);
        }
    }

    fn part(&mut self, index: u32, size: f64) {
        self.total += base64_size(size);
        self.parts.push((self.literal.len(), index, size));
    }
}

/// `textPart`: the part headers and its body.
fn text_part(pieces: &mut Pieces, value: &str, multipart: bool, kind: &str) {
    let bytes = canonical_text(value);
    let ceiling =
        base64_size(bytes.len() as f64) + BASE64_HEADER.len() as f64 - QP_HEADER.len() as f64;
    let qp = quoted_printable(&bytes, ceiling, if multipart { CRLF } else { "" });
    match qp {
        Some(body) => {
            pieces.str(kind);
            pieces.str(QP_HEADER);
            pieces.str(CRLF);
            pieces.bytes(&body);
        }
        None => {
            pieces.str(kind);
            pieces.str(BASE64_HEADER);
            pieces.str(CRLF);
            pieces.base64(&bytes);
        }
    }
}

/// `planV1`, with `checkedPlan`'s size limit and the cleaning of `mailbox-send-mime.ts`.
pub fn plan(mut input: Input) -> Res<Plan> {
    let mut cleaned_references: Option<String> = None;
    if input.clean {
        cleaned_references = clean_message(&mut input);
        // `inputFor` runs after the cleaning.
        if input.reply_to.len() > 1 {
            return Err(Failure::Invariant("More than one frozen Reply-To address"));
        }
    }
    let references: Option<&str> = if input.clean {
        cleaned_references.as_deref()
    } else {
        input.references
    };
    let limits = input.limits;

    // `plan()`'s switch.
    let html = if input.version == SEND_MIME_VERSION {
        None
    } else if input.version == LINK_SEND_MIME_VERSION {
        input.html
    } else {
        return Err(Failure::Invariant("Unsupported MIME builder version"));
    };

    let from = input.from.clone();
    check_address(&from, "/from", "invalid_sender", &limits)?;
    check_header(input.subject, "/subject".to_string(), true)?;
    if exceeds_utf8(input.subject, limits.subject_bytes) {
        return invalid("/subject".to_string(), "too_long");
    }
    let frozen_reply_to = input.reply_to.first().cloned();
    if let Some(reply_to) = &frozen_reply_to {
        check_address(reply_to, "/replyTo", "invalid_header", &limits)?;
    }
    let recipients = (input.to.len() + input.cc.len() + input.bcc.len()) as f64;
    if recipients == 0.0 {
        return fail("invalid_recipients");
    }
    if recipients > limits.recipients_per_message {
        return fail_limit("too_many_recipients", limits.recipients_per_message);
    }
    for (key, list) in [("to", &input.to), ("cc", &input.cc), ("bcc", &input.bcc)] {
        for (i, address) in list.iter().enumerate() {
            check_address(
                address,
                &format!("/{key}/{i}"),
                "invalid_recipients",
                &limits,
            )?;
        }
    }
    if input.attachments.len() as f64 > limits.attachments_per_message {
        return fail_limit("too_many_attachments", limits.attachments_per_message);
    }
    let mut files: Vec<(String, String, f64)> = Vec::with_capacity(input.attachments.len());
    for (i, attachment) in input.attachments.iter().enumerate() {
        check_header(&attachment.name, format!("/attachments/{i}/name"), false)?;
        if attachment.name.is_empty() || exceeds_utf8(&attachment.name, 255.0) {
            return invalid(format!("/attachments/{i}/name"), "invalid");
        }
        check_header(&attachment.kind, format!("/attachments/{i}/type"), true)?;
        let size = attachment.size;
        if !is_safe_integer(size) || size < 0.0 {
            return Err(Failure::Invariant("Invalid MIME attachment size"));
        }
        files.push((
            attachment.name.clone(),
            attachment_type(&attachment.kind),
            size,
        ));
    }

    let Some(date) = http_date(input.date_at) else {
        return Err(Failure::Invariant("Invalid frozen MIME date"));
    };
    if input.send_id.is_some_and(|id| !valid_send_id(id)) {
        return Err(Failure::Invariant("Invalid frozen send ID"));
    }
    let boundary: String;
    let message_id: String;
    match input.send_id {
        None => {
            // A missing wire value makes the TypeScript throw a TypeError; it runs instead.
            boundary = input.boundary.ok_or(Failure::Unsupported)?.to_string();
            message_id = input.message_id.ok_or(Failure::Unsupported)?.to_string();
        }
        Some(send_id) => {
            boundary = input
                .boundary
                .map_or_else(|| send_mime_boundary(send_id), str::to_string);
            message_id = input
                .message_id
                .map_or_else(|| send_mime_message_id(send_id, from.email), str::to_string);
        }
    }
    if !is_safe_message_id(&message_id)
        || has_header_control(&message_id)
        || !is_send_mime_boundary(&boundary)
    {
        return Err(Failure::Invariant("Invalid frozen MIME wire values"));
    }
    let (in_reply_to, references_header) = request_headers(&input, references);

    let keep = input.mode == Mode::Build;
    let mut p = Pieces {
        keep,
        total: 0.0,
        literal: Vec::new(),
        parts: Vec::new(),
    };
    p.str(&fold("From", &address_words(&from))?);
    if !input.to.is_empty() {
        p.str(&fold("To", &address_list(&input.to))?);
    }
    if !input.cc.is_empty() {
        p.str(&fold("Cc", &address_list(&input.cc))?);
    }
    let subject_words: Vec<String> = if input.subject.is_empty() {
        Vec::new()
    } else if utf16_len(input.subject) <= 69 && ascii_header(input.subject) {
        vec![input.subject.to_string()]
    } else {
        encoded_words(input.subject)
    };
    p.str(&fold("Subject", &subject_words)?);
    p.str(&format!("Date: {date}{CRLF}"));
    p.str(&format!("Message-ID: {message_id}{CRLF}"));
    for (name, value) in [
        ("In-Reply-To", &in_reply_to),
        ("References", &references_header),
    ] {
        if let Some(value) = value {
            let words: Vec<String> = value.split(' ').map(str::to_string).collect();
            p.str(&fold(name, &words)?);
        }
    }
    if let Some(reply_to) = &frozen_reply_to {
        p.str(&fold("Reply-To", &address_words(reply_to))?);
    }
    p.str(&format!("MIME-Version: 1.0{CRLF}"));
    if !files.is_empty() {
        p.str(&format!(
            "Content-Type: multipart/mixed; boundary=\"{boundary}\"{CRLF}{CRLF}--{boundary}{CRLF}"
        ));
    }
    let multipart = !files.is_empty() || html.is_some();
    match html {
        None => text_part(&mut p, input.text, multipart, TEXT_TYPE),
        Some(html) => {
            let Some(rest) = boundary.strip_prefix("=_km_") else {
                return Err(Failure::Invariant("Invalid linked MIME boundary"));
            };
            let alt = format!("=_ka_{rest}");
            p.str(&format!(
                "Content-Type: multipart/alternative; boundary=\"{alt}\"{CRLF}{CRLF}--{alt}{CRLF}"
            ));
            text_part(&mut p, input.text, true, TEXT_TYPE);
            p.str(&format!("--{alt}{CRLF}"));
            text_part(&mut p, html, true, HTML_TYPE);
            p.str(&format!("--{alt}--{CRLF}"));
        }
    }
    for (i, (name, kind, size)) in files.iter().enumerate() {
        p.str(&format!(
            "--{boundary}{CRLF}Content-Type: {}{CRLF}",
            stored_attachment_type(kind)
        ));
        p.str(BASE64_HEADER);
        p.str(&content_disposition(name));
        p.str(CRLF);
        p.part(i as u32, *size);
    }
    if !files.is_empty() {
        p.str(&format!("--{boundary}--{CRLF}"));
    }

    let encoded_size = p.total;
    if input.mode != Mode::Size && encoded_size > limits.outbound_message_bytes {
        return fail_limit("message_too_large", limits.outbound_message_bytes);
    }
    if keep {
        // The literal bytes and the parts' base64 must be exactly the size the plan promised.
        let parts: f64 = p
            .parts
            .iter()
            .fold(0.0, |sum, part| sum + base64_size(part.2));
        // Above 2^53 an f64 sum depends on the order it is taken in; the caller's own allocation
        // fails first, as the TypeScript's does.
        if encoded_size <= 9_007_199_254_740_991.0 && p.literal.len() as f64 + parts != encoded_size
        {
            return Err(Failure::Invariant("MIME size plan mismatch"));
        }
    }
    Ok(Plan {
        encoded_size,
        in_reply_to,
        references: references_header,
        files: files
            .into_iter()
            .map(|(name, kind, _)| (name, kind))
            .collect(),
        literal: p.literal,
        parts: p.parts,
    })
}

// ---------------------------------------------------------------------------------------------
// Wire format between the Worker and the module

/// A cursor over the request bytes. A short or malformed buffer is the caller's bug and ends the
/// call with `STATUS_BAD_INPUT`, so the TypeScript runs.
pub struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Reader { buf, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        let slice = self.buf.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }

    fn u8(&mut self) -> Option<u8> {
        self.take(1).map(|b| b[0])
    }

    fn u32(&mut self) -> Option<u32> {
        self.take(4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn f64(&mut self) -> Option<f64> {
        let b = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(b);
        Some(f64::from_le_bytes(a))
    }

    fn str(&mut self) -> Option<&'a str> {
        let n = self.u32()? as usize;
        std::str::from_utf8(self.take(n)?).ok()
    }

    fn opt_str(&mut self) -> Option<Option<&'a str>> {
        match self.u8()? {
            0 => Some(None),
            1 => Some(Some(self.str()?)),
            _ => None,
        }
    }

    fn addr(&mut self) -> Option<Addr<'a>> {
        let name = self.opt_str()?;
        let email = self.str()?;
        Some(Addr { name, email })
    }

    fn addrs(&mut self) -> Option<Vec<Addr<'a>>> {
        let n = self.u32()? as usize;
        // Every address takes at least five bytes.
        if n > self.buf.len().saturating_sub(self.pos) / 5 {
            return None;
        }
        (0..n).map(|_| self.addr()).collect()
    }

    fn at_end(&self) -> bool {
        self.pos == self.buf.len()
    }
}

/// Parses a request. Layout (little endian): mode u8 (0 size, 1 build, 2 request), clean u8,
/// version f64, seven limits f64, dateAt f64, sendId, messageId and boundary (optional strings),
/// from, to, cc, bcc and replyTo (addresses), subject, text, html, inReplyTo and references,
/// then the attachments (u32 count; name, type, size f64). A string is a u32 length and UTF-8
/// bytes; an optional string a presence byte first; an address an optional name then the email.
pub fn parse_input(buf: &[u8]) -> Option<Input<'_>> {
    let mut r = Reader::new(buf);
    let mode = match r.u8()? {
        0 => Mode::Size,
        1 => Mode::Build,
        2 => Mode::Request,
        _ => return None,
    };
    let clean = match r.u8()? {
        0 => false,
        1 => true,
        _ => return None,
    };
    let version = r.f64()?;
    let limits = Limits {
        outbound_message_bytes: r.f64()?,
        recipients_per_message: r.f64()?,
        attachments_per_message: r.f64()?,
        header_value_bytes: r.f64()?,
        subject_bytes: r.f64()?,
        display_name_bytes: r.f64()?,
        address_bytes: r.f64()?,
    };
    let date_at = r.f64()?;
    let send_id = r.opt_str()?;
    let message_id = r.opt_str()?;
    let boundary = r.opt_str()?;
    let from = r.addr()?;
    let to = r.addrs()?;
    let cc = r.addrs()?;
    let bcc = r.addrs()?;
    let reply_to = r.addrs()?;
    let subject = r.str()?;
    let text = r.str()?;
    let html = r.opt_str()?;
    let in_reply_to = r.opt_str()?;
    let references = r.opt_str()?;
    let count = r.u32()? as usize;
    // Each attachment is at least two string lengths and a size: 16 bytes.
    if count > buf.len().saturating_sub(r.pos) / 16 {
        return None;
    }
    let mut attachments = Vec::with_capacity(count);
    for _ in 0..count {
        let name = r.str()?.to_string();
        let kind = r.str()?.to_string();
        let size = r.f64()?;
        attachments.push(Attachment { name, kind, size });
    }
    if !r.at_end() {
        return None;
    }
    Some(Input {
        mode,
        clean,
        version,
        limits,
        date_at,
        send_id,
        message_id,
        boundary,
        from,
        to,
        cc,
        bcc,
        reply_to,
        subject,
        text,
        html,
        in_reply_to,
        references,
        attachments,
    })
}

pub const STATUS_OK: u8 = 0;
pub const STATUS_MIME_ERROR: u8 = 1;
pub const STATUS_INVARIANT: u8 = 2;
pub const STATUS_BAD_INPUT: u8 = 255;

fn put_u32(out: &mut Vec<u8>, n: usize) {
    out.extend_from_slice(&(n as u32).to_le_bytes());
}

fn put_str(out: &mut Vec<u8>, s: &str) {
    put_u32(out, s.len());
    out.extend_from_slice(s.as_bytes());
}

fn put_opt(out: &mut Vec<u8>, s: &Option<String>) {
    match s {
        Some(s) => {
            out.push(1);
            put_str(out, s);
        }
        None => out.push(0),
    }
}

/// Runs a request and encodes the answer. Layout: status u8, then
/// - ok: encodedSize f64, In-Reply-To and References (optional strings), the files (u32 count;
///   name, type), the parts (u32 count; literal offset u32, index u32, size f64), then the
///   literal (u32 length and bytes);
/// - mime error: code, an optional field error (field, code) and an optional limit f64;
/// - invariant error: the message.
pub fn run(buf: &[u8], out: &mut Vec<u8>) {
    out.clear();
    let Some(input) = parse_input(buf) else {
        out.push(STATUS_BAD_INPUT);
        return;
    };
    let mode = input.mode;
    match plan(input) {
        Ok(plan) => {
            out.push(STATUS_OK);
            out.extend_from_slice(&plan.encoded_size.to_le_bytes());
            put_opt(out, &plan.in_reply_to);
            put_opt(out, &plan.references);
            put_u32(out, plan.files.len());
            for (name, kind) in &plan.files {
                put_str(out, name);
                put_str(out, kind);
            }
            put_u32(out, plan.parts.len());
            for (at, index, size) in &plan.parts {
                put_u32(out, *at);
                out.extend_from_slice(&index.to_le_bytes());
                out.extend_from_slice(&size.to_le_bytes());
            }
            if mode == Mode::Build {
                put_u32(out, plan.literal.len());
                out.extend_from_slice(&plan.literal);
            } else {
                put_u32(out, 0);
            }
        }
        Err(Failure::Mime { code, field, limit }) => {
            out.push(STATUS_MIME_ERROR);
            put_str(out, code);
            match field {
                Some((field, code)) => {
                    out.push(1);
                    put_str(out, &field);
                    put_str(out, code);
                }
                None => out.push(0),
            }
            match limit {
                Some(limit) => {
                    out.push(1);
                    out.extend_from_slice(&limit.to_le_bytes());
                }
                None => out.push(0),
            }
        }
        Err(Failure::Invariant(message)) => {
            out.push(STATUS_INVARIANT);
            put_str(out, message);
        }
        Err(Failure::Unsupported) => {
            out.clear();
            out.push(STATUS_BAD_INPUT);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(bytes: &[u8]) -> String {
        let mut out = Vec::new();
        write_base64_lines(bytes, &mut out);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn base64_lines_match_the_frozen_layout() {
        assert_eq!(b64(b""), "\r\n");
        assert_eq!(b64(b"M"), "TQ==\r\n");
        assert_eq!(b64(b"Ma"), "TWE=\r\n");
        assert_eq!(b64(b"Man"), "TWFu\r\n");
        let line = vec![0xffu8; 57];
        assert_eq!(b64(&line), format!("{}\r\n", "/".repeat(76)));
        let two = vec![0xffu8; 58];
        assert_eq!(b64(&two), format!("{}\r\n/w==\r\n", "/".repeat(76)));
        for n in [0.0, 1.0, 2.0, 3.0, 56.0, 57.0, 58.0, 114.0, 115.0] {
            assert_eq!(b64(&vec![7u8; n as usize]).len() as f64, base64_size(n));
        }
    }

    #[test]
    fn dates_match_to_utc_string() {
        // new Date(Date.UTC(2026, 0, 2, 3, 4, 5)).toUTCString()
        assert_eq!(
            http_date(1_767_323_045_000.0).unwrap(),
            "Fri, 02 Jan 2026 03:04:05 +0000"
        );
        assert_eq!(http_date(0.0).unwrap(), "Thu, 01 Jan 1970 00:00:00 +0000");
        assert_eq!(
            http_date(-2_208_988_800_000.0).unwrap(),
            "Mon, 01 Jan 1900 00:00:00 +0000"
        );
        assert!(http_date(-2_208_988_800_001.0).is_none());
        assert_eq!(
            http_date(253_402_300_799_999.0).unwrap(),
            "Fri, 31 Dec 9999 23:59:59 +0000"
        );
        assert!(http_date(253_402_300_800_000.0).is_none());
        assert!(http_date(1.5).is_none());
        assert!(http_date(f64::NAN).is_none());
        // A leap day.
        assert_eq!(
            http_date(1_709_164_800_000.0).unwrap(),
            "Thu, 29 Feb 2024 00:00:00 +0000"
        );
    }

    #[test]
    fn boundaries_and_ids() {
        assert!(is_send_mime_boundary("=_km_send_001"));
        assert!(!is_send_mime_boundary("=_km_trailing "));
        assert!(!is_send_mime_boundary("no-marker"));
        assert!(!is_send_mime_boundary(""));
        assert!(!is_send_mime_boundary(&format!("=_{}", "a".repeat(69))));
        assert!(is_send_mime_boundary(&format!("=_{}", "a".repeat(68))));
        assert!(is_safe_message_id("<a@b>"));
        assert!(!is_safe_message_id("<a b@c>"));
        assert!(!is_safe_message_id("<>"));
        assert!(!is_safe_message_id("<a<b>"));
        assert!(!is_safe_message_id("<é@x>"));
    }

    #[test]
    fn quoted_printable_edges() {
        let qp = |s: &str, framing: &str| {
            quoted_printable(s.as_bytes(), 1e9, framing).map(|b| String::from_utf8(b).unwrap())
        };
        assert_eq!(qp("a b\r\n", "").unwrap(), "a b\r\n");
        assert_eq!(qp("a \r\n", "").unwrap(), "a=20\r\n");
        assert_eq!(qp("a=b", "\r\n").unwrap(), "a=3Db\r\n");
        assert_eq!(qp("é", "").unwrap(), "=C3=A9");
        assert!(quoted_printable(b"abc", 3.0, "").is_none());
    }

    #[test]
    fn disposition_matches() {
        assert_eq!(
            content_disposition("plain.txt"),
            "Content-Disposition: attachment; filename=plain.txt\r\n"
        );
        assert_eq!(
            content_disposition("a\"b.txt"),
            "Content-Disposition: attachment;\r\n filename=a_b.txt;\r\n filename*=UTF-8''a%22b.txt\r\n"
        );
    }

    #[test]
    fn threading_keeps_first_and_newest() {
        let ids: Vec<String> = (0..12)
            .map(|i| format!("<{i:03}.{}@example.net>", "x".repeat(180)))
            .collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let (parent, references) = threading_headers(&refs, 2048.0);
        assert_eq!(parent.as_deref(), Some(refs[11]));
        let kept: Vec<&str> = references.as_deref().unwrap().split(' ').collect();
        assert_eq!(kept.len(), 10);
        assert_eq!(kept[0], refs[0]);
        assert_eq!(kept[9], refs[11]);
        assert_eq!(threading_headers(&[], 2048.0), (None, None));
    }
}
