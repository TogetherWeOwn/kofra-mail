import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as next } from 'node:timers/promises';

import { WORKING_SET_BYTES } from '../../mail-backend/src/bounded-mime.ts';
import { MimeBusy, mimeBudgetUsage, reserveMime } from '../src/mime-budget.ts';
import { enableRustContent, rustStats, withRust } from '../src/rust-content.ts';
import { resetRustMimeBudgetForTests, rustMimeBudget } from '../src/rust-mime-budget.ts';
import { installBuiltModule } from './rust-module.ts';

const mib = 1024 * 1024;

await installBuiltModule();

// Part 1: the five tests of test/mime-budget.test.ts, run against the Rust-backed implementation.

const rustTest = (name: string, body: (t: test.TestContext) => Promise<void>) => test(name, async t => {
  enableRustContent('on');
  resetRustMimeBudgetForTests();
  try {
    await body(t);
    assert.ok(rustMimeBudget.usage(), 'the Rust core must be the latched implementation');
  } finally { resetRustMimeBudgetForTests(); enableRustContent(undefined); }
});

rustTest('the module is given WORKING_SET_BYTES by the Worker, not a copy of its own', async () => {
  const before = rustStats.calls;
  (await reserveMime(1, new AbortController().signal))()();
  assert.ok(rustStats.calls > before);
  assert.equal(withRust(rust => (rust as unknown as { rmc_budget_limit(): number }).rmc_budget_limit()), WORKING_SET_BYTES);
  assert.deepEqual(mimeBudgetUsage(), { inFlight: 0, peak: 1 });
});

rustTest('large concurrent MIME reads wait while the current response owns its byte reservation', async () => {
  const controller = new AbortController();
  const first = (await reserveMime(24 * mib, controller.signal))();
  let started = false;
  const second = reserveMime(WORKING_SET_BYTES - 20 * mib, controller.signal).then(release => { started = true; return release; });
  await next();
  assert.equal(started, false);
  first();
  (await second)()();
});

rustTest('small reads can overlap and larger reads queue at the total working set', async () => {
  const controller = new AbortController();
  const first = (await reserveMime(22 * mib, controller.signal))();
  const second = (await reserveMime(22 * mib, controller.signal))();
  let started = false;
  const third = reserveMime(2 * mib, controller.signal).then(release => { started = true; return release; });
  await next();
  assert.equal(started, false);
  second();
  (await third)()();
  first();
});

rustTest('a disconnected request releases a grant it did not claim', async () => {
  const abandoned = new AbortController();
  const claim = await reserveMime(WORKING_SET_BYTES, abandoned.signal);
  abandoned.abort();
  assert.throws(() => claim(), { name: 'AbortError' });
  const ready = await reserveMime(WORKING_SET_BYTES, new AbortController().signal);
  ready()();
});

rustTest('a saturated waiter stays pending at 1,999 ms and gets MimeBusy at 2,000 ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const signal = new AbortController().signal;
  const done = (await reserveMime(WORKING_SET_BYTES, signal))();
  let outcome: unknown = 'pending';
  const waiter = reserveMime(1, signal).then(claim => { claim()(); outcome = 'granted'; }, error => { outcome = error; });
  try {
    t.mock.timers.tick(1_999);
    await next();
    assert.equal(outcome, 'pending');
    t.mock.timers.tick(1);
    await next();
    assert.ok((outcome as unknown) instanceof MimeBusy, 'the saturated request must settle at the exact deadline');
  } finally { done(); await waiter; }
});

rustTest('a cancelled waiter never takes capacity and cannot strand the next waiter', async () => {
  const controller = new AbortController();
  const first = (await reserveMime(WORKING_SET_BYTES, controller.signal))();
  const cancelled = new AbortController();
  const second = reserveMime(WORKING_SET_BYTES, cancelled.signal);
  const third = reserveMime(WORKING_SET_BYTES, controller.signal);
  cancelled.abort();
  await assert.rejects(second, { name: 'AbortError' });
  first();
  (await third)()();
});

