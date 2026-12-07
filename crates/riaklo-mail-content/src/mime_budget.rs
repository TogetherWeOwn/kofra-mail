//! Slice 4 module `mime_budget`: the accounting core of `workers/mail-content/src/mime-budget.ts`.
//!
//! The TypeScript module is a per-isolate admission queue: a FIFO of waiters, a counter of
//! held bytes, a peak counter and deadlines. Promises, timers, abort listeners and the claim
//! closures cannot live in wasm, so this module is only the deterministic state machine. Time
//! is an input (`now`, `until`, both as JavaScript `Date.now()` milliseconds in an `f64`, so a
//! `NaN` or infinite deadline compares exactly as it does in JavaScript), and every call that
//! can change the queue ends in [`Budget::drain`], the port of `drain()`: FIFO with
//! head-of-line blocking, the deadline recheck against the clock at drain time, grants in
//! queue order, peak tracking. A call reports what `drain` decided as events (granted ids,
//! failed ids); the TypeScript shell (`src/rust-mime-budget.ts`) keeps every Promise, timer,
//! signal and closure.
//!
//! One budget lives in the module (one per isolate), as the TypeScript has one per isolate.
//! The limit (`WORKING_SET_BYTES`) is passed in by the shell, not duplicated here.
//!
//! Events are published as three code units each: kind ([`GRANTED`] or [`FAILED`]), then the
//! id's low and high 16 bits. Ids are positive `i32`s handed out by `reserve`.

use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};

use crate::abi;

/// Event kind: the waiter was granted its bytes.
pub const GRANTED: u16 = 1;
/// Event kind: the waiter's deadline had passed when it reached the head of the queue (the
/// TypeScript fails it with `MimeBusy`).
pub const FAILED: u16 = 2;

/// `reserve` result: the size is not an integer in `1..=limit`.
pub const INVALID_SIZE: i32 = -1;
/// `reserve` result: `waitMs === 0` and the bytes are not free right now.
pub const BUSY: i32 = -2;

const MAX_ID: i32 = i32::MAX;
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// What `drain` decided for one waiter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Granted(i32),
    Failed(i32),
}

#[derive(Debug)]
struct Waiter {
    id: i32,
    bytes: u64,
    until: f64,
}

/// The admission queue. All sizes are integers of at most `Number.MAX_SAFE_INTEGER`, so `u64`
/// arithmetic here equals the JavaScript double arithmetic exactly.
#[derive(Debug, Default)]
pub struct Budget {
    limit: u64,
    held: u64,
    peak: u64,
    waiting: VecDeque<Waiter>,
    /// Granted and not yet released: id to bytes.
    granted: BTreeMap<i32, u64>,
    last_id: i32,
    /// Set once ids have wrapped; from then on an id must be checked against the live ones.
    wrapped: bool,
}

impl Budget {
    /// Sets the byte limit. Refuses anything that is not a safe integer of at least 1.
    pub fn init(&mut self, limit: f64) -> bool {
        if !(limit.is_finite() && limit == limit.trunc() && (1.0..=MAX_SAFE).contains(&limit)) {
            return false;
        }
        self.limit = limit as u64;
        true
    }

    /// Drops every waiter, grant and counter; keeps the limit and the id sequence, so an id
    /// the shell still holds from before the reset can never name a new reservation.
    pub fn reset(&mut self) {
        *self = Budget {
            limit: self.limit,
            last_id: self.last_id,
            wrapped: self.wrapped,
            ..Budget::default()
        };
    }

    pub fn limit(&self) -> u64 {
        self.limit
    }

    pub fn held(&self) -> u64 {
        self.held
    }

    pub fn peak(&self) -> u64 {
        self.peak
    }

    /// The size check at the top of `reserveMime`: `Number.isSafeInteger(bytes) && bytes >= 1
    /// && bytes <= WORKING_SET_BYTES`. The limit is a safe integer, so the last test implies
    /// the first.
    pub fn size(&self, bytes: f64) -> Option<u64> {
        if bytes.is_finite() && bytes == bytes.trunc() && bytes >= 1.0 && bytes <= self.limit as f64
        {
            Some(bytes as u64)
        } else {
            None
        }
    }

    fn id_in_use(&self, id: i32) -> bool {
        self.granted.contains_key(&id) || self.waiting.iter().any(|waiter| waiter.id == id)
    }

    fn next_id(&mut self) -> i32 {
        loop {
            if self.last_id == MAX_ID {
                self.last_id = 0;
                self.wrapped = true;
            }
            self.last_id += 1;
            if !self.wrapped || !self.id_in_use(self.last_id) {
                return self.last_id;
            }
        }
    }

