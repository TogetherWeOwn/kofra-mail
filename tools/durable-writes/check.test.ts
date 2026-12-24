import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeDurableWrites } from './analyzer.ts';
import { checkDurableWrites } from './check.ts';
import { ALLOWLISTED_GAP_IDS, DURABLE_WRITE_INVENTORY } from './inventory.ts';
import type { DurableWriteEntry } from './types.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('repository durable-write inventory is 100% complete, schema-verified, and crash-test-covered', () => {
  const result = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.ok(result.summary.totalWrites >= 400, `expected >=400 write sites, got ${result.summary.totalWrites}`);
  assert.ok(result.summary.totalFunctions >= 240, `expected >=240 functions, got ${result.summary.totalFunctions}`);
  assert.ok(result.summary.multiStepFunctions >= 90, `expected >=90 multi-step functions, got ${result.summary.multiStepFunctions}`);
  assert.ok(result.summary.crashTestCount >= 20, `expected >=20 crash tests, got ${result.summary.crashTestCount}`);
});

test('adding a new multi-step durable write without a recovery record is rejected', () => {
  const rel = 'workers/mail-backend/src/synthetic-unguarded.ts';
  const source = `
    export async function unguardedMultiStep(db: D1Database, bucket: R2Bucket, key: string): Promise<void> {
      await bucket.put(key, 'payload');
      await db.prepare('INSERT INTO deliveries (id) VALUES (?)').bind(key).run();
    }
  `;
  const id = `${rel}#unguardedMultiStep`;

  // 1. Unregistered multi-step write fails immediately.
  const unregistered = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [rel]: source });
  assert.equal(unregistered.ok, false);
  assert.ok(
    unregistered.errors.some((e) => e.includes('Unregistered MULTI-STEP durable write') && e.includes('unguardedMultiStep')),
    unregistered.errors.join('\n'),
  );

  // 2. Trying to register it as single_atomic fails.
  const asSingle: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [id]: {
      subsystem: 'outbox',
      stores: ['d1', 'r2'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted bypass' },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const singleRes = checkDurableWrites(ROOT, asSingle, ALLOWLISTED_GAP_IDS, { [rel]: source });
  assert.equal(singleRes.ok, false);
  assert.ok(
    singleRes.errors.some((e) => e.includes('unguardedMultiStep') && e.includes('multiStep=false')),
    singleRes.errors.join('\n'),
  );

  // 3. Trying to register it as a new tracked_gap fails (allowlist is closed).
  const asGap: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [id]: {
      subsystem: 'outbox',
      stores: ['d1', 'r2'],
      multiStep: true,
      recovery: { kind: 'tracked_gap', issue: '#999', note: 'attempted bypass' },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const gapRes = checkDurableWrites(ROOT, asGap, ALLOWLISTED_GAP_IDS, { [rel]: source });
  assert.equal(gapRes.ok, false);
  assert.ok(
    gapRes.errors.some((e) => e.includes('unguardedMultiStep') && e.includes("allowlisted as 'tracked_gap'")),
    gapRes.errors.join('\n'),
  );

  // 4. Trying to fake a recovery table/column that does not exist in SQL DDL fails.
  const asFakeRecord: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [id]: {
      subsystem: 'outbox',
      stores: ['d1', 'r2'],
      multiStep: true,
      recovery: {
        kind: 'durable_record',
        table: 'nonexistent_recovery_table',
        column: 'fake_col',
        schemaFile: 'workers/mail-backend/migrations',
        note: 'attempted bypass',
      },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const fakeRes = checkDurableWrites(ROOT, asFakeRecord, ALLOWLISTED_GAP_IDS, { [rel]: source });
  assert.equal(fakeRes.ok, false);
  assert.ok(
    fakeRes.errors.some((e) => e.includes("Declared recovery table 'nonexistent_recovery_table' not found")),
    fakeRes.errors.join('\n'),
  );
});

test('negative gate fixtures: object property D1 DELETE, two D1 writes, and chained R2 then D1 marked single-step are all rejected', () => {
  // 1. Object property D1 DELETE (SQL on object property, structural ports.db property, object-literal method, and local stmt var)
  const objPropRel = 'workers/mail-backend/src/synthetic-obj-delete.ts';
  const objPropSource = `
    const SQL = { del: 'DELETE FROM deliveries WHERE id = ?' };
    export const deliveryOps = {
      async removeViaProp(ports: { db: Pick<D1Database, 'prepare'> }, id: string): Promise<void> {
        const stmt = ports.db.prepare(SQL.del).bind(id);
        await stmt.run();
      },
    };
  `;
  const objPropId = `${objPropRel}#deliveryOps.removeViaProp`;
  const objPropRes = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [objPropRel]: objPropSource });
  assert.equal(objPropRes.ok, false);
  assert.ok(
    objPropRes.errors.some((e) => e.includes('Unregistered') && e.includes('deliveryOps.removeViaProp') && e.includes('[d1]')),
    objPropRes.errors.join('\n'),
  );
  // Registering it with wrong store fails too.
  const objPropWrongStore: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [objPropId]: {
      subsystem: 'outbox',
      stores: ['r2'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'wrong store attempt' },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const objPropWrongRes = checkDurableWrites(ROOT, objPropWrongStore, ALLOWLISTED_GAP_IDS, { [objPropRel]: objPropSource });
  assert.equal(objPropWrongRes.ok, false);
  assert.ok(
    objPropWrongRes.errors.some((e) => e.includes("Undeclared durable store 'd1'") && e.includes('deliveryOps.removeViaProp')),
    objPropWrongRes.errors.join('\n'),
  );

  // 2. Two D1 writes in one function (same store, both via local statements and via Promise.all)
  const twoD1Rel = 'workers/mail-backend/src/synthetic-two-d1.ts';
  const twoD1Source = `
    const QUERIES = {
      ins: 'INSERT INTO deliveries (id) VALUES (?)',
      del: 'DELETE FROM deliveries WHERE id = ?',
    };
    export async function twoD1Sequential(db: D1Database, id: string): Promise<void> {
      const s1 = db.prepare(QUERIES.ins).bind(id);
      const s2 = db.prepare(QUERIES.del).bind(id);
      await s1.run();
      await s2.run();
    }
    export async function twoD1Parallel(db: D1Database, id: string): Promise<void> {
      const p1 = db.prepare(QUERIES.ins).bind(id).run();
      const p2 = db.prepare(QUERIES.del).bind(id).run();
      await Promise.all([p1, p2]);
    }
  `;
  const twoD1SeqId = `${twoD1Rel}#twoD1Sequential`;
  const twoD1ParId = `${twoD1Rel}#twoD1Parallel`;
  const twoD1Unreg = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [twoD1Rel]: twoD1Source });
  assert.equal(twoD1Unreg.ok, false);
  assert.ok(
    twoD1Unreg.errors.some((e) => e.includes('Unregistered MULTI-STEP durable write') && e.includes('twoD1Sequential')),
    twoD1Unreg.errors.join('\n'),
  );
  assert.ok(
    twoD1Unreg.errors.some((e) => e.includes('Unregistered MULTI-STEP durable write') && e.includes('twoD1Parallel')),
    twoD1Unreg.errors.join('\n'),
  );
  const twoD1AsSingle: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [twoD1SeqId]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted single-step bypass' },
      crashTests: ['crash-delivery-inbound'],
    },
    [twoD1ParId]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted single-step bypass' },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const twoD1SingleRes = checkDurableWrites(ROOT, twoD1AsSingle, ALLOWLISTED_GAP_IDS, { [twoD1Rel]: twoD1Source });
  assert.equal(twoD1SingleRes.ok, false);
  assert.ok(
    twoD1SingleRes.errors.some((e) => e.includes('twoD1Sequential') && e.includes('multiStep=false')),
    twoD1SingleRes.errors.join('\n'),
  );
  assert.ok(
    twoD1SingleRes.errors.some((e) => e.includes('twoD1Parallel') && e.includes('multiStep=false')),
    twoD1SingleRes.errors.join('\n'),
  );

  // 3. Chained R2 then D1 (.then() without async/await) marked single-step must be rejected
  const chainedRel = 'workers/mail-backend/src/synthetic-chained-r2-d1.ts';
  const chainedSource = `
    export function chainedR2ThenD1(db: D1Database, bucket: R2Bucket, key: string): Promise<unknown> {
      return bucket.put(key, 'payload').then(() =>
        db.prepare('INSERT INTO deliveries (id) VALUES (?)').bind(key).run()
      );
    }
  `;
  const chainedId = `${chainedRel}#chainedR2ThenD1`;
  const chainedUnreg = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [chainedRel]: chainedSource });
  assert.equal(chainedUnreg.ok, false);
  assert.ok(
    chainedUnreg.errors.some((e) => e.includes('Unregistered MULTI-STEP durable write') && e.includes('chainedR2ThenD1')),
    chainedUnreg.errors.join('\n'),
  );
  const chainedAsSingle: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [chainedId]: {
      subsystem: 'outbox',
      stores: ['d1', 'r2'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted single-step bypass on promise chain' },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const chainedSingleRes = checkDurableWrites(ROOT, chainedAsSingle, ALLOWLISTED_GAP_IDS, { [chainedRel]: chainedSource });
  assert.equal(chainedSingleRes.ok, false);
  assert.ok(
    chainedSingleRes.errors.some((e) => e.includes('chainedR2ThenD1') && e.includes('multiStep=false')),
    chainedSingleRes.errors.join('\n'),
  );
});

test('multi-step paged UPDATE RETURNING + conditional batch and mapped D1 executions are rejected as single-step, while a single atomic batch passes', () => {
  const rel = 'workers/mail-backend/src/synthetic-mapped-and-paged-d1.ts';
  const source = `
    const TAKE_PAGE_SQL = 'UPDATE internal_handoffs SET expand_retry_at = ?1 WHERE key = ?2 RETURNING key, expand_attempts AS attempts';
    const ALERT_SQL = "INSERT OR IGNORE INTO mail_alerts (key, source, created_at) VALUES (?1, 'mail:handoff_stuck', ?2)";
    const DEL_SQL = 'DELETE FROM deliveries WHERE id = ?';

    async function pagedTake(db: D1Database, statement: string, now: number): Promise<Array<{ key: string; attempts: number }>> {
      const taken: Array<{ key: string; attempts: number }> = [];
      for (let page = 0; page < 2; page++) {
        const { results } = await db.prepare(statement).bind(now, 'k').all<{ key: string; attempts: number }>();
        taken.push(...results);
        if (results.length < 10) break;
      }
      if (taken.length) {
        await db.batch(taken.map((row) => db.prepare(ALERT_SQL).bind(row.key, now)));
      }
      return taken;
    }

    export async function callPagedTake(db: D1Database, now: number): Promise<void> {
      await pagedTake(db, TAKE_PAGE_SQL, now);
    }

    export async function mappedLoopRun(db: D1Database, ids: string[]): Promise<void> {
      const stmts = ids.map((id) => db.prepare(DEL_SQL).bind(id));
      for (const s of stmts) {
        await s.run();
      }
    }

    export async function mappedPromiseAllRun(db: D1Database, ids: string[]): Promise<void> {
      const stmts = ids.map((id) => db.prepare(DEL_SQL).bind(id));
      await Promise.all(stmts.map((s) => s.run()));
    }

    export function mappedDirectNoAsync(db: D1Database, ids: string[]): Promise<unknown> {
      return Promise.all(ids.map((id) => db.prepare(DEL_SQL).bind(id).run()));
    }

    export async function singleAtomicBatch(db: D1Database, ids: string[]): Promise<void> {
      await db.batch(ids.map((id) => db.prepare(DEL_SQL).bind(id)));
    }

    export async function singleAtomicLocalBatch(db: D1Database, ids: string[]): Promise<void> {
      const stmts = ids.map((id) => db.prepare(DEL_SQL).bind(id));
      await db.batch(stmts);
    }
  `;

  // 1. All 4 multi-step functions must be flagged as unregistered MULTI-STEP writes.
  const unreg = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [rel]: source });
  assert.equal(unreg.ok, false);
  for (const fn of ['pagedTake', 'mappedLoopRun', 'mappedPromiseAllRun', 'mappedDirectNoAsync']) {
    assert.ok(
      unreg.errors.some((e) => e.includes('Unregistered MULTI-STEP durable write') && e.includes(fn)),
      `expected ${fn} to be flagged as unregistered MULTI-STEP:\n${unreg.errors.join('\n')}`,
    );
  }
  for (const fn of ['singleAtomicBatch', 'singleAtomicLocalBatch']) {
    assert.ok(
      unreg.errors.some((e) => e.includes('Unregistered single-step durable write') && e.includes(fn)),
      `expected ${fn} to be flagged as unregistered single-step:\n${unreg.errors.join('\n')}`,
    );
  }

  // 2. Marking the 4 multi-step functions as single_atomic must fail, while both single atomic batch functions pass as single_atomic.
  const allSingle: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [`${rel}#pagedTake`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted bypass' },
      crashTests: ['crash-delivery-internal-handoff'],
    },
    [`${rel}#mappedLoopRun`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted bypass' },
      crashTests: ['crash-delivery-inbound'],
    },
    [`${rel}#mappedPromiseAllRun`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted bypass' },
      crashTests: ['crash-delivery-inbound'],
    },
    [`${rel}#mappedDirectNoAsync`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'attempted bypass' },
      crashTests: ['crash-delivery-inbound'],
    },
    [`${rel}#singleAtomicBatch`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'single atomic D1 batch' },
      crashTests: ['crash-delivery-inbound'],
    },
    [`${rel}#singleAtomicLocalBatch`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: false,
      recovery: { kind: 'single_atomic', note: 'single atomic D1 batch from local mapped array' },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const singleRes = checkDurableWrites(ROOT, allSingle, ALLOWLISTED_GAP_IDS, { [rel]: source });
  assert.equal(singleRes.ok, false);
  for (const fn of ['pagedTake', 'mappedLoopRun', 'mappedPromiseAllRun', 'mappedDirectNoAsync']) {
    assert.ok(
      singleRes.errors.some((e) => e.includes(fn) && e.includes('multiStep=false')),
      `expected ${fn} to fail when marked multiStep=false:\n${singleRes.errors.join('\n')}`,
    );
  }
  for (const fn of ['singleAtomicBatch', 'singleAtomicLocalBatch']) {
    assert.ok(
      !singleRes.errors.some((e) => e.includes(fn)),
      `expected ${fn} to pass as single_atomic, got:\n${singleRes.errors.join('\n')}`,
    );
  }

  // 3. Registering the 4 multi-step functions truthfully with durable_record + keeping the 2 atomic batches as single_atomic passes completely.
  const truthful: Record<string, DurableWriteEntry> = {
    ...allSingle,
    [`${rel}#pagedTake`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: true,
      recovery: { kind: 'durable_record', table: 'internal_handoffs', column: 'expand_retry_at', schemaFile: 'workers/mail-backend/migrations', note: 'paged retry via expand_retry_at' },
      crashTests: ['crash-delivery-internal-handoff'],
    },
    [`${rel}#mappedLoopRun`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: true,
      recovery: { kind: 'durable_record', table: 'deliveries', column: 'state', schemaFile: 'workers/mail-backend/migrations', note: 'idempotent per-row delete' },
      crashTests: ['crash-delivery-inbound'],
    },
    [`${rel}#mappedPromiseAllRun`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: true,
      recovery: { kind: 'durable_record', table: 'deliveries', column: 'state', schemaFile: 'workers/mail-backend/migrations', note: 'idempotent per-row delete' },
      crashTests: ['crash-delivery-inbound'],
    },
    [`${rel}#mappedDirectNoAsync`]: {
      subsystem: 'outbox',
      stores: ['d1'],
      multiStep: true,
      recovery: { kind: 'durable_record', table: 'deliveries', column: 'state', schemaFile: 'workers/mail-backend/migrations', note: 'idempotent per-row delete' },
      crashTests: ['crash-delivery-inbound'],
    },
  };
  const okRes = checkDurableWrites(ROOT, truthful, ALLOWLISTED_GAP_IDS, { [rel]: source });
  assert.deepEqual(okRes.errors, []);
  assert.equal(okRes.ok, true);
});

// #155: each function makes two writes that a crash can separate, in a shape the gate used to miss or call one step.
const UNSEEN_SHAPES: Record<string, { source: string; multiStep: string[] }> = {
  'class-arrow-property': {
    source: `export class Shape {
      constructor(private readonly bucket: R2Bucket) {}
      save = async () => { await this.bucket.put('a', '1'); await this.bucket.put('b', '1'); };
      readonly cast = (async () => { await this.bucket.put('a', '1'); await this.bucket.put('b', '1'); }) as () => Promise<void>;
      readonly wrapped = wrap(async () => { await this.bucket.put('a', '1'); await this.bucket.put('b', '1'); });
    }
    declare function wrap<T>(fn: T): T;`,
    multiStep: ['Shape.save', 'Shape.cast', 'Shape.wrapped'],
  },
  accessor: {
    source: `export class Shape {
      constructor(private readonly bucket: R2Bucket) {}
      get flushed(): Promise<unknown> { return this.bucket.put('a', '1').then(() => this.bucket.put('b', '1')); }
      set value(next: string) { void this.bucket.put('a', next); void this.bucket.put('b', next); }
      get one(): Promise<unknown> { return this.bucket.put('a', '1'); }
      async readsTwice(): Promise<void> { await this.one; await this.one; }
    }`,
    multiStep: ['Shape.get flushed', 'Shape.set value', 'Shape.readsTwice'],
  },
  'outside-a-named-function': {
    source: `declare function wrap<T>(fn: T): T;
    declare const shared: R2Bucket;
    export const save = wrap(async (bucket: R2Bucket) => { await bucket.put('a', '1'); await bucket.put('b', '1'); });
    export class Shape { static { void shared.put('a', '1'); void shared.put('b', '1'); } }
    export default async (bucket: R2Bucket) => { await bucket.put('a', '1'); await bucket.put('b', '1'); };`,
    multiStep: ['save', 'Shape.static', 'default'],
  },
  'sql-passed-to-a-durable-object-helper': {
    source: `function run(sql: SqlStorage, statement: string): void { sql.exec(statement); }
    function outer(sql: SqlStorage, statement: string): void { run(sql, statement); }
    export async function viaHelper(sql: SqlStorage, bucket: R2Bucket): Promise<void> {
      run(sql, "INSERT INTO deliveries (id) VALUES ('a')");
      await bucket.put('a', '1');
    }
    export async function viaTwoHelpers(sql: SqlStorage, bucket: R2Bucket): Promise<void> {
      outer(sql, "INSERT INTO deliveries (id) VALUES ('a')");
      await bucket.put('a', '1');
    }`,
    multiStep: ['viaHelper', 'viaTwoHelpers'],
  },
  'unreadable-durable-object-sql': {
    source: `function read(sql: SqlStorage, statement: string): void { sql.exec(statement); }
    export function count(sql: SqlStorage): void { read(sql, 'SELECT 1'); }
    export async function unreadable(sql: SqlStorage, bucket: R2Bucket, build: () => string): Promise<void> {
      read(sql, build());
      await bucket.put('a', '1');
    }`,
    multiStep: ['unreadable'],
  },
  'durable-object-writes-across-await': {
    source: `declare function wait(): Promise<void>;
    export async function acrossAwait(sql: SqlStorage): Promise<void> {
      sql.exec("INSERT INTO deliveries (id) VALUES ('a')");
      await wait();
      sql.exec('DELETE FROM deliveries');
    }`,
    multiStep: ['acrossAwait'],
  },
  'transaction-object': {
    source: `export async function twoTransactions(storage: DurableObjectStorage): Promise<void> {
      await storage.transaction(async (txn) => { await txn.put('a', 1); });
      await storage.transaction(async (txn) => { await txn.delete('b'); });
    }
    export async function bucketInTransaction(storage: DurableObjectStorage, bucket: R2Bucket): Promise<void> {
      await storage.transaction(async (txn) => { await txn.put('a', 1); await bucket.put('a', '1'); });
    }`,
    multiStep: ['twoTransactions', 'bucketInTransaction'],
  },
  'synchronous-kv': {
    source: `export async function kvThenBucket(storage: DurableObjectStorage, bucket: R2Bucket): Promise<void> {
      storage.kv.put('a', 1);
      await bucket.put('a', '1');
      storage.kv.delete('a');
    }`,
    multiStep: ['kvThenBucket'],
  },
  'r2-multipart': {
    source: `export async function finishUpload(upload: R2MultipartUpload, bucket: R2Bucket): Promise<void> {
      await upload.complete([]);
      await bucket.delete('old');
    }
    export async function partThenAbort(upload: R2MultipartUpload): Promise<void> {
      await upload.uploadPart(1, 'x');
      await upload.abort();
    }`,
    multiStep: ['finishUpload', 'partThenAbort'],
  },
  'd1-raw': {
    source: `export async function rawTwice(db: D1Database): Promise<void> {
      await db.prepare("INSERT INTO deliveries (id) VALUES ('a')").raw();
      await db.prepare('DELETE FROM deliveries').raw();
    }`,
    multiStep: ['rawTwice'],
  },
};

// #186: more shapes that a crash can split and that the gate from #155 lets through.
const SPLIT_SHAPES: typeof UNSEEN_SHAPES = {
  'helper-calls-not-awaited-directly': {
    source: `import { reportLink } from './file-links.ts';
    import { sweepDriveSaves } from './drive-save-sweep.ts';
    import { markSendHeld } from './mailbox-send.ts';
    export async function returned(sql: SqlStorage, db: D1Database): Promise<boolean> {
      markSendHeld(sql, 'x');
      return reportLink(db, 'h', 'l', 1);
    }
    export async function awaitedLater(db: D1Database): Promise<void> {
      const a = reportLink(db, 'h', 'l', 1);
      const b = sweepDriveSaves(db, 1);
      await Promise.all([a, b]);
    }
    export function notAsync(db: D1Database): Promise<unknown> {
      return Promise.all([reportLink(db, 'h', 'l', 1), sweepDriveSaves(db, 1)]);
    }
    export function dropped(db: D1Database): void {
      void reportLink(db, 'h', 'l', 1);
      void sweepDriveSaves(db, 1);
    }
    async function saveRow(sql: SqlStorage, wait: () => Promise<void>): Promise<void> { await wait(); sql.exec('DELETE FROM deliveries'); }
    export async function sqlLater(sql: SqlStorage, wait: () => Promise<void>): Promise<void> {
      const a = saveRow(sql, wait);
      const b = saveRow(sql, wait);
      await Promise.all([a, b]);
    }
    export function mapped(db: D1Database, ids: string[]): Promise<unknown> {
      return Promise.all(ids.map((id) => reportLink(db, id, 'l', 1)));
    }`,
    multiStep: ['returned', 'awaitedLater', 'notAsync', 'dropped', 'sqlLater', 'mapped'],
  },
  'partly-unreadable-sql': {
    source: `export async function eitherText(sql: SqlStorage, bucket: R2Bucket, build: () => string, f: boolean): Promise<void> {
      sql.exec(f ? build() : 'SELECT 1');
      await bucket.put('a', '1');
    }
    export async function unreadableStart(sql: SqlStorage, bucket: R2Bucket, build: () => string): Promise<void> {
      sql.exec(build() + ' RETURNING id');
      await bucket.put('a', '1');
    }
    export async function unreadableVerb(sql: SqlStorage, bucket: R2Bucket, verb: string): Promise<void> {
      sql.exec(\`\${verb} INTO deliveries (id) VALUES ('a')\`);
      await bucket.put('a', '1');
    }
    export async function reassigned(sql: SqlStorage, bucket: R2Bucket, build: () => string, f: boolean): Promise<void> {
      let query = 'SELECT 1';
      if (f) query = build();
      sql.exec(query);
      await bucket.put('a', '1');
    }
    export async function reassignedToWrite(db: D1Database, bucket: R2Bucket, f: boolean): Promise<void> {
      let query = 'SELECT 1';
      if (f) query = 'DELETE FROM deliveries RETURNING id';
      await db.prepare(query).all();
      await bucket.put('a', '1');
    }
    export async function destructured(sql: SqlStorage, bucket: R2Bucket, built: string[]): Promise<void> {
      let query = 'SELECT 1';
      [query] = built;
      sql.exec(query);
      await bucket.put('a', '1');
    }
    function run(sql: SqlStorage, statement: string): void { sql.exec(statement); }
    export async function passed(sql: SqlStorage, bucket: R2Bucket, build: () => string): Promise<void> {
      run(sql, build() + ' RETURNING id');
      await bucket.put('a', '1');
    }`,
    multiStep: ['eitherText', 'unreadableStart', 'unreadableVerb', 'reassigned', 'reassignedToWrite', 'destructured', 'passed'],
  },
  'synchronous-write-in-a-loop-with-await': {
    source: `declare function wait(): Promise<void>;
    export async function eachPass(sql: SqlStorage, ids: string[]): Promise<void> {
      for (const id of ids) { sql.exec('DELETE FROM deliveries WHERE id = ?', id); await wait(); }
    }
    export async function eachCondition(sql: SqlStorage, more: () => Promise<boolean>): Promise<void> {
      while (await more()) sql.exec('DELETE FROM deliveries');
    }
    export async function eachItem(sql: SqlStorage, ids: AsyncIterable<string>): Promise<void> {
      for await (const id of ids) sql.exec('DELETE FROM deliveries WHERE id = ?', id);
    }
    export async function eachCallback(sql: SqlStorage, ids: string[]): Promise<void> {
      await Promise.all(ids.map(async (id) => { await wait(); sql.exec('DELETE FROM deliveries WHERE id = ?', id); }));
    }
    export async function eachTransaction(storage: DurableObjectStorage, ids: string[]): Promise<void> {
      for (const id of ids) { storage.transactionSync(() => { storage.sql.exec('DELETE FROM deliveries WHERE id = ?', id); }); await wait(); }
    }`,
    multiStep: ['eachPass', 'eachCondition', 'eachItem', 'eachCallback', 'eachTransaction'],
  },
  'named-callbacks': {
    source: `async function one(txn: DurableObjectTransaction): Promise<void> { await txn.put('a', 1); }
    const two = async (txn: DurableObjectTransaction): Promise<void> => { await txn.delete('b'); };
    export function notAwaited(storage: DurableObjectStorage): void {
      storage.transaction(one);
      storage.transaction(two);
    }
    export async function awaited(storage: DurableObjectStorage): Promise<void> {
      await storage.transaction(one);
      await storage.transaction(two);
    }
    export async function localCallbacks(storage: DurableObjectStorage): Promise<void> {
      const first = async (txn: DurableObjectTransaction) => { await txn.put('a', 1); };
      const second = async (txn: DurableObjectTransaction) => { await txn.delete('b'); };
      await storage.transaction(first);
      await storage.transaction(second);
    }
    declare const bucket: R2Bucket;
    async function saveOne(id: string): Promise<void> { await bucket.put(id, '1'); }
    export async function mappedByName(ids: string[]): Promise<void> { await Promise.all(ids.map(saveOne)); }`,
    multiStep: ['notAwaited', 'awaited', 'localCallbacks', 'mappedByName'],
  },
  // The gate from #155 already rejects these. Rules for helper calls must not let them through.
  'direct-writes-in-a-function-that-is-not-async': {
    source: `declare const bucket: R2Bucket;
    declare const ctx: ExecutionContext;
    async function withRetry<T>(run: () => Promise<T>): Promise<T> { try { return await run(); } catch { return run(); } }
    export function sqlThenRetry(sql: SqlStorage) { sql.exec('DELETE FROM deliveries'); return withRetry(() => bucket.put('b', '1')); }
    export function databaseThenRetry(db: D1Database) { void db.prepare('DELETE FROM deliveries').run(); return withRetry(() => bucket.put('b', '1')); }
    export function bucketThenRetry() { void bucket.put('a', '1'); return withRetry(() => bucket.put('b', '1')); }
    export function waitUntilThenPut() { ctx.waitUntil((async () => { await bucket.put('a', '1'); })()); return bucket.put('b', '1'); }
    export function mappedRetry(ids: string[]) { return Promise.all(ids.map((id) => withRetry(() => bucket.put(id, '1')))); }
    export function loopedRetry(ids: string[]) {
      const tasks = [];
      for (const id of ids) tasks.push(withRetry(() => bucket.put(id, '1')));
      return Promise.all(tasks);
    }
    export function directAndClosure() { const save = () => bucket.put('b', '1'); return Promise.all([bucket.put('a', '1'), save()]); }
    export function twoClosures() { const a = () => bucket.put('a', '1'); const b = () => bucket.put('b', '1'); void a(); void b(); }`,
    multiStep: ['sqlThenRetry', 'databaseThenRetry', 'bucketThenRetry', 'waitUntilThenPut', 'mappedRetry', 'loopedRetry', 'directAndClosure', 'twoClosures'],
  },
  'async-callback-in-a-function-that-is-not-async': {
    source: `declare function wait(): Promise<void>;
    declare const work: { run<T>(f: () => Promise<T>): Promise<T> };
    export function mappedWait(sql: SqlStorage, ids: string[]) {
      return Promise.all(ids.map(async (id) => { await wait(); sql.exec('DELETE FROM deliveries WHERE id = ?', id); }));
    }
    export function runWork(sql: SqlStorage) {
      return work.run(async () => { sql.exec('DELETE FROM deliveries'); await wait(); sql.exec('DELETE FROM deliveries'); });
    }
    export function loopedWork(sql: SqlStorage, ids: string[]) {
      const tasks = [];
      for (const id of ids) tasks.push(work.run(async () => { await wait(); sql.exec('DELETE FROM deliveries WHERE id = ?', id); }));
      return Promise.all(tasks);
    }`,
    multiStep: ['mappedWait', 'runWork', 'loopedWork'],
  },
  'aliased-callbacks': {
    source: `declare const bucket: R2Bucket;
    async function one(txn: DurableObjectTransaction): Promise<void> { await txn.put('a', 1); }
    async function two(txn: DurableObjectTransaction): Promise<void> { await txn.delete('b'); }
    async function saveOne(id: string): Promise<void> { await bucket.put(id, '1'); }
    export async function constAlias(storage: DurableObjectStorage) { const a = one; const b = two; await storage.transaction(a); await storage.transaction(b); }
    export async function shorthandAlias(storage: DurableObjectStorage) { const ops = { one, two }; await storage.transaction(ops.one); await storage.transaction(ops.two); }
    export async function propertyAlias(storage: DurableObjectStorage) { const ops = { a: one, b: two }; await storage.transaction(ops.a); await storage.transaction(ops.b); }
    export async function mappedAlias(ids: string[]) { const saveAlias = saveOne; await Promise.all(ids.map(saveAlias)); }
    export async function chosen(storage: DurableObjectStorage, f: boolean) { await storage.transaction(f ? one : two); await storage.transaction(two); }
    export function localNotAsync(storage: DurableObjectStorage) {
      const first = async (txn: DurableObjectTransaction) => { await txn.put('a', 1); };
      const second = async (txn: DurableObjectTransaction) => { await txn.delete('b'); };
      storage.transaction(first);
      storage.transaction(second);
    }`,
    multiStep: ['constAlias', 'shorthandAlias', 'propertyAlias', 'mappedAlias', 'chosen', 'localNotAsync'],
  },
  'rewritten-sql': {
    source: `export async function selfPrefix(sql: SqlStorage, bucket: R2Bucket, build: () => string) {
      let query = 'SELECT 1'; query = build() + query; sql.exec(query); await bucket.put('a', '1');
    }
    export async function selfOrBuilt(sql: SqlStorage, bucket: R2Bucket, build: () => string, f: boolean) {
      let query = 'SELECT 1'; query = f ? query + ' LIMIT 1' : build(); sql.exec(query); await bucket.put('a', '1');
    }
    export async function selfWrite(sql: SqlStorage, bucket: R2Bucket) {
      let query = 'DELETE FROM deliveries'; query = query + ' RETURNING id'; sql.exec(query); await bucket.put('a', '1');
    }
    export async function emptyStart(sql: SqlStorage, bucket: R2Bucket, f: boolean) {
      let query = ''; if (f) query += 'SELECT 1'; else query += 'DELETE FROM deliveries'; sql.exec(query); await bucket.put('a', '1');
    }
    export async function comment(sql: SqlStorage, bucket: R2Bucket, build: () => string) {
      sql.exec('/* tag */ ' + build()); await bucket.put('a', '1');
    }
    export async function parenthesized(sql: SqlStorage, bucket: R2Bucket, build: () => string) {
      let query = 'SELECT 1'; (query) = build(); sql.exec(query); await bucket.put('a', '1');
    }
    export async function loopTarget(sql: SqlStorage, bucket: R2Bucket, rows: string[][]) {
      let query = 'SELECT 1'; for ([query] of rows) sql.exec(query); await bucket.put('a', '1');
    }
    export async function objectTarget(sql: SqlStorage, bucket: R2Bucket, row: { text: string; query: string }) {
      let query = 'SELECT 1'; ({ text: query } = row); sql.exec(query); await bucket.put('a', '1');
    }
    export async function shorthandTarget(sql: SqlStorage, bucket: R2Bucket, row: { query: string }) {
      let query = 'SELECT 1'; ({ query } = row); sql.exec(query); await bucket.put('a', '1');
    }`,
    multiStep: ['selfPrefix', 'selfOrBuilt', 'selfWrite', 'emptyStart', 'comment', 'parenthesized', 'loopTarget', 'objectTarget', 'shorthandTarget'],
  },
};

