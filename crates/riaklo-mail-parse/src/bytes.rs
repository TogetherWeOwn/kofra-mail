//! The size rules of `bytes.ts`.
//!
//! `sha256` (`crypto.subtle`) and the stream loop (`ReadableStream`) are platform
//! primitives and stay in TypeScript; this module holds only what is pure: the
//! constants, the size check and the byte accounting of `readExact`.

use std::cmp::Ordering;

pub const MAX_RAW_BYTES: u64 = 25 * 1024 * 1024;
/// The most bytes PostalMime can decode from one measured attachment part of a
/// message within `MAX_RAW_BYTES`: 3 UTF-8 bytes per raw byte, plus one line break.
pub const MAX_PARSED_PART_BYTES: u64 = 3 * MAX_RAW_BYTES + 1;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `Number.isSafeInteger(size) && size > 0 && !(size > limit)`, the `readExact` check.
pub fn valid_object_size(size: f64, limit: f64) -> bool {
    // `size > limit` is false for a NaN limit, so the JS check lets any size through.
    size.is_finite()
        && size.fract() == 0.0
        && size.abs() <= MAX_SAFE_INTEGER
        && size > 0.0
        && size.partial_cmp(&limit) != Some(Ordering::Greater)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExactError {
    InvalidSize,
    Exceeded,
    Short,
}

impl ExactError {
    /// The `Error` message `readExact` throws.
    pub fn message(self) -> &'static str {
        match self {
            Self::InvalidSize => "Invalid object size",
            Self::Exceeded => "Object size exceeded declared size",
            Self::Short => "Object did not reach declared size",
        }
    }

    /// The code the ABI returns: 1 invalid size, 2 exceeded, 3 short.
    pub fn code(self) -> u32 {
        match self {
            Self::InvalidSize => 1,
            Self::Exceeded => 2,
            Self::Short => 3,
        }
    }
}

/// The byte accounting of one `readExact` call. Counts are doubles, as in JS.
#[derive(Debug)]
pub struct ExactReader {
    size: f64,
    offset: f64,
}

impl ExactReader {
    pub fn begin(size: f64, limit: f64) -> Result<Self, ExactError> {
        if valid_object_size(size, limit) {
            Ok(Self { size, offset: 0.0 })
        } else {
            Err(ExactError::InvalidSize)
        }
    }

    /// One chunk of `len` bytes arrived.
    pub fn push(&mut self, len: f64) -> Result<(), ExactError> {
        if len > self.size - self.offset {
            return Err(ExactError::Exceeded);
        }
        self.offset += len;
        Ok(())
    }

    /// The stream ended.
    pub fn finish(self) -> Result<(), ExactError> {
        if self.offset == self.size {
            Ok(())
        } else {
            Err(ExactError::Short)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_check_edges() {
        let big = MAX_SAFE_INTEGER;
        assert!(valid_object_size(1.0, 1.0));
        assert!(!valid_object_size(2.0, 1.0));
        assert!(!valid_object_size(0.0, 1.0));
        assert!(!valid_object_size(-0.0, 1.0));
        assert!(!valid_object_size(-1.0, 10.0));
        assert!(!valid_object_size(1.5, 10.0));
        assert!(!valid_object_size(f64::NAN, 10.0));
        assert!(!valid_object_size(f64::INFINITY, f64::INFINITY));
        assert!(valid_object_size(big, f64::INFINITY));
        assert!(!valid_object_size(big + 1.0, f64::INFINITY));
        assert!(valid_object_size(5.0, f64::NAN));
    }

    #[test]
    fn reader_failures() {
        assert_eq!(
            ExactReader::begin(0.0, 9.0).unwrap_err().message(),
            "Invalid object size"
        );
        let mut r = ExactReader::begin(4.0, 9.0).unwrap();
        r.push(3.0).unwrap();
        assert_eq!(r.push(2.0), Err(ExactError::Exceeded));
        let mut r = ExactReader::begin(4.0, 9.0).unwrap();
        r.push(3.0).unwrap();
        assert_eq!(
            r.finish().unwrap_err().message(),
            "Object did not reach declared size"
        );
        let mut r = ExactReader::begin(4.0, 9.0).unwrap();
        r.push(0.0).unwrap();
        r.push(4.0).unwrap();
        assert_eq!(r.finish(), Ok(()));
        assert_eq!(
            ExactError::Exceeded.message(),
            "Object size exceeded declared size"
        );
    }

    #[test]
    fn constants() {
        assert_eq!(MAX_RAW_BYTES, 26_214_400);
        assert_eq!(MAX_PARSED_PART_BYTES, 78_643_201);
    }
}
