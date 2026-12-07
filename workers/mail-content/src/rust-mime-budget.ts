// The Rust accounting core of mime-budget.ts (crates/riaklo-mail-content/src/mime_budget.rs,
// docs/rust-port-plan.md slice 4), used only while MAIL_RUST_CONTENT is 'on'.
//
// Rust owns the deterministic state machine: the FIFO of waiters, held and peak bytes, deadlines,
// grant order. This file is the thin shell around it and keeps everything wasm cannot hold: every
// Promise, timer, abort listener and the claim/release closures, written as the TypeScript
// in mime-budget.ts has them. Every call passes `Date.now()`, so mocked time works.
//
// Selection is latched at the first reserveMime call of the isolate, so accounting never splits
// across two implementations when the flag changes afterwards (production flags are deployment
// variables and cannot change; tests flip them). The latch holds until
// resetRustMimeBudgetForTests(). The one other way out is a lost module: if a call into it traps
// (or the flag is turned off while latched, which production never does), its state is gone. So is
// it when a call from the sanitiser or the tokens, which share the one module instance, traps and
// retires it: the shell compares the instance generation before every call. The
// shell then fails every waiter with MimeBusy, makes the grants it handed out no-ops, and
// latches the TypeScript implementation, whose accounting starts empty: reservations granted by
// the lost module are forgotten, so up to WORKING_SET_BYTES can be over-admitted until they end.
import { WORKING_SET_BYTES } from '../../mail-backend/src/bounded-mime.ts';
import { rustGeneration, takeResult, withRust, type Exports } from './rust-content.ts';

type Release = () => void;
type Claim = () => Release;
type Pending = { grant(release: Release): void; fail(reason: unknown): void };
type BudgetApi = {
  rmc_budget_init(limit: number): number;
  rmc_budget_reset(): void;
  rmc_budget_check(bytes: number): number;
  rmc_budget_reserve(bytes: number, immediate: number, until: number, now: number): number;
  rmc_budget_release(id: number, now: number): number;
  rmc_budget_withdraw(id: number, now: number): number;
  rmc_budget_in_flight(): number;
  rmc_budget_peak(): number;
};
type Own = readonly [id: number, reason: unknown];
export type RustReservation = { promise: Promise<Claim>; settled(): void };

const GRANTED = 1;
const BUSY = -2;

let mode: 'rust' | 'ts' | undefined;
let busy: new () => Error;
// The module instance the budget was initialised on (rustGeneration); another one holds none of its state.
let bound = 0;
// Bumped whenever the module's state is dropped; a grant from an older epoch is a no-op to release.
let epoch = 0;
// Reservations that are waiting in the Rust queue, by id.
const pending = new Map<number, Pending>();

/** Runs `fn` on the module; undefined means the module was lost, and `own` still gets its own failure reason. */
function call<T>(fn: (rust: Exports & BudgetApi) => T, own?: Own): T | undefined {
  // The instance was replaced by a trap in another caller: the queue and the counters went with it.
  if (rustGeneration() !== bound) { lose(own); return undefined; }
  const value = withRust(rust => fn(rust as Exports & BudgetApi));
  if (value === undefined) lose(own);
  return value;
}

function lose(own?: Own): void {
  mode = 'ts';
  epoch++;
  const waiters = [...pending];
  pending.clear();
  for (const [id, entry] of waiters) entry.fail(own && own[0] === id ? own[1] : new busy());
}

/** Applies the drain's events, in order: three code units each (kind, id low half, id high half). */
function apply(events: string): void {
  for (let at = 0; at + 2 < events.length; at += 3) {
    const id = events.charCodeAt(at + 1) | (events.charCodeAt(at + 2) << 16);
    const entry = pending.get(id);
    if (!entry) continue;
    pending.delete(id);
    if (events.charCodeAt(at) === GRANTED) entry.grant(releaseOf(id));
    else entry.fail(new busy());
  }
}

function releaseOf(id: number): Release {
  const owner = epoch;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (owner !== epoch) return;
    const events = call(rust => { rust.rmc_budget_release(id, Date.now()); return takeResult(rust); });
    if (events !== undefined) apply(events);
  };
}

