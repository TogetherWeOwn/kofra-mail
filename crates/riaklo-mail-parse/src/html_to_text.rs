//! PostalMime 2.7.6's `htmlToText`, in linear time, on UTF-16 code units.
//!
//! A step-for-step port of `workers/mail-backend/src/html-to-text.ts`, whose
//! steps each give the result of one of PostalMime's backtracking regular
//! expressions (named in the comments) by scanning forward only. The
//! differential tests run both against PostalMime's own fuzz corpus.

use crate::entities::decode_html_entities;

const LT: u16 = 0x3c;
const GT: u16 = 0x3e;

fn is_terminator(c: u16) -> bool {
    matches!(c, 0x0a | 0x0d | 0x2028 | 0x2029)
}

/// JavaScript's `\s`, by UTF-16 code unit.
fn is_space(c: u16) -> bool {
    c == 0x20
        || (0x09..=0x0d).contains(&c)
        || c == 0xa0
        || c == 0x1680
        || (0x2000..=0x200a).contains(&c)
        || c == 0x2028
        || c == 0x2029
        || c == 0x202f
        || c == 0x205f
        || c == 0x3000
        || c == 0xfeff
}

fn is_word(c: u16) -> bool {
    (0x41..=0x5a).contains(&c)
        || (0x61..=0x7a).contains(&c)
        || (0x30..=0x39).contains(&c)
        || c == 0x5f
}

/// The code unit at `at`, or -1 past the end (as `NaN` never equals a unit).
fn at(s: &[u16], i: isize) -> i32 {
    usize::try_from(i)
        .ok()
        .and_then(|i| s.get(i))
        .map_or(-1, |&c| i32::from(c))
}

/// `s.indexOf(c, from)`.
fn index_of(s: &[u16], c: u16, from: isize) -> isize {
    let from = from.max(0) as usize;
    if from >= s.len() {
        return -1;
    }
    s[from..]
        .iter()
        .position(|&x| x == c)
        .map_or(-1, |p| (p + from) as isize)
}

/// `s.indexOf(needle, from)` for a non-empty ASCII needle.
fn index_of_seq(s: &[u16], needle: &[u8], from: isize) -> isize {
    let from = from.max(0) as usize;
    if needle.len() > s.len() || from > s.len() - needle.len() {
        return -1;
    }
    (from..=s.len() - needle.len())
        .find(|&i| {
            needle
                .iter()
                .enumerate()
                .all(|(k, &b)| s[i + k] == u16::from(b))
        })
        .map_or(-1, |i| i as isize)
}

/// `s.lastIndexOf(c, from)`, where a negative `from` counts as 0.
fn last_index_of(s: &[u16], c: u16, from: isize) -> isize {
    if s.is_empty() {
        return -1;
    }
    let start = (from.max(0) as usize).min(s.len() - 1);
    (0..=start)
        .rev()
        .find(|&i| s[i] == c)
        .map_or(-1, |i| i as isize)
}

/// Whether `word` (lower-case ASCII) is at `at`, ASCII case-insensitively
/// when `fold`, as the `i` flag folds without the `u` flag.
fn starts_with(s: &[u16], pos: usize, word: &[u8], fold: bool) -> bool {
    if pos + word.len() > s.len() {
        return false;
    }
    word.iter().enumerate().all(|(i, &w)| {
        let mut c = s[pos + i];
        if fold && (0x41..=0x5a).contains(&c) {
            c += 0x20;
        }
        c == u16::from(w)
    })
}

fn boundary_at(s: &[u16], pos: usize) -> bool {
    pos >= s.len() || !is_word(s[pos])
}

/// `word` at `pos`, followed by `\b` (every word ends in a word character).
fn tag(s: &[u16], pos: usize, word: &[u8], fold: bool) -> bool {
    starts_with(s, pos, word, fold) && boundary_at(s, pos + word.len())
}

/// Memoises a search whose `from` never decreases: it resumes where the last stopped.
struct Forward {
    searched: isize,
    found: isize,
}

impl Forward {
    fn new() -> Self {
        Self {
            searched: -1,
            found: -1,
        }
    }

    fn get(&mut self, from: isize, find: impl FnOnce(isize) -> isize) -> isize {
        if self.searched >= 0 && from >= self.searched && (self.found < 0 || from <= self.found) {
            return self.found;
        }
        self.searched = from;
        self.found = find(from);
        self.found
    }
}

