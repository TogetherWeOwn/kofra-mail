//! Pure, stateless parsing helpers for Riaklo Mail, compiled to wasm.
//!
//! Every function works on UTF-16 code units, as the TypeScript it replaces
//! does, so a lone surrogate never changes the result. The wasm module is a raw
//! C ABI with no generated glue: see [`abi`].

pub mod abi;
pub mod entities;
pub mod html_to_text;

/// Bumped when an exported function's signature or meaning changes.
pub const ABI_VERSION: u32 = 1;
