//! Pure, stateless helpers for Riaklo Mail (parsing, and outbound MIME), compiled to wasm.
//!
//! Every function works on UTF-16 code units, as the TypeScript it replaces
//! does, so a lone surrogate never changes the result. The wasm module is a raw
//! C ABI with no generated glue: see [`abi`].

pub mod abi;
pub mod abi_contract;
pub mod auth_verdict;
pub mod bytes;
pub mod entities;
pub mod html_to_text;
pub mod link_values;
pub mod mailbox_name;
pub mod object_key;
pub mod send_mime;
pub mod send_result_backoff;

/// Bumped when an exported function's signature or meaning changes.
pub const ABI_VERSION: u32 = 2;