    /// Queues a waiter and drains. `immediate` is `waitMs === 0` (its deadline is `Infinity`
    /// and it is refused with [`BUSY`] unless it can be granted at once); otherwise `until`
    /// is `Date.now() + waitMs` as the shell computed it. Returns the waiter's id or a
    /// negative code, and the events of the drain (the waiter's own grant included).
    pub fn reserve(
        &mut self,
        bytes: f64,
        immediate: bool,
        until: f64,
        now: f64,
    ) -> (i32, Vec<Event>) {
        let Some(bytes) = self.size(bytes) else {
            return (INVALID_SIZE, Vec::new());
        };
        // A caller that already used its wait budget may still take immediately free bytes.
        if immediate && (!self.waiting.is_empty() || self.held.saturating_add(bytes) > self.limit) {
            return (BUSY, Vec::new());
        }
        let id = self.next_id();
        let until = if immediate { f64::INFINITY } else { until };
        self.waiting.push_back(Waiter { id, bytes, until });
        (id, self.drain(now))
    }

    /// The grant's release closure: idempotent, then drains. `None` if `id` is not a live
    /// grant (already released, or never granted).
    pub fn release(&mut self, id: i32, now: f64) -> Option<Vec<Event>> {
        let bytes = self.granted.remove(&id)?;
        self.held = self.held.saturating_sub(bytes);
        Some(self.drain(now))
    }

    /// `withdraw`: removes a still-waiting waiter (the shell then fails it with its own
    /// reason) and drains. `None` if it is not waiting.
    pub fn withdraw(&mut self, id: i32, now: f64) -> Option<Vec<Event>> {
        let index = self.waiting.iter().position(|waiter| waiter.id == id)?;
        self.waiting.remove(index);
        Some(self.drain(now))
    }

    /// `drain()`: strictly the head of the queue decides. A head whose deadline has passed at
    /// `now` fails; a head that does not fit blocks everyone behind it; otherwise it is
    /// granted. `now >= until` is false for `NaN`, as in JavaScript.
    pub fn drain(&mut self, now: f64) -> Vec<Event> {
        let mut events = Vec::new();
        while let Some(head) = self.waiting.front() {
            if now >= head.until {
                events.push(Event::Failed(head.id));
                self.waiting.pop_front();
                continue;
            }
            if self.held.saturating_add(head.bytes) > self.limit {
                break;
            }
            let (id, bytes) = (head.id, head.bytes);
            self.waiting.pop_front();
            self.held = self.held.saturating_add(bytes);
            self.peak = self.peak.max(self.held);
            self.granted.insert(id, bytes);
            events.push(Event::Granted(id));
        }
        events
    }
}

thread_local! {
    static BUDGET: RefCell<Budget> = RefCell::new(Budget::default());
}

fn with_budget<T>(f: impl FnOnce(&mut Budget) -> T) -> T {
    BUDGET.with(|budget| f(&mut budget.borrow_mut()))
}

fn publish_events(events: &[Event]) {
    let mut out = Vec::with_capacity(events.len().saturating_mul(3));
    for event in events {
        let (kind, id) = match event {
            Event::Granted(id) => (GRANTED, *id),
            Event::Failed(id) => (FAILED, *id),
        };
        let id = id as u32;
        out.extend_from_slice(&[kind, (id & 0xffff) as u16, (id >> 16) as u16]);
    }
    abi::publish(out);
}

/// Sets the limit (`WORKING_SET_BYTES`). Returns 1, or 0 if it is not a safe integer of at
/// least 1.
#[no_mangle]
pub extern "C" fn rmc_budget_init(limit: f64) -> i32 {
    with_budget(|budget| i32::from(budget.init(limit)))
}

/// Test-only: forgets every waiter, grant and counter. Keeps the limit.
#[no_mangle]
pub extern "C" fn rmc_budget_reset() {
    with_budget(Budget::reset);
    abi::publish(Vec::new());
}

/// The limit the module was given, so a test can tie it to `WORKING_SET_BYTES`.
#[no_mangle]
pub extern "C" fn rmc_budget_limit() -> f64 {
    with_budget(|budget| budget.limit() as f64)
}

/// 1 if `bytes` passes the `invalid MIME size` check, else 0. Changes nothing.
#[no_mangle]
pub extern "C" fn rmc_budget_check(bytes: f64) -> i32 {
    with_budget(|budget| i32::from(budget.size(bytes).is_some()))
}

