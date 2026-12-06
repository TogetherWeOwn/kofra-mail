//! `object-key.ts`: `raw|att / 64 lowercase hex / 26-character generation`.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObjectKind {
    Raw,
    Att,
}

const SLASH: u16 = b'/' as u16;

/// `^[a-f0-9]{64}$` (no trailing-newline allowance: exactly 64 units).
pub fn is_object_digest(digest: &[u16]) -> bool {
    digest.len() == 64
        && digest
            .iter()
            .all(|&u| matches!(u, 0x30..=0x39 | 0x61..=0x66))
}

/// `^[0-7][0-9A-HJKMNP-TV-Z]{25}$`.
fn is_generation(gen: &[u16]) -> bool {
    gen.len() == 26
        && matches!(gen[0], 0x30..=0x37)
        && gen[1..].iter().all(|&u| {
            matches!(u, 0x30..=0x39 | 0x41..=0x48 | 0x4a | 0x4b | 0x4d | 0x4e | 0x50..=0x54 | 0x56..=0x5a)
        })
}

/// The kind of a well-formed key, or `None` where `parseObjectKey` returns null.
pub fn parse_object_key(key: &[u16]) -> Option<ObjectKind> {
    let mut parts = key.split(|&u| u == SLASH);
    let (kind, digest, gen) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || !is_object_digest(digest) || !is_generation(gen) {
        return None;
    }
    match kind {
        [0x72, 0x61, 0x77] => Some(ObjectKind::Raw),
        [0x61, 0x74, 0x74] => Some(ObjectKind::Att),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    const D: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const G: &str = "01KBN8ZJ7G0000000000000000";

    #[test]
    fn keys() {
        assert_eq!(
            parse_object_key(&u(&format!("raw/{D}/{G}"))),
            Some(ObjectKind::Raw)
        );
        assert_eq!(
            parse_object_key(&u(&format!("att/{D}/{G}"))),
            Some(ObjectKind::Att)
        );
        for bad in [
            format!("raw/{D}/{G}\n"),
            format!("raw/{D}/{G}/x"),
            format!("raw/{D}"),
            format!("raw//{G}"),
            format!("RAW/{D}/{G}"),
            format!("raw/{}/{G}", D.to_uppercase()),
            format!("raw/{}/{G}", &D[1..]),
            format!("raw/{D}0/{G}"),
            format!("raw/{D}/8{}", &G[1..]),
            format!("raw/{D}/0I{}", &G[2..]),
            format!("raw/{D}/0L{}", &G[2..]),
            format!("raw/{D}/0O{}", &G[2..]),
            format!("raw/{D}/0U{}", &G[2..]),
            format!("raw/{D}/0a{}", &G[2..]),
            String::new(),
        ] {
            assert_eq!(parse_object_key(&u(&bad)), None, "{bad:?}");
        }
        assert!(!is_object_digest(&u(&format!("{D}\n"))));
    }
}
