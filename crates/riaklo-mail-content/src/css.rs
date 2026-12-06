//! Port of `workers/mail-content/src/css.ts`. Behaviour matches the TypeScript for every input,
//! including lone surrogates (inputs are UTF-16 code units). The regular expressions of the
//! TypeScript are written out as explicit scans, each noted next to the code; the differential tests
//! in `workers/mail-content/test-rust/css.test.ts` prove the two agree.

use crate::abi;
use crate::urls::js::{self, is_alpha, is_hex, is_word, is_ws, units};
use crate::urls::{css_url, is_data_image, is_remote_image_url};

/// `CssPart` in css.ts: literal CSS text, or a remote image URL the caller turns into a reference slot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CssPart {
    Text(Vec<u16>),
    Url(Vec<u16>),
}

fn text(value: &str) -> CssPart {
    CssPart::Text(units(value))
}

const SEMICOLON: u16 = 0x3b;
const OPEN_BRACE: u16 = 0x7b;
const CLOSE_BRACE: u16 = 0x7d;

/// `Statement` in css.ts.
struct Statement {
    value: Vec<u16>,
    end: Option<u16>,
}

/// `input.indexOf('*/', from)`.
fn index_of_comment_end(input: &[u16], from: usize) -> Option<usize> {
    let rest = input.get(from..)?;
    rest.windows(2)
        .position(|pair| pair == [0x2a, 0x2f])
        .map(|at| from + at)
}

/// `statements`: recognises structural delimiters only outside strings, comments and functions.
fn statements(input: &[u16]) -> Option<Vec<Statement>> {
    let mut result = Vec::new();
    let mut value: Vec<u16> = Vec::new();
    let mut quote: Option<u16> = None;
    let mut depth = 0usize;
    let mut i = 0;
    while let Some(&c) = input.get(i) {
        if c == 0x5c {
            // `value += c + input[++i]`
            let next = *input.get(i + 1)?;
            value.push(c);
            value.push(next);
            i += 1;
        } else if let Some(open) = quote {
            value.push(c);
            if c == open {
                quote = None;
            }
        } else if c == 0x22 || c == 0x27 {
            quote = Some(c);
            value.push(c);
        } else if c == 0x2f && input.get(i + 1) == Some(&0x2a) {
            let end = index_of_comment_end(input, i + 2)?;
            value.push(0x20);
            i = end + 1;
        } else if c == 0x28 {
            depth += 1;
            value.push(c);
        } else if c == 0x29 {
            if depth == 0 {
                return None;
            }
            depth -= 1;
            value.push(c);
        } else if depth == 0 && (c == SEMICOLON || c == OPEN_BRACE || c == CLOSE_BRACE) {
            result.push(Statement {
                value: js::trim(&value).to_vec(),
                end: Some(c),
            });
            value.clear();
        } else {
            value.push(c);
        }
        i += 1;
    }
    if quote.is_some() || depth != 0 {
        return None;
    }
    let tail = js::trim(&value);
    if !tail.is_empty() {
        result.push(Statement {
            value: tail.to_vec(),
            end: None,
        });
    }
    Some(result)
}

// These functions operate on literal CSS values; deliberately exclude URL alternatives and any
// mechanism for substituting a property value later (sorted, for binary search).
const FUNCTIONS: [&str; 57] = [
    "blur",
    "brightness",
    "calc",
    "clamp",
    "color",
    "color-mix",
    "conic-gradient",
    "contrast",
    "cubic-bezier",
    "drop-shadow",
    "fit-content",
    "grayscale",
    "hsl",
    "hsla",
    "hue-rotate",
    "hwb",
    "invert",
    "lab",
    "lch",
    "linear-gradient",
    "matrix",
    "matrix3d",
    "max",
    "min",
    "minmax",
    "oklab",
    "oklch",
    "opacity",
    "perspective",
    "radial-gradient",
    "repeat",
    "repeating-conic-gradient",
    "repeating-linear-gradient",
    "repeating-radial-gradient",
    "rgb",
    "rgba",
    "rotate",
    "rotate3d",
    "rotatex",
    "rotatey",
    "rotatez",
    "saturate",
    "scale",
    "scale3d",
    "scalex",
    "scaley",
    "scalez",
    "sepia",
    "skew",
    "skewx",
    "skewy",
    "steps",
    "translate",
    "translate3d",
    "translatex",
    "translatey",
    "translatez",
];

