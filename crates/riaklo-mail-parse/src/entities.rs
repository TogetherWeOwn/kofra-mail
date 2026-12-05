//! PostalMime 2.7.6's `decodeHTMLEntities` (text-format.js) on UTF-16 code units.

include!(concat!(env!("OUT_DIR"), "/entities.rs"));

fn lookup(name: &[u16]) -> Option<&'static [u16]> {
    let mut key = String::with_capacity(name.len());
    for &unit in name {
        // Entity names matched below are ASCII.
        key.push(char::from(u8::try_from(unit).ok()?));
    }
    ENTITIES
        .binary_search_by(|(known, _)| (*known).cmp(key.as_str()))
        .ok()
        .map(|i| ENTITIES[i].1)
}

const AMP: u16 = 0x26;
const HASH: u16 = 0x23;
const SEMI: u16 = 0x3b;

fn is_digit(c: u16) -> bool {
    (0x30..=0x39).contains(&c)
}
fn is_hex(c: u16) -> bool {
    is_digit(c) || (0x61..=0x66).contains(&c) || (0x41..=0x46).contains(&c)
}
fn is_letter(c: u16) -> bool {
    (0x61..=0x7a).contains(&c) || (0x41..=0x5a).contains(&c)
}

/// The end of what `/&(#\d+|#x[a-f0-9]+|[a-z]+\d*);?/gi` matches at `at` (the `&`)
/// and where its group ends, before the optional `;`.
fn entity_at(s: &[u16], at: usize) -> Option<(usize, usize)> {
    let mut j = at + 1;
    let first = *s.get(j)?;
    let run = |from: usize, test: fn(u16) -> bool| {
        let mut end = from;
        while end < s.len() && test(s[end]) {
            end += 1;
        }
        end
    };
    let group_end = if first == HASH {
        let digits = run(j + 1, is_digit);
        if digits > j + 1 {
            digits
        } else if matches!(s.get(j + 1), Some(0x78 | 0x58)) && run(j + 2, is_hex) > j + 2 {
            run(j + 2, is_hex)
        } else {
            return None;
        }
    } else if is_letter(first) {
        j = run(j, is_letter);
        run(j, is_digit)
    } else {
        return None;
    };
    let end = if s.get(group_end) == Some(&SEMI) {
        group_end + 1
    } else {
        group_end
    };
    Some((group_end, end))
}

/// `parseInt` of ASCII digits, saturated well above U+10FFFF.
fn number(digits: &[u16], radix: u32) -> u64 {
    let mut value = 0u64;
    for &d in digits {
        let digit = char::from(u8::try_from(d).unwrap_or(b'z'))
            .to_digit(radix)
            .unwrap_or(0);
        value = (value * u64::from(radix) + u64::from(digit)).min(0x1_0000_0000);
    }
    value
}

pub fn decode_html_entities(s: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] != AMP {
            out.push(s[i]);
            i += 1;
            continue;
        }
        let Some((group_end, end)) = entity_at(s, i) else {
            out.push(s[i]);
            i += 1;
            continue;
        };
        let matched = &s[i..end];
        let entity = &s[i + 1..group_end];
        i = end;
        if let Some(value) = lookup(matched) {
            out.extend_from_slice(value);
            continue;
        }
        if entity[0] != HASH || matched[matched.len() - 1] != SEMI {
            out.extend_from_slice(matched);
            continue;
        }
        // parseInt('X41', 10) is NaN, which String.fromCharCode makes U+0000.
        let code = if entity[1] == 0x78 {
            number(&entity[2..], 16)
        } else if entity[1] == 0x58 {
            out.push(0);
            continue;
        } else {
            number(&entity[1..], 10)
        };
        if (0xd800..=0xdfff).contains(&code) || code > 0x10ffff {
            out.push(0xfffd);
        } else if code > 0xffff {
            let c = code - 0x10000;
            out.push(((c >> 10) & 0x3ff) as u16 | 0xd800);
            out.push(0xdc00 | (c & 0x3ff) as u16);
        } else {
            out.push(code as u16);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn the_table_has_every_entry_in_order() {
        assert_eq!(ENTITIES.len(), 2231);
        assert!(ENTITIES.windows(2).all(|w| w[0].0 < w[1].0));
    }

    #[test]
    fn decodes_named_numeric_and_invalid_references() {
        assert_eq!(
            decode_html_entities(&u(
                "a &amp; b &lt &#65; &#x41; &#X41; &foo; &#xD800; &#1114112; &#x1F600;"
            )),
            u("a & b < A A \0 &foo; \u{fffd} \u{fffd} \u{1F600}")
        );
        assert_eq!(decode_html_entities(&u("&#65 &amp&")), u("&#65 &&"));
    }
}