/// Queues a reservation and publishes the drain's events. Returns the id (positive),
/// [`INVALID_SIZE`] or [`BUSY`]; the last two publish no events.
#[no_mangle]
pub extern "C" fn rmc_budget_reserve(bytes: f64, immediate: i32, until: f64, now: f64) -> i32 {
    let (id, events) = with_budget(|budget| budget.reserve(bytes, immediate != 0, until, now));
    publish_events(&events);
    id
}

/// Releases a grant (idempotent) and publishes the drain's events. Returns 1 if it was a live
/// grant, else 0.
#[no_mangle]
pub extern "C" fn rmc_budget_release(id: i32, now: f64) -> i32 {
    let events = with_budget(|budget| budget.release(id, now));
    publish_events(events.as_deref().unwrap_or(&[]));
    i32::from(events.is_some())
}

/// Removes a waiting reservation and publishes the drain's events. Returns 1 if it was
/// waiting, else 0.
#[no_mangle]
pub extern "C" fn rmc_budget_withdraw(id: i32, now: f64) -> i32 {
    let events = with_budget(|budget| budget.withdraw(id, now));
    publish_events(events.as_deref().unwrap_or(&[]));
    i32::from(events.is_some())
}

/// Bytes currently granted (`mimeBudgetUsage().inFlight`).
#[no_mangle]
pub extern "C" fn rmc_budget_in_flight() -> f64 {
    with_budget(|budget| budget.held() as f64)
}