const shapeFile = (name: string) => `workers/mail-backend/src/synthetic-${name}.ts`;
const shapeFiles = Object.fromEntries(Object.entries({ ...UNSEEN_SHAPES, ...SPLIT_SHAPES }).map(([name, { source }]) => [shapeFile(name), source]));
const shapeErrors = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, shapeFiles).errors;

for (const [issue, shapes] of [['#155', UNSEEN_SHAPES], ['#186', SPLIT_SHAPES]] as const) {
  for (const [name, { multiStep }] of Object.entries(shapes)) {
    test(`${issue} two unprotected writes are rejected as multi-step: ${name}`, () => {
      const errors = shapeErrors.filter((e) => e.startsWith(`${shapeFile(name)}:`));
      const missed = multiStep.filter((symbol) => !errors.some((e) => e.includes(`(${symbol}): Unregistered MULTI-STEP durable write`)));
      assert.deepEqual(missed, [], `expected every shape to be rejected as MULTI-STEP:\n${errors.join('\n')}`);
    });
  }
}

test('#186 SQL that is only a read, also through two helpers, and one-step helper calls are not listed', () => {
  const rel = 'workers/mail-backend/src/synthetic-reads.ts';
  const source = `
    import { reportLink } from './file-links.ts';
    function run(sql: SqlStorage, statement: string): void { sql.exec(statement); }
    function outer(sql: SqlStorage, statement: string): void { run(sql, statement); }
    export function readsThroughTwoHelpers(sql: SqlStorage): void { outer(sql, 'SELECT 1'); }
    export function readsEither(sql: SqlStorage, f: boolean, table: string): void {
      let query = f ? 'SELECT 1' : 'SELECT 2 FROM ' + table;
      if (f) query += ' LIMIT 1';
      sql.exec(query);
    }
    export function extended(sql: SqlStorage, f: boolean): void {
      let query = 'SELECT 1 FROM messages';
      if (f) query = query + ' LIMIT 1';
      if (!f) query = \`\${query} LIMIT 2\`;
      sql.exec(query);
    }
    export function extendedDatabase(db: D1Database, f: boolean) {
      let query = 'SELECT 1';
      if (f) query = query + ' LIMIT 1';
      return db.prepare(query).run();
    }
    function runRead(sql: SqlStorage, query: string) { sql.exec(query); }
    export function plainRead(sql: SqlStorage) { let query = 'SELECT 1'; sql.exec(query); runRead(sql, 'SELECT 2'); }
    export function otherTargets(obj: { query: string }, arr: string[]) {
      let out = '';
      let query = '';
      ({ query: out } = obj);
      [query] = arr;
      return out + query;
    }
    export function oneCall(db: D1Database): Promise<boolean> { return reportLink(db, 'h', 'l', 1); }
    function insert(db: D1Database): D1PreparedStatement { return db.prepare("INSERT INTO deliveries (id) VALUES ('a')"); }
    function remove(db: D1Database): D1PreparedStatement { return db.prepare('DELETE FROM deliveries'); }
    export function statements(db: D1Database): D1PreparedStatement[] { return [insert(db), remove(db)]; }
    export function either(db: D1Database, f: boolean): Promise<unknown> { return f ? oneCall(db) : reportLink(db, 'h', 'l', 1); }
    export function handlers(db: D1Database) { return [() => oneCall(db), () => reportLink(db, 'h', 'l', 1)]; }
  `;
  const { errors } = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [rel]: source });
  const listed = errors.map((e) => /\((\S+)\): Unregistered (\S+)/.exec(e)?.slice(1).join(' ') ?? e);
  assert.deepEqual(listed, ['insert single-step', 'remove single-step']);
});

test('#155 writes that commit together, or are only one write, still pass as single-step', () => {
  const rel = 'workers/mail-backend/src/synthetic-one-step.ts';
  const source = `
    export async function oneTransaction(storage: DurableObjectStorage): Promise<void> {
      await storage.transaction(async (txn) => { await txn.put('a', 1); await txn.setAlarm(1); });
    }
    export async function transactionHelper(txn: DurableObjectTransaction): Promise<void> {
      await txn.put('a', 1);
      await txn.delete('b');
    }
    export function kvPair(storage: DurableObjectStorage): void {
      storage.kv.put('a', 1);
      storage.kv.delete('b');
    }
    export async function resumeAndComplete(bucket: R2Bucket): Promise<void> {
      await bucket.resumeMultipartUpload('key', 'upload').complete([]);
    }
    export function awaitInOtherClosure(sql: SqlStorage, wait: () => Promise<void>) {
      sql.exec('DELETE FROM deliveries');
      const later = async () => { await wait(); };
      sql.exec('DELETE FROM messages');
      return later;
    }
    export async function loopWithoutAwait(storage: DurableObjectStorage, list: () => Promise<string[]>): Promise<void> {
      for (const id of await list()) storage.sql.exec('DELETE FROM deliveries WHERE id = ?', id);
    }
    declare const bucket: R2Bucket;
    async function store(): Promise<void> { await bucket.put('a', '1'); }
    async function storeError(): Promise<void> { await bucket.put('b', '1'); }
    export function eitherResult(p: Promise<void>) { return p.then(store, storeError); }
  `;
  const entry = (stores: DurableWriteEntry['stores']): DurableWriteEntry => ({
    subsystem: 'outbox',
    stores,
    multiStep: false,
    recovery: { kind: 'single_atomic', note: 'commits together' },
    crashTests: ['crash-delivery-inbound'],
  });
  const inventory: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [`${rel}#oneTransaction`]: entry(['do_alarm', 'do_kv']),
    [`${rel}#transactionHelper`]: entry(['do_kv']),
    [`${rel}#kvPair`]: entry(['do_sync_kv']),
    [`${rel}#resumeAndComplete`]: entry(['r2']),
    [`${rel}#loopWithoutAwait`]: entry(['do_sql']),
    [`${rel}#awaitInOtherClosure`]: entry(['do_sql']),
    [`${rel}#store`]: entry(['r2']),
    [`${rel}#storeError`]: entry(['r2']),
    [`${rel}#eitherResult`]: entry(['r2']),
  };
  assert.deepEqual(checkDurableWrites(ROOT, inventory, ALLOWLISTED_GAP_IDS, { [rel]: source }).errors, []);
});

// #163: `single` and `multi` are what the analyzer must say about the named function. `none` is a function without a write.
type Verdict = 'none' | 'single' | 'multi';
const run = 'function run(q: string) { return db.prepare(q).run(); }';
const prune = `${run} function prune(q = 'DELETE FROM deliveries') { return run(q); }`;
const clean = `const statements = { preview: 'SELECT COUNT(*) FROM deliveries', purge: 'DELETE FROM deliveries' };
  ${run} function clean(action: keyof typeof statements) { return run(statements[action]); }`;
const rows = `function run(q = 'DELETE FROM a WHERE id = ?') { return Promise.all(['a', 'b'].map((id) => db.prepare(q).bind(id).run())); }`;
const upload = 'type Upload = { complete(parts: R2UploadedPart[]): Promise<unknown> };';
const put = `export async function save(s: DurableObjectStorage) { s.kv.put('a', 1); const put = () => s.kv.put('b', 1);`;
const prep = `function prep(id: string) { return db.prepare('DELETE FROM a WHERE id = ?').bind(id); }`;
const atomic = 'export function save(s: DurableObjectStorage) { return s.transaction(update); }';
const choices = `async function none() {} async function one() { await bucket.put('a', '1'); }`;
const shape = 'declare function next(): Promise<number>; export class Shape { constructor(private readonly sql: SqlStorage) {}';
const VERDICTS: Record<string, [symbol: string, verdict: Verdict, source: string]> = {
  'case 1: a default that is a write, read caller first': ['run', 'single', `${prune} export function preview() { return prune('SELECT 1'); } export function purge() { return prune(); }`],
  'case 1: a default that is a write, write caller first': ['run', 'single', `${prune} export function purge() { return prune(); } export function preview() { return prune('SELECT 1'); }`],
  'case 2: a key into a table of SQL, read caller first': ['run', 'single', `${clean} export function preview() { return clean('preview'); } export function purge() { return clean('purge'); }`],
  'case 2: a key into a table of SQL, write caller first': ['run', 'single', `${clean} export function purge() { return clean('purge'); } export function preview() { return clean('preview'); }`],
  'case 3: an await in the arguments of the second write': ['save', 'multi', `export async function save(s: DurableObjectStorage) { s.kv.put('pending', 1); s.kv.put('present', !!(await bucket.head('k'))); }`],
  'case 4: a returned transaction whose helper writes to R2': ['save', 'multi', `async function store() { await bucket.put('k', '1'); }
    export function save(s: DurableObjectStorage) { return s.transaction(async (t) => { await t.put('a', 1); await store(); }); }`],
  'case 5: an await in a nested function between two writes': ['save', 'single', `export async function save(sql: SqlStorage) {
      sql.exec('DELETE FROM a'); const later = async () => await bucket.head('k'); sql.exec('DELETE FROM b'); return later(); }`],
  'case 6: a loop inside one transaction': ['save', 'single', `export async function save(s: DurableObjectStorage, keys: string[]) {
      await s.transaction(async (tx) => { for (const key of keys) await tx.put(key, 1); }); }`],

  // Every caller counts, also one whose text we cannot read.
  'a helper that is handed on as a callback': ['run', 'single', `${run} export function a() { return run('SELECT 1'); } export function b(all: string[]) { all.forEach(run); }`],
  'a spread argument': ['run', 'single', `${run} export function a() { return run('SELECT 1'); } export function b(all: [string]) { return run(...all); }`],
  'a call through an interface': ['Store.go', 'single', `interface Runner { go(q: string): unknown }
    class Store implements Runner { go(q: string) { return db.prepare(q).run(); } }
    export function a() { return new Store().go('SELECT 1'); } export function b(r: Runner) { return r.go('DELETE FROM a'); }`],
  'a call through a base class': ['Child.go', 'single', `abstract class Base { abstract go(q: string): unknown; purge() { return this.go('DELETE FROM a'); } }
    class Child extends Base { go(q: string) { return db.prepare(q).run(); } } export function a() { return new Child().go('SELECT 1'); }`],
  'a call through an overload': ['go', 'single', `function go(q: string): unknown; function go(q: string, n: number): unknown; function go(q: string, n?: number) { return db.prepare(q).run(); }
    export function a() { return go('SELECT 1'); } export function b() { return go('DELETE FROM a', 1); }`],
  'an object property that is set later': ['go', 'single', `const queries = { next: 'SELECT 1' }; export function set() { queries.next = build(); } export function go() { return db.prepare(queries.next).run(); }`],
  'one of several statements': ['go', 'multi', `export async function go() { for (const s of [db.prepare('SELECT 1'), db.prepare('DELETE FROM a')]) await s.run(); }`],
  'unreadable SQL through all()': ['go', 'single', `export async function go() { await db.prepare(build()).all(); }`],
  'more texts than the analyzer keeps': ['run', 'single', `${run} ${Array.from({ length: 120 }, (_, i) => `export function r${i}() { return run('SELECT ${i}'); }`).join(' ')} export function w() { return run('DELETE FROM a'); }`],
  'only reads, by key': ['run', 'none', `const reads = { one: 'SELECT 1', two: 'SELECT 2' }; ${run} function pick(k: keyof typeof reads) { return run(reads[k]); }
    export function a() { return pick('one'); } export function b() { return pick('two'); }`],
  'only reads, through an alias and a recursive helper': ['page', 'none', `function page(q: string, n: number): unknown { void db.prepare(q).run(); return n ? page(q, n - 1) : 0; }
    const alias = page; export function a() { return page('SELECT 1', 2); } export function b() { return alias('SELECT 2', 2); }`],

  // A pause counts where it runs.
  'for await between two writes': ['save', 'multi', `export async function save(sql: SqlStorage, all: AsyncIterable<string>) { sql.exec('DELETE FROM a'); for await (const x of all) build(); sql.exec('DELETE FROM b'); }`],
  'yield between two writes': ['save', 'multi', `export async function* save(sql: SqlStorage) { sql.exec('DELETE FROM a'); yield 1; sql.exec('DELETE FROM b'); }`],
  'a local function that is called after the await': ['save', 'multi', `export async function save(sql: SqlStorage) { sql.exec('DELETE FROM a'); const later = () => { sql.exec('DELETE FROM b'); }; await bucket.head('k'); later(); }`],
  'a local function that is called before the await': ['save', 'single', `export async function save(sql: SqlStorage) { later(); sql.exec('DELETE FROM a'); await bucket.head('k'); function later() { sql.exec('DELETE FROM b'); } }`],
  'the second write in work that pauses first': ['save', 'multi', `export async function save(sql: SqlStorage, ctx: ExecutionContext) { ctx.waitUntil((async () => { await bucket.head('k'); sql.exec('DELETE FROM a'); })()); sql.exec('DELETE FROM b'); }`],
  'other work that pauses between two writes': ['save', 'single', `export async function save(sql: SqlStorage, ctx: ExecutionContext) { sql.exec('DELETE FROM a'); ctx.waitUntil((async () => { await bucket.head('k'); })()); sql.exec('DELETE FROM b'); }`],
  'a setter that receives an awaited value': ['Shape.save', 'multi', `declare function next(): Promise<number>;
    export class Shape { constructor(private readonly s: DurableObjectStorage) {} set size(n: number) { this.s.kv.put('size', n); }
      async save() { this.s.kv.put('a', 1); this.size = await next(); } }`],
  'a transaction in a loop': ['save', 'multi', `export async function save(s: DurableObjectStorage, keys: string[]) { for (const key of keys) await s.transaction(async (tx) => { await tx.put(key, 1); }); }`],
  'an upload handle that other code receives': ['save', 'multi', `declare function finish(u: { complete(parts: unknown[]): Promise<unknown> }): Promise<void>;
    export async function save() { await bucket.put('a', '1'); await finish(bucket.resumeMultipartUpload('k', 'u')); }`],

  // The second review of #163.
  'finding 1: a parameter that is left out reaches a later default': ['run', 'multi', `${rows} function forward(q?: string) { return run(q); }
    export function cleanup(preview: boolean) { return preview ? forward('SELECT 1') : forward(); }`],
  'a variable without a value reaches a default': ['run', 'multi', `${rows} export function cleanup(preview: boolean) { let q: string | undefined; if (preview) q = 'SELECT 1'; return run(q); }`],
  'a default behind ??': ['run', 'single', `function run(q?: string) { return db.prepare(q ?? 'DELETE FROM a').run(); } export function a() { return run('SELECT 1'); } export function b() { return run(); }`],
  'a parameter that is left out, with a default that reads': ['run', 'none', `function run(q = 'SELECT 1') { return db.prepare(q).run(); } function forward(q?: string) { return run(q); }
    export function a() { return forward(); } export function b() { return forward('SELECT 2'); }`],

  'finding 2: an upload behind a narrower type': ['save', 'multi', `type Upload = Pick<R2MultipartUpload, 'complete'>;
    export async function save(id: string, parts: R2UploadedPart[]) { const u: Upload = bucket.resumeMultipartUpload('k', id); await u.complete(parts); await bucket.delete('old'); }`],
  'an upload behind an own type, in a helper': ['finish', 'single', `${upload} async function finish(u: Upload, parts: R2UploadedPart[]) { await u.complete(parts); }
    export async function save(id: string, parts: R2UploadedPart[]) { await finish(bucket.resumeMultipartUpload('k', id), parts); }`],
  'an upload behind an own type, from a helper': ['save', 'multi', `${upload} function open(id: string): Upload { return bucket.resumeMultipartUpload('k', id); }
    export async function save(id: string, parts: R2UploadedPart[]) { await open(id).complete(parts); await bucket.delete('old'); }`],
  'an upload that is used here and then handed on': ['save', 'multi', `declare function finish(o: unknown): Promise<void>;
    export async function save(id: string) { const u = bucket.resumeMultipartUpload('k', id); await u.uploadPart(1, ''); await finish({ u }); }`],

  'finding 3: a local function under another name': ['save', 'multi', `${put} const apply = put; await bucket.head('k'); apply(); }`],
  'a local function in an array': ['save', 'multi', `${put} const all: Array<() => void> = []; all.push(put); await bucket.head('k'); all[0](); }`],
  'a local function that a helper keeps': ['save', 'multi', `const kept: Array<() => void> = []; function keep(fn: () => void) { kept.push(fn); } ${put} keep(put); await bucket.head('k'); }`],
  'a local function that a helper runs at once': ['save', 'single', `function now(fn?: () => void) { if (fn) fn(); } ${put} now(put); await bucket.head('k'); }`],
  'a local function that is called on both sides of an await': ['save', 'multi', `export async function save(s: DurableObjectStorage) { const put = (k: string) => s.kv.put(k, 1); put('a'); await bucket.head('k'); put('b'); }`],
  'a local function that is called in a loop with an await': ['save', 'multi', `export async function save(s: DurableObjectStorage, all: string[]) { const put = (k: string) => s.kv.put(k, 1); for (const k of all) { put(k); await bucket.head(k); } }`],
  'a local function that is called in one of two branches': ['save', 'single', `export async function save(yes: boolean) { const put = (k: string) => bucket.put(k, '1'); if (yes) await put('a'); else await put('b'); }`],
  'a local function that is only tested or measured after the await': ['save', 'single', `${put} if (put) put(); await bucket.head('k'); return put.length; }`],

  'finding 4: a named function that prepares the batch': ['save', 'single', `export async function save(ids: string[]) {
      function prep(id: string) { return db.prepare('DELETE FROM a WHERE id = ?').bind(id); } await db.batch(ids.map(prep)); }`],
  'a prepared statement that is kept before it runs': ['save', 'single', `${prep} export async function save() { const one = prep('a'); await db.batch([one, prep('b')]); }`],
  'prepared statements that code we cannot read runs': ['save', 'multi', `declare function run(s: unknown): Promise<void>; ${prep} export async function save() { await run(prep('a')); await run(prep('b')); }`],
  'a batch builder that also writes to R2': ['save', 'multi', `async function store(id: string) { await bucket.put(id, ''); return db.prepare('DELETE FROM a'); }
    export async function save() { await db.batch([await store('a')]); }`],

  'finding 5: an upload that is resumed only when there is none': ['finish', 'single', `export async function finish(id: string, parts: R2UploadedPart[], current?: R2MultipartUpload) {
      const upload = current ?? bucket.resumeMultipartUpload('k', id); await upload.complete(parts); }`],
  'a resumed upload that is assigned later': ['finish', 'single', `export async function finish(id: string, parts: R2UploadedPart[], current?: R2MultipartUpload) {
      let upload = current; if (!upload) upload = bucket.resumeMultipartUpload('k', id); await upload.complete(parts); }`],
  'a resumed upload that nothing uses': ['save', 'single', `export async function save(id: string) { return bucket.resumeMultipartUpload('k', id); }`],

  'finding 6: a transaction under two names': ['update', 'single', `async function update(tx: DurableObjectTransaction) { const same = tx; await tx.put('a', 1); await same.put('b', 2); } ${atomic}`],
  'a transaction that is taken out of an object': ['update', 'single', `async function update(c: { tx: DurableObjectTransaction }) { const { tx } = c; await tx.put('a', 1); await c.tx.put('b', 2); }
    export function save(s: DurableObjectStorage) { return s.transaction((tx) => update({ tx })); }`],
  'a helper that writes through the same transaction': ['update', 'single', `async function one(tx: DurableObjectTransaction) { await tx.put('a', 1); } async function update(tx: DurableObjectTransaction) { await one(tx); await tx.put('b', 2); } ${atomic}`],
  'two transactions': ['save', 'multi', `export async function save(a: { tx: DurableObjectTransaction }, b: { tx: DurableObjectTransaction }) { const { tx } = a; await tx.put('a', 1); await b.tx.put('b', 2); }`],

  // The CodeRabbit review of #163.
  'added SQL text that starts with a comment': ['go', 'single', `export function go(sql: SqlStorage, yes: boolean) { let q = ''; if (yes) q += '-- read\\nSELECT 1'; else q += '-- write\\nDELETE FROM a'; return sql.exec(q); }`],
  'a comment that names a write': ['go', 'none', `export function go(sql: SqlStorage) { return sql.exec('/* update later */ SELECT 1'); }`],
  'a function that is one of two': ['save', 'multi', `${choices} export async function save(yes: boolean) { const go = yes ? none : one; await bucket.delete('z'); await go(); }`],
  'a function that is replaced later': ['save', 'multi', `${choices} export async function save(yes: boolean) { let go = none; if (yes) go = one; await bucket.delete('z'); await Promise.resolve().then(go); }`],
  'only one of two functions runs': ['save', 'single', `export async function save(yes: boolean) { const go = yes ? () => bucket.put('a', '1') : () => bucket.put('b', '1'); await go(); }`],
  'a getter that is read before an await': ['Shape.save', 'single', `${shape} get size() { this.sql.exec('DELETE FROM b'); return 1; }
    async save() { this.sql.exec('DELETE FROM a'); return this.size + (await next()); } }`],
  'a getter that is read after an await': ['Shape.save', 'multi', `${shape} get size() { this.sql.exec('DELETE FROM b'); return 1; }
    async save() { this.sql.exec('DELETE FROM a'); return (await next()) + this.size; } }`],
  'an upload that a handed-on function completes': ['save', 'multi', `async function invoke(fn: () => Promise<void>) { await fn(); }
    export async function save(id: string) { const u = bucket.resumeMultipartUpload('k', id); async function finish() { await u.complete([]); } await invoke(finish); await bucket.delete('old'); }`],
  'a helper that ignores the transaction it receives': ['save', 'multi', `declare const other: DurableObjectTransaction; async function helper(unused: DurableObjectTransaction) { await other.put('b', 1); }
    export async function save(tx: DurableObjectTransaction) { await tx.put('a', 1); await helper(tx); }`],
  'a helper that uses one of two transactions': ['save', 'single', `async function helper(x: DurableObjectTransaction, y: DurableObjectTransaction) { await y.put('b', 1); }
    export async function save(x: DurableObjectTransaction, y: DurableObjectTransaction) { await y.put('a', 1); await helper(x, y); }`],
  'a getter that writes at once and returns a promise': ['Shape.save', 'single', `${shape} get work() { this.sql.exec('DELETE FROM b'); return Promise.resolve(); }
    async save() { this.sql.exec('DELETE FROM a'); await this.work; } }`],
  'a helper that pauses before it writes': ['Shape.save', 'multi', `${shape} async inner() { await next(); this.sql.exec('DELETE FROM b'); } work() { return this.inner(); }
    async save() { this.sql.exec('DELETE FROM a'); await this.work(); } }`],
  'an await between two writes of a module': ['<module>', 'multi', `declare const sql: SqlStorage; export const a = sql.exec('DELETE FROM a'); await bucket.head('k'); sql.exec('DELETE FROM b');`],
  'an await after two writes of a module': ['<module>', 'single', `declare const sql: SqlStorage; sql.exec('DELETE FROM a'); sql.exec('DELETE FROM b'); await bucket.head('k'); export {};`],
};
const verdictFile = (i: number) => `workers/mail-backend/src/synthetic-verdict-${i}.ts`;
const verdictHead = 'declare const db: D1Database; declare const bucket: R2Bucket; declare function build(): string;';
const interrupted = {
  run: `
    export async function run(s: DurableObjectStorage, handlers: (() => void)[] = []) {
      const commit = handlers.reduce((_, handler) => handler, () => s.kv.put("after", 2))
      s.kv.put("before", 1)
      await bucket.head("pause")
      commit()
    }`,
  throughInterface: `
    interface Saver { save(): Promise<void> }
    class Store implements Saver { async save() { await bucket.put('first', '1'); } }
    export async function throughInterface(r: Saver) { await r.save(); await bucket.put('second', '2'); }`,
  reduceThen: `
    export async function reduceThen(ids: string[]) {
      await ids.reduce((p, id) => p.then(async () => { await bucket.delete(id); }), Promise.resolve());
    }`,
  fallThrough: `
    export async function fallThrough(n: number) {
      switch (n) {
        case 2: await bucket.put('first', '1');
        case 3: await db.prepare('DELETE FROM deliveries').run();
      }
    }`,
  recurKv: `
    export async function recurKv(s: DurableObjectStorage, wait: () => Promise<void>, n: number): Promise<void> {
      s.kv.put('a', n);
      await wait();
      if (n) await recurKv(s, wait, n - 1);
    }`,
};