fn is_allowed_function(name: &[u16]) -> bool {
    FUNCTIONS
        .binary_search_by(|candidate| {
            let candidate = candidate.as_bytes();
            candidate
                .iter()
                .map(|&b| u16::from(b))
                .cmp(name.iter().copied())
        })
        .is_ok()
}

/// `[^"\n\r\f]` / `[^'\n\r\f]` string body end: the index of the closing `quote` if the body from `from`
/// holds no quote, newline, carriage return or form feed before it.
fn string_end(value: &[u16], from: usize, quote: u16) -> Option<usize> {
    let mut j = from;
    loop {
        let unit = *value.get(j)?;
        if unit == quote {
            return Some(j);
        }
        if matches!(unit, 0x0a | 0x0d | 0x0c) {
            return None;
        }
        j += 1;
    }
}

/// The end of the run of units that satisfy `keep`, starting at `from`.
fn run_end(value: &[u16], from: usize, keep: impl Fn(u16) -> bool) -> usize {
    let mut j = from;
    while value.get(j).is_some_and(|&u| keep(u)) {
        j += 1;
    }
    j
}

fn skip_ws(value: &[u16], from: usize) -> usize {
    run_end(value, from, is_ws)
}

/// `[\w-]`.
fn is_word_or_dash(unit: u16) -> bool {
    is_word(unit) || unit == 0x2d
}

enum Token {
    /// `[-_a-z][\w-]*\(`: a function name (without the parenthesis).
    Open(usize, usize),
    /// Any other token, ending at the index.
    Other,
    Close,
}

/// The token regex of `declarationValue` (sticky, `i`) at `at`: its end, or `None` where it does not match.
fn token_at(value: &[u16], at: usize) -> Option<(usize, Token)> {
    let first = *value.get(at)?;
    if first == 0x2d || first == 0x5f || is_alpha(first) {
        let end = run_end(value, at, is_word_or_dash);
        if value.get(end) == Some(&0x28) {
            return Some((end + 1, Token::Open(at, end)));
        }
    }
    if first == 0x22 || first == 0x27 {
        let close = string_end(value, at + 1, first)?;
        return Some((close + 1, Token::Other));
    }
    if is_word_or_dash(first) {
        let end = run_end(value, at, is_word_or_dash);
        return Some((end, Token::Other));
    }
    if matches!(
        first,
        0x20 | 0x09 | 0x0d | 0x0a | 0x0c | 0x23 | 0x2e | 0x2c | 0x25 | 0x2b | 0x2a | 0x2f
    ) {
        let end = run_end(value, at, |u| {
            matches!(
                u,
                0x20 | 0x09 | 0x0d | 0x0a | 0x0c | 0x23 | 0x2e | 0x2c | 0x25 | 0x2b | 0x2a | 0x2f
            )
        });
        return Some((end, Token::Other));
    }
    if first == 0x29 {
        return Some((at + 1, Token::Close));
    }
    None
}

/// `urlArgument` (sticky): `/\s*(?:"([^"\n\r\f]*)"|'([^'\n\r\f]*)'|([^\s"'()]+?))\s*\)/y` at `at`.
/// Gives the argument as a range, and the index after the closing parenthesis.
fn url_argument(value: &[u16], at: usize) -> Option<(usize, usize, usize)> {
    let start = skip_ws(value, at);
    let first = *value.get(start)?;
    let (from, to) = if first == 0x22 || first == 0x27 {
        (start + 1, string_end(value, start + 1, first)?)
    } else {
        let end = run_end(value, start, |u| {
            !is_ws(u) && !matches!(u, 0x22 | 0x27 | 0x28 | 0x29)
        });
        if end == start {
            return None;
        }
        (start, end)
    };
    let after = if first == 0x22 || first == 0x27 {
        to + 1
    } else {
        to
    };
    let close = skip_ws(value, after);
    (value.get(close) == Some(&0x29)).then_some((from, to, close + 1))
}