function latch(Busy: new () => Error): void {
  if (mode !== undefined) return;
  busy = Busy;
  mode = withRust(rust => (rust as Exports & BudgetApi).rmc_budget_init(WORKING_SET_BYTES) === 1 ? 'rust' as const : 'ts' as const) ?? 'ts';
  bound = rustGeneration();
}

function begin(Busy: new () => Error, bytes: number, signal: AbortSignal, waitMs: number): RustReservation | undefined {
  latch(Busy);
  if (mode !== 'rust') return undefined;
  const valid = typeof bytes === 'number' ? call(rust => rust.rmc_budget_check(bytes)) : 0;
  // undefined: the module was lost before anything was queued, so the TypeScript runs this call.
  if (valid === undefined) return undefined;
  if (valid !== 1) throw new Error('invalid MIME size');
  signal.throwIfAborted();
  const immediate = waitMs === 0;
  const until = immediate ? Infinity : Date.now() + waitMs;
  const reserved = call(rust => {
    const id = rust.rmc_budget_reserve(bytes, immediate ? 1 : 0, until, Date.now());
    return { id, events: takeResult(rust) };
  });
  if (reserved === undefined) return undefined;
  const { id, events } = reserved;
  // A caller that already used its wait budget may still take immediately free bytes.
  if (id === BUSY) throw new busy();
  if (id < 1) throw new Error('invalid MIME size');
  const { promise, resolve, reject } = Promise.withResolvers<Claim>();
  let granted: Release | undefined;
  const entry: Pending = {
    fail: reject,
    grant(release) {
      // Grants may come from another request; only the owner touches its signal.
      granted = release;
      resolve(() => {
        signal.removeEventListener('abort', cancel);
        signal.throwIfAborted();
        granted = undefined;
        return release;
      });
    },
  };
  function withdraw(reason: unknown) {
    if (!pending.has(id)) return;
    const out = call(rust => {
      const removed = rust.rmc_budget_withdraw(id, Date.now()) === 1;
      return { removed, events: removed ? takeResult(rust) : '' };
    }, [id, reason]);
    if (out === undefined || !out.removed) return;
    pending.delete(id);
    // As in mime-budget.ts: the withdrawn waiter fails first, then the drain runs.
    entry.fail(reason);
    apply(out.events);
  }
  function cancel() {
    const release = granted;
    if (!release) { withdraw(signal.reason); return; }
    granted = undefined;
    release();
  }
  let timer: ReturnType<typeof setTimeout>;
  pending.set(id, entry);
  try {
    timer = setTimeout(() => withdraw(new busy()), waitMs);
    signal.addEventListener('abort', cancel, { once: true });
  } catch (error) {
    // Nothing may stay queued that no one waits for.
    pending.delete(id);
    call(rust => { rust.rmc_budget_withdraw(id, Date.now()); return takeResult(rust); });
    throw error;
  }
  apply(events);
  return {
    promise,
    settled() {
      // Clear request-owned resources in the waiting request, not the releaser.
      clearTimeout(timer);
      if (!granted) signal.removeEventListener('abort', cancel);
    },
  };
}

function usage(): { inFlight: number; peak: number } | undefined {
  if (mode !== 'rust') return undefined;
  return call(rust => ({ inFlight: rust.rmc_budget_in_flight(), peak: rust.rmc_budget_peak() }));
}

/**
 * The entry points mime-budget.ts dispatches to. `begin` latches the implementation at the isolate's
 * first reservation and returns undefined when the TypeScript must run; `usage` is undefined unless
 * the Rust core is latched.
 */
export const rustMimeBudget = { begin, usage };

/**
 * Test-only. Forgets the latch and the module's queue and counters (keeping the limit and id
 * sequence), so the next reserveMime selects again from the flag. Promises still waiting stay
 * unsettled. It does not touch the TypeScript implementation's own state: use a fresh module
 * instance for that.
 */
export function resetRustMimeBudgetForTests(): void {
  mode = undefined;
  epoch++;
  pending.clear();
  withRust(rust => { (rust as Exports & BudgetApi).rmc_budget_reset(); return true; });
}
