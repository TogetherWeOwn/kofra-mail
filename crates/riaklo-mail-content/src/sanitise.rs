//! Port of `workers/mail-content/src/sanitise.ts`: the HTML sanitiser for the content origin.
//!
//! The TypeScript is the specification. This module produces the same output for every input,
//! including its quirks, which the notes below call out. It uses `lol_html`, the engine behind
//! the Workers `HTMLRewriter`, configured as workerd configures it (strict, UTF-8, a 3 MiB memory
//! limit, 1 KiB preallocated), and runs the same two passes: pass one replaces removed and
//! non-HTML elements with `<!---->`, pass two builds the output.
//!
//! Quirks kept on purpose (the differential tests in `workers/mail-content/test-rust` fuzz them):
//! * Input is a JavaScript string. It reaches the parser as `new Response(string)` delivers it: UTF-8,
//!   except that a lone surrogate is its three-byte form, which the parser reads as three U+FFFD.
//! * Workerd's `lol_html` stops at 16,385 open elements: its element stack, which grows by doubling,
//!   cannot be charged for the next doubling within 3 MiB where an element is about 100 bytes. This
//!   build's elements are smaller (wasm32), so the same limit is enforced by counting open elements.
//! * Only the last `&` of an emitted text run matters for the pending-entity check, and the
//!   character classes are ASCII only, as the JavaScript regular expressions are without the `u` flag.
//! * `trimEnd` uses the JavaScript white-space set, not Unicode `White_Space`.
//! * A `fillRefs` marker is `\0` `h|a|s` digits `\0`; matches do not overlap, and an index outside
//!   the minted URLs reads as a missing URL, whatever its digit count.
//! * `maxBytes` and the plain-text limit are IEEE-754 doubles, so NaN means "no limit" and a
//!   fractional limit floors, as the `>` comparisons in the TypeScript do.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::error::Error;
use std::fmt;
use std::rc::Rc;

use lol_html::html_content::{ContentType, Element};
use lol_html::{doc_text, element, end_tag, HtmlRewriter, MemorySettings, Settings};

use crate::abi;
use crate::css::{sanitise_css, CssPart};
use crate::urls::{
    css_url, decode_attribute, escape_html, get_content_id, is_anchor_url, is_data_image,
    is_remote_image_url, is_web_url, measure_html, trim_url, HtmlEscape,
};

/// `SANITIZER_VERSION`.
pub const SANITIZER_VERSION: u32 = 2;
/// `maxBodyHtmlBytes`.
pub const MAX_BODY_HTML_BYTES: i64 = 8 * 1024 * 1024;
/// `maxStyleBytes`.
pub const MAX_STYLE_BYTES: i64 = 1024 * 1024;
/// The most remote images one message may reference.
pub const MAX_REMOTE_IMAGES: usize = 100;
/// The `lol_html` memory limit workerd sets on an HTMLRewriter.
const REWRITER_MEMORY_LIMIT: usize = 3 * 1024 * 1024;
const REWRITER_PREALLOCATED: usize = 1024;
/// The most elements workerd's rewriter keeps open (see the module notes).
const MAX_OPEN_ELEMENTS: usize = 16384;

pub const PREFIX: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><style>body { font-family: system-ui, sans-serif; overflow-wrap: anywhere; } pre { white-space: pre-wrap; overflow-wrap: anywhere; } img { max-width: 100%; }</style></head><body>";
pub const SUFFIX: &str = "</body></html>";
const EMPTY_IMAGE: &str = "<span></span>";
const HTML_NAMESPACE: &str = "http://www.w3.org/1999/xhtml";

const KEPT: &[&str] = &[
    "a",
    "abbr",
    "b",
    "blockquote",
    "br",
    "caption",
    "center",
    "code",
    "col",
    "colgroup",
    "dd",
    "del",
    "div",
    "dl",
    "dt",
    "em",
    "font",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "ins",
    "li",
    "ol",
    "p",
    "pre",
    "q",
    "s",
    "small",
    "span",
    "strike",
    "strong",
    "style",
    "sub",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "tt",
    "u",
    "ul",
    "wbr",
];
const REMOVED: &[&str] = &[
    "script",
    "noscript",
    "template",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "form",
    "input",
    "button",
    "select",
    "textarea",
    "option",
    "svg",
    "math",
    "link",
    "meta",
    "base",
    "title",
    "audio",
    "video",
    "source",
    "track",
    "canvas",
    "xmp",
    "noembed",
    "noframes",
    "plaintext",
    "listing",
];
const VOID_KEPT: &[&str] = &["br", "col", "hr", "img", "wbr"];
const GLOBAL_ATTRS: &[&str] = &[
    "align",
    "valign",
    "bgcolor",
    "color",
    "width",
    "height",
    "border",
    "cellpadding",
    "cellspacing",
    "colspan",
    "rowspan",
    "dir",
    "lang",
    "class",
    "style",
    "title",
];

/// `ContentRef`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ContentRef {
    Cid(Vec<u16>),
    Img(Vec<u16>),
}

/// `SanitisedBody.unsafe`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unsafe {
    AmbiguousMarkup,
    OutputTooLarge,
}

/// A sanitiser result: the page, the references in slot order, and why the body must not be shown (if so).
#[derive(Debug, PartialEq, Eq)]
pub struct Sanitised {
    pub html: Vec<u16>,
    pub refs: Vec<ContentRef>,
    pub unsafe_reason: Option<Unsafe>,
}

pub fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn prefix_units() -> usize {
    PREFIX.len()
}

fn suffix_units() -> usize {
    SUFFIX.len()
}

/// A JavaScript `>` comparison against a double limit, as an integer limit for `measure_html`.
/// The value lengths and sizes compared are integers, so flooring is exact; NaN never trips.
pub fn limit_of(limit: f64) -> i64 {
    if limit.is_nan() || limit >= 9.0e18 {
        i64::MAX
    } else if limit <= -9.0e18 {
        i64::MIN
    } else {
        limit.floor() as i64
    }
}