test('#253 interrupted saves require a recovery record, including calls through an interface', () => {
  const rel = 'workers/mail-backend/src/synthetic-interrupted.ts';
  const files = { [rel]: [verdictHead, ...Object.values(interrupted)].join('\n') };
  const single = (stores: DurableWriteEntry['stores']): DurableWriteEntry => ({
    subsystem: 'outbox', stores, multiStep: false, recovery: { kind: 'single_atomic', note: 'one save' }, crashTests: ['crash-delivery-inbound'],
  });
  const inventory: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [`${rel}#run`]: single(['do_sync_kv']),
    [`${rel}#Store.save`]: single(['r2']),
    [`${rel}#throughInterface`]: single(['r2']),
    [`${rel}#reduceThen`]: single(['r2']),
    [`${rel}#fallThrough`]: single(['r2', 'd1']),
    [`${rel}#recurKv`]: single(['do_sync_kv']),
  };
  const { errors } = checkDurableWrites(ROOT, inventory, ALLOWLISTED_GAP_IDS, files);
  for (const name of Object.keys(interrupted)) {
    assert.ok(errors.some((e) => e.includes(`(${name})`) && e.includes('multiStep=false')), name);
    const id = `${rel}#${name}`;
    inventory[id] = {
      ...inventory[id],
      multiStep: true,
      recovery: {
        kind: 'durable_record', table: 'deliveries', column: 'claim_owner', schemaFile: 'workers/mail-backend/migrations',
        note: 'The delivery lease identifies interrupted work.',
      },
    };
  }
  assert.deepEqual(checkDurableWrites(ROOT, inventory, ALLOWLISTED_GAP_IDS, files).errors, []);
});

const overloadedSave = `function save(k: string): Promise<void>; function save(k: number): Promise<void>;
  async function save(k: string | number) { await bucket.put(String(k), '1'); }`;