// A trap in the sanitiser or the tokens retires the one module instance they share with the budget, and a
// new instance starts with no limit, queue or grants. The budget must notice, not carry on against an empty one.
const trapSharedModule = () => assert.equal(withRust(() => { throw new Error('a trap in another caller'); }), undefined);
const afterLoss = (name: string, body: (t: test.TestContext) => Promise<void>) => test(name, async t => {
  enableRustContent('on');
  resetRustMimeBudgetForTests();
  try { await body(t); } finally { resetRustMimeBudgetForTests(); enableRustContent(undefined); delete rustStats.failure; }
});

afterLoss('a trap in another caller of the module fails the queued waiters and hands the budget to the TypeScript', async () => {
  const signal = new AbortController().signal;
  const held = (await reserveMime(WORKING_SET_BYTES, signal))();
  let outcome: unknown = 'pending';
  const waiter = reserveMime(1, signal).then(claim => { claim()(); outcome = 'granted'; }, error => { outcome = error; });
  await next();
  assert.equal(outcome, 'pending');
  trapSharedModule();
  held(); // the grant belongs to the lost instance: releasing it is a no-op, and it notices the loss
  await waiter;
  assert.ok((outcome as unknown) instanceof MimeBusy, 'the waiter must fail, not hang');
  assert.equal(rustMimeBudget.usage(), undefined, 'the TypeScript implementation is latched');
  const release = (await reserveMime(1, signal))();
  assert.deepEqual(mimeBudgetUsage(), { inFlight: 1, peak: 1 });
  release();
});

afterLoss('after such a trap a waiter that is aborted still fails and a new reservation is not refused as invalid', async () => {
  const held = (await reserveMime(WORKING_SET_BYTES, new AbortController().signal))();
  const aborting = new AbortController();
  const waiter = reserveMime(1, aborting.signal);
  trapSharedModule();
  aborting.abort();
  await assert.rejects(waiter, { name: 'AbortError' });
  await (await reserveMime(1, new AbortController().signal))()();
  held();
});

afterLoss('after such a trap a waiter reaches its deadline with MimeBusy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const signal = new AbortController().signal;
  const held = (await reserveMime(WORKING_SET_BYTES, signal))();
  let outcome: unknown = 'pending';
  const waiter = reserveMime(1, signal).then(claim => { claim()(); outcome = 'granted'; }, error => { outcome = error; });
  trapSharedModule();
  t.mock.timers.tick(2_000);
  await next();
  held();
  await waiter;
  assert.ok((outcome as unknown) instanceof MimeBusy);
});

// Part 2: a model-based differential fuzzer. Each seeded sequence of operations runs against the
// TypeScript implementation (flag off) and the Rust-backed one (flag on), each in its own freshly
// imported module instance, on the same fake clock. After every operation the observable state is
// recorded: the usage, and which promises settled, in what order and at which microtask tick, with
// which error. The two traces must be identical.