/// JavaScript `WhiteSpace` and `LineTerminator`, the set `String.prototype.trimEnd` removes.
fn is_js_space(unit: u16) -> bool {
    matches!(
        unit,
        0x09..=0x0d | 0x20 | 0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff
    )
}

fn trim_end(value: &[u16]) -> &[u16] {
    let mut end = value.len();
    while end > 0 && is_js_space(value[end - 1]) {
        end -= 1;
    }
    &value[..end]
}

fn is_ascii_alnum(unit: u16) -> bool {
    matches!(unit, 0x30..=0x39 | 0x41..=0x5a | 0x61..=0x7a)
}

/// `/^[a-z\d#;]/i` on the first code unit.
fn starts_entity_tail(text: &[u16]) -> bool {
    text.first().is_some_and(|&unit| {
        is_ascii_alnum(unit) || unit == u16::from(b'#') || unit == u16::from(b';')
    })
}

/// `/&(?:[a-z\d]*|#[a-z\d]*)$/i`: an `&` followed to the end by ASCII letters and digits, or by `#` and then those.
/// An earlier `&` cannot match, since `&` is outside both classes.
fn ends_with_open_entity(text: &[u16]) -> bool {
    let Some(at) = text.iter().rposition(|&unit| unit == u16::from(b'&')) else {
        return false;
    };
    let rest = &text[at + 1..];
    let rest = rest.strip_prefix(&[u16::from(b'#')]).unwrap_or(rest);
    rest.iter().all(|&unit| is_ascii_alnum(unit))
}

/// `slot(context, index)`.
fn slot(context: u8, index: usize) -> Vec<u16> {
    let mut out = vec![0, u16::from(context)];
    out.extend(index.to_string().encode_utf16());
    out.push(0);
    out
}

/// The sanitiser stopped at its output limit.
#[derive(Debug)]
struct Abort;

impl fmt::Display for Abort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HTML output limit exceeded")
    }
}

impl Error for Abort {}

struct StyleBlock {
    attrs: Vec<(String, Vec<u16>)>,
    text: Vec<u16>,
    bytes: i64,
    dropped: bool,
}

/// Where a `ref` is used: `h` an HTML `src` attribute, `a` a CSS attribute, `s` raw CSS.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RefContext {
    H,
    A,
    S,
}

impl RefContext {
    fn letter(self) -> u8 {
        match self {
            RefContext::H => b'h',
            RefContext::A => b'a',
            RefContext::S => b's',
        }
    }
}

struct State {
    out: Vec<u16>,
    refs: Vec<ContentRef>,
    cid_slots: HashMap<Vec<u16>, usize>,
    remote_allowed: bool,
    phishing: bool,
    remote_count: usize,
    style: Option<StyleBlock>,
    text_parts: Vec<u16>,
    text_bytes: i64,
    pending_entity: bool,
    left: i64,
    too_large: bool,
    open: Rc<Cell<usize>>,
    track: bool,
}

type Attrs = Vec<(String, Vec<u16>)>;

impl State {
    fn new(remote_allowed: bool, phishing: bool) -> Self {
        State {
            out: Vec::new(),
            refs: Vec::new(),
            cid_slots: HashMap::new(),
            remote_allowed,
            phishing,
            remote_count: 0,
            style: None,
            text_parts: Vec::new(),
            text_bytes: 0,
            pending_entity: false,
            left: MAX_BODY_HTML_BYTES - prefix_units() as i64 - suffix_units() as i64,
            too_large: false,
            open: Rc::new(Cell::new(0)),
            track: false,
        }
    }

    /// `measure`: the size, or the output-limit abort.
    fn measure(
        &mut self,
        value: &[u16],
        limit: i64,
        mode: Option<HtmlEscape>,
    ) -> Result<usize, Abort> {
        match measure_html(value, limit, mode) {
            Some(size) => Ok(size),
            None => {
                self.too_large = true;
                Err(Abort)
            }
        }
    }

    /// `emit`: the range of `out` that was appended.
    fn emit(
        &mut self,
        value: &[u16],
        mode: Option<HtmlEscape>,
    ) -> Result<std::ops::Range<usize>, Abort> {
        let size = self.measure(value, self.left, mode)?;
        self.left -= size as i64;
        let start = self.out.len();
        match mode {
            Some(mode) => self.out.extend(escape_html(value, mode)),
            None => self.out.extend_from_slice(value),
        }
        Ok(start..self.out.len())
    }

    fn emit_str(&mut self, value: &str) -> Result<(), Abort> {
        self.emit(&units(value), None).map(|_| ())
    }

    fn emit_markup(&mut self, markup: &str) -> Result<(), Abort> {
        self.pending_entity = false;
        self.emit_str(markup)
    }

    fn emit_text(&mut self, text: &[u16]) -> Result<(), Abort> {
        if text.is_empty() {
            return Ok(());
        }
        let mut text = text;
        // Keep already-encoded references, but prevent a new entity match across a discarded node.
        if self.pending_entity && starts_entity_tail(text) {
            self.emit_str(&format!("&#{};", text[0]))?;
            text = &text[1..];
        }
        let range = self.emit(text, Some(HtmlEscape::RewriterText))?;
        self.pending_entity = ends_with_open_entity(&self.out[range]);
        Ok(())
    }

