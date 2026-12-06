//! Port of `contracts/mail-api/src/headers.ts`.
//!
//! All inputs are `&str`, so valid Unicode. A JavaScript string may hold a lone surrogate, which a
//! Rust `&str` cannot; the behaviour for such input is not specified here and the function vectors
//! never contain one. (`attachmentDisposition` turns lone surrogates into U+FFFD in TypeScript;
//! that step has nothing to do here.)

use serde::Serialize;

/// The longest id we repeat: `In-Reply-To: <id>` must fit one 998-octet line.
pub const MESSAGE_ID_MAX: usize = 998 - "In-Reply-To: ".len();

/// How many of the most recent ids `References` keeps after the first one.
pub const REFERENCES_RECENT: usize = 10;

/// Control characters (category Cc) other than horizontal tab.
pub fn has_header_control(text: &str) -> bool {
    text.chars()
        .any(|c| matches!(c, '\u{00}'..='\u{08}' | '\u{0a}'..='\u{1f}' | '\u{7f}'..='\u{9f}'))
}

/// A `Message-ID` safe to repeat in a header: `<`, printable ASCII without space, `<` or `>`, then
/// `>`, at most `MESSAGE_ID_MAX` bytes.
pub fn is_safe_message_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() <= MESSAGE_ID_MAX
        && bytes.len() >= 3
        && bytes[0] == b'<'
        && bytes[bytes.len() - 1] == b'>'
        && bytes[1..bytes.len() - 1]
            .iter()
            .all(|&b| matches!(b, 0x21..=0x3b | 0x3d | 0x3f..=0x7e))
}

/// `\p{Cc}`, `\p{Bidi_Control}`, `/` and `\`. Rust std has no Bidi_Control property, so its code
/// points are listed; a TypeScript-side vector checks the list against the JavaScript regex over
/// every code point.
pub fn is_removed_from_attachment_name(c: char) -> bool {
    matches!(
        c,
        '\u{00}'..='\u{1f}'
            | '\u{7f}'..='\u{9f}'
            | '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
            | '/'
            | '\\'
    )
}

/// An attachment name as the index stores it: controls, bidirectional controls, `/` and `\`
/// removed, at most 255 UTF-8 bytes, whole code points only; `attachment` when nothing is left.
pub fn indexed_attachment_name(name: &str) -> String {
    let mut clean = String::new();
    let mut size = 0;
    for c in name
        .chars()
        .filter(|&c| !is_removed_from_attachment_name(c))
    {
        size += c.len_utf8();
        if size > 255 {
            break;
        }
        clean.push(c);
    }
    if clean.is_empty() {
        "attachment".to_owned()
    } else {
        clean
    }
}

/// The threading headers of a reply; an absent header is omitted from JSON.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadingHeaders {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    /// Bracketed ids joined by one space.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub references: Option<String>,
}

