//! Pure Riaklo Mail content-origin helpers, compiled to wasm for the `mail-content` Worker.
//!
//! Port of `workers/mail-content/src/{sanitise,css,urls,tokens,mime-budget}.ts`
//! (docs/rust-port-plan.md, slice 4). Every function works on UTF-16 code units, as the
//! TypeScript does, so a lone surrogate behaves as it does today. The module is a raw C ABI
//! with no generated glue: see [`abi`]. Cryptography stays in the Worker: the module never
//! sees a signing key.

pub mod abi;
pub mod css;
pub mod mime_budget;
pub mod sanitise;
pub mod tokens;
pub mod urls;

/// Bumped when an exported function's signature or meaning changes.
pub const ABI_VERSION: u32 = 1;