    /// `ref`: the slot (or the CSS or HTML placeholder) for a reference.
    fn reference(&mut self, context: RefContext, value: ContentRef) -> Vec<u16> {
        match &value {
            ContentRef::Img(_) => {
                if !self.remote_allowed || self.remote_count >= MAX_REMOTE_IMAGES {
                    return if context == RefContext::H {
                        Vec::new()
                    } else {
                        units("none")
                    };
                }
                self.remote_count += 1;
            }
            ContentRef::Cid(id) => {
                if let Some(&existing) = self.cid_slots.get(id) {
                    return slot(context.letter(), existing);
                }
                self.cid_slots.insert(id.clone(), self.refs.len());
            }
        }
        self.refs.push(value);
        slot(context.letter(), self.refs.len() - 1)
    }

    /// `css`: the sanitised parts without trailing white space.
    fn css(input: &[u16], inline: bool) -> Vec<CssPart> {
        let mut parts = sanitise_css(input, inline);
        while let Some(CssPart::Text(last)) = parts.last_mut() {
            let kept = trim_end(last).len();
            if kept > 0 {
                last.truncate(kept);
                break;
            }
            parts.pop();
        }
        parts
    }

    fn emit_css(&mut self, parts: Vec<CssPart>, inline: bool) -> Result<(), Abort> {
        for part in parts {
            match part {
                CssPart::Text(text) => {
                    self.emit(
                        &text,
                        if inline {
                            Some(HtmlEscape::Attribute)
                        } else {
                            None
                        },
                    )?;
                }
                CssPart::Url(url) => {
                    let placeholder = self.reference(
                        if inline { RefContext::A } else { RefContext::S },
                        ContentRef::Img(url),
                    );
                    self.emit(&placeholder, None)?;
                }
            }
        }
        Ok(())
    }

    /// `boundedDecode`.
    fn bounded_decode(&mut self, raw: &[u16]) -> Result<Option<Vec<u16>>, Abort> {
        self.measure(raw, MAX_BODY_HTML_BYTES, None)?;
        Ok(decode_attribute(raw))
    }

    fn attribute(&mut self, name: &str, value: &[u16], mode: HtmlEscape) -> Result<(), Abort> {
        self.emit_str(&format!(" {name}=\""))?;
        self.emit(value, Some(mode))?;
        self.emit_str("\"")
    }

    fn attributes(&mut self, tag: &str, attrs: &[(String, Vec<u16>)]) -> Result<(), Abort> {
        let mut seen: HashSet<&str> = HashSet::new();
        for (name, raw) in attrs {
            if !seen.insert(name.as_str()) {
                continue;
            }
            if name == "style" {
                let decoded = self.bounded_decode(raw)?;
                let parts = match decoded {
                    Some(decoded) => Self::css(&decoded, true),
                    None => Vec::new(),
                };
                if !parts.is_empty() {
                    self.emit_str(" style=\"")?;
                    self.emit_css(parts, true)?;
                    self.emit_str("\"")?;
                }
            } else if name == "href" && tag == "a" && !self.phishing {
                let decoded = self.bounded_decode(raw)?.unwrap_or_default();
                let url = trim_url(&decoded);
                if is_anchor_url(url) {
                    self.attribute(name, url, HtmlEscape::Attribute)?;
                }
            } else if GLOBAL_ATTRS.contains(&name.as_str()) || (tag == "img" && name == "alt") {
                self.attribute(name, raw, HtmlEscape::EncodedAttribute)?;
            }
        }
        if tag == "a" {
            self.emit_str(" target=\"_blank\" rel=\"noopener noreferrer\"")?;
        }
        Ok(())
    }

    /// The pass-two element callback.
    fn element(
        this: &Rc<RefCell<State>>,
        el: &mut Element<'_, '_>,
    ) -> Result<(), Box<dyn Error + Send + Sync>> {
        let (open, track) = {
            let state = this.borrow();
            (Rc::clone(&state.open), state.track)
        };
        if track {
            track_open(&open, el)?;
        }
        let tag = el.tag_name();
        if REMOVED.contains(&tag.as_str()) || el.namespace_uri() != HTML_NAMESPACE {
            return Err("Uncertain HTML structure".into());
        }
        if !KEPT.contains(&tag.as_str()) {
            return Ok(()); // unwrap; descend without copying the tag
        }
        let attrs: Attrs = el
            .attributes()
            .iter()
            .map(|attr| (attr.name(), attr.value().encode_utf16().collect()))
            .collect();
        let mut state = this.borrow_mut();
        if tag == "style" {
            state.style = Some(StyleBlock {
                attrs,
                text: Vec::new(),
                bytes: 0,
                dropped: false,
            });
            let shared = Rc::clone(this);
            el.on_end_tag(end_tag!(move |_| {
                let mut state = shared.borrow_mut();
                let Some(block) = state.style.take() else {
                    return Ok(());
                };
                if block.dropped {
                    return Ok(());
                }
                state.emit_markup("<style")?;
                state.attributes("style", &block.attrs)?;
                state.emit_str(">")?;
                let parts = State::css(&block.text, false);
                state.emit_css(parts, false)?;
                state.emit_str("</style>")?;
                Ok(())
            }))?;
            // An unclosed style is not emitted; no original raw text is copied.
            return Ok(());
        }
        let mut src: Vec<u16> = Vec::new();
        let mut data: Option<Vec<u16>> = None;
        if tag == "img" {
            let raw: Vec<u16> = el
                .get_attribute("src")
                .unwrap_or_default()
                .encode_utf16()
                .collect();
            let decoded = state.bounded_decode(&raw)?.unwrap_or_default();
            let value = trim_url(&decoded);
            match get_content_id(value) {
                Some(id) if !id.is_empty() => {
                    src = state.reference(RefContext::H, ContentRef::Cid(id))
                }
                _ => {
                    if is_data_image(value) {
                        data = Some(value.to_vec());
                    } else if is_web_url(value) {
                        if is_remote_image_url(value) {
                            src = state.reference(RefContext::H, ContentRef::Img(value.to_vec()));
                        }
                        if src.is_empty() {
                            state.emit_markup(EMPTY_IMAGE)?;
                            return Ok(());
                        }
                    }
                }
            }
        }
        state.emit_markup(&format!("<{tag}"))?;
        state.attributes(&tag, &attrs)?;
        state.emit(&src, None)?;
        if let Some(data) = &data {
            state.attribute("src", data, HtmlEscape::Attribute)?;
        }
        state.emit_str(">")?;
        drop(state);
        if !VOID_KEPT.contains(&tag.as_str()) {
            let shared = Rc::clone(this);
            el.on_end_tag(end_tag!(move |_| {
                shared.borrow_mut().emit_markup(&format!("</{tag}>"))?;
                Ok(())
            }))?;
        }
        Ok(())
    }

