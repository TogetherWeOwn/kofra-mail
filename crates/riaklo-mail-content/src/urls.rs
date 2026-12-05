//! Port of `workers/mail-content/src/urls.ts`. Every function reads UTF-16 code units, as the
//! TypeScript reads JavaScript strings. The signatures below are the contract the sanitiser
//! (`sanitise.rs`) and CSS port (`css.rs`) are written against; the bodies are filled in by the
//! URL port. Behaviour must match the TypeScript for every input, including lone surrogates.

/// `HtmlEscape` in urls.ts: which characters `escape_html` and `measure_html` rewrite.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HtmlEscape {
    Text,
    Attribute,
    EncodedAttribute,
    RewriterText,
}

/// `decodeAttribute`: decodes the known character-reference subset, or `None` for an ambiguous or invalid one.
pub fn decode_attribute(_input: &[u16]) -> Option<Vec<u16>> {
    todo!("URL port")
}

/// `escapeHtml`.
pub fn escape_html(_value: &[u16], _mode: HtmlEscape) -> Vec<u16> {
    todo!("URL port")
}

/// `measureHtml`: the UTF-8 byte size of `value` (escaped by `mode`, if any), or `None` once it passes `limit`.
/// `limit` may be negative (the TypeScript passes `left`, which can go below zero), which always gives `None`
/// for a non-empty value and for an empty one too, as `0 > limit` does there.
pub fn measure_html(_value: &[u16], _limit: i64, _mode: Option<HtmlEscape>) -> Option<usize> {
    todo!("URL port")
}

/// `trimUrl`: strips leading and trailing U+0020 only.
pub fn trim_url(_value: &[u16]) -> &[u16] {
    todo!("URL port")
}

/// `isWebUrl`: an `http:` or `https:` URL that WHATWG URL parsing accepts, with no control character, space or backslash.
pub fn is_web_url(_value: &[u16]) -> bool {
    todo!("URL port")
}

/// `isRemoteImageUrl`.
pub fn is_remote_image_url(_value: &[u16]) -> bool {
    todo!("URL port")
}

/// `isAnchorUrl`.
pub fn is_anchor_url(_value: &[u16]) -> bool {
    todo!("URL port")
}

/// `getContentId`: the decoded id of a `cid:` URL.
pub fn get_content_id(_value: &[u16]) -> Option<Vec<u16>> {
    todo!("URL port")
}

/// `isDataImage`.
pub fn is_data_image(_value: &[u16]) -> bool {
    todo!("URL port")
}

/// `cssUrl`: `url("...")` with the characters that could end the string or the style element escaped.
pub fn css_url(_url: &[u16]) -> Vec<u16> {
    todo!("URL port")
}