fn next_terminator(s: &[u16], from: isize) -> isize {
    let from = from.max(0) as usize;
    if from >= s.len() {
        return -1;
    }
    s[from..]
        .iter()
        .position(|&c| is_terminator(c))
        .map_or(-1, |p| (p + from) as isize)
}

type Test<'a> = &'a dyn Fn(&[u16], usize) -> bool;
type After<'a> = &'a dyn Fn(&[u16], usize) -> usize;

/// `/<prefix\b[^>]*>/g`: `test(s, x)` says whether a match can start at the `<` at
/// x; the match ends at the next `>`. `after` extends a match past it.
fn tags(s: Vec<u16>, test: Test, replacement: &[u16], after: Option<After>) -> Vec<u16> {
    let mut next_gt = Forward::new();
    let mut out = Vec::new();
    let mut last = 0usize;
    let mut x = index_of(&s, LT, 0);
    while x >= 0 {
        let xu = x as usize;
        // No `>` after this `<`, so none after any later one.
        if next_gt.get(x + 1, |f| index_of(&s, GT, f)) < 0 {
            break;
        }
        if !test(&s, xu) {
            x = index_of(&s, LT, x + 1);
            continue;
        }
        let gt = next_gt.get(x + 1, |f| index_of(&s, GT, f)) as usize;
        let end = after.map_or(gt + 1, |a| a(&s, gt + 1));
        out.extend_from_slice(&s[last..xu]);
        out.extend_from_slice(replacement);
        last = end;
        x = index_of(&s, LT, end as isize);
    }
    if last == 0 {
        return s;
    }
    out.extend_from_slice(&s[last..]);
    out
}

/// `/<\!\-\-.*?\-\->/gi` → ' '
fn comments(s: Vec<u16>) -> Vec<u16> {
    let mut close = Forward::new();
    let mut terminator = Forward::new();
    let mut out = Vec::new();
    let mut last = 0usize;
    let mut x = index_of_seq(&s, b"<!--", 0);
    while x >= 0 {
        let end = close.get(x + 4, |f| index_of_seq(&s, b"-->", f));
        if end < 0 {
            break;
        }
        let line = terminator.get(x + 4, |f| next_terminator(&s, f));
        if line >= 0 && line < end {
            x = index_of_seq(&s, b"<!--", x + 1);
            continue;
        }
        out.extend_from_slice(&s[last..x as usize]);
        out.push(0x20);
        last = end as usize + 3;
        x = index_of_seq(&s, b"<!--", end + 3);
    }
    if last == 0 {
        return s;
    }
    out.extend_from_slice(&s[last..]);
    out
}

/// `/<script\b[^>]*>.*?<\/script\b[^>]*>/gi` → ' '
fn scripts(s: Vec<u16>) -> Vec<u16> {
    let mut next_gt = Forward::new();
    let mut terminator = Forward::new();
    // The first `</script` with `\b` at or after `from`.
    let mut closing = Forward::new();
    let mut out = Vec::new();
    let mut last = 0usize;
    let mut x = index_of(&s, LT, 0);
    while x >= 0 {
        let xu = x as usize;
        if next_gt.get(x + 1, |f| index_of(&s, GT, f)) < 0 {
            break;
        }
        if !tag(&s, xu, b"<script", true) {
            x = index_of(&s, LT, x + 1);
            continue;
        }
        let open = next_gt.get(x + 7, |f| index_of(&s, GT, f));
        if open < 0 {
            break;
        }
        let q = closing.get(open + 1, |from| {
            let mut q = index_of(&s, LT, from);
            while q >= 0 {
                if tag(&s, q as usize, b"</script", true) {
                    return q;
                }
                q = index_of(&s, LT, q + 1);
            }
            -1
        });
        if q < 0 {
            break;
        }
        let line = terminator.get(open + 1, |f| next_terminator(&s, f));
        if line >= 0 && line < q {
            x = index_of(&s, LT, x + 1);
            continue;
        }
        let end = next_gt.get(q + 8, |f| index_of(&s, GT, f));
        if end < 0 {
            break;
        }
        out.extend_from_slice(&s[last..xu]);
        out.push(0x20);
        last = end as usize + 1;
        x = index_of(&s, LT, end + 1);
    }
    if last == 0 {
        return s;
    }
    out.extend_from_slice(&s[last..]);
    out
}