    /// The pass-two text callback.
    fn text(&mut self, text: &[u16], last_in_text_node: bool) -> Result<(), Abort> {
        if let Some(style) = &mut self.style {
            if style.dropped {
                return Ok(());
            }
            match measure_html(text, MAX_STYLE_BYTES - style.bytes, None) {
                None => {
                    style.dropped = true;
                    style.text.clear();
                }
                Some(size) => {
                    style.bytes += size as i64;
                    style.text.extend_from_slice(text);
                }
            }
            return Ok(());
        }
        self.text_bytes += self.measure(
            text,
            self.left - self.text_bytes,
            Some(HtmlEscape::RewriterText),
        )? as i64;
        self.text_parts.extend_from_slice(text);
        if last_in_text_node {
            let whole = std::mem::take(&mut self.text_parts);
            self.emit_text(&whole)?;
            self.text_bytes = 0;
        }
        Ok(())
    }
}

/// How the first pass or the second failed.
enum Failure {
    Ambiguous,
    TooLarge,
}

/// Counts the elements the rewriter holds open, as its own element stack does: a start tag that can have
/// content pushes one, and the end tag that closes an element drops it and everything above it.
/// Fails where workerd's rewriter fails to grow its stack.
fn track_open(
    open: &Rc<Cell<usize>>,
    el: &mut Element<'_, '_>,
) -> Result<(), Box<dyn Error + Send + Sync>> {
    if !el.can_have_content() {
        return Ok(());
    }
    let index = open.get();
    if index >= MAX_OPEN_ELEMENTS {
        return Err("The memory limit has been exceeded".into());
    }
    open.set(index + 1);
    let shared = Rc::clone(open);
    el.on_end_tag(end_tag!(move |_| {
        shared.set(index);
        Ok(())
    }))?;
    Ok(())
}

fn rewriter_memory() -> MemorySettings {
    MemorySettings {
        preallocated_parsing_buffer_size: REWRITER_PREALLOCATED,
        max_allowed_memory_usage: REWRITER_MEMORY_LIMIT,
    }
}

/// Pass one: replace each removed or non-HTML element with a comment, so text on its two sides stays apart.
fn strip_removed(input: &[u8]) -> Result<Vec<u8>, Failure> {
    let mut output: Vec<u8> = Vec::with_capacity(input.len());
    let settings = Settings {
        element_content_handlers: vec![element!("*", |el| {
            if REMOVED.contains(&el.tag_name().as_str()) || el.namespace_uri() != HTML_NAMESPACE {
                el.replace("<!---->", ContentType::Html);
            }
            Ok(())
        })],
        memory_settings: rewriter_memory(),
        ..Settings::new()
    };
    let mut rewriter = HtmlRewriter::new(settings, |chunk: &[u8]| output.extend_from_slice(chunk));
    rewriter.write(input).map_err(|_| Failure::Ambiguous)?;
    rewriter.end().map_err(|_| Failure::Ambiguous)?;
    Ok(output)
}

/// Whether `input` has enough tags to hold more than `MAX_OPEN_ELEMENTS` elements open at once.
fn could_nest_too_deep(input: &[u8]) -> bool {
    input.iter().filter(|&&byte| byte == b'<').count() > MAX_OPEN_ELEMENTS
}

/// Runs the rewriter over `input` with nothing but the open element count, and fails where workerd's rewriter
/// would fail to grow its element stack. Its output is not used: an end tag handler on an element that pass one
/// replaces changes what the rewriter does with the markup after it, so pass one itself carries no handler.
fn check_depth(input: &[u8]) -> Result<(), Failure> {
    let open = Rc::new(Cell::new(0usize));
    let settings = Settings {
        element_content_handlers: vec![element!("*", move |el| {
            if REMOVED.contains(&el.tag_name().as_str()) || el.namespace_uri() != HTML_NAMESPACE {
                el.replace("<!---->", ContentType::Html);
            }
            track_open(&open, el)
        })],
        memory_settings: rewriter_memory(),
        ..Settings::new()
    };
    let mut rewriter = HtmlRewriter::new(settings, |_: &[u8]| {});
    rewriter.write(input).map_err(|_| Failure::Ambiguous)?;
    rewriter.end().map_err(|_| Failure::Ambiguous)?;
    Ok(())
}

/// The input as the Workers runtime hands it to the rewriter: UTF-8, except that a lone surrogate is
/// written as its three-byte form (WTF-8), which the parser then reads as three replacement characters.
fn encode_input(html: &[u16]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(html.len() + html.len() / 2);
    let mut at = 0;
    while at < html.len() {
        let unit = u32::from(html[at]);
        at += 1;
        let code = if (0xd800..0xdc00).contains(&unit) {
            match html.get(at).map(|&low| u32::from(low)) {
                Some(low) if (0xdc00..0xe000).contains(&low) => {
                    at += 1;
                    0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00)
                }
                _ => unit,
            }
        } else {
            unit
        };
        match code {
            0..=0x7f => bytes.push(code as u8),
            0x80..=0x7ff => bytes.extend([0xc0 | (code >> 6) as u8, 0x80 | (code & 0x3f) as u8]),
            0x800..=0xffff => bytes.extend([
                0xe0 | (code >> 12) as u8,
                0x80 | ((code >> 6) & 0x3f) as u8,
                0x80 | (code & 0x3f) as u8,
            ]),
            _ => bytes.extend([
                0xf0 | (code >> 18) as u8,
                0x80 | ((code >> 12) & 0x3f) as u8,
                0x80 | ((code >> 6) & 0x3f) as u8,
                0x80 | (code & 0x3f) as u8,
            ]),
        }
    }
    bytes
}

