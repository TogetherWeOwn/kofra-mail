import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { migrateDirectory } from './fixtures/directory-db.ts';
import type { AlarmPlumbing, CrashPoint } from './fixtures/mailbox-alarm-plumbing.ts';
import type { FixtureMailbox } from './fixtures/mailbox-worker.ts';
import type { MailboxManifest } from '../src/mailbox-recovery.ts';
import { mailboxName } from '../src/mailbox-name.ts';

async function setup(t: TestContext) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./fixtures/mailbox-alarm-plumbing.ts', import.meta.url))],
    bundle: true, external: ['cloudflare:workers'], format: 'esm', platform: 'browser', write: false });
  const runtime = new Miniflare({ modules: [{ type: 'ESModule', path: 'worker.mjs', contents: bundle.outputFiles[0].text }],
    compatibilityDate: '2025-06-01', durableObjects: {
    MAILBOX: { className: 'AlarmPlumbing', useSQLite: true }, SWEEPER: { className: 'UnusedSweeper', useSQLite: true },
    TARGET: { className: 'FixtureMailbox', useSQLite: true }, SWEEP: { className: 'FixtureSweeper', useSQLite: true },
  }, bindings: { MAIL_BACKEND_ENABLED: 'on', MAIL_RECOVERY_ENABLED: 'on', KOFRA_S3_ENDPOINT: 'https://s3.invalid',
    KOFRA_S3_ACCESS_KEY_ID: 'fixture', KOFRA_S3_SECRET_ACCESS_KEY: 'fixture' },
  r2Buckets: { MAIL_STATE: 'shared-state', STATE: 'shared-state', RAW: 'raw-fixture' }, d1Databases: ['DIRECTORY'] });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('DIRECTORY');
  await migrateDirectory(db as unknown as D1Database);
  await db.prepare("INSERT INTO mailboxes (id, workspace_id, user_id, primary_address) VALUES ('mailbox', 'workspace', 'user', 'mailbox@example.test')").run();
  const sources = await runtime.getDurableObjectNamespace('MAILBOX') as unknown as { getByName(name: string): AlarmPlumbing };
  const targets = await runtime.getDurableObjectNamespace('TARGET') as unknown as { getByName(name: string): FixtureMailbox };
  const source = sources.getByName(mailboxName('workspace', 'mailbox'));
  return { source, reconnect: () => sources.getByName(mailboxName('workspace', 'mailbox')), restored: targets.getByName('restored'), bucket: await runtime.getR2Bucket('MAIL_STATE'),
    doId: await source.setup('ready') };
}

async function runWithPromptContinuation(source: AlarmPlumbing) {
  const before = Date.now();
  await source.run();
  const after = Date.now();
  const alarm = await source.alarmAt();
  assert.ok(alarm !== null && alarm >= before + 1000 && alarm <= after + 1000,
    'unfinished backup work must arm a one-second continuation');
}

test('cleanup keeps only live snapshot generations and safe deltas; restore still matches', async t => {
  const { source, restored, bucket, doId } = await setup(t);
  const prefix = `journal/${doId}/`;
  const manifest = async () => {
    const obj = await bucket.get(`${prefix}manifest.json`);
    assert.ok(obj);
    return await obj.json() as MailboxManifest;
  };
  const generation = (key: string) => key.slice(0, -'head.json'.length);
  const keys = async (scan: string) => (await bucket.list({ prefix: scan })).objects.map(obj => obj.key);
  await source.addLabel('first');
  await source.run();
  const first = (await manifest()).snapshot_key;
  assert.ok(first);
  assert.deepEqual(await keys(generation(first)), [generation(first) + '1.json', first]);
  await source.addLabel('second');
  await source.setSnapshotDeadline(0);
  await source.run();
  const second = (await manifest()).snapshot_key;
  assert.ok(second);
  assert.notEqual(second, first);
  assert.deepEqual(await keys(generation(first)), []);
  assert.deepEqual(await keys(generation(second)), [generation(second) + '1.json', second]);

  await source.addLabel('from-delta');
  await source.run();
  const current = await manifest();
  assert.equal(current.delta_keys.length, 1);
  const range = (seq: number) => `${String(seq).padStart(16, '0')}-${String(seq).padStart(16, '0')}.json`;
  const foreign = `${prefix}deltas/00000000-0000-4000-8000-000000000000/${range(current.last_seq + 1)}`;
  const future = `${prefix}deltas/${current.incarnation}/${range(current.last_seq + 1)}`;
  const obsolete = `${prefix}deltas/${current.incarnation}/${range(1)}`;
  for (const key of [foreign, future, obsolete]) await bucket.put(key, 'unused');
  await source.run();
  assert.deepEqual(await keys(`${prefix}deltas/`), [foreign, current.delta_keys[0], future, obsolete].sort());
  await source.setSnapshotDeadline(0);
  await source.run();
  assert.deepEqual(await keys(`${prefix}deltas/`), [future]);
  const third = (await manifest()).snapshot_key;
  assert.ok(third && third !== second);
  assert.deepEqual(await keys(generation(second)), []);
  await restored.restoreBackup(doId, []);
  assert.deepEqual(JSON.parse(await restored.state()).labels, JSON.parse(await source.labels()));
});

