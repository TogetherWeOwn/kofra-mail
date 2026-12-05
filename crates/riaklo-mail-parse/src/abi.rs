//! The wasm exports. A caller copies input into memory it got from `rmp_alloc`,
//! calls a function, reads the result at `rmp_result_ptr` for `rmp_result_len`
//! UTF-16 code units, then frees both. The module is single-threaded and holds
//! at most one result at a time; the next call or `rmp_release` drops it.
//!
//! A bad length, pointer or allocation size is the caller's bug. `panic = "abort"`
//! turns the resulting panic (for example a capacity overflow in `rmp_alloc`) into
//! a trap, never a wrong answer.

use std::cell::RefCell;

thread_local! {
    static RESULT: RefCell<Vec<u16>> = const { RefCell::new(Vec::new()) };
}

/// Stores a result for the caller to read.
pub fn publish(result: Vec<u16>) {
    RESULT.with(|slot| *slot.borrow_mut() = result);
}

/// The ABI version, so a caller can refuse a module it was not built for.
#[no_mangle]
pub extern "C" fn rmp_abi_version() -> u32 {
    crate::ABI_VERSION
}

/// Allocates `units` UTF-16 code units for the caller to fill.
#[no_mangle]
pub extern "C" fn rmp_alloc(units: usize) -> *mut u16 {
    let mut buffer = Vec::<u16>::with_capacity(units.max(1));
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// Frees a buffer from `rmp_alloc`, with the same `units`.
///
/// # Safety
/// `ptr` must come from `rmp_alloc(units)` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn rmp_free(ptr: *mut u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    drop(unsafe { Vec::from_raw_parts(ptr, 0, units.max(1)) });
}

/// Where the last result starts.
#[no_mangle]
pub extern "C" fn rmp_result_ptr() -> *const u16 {
    RESULT.with(|slot| slot.borrow().as_ptr())
}

/// How many UTF-16 code units the last result has.
#[no_mangle]
pub extern "C" fn rmp_result_len() -> usize {
    RESULT.with(|slot| slot.borrow().len())
}

/// Drops the last result.
#[no_mangle]
pub extern "C" fn rmp_release() {
    publish(Vec::new());
}

/// Reads `units` code units at `ptr` as a slice.
///
/// # Safety
/// `ptr` must point at `units` initialised code units that stay valid for `'a`.
/// A null `ptr` with `units == 0` is accepted and reads as the empty slice.
pub unsafe fn input<'a>(ptr: *const u16, units: usize) -> &'a [u16] {
    if units == 0 {
        return &[];
    }
    // SAFETY: the caller upholds the contract above.
    unsafe { std::slice::from_raw_parts(ptr, units) }
}

/// `htmlToText` (PostalMime 2.7.6) of `units` code units at `ptr`; the result is published.
///
/// # Safety
/// `ptr` must point at `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_html_to_text(ptr: *const u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    publish(crate::html_to_text::html_to_text(unsafe {
        input(ptr, units)
    }));
}

/// `decodeHTMLEntities` (PostalMime 2.7.6) of `units` code units at `ptr`; the result is published.
///
/// # Safety
/// `ptr` must point at `units` initialised code units, as from `rmp_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rmp_decode_html_entities(ptr: *const u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    publish(crate::entities::decode_html_entities(unsafe {
        input(ptr, units)
    }));
}