/// The highest `in_flight` seen (`mimeBudgetUsage().peak`).
#[no_mangle]
pub extern "C" fn rmc_budget_peak() -> f64 {
    with_budget(|budget| budget.peak() as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMIT: f64 = 100.0;

    fn budget() -> Budget {
        let mut budget = Budget::default();
        assert!(budget.init(LIMIT));
        budget
    }

    #[test]
    fn init_refuses_anything_but_a_positive_safe_integer() {
        let mut budget = Budget::default();
        for bad in [
            0.0,
            -1.0,
            1.5,
            f64::NAN,
            f64::INFINITY,
            9_007_199_254_740_992.0,
        ] {
            assert!(!budget.init(bad), "{bad}");
        }
        assert!(budget.init(9_007_199_254_740_991.0));
    }

    #[test]
    fn sizes_follow_number_is_safe_integer_and_the_range() {
        let budget = budget();
        for good in [1.0, 2.0, 99.0, 100.0] {
            assert!(budget.size(good).is_some(), "{good}");
        }
        for bad in [
            0.0,
            -0.0,
            -1.0,
            0.5,
            1.5,
            100.5,
            101.0,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            1e300,
            9_007_199_254_740_993.0,
        ] {
            assert!(budget.size(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn a_free_waiter_is_granted_at_once_and_peak_tracks() {
        let mut budget = budget();
        let (a, events) = budget.reserve(60.0, false, 1000.0, 0.0);
        assert_eq!(events, vec![Event::Granted(a)]);
        assert_eq!((budget.held(), budget.peak()), (60, 60));
        assert_eq!(budget.release(a, 0.0), Some(vec![]));
        assert_eq!((budget.held(), budget.peak()), (0, 60));
    }

    #[test]
    fn the_head_of_the_queue_blocks_smaller_waiters_behind_it() {
        let mut budget = budget();
        let (a, _) = budget.reserve(60.0, false, 1000.0, 0.0);
        let (b, events) = budget.reserve(60.0, false, 1000.0, 0.0);
        assert!(events.is_empty());
        let (c, events) = budget.reserve(1.0, false, 1000.0, 0.0);
        assert!(events.is_empty(), "c fits but b is ahead of it");
        let freed = budget.release(a, 0.0).unwrap();
        assert_eq!(freed, vec![Event::Granted(b), Event::Granted(c)]);
        assert_eq!(budget.held(), 61);
    }

    #[test]
    fn release_is_idempotent() {
        let mut budget = budget();
        let (a, _) = budget.reserve(10.0, false, 1000.0, 0.0);
        assert!(budget.release(a, 0.0).is_some());
        assert!(budget.release(a, 0.0).is_none());
        assert_eq!(budget.held(), 0);
        assert!(budget.release(12345, 0.0).is_none());
    }

    #[test]
    fn the_deadline_is_rechecked_at_the_drain_clock() {
        let mut budget = budget();
        let (a, _) = budget.reserve(100.0, false, 5000.0, 0.0);
        let (b, _) = budget.reserve(1.0, false, 2000.0, 0.0);
        let (c, _) = budget.reserve(1.0, false, 9000.0, 0.0);
        // At 1999 b is still waiting, at 2000 it fails even though no timer fired.
        assert_eq!(
            budget.release(a, 2000.0),
            Some(vec![Event::Failed(b), Event::Granted(c)])
        );
    }

    #[test]
    fn a_nan_deadline_never_expires_and_an_infinite_one_neither() {
        let mut budget = budget();
        let (a, _) = budget.reserve(100.0, false, f64::INFINITY, 0.0);
        let (b, _) = budget.reserve(1.0, false, f64::NAN, 0.0);
        let (c, _) = budget.reserve(1.0, false, f64::INFINITY, 0.0);
        let (d, _) = budget.reserve(1.0, false, f64::NEG_INFINITY, 0.0);
        let events = budget.release(a, 1e300).unwrap();
        assert_eq!(
            events,
            vec![Event::Granted(b), Event::Granted(c), Event::Failed(d)]
        );
    }

    #[test]
    fn immediate_takes_free_bytes_and_is_busy_behind_a_queue_or_a_full_budget() {
        let mut budget = budget();
        let (a, events) = budget.reserve(40.0, true, 0.0, 0.0);
        assert_eq!(events, vec![Event::Granted(a)]);
        assert_eq!(budget.reserve(61.0, true, 0.0, 0.0), (BUSY, vec![]));
        let (b, _) = budget.reserve(61.0, false, 1000.0, 0.0);
        assert_eq!(
            budget.reserve(1.0, true, 0.0, 0.0),
            (BUSY, vec![]),
            "a waiter is queued"
        );
        assert_eq!(budget.reserve(0.0, true, 0.0, 0.0), (INVALID_SIZE, vec![]));
        assert_eq!(budget.withdraw(b, 0.0), Some(vec![]));
        assert!(budget.reserve(60.0, true, 0.0, 0.0).0 > 0);
    }

    #[test]
    fn withdraw_unblocks_the_waiters_behind_the_head() {
        let mut budget = budget();
        let (a, _) = budget.reserve(100.0, false, 1000.0, 0.0);
        let (b, _) = budget.reserve(100.0, false, 1000.0, 0.0);
        let (c, _) = budget.reserve(50.0, false, 1000.0, 0.0);
        assert!(budget.release(a, 0.0).unwrap().contains(&Event::Granted(b)));
        let (d, _) = budget.reserve(50.0, false, 1000.0, 0.0);
        assert_eq!(budget.withdraw(b, 0.0), None, "granted, not waiting");
        assert_eq!(budget.withdraw(c, 0.0), Some(vec![]));
        assert_eq!(budget.withdraw(c, 0.0), None);
        assert_eq!(budget.release(b, 0.0), Some(vec![Event::Granted(d)]));
    }

    #[test]
    fn ids_skip_live_ones_after_wrapping() {
        let mut budget = budget();
        let (a, _) = budget.reserve(10.0, false, 1000.0, 0.0);
        budget.last_id = MAX_ID - 1;
        let (b, _) = budget.reserve(10.0, false, 1000.0, 0.0);
        assert_eq!(b, MAX_ID);
        let (c, _) = budget.reserve(10.0, false, 1000.0, 0.0);
        assert_eq!(c, a + 1, "id {a} is live, so it is skipped");
        assert!(c > 0 && !budget.waiting.iter().any(|w| w.id <= 0));
    }

    #[test]
    fn reset_keeps_the_limit_and_the_id_sequence_only() {
        let mut budget = budget();
        let _ = budget.reserve(10.0, false, 1000.0, 0.0);
        let (b, _) = budget.reserve(100.0, false, 1000.0, 0.0);
        budget.reset();
        assert_eq!((budget.limit(), budget.held(), budget.peak()), (100, 0, 0));
        assert!(budget.waiting.is_empty() && budget.granted.is_empty());
        assert_eq!(budget.reserve(1.0, false, 1000.0, 0.0).0, b + 1);
    }

    #[test]
    fn events_are_published_as_kind_and_id_halves() {
        publish_events(&[Event::Granted(0x0001_0002), Event::Failed(7)]);
        assert_eq!(crate::abi::rmc_result_len(), 6);
        let units = unsafe { std::slice::from_raw_parts(crate::abi::rmc_result_ptr(), 6) };
        assert_eq!(units, &[GRANTED, 2, 1, FAILED, 7, 0]);
        crate::abi::rmc_release();
    }
}
