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