type Budget = typeof import('../src/mime-budget.ts');
type Release = () => void;
type Claim = () => Release;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A deterministic clock standing in for Date.now, setTimeout and clearTimeout (timers fire in due
// order, then creation order, with no microtask checkpoint between them, as node's mock timers do).
class Clock {
  now = 1_700_000_000_000;
  private serial = 0;
  private timers = new Map<number, { due: number; fn: () => void }>();
  setTimeout = (fn: () => void, delay?: unknown) => {
    let after = Number(delay);
    if (!(after >= 1 && after <= 2_147_483_647)) after = 1;
    const id = ++this.serial;
    this.timers.set(id, { due: this.now + after, fn });
    return id as unknown as NodeJS.Timeout;
  };
  clearTimeout = (id: unknown) => { this.timers.delete(id as number); };
  nextDue(): number | undefined {
    let due: number | undefined;
    for (const timer of this.timers.values()) if (due === undefined || timer.due < due) due = timer.due;
    return due;
  }
  advance(ms: number) {
    const target = this.now + ms;
    for (;;) {
      let best: [number, { due: number; fn: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].due <= target && (!best || entry[1].due < best[1].due)) best = entry;
      if (!best) break;
      this.timers.delete(best[0]);
      this.now = Math.max(this.now, best[1].due);
      best[1].fn();
    }
    this.now = target;
  }
}

type Reservation = {
  n: number;
  controller: AbortController;
  state: 'pending' | 'granted' | 'failed';
  claim?: Claim;
  claimed: boolean;
  release?: Release;
};

type Op =
  | { kind: 'reserve'; bytes: unknown; wait: unknown; preAborted: boolean; reason: number }
  | { kind: 'claim' | 'claimAgain' | 'release' | 'abort' | 'usage'; pick: number; reason: number }
  | { kind: 'advance'; ms: number }
  | { kind: 'advanceToDeadline'; offset: number };

const escape = (value: unknown) => typeof value === 'number' && Object.is(value, -0) ? '-0'
  : typeof value === 'bigint' ? `${value}n` : typeof value === 'string' ? JSON.stringify(value) : String(value);

function generate(random: () => number): Op[] {
  const length = 20 + Math.floor(random() * 380);
  const integer = (n: number) => Math.floor(random() * n);
  const invalidSizes: unknown[] = [0, -1, Number.NaN, 0.5, 1.5, Number.POSITIVE_INFINITY, -0, 2 ** 53, 2 ** 53 - 1, '10', null, 10n, WORKING_SET_BYTES + 1, WORKING_SET_BYTES + 0.5];
  const sizes = (): unknown => {
    if (random() < 0.12) return invalidSizes[integer(invalidSizes.length)];
    switch (integer(14)) {
      case 0: return 1;
      case 1: return WORKING_SET_BYTES;
      case 2: return WORKING_SET_BYTES - 1;
      case 3: return Math.floor(WORKING_SET_BYTES / 2);
      case 4: return Math.floor(WORKING_SET_BYTES / 2) + 1;
      case 5: return Math.floor(WORKING_SET_BYTES / 3);
      case 6: return Math.floor(WORKING_SET_BYTES / 3) + 1;
      case 7: return 1 + integer(1024);
      case 8: return WORKING_SET_BYTES - integer(64);
      case 9: return Math.floor(WORKING_SET_BYTES / 4);
      default: return 1 + integer(Math.floor(WORKING_SET_BYTES / 2));
    }
  };
  const waits = (): unknown => {
    const choice = integer(20);
    switch (choice) {
      case 0: case 1: case 2: case 3: return undefined;
      case 4: case 5: return 0;
      case 6: return 2000;
      case 7: return 1;
      case 8: return 1999;
      case 9: return -0;
      case 10: return Number.NaN;
      case 11: return -5;
      case 12: return 0.5;
      case 13: return Number.POSITIVE_INFINITY;
      case 14: return 2 ** 31;
      case 15: return null;
      case 16: return '7';
      case 17: return 5n;
      default: return integer(4001);
    }
  };
  const ops: Op[] = [];
  for (let i = 0; i < length; i++) {
    const choice = random();
    const pick = random();
    const reason = integer(3);
    if (choice < 0.34) ops.push({ kind: 'reserve', bytes: sizes(), wait: waits(), preAborted: random() < 0.04, reason });
    else if (choice < 0.50) ops.push({ kind: 'claim', pick, reason });
    else if (choice < 0.54) ops.push({ kind: 'claimAgain', pick, reason });
    else if (choice < 0.72) ops.push({ kind: 'release', pick, reason });
    else if (choice < 0.80) ops.push({ kind: 'abort', pick, reason });
    else if (choice < 0.84) ops.push({ kind: 'usage', pick, reason });
    else if (choice < 0.92) ops.push({ kind: 'advance', ms: [1, 1, 7, 100, 999, 1000, 1999, 2000, 2001, 5000][integer(10)] + (random() < 0.1 ? 0.5 : 0) });
    else ops.push({ kind: 'advanceToDeadline', offset: [0, 0, 0, -1, 1, 0.5][integer(6)] });
  }
  return ops;
}

const describeOp = (op: Op) => {
  switch (op.kind) {
    case 'reserve': return `reserve(bytes=${escape(op.bytes)}, wait=${escape(op.wait)}, preAborted=${op.preAborted}, reason=${op.reason})`;
    case 'advance': return `advance(${op.ms})`;
    case 'advanceToDeadline': return `advanceToDeadline(${op.offset})`;
    default: return `${op.kind}(pick=${op.pick}, reason=${op.reason})`;
  }
};

const realNow = Date.now;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let importSerial = 0;

/** Runs one operation sequence against a freshly imported module instance and returns its trace. */
async function run(ops: Op[], rust: boolean): Promise<{ trace: string[]; stats: Map<string, number> }> {
  const clock = new Clock();
  const stats = new Map<string, number>();
  const count = (key: string) => stats.set(key, (stats.get(key) ?? 0) + 1);
  enableRustContent(rust ? 'on' : 'off');
  resetRustMimeBudgetForTests();
  const budget = await import(`../src/mime-budget.ts?sequence=${++importSerial}`) as Budget;
  const { MimeBusy: Busy } = budget;
  const trace: string[] = [];
  let tick = 0;
  const reservations: Reservation[] = [];
  const customReasons = new Map<unknown, string>();
  const label = (error: unknown): string => {
    if (customReasons.has(error)) return customReasons.get(error)!;
    if (error instanceof Busy) return 'MimeBusy';
    if (error instanceof Error) return `${error.constructor.name}:${error.name}:${error.message}`;
    return `non-error:${String(error)}`;
  };
  const reasonFor = (kind: number, n: number): unknown => {
    if (kind === 0) return undefined;
    const custom = kind === 1 ? { custom: n } : `reason ${n}`;
    customReasons.set(custom, `reason#${n}`);
    return custom;
  };
  const log = (line: string) => trace.push(line);
  const matching = (predicate: (r: Reservation) => boolean, pick: number) => {
    const list = reservations.filter(predicate);
    return list.length ? list[Math.min(list.length - 1, Math.floor(pick * list.length))] : undefined;
  };

  globalThis.setTimeout = clock.setTimeout as unknown as typeof setTimeout;
  globalThis.clearTimeout = clock.clearTimeout as unknown as typeof clearTimeout;
  Date.now = () => clock.now;
  try {
    for (const [index, op] of ops.entries()) {
      const before = trace.length;
      let sync = '';
      switch (op.kind) {
        case 'reserve': {
          const n = reservations.length;
          const controller = new AbortController();
          const reservation: Reservation = { n, controller, state: 'pending', claimed: false };
          reservations.push(reservation);
          const abortReason = reasonFor(op.reason, n);
          if (op.preAborted) { if (abortReason === undefined) controller.abort(); else controller.abort(abortReason); }
          const args = [op.bytes as number, controller.signal, ...(op.wait === undefined ? [] : [op.wait as number])] as const;
          budget.reserveMime(...args).then(claim => {
            reservation.state = 'granted';
            reservation.claim = claim;
            log(`#${n} granted @tick ${tick}`);
          }, error => {
            reservation.state = 'failed';
            log(`#${n} rejected ${label(error)} @tick ${tick}`);
          });
          sync = `#${n}`;
          break;
        }
        case 'claim': case 'claimAgain': {
          const target = matching(r => r.state === 'granted' && (op.kind === 'claim' ? !r.claimed : r.claimed), op.pick);
          if (!target) { sync = 'none'; break; }
          try {
            const release = target.claim!();
            target.claimed = true;
            target.release = release;
            sync = `#${target.n} claimed${op.kind === 'claimAgain' ? ' again' : ''}`;
          } catch (error) { sync = `#${target.n} claim threw ${label(error)}`; target.claimed = true; }
          break;
        }
        case 'release': {
          const target = matching(r => r.release !== undefined, op.pick);
          if (!target) { sync = 'none'; break; }
          target.release!();
          sync = `#${target.n} released`;
          break;
        }
        case 'abort': {
          const target = matching(() => true, op.pick);
          if (!target) { sync = 'none'; break; }
          const reason = reasonFor(op.reason, target.n);
          if (reason === undefined) target.controller.abort(); else target.controller.abort(reason);
          sync = `#${target.n} aborted ${target.state}`;
          break;
        }
        case 'usage': sync = JSON.stringify(budget.mimeBudgetUsage()); break;
        case 'advance': clock.advance(op.ms); sync = `now=${clock.now}`; break;
        case 'advanceToDeadline': {
          const due = clock.nextDue();
          if (due === undefined) { sync = 'no timers'; break; }
          clock.advance(Math.max(0, due - clock.now + op.offset));
          sync = `now=${clock.now}`;
          break;
        }
      }
      // Let every microtask run one tick at a time, so a promise that settles a tick later in one
      // implementation shows up as a different trace.
      for (tick = 0; tick < 12; tick++) await undefined;
      tick = 99;
      const usage = budget.mimeBudgetUsage();
      const settled = trace.slice(before);
      for (const line of settled) count(line.replace(/#\d+/, '#').replace(/ @tick.*/, '').replace(/reason#\d+/, 'reason#'));
      count(`op ${op.kind}`);
      trace.splice(before, 0, `op ${index} ${describeOp(op)} => ${sync}`);
      trace.push(`  usage ${usage.inFlight}/${usage.peak} timers-next=${clock.nextDue() === undefined ? 'none' : clock.nextDue()! - clock.now}`);
      if (sync.endsWith('threw AbortError') || /threw/.test(sync)) count('claim threw');
    }
    // Run the clock out so every waiter settles, then check the end state too.
    clock.advance(10_000);
    for (tick = 0; tick < 12; tick++) await undefined;
    await next();
    const usage = budget.mimeBudgetUsage();
    trace.push(`end usage ${usage.inFlight}/${usage.peak}`);
    if (rust && reservations.length) assert.ok(rustMimeBudget.usage(), 'the Rust core must have been latched');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    Date.now = realNow;
    resetRustMimeBudgetForTests();
    enableRustContent(undefined);
  }
  return { trace, stats };
}

const SEED = 0x4d494d45;
const SEQUENCES = 1_000;

test('the Rust-backed budget matches the TypeScript budget on seeded random operation sequences', async () => {
  const totals = new Map<string, number>();
  let operations = 0;
  let steps = 0;
  const calls = rustStats.calls;
  for (let sequence = 0; sequence < SEQUENCES; sequence++) {
    const seed = (SEED + sequence * 7919) >>> 0;
    const ops = generate(mulberry32(seed));
    const expected = await run(ops, false);
    const actual = await run(ops, true);
    for (const [key, value] of expected.stats) totals.set(key, (totals.get(key) ?? 0) + value);
    operations += ops.length;
    steps += expected.trace.length;
    if (JSON.stringify(expected.trace) !== JSON.stringify(actual.trace)) {
      const at = expected.trace.findIndex((line, i) => line !== actual.trace[i]);
      const window = (trace: string[]) => trace.slice(Math.max(0, at - 6), at + 3).join('\n');
      assert.fail(`seed ${seed} (sequence ${sequence}) diverged at trace line ${at}\n--- TypeScript\n${window(expected.trace)}\n--- Rust\n${window(actual.trace)}\nops: ${ops.map(describeOp).join('; ')}`);
    }
  }
  assert.ok(rustStats.calls > calls, 'the Rust module must have answered the calls');
  assert.equal(rustStats.failure, undefined);
  console.log(`mime-budget differential: ${SEQUENCES} sequences, ${operations} operations run on each implementation, ${steps} trace lines compared`);
  console.log([...totals].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `  ${key}: ${value}`).join('\n'));
  // The fuzzer must reach every interesting path, or it proves nothing.
  for (const key of ['op reserve', 'op claim', 'op release', 'op abort', 'op advance', 'op advanceToDeadline', 'claim threw']) {
    assert.ok((totals.get(key) ?? 0) > 100, `${key} reached ${totals.get(key) ?? 0} times`);
  }
  assert.ok(operations >= 200_000, `${operations} operations`);
  assert.ok([...totals.keys()].some(key => key.includes('rejected MimeBusy')), 'MimeBusy outcomes');
  assert.ok([...totals.keys()].some(key => key.includes('rejected AbortError:AbortError') || key.includes('rejected DOMException:AbortError')), 'abort outcomes');
  assert.ok([...totals.keys()].some(key => key.includes('invalid MIME size')), 'invalid sizes');
  assert.ok([...totals.keys()].some(key => key.includes('granted')), 'grants');
});
