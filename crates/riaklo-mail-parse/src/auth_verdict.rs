//! `auth-verdict.ts`: the DMARC verdict of one Authentication-Results field, over UTF-16
//! units so that whitespace, case folding and lone surrogates behave as in JavaScript.

/// Code points whose lower-casing Rust (Unicode 17 data) and the Workers runtime (ICU with
/// Unicode 16 data when measured, Miniflare 4.20260730) disagree on, alone (U+16EA0..16EB8,
/// U+A7CE, U+A7D2, U+A7D4: new capitals) or as a neighbour of a final sigma (their lower-case
/// forms, U+0295, U+A7CF). Found by the exhaustive comparison in `test-rust/contract-workerd.test.ts`.
/// A compared domain holding one is reported unsupported and the caller runs the TypeScript.
/// Sorted, inclusive ranges.
const LOWERCASE_UNSUPPORTED: &[(u32, u32)] = &[
    (0x0295, 0x0295),
    (0xa7ce, 0xa7cf),
    (0xa7d2, 0xa7d2),
    (0xa7d4, 0xa7d4),
    (0x16ea0, 0x16eb8),
    (0x16ebb, 0x16ed3),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    None,
    Unaligned,
    Pass,
    /// Another DMARC result, lower-case ASCII letters, 1 to 16 of them.
    Other(Vec<u16>),
    /// The comparison needs a lower-casing that Rust cannot match; run the TypeScript.
    Unsupported,
}

/// JavaScript `\s` and `String.prototype.trim`'s set.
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

/// A non-Unicode case-insensitive regex only folds ASCII letters.
fn matches_ci(units: &[u16], at: usize, literal: &[u8]) -> bool {
    units.len() >= at + literal.len()
        && units[at..]
            .iter()
            .zip(literal)
            .all(|(&u, &b)| lower_ascii(u) == u16::from(b))
}

/// `/(?:^|;)\s*dmarc=([a-z]+)([^;]*)/i`: the letters and what follows them up to the next `;`.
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
    // Candidates by increasing position: the start, then after each `;`.
    attempt(0).or_else(|| {
        (0..s.len())
            .filter(|&i| s[i] == b';' as u16)
            .find_map(|i| attempt(i + 1))
    })
}

/// `/(?:^|\s)header\.from=([^\s;()]+)/i` on the remainder.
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

fn is_unsupported(c: char) -> bool {
    let c = c as u32;
    LOWERCASE_UNSUPPORTED
        .iter()
        .any(|&(lo, hi)| (lo..=hi).contains(&c))
}

/// `toLowerCase()` of UTF-16 units, or `None` when it holds an unsupported code point.
/// A lone surrogate passes through and ends the Final_Sigma context, as in ICU.
fn lower(units: &[u16]) -> Option<Vec<u16>> {
    let mut out = Vec::with_capacity(units.len());
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut Vec<u16>| {
        out.extend(run.to_lowercase().encode_utf16());
        run.clear();
    };
    for decoded in char::decode_utf16(units.iter().copied()) {
        match decoded {
            Ok(c) if is_unsupported(c) => return None,
            Ok(c) => run.push(c),
            Err(lone) => {
                flush(&mut run, &mut out);
                out.push(lone.unpaired_surrogate());
            }
        }
    }
    flush(&mut run, &mut out);
    Some(out)
}

/// `authVerdict(results, from, singleFrom)`; `results` is `None` for a null header.
pub fn auth_verdict(results: Option<&[u16]>, from: &[u16], single_from: bool) -> Verdict {
    let Some((letters, rest)) = results.and_then(dmarc_match) else {
        return Verdict::None;
    };
    // AUTH_VERDICT is /^[a-z]{1,16}$/ and a header can never claim the internal verdict.
    let result: Vec<u16> = letters.iter().map(|&u| lower_ascii(u)).collect();
    if result.len() > 16 || result.iter().copied().eq("internal".encode_utf16()) {
        return Verdict::None;
    }
    let is = |word: &str| result.iter().copied().eq(word.encode_utf16());
    // Results that spell a fixed verdict map to it, so each verdict has one form.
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
    match (lower(header), lower(domain)) {
        (Some(h), Some(d)) if h == d => Verdict::Pass,
        (Some(_), Some(_)) => Verdict::Unaligned,
        _ => Verdict::Unsupported,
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

    // The cases of test/auth-verdict.test.ts.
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
            run(Some("dmarc=pass header.from=\u{3a3}"), "x@\u{3c3}", true),
            Verdict::Pass
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=a\u{3a3}"), "x@a\u{3c2}", true),
            Verdict::Pass
        );
        assert_eq!(
            run(
                Some("dmarc=pass header.from=a\u{3a3}b"),
                "x@a\u{3c3}b",
                true
            ),
            Verdict::Pass
        );
        assert_eq!(
            run(Some("dmarc=pass header.from=\u{130}"), "x@i\u{307}", true),
            Verdict::Pass
        );
        for unsupported in ["\u{295}", "\u{a7ce}", "\u{16ea0}", "\u{16ed3}"] {
            let results = format!("dmarc=pass header.from=a{unsupported}");
            assert_eq!(
                run(Some(&results), &format!("x@a{unsupported}"), true),
                Verdict::Unsupported
            );
        }
        // Without the comparison there is nothing to lower-case.
        assert_eq!(
            run(Some("dmarc=pass header.from=\u{295}"), "x@a b", true),
            Verdict::Unaligned
        );
        let mut from = u("x@a\u{3a3}");
        from.push(0xd800);
        let mut header = u("dmarc=pass header.from=A\u{3c2}");
        header.push(0xd800);
        assert_eq!(auth_verdict(Some(&header), &from, true), Verdict::Pass);
    }
}