/// `/^.*<word\b[^>]*>/i` → '': the last such tag on the first line with a `>` after it.
fn cut_before(s: Vec<u16>, word: &[u8]) -> Vec<u16> {
    let line = match next_terminator(&s, 0) {
        -1 => s.len() as isize,
        found => found,
    };
    let last = last_index_of(&s, GT, isize::MAX);
    let mut p = last_index_of(&s, LT, line.min(last) - 1);
    while p >= 0 {
        if tag(&s, p as usize, word, true) {
            let gt = index_of(&s, GT, p + word.len() as isize);
            return s[(gt + 1) as usize..].to_vec();
        }
        p = if p != 0 {
            last_index_of(&s, LT, p - 1)
        } else {
            -1
        };
    }
    s
}

/// `/<\/word\b[^>]*>.*$/i` → '': the first such tag whose `>` has no line terminator after it.
fn cut_from(s: Vec<u16>, word: &[u8]) -> Vec<u16> {
    let last = s
        .iter()
        .rposition(|&c| is_terminator(c))
        .map_or(-1, |p| p as isize);
    let mut next_gt = Forward::new();
    let mut x = index_of(&s, LT, 0);
    while x >= 0 {
        if next_gt.get(x + 1, |f| index_of(&s, GT, f)) < 0 {
            break;
        }
        if tag(&s, x as usize, word, true) {
            let gt = next_gt.get(x + word.len() as isize, |f| index_of(&s, GT, f));
            if gt < 0 {
                break;
            }
            if last <= gt {
                return s[..x as usize].to_vec();
            }
        }
        x = index_of(&s, LT, x + 1);
    }
    s
}

fn is_value(c: u16) -> bool {
    !is_space(c) && c != 0x22 && c != 0x27
}

/// `/<a\b[^>]*href\s*=\s*["']?([^\s"']+)[^>]*>/gi` → ' ($1) '
fn links(s: Vec<u16>) -> Vec<u16> {
    let mut next_gt = Forward::new();
    let mut out = Vec::new();
    let mut last = 0usize;
    let mut x = index_of(&s, LT, 0);
    while x >= 0 {
        let xu = x as usize;
        if next_gt.get(x + 1, |f| index_of(&s, GT, f)) < 0 {
            break;
        }
        if !tag(&s, xu, b"<a", true) {
            x = index_of(&s, LT, x + 1);
            continue;
        }
        let gt = next_gt.get(x + 2, |f| index_of(&s, GT, f));
        if gt < 0 {
            break;
        }
        // `[^>]*` is greedy: the last `href` before the `>` that completes a match wins.
        let mut found: Option<(usize, usize, usize)> = None;
        let mut h = gt - 4;
        while h >= x + 2 && found.is_none() {
            let hu = h as usize;
            h -= 1;
            if !starts_with(&s, hu, b"href", true) {
                continue;
            }
            let mut j = hu as isize + 4;
            while at(&s, j) >= 0 && is_space(at(&s, j) as u16) {
                j += 1;
            }
            if at(&s, j) != 0x3d {
                continue;
            }
            j += 1;
            while at(&s, j) >= 0 && is_space(at(&s, j) as u16) {
                j += 1;
            }
            let quoted = at(&s, j) == 0x22 || at(&s, j) == 0x27;
            let v = if quoted { j + 1 } else { j };
            let mut r = v;
            while at(&s, r) >= 0 && is_value(at(&s, r) as u16) {
                r += 1;
            }
            if r == v {
                continue;
            }
            // The capture is as long as a `>` still follows it, at least one character.
            let after = index_of(&s, GT, r);
            if after >= 0 {
                found = Some((after as usize + 1, v as usize, r as usize));
            } else {
                let inside = last_index_of(&s, GT, r - 1);
                if inside > v {
                    found = Some((inside as usize + 1, v as usize, inside as usize));
                }
            }
        }
        let Some((end, v, r)) = found else {
            // Every candidate before this `>` tries the same `href`s.
            x = index_of(&s, LT, gt + 1);
            continue;
        };
        out.extend_from_slice(&s[last..xu]);
        out.extend(" (".encode_utf16());
        out.extend_from_slice(&s[v..r]);
        out.extend(") ".encode_utf16());
        last = end;
        x = index_of(&s, LT, end as isize);
    }
    if last == 0 {
        return s;
    }
    out.extend_from_slice(&s[last..]);
    out
}