/// `sanitise`, for a string input. `ri` is the member's remote-image choice and `phishing` the verdict.
pub fn sanitise(html: &[u16], ri: bool, phishing: bool) -> Sanitised {
    let bytes = encode_input(html);
    let state = Rc::new(RefCell::new(State::new(ri && !phishing, phishing)));
    let failure = run(&bytes, &state).err();
    let mut state = state.borrow_mut();
    let failure = if state.too_large {
        Some(Failure::TooLarge)
    } else {
        failure
    };
    match failure {
        Some(Failure::TooLarge) => Sanitised {
            html: wrap(&[]),
            refs: Vec::new(),
            unsafe_reason: Some(Unsafe::OutputTooLarge),
        },
        Some(Failure::Ambiguous) => Sanitised {
            html: wrap(&[]),
            refs: Vec::new(),
            unsafe_reason: Some(Unsafe::AmbiguousMarkup),
        },
        None => {
            let body = std::mem::take(&mut state.out);
            let refs = std::mem::take(&mut state.refs);
            Sanitised {
                html: wrap(&body),
                refs,
                unsafe_reason: None,
            }
        }
    }
}

fn run(bytes: &[u8], state: &Rc<RefCell<State>>) -> Result<(), Failure> {
    let deep = could_nest_too_deep(bytes);
    if deep {
        check_depth(bytes)?;
    }
    let cleaned = strip_removed(bytes)?;
    state.borrow_mut().track = could_nest_too_deep(&cleaned);
    let for_elements = Rc::clone(state);
    let for_text = Rc::clone(state);
    let settings = Settings {
        element_content_handlers: vec![element!("*", move |el| State::element(&for_elements, el))],
        document_content_handlers: vec![doc_text!(move |chunk| {
            let text: Vec<u16> = chunk.as_str().encode_utf16().collect();
            for_text
                .borrow_mut()
                .text(&text, chunk.last_in_text_node())?;
            Ok(())
        })],
        memory_settings: rewriter_memory(),
        ..Settings::new()
    };
    // The parser's copy is not the response: it goes nowhere.
    let mut rewriter = HtmlRewriter::new(settings, |_: &[u8]| {});
    rewriter.write(&cleaned).map_err(|_| Failure::Ambiguous)?;
    rewriter.end().map_err(|_| Failure::Ambiguous)?;
    Ok(())
}

/// `wrap`'s page: the prefix, `body`, the suffix.
fn wrap(body: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(prefix_units() + body.len() + suffix_units());
    out.extend(PREFIX.encode_utf16());
    out.extend_from_slice(body);
    out.extend(SUFFIX.encode_utf16());
    out
}

/// `sanitisePlainText`.
pub fn sanitise_plain_text(text: &[u16]) -> Vec<u16> {
    // HTML consumes the first LF after a pre start tag.
    let mut body = units("<pre>\n");
    body.extend(escape_html(text, HtmlEscape::Text));
    body.extend("</pre>".encode_utf16());
    wrap(&body)
}

/// `boundedPlainText` limit for `max_bytes`: what is left for the text itself.
pub fn plain_text_limit(max_bytes: f64) -> f64 {
    max_bytes - prefix_units() as f64 - suffix_units() as f64 - "<pre>\n</pre>".len() as f64
}

/// `boundedPlainText` for a string: the page, or `None` if it would exceed `max_bytes`.
pub fn bounded_plain_text(text: &[u16], max_bytes: f64) -> Option<Vec<u16>> {
    measure_html(
        text,
        limit_of(plain_text_limit(max_bytes)),
        Some(HtmlEscape::Text),
    )?;
    Some(sanitise_plain_text(text))
}

/// `boundedPlainText` for pieces that are all in hand: each is measured against what the earlier ones left.
pub fn bounded_plain_text_pieces(pieces: &[&[u16]], max_bytes: f64) -> Option<Vec<u16>> {
    let mut left = plain_text_limit(max_bytes);
    let mut joined: Vec<u16> = Vec::with_capacity(pieces.iter().map(|piece| piece.len()).sum());
    for piece in pieces {
        let size = measure_html(piece, limit_of(left), Some(HtmlEscape::Text))?;
        left -= size as f64;
        joined.extend_from_slice(piece);
    }
    Some(sanitise_plain_text(&joined))
}

/// The marker `\0([has])(\d+)\0` at `at`: its context, its digits and its length.
fn marker_at(html: &[u16], at: usize) -> Option<(u8, &[u16], usize)> {
    if html.get(at) != Some(&0) {
        return None;
    }
    let context = match html.get(at + 1).copied() {
        Some(unit) if unit == u16::from(b'h') => b'h',
        Some(unit) if unit == u16::from(b'a') => b'a',
        Some(unit) if unit == u16::from(b's') => b's',
        _ => return None,
    };
    let digits_start = at + 2;
    let mut end = digits_start;
    while html
        .get(end)
        .is_some_and(|&unit| (0x30..=0x39).contains(&unit))
    {
        end += 1;
    }
    if end == digits_start || html.get(end) != Some(&0) {
        return None;
    }
    Some((context, &html[digits_start..end], end + 1 - at))
}