const storageCases: typeof VERDICTS = {};
for (const [label, setup, change, expected, receiver = 'h.s'] of [
  ['holder destructured from Set', 'const h = { s };', 'const [first] = new Set([h]); first.s = x;', 'multi'],
  ['holder destructured from Map iterator', 'const h = { s };', 'const [first] = new Map([[0, h]]).values(); first.s = x;', 'multi'],
  ['holder destructured from array iterator', 'const h = { s };', 'const [first] = [h].values(); first.s = x;', 'multi'],
  ['copied holder destructured from iterator', 'const h = { s };', 'const [first] = [{ ...h }].values(); first.s = x;', 'single'],
  ['destructuring consumes the next iterator value', 'const h = { s }; const values = [s].values();',
    'h.s = x; const [first] = values; for (const value of values) h.s = value;', 'multi'],
  ['a call captures its first argument before a later increment', 'const h = { s }; let i = 0;',
    'function select(n: number, ignored: number) { if (n === 0) h.s = x; } select(i, i++);', 'multi'],
  ['a later increment does not change the first argument', 'const h = { s }; let i = 0;',
    'function select(n: number, ignored: number) { if (n === 1) h.s = x; } select(i, i++);', 'single'],
  ['sparse literal skips reset', 'const h = { s }; const a = [,];', 'h.s = x; a.forEach(() => { h.s = s; });', 'multi'],
  ['sparse literal skips change', 'const h = { s }; const a = [,];', 'a.forEach(() => { h.s = x; });', 'single'],
  ['sparse map keeps last index', 'const h = { s }; const a = [s, , x];', 'a.map(v => v).forEach((v, i) => { if (i === 2 && v) h.s = v; });', 'multi'],
  ['Array.from callback receiver', 'const h = { s };', 'Array.from([x], function(this: typeof h, v) { this.s = v; }, h);', 'multi'],
  ['forEach callback receiver', 'const h = { s };', '[x].forEach(function(this: typeof h, v) { this.s = v; }, h);', 'multi'],
  ['Map callback receiver', 'const h = { s };', 'new Map([[0, x]]).forEach(function(this: typeof h, v) { this.s = v; }, h);', 'multi'],
  ['Set callback restores via receiver', 'const h = { s };', 'h.s = x; new Set([s]).forEach(function(this: typeof h, v) { this.s = v; }, h);', 'single'],
  ['counter read before postfix', 'const h = { s }; let i = 0;', 'if (i === i++) h.s = x;', 'multi'],
  ['counter read before prefix', 'const h = { s }; let i = 0;', 'h.s = x; if (i === ++i) h.s = s;', 'multi'],
  ['compound shrink', 'const h = { s }; const a = [s];', 'h.s = x; a.length -= 1; a.forEach(v => { h.s = v; });', 'multi'],
  ['compound zero', 'const h = { s }; const a = [s];', 'h.s = x; a.length -= 0; a.forEach(v => { h.s = v; });', 'single'],
  ['subtract from two', 'const h = { s }; const a = [s, s];', 'h.s = x; a.length -= 1; a.forEach(v => { h.s = v; });', 'single'],
  ['increment executes branch', 'const h = { s }; let i = 0;', 'i++; if (i === 1) h.s = x;', 'multi'],
  ['increment skips branch', 'const h = { s }; let i = 0;', 'i++; if (i === 0) h.s = x;', 'single'],
  ['explicit increment', 'const h = { s }; let i = 0;', 'i += 1; if (i === 1) h.s = x;', 'multi'],
  ['fill selects second store', 'const h = { s }; const a = [s];', 'a.fill(x); a.forEach(v => { h.s = v; });', 'multi'],
  ['fill restores first store', 'const h = { s }; const a = [x];', 'h.s = x; a.fill(s).forEach(v => { h.s = v; });', 'single'],
  ['partial fill keeps last', 'const h = { s }; const a = [s, s];', 'a.fill(x, 0, 1); a.forEach(v => { h.s = v; });', 'single'],
  ['fill from negative index', 'const h = { s }; const a = [s, s];', 'a.fill(x, -1); a.forEach(v => { h.s = v; });', 'multi'],
  ['increment before switch', 'const h = { s }; let i = 0;', 'i++; switch (i) { case 1: h.s = x; break; }', 'multi'],
  ['increment before loop break', 'const h = { s }; let i = 0;', 'for (const v of [x, s]) { h.s = v; i++; if (i === 1) break; }', 'multi'],
  ['increment skips loop break', 'const h = { s }; let i = 0;', 'for (const v of [x, s]) { h.s = v; i++; if (i === 0) break; }', 'single'],
  ['optional call skips argument', 'const h = { s }; function get(): {reset(v: DurableObjectStorage): void} | undefined { return undefined; }', 'h.s = x; get()?.reset(h.s = s);', 'multi'],
  ['optional call takes argument', 'const h = { s }; function get() { return { reset(v: DurableObjectStorage) {} }; }', 'h.s = x; get()?.reset(h.s = s);', 'single'],
  ['optional call skips change', 'const h = { s }; function get(): {reset(v: DurableObjectStorage): void} | undefined { return undefined; }', 'get()?.reset(h.s = x);', 'single'],
  ['optional function skips argument', 'const h = { s }; function get(): ((v: DurableObjectStorage) => void) | null { return null; }', 'h.s = x; get()?.(h.s = s);', 'multi'],
  ['generator not started', 'const h = { s }; function* reset() { h.s = s; yield 1; }', 'h.s = x; reset();', 'multi'],
  ['generator started', 'const h = { s }; function* reset() { h.s = s; yield 1; }', 'h.s = x; reset().next();', 'single'],
  ['generator suspended', 'const h = { s }; function* reset() { yield 1; h.s = s; }', 'h.s = x; reset().next();', 'multi'],
  ['generator resumed', 'const h = { s }; function* reset() { yield 1; h.s = s; }', 'h.s = x; const g = reset(); g.next(); g.next();', 'single'],
  ['generator unused change', 'const h = { s }; function* move() { h.s = x; yield 1; }', 'move();', 'single'],
  ['getter read for effect', 'const h = { s }; const holder = { get active() { h.s = x; return 0; } };', 'void holder.active;', 'multi'],
  ['getter restores', 'const h = { s }; const holder = { get active() { h.s = s; return 0; } };', 'h.s = x; void holder.active;', 'single'],
  ['getter unused', 'const h = { s }; const holder = { get active() { h.s = x; return 0; } };', 'void holder;', 'single'],
  ['Array.from callback restores', 'const h = { s };', 'h.s = x; Array.from([s], v => { h.s = v; });', 'single'],
  ['Array.from callback changes', 'const h = { s };', 'Array.from([x], v => { h.s = v; });', 'multi'],
  ['successful Map.delete restores', 'const h = { s }; const a = new Map([[0, x]]);', 'h.s = x; if (a.delete(0)) h.s = s;', 'single'],
  ['failed Map.delete skips restore', 'const h = { s }; const a = new Map([[0, x]]);', 'h.s = x; if (a.delete(1)) h.s = s;', 'multi'],
  ['decrement counter', 'const h = { s }; let i = 2;', '--i; if (i === 1) h.s = x;', 'multi'],
  ['postfix returns old value', 'const h = { s }; let i = 0;', 'if (i++ === 0 && i === 1) h.s = x;', 'multi'],
  ['prefix returns new value', 'const h = { s }; let i = 0;', 'if (++i === 0) h.s = x;', 'single'],
  ['increment property', 'const h = { s }; const box = { i: 0 };', 'box.i++; if (box.i === 1) h.s = x;', 'multi'],
  ['multiply length by zero', 'const h = { s }; const a = [s];', 'h.s = x; a.length *= 0; a.forEach(v => { h.s = v; });', 'multi'],
  ['length expression restores', 'const h = { s }; const a = [s, s];', 'h.s = x; a.length = a.length - 1; a.forEach(v => { h.s = v; });', 'single'],
  ['getter during spread', 'const h = { s }; const holder = { get active() { h.s = x; return 0; } };', 'const copy = { ...holder };', 'multi'],
  ['getter during destructuring', 'const h = { s }; const holder = { get active() { h.s = x; return 0; } };', 'const { active } = holder;', 'multi'],
  ['getter during assignment', 'const h = { s }; const holder = { get active() { h.s = x; return 0; } };', 'Object.assign({}, holder);', 'multi'],
  ['getter on write target', 'const h = { s }; const holder = { get active() { h.s = x; return 0; }, set active(v: number) {} };', 'holder.active = 1;', 'single'],
  ['getter runs once', 'const h = { s }; let count = 0; const holder = { get active() { count++; return 0; } };', 'const v = holder.active; if (count === 1) h.s = x;', 'multi'],
  ['conditional generator yield', 'const h = { s }; function* reset(wait: boolean) { if (wait) yield 1; h.s = s; }', 'h.s = x; reset(true).next();', 'multi'],
  ['skipped generator yield', 'const h = { s }; function* reset(wait: boolean) { if (wait) yield 1; h.s = s; }', 'h.s = x; reset(false).next();', 'single'],
  ['yield in a nested block', 'const h = { s }; function* reset() { { yield 1; h.s = s; } }', 'h.s = x; reset().next();', 'multi'],
  ['resume in nested block', 'const h = { s }; function* reset() { { yield 1; h.s = x; } }', 'const g = reset(); g.next(); g.next();', 'multi'],
  ['generator stores before yielding', 'const h = { s }; function* change() { h.s = x; yield 1; h.s = s; }', 'change().next();', 'multi'],
  ['generator iterated', 'const h = { s }; function* change() { yield x; }', 'for (const v of change()) h.s = v;', 'multi'],
  ['array length extension', 'const h = { s }; const a = [s];', 'h.s = x; a.length += 1; a.length -= 1; a.forEach(v => { h.s = v; });', 'single'],
  ['fill extended array', 'const h = { s }; const a: DurableObjectStorage[] = [];', 'a.length = 2; a.fill(x); a.forEach(v => { h.s = v; });', 'multi'],
  ['fill after delete', 'const h = { s }; const a = [s];', 'delete a[0]; a.fill(x); a.forEach(v => { h.s = v; });', 'multi'],
  ['fill with copyWithin', 'const h = { s }; const a = [x, s];', 'a.copyWithin(1, 0, 1).forEach(v => { h.s = v; });', 'multi'],
  ['optional empty chain', 'const h = { s }; function get(): { nested: { f(v: DurableObjectStorage): void } } | undefined { return undefined; }', 'h.s = x; get()?.nested.f(h.s = s);', 'multi'],
  ['optional computed key', 'const h = { s }; function get(): number[] | undefined { return undefined; }', 'h.s = x; get()?.[(h.s = s, 0)];', 'multi'],
  ['optional missing method', 'const h = { s }; const obj: { reset?: (v: DurableObjectStorage) => void } = {};', 'obj.reset?.(h.s = x);', 'single'],
  ['optional argument result', 'const h = { s }; const obj = { set(v: DurableObjectStorage) { h.s = v; } };', 'obj?.set(x);', 'multi'],
  ['Map.delete twice', 'const h = { s }; const a = new Map([[0, x]]);', 'h.s = x; a.delete(0); if (a.delete(0)) h.s = s;', 'multi'],
  ['Array.from callback over Set', 'const h = { s }; const a = new Set([s]);', 'h.s = x; Array.from(a, v => { h.s = v; });', 'single'],
  ['Array.from callback over empty Set', 'const h = { s }; const a = new Set([s]);', 'h.s = x; a.clear(); Array.from(a, v => { h.s = v; });', 'multi'],
  ['set clear', 'const h = { s }; const pending = new Set([s]);', 'h.s = x; pending.clear(); pending.forEach(v => { h.s = v; });', 'multi'],
  ['unmodified set', 'const h = { s }; const pending = new Set([s]);', 'h.s = x; pending.forEach(v => { h.s = v; });', 'single'],
  ['live map iterator', 'const h = { s }; const pending = new Map([[0, s]]); const saved = pending.values();', 'h.s = x; pending.clear(); for (const v of saved) h.s = v;', 'multi'],
  ['map snapshot', 'const h = { s }; const pending = new Map([[0, s]]); const saved = Array.from(pending.values());', 'h.s = x; pending.clear(); for (const v of saved) h.s = v;', 'single'],
  ['callback deleting next', 'const h = { s }; const pending = [x, s];', 'pending.forEach(v => { h.s = v; pending.pop(); });', 'multi'],
  ['callback iterating copy', 'const h = { s }; const pending = [x, s];', 'pending.slice().forEach(v => { h.s = v; pending.pop(); });', 'single'],
  ['set add', 'const h = { s }; const a = new Set([s]);', 'a.add(x); a.forEach(v => { h.s = v; });', 'multi'],
  ['set add first', 'const h = { s }; const a = new Set<DurableObjectStorage>();', 'a.add(x); a.forEach(v => { h.s = v; });', 'multi'],
  ['set delete', 'const h = { s }; const a = new Set([s]);', 'h.s = x; a.delete(s); a.forEach(v => { h.s = v; });', 'multi'],
  ['set deletes next', 'const h = { s }; const a = new Set([x, s]);', 'a.forEach(v => { h.s = v; a.delete(s); });', 'multi'],
  ['set adds next', 'const h = { s }; const a = new Set([s]);', 'a.forEach(v => { h.s = v; a.add(x); });', 'multi'],
  ['set retains insertion order', 'const h = { s }; const a = new Set([x, s]);', 'a.add(x); a.forEach(v => { h.s = v; });', 'single'],
  ['set alias through add', 'const h = { s }; const a = new Set<typeof h>();', 'a.add(h).forEach(o => { o.s = x; });', 'multi'],
  ['map deletes next', 'const h = { s }; const a = new Map([[0, x], [1, s]]);', 'a.forEach(v => { h.s = v; a.delete(1); });', 'multi'],
  ['map replaces next', 'const h = { s }; const a = new Map([[0, x], [1, s]]);', 'a.forEach(v => { h.s = v; a.set(1, x); });', 'multi'],
  ['map adds next', 'const h = { s }; const a = new Map([[0, s]]);', 'a.forEach(v => { h.s = v; a.set(1, x); });', 'multi'],
  ['map for of value', 'const h = { s }; const a = new Map([[0, h]]);', 'for (const [, o] of a) o.s = x;', 'multi'],
  ['map entries value', 'const h = { s }; const a = new Map([[0, h]]);', 'for (const [, o] of a.entries()) o.s = x;', 'multi'],
  ['map for of key', 'const h = { s }; const a = new Map([[h, 0]]);', 'for (const [o] of a) o.s = x;', 'multi'],
  ['map for of copy', 'const h = { s }; const a = new Map([[0, { ...h }]]);', 'for (const [, o] of a) o.s = x;', 'single'],
  ['map view after clear', 'const h = { s }; const a = new Map([[0, s]]); const it = a.values();', 'h.s = x; a.clear(); Array.from(it).forEach(v => { h.s = v; });', 'multi'],
  ['live array iterator', 'const h = { s }; const a = [s]; const it = a.values();', 'h.s = x; a.pop(); for (const v of it) h.s = v;', 'multi'],
  ['array iterator snapshot', 'const h = { s }; const a = [s]; const snapshot = [...a.values()];', 'h.s = x; a.pop(); for (const v of snapshot) h.s = v;', 'single'],
  ['array truncate', 'const h = { s }; const a = [s];', 'h.s = x; a.length = 0; a.forEach(v => { h.s = v; });', 'multi'],
  ['array truncate during traversal', 'const h = { s }; const a = [x, s];', 'a.forEach(v => { h.s = v; a.length = 1; });', 'multi'],
  ['array delete during traversal', 'const h = { s }; const a = [x, s];', 'a.forEach(v => { h.s = v; delete a[1]; });', 'multi'],
  ['array pop during for of', 'const h = { s }; const a = [x, s];', 'for (const v of a) { h.s = v; a.pop(); }', 'multi'],
  ['array pop during reduce', 'const h = { s }; const a = [x, s];', 'a.reduce((_, v) => { h.s = v; a.pop(); return v; }, s);', 'multi'],
  ['array appended in forEach', 'const h = { s }; const a = [s];', 'a.forEach(v => { h.s = v; a.push(x); });', 'single'],
  ['for of first captured holder', 'const h = { s }; const f: (() => void)[] = []; for (const o of [h, { ...h }]) f.push(() => { o.s = x; });', 'f[0]();', 'multi'],
  ['for of second captured holder', 'const h = { s }; const f: (() => void)[] = []; for (const o of [h, { ...h }]) f.push(() => { o.s = x; });', 'f[1]();', 'single'],
  ['for of first captured store', 'const h = { s }; const f: (() => void)[] = []; for (const v of [x, s]) f.push(() => { h.s = v; });', 'f[0]();', 'multi'],
  ['catch restores on throw', 'const h = { s }; function fail() { throw new Error("failed"); }', 'try { h.s = x; fail(); } catch { h.s = s; }', 'single'],
  ['catch restores on throwing argument', 'const h = { s }; function fail(stop: boolean) { if (stop) throw new Error("failed"); }', 'try { h.s = x; fail(true); } catch { h.s = s; }', 'single'],
  ['catch restores on failed selection', 'const h = { s }; function select(): DurableObjectStorage { throw new Error("failed"); }', 'h.s = x; try { h.s = select(); } catch { h.s = s; }', 'single'],
  ['catch restores on conditional selection', 'const h = { s }; function select(stop: boolean) { if (stop) throw new Error("failed"); return x; }', 'try { h.s = select(true); } catch { h.s = s; }', 'single'],
  ['catch skips reset on successful selection', 'const h = { s }; function select(stop: boolean) { if (stop) throw new Error("failed"); return x; }', 'try { h.s = select(false); } catch { h.s = s; }', 'multi'],
  ['set values after clear', 'const h = { s }; const a = new Set([s]); const it = a.values();', 'h.s = x; a.clear(); [...it].forEach(v => { h.s = v; });', 'multi'],
  ['iterator after next', 'const h = { s }; const it = [s].values();', 'h.s = x; it.next(); for (const v of it) h.s = v;', 'multi'],
  ['partly consumed iterator', 'const h = { s }; const it = [x, s].values();', 'h.s = x; it.next(); for (const v of it) h.s = v;', 'single'],
  ['conditional consumption', 'const h = { s }; const it = [x].values();', 'if (s === x) it.next(); for (const v of it) h.s = v;', 'multi'],
  ['partial destructuring after conditional consumption', 'const h = { s }; const it = [s, x].values();',
    'if (s === x) Array.from(it); const [first] = it; for (const v of it) h.s = v;', 'multi'],
  ['default after conditional iterator exhaustion', 'const h = { s }; const it = [s].values();',
    'if (s === x) Array.from(it); const [first = x] = it; h.s = first;', 'multi'],
  ['default on second read after conditional iterator exhaustion', 'const h = { s }; const it = [x, s].values();',
    'if (s === x) Array.from(it); const [first] = it; const [last = x] = it; h.s = last;', 'multi'],
  ['array iterator binding after conditional removal', 'const h = { s }; const a = [s];',
    'if (Math.random() < 0.5) a.pop(); const [first = x] = a.values(); h.s = first;', 'multi'],
  ['array iterator binding after conditional filtering', 'const h = { s }; const a = [s].filter(() => Math.random() < 0.5);',
    'const [first = x] = a.values(); h.s = first;', 'multi'],
  ['set binding after conditional deletion', 'const h = { s }; const a = new Set([s]);',
    'if (Math.random() < 0.5) a.delete(s); const [first = x] = a; h.s = first;', 'multi'],
  ['map iterator binding after conditional deletion', 'const h = { s }; const a = new Map([[0, s]]);',
    'if (Math.random() < 0.5) a.delete(0); const [first = x] = a.values(); h.s = first;', 'multi'],
  ['same store default after conditional array removal', 'const h = { s }; const a = [s];',
    'if (Math.random() < 0.5) a.pop(); const [first = s] = a.values(); h.s = first;', 'single'],
  ['same store default after conditional array filtering', 'const h = { s }; const a = [s].filter(() => Math.random() < 0.5);',
    'const [first = s] = a.values(); h.s = first;', 'single'],
  ['same store default after conditional set deletion', 'const h = { s }; const a = new Set([s]);',
    'if (Math.random() < 0.5) a.delete(s); const [first = s] = a; h.s = first;', 'single'],
  ['same store default after conditional map deletion', 'const h = { s }; const a = new Map([[0, s]]);',
    'if (Math.random() < 0.5) a.delete(0); const [first = s] = a.values(); h.s = first;', 'single'],
  ['stable first store after conditional tail removal', 'const h = { s }; const a = [s, x];',
    'if (Math.random() < 0.5) a.pop(); const [first = s] = a.values(); h.s = first;', 'single'],
  ['stable first store after conditional set tail deletion', 'const h = { s }; const a = new Set([s, x]);',
    'if (Math.random() < 0.5) a.delete(x); const [first = s] = a; h.s = first;', 'single'],
  ['stable first store after conditional map tail deletion', 'const h = { s }; const a = new Map([[0, s], [1, x]]);',
    'if (Math.random() < 0.5) a.delete(1); const [first = s] = a.values(); h.s = first;', 'single'],
  ['same store default after draining a two-item iterator', 'const h = { s }; const it = [s, x].values();',
    'if (Math.random() < 0.5) Array.from(it); const [first = s] = it; h.s = first;', 'single'],
  ['second iterator binding uses the value before its default', 'const h = { s }; const it = [s, x].values();',
    'const [a] = it; const [b = a] = it; h.s = b;', 'multi'],
  ['second iterator binding keeps the copied holder', 'const h = { s }; const it = [h, { ...h }].values();',
    'const [a] = it; const [b = a] = it; b.s = x;', 'single'],
  ['second iterator binding keeps a copied holder separate from the active store', 'const h = { s }; const it = [h, { ...h }].values();',
    'h.s = x; const [a] = it; const [b = a] = it; b.s = s;', 'multi'],
  ['array assignment before another iterator binding can move to a distinct store', 'const h = { s }; const it = [s, x].values();',
    'let a; [a] = it; const [b = x] = it; h.s = b;', 'multi'],
  ['array assignment can exhaust an iterator before the binding default', 'const h = { s }; const it = [s].values();',
    'let a; [a] = it; const [b = x] = it; h.s = b;', 'multi'],
  ['iterator binding after array assignment keeps a copied holder separate', 'const h = { s }; const it = [h, { ...h }].values();',
    'let a; [a] = it; const [b = { ...h }] = it; b.s = x;', 'single'],
  ['iterator binding after array assignment keeps a copied holder from resetting the active store', 'const h = { s }; const it = [h, { ...h }].values();',
    'h.s = x; let a; [a] = it; const [b = { ...h }] = it; b.s = s;', 'multi'],
  ['unknown prior consumption', 'const h = { s }; const it = [x].values();', 'if (s === x) Array.from(it); for (const v of it) h.s = v;', 'multi'],
  ['set clear through element access', 'const h = { s }; const a = new Set([s]);', 'h.s = x; a["clear"](); a.forEach(v => { h.s = v; });', 'multi'],
  ['set callback by index', 'const h = { s }; const a = new Set([x]);', 'a["forEach"](v => { h.s = v; });', 'multi'],
  ['array iterator after replacement', 'const h = { s }; const a = [s]; const it = a.values();', 'a[0] = x; for (const v of it) h.s = v;', 'multi'],
  ['map entries after clear', 'const h = { s }; const a = new Map([[0, s]]); const it = a.entries();', 'h.s = x; a.clear(); for (const [, v] of it) h.s = v;', 'multi'],
  ['map callback by key', 'const h = { s }; const a = new Map([[0, s]]);', 'h.s = x; a.forEach((v, k) => { if (k === 0) h.s = v; });', 'single'],
  ['array callback by index', 'const h = { s }; const a = [s];', 'h.s = x; a.forEach((v, i) => { if (i === 0) h.s = v; });', 'single'],
  ['array fill empty slot', 'const h = { s }; const a = [s, x, s]; delete a[1];', 'a.forEach((v, i) => { h.s = v; if (i === 0) { a[1] = x; delete a[2]; } });', 'multi'],
  ['array shrink by decrement', 'const h = { s }; const a = [s];', 'h.s = x; a.length--; a.forEach(v => { h.s = v; });', 'multi'],
  ['array shrink via descriptor', 'const h = { s }; const a = [s];', 'h.s = x; Object.defineProperty(a, "length", { value: 0 }); a.forEach(v => { h.s = v; });', 'multi'],
  ['set insertion via helper', 'const h = { s }; const a = new Set([s]); function append(o: typeof a) { o.add(x); }', 'a.forEach(v => { h.s = v; append(a); });', 'multi'],
  ['map entry capture', 'const h = { s }; const f: (() => void)[] = []; for (const [, o] of new Map([[0,h], [1,{ ...h }]])) f.push(() => { o.s = x; });', 'f[0]();', 'multi'],
  ['mutable var in for of', 'const h = { s }; const f: (() => void)[] = []; for (var o of [h, { ...h }]) f.push(() => { o.s = x; });', 'f[0]();', 'single'],
  ['catch after helper in declaration', 'const h = { s }; function fail(): never { throw new Error("failed"); }', 'h.s = x; try { const v = fail(); h.s = v; } catch { h.s = s; }', 'single'],
  ['next after conditional advance', 'const h = { s }; const it = [s, x].values();', 'if (s !== x) it.next(); h.s = it.next().value!;', 'multi'],
  ['next after skipped advance', 'const h = { s }; const it = [x, s].values();', 'if (s === x) it.next(); h.s = it.next().value!;', 'multi'],
  ['next after unconditional advance', 'const h = { s }; const it = [x, s].values();', 'it.next(); h.s = it.next().value!;', 'single'],
  ['async callback defers reset', 'const h = { s }; const a = new Set([s]);', 'h.s = x; a.forEach(async v => { await Promise.resolve(); h.s = v; });', 'multi'],
  ['async callback resets before pause', 'const h = { s }; const a = new Set([s]);', 'h.s = x; a.forEach(async v => { h.s = v; await Promise.resolve(); });', 'single'],
  ['filter skips reset', 'const h = { s };', 'h.s = x; [s].filter(v => v === x).forEach(v => { h.s = v; });', 'multi'],
  ['filter restores original', 'const h = { s };', 'h.s = x; [s].filter(v => v === s).forEach(v => { h.s = v; });', 'single'],
  ['first closure', 'const h = { s }; function make(o: typeof h) { return () => { o.s = x; }; } const first = make(h); const second = make({ ...h });', 'first();', 'multi'],
  ['second closure', 'const h = { s }; function make(o: typeof h) { return () => { o.s = x; }; } const first = make(h); const second = make({ ...h });', 'second();', 'single'],
  ['successful selection skips catch', 'const h = { s };', 'try { h.s = x; } catch { h.s = s; }', 'multi'],
  ['helper skips catch', 'const h = { s }; function move() { try { h.s = x; } catch { h.s = s; } }', 'move();', 'multi'],
  ['branch in try', 'const h = { s }; function move() { try { if (s !== x) h.s = x; } catch { h.s = s; } }', 'move();', 'multi'],
  ['return inside try', 'const h = { s }; function move() { try { h.s = x; return; } catch {} h.s = s; }', 'move();', 'multi'],
  ['finally resets before return', 'const h = { s }; function move() { try { h.s = x; return; } finally { h.s = s; } }', 'move();', 'single'],
  ['catch after throw', 'const h = { s };', 'try { h.s = x; throw 1; } catch { h.s = s; }', 'single'],
  ['array at', 'const h = { s };', '[h].at(0)!.s = x;', 'multi'],
  ['array pop', 'const h = { s };', '[h].pop()!.s = x;', 'multi'],
  ['array slice', 'const h = { s };', '[h].slice()[0].s = x;', 'multi'],
  ['map lookup', 'const h = { s }; const map = new Map([["active", h]]);', 'map.get("active")!.s = x;', 'multi'],
  ['map insertion', 'const h = { s }; const map = new Map<string, typeof h>(); map.set("active", h);', 'map.get("active")!.s = x;', 'multi'],
  ['distinct map entries', 'const h = { s }; const map = new Map([["active", h], ["copy", { ...h }]]);', 'map.get("copy")!.s = x;', 'single'],
  ['array at copy', 'const h = { s };', '[h, { ...h }].at(-1)!.s = x;', 'single'],
  ['array pop copy', 'const h = { s };', '[h, { ...h }].pop()!.s = x;', 'single'],
  ['array slice copy', 'const h = { s };', '[h, { ...h }].slice(1)[0].s = x;', 'single'],
  ['empty filter skips alias change', 'const h = { s };', '[h].filter(() => false).forEach(o => { o.s = x; });', 'single'],
  ['unknown filter result', 'const h = { s };', 'h.s = x; [s].filter(v => v !== s).map(v => v).forEach(v => { h.s = v; });', 'multi'],
  ['empty filtered loop', 'const h = { s };', 'h.s = x; for (const v of [s].filter(() => false)) h.s = v;', 'multi'],
  ['empty filtered spread', 'const h = { s };', 'h.s = x; [...[s].filter(v => v === x)].forEach(v => { h.s = v; });', 'multi'],
  ['empty array after pop', 'const h = { s }; const a = [s];', 'h.s = x; a.pop(); a.forEach(v => { h.s = v; });', 'multi'],
  ['empty slice', 'const h = { s };', 'h.s = x; [s].slice(1).forEach(v => { h.s = v; });', 'multi'],
  ['alias from shift', 'const h = { s };', '[h].shift()!.s = x;', 'multi'],
  ['alias from concat', 'const h = { s }; const a: (typeof h)[] = [];', 'a.concat([h])[0].s = x;', 'multi'],
  ['closure with captured local', 'const h = { s }; function make(o: typeof h) { const alias = o; return () => { alias.s = x; }; } const first = make(h); make({ ...h });', 'first();', 'multi'],
  ['closure over reassigned parameter', 'const h = { s }; function make(o: typeof h) { const fn = () => { o.s = x; }; o = { ...o }; return fn; } const first = make(h);', 'first();', 'single'],
  ['closure through array', 'const h = { s }; const make = (o: typeof h) => () => { o.s = x; }; const changes = [make(h), make({ ...h })];', 'changes[0]();', 'multi'],
  ['filtered element changes index', 'const h = { s }; const a = [{ ...h }, h];', 'a.filter(o => o === h)[0].s = x;', 'multi'],
  ['array iterator via from', 'const h = { s };', 'Array.from([h])[0].s = x;', 'multi'],
  ['array iterator via values', 'const h = { s };', 'for (const obj of [h].values()) obj.s = x;', 'multi'],
  ['set values', 'const h = { s }; const a = new Set([h]);', 'for (const obj of a) obj.s = x;', 'multi'],
  ['values of map', 'const h = { s }; const a = new Map([[0, h]]);', 'for (const obj of a.values()) obj.s = x;', 'multi'],
  ['flat array', 'const h = { s };', '[[h]].flat()[0].s = x;', 'multi'],
  ['reverse changes index', 'const h = { s }; const a = [{ ...h }, h];', 'a.reverse()[0].s = x;', 'multi'],
  ['mutating splice', 'const h = { s }; const a = [h];', 'a.splice(0, 1)[0].s = x;', 'multi'],
  ['unknown index in map', 'const h = { s }; const k = s === x ? 1 : 0; const a = new Map([[0, h], [1, { ...h }]]);', 'a.get(k)!.s = x;', 'multi'],
  ['throw in helper', 'const h = { s }; function stop() { throw 1; }', 'try { h.s = x; stop(); h.s = s; } catch {}', 'multi'],
  ['throw after return', 'const h = { s }; function move() { try { h.s = x; if (s !== x) return; throw 1; } catch { h.s = s; } }', 'move();', 'multi'],
  ['named returned closure', 'const h = { s }; function make(o: typeof h) { function fn() { o.s = x; } return fn; } const first = make(h); make({ ...h });', 'first();', 'multi'],
  ['parameter in nested helper', 'function swap() { s = x; }', 'swap();', 'multi', 's'],
  ['conditional callback on values', 'const h = { s }; const a = [s].filter(v => v === x);', 'h.s = x; Array.from(a).forEach(v => { h.s = v; });', 'multi'],
  ['filter through flatMap', 'const h = { s }; const a = [s].flatMap(v => v === x ? [v] : []);', 'h.s = x; a.forEach(v => { h.s = v; });', 'multi'],
  ['unknown alias through nested array', 'const h = { s }; const a = [{ h }];', 'Array.from(a)[0].h.s = x;', 'multi'],
  ['copy through array from', 'const h = { s };', 'Array.from([{ ...h }])[0].s = x;', 'single'],
  ['read only set', 'const h = { s }; const a = new Set([h]);', 'a.has(h);', 'single'],
  ['array membership read', 'const h = { s }; const a = [h];', 'a.includes(h);', 'single'],
  ['map membership read', 'const h = { s }; const a = new Map([[h, x]]);', 'a.has(h);', 'single'],
  ['filtered reset in copy', 'const h = { s }; const a = [{ ...h }];', 'a.filter(v => v.s === x).forEach(o => { o.s = x; });', 'single'],
  ['different callback activations', 'const h = { s }; const a = [h, { ...h }].map(o => () => { o.s = x; });', 'a[0]();', 'multi'],
  ['second callback activation', 'const h = { s }; const a = [h, { ...h }].map(o => () => { o.s = x; });', 'a[1]();', 'single'],
  ['conditional throw in helper', 'const h = { s }; function stop() { if (x !== s) throw 1; }', 'try { h.s = x; stop(); h.s = s; } catch {}', 'multi'],
  ['map callback', 'const h = { s }; const a = new Map([[0, h]]);', 'a.forEach(v => { v.s = x; });', 'multi'],
  ['map callback on copy', 'const h = { s }; const a = new Map([[0, { ...h }]]);', 'a.forEach(v => { v.s = x; });', 'single'],
  ['collection result alias', 'const h = { s }; const a = [h];', 'a.toReversed()[0].s = x;', 'multi'],
  ['collection result copy', 'const h = { s }; const a = [{ ...h }];', 'a.toReversed()[0].s = x;', 'single'],
  ['empty collection skips callback', 'const h = { s }; const a = new Map([[0, s]]);', 'h.s = x; a.delete(0); a.forEach(v => { h.s = v; });', 'multi'],
  ['alias from reduce', 'const h = { s }; const a = [h];', 'a.reduce((_, o) => o, { ...h }).s = x;', 'multi'],
  ['copy from reduce', 'const h = { s }; const a = [h];', 'a.reduce((_, o) => ({ ...o }), { ...h }).s = x;', 'single'],
  ['unknown order after sort', 'const h = { s }; const a = [{ ...h }, h];', 'a.sort(() => -1)[0].s = x;', 'multi'],
  ['conditional exception in declaration', 'const h = { s }; function stop() { if (x !== s) throw 1; }', 'try { h.s = x; const res = stop(); h.s = s; } catch {}', 'multi'],
  ['conditional map membership', 'const h = { s }; const a = new Map([[0, s]]);', 'h.s = x; if (s !== x) a.delete(0); a.forEach(v => { h.s = v; });', 'multi'],
  ['uncertain callback skips restore', 'const h = { s }; const a = [s].filter(v => v === x);', 'h.s = x; a.forEach(() => { h.s = s; });', 'multi'],
  ['uncertain spread into rest', 'const h = { s }; const a = [s].filter(v => v === x); function reset(...v: DurableObjectStorage[]) { v.forEach(() => { h.s = s; }); }', 'h.s = x; reset(...a);', 'multi'],
  ['optional iteration retains original', 'const h = { s };', '[s].filter(v => v === x).forEach(v => { h.s = v; });', 'single'],
  ['optional iteration keeps copied original', 'const h = { s };', 'for (const v of [s].filter(v => v === x)) h.s = v;', 'single'],
  ['unknown exception skips restore', 'const h = { s };', 'try { h.s = x; JSON.parse("bad"); h.s = s; } catch {}', 'multi'],
  ['unknown exception with finally', 'const h = { s };', 'try { h.s = x; JSON.parse("bad"); } catch {} finally { h.s = s; }', 'single'],
  ['setter through assign', 'const h = { value: s, get s() { return this.value; }, set swap(v: DurableObjectStorage) { this.value = v; } };', 'Object.assign(h, { swap: x });', 'multi'],
  ['setter through reflection', 'const h = { value: s, get s() { return this.value; }, set swap(v: DurableObjectStorage) { this.value = v; } };', "Reflect.set(h, 'swap', x);", 'multi'],
  ['conditional restore', 'const h = { s }; const restore = () => false;', 'h.s = x; if (restore()) h.s = s;', 'multi'],
  ['wrapped callback', 'const h = { s }; const pass = (f: () => void) => f();', 'pass(() => { h.s = x; });', 'multi'],
  ['array callback', 'const h = { s };', '[x].forEach(v => { h.s = v; });', 'multi'],
  ['factory calls', 'function make(s: DurableObjectStorage) { return { s }; } const h = { active: make(s) }; const replacement = make(x);', 'h.active = replacement;', 'multi', 'h.active.s'],
  ['captured original', 'const h = { active: { s } }; const first = h.active;', 'h.active = { s: x };', 'single', 'first.s'],
  ['mutated captured alias', 'const h = { active: { s } }; const first = h.active;', 'Object.assign(first, { s: x });', 'multi', 'h.active.s'],
  ['nested helper return', 'const h = { s }; const box = { h }; function choose(a: typeof box) { return a.h; }', 'Object.assign(choose(box), { s: x });', 'multi'],
  ['retained field after reassignment', 'let value = s; const h = { s: value };', 'value = x;', 'single'],
  ['loop assignment', 'const h = { s };', 'for (h.s of [x]) {}', 'multi'],
  ['callback invoked via call', 'const h = { s }; function invoke(cb: () => void) { cb.call(undefined); }', 'invoke(() => { h.s = x; });', 'multi'],
  ['callback forwarded twice', 'const h = { s }; const apply = (cb: () => void) => cb(); function invoke(cb: () => void) { apply(cb); }', 'invoke(() => { h.s = x; });', 'multi'],
  ['selected helper return', 'const h = { s }, other = { s }; function choose(use: boolean) { return use ? h : other; }', 'Object.assign(choose(true), { s: x });', 'multi'],
  ['alternative helper returns', 'const h = { s }, other = { s }; function choose(use: boolean) { if (use) return h; return other; }', 'Object.assign(choose(true), { s: x });', 'multi'],
  ['helper restoring the same store', 'const h = { s }; function restore() { h.s = s; }', 'restore();', 'single'],
  ['aliased parent before mutation', 'const h = { active: { s } }; const get = () => h; const box = get();', 'box.active = { s: x };', 'multi', 'h.active.s'],
  ['computed update from dynamic key', "const h = { s }; const key: string = 's';", 'Object.assign(h, { [key]: x });', 'multi'],
  ['update built later', 'const h = { s }; const update: Partial<typeof h> = {}; update.s = x;', 'Object.assign(h, update);', 'multi'],
  ['update to another field built later', 'const h = { s, other: s }; const update: Partial<typeof h> = {}; update.other = x;', 'Object.assign(h, update);', 'single'],
  ['nested mutation after parent switch', 'const h = { active: { s } }; const next = { s }; h.active = next;', 'next.s = x;', 'multi', 'h.active.s'],
  ['object returned after an await', 'const h = { s }; async function getHolder() { return h; }', 'Object.assign(await getHolder(), { s: x });', 'multi'],
  ['default receiver', 'const h = { s }; function swap(target = h) { target.s = x; }', 'swap();', 'multi'],
  ['undefined argument', 'const h = { s }; function swap(target = h) { target.s = x; }', 'swap(undefined);', 'multi'],
  ['explicit receiver', 'const h = { s }; function swap(target = h) { target.s = x; }', 'swap(h);', 'multi'],
  ['explicit copy', 'const h = { s }; function swap(target = h) { target.s = x; }', 'swap({ ...h });', 'single'],
  ['destructured parameter', 'const h = { s }; function swap({ target }: {target: typeof h}) { target.s = x; }', 'swap({ target: h });', 'multi'],
  ['destructured default', 'const h = { s }; function swap({ target = h }: {target?: typeof h} = {}) { target.s = x; }', 'swap();', 'multi'],
  ['array index', 'const h = { s }; const items = [h];', 'items[0].s = x;', 'multi'],
  ['array element copy', 'const h = { s }; const items = [{ ...h }];', 'items[0].s = x;', 'single'],
  ['for-of binding', 'const h = { s };', 'for (const item of [h]) item.s = x;', 'multi'],
  ['forEach binding', 'const h = { s };', '[h].forEach(item => { item.s = x; });', 'multi'],
  ['forEach copy', 'const h = { s };', '[{ ...h }].forEach(item => { item.s = x; });', 'single'],
  ['nested alias in spread', 'const h = { s }; const box = { h }; const copy = { ...box };', 'copy.h.s = x;', 'multi'],
  ['skipped reset after return', 'const h = { s }; function move(reset = false) { h.s = x; if (!reset) return; h.s = s; }', 'move();', 'multi'],
  ['taken reset after return', 'const h = { s }; function move(reset = false) { h.s = x; if (!reset) return; h.s = s; }', 'move(true);', 'single'],
  ['conditional function reset', 'const h = { s }; function reset() { h.s = s; }', 'h.s = x; if (s === x) reset();', 'multi'],
  ['conditional arrow reset', 'const h = { s }; const reset = () => { h.s = s; };', 'h.s = x; if (s === x) reset();', 'multi'],
  ['conditional assign reset', 'const h = { s };', 'h.s = x; if (s === x) Object.assign(h, { s });', 'multi'],
  ['short circuit reset', 'const h = { s };', 'h.s = x; s === x && (h.s = s);', 'multi'],
  ['logical assignment reset', 'const h = { s };', 'h.s = x; h.s ||= s;', 'multi'],
  ['nullish reset', 'const h = { s };', 'h.s = x; h.s ??= s;', 'multi'],
  ['ineffective nullish change', 'const h = { s };', 'h.s ??= x;', 'single'],
  ['switch alternatives', 'const h = { s };', 'switch (s === x) { case false: h.s = x; break; default: h.s = s; }', 'multi'],
  ['unreachable switch default', 'const h = { s };', 'switch (1) { case 1: break; default: h.s = x; }', 'single'],
  ['opposite helper calls', 'const h = { s }; function set(v: DurableObjectStorage) { h.s = v; }', 'if (s !== x) set(x); else set(s);', 'multi'],
  ['possible default receiver', 'const h = { s }; function swap(o = h) { o.s = x; }', 'swap(s === x ? { ...h } : undefined);', 'multi'],
  ['array pattern in a helper', 'const h = { s }; function swap([o]: (typeof h)[]) { o.s = x; }', 'swap([h]);', 'multi'],
  ['rest arguments passed to forEach', 'const h = { s }; function swap(...objects: (typeof h)[]) { objects.forEach(o => { o.s = x; }); }', 'swap(h);', 'multi'],
  ['destructuring into an existing variable', 'const h = { s }; let o = { ...h };', '[o] = [h]; o.s = x;', 'multi'],
  ['shallow array spread', 'const h = { s }; const a = [h]; const list = [...a];', 'list[0].s = x;', 'multi'],
  ['shallow copy of a nested holder', 'const h = { s }; const original = { nested: { h } }; const copy = { ...original };', 'copy.nested.h.s = x;', 'multi'],
  ['shadowing a spread field', 'const h = { s }; const original = { h }; const copy = { ...original, h: { ...h } };', 'copy.h.s = x;', 'single'],
  ['conditional nullish restore', 'const h = { s }; const initial = () => s;', 'h.s = x; initial() ?? (h.s = s);', 'multi'],
  ['restore skipped by short circuit', 'const h = { s }; function reset() { h.s = s; }', 'h.s = x; false && reset();', 'multi'],
  ['unconditional restore', 'const h = { s }; function reset() { h.s = s; }', 'h.s = x; reset();', 'single'],
  ['helper that may exit', 'const h = { s }; function move(stop: boolean) { h.s = x; if (stop) return; h.s = s; }', 'move(s !== x);', 'multi'],
  ['skipped reset in a loop', 'const h = { s };', 'for (const v of [x, s]) { h.s = v; if (v !== s) break; }', 'multi'],
  ['skipped reset in a callback', 'const h = { s };', '[x, s].some(v => { h.s = v; return v === x; });', 'multi'],
  ['switch with assignment in a helper', 'const h = { s }; const set = (v: DurableObjectStorage) => { h.s = v; };', 'switch (s === x) { case false: set(x); break; default: set(s); }', 'multi'],
  ['conditional array', 'const h = { s }; const a = s !== x ? [h] : [{ ...h }];', 'a.forEach(o => { o.s = x; });', 'multi'],
  ['conditional copy', 'const h = { s }; const a = s !== x ? [{ ...h }] : [{ ...h }];', 'a.forEach(o => { o.s = x; });', 'single'],
  ['conditional spread', 'const h = { s }; const a = s !== x ? { h } : { h: { ...h } };', '({ ...a }).h.s = x;', 'multi'],
  ['implicit return uses default', 'const h = { s }; function pick() { if (s === x) return { ...h }; } function change(target = h) { target.s = x; }', 'change(pick());', 'multi'],
  ['early return in loop', 'const h = { s }; function change() { h.s = x; for (const o of [x]) { if (o !== s) return; } h.s = s; }', 'change();', 'multi'],
  ['object rest contains alias', 'const h = { s }; const { ...rest } = { h };', 'rest.h.s = x;', 'multi'],
  ['array rest contains alias', 'const h = { s }; const [, ...rest] = [x, h] as const;', 'rest[0].s = x;', 'multi'],
  ['mapping an alias', 'const h = { s }; const a = [h].map(o => o);', 'a[0].s = x;', 'multi'],
  ['mapping a copy', 'const h = { s }; const a = [h].map(o => ({ ...o }));', 'a[0].s = x;', 'single'],
  ['appending an alias', 'const h = { s }; const a: (typeof h)[] = []; a.push(h);', 'for (const o of a) o.s = x;', 'multi'],
  ['appending a copy', 'const h = { s }; const a: (typeof h)[] = []; a.push({ ...h });', 'for (const o of a) o.s = x;', 'single'],
  ['short circuit alias', 'const h = { s }; const a = (s !== x && h) || { ...h };', 'a.s = x;', 'multi'],
  ['nullish alias', 'const h = { s }; const a = (s === x ? { ...h } : undefined) ?? h;', 'a.s = x;', 'multi'],
  ['skipped change on copy', 'const h = { s }; const copy = { ...h }; const a = copy || h;', 'a.s = x;', 'single'],
  ['filtered array', 'const h = { s }; const a = [h].filter(o => o.s !== x);', 'a[0].s = x;', 'multi'],
  ['array search', 'const h = { s }; const a = [h].find(o => o.s !== x)!;', 'a.s = x;', 'multi'],
  ['early return in while', 'const h = { s }; function move() { h.s = x; while (s !== x) return; h.s = s; }', 'move();', 'multi'],
  ['guarded reset in a loop', 'const h = { s };', 'for (const v of [x]) { h.s = v; if (v !== s) continue; h.s = s; }', 'multi'],
  ['conditional callback', 'const h = { s }; const change = s === x ? () => { h.s = s; } : () => { h.s = x; };', 'change();', 'multi'],
  ['callback passed a copy', 'const h = { s }; const a = { ...h }; const change = s !== x ? () => { a.s = x; } : () => { a.s = s; };', 'change();', 'single'],
  ['replaced parent', 'const h = { active: { s } };', 'h.active = { s: x };', 'multi', 'h.active.s'],
  ['stable parent', 'const h = { active: { s } };', '', 'single', 'h.active.s'],
  ['changed intermediate object', 'const h = { route: { active: { s }, standby: { s } } }; const r = h.route;', "Reflect.set(r, 'active', { s: x });", 'multi', 'h.route.active.s'],
  ['unchanged intermediate object', 'const h = { route: { active: { s }, standby: { s } } }; const r = h.route;', "Reflect.set(r, 'standby', { s: x });", 'single', 'h.route.active.s'],
  ['boxed alias', 'const h = { s }; const box = { h };', 'Object.assign(box.h, { s: x });', 'multi'],
  ['boxed copy', 'const h = { s }; const box = { h: { ...h } };', 'Object.assign(box.h, { s: x });', 'single'],
  ['returned holder', 'const h = { s }; function choose() { return h; }', 'Object.assign(choose(), { s: x });', 'multi'],
  ['returned copy', 'const h = { s }; function choose() { return { ...h }; }', 'Object.assign(choose(), { s: x });', 'single'],
  ['setter changing the backing field', 'class Holder { value = s; get s() { return this.value; } set next(v: DurableObjectStorage) { this.value = v; } } const h = new Holder();', 'h.next = x;', 'multi'],
  ['unrelated setter call', 'class Holder { value = s; other = s; get s() { return this.value; } set next(v: DurableObjectStorage) { this.other = v; } } const h = new Holder();', 'h.next = x;', 'single'],
  ['called callback', 'const h = { s }; function invoke(cb: () => void) { cb(); }', 'invoke(() => Object.assign(h, { s: x }));', 'multi'],
  ['ignored callback', 'const h = { s }; function ignore(cb: () => void) {}', 'ignore(() => { h.s = x; });', 'single'],
  ['unused closure', 'const h = { s }; const change = () => { h.s = x; };', '', 'single'],
  ['unchanged holder', 'const h = { s };', '', 'single'],
  ['constant key', "const h = { s }; const key = 's';", 'h[key] = x;', 'multi'],
  ['reflective change', 'const h = { s, other: s };', "Reflect.set(h, 's', x);", 'multi'],
  ['reflective change elsewhere', 'const h = { s, other: s };', "Reflect.set(h, 'other', x);", 'single'],
  ['assigned object', 'const h = { s };', 'Object.assign(h, { s: x });', 'multi'],
  ['typed alias', 'const h = { s }; const a: { s: DurableObjectStorage } = h;', 'a.s = x;', 'multi'],
  ['helper parameter', 'const h = { s }; function swap(o: { s: DurableObjectStorage }) { o.s = x; }', 'swap(h);', 'multi'],
  ['changing getter', 'let first = true; const h = { get s() { const prev = first; first = false; return prev ? s : x; } };', '', 'multi'],
  ['backing field', 'const h = { current: s, get s() { return this.current; } };', 'h.current = x;', 'multi'],
  ['stable getter', 'const h = { current: s, get s() { return this.current; } };', '', 'single'],
  ['unrelated property', 'const h = { s, other: s };', 'Object.assign(h, { other: x });', 'single'],
  ['other holder', 'const h = { s }; const other = { s };', 'other.s = x;', 'single'],
  ['read-only helper', 'const h = { s }; function read(o: { s: DurableObjectStorage }) { return o.s; }', 'read(h);', 'single'],
  ['closed-over alias', 'const h = { s }; const change = () => Object.assign(h, { s: x });', 'change();', 'multi'],
  ['typed getter', 'let count = 0; const h: { s: DurableObjectStorage } = { get s() { return count++ ? x : s; } };', '', 'multi'],
  ['captured method', 'const h = { s }; class Switch { swap() { h.s = x; } }', 'new Switch().swap();', 'multi'],
  ['getter on a class', 'class Holder { value = s; get s() { return this.value; } } const h = new Holder();', 'h.value = x;', 'multi'],
  ['helper forwarding', 'const h = { s }; type H = { s: DurableObjectStorage }; function set(a: H) { a.s = x; } function relay(a: H) { set(a); }', 'relay(h);', 'multi'],
  ['unrelated setter', 'class Holder { s = s; change() { this.s = x; } } const h = new Holder(); const other = new Holder();', 'other.change();', 'single'],
  ['changed object under a stable alias', 'const h = { s }; const alias = h;', 'Object.defineProperty(alias, "s", { value: x });', 'multi'],
  ['alias assigned later', 'const h = { s }; let alias: { s: DurableObjectStorage }; alias = h;', 'alias.s = x;', 'multi'],
  ['getter replaced', 'const h = { get s() { return s; } };', "Object.defineProperty(h, 's', { value: x });", 'multi'],
  ['another instance of one class', 'class Holder { s = s; } const h = new Holder(); const other = new Holder();', 'other.s = x;', 'single'],
  ['a getter backed by a changing getter', 'let n = 0; const h = { get v() { return n++ ? x : s; }, get s() { return this.v; } };', '', 'multi'],
  ['unused method', 'class Holder { s = s; change() { this.s = x; } } const h = new Holder();', '', 'single'],
  ['called method', 'class Holder { s = s; change() { this.s = x; } } const h = new Holder();', 'h.change();', 'multi'],
] as const) {
  const start = `export async function run(s: DurableObjectStorage, x: DurableObjectStorage) { ${setup}`;
  storageCases[`nested transactions with ${label}`] = ['run', expected, `${start}
    await ${receiver}.transaction(async t => {
      await t.put('a', 1);
      ${change}
      await ${receiver}.transaction(async u => { await u.put('b', 2); });
      throw new Error('stop');
    });
  }`];
  storageCases[`alarm and KV with ${label}`] = ['run', expected, `${start}
    void ${receiver}.setAlarm(1); ${change} ${receiver}.kv.put('b', 2);
  }`];
}
for (const [label, order, change, expected] of [
  ['empty assignment runs its default', '',
    'let v = s, a; [a = (v = x)] = [];', 'multi'],
  ['present assignment skips its default', 's',
    'let v = s, a; [a = (v = x)] = [s];', 'single'],
  ['exhausted spread runs its default', 's',
    'const h = { s }; let r; it.next(); [r = (h.s = x)] = [...it]; const v = h.s;', 'multi'],
  ['remaining spread skips its default', 's, s',
    'const h = { s }; let r; it.next(); [r = (h.s = x)] = [...it]; const v = h.s;', 'single'],
  ['default writes to original holder', '',
    'const h = { s }, other = { s }; let dest = h; [dest.s = (dest = other, x)] = it; const v = h.s;', 'multi'],
  ['default leaves replacement holder alone', '',
    'const h = { s }, other = { s }; let dest = h; [dest.s = (dest = other, x)] = it; const v = other.s;', 'single'],
  ['conditional next may select second store', 's, x',
    'if (Math.random() < 0.5) it.next(); const [v = s] = it;', 'multi'],
  ['conditional next keeps identical stores', 's, s',
    'if (Math.random() < 0.5) it.next(); const [v = x] = it;', 'single'],
  ['conditional drain may leave first store', 'x, s',
    'if (Math.random() < 0.5) Array.from(it); const [v = s] = it;', 'multi'],
  ['conditional drain skips the second store', 's, x',
    'let v; if (Math.random() < 0.5) Array.from(it); [v = s] = it;', 'single'],
  ['conditional drain may run assignment default', 's',
    'let v = s, r; if (Math.random() < 0.5) Array.from(it); [r = (v = x)] = it;', 'multi'],
  ['assignment default after conditional drain and definite exhaustion', 's',
    'let v = s, r; if (Math.random() < 0.5) Array.from(it); it.next(); [r = (v = x)] = it;', 'multi'],
  ['assignment default after conditional drain and full traversal', 's, s',
    'let v = s, r; if (Math.random() < 0.5) Array.from(it); Array.from(it); [r = (v = x)] = it;', 'multi'],
  ['conditional drain followed by a loop break can leave the second store', 's, x',
    'if (Math.random() < 0.5) Array.from(it); for (const item of it) break; const [v = s] = it;', 'multi'],
  ['conditional drain followed by a loop break keeps identical stores', 's, s',
    'if (Math.random() < 0.5) Array.from(it); for (const item of it) break; const [v = s] = it;', 'single'],
  ['conditional advance cannot exhaust two items', 's, x',
    'let v = s, r; if (Math.random() < 0.5) it.next(); [r = (v = x)] = it;', 'single'],
  ['partial loop may leave the second store', 's, x',
    'if (Math.random() < 0.5) for (const item of it) { if (Math.random() < 0.5) break; } const [v = s] = it;', 'multi'],
  ['partial loop keeps identical stores', 's, s',
    'if (Math.random() < 0.5) for (const item of it) { if (Math.random() < 0.5) break; } const [v = s] = it;', 'single'],
  ['spread before shift', 's, x', 'const [a] = it; const [v] = [...it, arr.shift()!];', 'multi'],
  ['spread before shift keeps s', 'x, s', 'const [a] = it; const [v] = [...it, arr.shift()!];', 'single'],
  ['assigned spread before shift', 's, x', 'let a, v; [a] = it; [v] = [...it, arr.shift()!];', 'multi'],
  ['assigned spread before shift keeps s', 'x, s', 'let a, v; [a] = it; [v] = [...it, arr.shift()!];', 'single'],
  ['assignment before binding default', 's, x', 'let a; [a] = it; const [v = s] = it;', 'multi'],
  ['assignment before assignment default', 's, x', 'let a, v; [a] = it; [v = s] = it;', 'multi'],
  ['assignment skips default', 'x, s', 'let a, v; [a] = it; [v = x] = it;', 'single'],
  ['assignment takes default on exhaustion', 'x', 'let a, v; [a] = it; [v = s] = it;', 'single'],
  ['conditional assignment leaves cursor uncertain', 's, x', 'let a, v; if (s !== x) [a] = it; [v = s] = it;', 'multi'],
  ['binding after conditional assignment', 's, x', 'let a; if (s !== x) [a] = it; const [v = s] = it;', 'multi'],
  ['spread after conditional assignment', 's, x', 'let a; if (s !== x) [a] = it; const [v] = [...it, arr.shift()!];', 'multi'],
  ['index before later increment', 's, x', 'let i = 0; const v = pick(arr[i], i++);', 'single'],
  ['index before later increment selects x', 'x, s', 'let i = 0; const v = pick(arr[i], i++);', 'multi'],
  ['index after earlier increment', 'x, s', 'let i = 0; function last(n: number, store: DurableObjectStorage) { return store; } const v = last(i++, arr[i]);', 'single'],
  ['captured index in helper', 's, x', 'let i = 0; function at(n: number, ignored: number) { return arr[n]; } const v = at(i, i++);', 'single'],
  ['call captures a function before an argument reassigns it', '',
    'let select = (_: unknown) => x; const v = select(select = () => s);', 'multi'],
  ['call captures a method receiver before an argument reassigns it', '',
    'let target = { s, update(_: unknown) { this.s = x; } }; const first = target, other = { ...target }; target.update(target = other); const v = first.s;', 'multi'],
  ['computed access captures its receiver before evaluating the key', '',
    'let target = [s]; const other = [x]; const v = target[(target = other, 0)];', 'single'],
  ['Object.assign captures a source before a later argument reassigns it', '',
    'const dest = { s }; let from = { s: x }; Object.assign(dest, from, (from = { s }, {})); const v = dest.s;', 'multi'],
  ['unknown index', 's, x', 'let i = s === x ? 0 : 1; const v = pick(arr[i], i++);', 'multi'],
] as const) {
  storageCases[`receiver evaluation order: ${label}`] = ['run', expected, `
    export function run(s: DurableObjectStorage, x: DurableObjectStorage) {
      function pick(first: DurableObjectStorage, ignored: number) { return first; }
      const arr = [${order}], it = arr.values();
      void s.setAlarm(1);
      ${change}
      v.kv.put('b', 2);
    }`];
}
const followUps: typeof VERDICTS = {
  'set of stores deletion is local': ['del', 'none', `
    export function del(s: DurableObjectStorage) { const pending = new Set([s]); pending.delete(s); }`],
  'map of transactions deletion is local': ['del', 'none', `
    export function del(t: DurableObjectTransaction) { const pending = new Map([[0, t]]); pending.delete(0); }`],
  'deleting a bucket reference is local': ['del', 'none', `
    export function del(bucket: R2Bucket) { new Set([bucket]).delete(bucket); }`],
  'deleting through a stored value still counts': ['del', 'multi', `
    export async function del(s: DurableObjectStorage, bucket: R2Bucket) {
      const byName = new Map([['active', s]]);
      await byName.get('active')!.delete('a');
      await bucket.delete('b');
    }`],
  'union with durable delete still counts': ['del', 'multi', `
    export async function del(target: Map<string, DurableObjectStorage> | DurableObjectStorage, bucket: R2Bucket) {
      await target.delete('a');
      await bucket.delete('b');
    }`],
  ...storageCases,
  'argument spread drains an iterator before a write in a later argument': ['run', 'multi', `
    export function run(s: DurableObjectStorage, x: DurableObjectStorage) {
      function ignore(...args: unknown[]) {}
      const it = [s].values();
      let v = s;
      void s.setAlarm(1);
      ignore(...it, ([v = x] = it, v.kv.put('b', 2)));
    }`],
  'argument spread keeps the same store for a write in a later argument': ['run', 'single', `
    export function run(s: DurableObjectStorage, x: DurableObjectStorage) {
      function ignore(...args: unknown[]) {}
      const it = [x].values();
      let v = s;
      void s.setAlarm(1);
      ignore(...it, ([v = s] = it, v.kv.put('b', 2)));
    }`],
  'catch restores after rejected selection': ['run', 'single', `
    export async function run(s: DurableObjectStorage, x: DurableObjectStorage) {
      const h = { s };
      async function select(fail: boolean) { if (fail) throw 1; return x; }
      await h.s.transaction(async t => {
        await t.put('a', 1);
        try { h.s = await select(true); } catch { h.s = s; }
        await h.s.transaction(async u => { await u.put('b', 2); });
      });
    }`],
  'rejected selection pauses between alarm and KV': ['run', 'multi', `
    export async function run(s: DurableObjectStorage, x: DurableObjectStorage) {
      const h = { s };
      async function select(fail: boolean) { if (fail) throw 1; return x; }
      void h.s.setAlarm(1);
      try { h.s = await select(true); } catch { h.s = s; }
      h.s.kv.put('b', 2);
    }`],
  'returned parameter as mutation target': ['run', 'multi', `export function run(h: {s: DurableObjectStorage}, x: DurableObjectStorage) {
    function choose() { return h; }
    void h.s.setAlarm(1); Object.assign(choose(), { s: x }); h.s.kv.delete('k'); }`],
  'stable backing field on this': ['Box.run', 'single', `export class Box {
    constructor(private readonly value: DurableObjectStorage) {} get s() { return this.value; }
    run() { void this.s.setAlarm(1); this.s.kv.delete('k'); } }`],
  'computed interface method': ['run', 'multi', `interface Port { computedWrite(): Promise<void> }
    const key = 'computedWrite'; class Writer implements Port { async [key]() { await bucket.delete('a'); } }
    export async function run(p: Port) { await p.computedWrite(); await bucket.delete('b'); }`],
  'getter supplies interface method': ['run', 'multi', `interface Port { fromGetter(): Promise<void> }
    class Writer implements Port { get fromGetter() { return async () => { await bucket.delete('a'); }; } }
    export async function run(p: Port) { await p.fromGetter(); await bucket.delete('b'); }`],
  'getter returns a named writing function': ['run', 'multi', `interface Port { getterFn(): Promise<void> }
    async function remove() { await bucket.delete('a'); }
    const writer: Port = { get getterFn() { return remove; } };
    export async function run(p: Port) { await p.getterFn(); await bucket.delete('b'); }`],
  'constructor passed through an alias': ['run', 'multi', `interface Port { staticWrite(): Promise<void> }
    class Writer { static async staticWrite() { await bucket.delete('a'); } }
    const alias = Writer; export const port: Port = alias;
    export async function run(p: Port) { await p.staticWrite(); await bucket.delete('b'); }`],
  'a class used only to construct instances': ['run', 'single', `interface Port { instanceRead(): Promise<void> }
    class Reader { static async instanceRead() { await bucket.delete('a'); } async instanceRead() { await bucket.head('a'); } }
    const alias = Reader; export const port: Port = new alias();
    export async function run(p: Port) { await p.instanceRead(); await bucket.delete('b'); }`],
  'the whole holder changed between writes': ['run', 'multi', `export function run(s: DurableObjectStorage, x: DurableObjectStorage) {
    let holder = { s }; void holder.s.setAlarm(1); holder = { s: x }; holder.s.kv.delete('a'); }`],
  'a write after two distinct instances of a field': ['run', 'multi', `class Holder { constructor(public s: DurableObjectStorage) {} }
    export function run(a: Holder, b: Holder) { void a.s.setAlarm(1); b.s.kv.delete('a'); }`],
  'a class passed as the interface value': ['run', 'multi', `interface Saver { saveClass(): Promise<void> }
    class SaverClass { static async saveClass() { await bucket.delete('a'); } }
    export async function run(s: Saver = SaverClass) { await s.saveClass(); await bucket.delete('b'); }`],
  'a field switched by an earlier closure': ['run', 'multi', `export function run(s: DurableObjectStorage, x: DurableObjectStorage) {
    const holder = { s }; const change = () => { holder.s = x; };
    void holder.s.setAlarm(1); change(); holder.s.kv.delete('a'); }`],
  'a reassigned interface method': ['run', 'multi', `interface Saver { rewrite(): Promise<void> }
    const obj: Saver = { async rewrite() {} }; obj.rewrite = async () => { await bucket.delete('a'); };
    export async function run(s: Saver) { await s.rewrite(); await bucket.delete('b'); }`],
  'an incompatible generic constraint': ['run', 'single', `interface Saver<T> { value: T; saveNumber(): Promise<void> }
    class Writer<T extends number> implements Saver<T> { constructor(public value: T) {} async saveNumber() { await bucket.delete('a'); } }
    export async function run(s: Saver<string>) { await s.saveNumber(); await bucket.delete('b'); }`],
  'a write supplied by a spread and then overridden': ['run', 'single', `interface Saver { tag: string; replaced(): Promise<void> }
    const original = { async replaced() { await bucket.delete('a'); } };
    const saver: Saver = { ...original, tag: 'x', async replaced() { await bucket.head('a'); } };
    export async function run(s: Saver) { await s.replaced(); await bucket.delete('b'); }`],
  'a storage assignment before both writes': ['run', 'single', `export function run(s: DurableObjectStorage, x: DurableObjectStorage) {
    const holder = { s }; holder.s = x; void holder.s.setAlarm(1); holder.s.kv.delete('a'); }`],
  'a field assigned by key': ['run', 'multi', `export function run(s: DurableObjectStorage, x: DurableObjectStorage) {
    const holder = { s }; void holder.s.setAlarm(1); holder['s'] = x; holder.s.kv.delete('a'); }`],
  'a transaction returned for later': ['save', 'multi', `export async function save(s: DurableObjectStorage) {
    const next = await s.transaction(async t => { await t.put('a', 1); return () => s.transaction(async t2 => { await t2.put('b', 1); }); });
    await next();
  }`],
  'a transaction assigned for later': ['save', 'multi', `export async function save(s: DurableObjectStorage) {
    let later!: () => Promise<void>;
    await s.transaction(async t => { await t.put('a', 1); later = () => s.transaction(async t2 => { await t2.put('b', 1); }); });
    await later();
  }`],
  'a transaction scheduled by a detached promise': ['save', 'multi', `export async function save(s: DurableObjectStorage) {
    await s.transaction(async t => { await t.put('a', 1); void Promise.resolve().then(() => s.transaction(async t2 => { await t2.put('b', 1); })); });
  }`],
  'a returned inner transaction promise': ['save', 'single', `export async function save(s: DurableObjectStorage) {
    await s.transaction(async t => { await t.put('a', 1); return s.transaction(async t2 => { await t2.put('b', 1); }); });
  }`],
  'an overload returned by a helper': ['run', 'multi', `${overloadedSave}
    function getSaver() { return save; }
    export async function run() { await getSaver()('a'); await bucket.put('b', '2'); }`],
  'an overload in an array': ['run', 'multi', `${overloadedSave}
    const savers = [save]; export async function run() { await savers[0]('a'); await bucket.put('b', '2'); }`],
  'an overloaded method called by key': ['run', 'multi', `class Saver {
    save(k: string): Promise<void>; save(k: number): Promise<void>;
    async save(k: string | number) { await bucket.put(String(k), '1'); }
    } export async function run(s: Saver) { await s['save']('a'); await bucket.put('b', '2'); }`],
  'an indirect read-only overload': ['run', 'single', `${overloadedSave.replace("put(String(k), '1')", "head(String(k))")}
    export async function run() { await [save][0]('a'); await bucket.put('b', '2'); }`],
  'an alarm and KV across a field assignment': ['Box.save', 'multi', `
    export class Box { constructor(private storage: DurableObjectStorage) {}
      async save(other: DurableObjectStorage) { void this.storage.setAlarm(1); this.storage = other; this.storage.kv.put('a', 1); } }`],
  'an alarm and KV across a property assignment': ['save', 'multi', `export function save(s: DurableObjectStorage, other: DurableObjectStorage) {
    const holder = { s }; void holder.s.setAlarm(1); holder.s = other; holder.s.kv.put('a', 1); }`],
  'a transaction on a reassigned property': ['save', 'multi', `export async function save(s: DurableObjectStorage, other: DurableObjectStorage) {
    const holder = { store: s };
    await holder.store.transaction(async t => { await t.put('a', 1); holder.store = other;
      await holder.store.transaction(async inner => { await inner.put('b', 1); }); });
  }`],
  'an alarm and KV across a local reassignment': ['save', 'multi', `export function save(s: DurableObjectStorage, other: DurableObjectStorage) {
    let store = s; void store.setAlarm(1); store = other; store.kv.put('a', 1); }`],
  'a stable storage field': ['Box.save', 'single', `export class Box { constructor(private storage: DurableObjectStorage) {}
    save() { void this.storage.setAlarm(1); this.storage.kv.put('a', 1); } }`],
  'a static writer beside a read-only instance method': ['run', 'single', `
    interface Saver { probeStatic(): Promise<void> }
    class Reader implements Saver { async probeStatic() { await bucket.head('a'); } static async probeStatic() { await bucket.delete('a'); } }
    export async function run(s: Saver) { await s.probeStatic(); await bucket.delete('b'); }`],
  'a direct static writer': ['run', 'multi', `class Writer { static async store() { await bucket.delete('a'); } }
    export async function run() { await Writer.store(); await bucket.delete('b'); }`],
  'a pause only in the terminating branch': ['save', 'single', `export async function save(s: DurableObjectStorage, n: number): Promise<void> {
    if (!n) { await bucket.head('done'); return; }
    s.kv.put('a', n); return save(s, n - 1); }`],
  'a pause between a write and recursion only on exit': ['save', 'single', `export async function save(s: DurableObjectStorage, n: number): Promise<void> {
    s.kv.put('a', n); if (!n) { await bucket.head('done'); return; } return save(s, n - 1); }`],
  'recursive saves in promise continuations': ['save', 'multi', `export function save(s: DurableObjectStorage, n: number): Promise<void> {
    s.kv.put('a', n); return n ? Promise.resolve().then(() => save(s, n - 1)) : Promise.resolve(); }`],
  'an overridden base arrow property': ['run', 'multi', `class Base { arrowSave = async () => {}; }
    class Derived extends Base { override arrowSave = async () => { await bucket.delete('a'); }; }
    export async function run(s: Base) { await s.arrowSave(); await bucket.delete('b'); }`],
  'a spread supplies the writing member': ['run', 'multi', `interface Saver { key: number; spreadSave(): Promise<void> }
    const writes = { async spreadSave() { await bucket.delete('a'); } };
    const saver: Saver = { ...writes, key: 1 };
    export async function run(s: Saver) { await s.spreadSave(); await bucket.delete('b'); }`],
  'a reassigned member supplies the write': ['run', 'multi', `interface Saver { replaceSave(): Promise<void> }
    const saver = { replaceSave: async () => {} };
    saver.replaceSave = async () => { await bucket.delete('a'); };
    export async function run(s: Saver) { await s.replaceSave(); await bucket.delete('b'); }`],
  'a generic implementation of an interface': ['run', 'multi', `interface Saver<T> { value: T; saveValue(): Promise<void> }
    class Writer<T> implements Saver<T> { constructor(public value: T) {} async saveValue() { await bucket.delete('a'); } }
    export async function run(s: Saver<string>) { await s.saveValue(); await bucket.delete('b'); }`],
  ...Object.fromEntries(Object.entries(interrupted).map(([name, source]) => [name, [name, 'multi', source] satisfies [string, Verdict, string]])),
  'a reduce initializer called without a pause': ['run', 'single', interrupted.run.replace('await bucket.head("pause")', '')],
  'a reduceRight initializer called after a pause': ['run', 'multi', interrupted.run.replace('.reduce(', '.reduceRight(')],
  'a read through super and one write in the override': ['Child.persistProbe', 'single', `
    class Base { async persistProbe() { await bucket.head('a'); } }
    export class Child extends Base { override async persistProbe() { await super.persistProbe(); await bucket.delete('b'); } }`],
  'writes in both the base and the override': ['Child.persistBoth', 'multi', `
    class Base { async persistBoth() { await bucket.delete('a'); } }
    export class Child extends Base { override async persistBoth() { await super.persistBoth(); await bucket.delete('b'); } }`],
  'a subclass supplies the interface field and inherits the write': ['run', 'multi', `
    interface Saver { requiredKey: string; save(): Promise<void> }
    class Base { async save() { await bucket.delete('a'); } }
    class Child extends Base implements Saver { requiredKey = 'key'; }
    export async function run(s: Saver) { await s.save(); await bucket.delete('b'); }`],
  'a subclass overrides the inherited write with a read': ['run', 'single', `
    interface Reader { readKey: string; save(): Promise<void> }
    class Base { async save() { await bucket.delete('a'); } }
    class Child extends Base implements Reader { readKey = 'key'; override async save() { await bucket.head('a'); } }
    export async function run(s: Reader) { await s.save(); await bucket.delete('b'); }`],
  'an interface property selects a writing function': ['run', 'multi', `
    interface Saver { key: number; save(): Promise<void> }
    declare const flag: boolean;
    async function noop() {}
    async function remove() { await bucket.delete('a'); }
    const saver: Saver = { key: 1, save: flag ? noop : remove };
    export async function run(s: Saver) { await s.save(); await bucket.delete('b'); }`],
  'an abstract method followed by another write': ['save', 'multi', `abstract class Base { abstract persist(): Promise<void> }
    class Store extends Base { async persist() { await bucket.delete('a'); } }
    export async function save(s: Base) { await s.persist(); await bucket.delete('b'); }`],
  'a concrete base with a writing override': ['save', 'multi', `class Base { async persist() {} }
    class Store extends Base { async persist() { await bucket.delete('a'); } }
    export async function save(s: Base) { await s.persist(); await bucket.delete('b'); }`],
  'a quoted object method through an interface': ['save', 'multi', `interface Saver { saveKey(): Promise<void> }
    const writer: Saver = { async 'saveKey'() { await bucket.delete('a'); } };
    export async function save(s: Saver) { await s.saveKey(); await bucket.delete('b'); }`],
  'a read-only implementation with the same inventory name as a writer': ['save', 'single', `
    interface Reader { kind: 'read'; access(): Promise<void> }
    class Factory {
      reader(): Reader { return { kind: 'read', access: async () => { await bucket.head('a'); } }; }
      writer() { return { kind: 'write', access: async () => { await bucket.delete('a'); } }; }
    }
    export async function save(s: Reader) { await s.access(); await bucket.delete('b'); }`],
  'an object implementing a function property': ['save', 'multi', `interface Saver { persist: () => Promise<void> }
    const writer: Saver = { persist: async () => { await bucket.delete('a'); } };
    export async function save(s: Saver) { await s.persist(); await bucket.delete('b'); }`],
  'alternative implementations of one call': ['save', 'single', `interface Saver { persist(): Promise<void> }
    class A { async persist() { await bucket.delete('a'); } } class B { async persist() { await bucket.delete('b'); } }
    export async function save(s: Saver) { await s.persist(); }`],
  'a different receiver with the same method name': ['save', 'single', `interface Reader { readOnly: true; persist(): Promise<void> }
    class Writer { async persist() { await bucket.delete('a'); } }
    export async function save(s: Reader) { await s.persist(); await bucket.delete('b'); }`],
  'a named reducer with a writing promise chain': ['save', 'multi', `function remove(p: Promise<void>, id: string) {
    return p.then(() => bucket.delete(id)); }
    export function save(ids: string[]) { return ids.reduce(remove, Promise.resolve()); }`],
  'a reduction only runs its initializer once': ['save', 'single', `export async function save(ids: string[]) {
    await ids.reduce(p => p, bucket.delete('init')); }`],
  'a synchronous reduction': ['save', 'single', `export async function save(s: DurableObjectStorage, ids: string[]) {
    ids.reduce((n, id) => { s.kv.put(id, n); return n + 1; }, 0); }`],
  'a reduction with an awaited accumulator': ['save', 'multi', `export async function save(s: DurableObjectStorage, ids: string[]) {
    await ids.reduce(async (p, id) => { await p; s.kv.put(id, 1); }, Promise.resolve()); }`],
  'a switch with a break before default': ['save', 'single', `export async function save(n: number) {
    switch (n) { case 1: await bucket.delete('a'); case 2: break; default: await bucket.delete('b'); } }`],
  'an awaited read before each recursive save': ['save', 'multi', `export async function save(s: DurableObjectStorage, n: number): Promise<void> {
    await bucket.head('a'); s.kv.put('a', n); if (n) await save(s, n - 1); }`],
  'only the base case writes': ['save', 'single', `export async function save(n: number): Promise<void> {
    if (n) return save(n - 1); await bucket.delete('a'); }`],
  'synchronous recursion': ['save', 'single', `export function save(s: DurableObjectStorage, n: number): void {
    s.kv.put('a', n); if (n) save(s, n - 1); }`],
  'synchronous KV arguments of Promise.all': ['save', 'single', `export async function save(s: DurableObjectStorage) {
    await Promise.all([s.kv.put('a', 1), s.kv.put('b', 1)]); }`],
  'synchronous SQL arguments of Promise.all': ['save', 'single', `export async function save(s: DurableObjectStorage) {
    await Promise.all([s.sql.exec('DELETE FROM a'), s.sql.exec('DELETE FROM b')]); }`],
  'a pause between Promise.all arguments': ['save', 'multi', `export async function save(s: DurableObjectStorage) {
    await Promise.all([s.kv.put('a', 1), s.kv.put('b', !!(await bucket.head('b')))]); }`],
  'an alarm beside synchronous KV': ['save', 'single', `export async function save(s: DurableObjectStorage) {
    void s.setAlarm(1); s.kv.put('a', 1); await Promise.resolve(); }`],
  'an alarm on another store': ['save', 'multi', `export async function save(s: DurableObjectStorage, other: DurableObjectStorage) {
    void s.setAlarm(1); other.kv.put('a', 1); }`],
  'an alarm awaited before synchronous KV': ['save', 'multi', `export async function save(s: DurableObjectStorage) {
    await s.setAlarm(1); s.kv.put('a', 1); }`],
  'a nested transaction on one store': ['save', 'single', `export async function save(s: DurableObjectStorage) {
    await s.transaction(async () => { await s.transaction(async t => { await t.put('a', 1); }); await s.put('b', 1); }); }`],
  'a nested transaction on another store': ['save', 'multi', `export async function save(s: DurableObjectStorage, other: DurableObjectStorage) {
    await s.transaction(async () => { await other.transaction(async t => { await t.put('a', 1); }); await s.put('b', 1); }); }`],
  'an external write inside nested transactions': ['save', 'multi', `export async function save(s: DurableObjectStorage) {
    await s.transaction(async () => { await s.transaction(async t => { await t.put('a', 1); await bucket.delete('b'); }); }); }`],
};
const replayFlags = Array.from({ length: 12 }, (_, i) => `f${i}`);
const unrelatedAdvances = `const it = [0].values(); ${replayFlags.map((flag) => `if (${flag}) it.next();`).join(' ')}`;
const replayRegressions = [
  ['generator throw skips the write after consuming it',
    "function* gen() { h.store = x; throw 1; } try { Array.from(flag ? gen() : [s].values()); h.store.kv.put('b', 2); } catch {}", 'single'],
  ['generator exhaustion reaches the write with the changed receiver',
    "function* gen() { h.store = x; } try { Array.from(flag ? gen() : [s].values()); h.store.kv.put('b', 2); } catch {}", 'multi'],
  ['unrelated advances leave the receiver stable',
    `${unrelatedAdvances} s.kv.put('b', 2);`, 'single', replayFlags],
  ['unrelated advances still allow a reassigned receiver',
    `${unrelatedAdvances} if (flag) s = x; s.kv.put('b', 2);`, 'multi', replayFlags],
  ['continue skips an iterator advance',
    "const it = [s, x].values(); for (const _ of [0]) { continue; it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['continue leaves a distinct first item',
    "const it = [x, s].values(); for (const _ of [0]) { continue; it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['labelled continue skips both the inner and outer advances',
    "const it = [s, x].values(); outer: for (const _ of [0]) { for (const _ of [0]) { continue outer; } it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['labelled continue preserves the cursor on the distinct item',
    "const it = [s, x].values(); outer: for (const _ of [0]) { for (const _ of [0]) { it.next(); continue outer; } it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['boolean comparisons advance together',
    "const it = [s, x].values(); if (flag === true) it.next(); if (flag === true) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a changed boolean comparison can expose the distinct item',
    "const it = [s, x].values(); if (flag === true) it.next(); flag = !flag; if (flag === true) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['negated boolean aliases retain the original value across reassignment',
    "const it = [s, x].values(); const skip = !flag; if (flag === true) it.next(); flag = false; if (false === skip) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a changed negated alias can expose the distinct item',
    "const it = [s, x].values(); let skip = !flag; if (flag === true) it.next(); skip = !skip; if (false === skip) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['conditional parameter default consumes only the unshortened array',
    "const a = [s, x], it = a.values(); if (flag) a.pop(); function pick(v = (it.next(), it.next(), s)) {} pick(flag ? s : undefined); const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['conditional parameter default can leave a distinct binding fallback',
    "const a = [s, x], it = a.values(); if (flag) a.pop(); function pick(v = (it.next(), it.next(), s)) {} pick(flag ? s : undefined); const [v = x] = it; v.kv.put('b', 2);", 'multi'],
] as const;