test('cleanup lists only after a snapshot switch or while a listing is unfinished', async t => {
  const { source, bucket, doId } = await setup(t);
  await source.run();
  const orphan = `journal/${doId}/snapshots/00000000-0000-4000-8000-000000000000/`;
  for (let i = 1; i <= 105; i++) await bucket.put(`${orphan}${i}.json`, 'unused');
  for (let i = 0; i < 2; i++) {
    await source.run();
    assert.equal(await source.listCalls(), 0, 'an alarm without a switch or cleanup cursor must not list');
  }
  assert.equal((await bucket.list({ prefix: orphan })).objects.length, 105);

  await source.setSnapshotDeadline(0);
  await runWithPromptContinuation(source);
  assert.ok(await source.listCalls() > 0, 'the snapshot switch starts cleanup');
  const remaining = (await bucket.list({ prefix: orphan })).objects.length;
  assert.ok(remaining >= 5 && remaining < 105, 'the switch deletes at most 100 artifacts');
  await source.run();
  assert.ok(await source.listCalls() > 0, 'cleanup resumes without another switch');
  assert.equal((await bucket.list({ prefix: orphan })).objects.length, 0);
  await source.run();
  assert.equal(await source.listCalls(), 0, 'completed cleanup does not leave a cursor');
});

test('cleanup after another incarnation took the manifest deletes none of its unpublished work', async t => {
  const { source, bucket, doId } = await setup(t);
  const prefix = `journal/${doId}/`;
  const incarnation = crypto.randomUUID();
  const seq = '1'.padStart(16, '0');
  const pending = [`${prefix}deltas/${incarnation}/${seq}-${seq}.json`, `${prefix}snapshots/${crypto.randomUUID()}/1.json`];
  for (const key of pending) await bucket.put(key, '[]');
  await source.addLabel('first');
  await source.takeoverAfterNextSnapshotSwitch(incarnation);
  await source.run();
  for (const key of pending) assert.ok(await bucket.head(key), `${key} survives`);
});

test('losing the manifest and an uploaded page mid-snapshot republishes a complete snapshot', { timeout: 30_000 }, async t => {
  const { source, restored, bucket, doId } = await setup(t);
  const prefix = `journal/${doId}/`;
  const manifestKey = `${prefix}manifest.json`;
  const labelCount = 8193;
  await source.seedLabels(labelCount);
  await source.setSnapshotDeadline(Date.now() + 60_000);
  await source.run();
  await source.run();
  const flushed = await bucket.get(manifestKey);
  assert.ok(flushed);
  assert.equal((await flushed.json() as MailboxManifest).last_seq, labelCount);
  await source.setSnapshotDeadline(0);
  await runWithPromptContinuation(source);
  const staged = (await bucket.list({ prefix: `${prefix}snapshots/` })).objects.map(obj => obj.key);
  assert.equal(staged.length, 128, 'the first alarm leaves a partially uploaded snapshot');
  const firstPage = staged.find(key => key.endsWith('/1.json'));
  assert.ok(firstPage);
  const previous = await bucket.get(manifestKey);
  assert.ok(previous);
  assert.equal((await previous.json() as MailboxManifest).snapshot_key, null);
  await bucket.delete([manifestKey, firstPage]);

  let recreated = await bucket.get(manifestKey);
  for (let i = 0; i < 4 && !recreated; i++) {
    await source.run();
    recreated = await bucket.get(manifestKey);
  }
  assert.ok(recreated, 'publication recreates the manifest');
  const { snapshot_key: headKey } = await recreated.json() as MailboxManifest;
  assert.ok(headKey);
  const head = await bucket.get(headKey);
  assert.ok(head);
  assert.equal((await head.json() as { pages: number }).pages, 129);
  const generation = headKey.slice(0, -'head.json'.length);
  const available = new Set((await bucket.list({ prefix: generation })).objects.map(obj => obj.key));
  const missing = Array.from({ length: 129 }, (_, i) => i + 1).filter(page => !available.has(`${generation}${page}.json`));
  assert.deepEqual(missing, [], 'the recreated snapshot contains every numbered page');
  assert.notEqual(`${generation}1.json`, firstPage, 'recovery uses a new snapshot generation');

  await restored.restoreBackup(doId, []);
  const expected = JSON.parse(await source.labels());
  assert.equal(expected.length, labelCount);
  assert.deepEqual(JSON.parse(await restored.labels()), expected);
});