/// Every marker in `html`, left to right and not overlapping: its start, its length, its context and its digits.
/// Lazy, so a page full of markers does not need a list of them in memory.
fn markers(html: &[u16]) -> impl Iterator<Item = (usize, usize, u8, &[u16])> + '_ {
    let mut at = 0;
    std::iter::from_fn(move || {
        while at < html.len() {
            if let Some((context, digits, length)) = marker_at(html, at) {
                let start = at;
                at += length;
                return Some((start, length, context, digits));
            }
            at += 1;
        }
        None
    })
}

/// `urls[Number(index)]` for a digit string: `None` when it is past the end, whatever its length.
fn minted<'a>(urls: &'a [&'a [u16]], digits: &[u16]) -> Option<&'a [u16]> {
    let significant = &digits[digits
        .iter()
        .take_while(|&&unit| unit == u16::from(b'0'))
        .count()..];
    if significant.len() > 9 {
        return None;
    }
    let index = significant
        .iter()
        .fold(0usize, |acc, &unit| acc * 10 + usize::from(unit - 0x30));
    urls.get(index).copied()
}

/// `replacement` in `fillRefs`.
fn replacement(urls: &[&[u16]], context: u8, digits: &[u16]) -> Vec<u16> {
    let none = || {
        if context == b'h' {
            Vec::new()
        } else {
            units("none")
        }
    };
    let url = match minted(urls, digits) {
        Some(url) if !url.is_empty() && is_web_url(url) => url,
        _ => return none(),
    };
    if context == b'h' {
        let mut out = units(" src=\"");
        out.extend(escape_html(url, HtmlEscape::Attribute));
        out.push(u16::from(b'"'));
        return out;
    }
    let value = css_url(url);
    if context == b'a' {
        escape_html(&value, HtmlEscape::Attribute)
    } else {
        value
    }
}

/// What a fill produced: the page, `null` (over the byte ceiling), or a page larger than the caller allows the
/// module to build (the caller then runs the TypeScript, which gives the same answer from its own memory).
pub enum Filled {
    Page(Vec<u16>),
    OverBytes,
    OverUnits,
}

/// `fillRefs` without a ceiling. `urls[i]` is the URL minted for reference `i` (empty for none).
pub fn fill_refs(html: &[u16], urls: &[&[u16]]) -> Vec<u16> {
    match fill_refs_capped(html, urls, None, usize::MAX) {
        Filled::Page(page) => page,
        Filled::OverBytes | Filled::OverUnits => unreachable!("no ceiling and no cap"),
    }
}

/// `fillRefs` with a UTF-8 byte ceiling: the filled page, or `None` if it would not fit.
pub fn fill_refs_bounded(html: &[u16], urls: &[&[u16]], max_bytes: f64) -> Option<Vec<u16>> {
    match fill_refs_capped(html, urls, Some(max_bytes), usize::MAX) {
        Filled::Page(page) => Some(page),
        Filled::OverBytes => None,
        Filled::OverUnits => unreachable!("no cap"),
    }
}

/// `fillRefs`, with an optional UTF-8 byte ceiling and a cap on the length of the page, in code units, that
/// this module will build. A repeated reference fills to its whole URL each time, so the page can be far
/// larger than the input: the length is worked out first (each distinct marker once) and nothing is built
/// when it is over `max_units`.
pub fn fill_refs_capped(
    html: &[u16],
    urls: &[&[u16]],
    max_bytes: Option<f64>,
    max_units: usize,
) -> Filled {
    let mut left = max_bytes;
    let mut offset = 0;
    let mut length = 0usize;
    // The text, and its UTF-8 size when a ceiling asks for it, for each distinct marker.
    let mut cache: HashMap<&[u16], (Vec<u16>, usize)> = HashMap::new();

    let literal = |left: &mut Option<f64>, start: usize, end: usize| -> bool {
        let Some(left) = left else { return true };
        if (end - start) as f64 > *left {
            return false;
        }
        match measure_html(&html[start..end], limit_of(*left), None) {
            Some(size) => {
                *left -= size as f64;
                true
            }
            None => false,
        }
    };

    // First account for each literal and substitution. The expanded string is
    // built once, after the whole document (including repeated refs) fits.
    for (start, marker_length, context, digits) in markers(html) {
        if !literal(&mut left, offset, start) {
            return Filled::OverBytes;
        }
        let marker = &html[start..start + marker_length];
        if !cache.contains_key(marker) {
            let text = replacement(urls, context, digits);
            let bytes = match left {
                Some(left) => match measure_html(&text, limit_of(left), None) {
                    Some(bytes) => bytes,
                    None => return Filled::OverBytes,
                },
                None => 0,
            };
            cache.insert(marker, (text, bytes));
        }
        let (text, bytes) = &cache[marker];
        length = length
            .saturating_add(start - offset)
            .saturating_add(text.len());
        if length > max_units {
            return Filled::OverUnits;
        }
        if let Some(left) = &mut left {
            *left -= *bytes as f64;
            if *left < 0.0 {
                return Filled::OverBytes;
            }
        }
        offset = start + marker_length;
    }
    if !literal(&mut left, offset, html.len()) {
        return Filled::OverBytes;
    }
    if length.saturating_add(html.len() - offset) > max_units {
        return Filled::OverUnits;
    }
    let mut out = Vec::with_capacity(length + (html.len() - offset));
    offset = 0;
    for (start, marker_length, _, _) in markers(html) {
        out.extend_from_slice(&html[offset..start]);
        out.extend_from_slice(&cache[&html[start..start + marker_length]].0);
        offset = start + marker_length;
    }
    out.extend_from_slice(&html[offset..]);
    Filled::Page(out)
}

// The exports. Each reads its input at `ptr` for `units` code units and publishes a result with
// `abi::publish`; see the TypeScript in `workers/mail-content/src/rust-sanitise.ts`.

const FLAG_REMOTE_IMAGES: i32 = 1;
const FLAG_PHISHING: i32 = 2;

fn publish_status_and_text(status: u16, text: &[u16]) {
    abi::publish(abi::pack(&[&[status], text]));
}

/// `sanitise(html, { ri, verdict })` for a string. `flags` bit 0 is `ri`, bit 1 is `verdict === 'phishing'`.
/// Publishes a packed `[status, html, kind, value, kind, value, ...]`: status 0 is a body, 1 is
/// `ambiguous_markup` and 2 is `output_too_large`; a kind is 0 for a `cid` and 1 for an `img`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_sanitise(ptr: *const u16, units: usize, flags: i32) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    let result = sanitise(
        input,
        flags & FLAG_REMOTE_IMAGES != 0,
        flags & FLAG_PHISHING != 0,
    );
    let status: u16 = match result.unsafe_reason {
        None => 0,
        Some(Unsafe::AmbiguousMarkup) => 1,
        Some(Unsafe::OutputTooLarge) => 2,
    };
    let mut out = Vec::with_capacity(result.html.len() + 8);
    abi::push_field(&mut out, &[status]);
    abi::push_field(&mut out, &result.html);
    for reference in &result.refs {
        let (kind, value) = match reference {
            ContentRef::Cid(value) => (0u16, value),
            ContentRef::Img(value) => (1u16, value),
        };
        abi::push_field(&mut out, &[kind]);
        abi::push_field(&mut out, value);
    }
    abi::publish(out);
}

