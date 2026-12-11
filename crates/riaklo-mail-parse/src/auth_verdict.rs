#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    None,
    Unaligned,
    Pass,
    Other(Vec<u16>),
    /// Needs a Unicode lower-casing, which depends on the runtime's ICU version; run the TypeScript.
    Unsupported,
}

pub fn is_js_space(u: u16) -> bool {
    matches!(
        u,
        0x09..=0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff
    )
}

fn lower_ascii(u: u16) -> u16 {
    if matches!(u, 0x41..=0x5a) {
        u + 32
    } else {
        u
    }
}

/// Without the `u` flag, `i` never folds a non-ASCII character to ASCII.
fn matches_ci(units: &[u16], at: usize, literal: &[u8]) -> bool {
    units.len() >= at + literal.len()
        && units[at..]
            .iter()
            .zip(literal)
            .all(|(&u, &b)| lower_ascii(u) == u16::from(b))
}

fn dmarc_match(s: &[u16]) -> Option<(&[u16], &[u16])> {
    let attempt = |start: usize| {
        let mut at = start;
        while at < s.len() && is_js_space(s[at]) {
            at += 1;
        }
        if !matches_ci(s, at, b"dmarc=") {
            return None;
        }
        let letters = at + 6;
        let end = letters
            + s[letters..]
                .iter()
                .take_while(|&&u| matches!(lower_ascii(u), 0x61..=0x7a))
                .count();
        if end == letters {
            return None;
        }
        let stop = end + s[end..].iter().take_while(|&&u| u != b';' as u16).count();
        Some((&s[letters..end], &s[end..stop]))
    };
    attempt(0).or_else(|| {
        (0..s.len())
            .filter(|&i| s[i] == b';' as u16)
            .find_map(|i| attempt(i + 1))
    })
}

fn header_from(s: &[u16]) -> Option<&[u16]> {
    let attempt = |start: usize| {
        if !matches_ci(s, start, b"header.from=") {
            return None;
        }
        let from = start + 12;
        let len = s[from..]
            .iter()
            .take_while(|&&u| !is_js_space(u) && !matches!(u, 0x3b | 0x28 | 0x29))
            .count();
        (len > 0).then(|| &s[from..from + len])
    };
    attempt(0).or_else(|| {
        (0..s.len())
            .filter(|&i| is_js_space(s[i]))
            .find_map(|i| attempt(i + 1))
    })
}

fn trim(s: &[u16]) -> &[u16] {
    let start = s.iter().position(|&u| !is_js_space(u)).unwrap_or(s.len());
    let end = s
        .iter()
        .rposition(|&u| !is_js_space(u))
        .map_or(start, |i| i + 1);
    &s[start..end]
}

trait AsciiUnits {
    fn is_ascii_units(&self) -> bool;
}

impl AsciiUnits for [u16] {
    fn is_ascii_units(&self) -> bool {
        self.iter().all(|&u| u < 0x80)
    }
}

/// ASCII `toLowerCase()`, the only lower-casing that no ICU version can change.
fn lower_ascii_units(units: &[u16]) -> Vec<u16> {
    units.iter().map(|&u| lower_ascii(u)).collect()
}

