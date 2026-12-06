//! The Riaklo Mail API wire contract (see `contracts/mail-api`) as Rust types.
//!
//! TypeScript is the source of truth. `contracts/mail-api/src/rust-fixtures.ts` declares typed
//! fixtures with `satisfies`, and its test writes them to `contracts/mail-api/fixtures`. The tests of
//! this crate replay those files: every wire document must survive a round trip unchanged, every
//! rejected document must fail to parse, and every function vector must give the same result.
//!
//! Wire rules the types follow:
//! - JSON is camelCase. An optional field is omitted when absent and never `null`; a `null` for it is
//!   refused on read. A field typed `T | null` is always present.
//! - Request types refuse unknown fields (the server answers 400 `unknown_field`). Response types
//!   ignore them, as clients must.
//! - Counts and sizes are unsigned integers; the contract has no fractional number.
//!
//! Strings are `&str` and so always valid Unicode. A JavaScript string may also hold a lone
//! surrogate, which Rust cannot represent and `serde_json` refuses to read. The helpers here are
//! only specified for valid Unicode input.

pub mod errors;
pub mod headers;
pub mod limits;
pub mod routes;
pub mod wire;

pub use errors::*;
pub use headers::*;
pub use limits::*;
pub use routes::*;
pub use wire::*;
