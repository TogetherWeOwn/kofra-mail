//! `mailbox-name.ts`: `JSON.stringify([workspaceId, mailboxId])` over UTF-16 units.

const HEX: &[u8; 16] = b"0123456789abcdef";

fn unicode_escape(unit: u16, out: &mut Vec<u16>) {
    out.extend("\\u".encode_utf16());
    for shift in [12, 8, 4, 0] {
        out.push(u16::from(HEX[usize::from((unit >> shift) & 0xf)]));
    }
}

/// A JSON string literal as `JSON.stringify` writes it (well-formed: lone surrogates escaped).
fn quote(units: &[u16], out: &mut Vec<u16>) {
    out.push(b'"' as u16);
    let mut i = 0;
    while i < units.len() {
        let u = units[i];
        match u {
            0x22 => out.extend("\\\"".encode_utf16()),
            0x5c => out.extend("\\\\".encode_utf16()),
            0x08 => out.extend("\\b".encode_utf16()),
            0x0c => out.extend("\\f".encode_utf16()),
            0x0a => out.extend("\\n".encode_utf16()),
            0x0d => out.extend("\\r".encode_utf16()),
            0x09 => out.extend("\\t".encode_utf16()),
            0..=0x1f => unicode_escape(u, out),
            0xd800..=0xdbff if matches!(units.get(i + 1), Some(0xdc00..=0xdfff)) => {
                out.push(u);
                out.push(units[i + 1]);
                i += 1;
            }
            0xd800..=0xdfff => unicode_escape(u, out),
            _ => out.push(u),
        }
        i += 1;
    }
    out.push(b'"' as u16);
}

pub fn mailbox_name(workspace_id: &[u16], mailbox_id: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(workspace_id.len() + mailbox_id.len() + 5);
    out.push(b'[' as u16);
    quote(workspace_id, &mut out);
    out.push(b',' as u16);
    quote(mailbox_id, &mut out);
    out.push(b']' as u16);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    fn s(v: Vec<u16>) -> String {
        String::from_utf16(&v).unwrap()
    }

    #[test]
    fn escapes() {
        assert_eq!(s(mailbox_name(&u("w"), &u("m"))), r#"["w","m"]"#);
        assert_eq!(
            s(mailbox_name(&u("a\"b\\c"), &u("\u{8}\u{c}\n\r\t"))),
            r#"["a\"b\\c","\b\f\n\r\t"]"#
        );
        assert_eq!(
            s(mailbox_name(
                &u("\u{0}\u{1f}\u{b}"),
                &u("\u{7f}\u{2028}\u{2029}/")
            )),
            "[\"\\u0000\\u001f\\u000b\",\"\u{7f}\u{2028}\u{2029}/\"]"
        );
        assert_eq!(
            mailbox_name(&[0xd800], &[0xdc00, 0xd83d, 0xde00]),
            u("[\"\\ud800\",\"\\udc00\u{1f600}\"]")
        );
    }
}