pub fn auth_verdict(results: Option<&[u16]>, from: &[u16], single_from: bool) -> Verdict {
    let Some((letters, rest)) = results.and_then(dmarc_match) else {
        return Verdict::None;
    };
    let result: Vec<u16> = letters.iter().map(|&u| lower_ascii(u)).collect();
    if result.len() > 16 || result.iter().copied().eq("internal".encode_utf16()) {
        return Verdict::None;
    }
    let is = |word: &str| result.iter().copied().eq(word.encode_utf16());
    if is("none") {
        return Verdict::None;
    }
    if is("unaligned") {
        return Verdict::Unaligned;
    }
    if !is("pass") {
        return Verdict::Other(result);
    }
    let address = trim(from);
    let Some(header) = header_from(rest) else {
        return Verdict::Unaligned;
    };
    if !single_from
        || address.is_empty()
        || address.iter().any(|&u| u == b',' as u16 || is_js_space(u))
    {
        return Verdict::Unaligned;
    }
    let domain = address
        .iter()
        .rposition(|&u| u == b'@' as u16)
        .map_or(address, |i| &address[i + 1..]);
    // The same units lower-case to the same text in any runtime. Otherwise only ASCII is compared
    // here: a non-ASCII unit may lower-case differently under another ICU version (Final_Sigma
    // context, newly assigned letters), and may fold to ASCII (U+212A), so the TypeScript answers.
    if header == domain {
        return Verdict::Pass;
    }
    if !header.is_ascii_units() || !domain.is_ascii_units() {
        return Verdict::Unsupported;
    }
    if lower_ascii_units(header) == lower_ascii_units(domain) {
        Verdict::Pass
    } else {
        Verdict::Unaligned
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }
    fn run(results: Option<&str>, from: &str, single: bool) -> Verdict {
        let results = results.map(u);
        auth_verdict(results.as_deref(), &u(from), single)
    }
    fn word(v: &str) -> Verdict {
        match v {
            "pass" => Verdict::Pass,
            "unaligned" => Verdict::Unaligned,
            "none" => Verdict::None,
            other => Verdict::Other(u(other)),
        }
    }

    #[test]
    fn spec_cases() {
        let cases: [(&str, Option<&str>, &str, &str); 8] = [
            (
                "aligned pass",
                Some("mx.example; dmarc=pass header.from=example.test"),
                "alice@example.test",
                "pass",
            ),
            (
                "unaligned pass",
                Some("mx.example; dmarc=pass header.from=other.test"),
                "alice@example.test",
                "unaligned",
            ),
            (
                "fail",
                Some("mx.example; dmarc=fail header.from=example.test"),
                "alice@example.test",
                "fail",
            ),
            (
                "explicit none",
                Some("mx.example; dmarc=none"),
                "alice@example.test",
                "none",
            ),
            (
                "absent DMARC",
                Some("mx.example; spf=pass"),
                "alice@example.test",
                "none",
            ),
            ("absent header", None, "alice@example.test", "none"),
            (
                "multiple From",
                Some("mx.example; dmarc=pass header.from=example.test"),
                "a@example.test, b@example.test",
                "unaligned",
            ),
            (
                "case",
                Some("mx.example; DMARC=PASS HEADER.FROM=EXAMPLE.test"),
                "alice@example.TEST",
                "pass",
            ),
        ];
        for (name, results, from, expected) in cases {
            assert_eq!(run(results, from, true), word(expected), "{name}");
        }
    }

    #[test]
    fn regex_corners() {
        let hf = " header.from=a.test";
        assert_eq!(
            run(Some(&format!("dmarc=pass{hf}")), "x@a.test", true),
            Verdict::Pass
        );
        assert_eq!(
            run(
                Some(&format!(";\u{a0}\u{feff}dmarc=pass{hf}")),
                "x@a.test",
                true
            ),
            Verdict::Pass
        );
        assert_eq!(
            run(Some(&format!("x dmarc=pass{hf}")), "x@a.test", true),
            Verdict::None
        );
        assert_eq!(run(Some("dmarc=passx"), "x@a.test", true), word("passx"));
        assert_eq!(
            run(Some("dmarc=1; dmarc=fail"), "x@a.test", true),
            word("fail")
        );
        assert_eq!(
            run(Some("dmarc=abcdefghijklmnopq"), "", true),
            Verdict::None
        );
        assert_eq!(
            run(Some("dmarc=abcdefghijklmnop"), "", true),
            word("abcdefghijklmnop")
        );
        assert_eq!(run(Some("dmarc=Internal"), "", true), Verdict::None);
        assert_eq!(run(Some("dmarc=FAIL"), "", true), word("fail"));
        assert_eq!(
            run(Some("dmarc=pass\theader.from=A.TEST"), " x@a.test\n", true),
            Verdict::Pass
        );
        assert_eq!(
            run(Some("dmarc=pass;header.from=a.test"), "x@a.test", true),
            Verdict::Unaligned
        );
        assert_eq!(
            run(Some("dmarc=pass xheader.from=a.test"), "x@a.test", true),
            Verdict::Unaligned
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=a.test(x)"), "x@a.test", true),
            Verdict::Pass
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=a.test"), "x@a.test", false),
            Verdict::Unaligned
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=a.test"), "  ", true),
            Verdict::Unaligned
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=a.test"), "a.test", true),
            Verdict::Pass
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=b.test"), "x@y@b.test", true),
            Verdict::Pass
        );
        assert_eq!(run(Some(""), "x", true), Verdict::None);
        // The Kelvin sign and long s do not fold to ASCII in a non-Unicode regex.
        assert_eq!(run(Some("\u{212a}dmarc=pass"), "", true), Verdict::None);
        assert_eq!(run(Some("dmarc=pa\u{17f}\u{17f}"), "", true), word("pa"));
    }

    #[test]
    fn lowercasing() {
        assert_eq!(
            run(Some("dmarc=pass header.from=\u{3a3}"), "x@\u{3a3}", true),
            Verdict::Pass
        );
        assert_eq!(
            run(
                Some("dmarc=pass header.from=EXAMPLE.test"),
                "x@example.TEST",
                true
            ),
            Verdict::Pass
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=a.test"), "x@b.test", true),
            Verdict::Unaligned
        );
        // Unicode versions disagree on some non-ASCII cases (case-ignorable U+1ACF around a sigma),
        // so those, and folds to ASCII, are left to the TypeScript.
        for (header, domain) in [
            ("\u{3a3}", "\u{3c3}"),
            ("a\u{3a3}", "a\u{3c2}"),
            ("a\u{3a3}b", "a\u{3c3}b"),
            ("\u{130}", "i\u{307}"),
            ("a\u{1acf}\u{3a3}", "a\u{1acf}\u{3c2}"),
            ("a\u{3a3}\u{1acf}b", "a\u{3c3}\u{1acf}b"),
            ("\u{212a}", "k"),
            ("\u{295}", "x"),
            ("\u{16ea0}", "x"),
        ] {
            let results = format!("dmarc=pass header.from={header}");
            assert_eq!(
                run(Some(&results), &format!("x@{domain}"), true),
                Verdict::Unsupported,
                "{header:?} {domain:?}"
            );
        }
        let mut from = u("x@a");
        from.push(0xd800);
        let mut header = u("dmarc=pass header.from=a");
        header.push(0xd800);
        assert_eq!(auth_verdict(Some(&header), &from, true), Verdict::Pass);
    }
}
