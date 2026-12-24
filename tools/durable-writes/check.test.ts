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
