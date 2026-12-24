import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
