//! The WHATWG URL parse that `isWebUrl` and `isAnchorUrl` ask `URL.parse` for.
//!
//! Callers have already refused every control character, space and backslash and checked the
//! scheme prefix, so the only ways the parse can fail are the host and the port.
//!
//! The `url` crate (through `idna`) uses a newer Unicode table than the Node 24 (ada) the
//! TypeScript runs on. Where the crate is stricter, the result is a dropped link, which is
//! safe. Where the crate accepts a code point that Node rejects, the host check below rejects
//! it too, so the Rust never lets through a host the TypeScript refuses.

use url::Url;

/// Code points the crate accepts in some host position or beside some right-to-left letter that
/// Node 24 rejects: assigned after Node's Unicode tables, or given a bidi class that Node's
/// table lacks. Found by probing every code point in about eighty host shapes. Sorted, inclusive.
const NEWER_THAN_NODE: [(u32, u32); 123] = [
    (0x558, 0x558),
    (0x58B, 0x58C),
    (0x5C8, 0x5C9),
    (0x61D, 0x61D),
    (0x870, 0x88F),
    (0x897, 0x89F),
    (0x8B5, 0x8B5),
    (0x8C8, 0x8D2),
    (0xB53, 0xB54),
    (0xC3C, 0xC3C),
    (0xECE, 0xECE),
    (0x1AC1, 0x1AF0),
    (0x1DFA, 0x1DFA),
    (0x200C, 0x200C),
    (0x208F, 0x208F),
    (0x209D, 0x209F),
    (0x20C0, 0x20C4),
    (0x2427, 0x2429),
    (0x2B96, 0x2B96),
    (0x2E53, 0x2E5D),
    (0x2E60, 0x2E63),
    (0x31E4, 0x31E5),
    (0xA7DD, 0xA7DD),
    (0xA7E2, 0xA7E2),
    (0xAB6C, 0xAB6D),
    (0xFBC2, 0xFBD2),
    (0xFD40, 0xFD4F),
    (0xFD90, 0xFD91),
    (0xFDC8, 0xFDCF),
    (0xFDFE, 0xFDFF),
    (0x107BB, 0x107BF),
    (0x10940, 0x10959),
    (0x10D40, 0x10D65),
    (0x10D69, 0x10D85),
    (0x10D8E, 0x10D8F),
    (0x10EC2, 0x10EC7),
    (0x10EC9, 0x10EEE),
    (0x10EF0, 0x10EFF),
    (0x10F70, 0x10F89),
    (0x11070, 0x11070),
    (0x11073, 0x11074),
    (0x110C2, 0x110C2),
    (0x11241, 0x11241),
    (0x113BB, 0x113C0),
    (0x113CE, 0x113CE),
    (0x113D0, 0x113D0),
    (0x113D2, 0x113D2),
    (0x113E1, 0x113E2),
    (0x11B0A, 0x11B0A),
    (0x11B60, 0x11B60),
    (0x11B62, 0x11B64),
    (0x11B66, 0x11B66),
    (0x11DF0, 0x11DF1),
    (0x11F00, 0x11F01),
    (0x11F36, 0x11F3A),
    (0x11F40, 0x11F40),
    (0x11F42, 0x11F42),
    (0x11F5A, 0x11F5A),
    (0x1246F, 0x1246F),
    (0x12475, 0x1247F),
    (0x12550, 0x12686),
    (0x13440, 0x13440),
    (0x13447, 0x13455),
    (0x1611E, 0x16129),
    (0x1612D, 0x1612F),
    (0x18CD6, 0x18CDA),
    (0x18D1F, 0x18D20),
    (0x18E00, 0x19191),
    (0x191A0, 0x191D2),
    (0x1B123, 0x1B128),
    (0x1B168, 0x1B168),
    (0x1CC00, 0x1CCD5),
    (0x1CCFA, 0x1CCFC),
    (0x1CD00, 0x1CEB3),
    (0x1CEBA, 0x1CED0),
    (0x1CED2, 0x1CED4),
    (0x1CEDD, 0x1CEFD),
    (0x1CF00, 0x1CF2D),
    (0x1CF30, 0x1CF46),
    (0x1D127, 0x1D128),
    (0x1D1E9, 0x1D1FF),
    (0x1D250, 0x1D281),
    (0x1D6A6, 0x1D6A6),
    (0x1DB00, 0x1DB1C),
    (0x1DF1F, 0x1DF24),
    (0x1DF2B, 0x1DF81),
    (0x1DF90, 0x1DF96),
    (0x1DFCD, 0x1DFFF),
    (0x1E08F, 0x1E08F),
    (0x1E2AE, 0x1E2AE),
    (0x1E4EC, 0x1E4EF),
    (0x1E5EE, 0x1E5EF),
    (0x1E6E3, 0x1E6E3),
    (0x1E6E6, 0x1E6E6),
    (0x1E6EE, 0x1E6EF),
    (0x1E6F5, 0x1E6F5),
    (0x1F1AE, 0x1F1AE),
    (0x1F6D8, 0x1F6D9),
    (0x1F6DC, 0x1F6DF),
    (0x1F774, 0x1F77F),
    (0x1F7D9, 0x1F7DB),
    (0x1F7F0, 0x1F7FF),
    (0x1F8B2, 0x1F8BB),
    (0x1F8C0, 0x1F8C1),
    (0x1F8D0, 0x1F8D8),
    (0x1F979, 0x1F979),
    (0x1F9CC, 0x1F9CC),
    (0x1FA54, 0x1FA57),
    (0x1FA75, 0x1FA77),
    (0x1FA7B, 0x1FA7C),
    (0x1FA87, 0x1FA8F),
    (0x1FAA9, 0x1FAAF),
    (0x1FAB7, 0x1FABF),
    (0x1FAC3, 0x1FAC6),
    (0x1FAC8, 0x1FAC8),
    (0x1FACC, 0x1FACF),
    (0x1FAD7, 0x1FADD),
    (0x1FADF, 0x1FAEB),
    (0x1FAEF, 0x1FAFA),
    (0x1FBCB, 0x1FBEF),
    (0x1FBFA, 0x1FBFA),
    (0x2B81E, 0x2B81E),
    (0x3D000, 0x3FC3F),
];