test('re-establishing a lost manifest never replaces one that appeared meanwhile', async t => {
  const { source, bucket, doId } = await setup(t);
  const manifestKey = `journal/${doId}/manifest.json`;
  await source.addLabel('first');
  await source.run();
  await bucket.delete(manifestKey);
  const rival = JSON.stringify({ version: 2, incarnation: crypto.randomUUID(), rev: 1, snapshot_key: null, delta_keys: [],
    last_seq: 0, delivery_cursor: 0, last_chain: '' } satisfies MailboxManifest);
  await source.rivalManifestAtNextSnapshotHead(rival);
  await source.run();
  assert.equal(await (await bucket.get(manifestKey))?.text(), rival);
});

test('a send barrier never re-establishes a lost manifest; only the backup lane does', async t => {
  const { source, bucket, doId } = await setup(t);
  const manifestKey = `journal/${doId}/manifest.json`;
  await source.addLabel('first');
  await source.run();
  await bucket.delete(manifestKey);
  await source.addLabel('second');
  assert.equal(await source.publishBarrier(), false);
  assert.equal(await bucket.head(manifestKey), null);
  await source.run();
  assert.ok(await bucket.head(manifestKey));
});

test('a barrier publish waits for the backup lane instead of racing its manifest ETag', async t => {
  const { source } = await setup(t);
  await source.addLabel('first');
  await source.run();
  await source.addLabel('second');
  await source.holdNextDeltaPut();
  const run = source.run();
  await source.deltaPutHeld();
  const barrier = source.publishBarrier();
  await source.releaseDeltaPut();
  await run;
  assert.equal(await barrier, true);
  assert.equal(await source.conflict(), null);
});

test('a publish in flight when another incarnation takes the mailbox cannot write its lifecycle back', async t => {
  const { source } = await setup(t);
  await source.addLabel('first');
  await source.run();
  await source.addLabel('second');
  await source.holdNextDeltaPut();
  const run = source.run();
  await source.deltaPutHeld();
  const incarnation = await source.reincarnate();
  await source.releaseDeltaPut();
  await run.catch(() => {});
  const life = await source.lifecycle();
  assert.equal(life?.state, 'restoring');
  assert.equal(life?.incarnation, incarnation);
});

async function backup(bucket: Awaited<ReturnType<typeof setup>>['bucket'], doId: string) {
  const prefix = `journal/${doId}/`;
  const found = await bucket.get(`${prefix}manifest.json`);
  assert.ok(found);
  const manifest = await found.json() as MailboxManifest;
  const keys = async (kind: string) => (await bucket.list({ prefix: `${prefix}${kind}/` })).objects.map(obj => obj.key);
  return { manifest, snapshots: await keys('snapshots'), deltas: await keys('deltas') };
}

async function assertOnlyActive(bucket: Awaited<ReturnType<typeof setup>>['bucket'], doId: string, replaced: string) {
  const { manifest, snapshots, deltas } = await backup(bucket, doId);
  assert.ok(manifest.snapshot_key && manifest.snapshot_key !== replaced, 'a new snapshot is active');
  const active = manifest.snapshot_key.slice(0, -'head.json'.length);
  assert.ok(snapshots.includes(manifest.snapshot_key) && snapshots.includes(`${active}1.json`), 'the active snapshot is whole');
  assert.deepEqual(snapshots.filter(key => !key.startsWith(active)), [], 'no replaced snapshot is left');
  assert.deepEqual(deltas, manifest.delta_keys, 'no replaced delta is left');
}

