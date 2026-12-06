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
    /// The answer of `rmp_mime_plan`, as bytes.
    static PLAN: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    /// The answer of `rmp_mime_base64`, as bytes. Separate from the plan so a caller can keep the
    /// plan while it encodes the attachments.
    static CHUNK: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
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

/// Drops the last result, and the last plan and chunk.
#[no_mangle]
pub extern "C" fn rmp_release() {
    publish(Vec::new());
    PLAN.with(|slot| *slot.borrow_mut() = Vec::new());
    CHUNK.with(|slot| *slot.borrow_mut() = Vec::new());
}

/// Allocates `len` bytes for the caller to fill.
#[no_mangle]
pub extern "C" fn rmp_alloc8(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// Frees a buffer from `rmp_alloc8`, with the same `len`.
///
/// # Safety
/// `ptr` must come from `rmp_alloc8(len)` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn rmp_free8(ptr: *mut u8, len: usize) {
    // SAFETY: the caller upholds the contract above.
    drop(unsafe { Vec::from_raw_parts(ptr, 0, len.max(1)) });
}

/// Where the last plan starts.
#[no_mangle]
pub extern "C" fn rmp_plan_ptr() -> *const u8 {
    PLAN.with(|slot| slot.borrow().as_ptr())
}

/// How many bytes the last plan has.
#[no_mangle]
pub extern "C" fn rmp_plan_len() -> usize {
    PLAN.with(|slot| slot.borrow().len())
}

/// Where the last base64 chunk starts.
#[no_mangle]
pub extern "C" fn rmp_chunk_ptr() -> *const u8 {
    CHUNK.with(|slot| slot.borrow().as_ptr())
}

/// How many bytes the last base64 chunk has.
#[no_mangle]
pub extern "C" fn rmp_chunk_len() -> usize {
    CHUNK.with(|slot| slot.borrow().len())
}

/// Reads `len` bytes at `ptr` as a slice.
///
/// # Safety
/// `ptr` must point at `len` initialised bytes that stay valid for `'a`. A null `ptr` with
/// `len == 0` reads as the empty slice.
pub unsafe fn input8<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        return &[];
    }
    // SAFETY: the caller upholds the contract above.
    unsafe { std::slice::from_raw_parts(ptr, len) }
}

/// Runs the outbound MIME request of `len` bytes at `ptr` (`send_mime::run`); the answer is the
/// plan.
///
/// # Safety
/// `ptr` must point at `len` initialised bytes, as from `rmp_alloc8`.
#[no_mangle]
pub unsafe extern "C" fn rmp_mime_plan(ptr: *const u8, len: usize) {
    // SAFETY: the caller upholds the contract above.
    let request = unsafe { input8(ptr, len) };
    PLAN.with(|slot| crate::send_mime::run(request, &mut slot.borrow_mut()));
}

/// Encodes `len` bytes at `ptr` as frozen v1's 76-column base64 lines (`write_base64_lines`); the
/// answer is the chunk. A caller splits a large attachment into runs of whole 57-byte lines and
/// a last run of any length; an empty run is one CRLF, so it is only for an empty attachment.
///
/// # Safety
/// `ptr` must point at `len` initialised bytes, as from `rmp_alloc8`.
#[no_mangle]
pub unsafe extern "C" fn rmp_mime_base64(ptr: *const u8, len: usize) {
    // SAFETY: the caller upholds the contract above.
    let source = unsafe { input8(ptr, len) };
    CHUNK.with(|slot| {
        let mut out = slot.borrow_mut();
        out.clear();
        crate::send_mime::write_base64_lines(source, &mut out);
    });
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