/// `declarationValue(property, value)`.
fn declaration_value(property: &[u16], value: &[u16]) -> Option<Vec<CssPart>> {
    // Do not emit literal markup delimiters into a raw-text <style> element.
    if value
        .iter()
        .any(|&u| matches!(u, 0x5c | 0x3c | 0x3e | 0x00..=0x08 | 0x0b | 0x0e..=0x1f | 0x7f))
    {
        return None;
    }
    let mut parts = Vec::new();
    let mut start = 0;
    let mut depth = 0usize;
    let mut last_index = 0;
    while last_index < value.len() {
        let (end, token) = token_at(value, last_index)?;
        let match_index = last_index;
        last_index = end;
        match token {
            Token::Close => {
                if depth == 0 {
                    return None;
                }
                depth -= 1;
            }
            Token::Open(name_start, name_end) => {
                let name = js::lower_for_ascii_match(value.get(name_start..name_end)?);
                if js::eq_ascii(&name, "url") {
                    let (from, to, after) = url_argument(value, last_index)?;
                    let url = value.get(from..to)?;
                    parts.push(CssPart::Text(value.get(start..match_index)?.to_vec()));
                    if is_data_image(url) {
                        parts.push(CssPart::Text(css_url(url)));
                    } else if (js::eq_ascii(property, "background")
                        || js::eq_ascii(property, "background-image"))
                        && is_remote_image_url(url)
                    {
                        parts.push(CssPart::Url(url.to_vec()));
                    } else {
                        return None;
                    }
                    start = after;
                    last_index = after;
                } else if is_allowed_function(&name) {
                    depth += 1;
                } else {
                    return None;
                }
            }
            Token::Other => {}
        }
    }
    if depth != 0 {
        return None;
    }
    parts.push(CssPart::Text(value.get(start..)?.to_vec()));
    Some(parts)
}