test('cleanup follows a snapshot that switched at the same timestamp as the last one', async t => {
  const { source, restored, bucket, doId } = await setup(t);
  await source.freezeClock(Date.now());
  await source.addLabel('first');
  await source.run();
  const first = (await backup(bucket, doId)).manifest.snapshot_key!;
  await source.addLabel('second');
  await source.setSnapshotDeadline(0);
  await source.run();
  await source.run();
  await assertOnlyActive(bucket, doId, first);
  await source.run();
  assert.equal(await source.listCalls(), 0, 'finished cleanup leaves no cursor');
  await source.freezeClock(null);
  await restored.restoreBackup(doId, []);
  assert.deepEqual(JSON.parse(await restored.labels()), JSON.parse(await source.labels()));
});

type CrashState = { instance: string; pending: CrashPoint | null; crashes: CrashPoint[] };

async function crashRun(box: AlarmPlumbing, reconnect: () => AlarmPlumbing, point: CrashPoint) {
  const before = JSON.parse(await box.crashState()) as CrashState;
  await box.crashNextAt(point);
  const error = await box.run().then(() => null, (reason: unknown) => reason);
  const next = reconnect();
  const after = JSON.parse(await next.crashState()) as CrashState;
  assert.deepEqual(after.crashes, [...before.crashes, point], `the crash at ${point} happened`);
  assert.equal(after.pending, null);
  assert.ok(error, 'the interrupted alarm failed');
  assert.notEqual(after.instance, before.instance, 'the mailbox restarted');
  return next;
}

// A switch and a deletion each happen once per snapshot, so a repeat interrupts a later step of the recovery.
for (const sequence of [
  ['page'], ['manifest'], ['committed'], ['marked'], ['listed'], ['deleted'],
  ['page', 'page', 'page'],
  ['manifest', 'committed', 'marked'],
  ['committed', 'committed', 'committed'],
  ['marked', 'marked', 'marked'],
  ['listed', 'listed', 'listed'],
  ['deleted', 'listed', 'marked'],
  ['page', 'manifest', 'committed', 'marked', 'listed', 'deleted'],
] satisfies CrashPoint[][]) {
  test(`cleanup finishes after a crash at each of: ${sequence.join(', ')}`, async t => {
    const { source, reconnect, restored, bucket, doId } = await setup(t);
    await source.addLabel('first');
    await source.run();
    const first = (await backup(bucket, doId)).manifest.snapshot_key!;
    await source.addLabel('second');
    await source.setSnapshotDeadline(0);
    let box = source;
    for (const point of sequence) box = await crashRun(box, reconnect, point);
    const { crashes } = JSON.parse(await box.crashState()) as CrashState;
    assert.deepEqual(crashes, sequence);
    t.diagnostic(`crashed at: ${crashes.join(', ')}`);
    for (let i = 0; i < 3; i++) await box.run();
    await assertOnlyActive(bucket, doId, first);
    await box.run();
    assert.equal(await box.listCalls(), 0, 'finished cleanup leaves no cursor');
    await restored.restoreBackup(doId, []);
    assert.deepEqual(JSON.parse(await restored.labels()), JSON.parse(await box.labels()));
  });
}

for (const at of ['mark', 'manifest read'] as const) {
  test(`cleanup survives a send barrier that publishes at the ${at}`, async t => {
    const { source, bucket, doId } = await setup(t);
    await source.addLabel('first');
    await source.run();
    const first = (await backup(bucket, doId)).manifest.snapshot_key!;
    await source.addLabel('second');
    await source.setSnapshotDeadline(0);
    await source.commitBarrierBeforeCleanup(at);
    await source.run();
    assert.equal((await backup(bucket, doId)).manifest.delta_keys.length, 1, 'the barrier published');
    await source.run();
    await assertOnlyActive(bucket, doId, first);
  });
}

test('a snapshot upload already under way without a cursor is still cleaned up after a crash', { timeout: 30_000 }, async t => {
  const { source, reconnect, bucket, doId } = await setup(t);
  await source.addLabel('first');
  await source.run();
  const first = (await backup(bucket, doId)).manifest.snapshot_key!;
  await source.seedLabels(8193);
  await source.setSnapshotDeadline(0);
  await source.run();
  assert.equal(await source.listCalls(), 0, 'cleanup waits for the snapshot upload');
  assert.equal((await backup(bucket, doId)).manifest.snapshot_key, first, 'the upload is unfinished');
  await source.dropCleanupCursor();
  const box = await crashRun(source, reconnect, 'committed');
  for (let i = 0; i < 3; i++) await box.run();
  await assertOnlyActive(bucket, doId, first);
});
