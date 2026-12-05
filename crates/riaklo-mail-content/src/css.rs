//! Port of `workers/mail-content/src/css.ts`. The signature below is the contract the sanitiser
//! (`sanitise.rs`) is written against; the body is filled in by the CSS port. Behaviour must match
//! the TypeScript for every input, including lone surrogates (inputs are UTF-16 code units).

/// `CssPart` in css.ts: literal CSS text, or a remote image URL the caller turns into a reference slot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CssPart {
    Text(Vec<u16>),
    Url(Vec<u16>),
}

/// `sanitiseCss(input, inline)`.
pub fn sanitise_css(_input: &[u16], _inline: bool) -> Vec<CssPart> {
    todo!("CSS port")
}
