//! Pure, stateless helpers for Riaklo Mail (parsing, and outbound MIME), compiled to wasm.
//!
//! Every function works on UTF-16 code units, as the TypeScript it replaces
//! does, so a lone surrogate never changes the result. The wasm module is a raw
//! C ABI with no generated glue: see [`abi`].

pub mod abi;
pub mod entities;
pub mod html_to_text;
pub mod send_mime;

/// Bumped when an exported function's signature or meaning changes.
pub const ABI_VERSION: u32 = 2;