/// `sanitisePlainText(text)`: publishes the page.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_sanitise_plain_text(ptr: *const u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    abi::publish(sanitise_plain_text(input));
}

/// `boundedPlainText(text, maxBytes)` for a string. Publishes a packed `[status, html]`: status 0 is the page
/// and 1 is `null`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_bounded_plain_text(ptr: *const u16, units: usize, max_bytes: f64) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    match bounded_plain_text(input, max_bytes) {
        Some(html) => publish_status_and_text(0, &html),
        None => publish_status_and_text(1, &[]),
    }
}

/// `boundedPlainText(pieces, maxBytes)` for pieces already in hand, packed with `abi::pack`. Publishes a packed
/// `[status, html]`: status 0 is the page, 1 is `null` and 2 is a buffer that is not a valid packing.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_bounded_plain_text_pieces(
    ptr: *const u16,
    units: usize,
    max_bytes: f64,
) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    let Some(pieces) = abi::unpack(input) else {
        return publish_status_and_text(2, &[]);
    };
    match bounded_plain_text_pieces(&pieces, max_bytes) {
        Some(html) => publish_status_and_text(0, &html),
        None => publish_status_and_text(1, &[]),
    }
}

/// `measureHtml(text, limit, 'text')`: the size, or -1 when it passes `limit`. Lets the caller measure
/// the pieces of a text it reads lazily, stopping at the same piece the TypeScript stops at.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_measure_text(ptr: *const u16, units: usize, limit: f64) -> f64 {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    measure_html(input, limit_of(limit), Some(HtmlEscape::Text)).map_or(-1.0, |size| size as f64)
}

/// The room `boundedPlainText` leaves for the text of a page of `maxBytes`.
#[no_mangle]
pub extern "C" fn rmc_plain_text_limit(max_bytes: f64) -> f64 {
    plain_text_limit(max_bytes)
}

/// What a fill export publishes: status 0 is the page, 1 is `null` (over the byte ceiling), 2 is a buffer that is
/// not a valid packing and 3 is a page longer than `max_units`, which the caller builds itself.
fn publish_filled(filled: Filled) {
    match filled {
        Filled::Page(page) => publish_status_and_text(0, &page),
        Filled::OverBytes => publish_status_and_text(1, &[]),
        Filled::OverUnits => publish_status_and_text(3, &[]),
    }
}

/// `fillRefs(output, mint)`: the input is a packed `[html, url0, url1, ...]` with an empty field for a reference
/// with no URL. Publishes a packed `[status, html]` (see `publish_filled`; there is no status 1 without a ceiling).
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_fill_refs(ptr: *const u16, units: usize, max_units: f64) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    let Some((html, urls)) = abi::unpack(input).and_then(|fields| {
        fields
            .split_first()
            .map(|(html, urls)| (*html, urls.to_vec()))
    }) else {
        return publish_status_and_text(2, &[]);
    };
    publish_filled(fill_refs_capped(html, &urls, None, cap_of(max_units)));
}

/// `fillRefs(output, mint, maxBytes)`: the input is as for `rmc_fill_refs`; the status is as for `publish_filled`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units from `rmc_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmc_fill_refs_bounded(
    ptr: *const u16,
    units: usize,
    max_bytes: f64,
    max_units: f64,
) {
    // SAFETY: the caller upholds the contract above.
    let input = unsafe { abi::input(ptr, units) };
    let Some((html, urls)) = abi::unpack(input).and_then(|fields| {
        fields
            .split_first()
            .map(|(html, urls)| (*html, urls.to_vec()))
    }) else {
        return publish_status_and_text(2, &[]);
    };
    publish_filled(fill_refs_capped(
        html,
        &urls,
        Some(max_bytes),
        cap_of(max_units),
    ));
}