/// `decodePositionKeyword`, as far as the caller can tell (see `lower_for_ascii_match`).
fn decode_position_keyword(value: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(value.len());
    let mut i = 0;
    while let Some(&c) = value.get(i) {
        if c != 0x5c {
            out.push(c);
            i += 1;
            continue;
        }
        match value.get(i + 1) {
            Some(&next) if is_hex(next) => {
                let digits_end = run_end(
                    value.get(..(i + 7).min(value.len())).unwrap_or(&[]),
                    i + 1,
                    is_hex,
                );
                let code = value
                    .get(i + 1..digits_end)
                    .unwrap_or(&[])
                    .iter()
                    .fold(0u32, |acc, &d| acc * 16 + js::hex_value(d));
                // `(?:\r\n|[ \t\r\n\f])?`
                let mut end = digits_end;
                if value.get(end) == Some(&0x0d) && value.get(end + 1) == Some(&0x0a) {
                    end += 2;
                } else if matches!(value.get(end), Some(0x20 | 0x09 | 0x0d | 0x0a | 0x0c)) {
                    end += 1;
                }
                if code <= 0x10ffff {
                    js::push_code_point(&mut out, code);
                } else {
                    out.push(0xfffd);
                }
                i = end;
            }
            Some(&next) if !matches!(next, 0x0d | 0x0a | 0x0c) => {
                out.push(next);
                i += 2;
            }
            // A backslash at the end, or before a line break, is not an escape.
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    js::lower_for_ascii_match(&out)
}

/// `/^-?[a-z][a-z\d-]*$/`.
fn is_property_name(property: &[u16]) -> bool {
    let rest = match property.first() {
        Some(0x2d) => property.get(1..).unwrap_or(&[]),
        _ => property,
    };
    match rest.split_first() {
        Some((&first, tail)) => {
            matches!(first, 0x61..=0x7a)
                && tail
                    .iter()
                    .all(|&u| matches!(u, 0x61..=0x7a | 0x30..=0x39 | 0x2d))
        }
        None => false,
    }
}

/// `/\s*!\s*important$/i.exec(value)?.index`.
fn important_index(value: &[u16]) -> Option<usize> {
    let word_start = value.len().checked_sub("important".len())?;
    let word = value.get(word_start..)?;
    if !word
        .iter()
        .zip("important".bytes())
        .all(|(&u, b)| js::eq_fold(u, b))
    {
        return None;
    }
    let mut bang = word_start;
    while bang > 0 && value.get(bang - 1).is_some_and(|&u| is_ws(u)) {
        bang -= 1;
    }
    if bang == 0 || value.get(bang - 1) != Some(&0x21) {
        return None;
    }
    let mut start = bang - 1;
    while start > 0 && value.get(start - 1).is_some_and(|&u| is_ws(u)) {
        start -= 1;
    }
    Some(start)
}

/// `/^(?:absolute|relative|static|initial|inherit|unset|revert|revert-layer)$/`.
fn is_position_keyword(value: &[u16]) -> bool {
    [
        "absolute",
        "relative",
        "static",
        "initial",
        "inherit",
        "unset",
        "revert",
        "revert-layer",
    ]
    .iter()
    .any(|keyword| js::eq_ascii(value, keyword))
}

/// `declarations`.
fn declarations(items: &[Statement]) -> Vec<CssPart> {
    let mut result = Vec::new();
    for item in items {
        let statement = &item.value;
        let Some(colon) = statement.iter().position(|&u| u == 0x3a) else {
            continue;
        };
        let property = js::lower_for_ascii_match(js::trim(statement.get(..colon).unwrap_or(&[])));
        if !is_property_name(&property)
            || js::eq_ascii(&property, "behavior")
            || js::eq_ascii(&property, "-moz-binding")
        {
            continue;
        }
        let mut value = js::trim(statement.get(colon + 1..).unwrap_or(&[])).to_vec();
        let important = important_index(&value);
        if let Some(index) = important {
            value = js::trim_end(value.get(..index).unwrap_or(&[])).to_vec();
        }
        if value.is_empty() {
            continue;
        }
        if js::eq_ascii(&property, "position") {
            value = decode_position_keyword(&value);
            if js::eq_ascii(&value, "fixed") || js::eq_ascii(&value, "sticky") {
                value = units("static");
            }
            if !is_position_keyword(&value) {
                continue;
            }
        }
        let Some(parts) = declaration_value(&property, &value) else {
            continue;
        };
        let mut label = property;
        label.extend(units(": "));
        result.push(CssPart::Text(label));
        result.extend(parts);
        result.push(text(if important.is_some() {
            " !important; "
        } else {
            "; "
        }));
    }
    result
}

/// `/^@media\s*([\w\s.:()/,%-]+)$/i`: the capture, as a range.
fn media_query(value: &[u16]) -> Option<&[u16]> {
    if !js::starts_with_fold(value, "@media") {
        return None;
    }
    let ws_end = skip_ws(value, 6);
    let mut group_start = ws_end;
    if group_start == value.len() {
        // The greedy `\s*` gives one whitespace unit back so the group has something to match.
        if ws_end == 6 {
            return None;
        }
        group_start = ws_end - 1;
    }
    let group = value.get(group_start..)?;
    let ok = group.iter().all(|&u| {
        is_word(u) || is_ws(u) || matches!(u, 0x2e | 0x3a | 0x28 | 0x29 | 0x2f | 0x2c | 0x25 | 0x2d)
    });
    ok.then_some(group)
}

/// `/^[\w\s.#:*,()\[\]=+~|>-]+$/`.
fn is_selector(value: &[u16]) -> bool {
    !value.is_empty()
        && value.iter().all(|&u| {
            is_word(u)
                || is_ws(u)
                || matches!(
                    u,
                    0x2e | 0x23
                        | 0x3a
                        | 0x2a
                        | 0x2c
                        | 0x28
                        | 0x29
                        | 0x5b
                        | 0x5d
                        | 0x3d
                        | 0x2b
                        | 0x7e
                        | 0x7c
                        | 0x3e
                        | 0x2d
                )
        })
}

/// `rules`. The nesting level is below five, so the recursion is bounded.
fn rules(items: &[Statement], level: usize) -> Vec<CssPart> {
    let mut result = Vec::new();
    let mut i = 0;
    while let Some(item) = items.get(i) {
        if item.end != Some(OPEN_BRACE) {
            i += 1;
            continue;
        }
        let mut close = i + 1;
        let mut depth = 1usize;
        while let Some(next) = items.get(close) {
            if next.end == Some(OPEN_BRACE) {
                depth += 1;
            }
            if next.end == Some(CLOSE_BRACE) {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            close += 1;
        }
        if close == items.len() {
            break;
        }
        let block = items.get(i + 1..=close).unwrap_or(&[]);
        i = close + 1;
        let value = &item.value;
        if let (Some(query), true) = (media_query(value), level < 4) {
            // The closing brace may itself carry the last text in the block.
            let nested = rules(block.get(..block.len() - 1).unwrap_or(&[]), level + 1);
            if !nested.is_empty() {
                let mut head = units("@media ");
                head.extend_from_slice(js::trim(query));
                head.extend(units(" { "));
                result.push(CssPart::Text(head));
                result.extend(nested);
                result.push(text("} "));
            }
        } else if is_selector(value)
            && !block.iter().enumerate().any(|(index, entry)| {
                entry.end == Some(OPEN_BRACE)
                    || (entry.end == Some(CLOSE_BRACE) && index + 1 < block.len())
            })
        {
            let safe = declarations(block);
            if !safe.is_empty() {
                let mut head = value.clone();
                head.extend(units(" { "));
                result.push(CssPart::Text(head));
                result.extend(safe);
                result.push(text("} "));
            }
        }
    }
    result
}

/// `sanitiseCss(input, inline)`.
pub fn sanitise_css(input: &[u16], inline: bool) -> Vec<CssPart> {
    let Some(items) = statements(input) else {
        return Vec::new();
    };
    if !inline {
        return rules(&items, 0);
    }
    if items
        .iter()
        .all(|item| item.end != Some(OPEN_BRACE) && item.end != Some(CLOSE_BRACE))
    {
        declarations(&items)
    } else {
        Vec::new()
    }
}

/// Publishes `sanitiseCss(input, inline)`: one field per part, a tag unit (0 for text, 1 for a URL)
/// followed by the part's units.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_css_sanitise(ptr: *const u16, units: usize, inline: u32) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    let fields: Vec<Vec<u16>> = sanitise_css(input, inline != 0)
        .into_iter()
        .map(|part| {
            let (tag, mut field) = match part {
                CssPart::Text(field) => (0, field),
                CssPart::Url(field) => (1, field),
            };
            field.insert(0, tag);
            field
        })
        .collect();
    let refs: Vec<&[u16]> = fields.iter().map(Vec::as_slice).collect();
    abi::publish(abi::pack(&refs));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn render(parts: &[CssPart]) -> Vec<String> {
        parts
            .iter()
            .map(|part| match part {
                CssPart::Text(text) => String::from_utf16_lossy(text),
                CssPart::Url(url) => format!("url:{}", String::from_utf16_lossy(url)),
            })
            .collect()
    }

    #[test]
    fn the_function_list_is_sorted_and_complete() {
        let real: Vec<&str> = FUNCTIONS
            .iter()
            .copied()
            .filter(|name| !name.is_empty())
            .collect();
        assert!(real.windows(2).all(|pair| pair[0] < pair[1]), "sorted");
        assert_eq!(real.len(), 57);
    }

    #[test]
    fn inline_declarations_are_filtered() {
        let parts = sanitise_css(
            &u("color: red; position: fixed; behavior: x; width: calc(1px + 2px) !important"),
            true,
        );
        assert_eq!(
            render(&parts),
            vec![
                "color: ",
                "red",
                "; ",
                "position: ",
                "static",
                "; ",
                "width: ",
                "calc(1px + 2px)",
                " !important; "
            ]
        );
    }

    #[test]
    fn style_rules_keep_safe_selectors_and_media() {
        let parts = sanitise_css(&u("@media screen and (min-width: 1px) { p { color: red } } @import x; a > b { top: 1px }"), false);
        assert_eq!(
            render(&parts),
            vec![
                "@media screen and (min-width: 1px) { ",
                "p { ",
                "color: ",
                "red",
                "; ",
                "} ",
                "} ",
                "a > b { ",
                "top: ",
                "1px",
                "; ",
                "} "
            ]
        );
    }

    #[test]
    fn remote_images_become_url_parts() {
        let parts = sanitise_css(&u("background: url('https://example.com/a.png') red"), true);
        assert_eq!(
            render(&parts),
            vec![
                "background: ",
                "",
                "url:https://example.com/a.png",
                " red",
                "; "
            ]
        );
        assert!(sanitise_css(&u("color: url('https://example.com/a.png')"), true).is_empty());
    }

    #[test]
    fn unbalanced_input_gives_nothing() {
        assert!(sanitise_css(&u("a { color: red"), false).is_empty());
        assert!(sanitise_css(&u("color: \"red"), true).is_empty());
        assert!(sanitise_css(&u("color: red\\"), true).is_empty());
        assert!(sanitise_css(&u("color: red /* x"), true).is_empty());
        assert!(sanitise_css(&u("color: red)"), true).is_empty());
    }
}
