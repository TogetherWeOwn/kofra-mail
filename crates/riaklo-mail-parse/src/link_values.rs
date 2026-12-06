//! `link-values.ts`: the value checks of file links, over UTF-16 units. The TypeScript
//! predicates also take `unknown`; their `typeof value === 'string'` check stays there.

const DOT: u16 = b'.' as u16;

fn is_label(label: &[u16]) -> bool {
    let alnum = |u: u16| matches!(u, 0x30..=0x39 | 0x61..=0x7a);
    match label {
        [] => false,
        [only] => alnum(*only),
        [first, middle @ .., last] => {
            label.len() <= 63
                && alnum(*first)
                && alnum(*last)
                && middle.iter().all(|&u| alnum(u) || u == b'-' as u16)
        }
    }
}

/// A lowercase DNS name of at least two labels, no port, last label not all digits.
pub fn is_link_host(value: &[u16]) -> bool {
    if value.len() > 253 {
        return false;
    }
    let labels: Vec<&[u16]> = value.split(|&u| u == DOT).collect();
    labels.len() >= 2
        && labels.iter().all(|label| is_label(label))
        && !labels
            .last()
            .is_some_and(|last| last.iter().all(|u| (0x30..=0x39).contains(u)))
}

/// UTF-8 length as `TextEncoder` writes it: a lone surrogate becomes U+FFFD, 3 bytes.
fn utf8_len(value: &[u16]) -> usize {
    char::decode_utf16(value.iter().copied())
        .map(|c| c.map_or(3, char::len_utf8))
        .sum()
}

/// 1 to 255 UTF-8 bytes, no `\p{Cc}` character, `/` or `\`.
pub fn is_link_file_name(value: &[u16]) -> bool {
    !value.is_empty()
        && utf8_len(value) <= 255
        && !value
            .iter()
            .any(|&u| matches!(u, 0..=0x1f | 0x7f..=0x9f | 0x2f | 0x5c))
}

/// Lowercase hex in the 8-4-4-4-12 grouping.
pub fn is_link_upload_id(value: &[u16]) -> bool {
    value.len() == 36
        && value.iter().enumerate().all(|(i, &u)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                u == b'-' as u16
            } else {
                matches!(u, 0x30..=0x39 | 0x61..=0x66)
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn hosts() {
        for ok in [
            "a.b",
            "files.example.test",
            "a-b.c1",
            "x.y1",
            &format!("{}.a", "a".repeat(63)),
        ] {
            assert!(is_link_host(&u(ok)), "{ok}");
        }
        let label63 = "a".repeat(63);
        for bad in [
            "",
            "a",
            "a.",
            ".a",
            "a..b",
            "A.b",
            "a.1",
            "a.b:80",
            "-a.b",
            "a-.b",
            "a b.c",
            &format!("{}.a", "a".repeat(64)),
            &format!("{label63}.{label63}.{label63}.{label63}.a"),
        ] {
            assert!(!is_link_host(&u(bad)), "{bad}");
        }
        assert!(is_link_host(&u("a.1a")));
    }

    #[test]
    fn file_names() {
        assert!(is_link_file_name(&u("report.pdf")));
        assert!(is_link_file_name(&u(&"a".repeat(255))));
        assert!(!is_link_file_name(&u(&"a".repeat(256))));
        assert!(
            is_link_file_name(&u(&"\u{e9}".repeat(127)))
                && !is_link_file_name(&u(&"\u{e9}".repeat(128)))
        );
        assert!(
            is_link_file_name(&[0xd800])
                && is_link_file_name(&[0xd800; 85])
                && !is_link_file_name(&[0xd800; 86])
        );
        assert!(!is_link_file_name(&[]));
        for bad in ["a/b", "a\\b", "a\0", "a\u{1f}", "a\u{7f}", "a\u{9f}"] {
            assert!(!is_link_file_name(&u(bad)), "{bad:?}");
        }
        assert!(is_link_file_name(&u("a\u{a0}b")));
    }

    #[test]
    fn upload_ids() {
        assert!(is_link_upload_id(&u(
            "0123abcd-0123-abcd-0123-0123456789ab"
        )));
        assert!(!is_link_upload_id(&u(
            "0123ABCD-0123-abcd-0123-0123456789ab"
        )));
        assert!(!is_link_upload_id(&u(
            "0123abcd-0123-abcd-0123-0123456789ab\n"
        )));
        assert!(!is_link_upload_id(&u(
            "0123abcd0123abcd0123abcd0123456789ab"
        )));
    }
}
