//! The wasm exports shared by every module. A caller copies input into memory it got from
//! `rmc_alloc`, calls a function, reads the result at `rmc_result_ptr` for `rmc_result_len`
//! UTF-16 code units, then frees both. The module is single-threaded and holds at most one
//! result at a time; the next call or `rmc_release` drops it.
//!
//! A bad length, pointer or allocation size is the caller's bug. `panic = "abort"` turns the
//! resulting panic (for example a capacity overflow in `rmc_alloc`) into a trap, never a wrong
//! answer.
//!
//! Several values cross in one buffer with [`pack`] / [`unpack`]: a sequence of fields, each a
//! length of two code units (low half, then high half) followed by that many code units. The
//! TypeScript side has the same framing in `src/rust-content.ts`.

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
pub extern "C" fn rmc_abi_version() -> u32 {
    crate::ABI_VERSION
}

/// Allocates `units` UTF-16 code units for the caller to fill.
#[no_mangle]
pub extern "C" fn rmc_alloc(units: usize) -> *mut u16 {
    let mut buffer = Vec::<u16>::with_capacity(units.max(1));
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// Frees a buffer from `rmc_alloc`, with the same `units`.
///
/// # Safety
/// `ptr` must come from `rmc_alloc(units)` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn rmc_free(ptr: *mut u16, units: usize) {
    // SAFETY: the caller upholds the contract above.
    drop(unsafe { Vec::from_raw_parts(ptr, 0, units.max(1)) });
}

/// Where the last result starts.
#[no_mangle]
pub extern "C" fn rmc_result_ptr() -> *const u16 {
    RESULT.with(|slot| slot.borrow().as_ptr())
}

/// How many UTF-16 code units the last result has.
#[no_mangle]
pub extern "C" fn rmc_result_len() -> usize {
    RESULT.with(|slot| slot.borrow().len())
}

/// Drops the last result.
#[no_mangle]
pub extern "C" fn rmc_release() {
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

/// Appends one length-prefixed field.
pub fn push_field(out: &mut Vec<u16>, field: &[u16]) {
    let len = u32::try_from(field.len()).expect("field longer than u32::MAX units");
    out.push((len & 0xffff) as u16);
    out.push((len >> 16) as u16);
    out.extend_from_slice(field);
}

/// Frames fields into one buffer.
pub fn pack(fields: &[&[u16]]) -> Vec<u16> {
    let mut out = Vec::with_capacity(fields.iter().map(|f| f.len() + 2).sum());
    for field in fields {
        push_field(&mut out, field);
    }
    out
}

/// Splits a buffer made by [`pack`] (or the TypeScript `packFields`) into its fields, or `None`
/// if it is truncated or has trailing units.
pub fn unpack(mut buffer: &[u16]) -> Option<Vec<&[u16]>> {
    let mut fields = Vec::new();
    while !buffer.is_empty() {
        let [low, high, rest @ ..] = buffer else {
            return None;
        };
        let len = usize::try_from(u32::from(*low) | (u32::from(*high) << 16)).ok()?;
        if rest.len() < len {
            return None;
        }
        let (field, tail) = rest.split_at(len);
        fields.push(field);
        buffer = tail;
    }
    Some(fields)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fields_round_trip() {
        let a: Vec<u16> = "héllo".encode_utf16().collect();
        let b: Vec<u16> = vec![0xd800];
        let packed = pack(&[&a, &[], &b]);
        assert_eq!(unpack(&packed).unwrap(), vec![&a[..], &[][..], &b[..]]);
        assert_eq!(unpack(&[]).unwrap().len(), 0);
    }

    #[test]
    fn a_truncated_buffer_is_refused() {
        assert!(unpack(&[3]).is_none());
        assert!(unpack(&[3, 0, 1, 2]).is_none());
        assert!(unpack(&[0, 0, 7]).is_none());
    }
}