const iteratorReviewCases = [
  ...replayRegressions,
  ['an outer block break skips the following advance',
    "const it = [s, s, x].values(); label: { for (const _ of it) break label; it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a local break reaches the following advance',
    "const it = [s, s, x].values(); label: { for (const _ of it) break; it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['a loop throw skips the guarded advance',
    "const it = [s, s, x].values(); try { for (const _ of it) { if (flag) break; else throw 0; } if (!flag) it.next(); } catch {} const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a loop break reaches the guarded advance',
    "const it = [s, s, x].values(); try { for (const _ of it) { if (flag) break; else throw 0; } if (flag) it.next(); } catch {} const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['a literal spread can drain the original iterator before replay',
    "const it = [s].values(); const a = flag ? it : [s, x].values(); const b = [...a]; const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['a literal spread can drain either iterator with the same default',
    "const it = [s].values(); const a = flag ? it : [s, x].values(); const b = [...a]; const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a conditional spread can exhaust an iterator through an alias',
    "const it = [s].values(); const a = flag ? it : [s].values(); const b = [...a]; const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['an unreachable conditional spread leaves the original iterator open',
    "const it = [s].values(); const a = flag ? it : [s].values(); if (false) void [...a]; const [v = x] = it; v.kv.put('b', 2);", 'single'],
  ['a discarded literal spread can exhaust the selected iterator',
    "const it = [s].values(); void [...(flag ? it : [s].values())]; const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['a discarded literal spread can select the fresh iterator only',
    "const it = [s].values(); void [...(false ? it : [s].values())]; const [v = x] = it; v.kv.put('b', 2);", 'single'],
  ['an enclosing label bypasses the rest of the block',
    "const it = [s, s, x].values(); outer: { for (const _ of it) break outer; it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['an enclosing label can leave a distinct value available',
    "const it = [s, x, s].values(); outer: { for (const _ of it) break outer; it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['a catch advances from the throw cursor',
    "const a = [s, s, x].values(); try { for (const _ of a) { if (flag) { a.next(); throw 1; } break; } } catch { a.next(); } const [v = s] = a; v.kv.put('b', 2);", 'single'],
  ['a catch can advance to a distinct value from the throw cursor',
    "const a = [s, s, s, x].values(); try { for (const _ of a) { if (flag) { a.next(); throw 1; } break; } } catch { a.next(); } const [v = s] = a; v.kv.put('b', 2);", 'multi'],
  ['a throw after a conditional break skips the second advance',
    "const it = [s, s, x].values(); try { for (const _ of it) { if (flag) break; throw 1; } if (!flag) it.next(); } catch {} const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a guard selects the throw cursor after the catch',
    "const it = [s, s, x].values(); try { for (const _ of it) { if (flag) break; it.next(); throw 1; } } catch {} if (flag) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['a guard can advance the shorter path to the same cursor',
    "const it = [s, s, s, x].values(); try { for (const _ of it) { if (flag) break; it.next(); throw 1; } } catch {} if (flag) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a conditional holder can expose the original iterator to a literal spread',
    "const it = [s].values(); const fresh = [s].values(); const a = flag ? { it } : { it: fresh }; void [...a.it]; const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['a conditional holder can expose either iterator with the same default',
    "const it = [s].values(); const fresh = [s].values(); const a = flag ? { it } : { it: fresh }; void [...a.it]; const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a literal spread through a holder can leave an empty snapshot',
    "const it = [s].values(), fresh = [].values(); const a = flag ? { it } : { it: fresh }; const snapshot = [...a.it]; const [v = x] = snapshot.values(); v.kv.put('b', 2);", 'multi'],
  ['an empty snapshot through a holder can use the alarm store',
    "const it = [s].values(), fresh = [].values(); const a = flag ? { it } : { it: fresh }; const snapshot = [...a.it]; const [v = s] = snapshot.values(); v.kv.put('b', 2);", 'single'],
  ['a literal spread keeps the cursor after next and drains the selected iterator',
    "const it = [x, s].values(); it.next(); const alias = flag ? it : [s].values(); const snapshot = [...alias]; const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['a labeled break from an inner loop resumes after its target loop',
    "const it = [s, s, x].values(); outer: for (const _ of [0]) { for (const _ of it) break outer; it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a catch is unreachable after a local break with no throw',
    "const it = [s, s, x].values(); try { for (const _ of it) break; } catch { it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['an aliased guard selects the throw cursor after the catch',
    "const it = [s, s, x].values(); const skip = flag; try { for (const _ of it) { if (skip) break; it.next(); throw 1; } } catch {} if ((!flag)) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['an aliased guard can read a distinct value on the throwing path',
    "const it = [s, s, x, x].values(); const skip = flag; try { for (const _ of it) { if (skip) break; it.next(); throw 1; } } catch {} if ((!flag)) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['argument spread can select the iterator for a different store',
    "const it = flag ? [s].values() : [x].values(); function pick(v = s, ...rest) { return v; } pick(...it).kv.put('b', 2);", 'multi'],
  ['argument spread selects the same store from either iterator',
    "const it = flag ? [s].values() : [s, x].values(); function pick(v = x, ...rest) { return v; } pick(...it).kv.put('b', 2);", 'single'],
  ['argument spread omits the unreachable iterator',
    "const it = true ? [s].values() : [x].values(); function pick(v = x, ...rest) { return v; } pick(...it).kv.put('b', 2);", 'single'],
  ['two advances in one branch skip the middle store',
    "const it = [s, x, s].values(); if (flag) { it.next(); it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['two advances through an alias can reach a different third store',
    "const it = [s, s, x].values(); const alias = it; if (flag) { it.next(); alias.next(); } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['two unreachable advances leave the first store',
    "const it = [s, s, x].values(); if (false) { it.next(); it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['an advance after a drain in the same branch stays exhausted',
    "const it = [s, x].values(); if (flag) { Array.from(it); it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['an advance after a drain can leave a different default store',
    "const it = [s, s].values(); if (flag) { Array.from(it); it.next(); } const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['an unreachable drain and advance leave the default unused',
    "const it = [s, x].values(); if (false) { Array.from(it); it.next(); } const [v = x] = it; v.kv.put('b', 2);", 'single'],
  ['explicit generator return discards the next yield',
    "function* stores() { yield s; yield x; } const it = stores(); it.next(); it.return(undefined); const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['explicit generator return can expose a different default store',
    "function* stores() { yield s; yield s; } const it = stores(); it.next(); it.return(undefined); const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['an unreachable generator return leaves the next yield available',
    "function* stores() { yield s; yield x; } const it = stores(); it.next(); if (false) it.return(undefined); const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['for-of break can expose a different generator default',
    "function* stores() { yield s; yield s; } const it = stores(); for (const _ of it) break; const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['for-of break discards a different generator yield',
    "function* stores() { yield s; yield x; } const it = stores(); for (const _ of it) break; const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['for-of throw can expose a different generator default',
    "function* stores() { yield s; yield s; } const it = stores(); try { for (const _ of it) throw 1; } catch {} const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['for-of throw discards a different generator yield',
    "function* stores() { yield s; yield x; } const it = stores(); try { for (const _ of it) throw 1; } catch {} const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['for-of break leaves the array iterator open',
    "const it = [s, s].values(); for (const _ of it) break; const [v = x] = it; v.kv.put('b', 2);", 'single'],
  ['for-of throw leaves the array iterator open',
    "const it = [s, x].values(); try { for (const _ of it) throw 1; } catch {} const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['a skipped for-of leaves the generator untouched',
    "function* stores() { yield s; yield x; } const it = stores(); if (false) { for (const _ of it) break; } const [v = x] = it; v.kv.put('b', 2);", 'single'],
  ['a conditional for-of can expose a different generator default',
    "function* stores() { yield s; yield s; } const it = stores(); if (flag) { for (const _ of it) break; } const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['a conditional break cannot leave a later generator yield available',
    "function* stores() { yield s; yield x; } const it = stores(); for (const _ of it) { if (flag) break; } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['for-of break stops the generator from either starting cursor',
    "function* stores() { yield s; yield s; h.store = x; yield x; } const it = stores(); if (flag) it.next(); for (const _ of it) break; h.store.kv.put('b', 2);", 'single'],
  ['an array spread can be empty after a conditional advance',
    "const it = [s].values(); if (flag) it.next(); const [v = x] = [...it]; v.kv.put('b', 2);", 'multi'],
  ['an empty array spread can default to the alarm store',
    "const it = [s].values(); if (flag) it.next(); const [v = s] = [...it]; v.kv.put('b', 2);", 'single'],
  ['re-iterating a conditional spread keeps the first store or the default',
    "const it = [s, x].values(); if (flag) Array.from(it); const a = [...it]; const [v = s] = a.values(); v.kv.put('b', 2);", 'single'],
  ['re-iterating a conditional spread can reach a different first store',
    "const it = [x, s].values(); if (flag) Array.from(it); const a = [...it]; const [v = s] = a.values(); v.kv.put('b', 2);", 'multi'],
  ['re-iterating a conditional spread can use a different default store',
    "const it = [s, s].values(); if (flag) Array.from(it); const a = [...it]; const [v = x] = a.values(); v.kv.put('b', 2);", 'multi'],
  ['re-iterating a conditional spread can reach the following array element',
    "const it = [s, s].values(); if (flag) Array.from(it); const a = [...it, x]; const [v = s] = a.values(); v.kv.put('b', 2);", 'multi'],
  ['a break in both branches leaves the second array entry at the alarm store',
    "const it = [s, s, x].values(); for (const _ of it) { if (flag) break; else break; } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a break in both branches can leave a different second array entry',
    "const it = [s, x, x].values(); for (const _ of it) { if (flag) break; else break; } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['a break or throw leaves the second array entry at the alarm store',
    "const it = [s, s, x].values(); try { for (const _ of it) { if (flag) break; else throw 1; } } catch {} const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a break or throw can leave a different second array entry',
    "const it = [s, x, s].values(); try { for (const _ of it) { if (flag) break; else throw 1; } } catch {} const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['labeled breaks targeting the loop leave the second array entry at the alarm store',
    "const it = [s, s, x].values(); loop: for (const _ of it) { if (flag) break loop; else break loop; } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['labeled breaks targeting the loop can leave a different second array entry',
    "const it = [s, x, s].values(); loop: for (const _ of it) { if (flag) break loop; else break loop; } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['a final break after conditional breaks leaves the second array entry at the alarm store',
    "const it = [s, s, s, x].values(); for (const _ of it) { if (flag) break; if (other) break; break; } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['a final break after conditional breaks can leave a different second array entry',
    "const it = [s, x, s, x].values(); for (const _ of it) { if (flag) break; if (other) break; break; } const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['an array spread drains the iterator before a later element writes',
    "const it = [s].values(); let v = s; void [...it, ([v = x] = it, v.kv.put('b', 2))];", 'multi'],
  ['an array spread lets a later element default to the alarm store',
    "const it = [x].values(); let v = s; void [...it, ([v = s] = it, v.kv.put('b', 2))];", 'single'],
  ['a short-circuited array spread leaves the value for the later write',
    "const it = [s].values(); let v = s; void (false && [...it]); [v = x] = it; v.kv.put('b', 2);", 'single'],
  ['a throwing assignment default skips a later store change',
    "function fail() { throw Error('stop'); } try { let ignored; [ignored = fail(), h.store] = [undefined, x]; } catch {} h.store.kv.put('b', 2);", 'single'],
  ['a present assignment value skips the throwing default and permits the store change',
    "function fail() { throw Error('stop'); } try { let ignored; [ignored = fail(), h.store] = [s, x]; } catch {} h.store.kv.put('b', 2);", 'multi'],
  ['exclusive iterator branches both consume the first value',
    "const it = [x, s].values(); if (flag) it.next(); else Array.from(it); const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['exclusive iterator branches also consume the first value with the drain first',
    "const it = [x, s].values(); if (flag) { Array.from(it); } else { it.next(); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['the exclusive next branch can still expose a distinct second value',
    "const it = [s, x].values(); if (flag) it.next(); else Array.from(it); const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['an iterator branch can leave the first value untouched',
    "const it = [x, s].values(); if (flag) it.next(); const [v = s] = it; v.kv.put('b', 2);", 'multi'],
  ['the drained iterator branch can use a distinct default',
    "const it = [s, s].values(); if (flag) it.next(); else Array.from(it); const [v = x] = it; v.kv.put('b', 2);", 'multi'],
  ['generator binding uses the yielded store',
    "function* values() { yield s; } const [v = x] = values(); v.kv.put('b', 2);", 'single'],
  ['generator assignment starts the body',
    "function* values() { h.store = x; yield s; } let first; [first] = values(); h.store.kv.put('b', 2);", 'multi'],
  ['generator rest follows the elision',
    "function* values() { yield x; yield s; } const [, ...rest] = values(); rest[0].kv.put('b', 2);", 'single'],
  ['a partial binding closes the generator before another next',
    "function* values() { yield s; h.store = x; yield x; } const it = values(); const [first] = it; it.next(); h.store.kv.put('b', 2);", 'single'],
  ['a conditional binding leaves the generator untouched or closed',
    "function* values() { yield s; yield x; } const it = values(); if (flag) { const [first] = it; } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['computed target changes the array before the iterator advances',
    "const a = [s], it = a.values(); [h[(a[0] = x, 'store')]] = it; h.store.kv.put('b', 2);", 'multi'],
  ['uncertain array iterator can run an assignment default',
    "const a = [s]; if (flag) a.pop(); let first; [first = (h.store = x)] = a.values(); h.store.kv.put('b', 2);", 'multi'],
  ['one alternative backing array can be empty',
    "const a = flag ? [s] : []; let first; [first = (h.store = x)] = a.values(); h.store.kv.put('b', 2);", 'multi'],
  ['conditional Map deletion can expose a later value',
    "const a = new Map([[0, s], [1, x]]); if (flag) a.delete(0); const [v = s] = a.values(); v.kv.put('b', 2);", 'multi'],
  ['conditional Map tail deletion leaves the first value present',
    "const a = new Map([[0, s], [1, x]]); if (flag) a.delete(1); let first; [first = (h.store = x)] = a.values(); h.store.kv.put('b', 2);", 'single'],
  ['a throwing target skips the generator advance',
    "function fail() { throw 1; } function* values() { h.store = x; yield s; } try { [h[fail()]] = values(); } catch {} h.store.kv.put('b', 2);", 'single'],
  ['a throwing target receiver skips a later assignment',
    "function fail() { throw 1; } try { [fail().store, h.store] = [x, x]; } catch {} h.store.kv.put('b', 2);", 'single'],
  ['a throwing setter skips a later reset',
    "const target = { set first(value) { throw 1; } }; h.store = x; try { [target.first, h.store] = [s, s]; } catch {} h.store.kv.put('b', 2);", 'multi'],
  ['a throwing assignment default skips a later reset',
    "function fail() { throw 1; } h.store = x; try { let first; [first = fail(), h.store] = [undefined, s]; } catch {} h.store.kv.put('b', 2);", 'multi'],
  ['a throw in an assignment default condition skips a later reset',
    "function fail() { throw 1; } h.store = x; try { let first; [first = (fail() ? x : s), h.store] = [undefined, s]; } catch {} h.store.kv.put('b', 2);", 'multi'],
  ['a throw on the evaluated side of a logical assignment default skips a later reset',
    "function fail() { throw 1; } h.store = x; try { let first; [first = (true && fail()), h.store] = [undefined, s]; } catch {} h.store.kv.put('b', 2);", 'multi'],
  ['a short-circuited throw in a default leaves the later reset reachable',
    "function fail() { throw 1; } h.store = x; try { let first; [first = (false && fail()), h.store] = [undefined, s]; } catch {} h.store.kv.put('b', 2);", 'single'],
  ['a possibly throwing assignment default can skip a later reset',
    "function fail() { throw 1; } const a = [s]; if (flag) a.pop(); h.store = x; try { let first; [first = fail(), h.store = s] = a.values(); } catch {} h.store.kv.put('b', 2);", 'multi'],
  ['a present binding value skips a throwing default',
    "function fail() { h.store = x; throw 1; } try { const [first = fail()] = [s]; } catch {} h.store.kv.put('b', 2);", 'single'],
  ['the binding RHS runs before a throwing default',
    "function fail() { throw 1; } function input() { h.store = x; return []; } try { const [first = fail(), second = (h.store = s)] = input(); } catch {} h.store.kv.put('b', 2);", 'multi'],
  ['a write inside a binding default uses the store selected by the RHS',
    "const [first = h.store.kv.put('b', 2)] = (h.store = x, []);", 'multi'],
  ['argument spread after a possible pop can use its parameter default',
    "const stores = [s]; if (flag) stores.pop(); function pick(store = x, ...rest) { return store; } pick(...stores.values()).kv.put('b', 2);", 'multi'],
  ['argument spread after a possible pop can default to the alarm store',
    "const stores = [s]; if (flag) stores.pop(); function pick(store = s, ...rest) { return store; } pick(...stores.values()).kv.put('b', 2);", 'single'],
  ['argument spread after a possible pop keeps a known first value',
    "const stores = [s, x]; if (flag) stores.pop(); function pick(store = x) { return store; } pick(...stores.values()).kv.put('b', 2);", 'single'],
  ['argument spread after a possible pop can shift a following argument',
    "const stores = [s, s]; if (flag) stores.pop(); function pick(first, second = s) { return second; } pick(...stores.values(), x).kv.put('b', 2);", 'multi'],
  ['argument spread after Map deletion can use its parameter default',
    "const stores = new Map([[0, s]]); if (flag) stores.delete(0); function pick(store = x) { return store; } pick(...stores.values()).kv.put('b', 2);", 'multi'],
  ['argument spread after Map deletion can shift a later value to the front',
    "const stores = new Map([[0, s], [1, x]]); if (flag) stores.delete(0); function pick(store = s) { return store; } pick(...stores.values()).kv.put('b', 2);", 'multi'],
  ['argument spread after Map deletion keeps a known first value',
    "const stores = new Map([[0, s], [1, x]]); if (flag) stores.delete(1); function pick(store = x) { return store; } pick(...stores.values()).kv.put('b', 2);", 'single'],
  ['argument spread after Set deletion can use its parameter default',
    "const stores = new Set([s]); if (flag) stores.delete(s); function pick(store = x) { return store; } pick(...stores.values()).kv.put('b', 2);", 'multi'],
  ['argument spread after Set deletion can default to the alarm store',
    "const stores = new Set([s]); if (flag) stores.delete(s); function pick(store = s) { return store; } pick(...stores.values()).kv.put('b', 2);", 'single'],
  ['argument spread after a partial generator binding can use its parameter default',
    "function* values() { yield s; yield x; } const it = values(); if (flag) { const [first] = it; } function pick(store = x) { return store; } pick(...it).kv.put('b', 2);", 'multi'],
  ['argument spread after a partial generator binding can default to the alarm store',
    "function* values() { yield s; yield x; } const it = values(); if (flag) { const [first] = it; } function pick(store = s) { return store; } pick(...it).kv.put('b', 2);", 'single'],
  ['argument spread of an open generator skips the parameter default',
    "function* values() { yield s; yield x; } function pick(store = x) { return store; } pick(...values()).kv.put('b', 2);", 'single'],
  ['nested iterator branches can leave the first value untouched',
    "const it = [x, s].values(); if (flag) { if (other) it.next(); else Array.from(it); } function pick(store = s) { return store; } pick(...it).kv.put('b', 2);", 'multi'],
  ['nested iterator branches can expose the second value before a drain',
    "const it = [s, x].values(); if (flag) { if (other) Array.from(it); else it.next(); } function pick(store = s) { return store; } pick(...it).kv.put('b', 2);", 'multi'],
] as const;