fn optional_slash(s: &[u16], pos: usize) -> usize {
    if s.get(pos) == Some(&0x2f) {
        pos + 1
    } else {
        pos
    }
}

fn any_tag(words: &[&[u8]], s: &[u16], x: usize) -> bool {
    let pos = optional_slash(s, x + 1);
    words.iter().any(|w| tag(s, pos, w, true))
}

/// Runs of `\n` to `max` newlines, as `/\n\n+/g` → `\n\n`.
fn squeeze_newlines(s: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut run = 0;
    for &c in s {
        if c == 0x0a {
            run += 1;
            if run <= 2 {
                out.push(c);
            }
        } else {
            run = 0;
            out.push(c);
        }
    }
    out
}

/// `/^\s+$/gm` → '': whitespace that fills a whole line, with `\s` free to cross lines.
fn blank_lines(s: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    let mut pos = 0;
    while pos < s.len() {
        if (pos == 0 || is_terminator(s[pos - 1])) && is_space(s[pos]) {
            let mut run_end = pos;
            while run_end < s.len() && is_space(s[run_end]) {
                run_end += 1;
            }
            // The longest run that ends at the end of the input or before a line terminator.
            let end = if run_end == s.len() {
                Some(run_end)
            } else {
                (pos + 1..run_end).rev().find(|&q| is_terminator(s[q]))
            };
            if let Some(end) = end {
                pos = end;
                continue;
            }
        }
        out.push(s[pos]);
        pos += 1;
    }
    out
}

pub fn html_to_text(input: &[u16]) -> Vec<u16> {
    // `\r?\n` → \u0001
    let mut str: Vec<u16> = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == 0x0a || (input[i] == 0x0d && input.get(i + 1) == Some(&0x0a)) {
            str.push(1);
            i += if input[i] == 0x0d { 2 } else { 1 };
        } else {
            str.push(input[i]);
            i += 1;
        }
    }
    str = comments(str);
    str = tags(str, &|s, x| tag(s, x + 1, b"br", true), &[0x0a], None);
    str = tags(
        str,
        &|s, x| any_tag(&[b"p", b"div", b"table", b"tr", b"td", b"th"], s, x),
        &[0x0a, 0x0a],
        None,
    );
    str = scripts(str);
    str = cut_before(str, b"<body");
    str = cut_before(str, b"</head");
    str = cut_before(str, b"<!doctype");
    str = cut_from(str, b"</body");
    str = cut_from(str, b"</html");
    str = links(str);
    str = tags(
        str,
        &|s, x| any_tag(&[b"span", b"em", b"i", b"strong", b"b", b"u", b"a"], s, x),
        &[],
        None,
    );
    // `[\n\u0001\s]*` after the `>`.
    let spaces = |s: &[u16], mut end: usize| {
        while end < s.len() && (is_space(s[end]) || s[end] == 1) {
            end += 1;
        }
        end
    };
    str = tags(
        str,
        &|s, x| tag(s, x + 1, b"li", true),
        &[0x2a, 0x20],
        Some(&spaces),
    );
    str = tags(
        str,
        &|s, x| tag(s, x + 1, b"hr", false),
        &"\n-------------\n".encode_utf16().collect::<Vec<_>>(),
        None,
    );
    str = tags(str, &|_, _| true, &[0x20], None);
    // `\u0001` → \n
    for c in &mut str {
        if *c == 1 {
            *c = 0x0a;
        }
    }
    // `/[ \t]+/g` → ' '
    let mut collapsed = Vec::with_capacity(str.len());
    let mut in_run = false;
    for &c in &str {
        if c == 0x20 || c == 0x09 {
            if !in_run {
                collapsed.push(0x20);
            }
            in_run = true;
        } else {
            collapsed.push(c);
            in_run = false;
        }
    }
    let str = collapsed;
    let str = blank_lines(&str);
    let mut str = squeeze_newlines(&str);
    // `/^\n+/` → '\n' and `/\n+$/` → '\n'
    let lead = str.iter().take_while(|&&c| c == 0x0a).count();
    if lead > 1 {
        str.drain(..lead - 1);
    }
    let trail = str.iter().rev().take_while(|&&c| c == 0x0a).count();
    if trail > 1 {
        str.truncate(str.len() - (trail - 1));
    }
    decode_html_entities(&str)
}
