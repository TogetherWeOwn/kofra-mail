//! The wasm exports of the slice 3 helpers (docs/rust-port-plan.md), in the conventions of
//! [`crate::abi`]: UTF-16 inputs in `rmp_alloc` buffers, text results published for
//! `rmp_result_ptr` and `rmp_result_len`. Predicates return 0 or 1.

use std::cell::RefCell;

use crate::abi::{input, publish};
use crate::auth_verdict::{auth_verdict, Verdict};
use crate::bytes::{ExactReader, MAX_PARSED_PART_BYTES, MAX_RAW_BYTES};
use crate::object_key::{is_object_digest, parse_object_key, ObjectKind};
use crate::send_result_backoff::{NOTICE_BACKOFF_MAX_MS, NOTICE_BACKOFF_MS, RESTORING_NOTICE_MS};

const FLAG_SINGLE_FROM: u32 = 1;
const FLAG_NO_RESULTS: u32 = 2;

thread_local! {
    static EXACT: RefCell<Option<ExactReader>> = const { RefCell::new(None) };
}

/// `authVerdict`: 0 unsupported (run the TypeScript), 1 `none`, 2 `unaligned`, 3 `pass`,
/// 4 another result, published as lower-case ASCII. `flags` bit 0 is `singleFrom`, bit 1
/// means the header is null (`results_ptr` is then ignored).
///
/// # Safety
/// Each pointer must point at its `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_auth_verdict(
    results_ptr: *const u16,
    results_units: usize,
    from_ptr: *const u16,
    from_units: usize,
    flags: u32,
) -> u32 {
    // SAFETY: the caller upholds the contract above.
    let results =
        (flags & FLAG_NO_RESULTS == 0).then(|| unsafe { input(results_ptr, results_units) });
    // SAFETY: as above.
    let from = unsafe { input(from_ptr, from_units) };
    match auth_verdict(results, from, flags & FLAG_SINGLE_FROM != 0) {
        Verdict::Unsupported => 0,
        Verdict::None => 1,
        Verdict::Unaligned => 2,
        Verdict::Pass => 3,
        Verdict::Other(result) => {
            publish(result);
            4
        }
    }
}

/// `parseObjectKey`'s kind: 0 for a key it rejects, 1 `raw`, 2 `att`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_parse_object_key(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    match parse_object_key(unsafe { input(ptr, units) }) {
        None => 0,
        Some(ObjectKind::Raw) => 1,
        Some(ObjectKind::Att) => 2,
    }
}

/// `isObjectDigest` of `units` code units at `ptr`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_is_object_digest(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(is_object_digest(unsafe { input(ptr, units) }))
}

/// `mailboxName`: publishes `JSON.stringify([workspaceId, mailboxId])`.
///
/// # Safety
/// Each pointer must point at its `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_mailbox_name(
    ws_ptr: *const u16,
    ws_units: usize,
    mb_ptr: *const u16,
    mb_units: usize,
) {
    // SAFETY: the caller upholds the contract above.
    let (ws, mb) = unsafe { (input(ws_ptr, ws_units), input(mb_ptr, mb_units)) };
    publish(crate::mailbox_name::mailbox_name(ws, mb));
}

/// `isLinkHost` of `units` code units at `ptr`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_is_link_host(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(crate::link_values::is_link_host(unsafe {
        input(ptr, units)
    }))
}

/// `isLinkFileName` of `units` code units at `ptr`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_is_link_file_name(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(crate::link_values::is_link_file_name(unsafe {
        input(ptr, units)
    }))
}

/// `isLinkUploadId` of `units` code units at `ptr`.
///
/// # Safety
/// `ptr` must point at `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_is_link_upload_id(ptr: *const u16, units: usize) -> u32 {
    // SAFETY: the caller upholds the contract above.
    u32::from(crate::link_values::is_link_upload_id(unsafe {
        input(ptr, units)
    }))
}

/// `readExact`'s size check.
#[no_mangle]
pub extern "C" fn rmp_valid_object_size(size: f64, limit: f64) -> u32 {
    u32::from(crate::bytes::valid_object_size(size, limit))
}

/// Starts the byte accounting of one `readExact`: 0 ok, 1 invalid size.
#[no_mangle]
pub extern "C" fn rmp_exact_begin(size: f64, limit: f64) -> u32 {
    EXACT.with(|slot| match ExactReader::begin(size, limit) {
        Ok(reader) => {
            *slot.borrow_mut() = Some(reader);
            0
        }
        Err(error) => {
            *slot.borrow_mut() = None;
            error.code()
        }
    })
}

/// One chunk of `len` bytes: 0 ok, 2 exceeded the declared size (the accounting ends),
/// 4 when no accounting is open.
#[no_mangle]
pub extern "C" fn rmp_exact_push(len: f64) -> u32 {
    EXACT.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(reader) = slot.as_mut() else {
            return 4;
        };
        match reader.push(len) {
            Ok(()) => 0,
            Err(error) => {
                *slot = None;
                error.code()
            }
        }
    })
}

/// The end of the stream: 0 ok, 3 short of the declared size, 4 when no accounting is open.
#[no_mangle]
pub extern "C" fn rmp_exact_finish() -> u32 {
    EXACT.with(|slot| match slot.borrow_mut().take() {
        None => 4,
        Some(reader) => reader.finish().map_or_else(|error| error.code(), |()| 0),
    })
}

/// 0 `MAX_RAW_BYTES`, 1 `MAX_PARSED_PART_BYTES`, 2 `RESTORING_NOTICE_MS`, 3 `NOTICE_BACKOFF_MS`,
/// 4 `NOTICE_BACKOFF_MAX_MS`; NaN for any other id.
#[no_mangle]
pub extern "C" fn rmp_contract_constant(id: u32) -> f64 {
    match id {
        0 => MAX_RAW_BYTES as f64,
        1 => MAX_PARSED_PART_BYTES as f64,
        2 => RESTORING_NOTICE_MS as f64,
        3 => NOTICE_BACKOFF_MS as f64,
        4 => NOTICE_BACKOFF_MAX_MS as f64,
        _ => f64::NAN,
    }
}