test('#294 iterator fixtures match native JavaScript', () => {
  for (const [name, body, expected, extra = []] of iteratorReviewCases) {
    const flags = ['flag', 'other', ...extra];
    const run = new Function('s', 'x', 'h', ...flags, `void s.setAlarm(1); ${body}`);
    let multipleStores = false;
    for (let mask = 0; mask < 2 ** flags.length; mask++) {
      const stores = new Set<string>();
      const s = { setAlarm: () => stores.add('s'), kv: { put: () => stores.add('s') } };
      const x = { kv: { put: () => stores.add('x') } };
      run(s, x, { store: s }, ...flags.map((_, i) => Boolean(mask & (1 << i))));
      multipleStores ||= stores.size > 1;
    }
    assert.equal(multipleStores ? 'multi' : 'single', expected, name);
  }
});

const iteratorConversionCases = [
  ['override via binding default', "const it = [1].values(); it.next = () => ({done:true,value:undefined}); const [v = x.kv.put('b',2)] = it;"],
  ['override via assignment default', "const it = [1].values(); it.next = () => ({done:true,value:undefined}); let v; [v = x.kv.put('b',2)] = it;"],
  ['override via spread', "const it = [1].values(); it.next = () => ({done:true,value:undefined}); if ([...it].values().next().done) x.kv.put('b',2);"],
  ['override via Array.from', "const it = [1].values(); it.next = () => ({done:true,value:undefined}); if (!Array.from(it).length) x.kv.put('b',2);"],
  ['opaque Map', "const input: [number, number][] = Reflect.get({a:[[0,1]]},'a'); if (!new Map(input).values().next().done) x.kv.put('b',2);"],
  ['opaque array destructuring rest', "const it = [...Reflect.get({a:[1]},'a')].values(); const [...rest] = it; if (!rest.values().next().done) x.kv.put('b',2);"],
  ['array iterator overridden through computed property', "const it = [1].values(); const k: 'next' = 'next'; it[k] = () => ({done:true,value:undefined}); const [v = x.kv.put('b',2)] = it;"],
  ['opaque Set construction', "const input: number[]=Reflect.get({a:[1]},'a'); if (!new Set(input).values().next().done) x.kv.put('b',2);"],
  ['aliased overridden next in spread', "const it=[1].values(), alias=it; alias.next=()=>({done:true,value:undefined}); if ([...it].values().next().done) x.kv.put('b',2);"],
  ['opaque snapshot mapped before checking done', "const input:number[]=Reflect.get({a:[1]},'a'); if (![...input].map(v=>v).values().next().done) x.kv.put('b',2);"],
  ['opaque snapshot mapped with known prefix before checking done', "const input:number[]=Reflect.get({a:[1]},'a'); const it=[0,...input].map(v=>v).values(); it.next(); if (!it.next().done) x.kv.put('b',2);"],
  ['opaque snapshot Array.from before checking done', "const input:number[]=Reflect.get({a:[1]},'a'); if (!Array.from([...input]).values().next().done) x.kv.put('b',2);"],
  ['early generator close reaches a finally guarded distinct write', "function* gen(){try { yield 1; } finally { yield 2; }} const it=gen(); it.next(); if (!it.return(undefined).done) x.kv.put('b',2);"],
  ['generator for-of close can suspend in finally', "function* gen(){try { yield 1; } finally { yield 2; yield 3; }} const it=gen(); for (const _ of it) break; if (!it.next().done) x.kv.put('b',2);"],
  ['generator array binding close can suspend in finally', "function* gen(){try { yield 1; } finally { yield 2; yield 3; }} const it=gen(); const [v]=it; if (!it.next().done) x.kv.put('b',2);"],
  ['generator close can suspend at an unmodeled yield', "function* gen() { try { yield 1; } finally { while (Reflect.get({ more: true }, 'more')) { yield 2; break; } } } const it = gen(); it.next(); if (!it.return(undefined).done) x.kv.put('b', 2);"],
] as const;
const iteratorConversionControls = [
  ['built-in next skips the binding default', "const it = [1].values(); const [v = x.kv.put('b',2)] = it;", 's:alarm'],
  ['known prefix survives mapping an opaque tail', "const input:number[]=Reflect.get({a:[1]},'a'); if ([0,...input].map(v=>v).values().next().done) x.kv.put('b',2);", 's:alarm'],
  ['a finally without a yield completes the close', "function* gen(){try { yield 1; } finally { const v = 2; }} const it=gen(); for (const _ of it) break; if (!it.next().done) x.kv.put('b',2);", 's:alarm'],
  ['next completes a close after the last finally yield', "function* gen() { try { yield 1; } finally { yield 2; } } const it = gen(); const [v] = it; if (!it.next().done) x.kv.put('b', 2);", 's:alarm'],
  ['an empty Map has no value to iterate', "if (!new Map([]).values().next().done) x.kv.put('b', 2);", 's:alarm'],
  ['a known Array.from input skips the empty case', "if (!Array.from([1].values()).length) x.kv.put('b', 2);", 's:alarm'],
  ['Array.from and map keep the alarm receiver before an opaque tail', "const input: DurableObjectStorage[] = Reflect.get({ a: [x] }, 'a'); const it = Array.from([s, ...input]).map(v => v).values(); it.next().value.kv.put('b', 2);", 's:alarm,s:b'],
  ['the next yield after a suspended close keeps the alarm receiver', "function* gen() { try { yield x; } finally { yield x; yield s; } } const it = gen(); const [v] = it; it.next().value.kv.put('b', 2);", 's:alarm,s:b'],
  ...iteratorConversionCases.map(([name, body]) =>
    [`${name} with the alarm store`, body.replace('x.kv.put', 's.kv.put'), 's:alarm,s:b'] as const),
] as const;

test('#294 iteration conversions and generator close match native JavaScript', () => {
  for (const [name, body, expected] of [
    ...iteratorConversionCases.map(([name, body]) => [name, body, 's:alarm,x:b'] as const),
    ...iteratorConversionControls,
  ]) {
    const run = new Function('s', 'x', stripTypeScriptTypes(`void s.setAlarm(1); ${body}`));
    const trace: string[] = [];
    run(
      { setAlarm: () => trace.push('s:alarm'), kv: { put: () => trace.push('s:b') } },
      { kv: { put: () => trace.push('x:b') } },
    );
    assert.equal(trace.join(','), expected, name);
  }
});

const independentIteratorFlags = Array.from({ length: 10 }, (_, i) => `flag${i}`);
const unrelatedIterators = independentIteratorFlags.map((flag, i) =>
  `const it${i} = [s].values(); if (${flag}) it${i}.next();`).join('\n');
const delegatedCleanup = (cleanup: string, consume: string, suffix = '') =>
  `let alias = s; function* inner() { try { yield s; } finally { ${cleanup} } }
    function* outer() { yield* inner(); ${suffix} } const it = outer();
    ${consume} alias.kv.put('b', 2);`;
const delegatedCleanupCases = [
  ['explicit return closes a suspended delegate', 'alias = x;', 'it.next(); it.return(undefined);', '', 'x'],
  ['breaking for-of closes a suspended delegate', 'alias = x;', 'for (const v of it) break;', '', 'x'],
  ['partial destructuring closes a suspended delegate', 'alias = x;', 'const [v] = it;', '', 'x'],
  ['full consumption runs delegated cleanup', 'alias = x;', 'const [...v] = it;', '', 'x'],
  ['full consumption runs cleanup and continues past delegation', 'alias = x;', 'const [...v] = it;', 'alias = s;', 's'],
  ['return skips the rest of the delegating body', 'alias = x;', 'it.next(); it.return(undefined);', 'alias = s;', 'x'],
  ['return on an unstarted generator skips delegate cleanup', 'alias = x;', 'it.return(undefined);', '', 's'],
  ['a skipped close leaves the delegate suspended', 'alias = x;', 'it.next(); if (false) it.return(undefined);', '', 's'],
  ['delegated cleanup can retain the alarm store', 'alias = s;', 'for (const v of it) break;', '', 's'],
  ['return reports a yield from delegated cleanup', 'yield x;', 'it.next(); const result = it.return(undefined); if (!result.done) alias = result.value;', '', 'x'],
  ['return can suspend before the delegate finishes cleanup', 'yield s; alias = x;', 'it.next(); it.return(undefined);', '', 's'],
  ['next resumes suspended delegate cleanup after return', 'yield s; alias = x;', 'it.next(); it.return(undefined); it.next();', '', 'x'],
  ['next continues past delegation after a suspended return', 'yield s; alias = x;', 'it.next(); it.return(undefined); it.next();', 'alias = s;', 's'],
  ['breaking for-of can suspend delegated cleanup until next', 'yield s; alias = x;', 'for (const v of it) break; it.next();', '', 'x'],
  ['partial destructuring can suspend delegated cleanup until next', 'yield s; alias = x;', 'const [v] = it; it.next();', '', 'x'],
] as const;
const generatorThrowCases = [
  ['runs finally after throw', 'try { yield 1; } finally { alias = x; }', 'it.next(); try { it.throw(1); } catch {}', 'x'],
  ['skips finally before the first next', 'try { yield 1; } finally { alias = x; }', 'try { it.throw(1); } catch {}', 's'],
  ['skips finally when throw is unreachable', 'try { yield 1; } finally { alias = x; }', 'it.next(); if (false) it.throw(1);', 's'],
  ['keeps the alarm store in finally', 'try { yield 1; } finally { alias = s; }', 'it.next(); try { it.throw(1); } catch {}', 's'],
  ['catches throw inside the generator', 'try { yield 1; } catch { alias = x; }', 'it.next(); it.throw(1);', 'x'],
  ['continues after an internally caught throw', 'try { yield 1; } catch { alias = x; } alias = s;', 'it.next(); it.throw(1);', 's'],
  ['propagates throw to the caller after finally', 'try { yield 1; } finally { alias = s; }', 'it.next(); try { it.throw(1); } catch { alias = x; }', 'x'],
  ['return still runs finally', 'try { yield 1; } finally { alias = x; }', 'it.next(); it.return(undefined);', 'x'],
  ['throw can suspend in finally', 'try { yield 1; } finally { yield 2; alias = x; }', 'it.next(); try { it.throw(1); } catch {}', 's'],
  ['throw reports a yield from finally', 'try { yield 1; } finally { yield 2; }', 'it.next(); try { if (!it.throw(1).done) alias = x; } catch {}', 'x'],
  ['next resumes finally and propagates the pending throw', 'try { yield 1; } finally { yield 2; alias = x; }',
    'it.next(); try { it.throw(1); it.next(); alias = s; } catch {}', 'x'],
] as const;
const abstractMapDeletion = (key: string, suffix: string) =>
  `const key: number = ${key}; const map = new Map([[0, 1]]); map.set(key, 1); map.delete(key); ${suffix}`;