/// A cap from the caller, a JS number: anything that is not a usable length means no room at all.
fn cap_of(max_units: f64) -> usize {
    if max_units >= 0.0 && max_units < (usize::MAX as f64) {
        max_units as usize
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(text: &str) -> Vec<u16> {
        units(text)
    }

    #[test]
    fn trim_end_uses_the_javascript_white_space_set() {
        for unit in [
            0x09u16, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029,
            0x202f, 0x205f, 0x3000, 0xfeff,
        ] {
            assert!(
                trim_end(&[0x61, unit, unit]) == [0x61],
                "{unit:#x} is white space"
            );
        }
        for unit in [0x00u16, 0x08, 0x85, 0x180e, 0x200b, 0x2060, 0xfffe] {
            assert!(
                trim_end(&[0x61, unit]) == [0x61, unit],
                "{unit:#x} is not white space"
            );
        }
        assert!(trim_end(&[0x20, 0x09]).is_empty());
    }

    #[test]
    fn an_open_entity_is_only_the_last_ampersand_with_ascii_alphanumerics() {
        for yes in [
            "&", "a&", "&amp", "&#", "&#x41", "x&1", "&&a", "&#a1", "&#&",
        ] {
            assert!(ends_with_open_entity(&u(yes)), "{yes}");
        }
        for no in [
            "", "a", "&amp;", "&a b", "&##", "&é", "&\u{17f}", "&a\n", "&;", "&#;",
        ] {
            assert!(!ends_with_open_entity(&u(no)), "{no}");
        }
        assert!(
            starts_entity_tail(&u("a"))
                && starts_entity_tail(&u("#"))
                && starts_entity_tail(&u(";"))
        );
        assert!(
            !starts_entity_tail(&u(""))
                && !starts_entity_tail(&u("&"))
                && !starts_entity_tail(&u("\u{17f}"))
        );
    }

    #[test]
    fn a_fill_longer_than_its_cap_builds_nothing_and_a_shorter_one_is_unchanged() {
        let url = u("https://c.example/x");
        let urls: Vec<&[u16]> = vec![&url];
        let marker = slot(b'h', 0);
        // 1,000 references to one URL: the page is a thousand times the marker's own length.
        let html: Vec<u16> = (0..1000).flat_map(|_| marker.clone()).collect();
        let whole = fill_refs(&html, &urls);
        assert!(whole.len() > html.len() * 5);
        for max_bytes in [None, Some(f64::INFINITY)] {
            assert!(matches!(
                fill_refs_capped(&html, &urls, max_bytes, whole.len() - 1),
                Filled::OverUnits
            ));
            match fill_refs_capped(&html, &urls, max_bytes, whole.len()) {
                Filled::Page(page) => assert_eq!(page, whole),
                _ => panic!("a page that fits its cap exactly"),
            }
        }
        // A cap of nothing refuses any page with a marker, and an unfilled page that is empty still fits.
        assert!(matches!(
            fill_refs_capped(&html, &urls, None, 0),
            Filled::OverUnits
        ));
        assert!(matches!(
            fill_refs_capped(&[], &urls, None, 0),
            Filled::Page(page) if page.is_empty()
        ));
        // The byte ceiling is still answered first by its own status when the page is over it and within the cap.
        assert!(matches!(
            fill_refs_capped(&html, &urls, Some(10.0), usize::MAX),
            Filled::OverBytes
        ));
        assert_eq!(cap_of(f64::NAN), 0);
        assert_eq!(cap_of(-1.0), 0);
        assert_eq!(cap_of(3.0 * 1024.0 * 1024.0), 3 * 1024 * 1024);
    }

    #[test]
    fn a_slot_is_nul_context_index_nul() {
        assert_eq!(
            slot(b'h', 12),
            vec![0, u16::from(b'h'), u16::from(b'1'), u16::from(b'2'), 0]
        );
    }

    #[test]
    fn markers_do_not_overlap_and_need_digits() {
        let html = [
            0,
            u16::from(b'h'),
            u16::from(b'1'),
            0,
            u16::from(b'a'),
            u16::from(b'2'),
            0,
        ];
        // `\0h1\0` consumes the NUL that would start `\0a2\0`, so the second does not match.
        assert_eq!(markers(&html).count(), 1);
        let two = [
            0,
            u16::from(b'h'),
            u16::from(b'1'),
            0,
            0,
            u16::from(b'a'),
            u16::from(b'2'),
            0,
        ];
        assert_eq!(markers(&two).count(), 2);
        assert!(markers(&[0, u16::from(b'h'), 0]).next().is_none());
        assert!(markers(&[0, u16::from(b'x'), u16::from(b'1'), 0])
            .next()
            .is_none());
        assert!(markers(&[0, u16::from(b'h'), u16::from(b'1')])
            .next()
            .is_none());
        assert!(
            markers(&[0, u16::from(b'h'), 0x0661, 0]).next().is_none(),
            "digits are ASCII"
        );
    }

    #[test]
    fn a_minted_index_past_the_end_is_missing_however_long() {
        let a = u("https://a.test/");
        let urls: Vec<&[u16]> = vec![&a];
        assert_eq!(minted(&urls, &u("0")), Some(&a[..]));
        assert_eq!(minted(&urls, &u("0000000000000000000000")), Some(&a[..]));
        assert_eq!(minted(&urls, &u("1")), None);
        assert_eq!(minted(&urls, &u("99999999999999999999999999")), None);
        assert_eq!(minted(&urls, &u("0000000000000000000000001")), None);
    }

    #[test]
    fn the_double_limit_floors_and_nan_never_trips() {
        assert_eq!(limit_of(10.9), 10);
        assert_eq!(limit_of(-0.5), -1);
        assert_eq!(limit_of(f64::NAN), i64::MAX);
        assert_eq!(limit_of(f64::INFINITY), i64::MAX);
        assert_eq!(limit_of(f64::NEG_INFINITY), i64::MIN);
    }

    #[test]
    fn the_first_pass_replaces_removed_elements_with_a_comment() {
        let out = strip_removed(b"a<script>x</script>b<svg><p>c</p></svg>d<p>e</p>")
            .ok()
            .unwrap();
        assert_eq!(String::from_utf8(out).unwrap(), "a<!---->b<!---->d<p>e</p>");
    }

    #[test]
    fn the_wrapped_page_has_the_prefix_and_suffix() {
        let page = wrap(&u("x"));
        assert_eq!(
            String::from_utf16(&page).unwrap(),
            format!("{PREFIX}x{SUFFIX}")
        );
    }
}