fn is_newer_than_node(c: char) -> bool {
    let c = c as u32;
    NEWER_THAN_NODE
        .binary_search_by(|&(low, high)| {
            if c < low {
                core::cmp::Ordering::Greater
            } else if c > high {
                core::cmp::Ordering::Less
            } else {
                core::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

/// `URL.parse(value)` for a value that starts with `http://` or `https://`: whether it parses.
pub fn parses_as_web_url(value: &[u16]) -> bool {
    let text = String::from_utf16_lossy(value);
    if raw_host_has_newer_code_point(&text) {
        return false;
    }
    Url::parse(&text).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https") && !host_has_newer_code_point(&url)
    })
}

/// `URL.parse(value)?.protocol === 'mailto:'` for a value that starts with `mailto:`.
pub fn parses_as_mailto_url(value: &[u16]) -> bool {
    parse(value).is_some_and(|url| url.scheme() == "mailto" && !authority_lacks_host(value))
}

/// A `USVString` conversion (a lone surrogate becomes U+FFFD) and a parse.
fn parse(value: &[u16]) -> Option<Url> {
    Url::parse(&String::from_utf16_lossy(value)).ok()
}

/// Whether the host of a `scheme://authority` text holds a code point from `NEWER_THAN_NODE`,
/// literally or as a percent-escaped UTF-8 sequence. This sees the code points before the UTS 46
/// mapping, which can turn a new code point into an old one.
fn raw_host_has_newer_code_point(text: &str) -> bool {
    let Some((_, rest)) = text.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    if host.is_ascii() && !host.contains('%') {
        return false;
    }
    let raw = host.as_bytes();
    let mut bytes = Vec::with_capacity(raw.len());
    let mut i = 0;
    while let Some(&byte) = raw.get(i) {
        match raw.get(i + 1..i + 3) {
            Some(&[high, low])
                if byte == b'%' && high.is_ascii_hexdigit() && low.is_ascii_hexdigit() =>
            {
                bytes.push(hex(high) << 4 | hex(low));
                i += 3;
            }
            _ => {
                bytes.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&bytes)
        .chars()
        .any(is_newer_than_node)
}

fn hex(digit: u8) -> u8 {
    match digit {
        b'0'..=b'9' => digit - b'0',
        b'a'..=b'f' => digit - b'a' + 10,
        _ => digit - b'A' + 10,
    }
}

/// Whether a parsed special-scheme host holds a code point from `NEWER_THAN_NODE`. The parse has
/// already applied the UTS 46 mapping, so every non-ASCII label is an `xn--` label here: decode
/// each one and look at its code points. A label that does not decode is refused.
fn host_has_newer_code_point(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    host.split('.').any(|label| {
        let Some(encoded) = label.strip_prefix("xn--") else {
            return false;
        };
        match decode_punycode(encoded) {
            Some(decoded) => decoded.into_iter().any(is_newer_than_node),
            None => true,
        }
    })
}

const SKEW: u32 = 38;
const DAMP: u32 = 700;

/// RFC 3492 decoding of the part of a label after `xn--`, with checked arithmetic. `None` for any
/// malformed input.
fn decode_punycode(input: &str) -> Option<Vec<char>> {
    const BASE: u32 = 36;
    const T_MIN: u32 = 1;
    const T_MAX: u32 = 26;
    let (basic, extended) = match input.rfind('-') {
        Some(at) => (input.get(..at)?, input.get(at + 1..)?),
        None => ("", input),
    };
    if !basic.is_ascii() {
        return None;
    }
    let mut output: Vec<char> = basic.chars().collect();
    let mut n: u32 = 128;
    let mut bias: u32 = 72;
    let mut i: u32 = 0;
    let mut digits = extended.bytes().peekable();
    while digits.peek().is_some() {
        let old_i = i;
        let mut weight: u32 = 1;
        let mut k = BASE;
        loop {
            let digit = match digits.next()? {
                byte @ b'a'..=b'z' => u32::from(byte - b'a'),
                byte @ b'A'..=b'Z' => u32::from(byte - b'A'),
                byte @ b'0'..=b'9' => u32::from(byte - b'0') + 26,
                _ => return None,
            };
            i = i.checked_add(digit.checked_mul(weight)?)?;
            let threshold = if k <= bias {
                T_MIN
            } else if k >= bias + T_MAX {
                T_MAX
            } else {
                k - bias
            };
            if digit < threshold {
                break;
            }
            weight = weight.checked_mul(BASE - threshold)?;
            k = k.checked_add(BASE)?;
        }
        let length = u32::try_from(output.len()).ok()?.checked_add(1)?;
        bias = adapt(i - old_i, length, old_i == 0);
        n = n.checked_add(i / length)?;
        i %= length;
        output.insert(usize::try_from(i).ok()?, char::from_u32(n)?);
        i += 1;
    }
    Some(output)
}

/// The bias adaptation of RFC 3492 section 6.1.
fn adapt(delta: u32, points: u32, first: bool) -> u32 {
    let mut delta = if first { delta / DAMP } else { delta / 2 };
    delta += delta / points;
    let mut k = 0;
    while delta > ((36 - 1) * 26) / 2 {
        delta /= 36 - 1;
        k += 36;
    }
    k + (36 * delta) / (delta + SKEW)
}

/// The WHATWG authority state fails a credential or a port after an empty host, for every scheme,
/// but the crate accepts them for a scheme that is not special (`mailto://@`, `mailto://:80`).
/// Only a value that is `mailto://` followed by an authority has one.
fn authority_lacks_host(value: &[u16]) -> bool {
    let text = String::from_utf16_lossy(value);
    let Some(rest) = text
        .get(..9)
        .filter(|scheme| scheme.eq_ignore_ascii_case("mailto://"))
        .and_then(|_| text.get(9..))
    else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    match authority.rsplit_once('@') {
        Some((_, host)) => host.is_empty() || host.starts_with(':'),
        None => authority.starts_with(':'),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn punycode_decodes_known_labels() {
        let text =
            |label: &str| decode_punycode(label).map(|chars| chars.into_iter().collect::<String>());
        assert_eq!(text("bcher-kva").as_deref(), Some("b\u{fc}cher"));
        assert_eq!(
            text("80ak6aa92e").as_deref(),
            Some("\u{430}\u{440}\u{440}\u{4cf}\u{435}")
        );
        assert_eq!(text("49a").as_deref(), Some("\u{567}"));
        assert_eq!(text("").as_deref(), Some(""));
        assert_eq!(text("99999999999999").as_deref(), None);
    }

    #[test]
    fn a_host_in_the_newer_table_is_refused() {
        let url = Url::parse("http://\u{558}/").unwrap();
        assert_eq!(url.host_str(), Some("xn--49a"));
        assert!(raw_host_has_newer_code_point("http://\u{558}/"));
        assert!(raw_host_has_newer_code_point("http://a@%D5%98/"));
        assert!(!raw_host_has_newer_code_point("http://a/\u{558}"));
        assert!(!host_has_newer_code_point(
            &Url::parse("http://b\u{fc}cher.example/").unwrap()
        ));
    }
}
