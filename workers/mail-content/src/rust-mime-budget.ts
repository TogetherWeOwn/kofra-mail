import { WORKING_SET_BYTES } from '../../mail-backend/src/bounded-mime.ts';
import { rustGeneration, takeResult, withRust, type Exports } from './rust-content.ts';

type Release = () => void;
type Claim = () => Release;
type Pending = { grant(): void; fail(reason: unknown): void };
type AdjustHeld = (delta: number) => void;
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
let adjustTsHeld: AdjustHeld;
let rustHeld = 0;
let bound = 0;
let epoch = 0;
const pending = new Map<number, Pending>();

function call<T>(fn: (rust: Exports & BudgetApi) => T, own?: Own): T | undefined {
  if (rustGeneration() !== bound) { lose(own); return undefined; }
  const value = withRust(rust => fn(rust as Exports & BudgetApi));
  if (value === undefined) lose(own);
  return value;
}

function lose(own?: Own): void {
  mode = 'ts';
  adjustTsHeld(rustHeld);
  rustHeld = 0;
  const waiters = [...pending];
  pending.clear();
  for (const [id, entry] of waiters) entry.fail(own && own[0] === id ? own[1] : new busy());
}

function apply(events: string): void {
  for (let at = 0; at + 2 < events.length; at += 3) {
    const id = events.charCodeAt(at + 1) | (events.charCodeAt(at + 2) << 16);
    const entry = pending.get(id);
    if (!entry) continue;
    pending.delete(id);
    if (events.charCodeAt(at) === GRANTED) entry.grant();
    else entry.fail(new busy());
  }
}

function releaseOf(id: number, bytes: number): Release {
  const owner = epoch;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (owner !== epoch) return;
    if (mode === 'ts') return adjustTsHeld(-bytes);
    // If release detects a lost module, transfer only the surviving grants.
    rustHeld -= bytes;
    const events = call(rust => { rust.rmc_budget_release(id, Date.now()); return takeResult(rust); });
    if (events !== undefined) apply(events);
  };
}

function latch(Busy: new () => Error, adjustHeld: AdjustHeld): void {
  if (mode !== undefined) return;
  busy = Busy;
  adjustTsHeld = adjustHeld;
  mode = withRust(rust => (rust as Exports & BudgetApi).rmc_budget_init(WORKING_SET_BYTES) === 1 ? 'rust' as const : 'ts' as const) ?? 'ts';
  bound = rustGeneration();
}

function begin(Busy: new () => Error, adjustHeld: AdjustHeld, bytes: number, signal: AbortSignal, waitMs: number): RustReservation | undefined {
  latch(Busy, adjustHeld);
  if (mode !== 'rust') return undefined;
  const valid = typeof bytes === 'number' ? call(rust => rust.rmc_budget_check(bytes)) : 0;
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
  if (id === BUSY) throw new busy();
  if (id < 1) throw new Error('invalid MIME size');
  const { promise, resolve, reject } = Promise.withResolvers<Claim>();
  let granted: Release | undefined;
  const entry: Pending = {
    fail: reject,
    grant() {
      // Grants may come from another request; only the owner touches its signal.
      rustHeld += bytes;
      const release = releaseOf(id, bytes);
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

export const rustMimeBudget = { begin, usage };

export function resetRustMimeBudgetForTests(): void {
  mode = undefined;
  epoch++;
  rustHeld = 0;
  pending.clear();
  withRust(rust => { (rust as Exports & BudgetApi).rmc_budget_reset(); return true; });
}