/// `chain` is the parent's `References` followed by the parent's own `Message-ID`, oldest first.
/// `header_value_bytes` is `limits.headerValueBytes`.
pub fn threading_headers(input: &[&str], header_value_bytes: u64) -> ThreadingHeaders {
    let max = i64::try_from(header_value_bytes).unwrap_or(i64::MAX);
    let chain: Vec<&str> = input
        .iter()
        .copied()
        .filter(|id| is_safe_message_id(id))
        .collect();
    let (Some(last), Some(parent)) = (input.last(), chain.len().checked_sub(1)) else {
        return ThreadingHeaders::default();
    };
    let parent_safe = is_safe_message_id(last);
    let recent: Vec<usize> = (1..=parent).rev().take(REFERENCES_RECENT).collect();
    let order: Vec<usize> = if parent == 0 {
        vec![0]
    } else {
        [vec![parent, 0], recent[1..].to_vec()].concat()
    };
    let mut kept = vec![false; chain.len()];
    let mut total: i64 = -1; // No separator before the first id.
    for i in order {
        let size = chain[i].len() as i64; // Safe ids are ASCII.
        if size > max {
            continue;
        }
        if total + 1 + size > max {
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
        .zip(&kept)
        .filter(|(_, &k)| k)
        .map(|(id, _)| *id)
        .collect();
    ThreadingHeaders {
        in_reply_to: (parent_safe && chain[parent].len() as i64 <= max)
            .then(|| chain[parent].to_owned()),
        references: (!references.is_empty()).then(|| references.join(" ")),
    }
}

/// `encodeURIComponent` followed by the extra escaping of `'`, `(`, `)` and `*`.
fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for &b in text.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The `Content-Disposition` of a download.
pub fn attachment_disposition(filename: &str) -> String {
    let name = indexed_attachment_name(filename);
    let fallback: String = name
        .chars()
        .map(|c| {
            if matches!(c, '"' | ';' | '\\') || !('\u{20}'..='\u{7e}').contains(&c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    format!(
        "attachment; filename=\"{fallback}\"; filename*=UTF-8''{}",
        percent_encode(&name)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: usize, bytes: usize) -> String {
        let tail = format!(".{n}@example.net>");
        format!("<{}{tail}", "x".repeat(bytes - 1 - tail.len()))
    }

    fn headers(chain: &[String], max: u64) -> ThreadingHeaders {
        let refs: Vec<&str> = chain.iter().map(String::as_str).collect();
        threading_headers(&refs, max)
    }

    fn both(in_reply_to: Option<&str>, references: Option<&str>) -> ThreadingHeaders {
        ThreadingHeaders {
            in_reply_to: in_reply_to.map(str::to_owned),
            references: references.map(str::to_owned),
        }
    }

    #[test]
    fn header_text_refuses_cr_lf_and_other_controls_but_allows_tab() {
        for text in ["a\rb", "a\nb", "a\u{0}b", "a\u{7f}b", "a\u{85}b"] {
            assert!(has_header_control(text), "{text:?}");
        }
        for text in ["plain", "tab\tseparated", "é and 日本"] {
            assert!(!has_header_control(text), "{text:?}");
        }
    }

    #[test]
    fn threading_headers_keep_the_first_id_and_the_last_10_when_they_fit() {
        assert_eq!(headers(&[], 2048), ThreadingHeaders::default());
        let one = id(1, 20);
        assert_eq!(
            headers(std::slice::from_ref(&one), 2048),
            both(Some(&one), Some(&one))
        );
        let chain: Vec<String> = (1..=15).map(|n| id(n, 20)).collect();
        let got = headers(&chain, 2048);
        assert_eq!(got.in_reply_to.as_deref(), Some(chain[14].as_str()));
        let mut want = vec![chain[0].as_str()];
        want.extend(chain[5..].iter().map(String::as_str));
        assert_eq!(
            got.references
                .as_deref()
                .unwrap()
                .split(' ')
                .collect::<Vec<_>>(),
            want
        );
    }

    #[test]
    fn threading_headers_trim_references_by_bytes_newest_ids_first() {
        let chain: Vec<String> = (1..=6).map(|n| id(n, 30)).collect();
        let got = headers(&chain, 100).references.unwrap();
        assert_eq!(
            got.split(' ').collect::<Vec<_>>(),
            [&chain[0], &chain[4], &chain[5]]
        );
    }

    #[test]
    fn an_id_longer_than_the_header_limit_is_never_sent() {
        let huge = id(9, 60);
        assert_eq!(
            headers(&[id(1, 20), huge.clone()], 50),
            both(None, Some(&id(1, 20)))
        );
        assert_eq!(
            headers(&[huge, id(2, 20)], 50),
            both(Some(&id(2, 20)), Some(&id(2, 20)))
        );
        let parent = id(2, 30);
        assert_eq!(
            headers(&[id(1, 30), parent.clone()], 50),
            both(Some(&parent), Some(&parent))
        );
    }

    #[test]
    fn threading_headers_drop_ids_that_are_not_safe_to_repeat_in_a_header() {
        let unsafe_ids = [
            "<a@example.net>\rBcc: victim@example.org",
            "<a@example.net>\nX: 1",
            "<a\u{0}@example.net>",
            "<a b@example.net>",
            "<é@example.net>",
            "a@example.net",
            "<a<b@example.net>",
        ];
        for value in unsafe_ids {
            assert!(!is_safe_message_id(value), "{value:?}");
        }
        assert!(is_safe_message_id("<a.b+c@example.net>"));
        assert!(!is_safe_message_id("<>"));
        let (one, two) = (id(1, 20), id(2, 20));
        let mut chain = vec![one.as_str()];
        chain.extend(unsafe_ids);
        chain.push(two.as_str());
        assert_eq!(
            threading_headers(&chain, 2048),
            both(Some(&two), Some(&format!("{one} {two}")))
        );
        assert_eq!(
            threading_headers(&[one.as_str(), unsafe_ids[0]], 2048),
            both(None, Some(&one))
        );
        assert_eq!(
            threading_headers(&[unsafe_ids[0]], 2048),
            ThreadingHeaders::default()
        );
    }

    #[test]
    fn an_id_too_long_for_one_header_line_is_never_repeated() {
        assert!(is_safe_message_id(&id(1, MESSAGE_ID_MAX)));
        assert!(!is_safe_message_id(&id(1, MESSAGE_ID_MAX + 1)));
        assert!(format!("In-Reply-To: {}", id(1, MESSAGE_ID_MAX)).len() <= 998);
    }

    #[test]
    fn third_party_attachment_names_lose_controls_and_path_separators() {
        assert_eq!(indexed_attachment_name("a\r\nb/c\\d.txt"), "abcd.txt");
        assert_eq!(indexed_attachment_name("\u{0}"), "attachment");
        assert_eq!(
            indexed_attachment_name("invoice\u{202e}fdp.exe"),
            "invoicefdp.exe"
        );
        assert_eq!(
            indexed_attachment_name("a\u{2066}b\u{2069}\u{200f}c"),
            "abc"
        );
        assert_eq!(indexed_attachment_name("d\u{061c}e"), "de");
        assert_eq!(indexed_attachment_name(&"é".repeat(300)), "é".repeat(127));
        assert_eq!(indexed_attachment_name(&"x".repeat(1 << 20)).len(), 255);
    }

    #[test]
    fn disposition_has_an_ascii_fallback_and_an_encoded_name() {
        assert_eq!(
            attachment_disposition("a \"b\";c*(d)'é.txt"),
            "attachment; filename=\"a _b__c*(d)'_.txt\"; filename*=UTF-8''a%20%22b%22%3Bc%2A%28d%29%27%C3%A9.txt"
        );
        assert_eq!(
            attachment_disposition("😀"),
            "attachment; filename=\"_\"; filename*=UTF-8''%F0%9F%98%80"
        );
    }
}