const mapDeletionCases = [
  ['has allows a collision deleted through an abstract key', "Reflect.get({ key: 0 }, 'key')", 'if (!map.has(0))', 'x'],
  ['delete allows a collision deleted through an abstract key', "Reflect.get({ key: 0 }, 'key')", 'if (!map.delete(0))', 'x'],
  ['get allows a collision deleted through an abstract key', "Reflect.get({ key: 0 }, 'key')", 'if (!map.get(0))', 'x'],
  ['a definite collision removes the entry', '0', 'if (!map.has(0))', 'x'],
  ['a definite noncollision preserves the entry', '1', 'if (!map.has(0))', undefined],
  ['the deleted abstract key is absent from an otherwise empty Map', "Reflect.get({ key: 0 }, 'key')",
    'map.clear(); map.set(key, 1); map.delete(key); if (map.get(key))', undefined],
  ['reinserting a known key makes membership definite', "Reflect.get({ key: 0 }, 'key')", 'map.set(0, 1); if (!map.has(0))', undefined],
  ['reinserting a known key makes deletion succeed', "Reflect.get({ key: 0 }, 'key')", 'map.set(0, 1); if (!map.delete(0))', undefined],
  ['reinserting a known key restores its value', "Reflect.get({ key: 0 }, 'key')", 'map.set(0, 1); if (!map.get(0))', undefined],
] as const;
const forEachCompletion = (callback: string, input = '[0, 1]') =>
  `let alias = s; try { ${input}.forEach(i => { ${callback} }); } catch {} alias.kv.put('b', 2);`;
