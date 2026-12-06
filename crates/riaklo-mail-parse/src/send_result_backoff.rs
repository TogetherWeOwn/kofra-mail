//! `send-result-backoff.ts`: the notice timings, in milliseconds.

/// A restore holds result notices for at least one expected restore slice.
pub const RESTORING_NOTICE_MS: u64 = 5 * 60_000;
pub const NOTICE_BACKOFF_MS: u64 = 60_000;
pub const NOTICE_BACKOFF_MAX_MS: u64 = 60 * 60_000;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values() {
        assert_eq!(
            (
                RESTORING_NOTICE_MS,
                NOTICE_BACKOFF_MS,
                NOTICE_BACKOFF_MAX_MS
            ),
            (300_000, 60_000, 3_600_000)
        );
    }
}