const arrayCallbackCompletionCases = ['Array.from', 'forEach', 'map', 'flatMap', 'some', 'every', 'filter', 'find'].flatMap((method) => {
  const run = (input: string, callback: string) => {
    const call = method === 'Array.from' ? `Array.from(${input}, ${callback})` : `(${input}).${method}(${callback})`;
    return `let alias = s; try { ${call}; } catch {} alias.kv.put('b', 2);`;
  };
  const input = 'flag ? [0, 1] : [0, 1]';
  const callback = (fail: string, throwingStore = 'x', normalStore = 's') =>
    `(_, i) => { if (${fail}) { alias = ${throwingStore}; throw 1; } alias = ${normalStore}; return ${method === 'every'}; }`;
  return [
    [`${method} stops after a callback throws`, run(input, callback('i === 0')), 'multi', ['s:alarm,x:b'], []],
    [`${method} preserves the effects of a conditional callback throw`, run(input, callback('i === 0 && other')),
      'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
    [`${method} continues on the path that avoids a conditional callback throw`, run(input, callback('i === 0 && other', 's', 'x')),
      'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
    [`${method} skips a throwing callback on empty arrays`, run('flag ? [] : []', callback('i === 0')), 'single', ['s:alarm,s:b'], []],
    [`${method} can throw after assigning the alarm store`, run(input, callback('i === 0', 's')),
      'single', ['s:alarm,s:b'], []],
    [`${method} continues after a successful callback`,
      run(input, `(_, i) => { alias = i === 0 ? x : s; return ${method === 'every'}; }`), 'single', ['s:alarm,s:b'], []],
  ] as const;
});
const sliceWithOpaqueTail = (first: string, bounds = '') =>
  `const tail: DurableObjectStorage[] = Reflect.get({ a: [x, x] }, 'a'); const a = [${first}, ...tail]; const b = a.slice(${bounds}); (Array.isArray(b) ? b[0] : a[0])?.kv.put('b', 2);`;
const overriddenNextCases = [
  ['binding', 'const [v] = it;'],
  ['assignment', 'let v; [v] = it;'],
  ['spread', 'void [...it];'],
  ['argument spread', 'function consume(...values: number[]) {} consume(...it);'],
  ['Array.from', 'Array.from(it);'],
  ['for-of', 'for (const v of it) {}'],
  ['Set', 'new Set(it);'],
  ['explicit next', 'it.next();'],
] as const;
const nextInTry = (consume: string, override = 'it.next = () => { throw 1; };', caught = 'x') =>
  `let alias = s; const it = [1].values(); ${override} try { ${consume} } catch { alias = ${caught}; } alias.kv.put('b', 2);`;
const opaqueNumbers = "const a: number[] = Reflect.get({ a: [1] }, 'a');";
const opaqueStores = (items: string, prefix = '') =>
  `const stores: DurableObjectStorage[] = Reflect.get({ a: [${items}] }, 'a'); const arr = [${prefix}...stores];`;
const uncertainArrayCases = [
  ...['find(() => true)', 'shift()', 'reduce(() => 1, 0)', 'reduceRight(() => 1, 0)'].flatMap((operation) => [
    [`${operation} can return a truthy value from an opaque tail`,
      `${opaqueNumbers} if ([...a].${operation}) x.kv.put('b', 2);`, 'multi', ['s:alarm,x:b'], []],
    [`${operation} can guard a write on the alarm store`,
      `${opaqueNumbers} if ([...a].${operation}) s.kv.put('b', 2);`, 'single', ['s:alarm,s:b'], []],
    [`${operation} yields a falsy result on an empty array`,
      `if (([] as number[]).${operation}) x.kv.put('b', 2);`, 'single', ['s:alarm'], []],
  ] as const),
  ...(['reduce', 'reduceRight'] as const).flatMap((method) => {
    const first = method === 'reduce' ? 0 : 1;
    return [
      [`${method} stops after the first callback throws`,
        `let alias = s; try { [0, 1].${method}((_, i) => { if (i === ${first}) { alias = x; throw 1; } alias = s; return 0; }, 0); } catch {} alias.kv.put('b', 2);`,
        'multi', ['s:alarm,x:b'], []],
      [`${method} can skip the reset after an opaque callback throws`,
        `${opaqueNumbers} let alias = x; try { [...a].${method}(() => { throw 1; }, 0); alias = s; } catch {} alias.kv.put('b', 2);`,
        'multi', ['s:alarm,x:b'], []],
      [`${method} without an initializer throws on empty input`,
        `let alias = x; try { ([] as number[]).${method}(() => 1); alias = s; } catch {} alias.kv.put('b', 2);`,
        'multi', ['s:alarm,x:b'], []],
    ] as const;
  }),
  ['reduceRight can throw in the opaque tail before reaching the known prefix',
    `${opaqueNumbers} let alias = s; try { [0, ...a].reduceRight((_, v) => { if (v === 1) { alias = x; throw 1; } alias = s; return 0; }, 0); } catch {} alias.kv.put('b', 2);`,
    'multi', ['s:alarm,x:b'], []],
  ['find can return a distinct store from an opaque tail',
    "const stores: DurableObjectStorage[] = Reflect.get({ a: [x] }, 'a'); [...stores].find(() => true)?.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['find skips all opaque items when the predicate is false',
    `${opaqueStores('x')} arr.find(() => false)?.kv.put('b', 2);`, 'single', ['s:alarm'], []],
  ['find stops at a guaranteed match before the opaque tail',
    `${opaqueStores('x', 's, ')} arr.find(() => true)?.kv.put('b', 2);`, 'single', ['s:alarm,s:b'], []],
  ['unshift puts the alarm store before an opaque tail',
    `${opaqueStores('x')} arr.unshift(s); (arr[0] ?? x).kv.put('b', 2);`, 'single', ['s:alarm,s:b'], []],
  ['unshift still puts the alarm store first when the opaque tail is empty',
    `${opaqueStores('')} arr.unshift(s); (arr[0] ?? x).kv.put('b', 2);`, 'single', ['s:alarm,s:b'], []],
  ['unshift preserves argument order before the opaque tail',
    `${opaqueStores('x')} arr.unshift(x, s); (arr[1] ?? x).kv.put('b', 2);`, 'single', ['s:alarm,s:b'], []],
  ['unshift moves the opaque tail after the inserted store',
    `${opaqueStores('x')} arr.unshift(s); arr[1]?.kv.put('b', 2);`, 'multi', ['s:alarm,x:b'], []],
  ['shift returns the first known store and preserves the next known store',
    `${opaqueStores('x', 's, s, ')} arr.shift()?.kv.put('b', 2); (arr[0] ?? x).kv.put('c', 3);`,
    'single', ['s:alarm,s:b,s:c'], []],
  ['shift can reach a distinct store after removing the known prefix',
    `${opaqueStores('x', 's, ')} arr.shift(); arr[0]?.kv.put('b', 2);`, 'multi', ['s:alarm,x:b'], []],
  ['a conditional shift can move the opaque tail to the first position',
    `${opaqueStores('x', 's, ')} if (flag) arr.shift(); (arr[0] ?? s).kv.put('b', 2);`,
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['a skipped unshift leaves the first known store intact',
    `${opaqueStores('x', 's, ')} if (false) arr.unshift(x); (arr[0] ?? x).kv.put('b', 2);`,
    'single', ['s:alarm,s:b'], []],
] as const;
const arrayIteratorConsumers = [
  ['binding', 'const [value] = array;'],
  ['assignment', 'let value; [value] = array;'],
  ['for-of', 'for (const value of array) {}'],
  ['array spread', 'void [...array];'],
  ['argument spread', 'function consume(...values: unknown[]) {} consume(...array);'],
  ['Array.from', 'Array.from(array);'],
  ['Set', 'new Set(array);'],
  ['Map', 'new Map(array);'],
] as const;
const throwingArrayIterator = 'array[Symbol.iterator] = () => { throw 0; };';
const receiverReachabilityCases = [
  ...arrayIteratorConsumers.flatMap(([consumer, consume]) =>
    (['x', 's', 'ordinary', 'skipped'] as const).map((mode) => {
      const replace = mode === 'ordinary' ? '' : throwingArrayIterator;
      const use = mode === 'skipped' ? `if (false) { ${consume} }` : consume;
      return [`${consumer} with ${mode === 'ordinary' ? 'the built-in array iterator' : `a throwing array iterator (${mode})`}`,
        `let store = s; const array: [number, number][] = [[0, 1]]; ${replace}
          try { ${use} } catch { store = ${mode === 's' ? 's' : 'x'}; } store.kv.put('b', 2);`,
        mode === 'x' ? 'multi' : 'single', [mode === 'x' ? 's:alarm,x:b' : 's:alarm,s:b'], []] as const;
    })),
  ['array iterator acquisition precedes the assignment target',
    `let store = s; const array = [1]; const target = [0]; ${throwingArrayIterator}
      try { [target[(store = x, 0)]] = array; } catch {} store.kv.put('b', 2);`,
    'single', ['s:alarm,s:b'], []],
  ['a throwing array iterator stops later array elements',
    `let store = s; const array = [1]; ${throwingArrayIterator}
      try { void [(store = x), ...array, (store = s)]; } catch {} store.kv.put('b', 2);`,
    'multi', ['s:alarm,x:b'], []],
  ['a throwing array iterator stops later call arguments and the call',
    `let store = s; const array = [1]; ${throwingArrayIterator}
      function consume(...values: unknown[]) { store = s; }
      try { consume((store = x), ...array, (store = s)); } catch {} store.kv.put('b', 2);`,
    'multi', ['s:alarm,x:b'], []],
  ['array values bypasses Symbol.iterator',
    `let store = s; const array = [1]; ${throwingArrayIterator}
      try { const [value] = array.values(); if (value !== 1) store = x; } catch { store = x; }
      store.kv.put('b', 2);`, 'single', ['s:alarm,s:b'], []],
  ['a successful array iterator override uses its receiver and runs once',
    `let calls = 0; const array = [s];
      array[Symbol.iterator] = function () { calls++; return this.values(); };
      const [store] = array; (calls === 1 ? store : x).kv.put('b', 2);`,
    'single', ['s:alarm,s:b'], []],
  ['a conditional array iterator override can throw',
    `let store = s; const array = [1]; if (flag) { ${throwingArrayIterator} }
      try { void [...array]; } catch { store = x; } store.kv.put('b', 2);`,
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['a conditional array iterator override is skipped on the alternate path',
    `let store = s; const array = [1]; if (flag) { ${throwingArrayIterator} }
      try { if (!flag) void [...array]; } catch { store = x; } store.kv.put('b', 2);`,
    'single', ['s:alarm,s:b'], []],
  ...([
    ['lookup can miss a conditional constructor entry', 'flag ? [[0, 1]] : []', '', 'multi', ['s:alarm', 's:alarm,x:b']],
    ['lookup misses in an empty constructor', '[]', '', 'multi', ['s:alarm,x:b']],
    ['lookup finds a definite constructor entry', '[[0, 1]]', '', 'single', ['s:alarm']],
    ['lookup finds a definite prefix before a conditional constructor entry',
      '[[0, 1], ...(flag ? [[1, 1] as const] : [])]', '', 'single', ['s:alarm']],
    ['lookup can miss a conditional constructor entry after a definite prefix',
      '[[1, 1], ...(flag ? [[0, 1] as const] : [])]', '', 'multi', ['s:alarm', 's:alarm,x:b']],
    ['lookup finds a reinserted conditional constructor entry', 'flag ? [[0, 1]] : []', 'm.set(0, 1);', 'single', ['s:alarm']],
    ['lookup finds a definite entry after an optional constructor overwrite',
      '[[0, 1], ...(flag ? [[0, 2] as const] : [])]', '', 'single', ['s:alarm']],
    ['lookup can use a falsy optional constructor overwrite',
      '[[0, 1], ...(flag ? [[0, 0] as const] : [])]', '', 'multi', ['s:alarm', 's:alarm,x:b']],
  ] as const).map(([name, input, update, verdict, traces]) =>
    [`Map ${name}`, `const m = new Map(${input}); ${update} if (!m.get(0)) x.kv.put('b', 2);`,
      verdict, traces, []] as const),
  ['Map lookup can run a default after a conditional constructor omits the entry',
    "const m = new Map(flag ? [[0, s]] : []); const [v = x] = [m.get(0)]; v.kv.put('b', 2);",
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ...(['binding', 'assignment'] as const).flatMap((pattern) => {
    const destructure = (elements: string, input: string) => pattern === 'binding' ?
      `const [${elements}] = ${input};` : `[${elements}] = ${input};`;
    const closeCase = (name: string, body: string, store: 's' | 'x', initial = 'x', yielded = '1', cleanup = 's') =>
      [`${pattern} IteratorClose ${name}`,
        `let a = ${initial};
          function* g() { try { yield ${yielded}; } finally { a = ${cleanup}; } }
          const it = g(); ${pattern === 'assignment' ? 'let value, extra;' : ''}
          ${body} a.kv.put('b', 2);`,
        store === 'x' ? 'multi' : 'single', [`s:alarm,${store}:b`], []] as const;
    const step = destructure('value', 'it');
    const noOpReturn = 'it.return = () => ({ done: true as const, value: undefined });';
    const setOnReturn = (store: 's' | 'x') =>
      `it.return = () => { a = ${store}; return { done: true as const, value: undefined }; };`;
    const next = (override: string, fallback: 's' | 'x') =>
      `const it = [s].values(); ${override} ${pattern === 'assignment' ? 'let v;' : ''}
        ${destructure(`v = ${fallback}`, 'it')} v.kv.put('b', 2);`;
    const done = 'it.next = () => ({ done: true as const, value: undefined });';
    const collection = (kind: 'Map' | 'Set', prefix: string, iterable: string, index = '', condition = 'entry') =>
      `${prefix} ${pattern === 'assignment' ? 'let entry;' : ''}
        ${destructure(`${index}entry`, `new ${kind}(${iterable})`)} if (${condition}) x.kv.put('b', 2);`;
    const getter = (initial: 's' | 'x', body: string, elided: boolean, reset = false) => {
      const step = destructure(elided ? ',' : 'item', 'it');
      const consume = reset ? `try { ${step} v = s; } catch {}` : step;
      return `let v = ${initial}; ${pattern === 'assignment' ? 'let item;' : ''} const it = [1].values();
        it.next = () => ({ done: false as const, get value() { ${body} } });
        ${consume} v.kv.put('b', 2);`;
    };
    return [
      closeCase('uses an override without running the generator finally', `${noOpReturn} ${step}`, 'x'),
      closeCase('runs an override that selects the alarm store', `${setOnReturn('s')} ${step}`, 's', 'x', '1', 'x'),
      closeCase('runs an override that selects a distinct store', `${setOnReturn('x')} ${step}`, 'x', 's'),
      closeCase('uses the inherited return after deleting a distinct-store override',
        `${setOnReturn('x')} delete it.return; ${step}`, 's', 's'),
      closeCase('uses the inherited return after deleting a no-op override',
        `${noOpReturn} delete it['return']; ${step}`, 'x', 's', '1', 'x'),
      closeCase('keeps the override when deletion is skipped',
        `${setOnReturn('x')} if (false) delete it.return; ${step}`, 'x', 's'),
      closeCase('looks up the inherited return after deletion in a default',
        `${setOnReturn('x')} const remove = () => { delete it.return; };
          ${destructure('value = remove()', 'it')}`, 's', 's', 'undefined'),
      closeCase('uses the inherited return on the deletion branch',
        `${noOpReturn} if (flag) delete it.return; ${step} if (!flag) a = x;`, 'x', 's', '1', 'x'),
      closeCase('can skip the inherited return on the branch that keeps the override',
        `${noOpReturn} if (flag) delete it.return; ${step} if (flag) a = s;`, 's', 's', '1', 'x'),
      closeCase('propagates a throwing override to the caller',
        `it.return = () => { a = x; throw 1; }; try { ${step} a = s; } catch {}`, 'x', 's'),
      closeCase('runs the built-in generator finally', step, 's'),
      closeCase('skips an undefined return', `it.return = undefined; ${step}`, 'x'),
      closeCase('skips a null return', `it.return = null; ${step}`, 'x'),
      closeCase('skips a pattern in an untaken branch', `${setOnReturn('x')} if (false) { ${step} }`, 's', 's'),
      closeCase('skips return after next reports exhaustion',
        `${setOnReturn('x')} ${destructure('value, extra', 'it')}`, 's'),
      closeCase('skips return when the cached next throws',
        `${setOnReturn('x')} it.next = () => { throw 1; }; try { ${step} } catch {}`, 's', 's'),
      closeCase('skips return when the cached next reports done',
        `${setOnReturn('x')} it.next = () => ({ done: true as const, value: undefined }); ${step}`, 's', 's'),
      closeCase('skips return after rest drains the iterator',
        `${setOnReturn('x')} ${destructure('...value', 'it')}`, 's'),
      closeCase('calls return for an empty pattern', `${setOnReturn('x')} ${destructure('', 'it')}`, 'x', 's'),
      closeCase('looks up return after evaluating a default',
        `${setOnReturn('s')} const replace = () => { ${setOnReturn('x')} };
          ${destructure('value = replace()', 'it')}`, 'x', 's', 'undefined'),
      closeCase('runs a throwing return after a default throws',
        `it.return = () => { a = x; throw 1; }; function fail() { throw 0; }
          try { ${destructure('value = fail()', 'it')} a = s; } catch {}`, 'x', 's', 'undefined'),
      closeCase('rejects a non-callable return', `it.return = 1; try { ${step} a = s; } catch {}`, 'x'),
      closeCase('rejects a primitive return result', `it.return = () => 1; try { ${step} a = s; } catch {}`, 'x'),
      closeCase('does not read the close result properties',
        `it.return = () => ({ get done() { a = s; return true; }, get value() { a = s; return undefined; } }); ${step}`, 'x'),
      [`${pattern} elision skips a value getter that assigns the alarm store`,
        getter('x', 'v = s; return 1;', true), 'multi', ['s:alarm,x:b'], []],
      [`${pattern} elision skips a value getter that assigns a distinct store`,
        getter('s', 'v = x; return 1;', true), 'single', ['s:alarm,s:b'], []],
      [`${pattern} named element reads a value getter`,
        getter('x', 'v = s; return 1;', false), 'single', ['s:alarm,s:b'], []],
      [`${pattern} elision skips a throwing value getter`,
        getter('x', 'throw 1;', true, true), 'single', ['s:alarm,s:b'], []],
      [`${pattern} named element propagates a throwing value getter`,
        getter('x', 'throw 1;', false, true), 'multi', ['s:alarm,x:b'], []],
      [`${pattern} elision checks a throwing done getter`,
        `let v = x; const it = [1].values();
          it.next = () => ({ get done(): false { throw 1; }, value: 1 });
          try { ${destructure(',', 'it')} v = s; } catch {} v.kv.put('b', 2);`,
        'multi', ['s:alarm,x:b'], []],
      ...(['Map', 'Set'] as const).flatMap((kind) => {
        const [type, item, tail] = kind === 'Map' ? ['[number, number]', '[0, 1]', '[1, 2]'] : ['number', '1', '2'];
        const input = (value: string) => `const input: ${type}[] = Reflect.get({ a: [${value}] }, 'a');`;
        return [
          [`${pattern} reads an opaque ${kind} entry`, collection(kind, input(item), 'input'), 'multi', ['s:alarm,x:b'], []],
          [`${pattern} reads an opaque ${kind} tail`, collection(kind, input(tail), `[${item}, ...input]`, ', '), 'multi', ['s:alarm,x:b'], []],
          [`${pattern} keeps a definite ${kind} entry before an opaque tail`, collection(kind, input(tail), `[${item}, ...input]`, '', '!entry'), 'single', ['s:alarm'], []],
          [`${pattern} keeps an empty ${kind} exhausted`, collection(kind, '', '[]'), 'single', ['s:alarm'], []],
        ] as const;
      }),
      [`${pattern} uses the alarm default after an overridden next completes`, next(done, 's'), 'single', ['s:alarm,s:b'], []],
      [`${pattern} uses a distinct default after an overridden next completes`, next(done, 'x'), 'multi', ['s:alarm,x:b'], []],
      [`${pattern} keeps a yielded value from an overridden next`,
        next('it.next = () => ({ done: false as const, value: s });', 'x'), 'single', ['s:alarm,s:b'], []],
      [`${pattern} keeps the yielded path of an unknown done value`,
        next("it.next = () => ({ done: Reflect.get({ flag }, 'flag') as true, value: x });", 's'),
        'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
      [`${pattern} keeps the default path of an unknown done value`,
        next("it.next = () => ({ done: Reflect.get({ flag }, 'flag') as false, value: s });", 'x'),
        'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
      [`${pattern} keeps an opaque next override possible`,
        next("it.next = Reflect.get({ next: () => ({ done: true, value: undefined }) }, 'next');", 'x'),
        'multi', ['s:alarm,x:b'], []],
      [`${pattern} keeps an opaque next result possible`,
        next("it.next = () => Reflect.get({ result: { done: false, value: x } }, 'result') as { done: true; value: undefined };", 's'),
        'multi', ['s:alarm,x:b'], []],
      [`${pattern} observes captured effects of an overridden next`,
        next('it.next = () => { h.store = x; return { done: true as const, value: undefined }; };', 's') + " h.store.kv.put('c', 3);",
        'multi', ['s:alarm,s:b,x:c'], []],
      [`${pattern} observes effects before an overridden next throws`,
        `const it = [s].values(); it.next = () => { h.store = x; throw 1; }; ${pattern === 'assignment' ? 'let v;' : ''}
          try { ${destructure('v = (h.store = s)', 'it')} } catch {} h.store.kv.put('b', 2);`,
        'multi', ['s:alarm,x:b'], []],
      [`${pattern} caches an overridden next across steps`,
        `const it = [s, x].values(); it.next = () => {
          it.next = () => ({ done: false as const, value: x }); return { done: false as const, value: s };
        }; ${pattern === 'assignment' ? 'let v;' : ''} ${destructure(', v', 'it')} v.kv.put('b', 2);`,
        'single', ['s:alarm,s:b'], []],
      [`${pattern} keeps completion after the default replaces next`,
        `const it = [s].values(); ${done} ${pattern === 'assignment' ? 'let first, v;' : ''}
          ${destructure('first = (it.next = () => ({ done: false as const, value: x })), v = s', 'it')} v.kv.put('b', 2);`,
        'single', ['s:alarm,s:b'], []],
      [`${pattern} keeps an overridden next when draining the rest`,
        `const it = [s, x].values(); let count = 0;
          it.next = () => {
            it.next = () => ({ done: true as const, value: undefined });
            return count++ === 2 ? { done: true as const, value: undefined } : { done: false as const, value: s };
          };
          ${pattern === 'assignment' ? 'let rest;' : ''} ${destructure(', ...rest', 'it')}
          (rest[0] ?? x).kv.put('b', 2);`,
        'single', ['s:alarm,s:b'], []],
      [`${pattern} caches the built-in next across steps`,
        `const it = [undefined, s].values(); ${pattern === 'assignment' ? 'let first, v;' : ''}
          ${destructure('first = (it.next = () => ({ done: false as const, value: x })), v', 'it')} v.kv.put('b', 2);`,
        'single', ['s:alarm,s:b'], []],
    ] as const;
  }),
  ['assignment caches next before evaluating the first target',
    `const it = [s].values(); const out = [x];
      [out[(it.next = () => ({ done: false as const, value: x }), 0)]] = it;
      out[0].kv.put('b', 2);`, 'single', ['s:alarm,s:b'], []],
  ...delegatedCleanupCases.map(([name, cleanup, consume, suffix, store]) =>
    [name, delegatedCleanup(cleanup, consume, suffix), store === 'x' ? 'multi' : 'single', [`s:alarm,${store}:b`], []] as const),
  ...(['direct', 'delegated'] as const).flatMap((kind) =>
    [
      ...generatorThrowCases.map(([name, body, consume, store]) =>
        [name, body, consume, store === 'x' ? 'multi' : 'single', [`s:alarm,${store}:b`]] as const),
      ['runs finally only on the branch that throws', 'try { yield 1; } finally { alias = x; }',
        'it.next(); try { if (flag) it.throw(1); } catch {}', 'multi', ['s:alarm,s:b', 's:alarm,x:b']] as const,
    ].map(([name, body, consume, verdict, traces]) => [
      `${kind} generator ${name}`,
      `let alias = s; function* inner() { ${body} } ${kind === 'delegated' ? 'function* outer() { yield* inner(); }' : ''}
        const it = ${kind === 'delegated' ? 'outer' : 'inner'}(); ${consume} alias.kv.put('b', 2);`,
      verdict, traces, [],
    ] as const)),
  ['the delegating generator catches a throw from its delegate',
    "let alias = s; function* inner() { yield 1; } function* outer() { try { yield* inner(); } catch { alias = x; } } const it = outer(); it.next(); it.throw(1); alias.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ...mapDeletionCases.map(([name, key, test, store]) =>
    [name, abstractMapDeletion(key, `${test} x.kv.put('b', 2);`), store ? 'multi' : 'single',
      [store ? 's:alarm,x:b' : 's:alarm'], []] as const),
  ['forEach discards a temporary store change on successful completion',
    forEachCompletion('if (i === 0 && flag) throw 0; alias = i === 0 ? x : s;'), 'single', ['s:alarm,s:b'], []],
  ['forEach retains a distinct store assigned before a conditional throw',
    forEachCompletion('alias = i === 0 ? x : s; if (i === 0 && flag) throw 0;'), 'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['forEach can finish on a distinct store after avoiding a throw',
    forEachCompletion('if (i === 0 && flag) throw 0; alias = i === 0 ? s : x;'), 'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['empty forEach skips a callback that changes the store and throws',
    forEachCompletion('alias = x; if (flag) throw 0;', '[]'), 'single', ['s:alarm,s:b'], []],
  ...arrayCallbackCompletionCases,
  ...overriddenNextCases.flatMap(([label, consume]) => [
    [`${label} can throw through an overridden next`, nextInTry(consume), 'multi', ['s:alarm,x:b'], []],
    [`${label} can throw and keep the alarm store`, nextInTry(consume, undefined, 's'), 'single', ['s:alarm,s:b'], []],
    [`${label} uses the nonthrowing built-in next`, nextInTry(consume, ''), 'single', ['s:alarm,s:b'], []],
  ] as const),
  ['a skipped binding does not call the overridden next', nextInTry('if (false) { const [v] = it; }'),
    'single', ['s:alarm,s:b'], []],
  ['an empty binding does not call the overridden next', nextInTry('const [] = it;'),
    'single', ['s:alarm,s:b'], []],
  ['explicit next can call a nonthrowing override', nextInTry('it.next();', 'it.next = () => ({ done: true, value: undefined });'),
    'single', ['s:alarm,s:b'], []],
  ['a throwing next can skip the later array element',
    "let alias = x; const it = [1].values(); it.next = () => { throw 1; }; try { void [...it, (alias = s)]; } catch {} alias.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['a throwing next can skip the call after argument spread',
    "let alias = x; const it = [1].values(); it.next = () => { throw 1; }; function reset(...args: number[]) { alias = s; } try { reset(...it); } catch {} alias.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ...uncertainArrayCases,
  ['Array.from continues after a callback returns a rejected promise',
    "let alias = s; const promises = Array.from([0, 1], async (_, i) => { if (i === 0) { alias = x; throw 1; } alias = s; }); alias.kv.put('b', 2); for (const promise of promises) void promise.catch(() => {});",
    'single', ['s:alarm,s:b'], []],
  ['slice keeps the alarm store before an opaque tail', sliceWithOpaqueTail('s'), 'single', ['s:alarm,s:b'], []],
  ['slice keeps a distinct store before an opaque tail', sliceWithOpaqueTail('x'), 'multi', ['s:alarm,x:b'], []],
  ['slice can reach a distinct store in an opaque tail', sliceWithOpaqueTail('s', '1'), 'multi', ['s:alarm,x:b'], []],
  ['slice can start inside a guaranteed prefix', sliceWithOpaqueTail('x, s', '1, 2'), 'single', ['s:alarm,s:b'], []],
  ['an empty slice skips the write before an opaque tail', sliceWithOpaqueTail('x', '0, 0'), 'single', ['s:alarm'], []],
  ['Map lookup can run a default after a conditional deletion',
    "let alias = s; const m = new Map([[0, 1]]); if (flag) m.delete(0); const [v = (alias = x)] = [m.get(0)]; alias.kv.put('b', 2);",
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['Map lookup can observe absence after an opaque deletion',
    "const m = new Map([[0, 1]]); const key = Reflect.get({ key: 0 }, 'key'); m.delete(key); if (!m.get(0)) x.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['Map lookup can observe absence after a conditional clear',
    "const m = new Map([[0, 1]]); if (flag) m.clear(); if (!m.get(0)) x.kv.put('b', 2);",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['Map lookup preserves unrelated keys across deletions and repeated reads',
    "const m = new Map([[0, s], [1, x]]); if (flag) m.delete(1); m.delete(2); m.get(0); const [v = x] = [m.get(0)]; v.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['Map lookup keeps a saved read across a deletion',
    "const m = new Map([[0, s], [1, x]]); const saved = m.get(0); m.delete(0); const [v = saved] = [m.get(0)]; v.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['Map lookup sees absence on repeated reads after a conditional deletion',
    "const m = new Map([[0, 1]]); if (flag) m.delete(0); m.get(0); if (!m.get(0)) x.kv.put('b', 2);",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['Map lookup sees a reinserted key after a conditional deletion',
    "const m = new Map([[0, s], [1, x]]); if (flag) m.delete(0); m.get(0); m.set(0, s); const [v = x] = [m.get(0)]; v.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks run on a present prefix before an empty opaque tail',
    "let alias = x; const tail = Reflect.get({ a: [] }, 'a'); [0, ...tail].map(() => { alias = s; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks run on a present prefix before a nonempty opaque tail',
    "let alias = x; const tail = Reflect.get({ a: [1] }, 'a'); [0, ...tail].forEach(() => { alias = s; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks run on a present prefix before a conditional tail',
    "let alias = x; const tail = flag ? [] : [1]; [0, ...tail].map(() => { alias = s; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks can skip a hole and an optional tail',
    "let alias = x; const tail = flag ? [] : [1]; [, ...tail].map(() => { alias = s; }); alias.kv.put('b', 2);",
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['array callbacks skip holes before an empty tail',
    "let alias = s; [, ...[]].map(() => { alias = x; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks can reach a distinct store in an opaque tail',
    "let alias = x; const tail = Reflect.get({ a: [1] }, 'a'); [0, ...tail].map((v, i) => { alias = i === 0 ? s : x; }); alias.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['array callbacks are skipped when the call is short-circuited',
    "let alias = s; const tail = Reflect.get({ a: [1] }, 'a'); false && [0, ...tail].map(() => { alias = x; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks stop some after a truthy prefix result',
    "let alias = x; const tail = Reflect.get({ a: [1] }, 'a'); [0, ...tail].some((v, i) => { alias = i === 0 ? s : x; return true; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks stop every after a falsy prefix result',
    "let alias = x; const tail = flag ? [] : [1]; [0, ...tail].every((v, i) => { alias = i === 0 ? s : x; return false; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks stop find after matching a hole in the prefix',
    "let alias = x; const tail = flag ? [] : [1]; [, ...tail].find((v, i) => { alias = i === 0 ? s : x; return true; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['array callbacks can reach a distinct store after a nonmatching prefix',
    "let alias = x; const tail = flag ? [] : [1]; [0, ...tail].find((v, i) => { alias = i === 0 ? s : x; return i > 0; }); alias.kv.put('b', 2);",
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['an opaque Map key can delete the only entry',
    'const m = new Map([[0, 1]]); const key: number = Reflect.get({ key: 0 }, "key"); m.delete(key); if (m.values().next().done) x.kv.put("b", 2);',
    'multi', ['s:alarm,x:b'], []],
  ['a known different Map key leaves the entry available',
    'const m = new Map([[0, 1]]); m.delete(1); if (m.values().next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['a known matching Map key reaches the shared store',
    'const m = new Map([[0, 1]]); m.delete(0); if (m.values().next().done) s.kv.put("b", 2);',
    'single', ['s:alarm,s:b'], []],
  ['an opaque literal spread can yield an entry',
    'const input: number[] = Reflect.get({ input: [1] }, "input"); if (![...input].values().next().done) x.kv.put("b", 2);',
    'multi', ['s:alarm,x:b'], []],
  ['a known empty literal spread cannot yield an entry',
    'const input: number[] = []; if (![...input].values().next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['a known nonempty literal spread reaches the shared store',
    'const input: number[] = [1]; if (![...input].values().next().done) s.kv.put("b", 2);',
    'single', ['s:alarm,s:b'], []],
  ['an opaque spread preserves a known leading entry',
    'const input: number[] = Reflect.get({ input: [] }, "input"); if ([1, ...input].values().next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['an opaque binding value can run a default that changes the receiver',
    'let alias = s; const a: (number | undefined)[] = Reflect.get({ a: [undefined] }, "a"); const [v = (alias = x, 1)] = [a[0]]; alias.kv.put("b", 2);',
    'multi', ['s:alarm,x:b'], []],
  ['a known binding value skips a default that would change the receiver',
    'let alias = s; const a = [1]; const [v = (alias = x, 1)] = [a[0]]; alias.kv.put("b", 2);',
    'single', ['s:alarm,s:b'], []],
  ['an opaque binding value can run a default that keeps the receiver',
    'let alias = s; const a: (number | undefined)[] = Reflect.get({ a: [undefined] }, "a"); const [v = (alias = s, 1)] = [a[0]]; alias.kv.put("b", 2);',
    'single', ['s:alarm,s:b'], []],
  ['an opaque binding source can skip a default that would restore the receiver',
    'let alias = x; const a: (number | undefined)[] = Reflect.get({ a: [1] }, "a"); const [v = (alias = s, 1)] = a; alias.kv.put("b", 2);',
    'multi', ['s:alarm,x:b'], []],
  ['an overridden next can report exhaustion',
    'const it = [1].values(); it.next = () => ({ done: true, value: undefined }); if (it.next().done) x.kv.put("b", 2);',
    'multi', ['s:alarm,x:b'], []],
  ['an overridden next can skip a distinct write',
    'const it = [].values(); it.next = () => ({ done: false, value: 1 }); if (it.next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['an overridden next can reach the shared store',
    'const it = [1].values(); it.next = () => ({ done: true, value: undefined }); if (it.next().done) s.kv.put("b", 2);',
    'single', ['s:alarm,s:b'], []],
  ['a generator can yield on an unknown branch',
    'function* values() { if (flag) yield 1; } if (!values().next().done) x.kv.put("b", 2);',
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['a generator can yield inside a loop',
    'function* values() { for (const n of [1]) yield n; } if (!values().next().done) x.kv.put("b", 2);',
    'multi', ['s:alarm,x:b'], []],
  ['a generator can return before its first yield',
    'function* values() { if (flag) return; yield 1; } if (values().next().done) x.kv.put("b", 2);',
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['a generator yields on either branch before it can finish',
    'function* values() { if (flag) yield 1; else yield 2; } if (values().next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['a generator can yield more than once in an unmodeled loop',
    'function* values() { for (const n of [1, 2]) yield n; } const it = values(); it.next(); if (!it.next().done) x.kv.put("b", 2);',
    'multi', ['s:alarm,x:b'], []],
  ['a generator does not yield in an empty loop',
    'function* values() { for (const n of []) yield n; } if (!values().next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['a generator cannot yield after a definite return',
    'function* values() { return; yield 1; } if (!values().next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['a generator skips a yield in a known false branch',
    'function* values() { if (false) yield 1; } if (!values().next().done) x.kv.put("b", 2);',
    'single', ['s:alarm'], []],
  ['a definite generator yield reaches the shared store',
    'function* values() { yield 1; } if (!values().next().done) s.kv.put("b", 2);',
    'single', ['s:alarm,s:b'], []],
  ['an opaque argument spread can displace a later argument',
    "function pick(...args: DurableObjectStorage[]) { return args[0]; } const args: DurableObjectStorage[] = Reflect.get({ a: [x] }, 'a'); pick(...args, s).kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['a fixed empty argument spread keeps the later argument',
    "function pick(...args: DurableObjectStorage[]) { return args[0]; } const args: DurableObjectStorage[] = []; pick(...args, s).kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['a fixed nonempty argument spread supplies the first argument',
    "function pick(...args: DurableObjectStorage[]) { return args[0]; } const args: DurableObjectStorage[] = [x]; pick(...args, s).kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['an opaque argument spread can fill a later parameter',
    "function pick(first = s, second = s) { return second; } const args: DurableObjectStorage[] = Reflect.get({ a: [s, x] }, 'a'); pick(...args).kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['an opaque argument spread leaves an earlier fixed parameter intact',
    "function pick(first: DurableObjectStorage, ...rest: DurableObjectStorage[]) { return first; } const args: DurableObjectStorage[] = Reflect.get({ a: [x] }, 'a'); pick(s, ...args).kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['an opaque argument spread stays open when forwarding a rest parameter',
    "function pick(first = s, second = s) { return second; } function forward(...args: DurableObjectStorage[]) { return pick(...args); } const args: DurableObjectStorage[] = Reflect.get({ a: [s, x] }, 'a'); forward(...args).kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['a conditional pop can make the iterator done',
    "const a = [1]; if (flag) a.pop(); if (a.values().next().done) x.kv.put('b', 2);",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['an unreachable pop leaves the iterator open',
    "const a = [1]; if (false) a.pop(); if (a.values().next().done) x.kv.put('b', 2);",
    'single', ['s:alarm'], []],
  ['a conditional Map deletion can make the iterator done',
    "const a = new Map([[0, 1]]); if (flag) a.delete(0); if (a.values().next().done) x.kv.put('b', 2);",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['a deletion after the first Map entry keeps that entry reachable',
    "const a = new Map([[0, 1], [1, 2]]); if (flag) a.delete(1); if (a.values().next().done) x.kv.put('b', 2);",
    'single', ['s:alarm'], []],
  ['a conditional Map deletion can shift a distinct value to the front',
    "const m = new Map([[0, s], [1, x]]); if (flag) m.delete(0); m.values().next().value!.kv.put('b', 2);",
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['opaque Map lookup guards a write',
    "const pairs: [number, number][] = Reflect.get({pairs: [[0, 1]]}, 'pairs'); const m = new Map(pairs); if (m.get(0)) x.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['opaque Map lookup followed by a definite clear',
    "const pairs: [number, number][] = Reflect.get({pairs: [[0, 1]]}, 'pairs'); const m = new Map(pairs); m.clear(); if (m.get(0)) x.kv.put('b', 2);",
    'single', ['s:alarm'], []],
  ['unknown Map key can replace a definite entry',
    "const m = new Map([[0, s]]); const key = Reflect.get({key: 0}, 'key'); m.set(key, x); m.get(0)!.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['a potentially colliding Map write can keep the alarm store',
    "const m = new Map([[0, s]]); const key = Reflect.get({key: 0}, 'key'); m.set(key, s); m.get(0)!.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['a definite Map overwrite wins over opaque entries and keys',
    "const more: [number, DurableObjectStorage][] = Reflect.get({more: [[0, x]]}, 'more'); const m = new Map([[0, s], ...more]); m.set(Reflect.get({key: 0}, 'key'), x); m.set(0, s); m.get(0)!.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['Map conditional deletion with a correlated repeated lookup',
    "const m = new Map([[0, s]]); if (flag) m.delete(0); if (!m.get(0)) return; const [v = x] = [m.get(0)]; v.kv.put('b', 2);",
    'single', ['s:alarm', 's:alarm,s:b'], []],
  ['Map conditional deletion lets the surviving lookup reach a distinct store',
    "const m = new Map([[0, x]]); if (flag) m.delete(0); if (!m.get(0)) return; const [v = s] = [m.get(0)]; v.kv.put('b', 2);",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['guaranteed Array.from callback restores a mutable alias',
    "let alias = x; const tail = Reflect.get({tail: [1]}, 'tail'); Array.from([0, ...tail], () => { alias = s; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['opaque Array.from callback can change a mutable alias',
    "let alias = s; const tail = Reflect.get({tail: [1]}, 'tail'); Array.from(tail, () => { alias = x; }); alias.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['an empty Array.from input skips the callback alias change',
    "let alias = s; Array.from([], () => { alias = x; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['Array.from callback can keep the alarm store on an opaque tail',
    "let alias = s; const tail = Reflect.get({tail: [1]}, 'tail'); Array.from(tail, () => { alias = s; }); alias.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['Array.from visits a hole in a guaranteed alternative prefix',
    "let alias = x; Array.from(flag ? [s] : [,], v => { alias = v ?? x; }); alias.kv.put('b', 2);",
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['a binding uses its default instead of the generator return value',
    "function* gen(){yield s; return s;} const [, v = x] = gen(); v.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['an assignment ignores a distinct generator return value',
    "function* gen(){yield s; return x;} let v; [, v = s] = gen(); v.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['generator explicitly returns a distinct store',
    "function* gen(){return x;} const it=gen(); (it.next().value ?? s).kv.put('b',2);",
    'multi', ['s:alarm,x:b'], []],
  ['generator completion has a value and reports done',
    "function* gen(){yield x; return s;} const it = gen(); it.next(); const result = it.next(); if (!result.done) x.kv.put('b', 2); (result.value ?? x).kv.put('c', 3);",
    'single', ['s:alarm,s:c'], []],
  ['a completed generator skips its return value on subsequent reads',
    "function* gen(){return x;} const it = gen(); it.next(); (it.next().value ?? s).kv.put('b',2);",
    'single', ['s:alarm,s:b'], []],
  ['Array.from skips the generator return value',
    "function* gen(){yield s; return x;} const [, v = s] = Array.from(gen()); v.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['opaque Map lookup with a visible unrelated entry',
    "const more: [number, number][] = Reflect.get({more: [[1, 1]]}, 'more'); const m = new Map([[0, 1], ...more]); if (m.get(1)) x.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['find on alternative array with a hole',
    "let alias = s; const a = flag ? [1, 2] : [, 2]; a.find((v, i) => { if (i === 0) return v === 1; alias = x; return true; }); alias.kv.put('b', 2);",
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], []],
  ['opaque array at reads a tail value',
    "const more: number[] = Reflect.get({more:[1]}, 'more'); if ([...more].at(0)) x.kv.put('b',2);",
    'multi', ['s:alarm,x:b'], []],
  ['array at preserves the guaranteed prefix before an opaque tail',
    "const more: DurableObjectStorage[] = Reflect.get({more:[x]}, 'more'); [s, ...more].at(0)!.kv.put('b',2);",
    'single', ['s:alarm,s:b'], []],
  ['opaque array pop can return a tail value',
    "const more: number[] = Reflect.get({more:[1]}, 'more'); if ([...more].pop()) x.kv.put('b',2);",
    'multi', ['s:alarm,x:b'], []],
  ['pop on a definite empty array skips the write',
    "if ([...[]].pop()) x.kv.put('b',2);",
    'single', ['s:alarm'], []],
  ['a conditional Map deletion preserves a shared receiver',
    "const m = new Map([[0, s], [1, s]]); if (flag) m.delete(0); m.values().next().value!.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['an iterator escaped through an alias can expose a distinct binding default',
    "const it = [s].values(); let alias = it; Reflect.apply(alias.next, alias, []); const [v = x] = it; v.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['an iterator escaped through an alias can keep a shared binding receiver',
    "const it = [s].values(); let alias = it; Reflect.apply(alias.next, alias, []); const [v = s] = it; v.kv.put('b', 2);",
    'single', ['s:alarm,s:b'], []],
  ['an escaped iterator can report done',
    "const it = [1].values(); Reflect.apply(it.next, it, []); if (it.next().done) x.kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['an escaped iterator can report a distinct later value',
    "const it = [s, x].values(); Reflect.apply(it.next, it, []); (it.next().value ?? s).kv.put('b', 2);",
    'multi', ['s:alarm,x:b'], []],
  ['an unreachable iterator escape leaves its first result open',
    "const it = [1].values(); if (false) Reflect.apply(it.next, it, []); if (it.next().done) x.kv.put('b', 2);",
    'single', ['s:alarm'], []],
  ['a short circuit return precludes a write guarded by the same flag',
    "const it = [s, x].values(); if (flag && it.next()) return; if (flag) { const [v = s] = it; v.kv.put('b', 2); }",
    'single', ['s:alarm'], []],
  ['a short circuit return allows a write guarded by an independent flag',
    "const it = [x, s].values(); if (flag && it.next()) return; if (other) { const [v = s] = it; v.kv.put('b', 2); }",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['a disjunction can return before a write guarded by its left operand',
    "const it = [s, x].values(); if (flag || !it.next()) return; if (flag) { const [v = s] = it; v.kv.put('b', 2); }",
    'single', ['s:alarm'], []],
  ['a repeated guard cannot reach the write after returning',
    "const it = [s, x].values(); if (flag) { it.next(); return; } if (flag) { const [v = s] = it; v.kv.put('b', 2); }",
    'single', ['s:alarm'], []],
  ['an independent guard can reach a distinct iterator receiver',
    "const it = [x, s].values(); if (flag) { it.next(); return; } if (other) { const [v = s] = it; v.kv.put('b', 2); }",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['a stable receiver alias still needs reachability after a guarded return',
    "const alias = x; const it = [s].values(); if (flag) { it.next(); return; } if (flag) alias.kv.put('b', 2);",
    'single', ['s:alarm'], []],
  ['a present binding value skips a write through the reassigned store',
    "const [v = h.store.kv.put('b', 2)] = (h.store = x, [1]); s.kv.put('c', 3);",
    'single', ['s:alarm,s:c'], []],
  ['an empty binding source executes a write through the reassigned store',
    "const [v = h.store.kv.put('b', 2)] = (h.store = x, []); s.kv.put('c', 3);",
    'multi', ['s:alarm,x:b,s:c'], []],
  ['an opaque spread can supply undefined before a known array entry',
    "const items = Reflect.get({ items: [undefined] }, 'items'); const [v = x.kv.put('b', 2)] = [...items, 1];",
    'multi', ['s:alarm,x:b'], []],
  ['an escaped iterator can advance before the binding default',
    "const it = [1].values(); Reflect.apply(it.next, it, []); const [v = x.kv.put('b', 2)] = it;",
    'multi', ['s:alarm,x:b'], []],
  ['incomplete traversal cannot prove that a later binding default was skipped',
    "const items = [1]; items.length = 10_001; Array.from(items.values()); const [v = x.kv.put('b', 2)] = flag ? [1] : [];",
    'multi', ['s:alarm', 's:alarm,x:b'], []],
  ['unrelated iterator branches preserve a stable receiver alias',
    `const alias = s; ${unrelatedIterators} alias.kv.put('b', 2);`,
    'single', ['s:alarm,s:b'], independentIteratorFlags],
  ['unrelated iterator branches cannot hide a reassigned receiver alias',
    `let alias = s; ${unrelatedIterators} if (flag) alias = x; alias.kv.put('b', 2);`,
    'multi', ['s:alarm,s:b', 's:alarm,x:b'], independentIteratorFlags],
  ['a stable alias chain still distinguishes a different parameter',
    `const original = x; const alias = original; ${unrelatedIterators} alias.kv.put('b', 2);`,
    'multi', ['s:alarm,x:b'], independentIteratorFlags],
] as const;

test('#294 receiver reachability and aliases match native JavaScript', () => {
  for (const [name, body, , expected, extra] of receiverReachabilityCases) {
    const flags = ['flag', 'other', ...extra];
    const source = `(function(s, x, h, ${flags.join(', ')}) { void s.setAlarm(1); ${body} })`;
    const run = new Function(`return ${stripTypeScriptTypes(source)}`)();
    const traces = new Set<string>();
    for (let mask = 0; mask < 2 ** flags.length; mask++) {
      const trace: string[] = [];
      const s = { setAlarm: () => trace.push('s:alarm'), kv: { put: (key: string) => trace.push(`s:${key}`) } };
      const x = { kv: { put: (key: string) => trace.push(`x:${key}`) } };
      run(s, x, { store: s }, ...flags.map((_, i) => Boolean(mask & (1 << i))));
      traces.add(trace.join(','));
    }
    assert.deepEqual([...traces].sort(), [...expected].sort(), name);
  }
});

const issue294: typeof VERDICTS = {};
for (const [name, body, expected, extra = []] of [
  ['write in an assignment default uses the reassigned store',
    "let ignored; [ignored = (h.store = x, h.store.kv.put('b', 2))] = [];", 'multi'],
  ['write in an assignment default can use the alarm store',
    "let ignored; [ignored = (h.store = s, h.store.kv.put('b', 2))] = [];", 'single'],
  ['a present assignment value skips the default',
    "let ignored; [ignored = (h.store = x, h.store.kv.put('b', 2))] = [1]; h.store.kv.put('c', 3);", 'single'],
  ['write in a computed assignment target uses the reassigned store',
    "const target = [0]; [target[(h.store = x, h.store.kv.put('b', 2), 0)]] = [1];", 'multi'],
  ['write in a computed assignment target can use the alarm store',
    "const target = [0]; [target[(h.store = s, h.store.kv.put('b', 2), 0)]] = [1];", 'single'],
  ['the assignment RHS runs before the computed target',
    "const target = [0]; [target[(h.store.kv.put('b', 2), 0)]] = (h.store = x, [1]);", 'multi'],
  ['the assignment RHS runs before the default',
    "let ignored; [ignored = h.store.kv.put('b', 2)] = (h.store = x, []);", 'multi'],
  ['a conditional advance and drain leave the initial item or the default',
    "const it = [s, x].values(); if (flag) { it.next(); Array.from(it); } const [v = s] = it; v.kv.put('b', 2);", 'single'],
  ['conditional drain before argument spread may run the parameter default',
    "const it = [s].values(); if (flag) Array.from(it); function pick(v = x) { return v; } pick(...it).kv.put('b', 2);", 'multi'],
  ['conditional drain before argument spread can keep the alarm store',
    "const it = [s].values(); if (flag) Array.from(it); function pick(v = s) { return v; } pick(...it).kv.put('b', 2);", 'single'],
  ['conditional drain before argument spread may shift a following argument',
    "const it = [s].values(); if (flag) Array.from(it); function pick(v = s) { return v; } pick(...it, x).kv.put('b', 2);", 'multi'],
  ...iteratorReviewCases,
  ...iteratorConversionCases.map(([name, body]) => [name, body, 'multi'] as const),
  ...iteratorConversionControls.map(([name, body]) => [name, body, 'single'] as const),
  ...receiverReachabilityCases.map(([name, body, expected, , extra]) => [name, body, expected, extra] as const),
] as const) {
  issue294[name] = ['run', expected, `
    export function run(s: DurableObjectStorage, x: DurableObjectStorage, flag: boolean, other: boolean${extra.map((flag) => `, ${flag}: boolean`).join('')}) {
      void s.setAlarm(1);
      const h = { store: s };
      ${body}
    }`];
}
const fetchFixture = `
  import { AwsClient } from 'aws4fetch';
  declare const client: AwsClient;
  async function send(method: string) { await client.fetch('url', { method }); }
  export async function read() { await send('GET'); await bucket.delete('a'); }
  export async function write() { await send('PUT'); await bucket.delete('a'); }
  export async function dynamic(method: string) { await send(method); await bucket.delete('a'); }
  export async function changed(method: string) { method = 'DELETE'; await client.fetch('url', { method }); }
  export async function overwritten() { await changed('GET'); await bucket.delete('a'); }
`;
const fetchFile = 'workers/mail-backend/src/synthetic-kofra.ts';
const cases = { ...VERDICTS, ...followUps, ...issue294 };
const { functions: verdictFunctions } = analyzeDurableWrites(ROOT, {
  ...Object.fromEntries(Object.values(cases).map(([, , source], i) => [verdictFile(i), `${verdictHead} ${source}`])),
  [fetchFile]: verdictHead + fetchFixture,
});
test('#253 shared S3 helper follows the HTTP method supplied by each caller', () => {
  for (const name of ['read', 'write', 'dynamic', 'overwritten']) {
    assert.equal(verdictFunctions.find((f) => f.id === `${fetchFile}#${name}`)?.multiStep, name !== 'read', name);
  }
});
for (const [i, [name, [symbol, verdict]]] of Object.entries(cases).entries()) {
  test(`#${name in issue294 ? 294 : name in followUps ? 253 : 163} ${name}`, () => {
    const found = verdictFunctions.find((f) => f.id === `${verdictFile(i)}#${symbol}`);
    assert.equal(found ? (found.multiStep ? 'multi' : 'single') : 'none', verdict);
  });
}

test('fails on real past mistake #98 when generation_holders.review_at is removed', () => {
  const rel = 'workers/mail-backend/src/sweep-ledger.ts';
  const original = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const without98 = original.replaceAll('review_at', 'removed_col');
  const res = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [rel]: without98 });
  assert.equal(res.ok, false);
  assert.ok(
    res.errors.some((e) => e.includes("Declared recovery column 'generation_holders.review_at' not found")),
    res.errors.join('\n'),
  );
});

test('fails on real past mistake #112 when RestorePorts.release or post-commit objects.release returns', () => {
  const recoveryRel = 'workers/mail-backend/src/mailbox-recovery.ts';
  const recoveryOrig = fs.readFileSync(path.join(ROOT, recoveryRel), 'utf8');
  const withRestoreRelease = recoveryOrig.replace(
    'export type RestorePorts = {',
    'export type RestorePorts = {\n  release?(key: string, holder: string): Promise<void>;',
  );
  const r1 = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [recoveryRel]: withRestoreRelease });
  assert.equal(r1.ok, false);
  assert.ok(
    r1.errors.some((e) => e.includes('RestorePorts must not expose `release`')),
    r1.errors.join('\n'),
  );

  const schemaRel = 'workers/mail-backend/src/mailbox-schema.ts';
  const schemaOrig = fs.readFileSync(path.join(ROOT, schemaRel), 'utf8');
  const withoutPendingReleases = schemaOrig.replaceAll('mailbox_pending_releases', 'removed_pending_releases');
  const r2 = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [schemaRel]: withoutPendingReleases });
  assert.equal(r2.ok, false);
  assert.ok(
    r2.errors.some((e) => e.includes("Declared recovery table 'mailbox_pending_releases' not found")),
    r2.errors.join('\n'),
  );
});

test('fails on #117 regression when the link_probes recovery columns are removed, or its gap is declared again', () => {
  const rel = 'workers/mail-backend/migrations/0019_link_probes.sql';
  const original = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const column of ['recover_after', 'next_attempt_at']) {
    const without = original.replaceAll(column, 'removed_col');
    const res = checkDurableWrites(ROOT, DURABLE_WRITE_INVENTORY, ALLOWLISTED_GAP_IDS, { [rel]: without });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes(`Declared recovery column 'link_probes.${column}' not found`)),
      res.errors.join('\n'),
    );
  }

  const id = 'packages/link-storage/src/check.ts#checkLinkLocation';
  const asGap: Record<string, DurableWriteEntry> = {
    ...DURABLE_WRITE_INVENTORY,
    [id]: {
      subsystem: 'link-storage',
      stores: ['s3'],
      multiStep: true,
      recovery: { kind: 'tracked_gap', issue: '#117', note: 'reopened' },
      crashTests: ['crash-link-storage-check'],
    },
  };
  const gapRes = checkDurableWrites(ROOT, asGap, ALLOWLISTED_GAP_IDS);
  assert.equal(gapRes.ok, false);
  assert.ok(
    gapRes.errors.some((e) => e.includes('checkLinkLocation') && e.includes("allowlisted as 'tracked_gap'")),
    gapRes.errors.join('\n'),
  );
});
