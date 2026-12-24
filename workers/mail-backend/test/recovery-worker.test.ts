import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response, type Request } from 'miniflare';
import type { MailboxManifest } from '../src/mailbox-recovery.ts';
import { migrateDirectory, seedDirectory } from './fixtures/directory-db.ts';
import type { RecoveryMailbox, RecoverySweeper } from './fixtures/recovery-worker.ts';

const workspace = 'workspace';
const mailboxes = ['a', 'b', 'c', 'd', 'e', 'transient', 'permanent', 'thread', 'missing', 'size', 'legacy', 'collected',
  'replay-missing', 'replay-refused', 'replay-ambiguous', 'retention', 'draft-only', 'alert-rotation', 'stuck',
  'prune-pages', 'prune-cursor', 'prune-uncovered', 'prune-covered', 'lost-watermark', 'restore-window', 'incomplete-backup',
  'redrive-failed', 'redrive-stuck', 'redrive-queued', 'bootstrap-fence', 'lost-manifest-put', 'reset-expiry', 'unpublished-loss', 'resend',
  'resend-restore', 'purge-peer', 'purge-before-1', 'purge-after-1', 'purge-before-2', 'purge-after-2', 'purge-deltas', 'purge-snapshot',
  'purge-unpublished', 'purge-reindex'];
const queue = 'recovery-delivery';
let mf: Miniflare;
let db: D1Database;
let state: Awaited<ReturnType<Miniflare['getR2Bucket']>>;
let sweepers: { getByName(name: string): RecoverySweeper };
let boxes: { idFromName(name: string): { toString(): string }; getByName(name: string): RecoveryMailbox };
let seq = 0;
const objects = new Map<string, ArrayBuffer>();
const unavailable = new Set<string>();
let refusePut: 'raw' | 'att' | undefined;
const refusedPuts: string[] = [];
const missingBuckets = new Set<string>();
const failedReads = new Map<string, number>();
const alerts: Array<{ source: string; key: string; title: string }> = [];
const refusedAlerts: typeof alerts = [];
const refusedAlertKeys = new Set<string>();
const alarmEvents = new EventTarget();

function barrier() {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return { reached: reached.promise, release: release.resolve, async wait() {
    reached.resolve();
    await release.promise;
  } };
}
let completeGate: ReturnType<typeof barrier> | undefined;
let manifestPutGate: ReturnType<typeof barrier> | undefined;
let restoreFenceGate: ReturnType<typeof barrier> | undefined;
const pausedReads = new Map<string, ReturnType<typeof barrier>>();

before(async () => {
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL('./fixtures/recovery-worker.ts', import.meta.url))],
    bundle: true, loader: { '.wasm': 'empty' }, external: ['cloudflare:workers'], format: 'esm', platform: 'browser', write: false,
  });
  mf = new Miniflare({
    name: 'recovery-fixture', compatibilityDate: '2025-06-01',
    modules: [{ type: 'ESModule', path: 'recovery-fixture.mjs', contents: compiled.outputFiles[0].text }],
    bindings: {
      MAIL_BACKEND_ENABLED: 'on', MAIL_RECOVERY_ENABLED: 'on', DELIVERY_QUEUE_NAME: queue,
      DEAD_LETTER_QUEUE_NAME: 'recovery-dlq', KOFRA_S3_ENDPOINT: 'https://storage.example.test',
      KOFRA_S3_ACCESS_KEY_ID: 'fixture-access', KOFRA_S3_SECRET_ACCESS_KEY: 'fixture-signing',
    },
    d1Databases: ['DIRECTORY'], r2Buckets: ['MAIL_STATE'], queueProducers: { DELIVER: queue },
    durableObjects: {
      MAILBOX: { className: 'RecoveryMailbox', useSQLite: true },
      SWEEPER: { className: 'RecoverySweeper', useSQLite: true },
    },
    serviceBindings: {
      RECOVERY_ADMIN: { name: 'recovery-fixture', entrypoint: 'MailAdmin' },
      RECOVERY_GATE: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path === '/alarm-completed') {
          alarmEvents.dispatchEvent(new Event('alarm-completed'));
        } else {
          const gate = path === '/manifest-put' ? manifestPutGate : path === '/restore-fence' ? restoreFenceGate : completeGate;
          assert.ok(gate, `missing gate for ${path}`);
          await gate.wait();
        }
        return new Response(null, { status: 204 });
      },
      ALERTS: async (request: Request) => {
        const alert = await request.json() as typeof alerts[number];
        if (refusedAlertKeys.has(alert.key)) {
          refusedAlerts.push(alert);
          return new Response(null, { status: 503 });
        }
        alerts.push(alert);
        return new Response(null, { status: 204 });
      },
    },
    outboundService: async (request: Request) => {
      const url = new URL(request.url);
      if (url.origin !== 'https://storage.example.test') return new Response(null, { status: 403 });
      if (request.method === 'PUT') {
        if (refusePut && url.pathname.startsWith(objectPath(`${refusePut}/`))) {
          refusedPuts.push(url.pathname.slice(objectPath('').length));
          return new Response(null, { status: 503 });
        }
        objects.set(url.pathname, await request.arrayBuffer());
        return new Response(null, { status: 200 });
      }
      if (request.method !== 'GET') return new Response(null, { status: 405 });
      if (unavailable.has(url.pathname)) {
        failedReads.set(url.pathname, (failedReads.get(url.pathname) ?? 0) + 1);
        return new Response(null, { status: 503 });
      }
      if (missingBuckets.has(url.pathname)) {
        return new Response('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchBucket</Code></Error>', { status: 404 });
      }
      await pausedReads.get(url.pathname)?.wait();
      const body = objects.get(url.pathname);
      return body ? new Response(body, { headers: { 'content-length': String(body.byteLength) } })
        // The bridge answers a missing key with an S3 NoSuchKey error document.
        : new Response('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    },
  });
  db = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  await migrateDirectory(db);
  await seedDirectory(db, workspace, mailboxes);
  boxes = await mf.getDurableObjectNamespace('MAILBOX') as unknown as typeof boxes;
  sweepers = await mf.getDurableObjectNamespace('SWEEPER') as unknown as typeof sweepers;
  state = await mf.getR2Bucket('MAIL_STATE');
});
after(() => mf?.dispose());

const nameOf = (id: string) => JSON.stringify([workspace, id]);
const box = (id: string) => boxes.getByName(nameOf(id));
// Miniflare's RPC transport wraps returned objects in inspector proxies.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const manifestKey = (id: string) => `journal/${boxes.idFromName(nameOf(id))}/manifest.json`;
const objectPath = (rawKey: string) => `/mail-${workspace}/${rawKey}`;
const request = (path: string, options?: Parameters<Miniflare['dispatchFetch']>[1]) =>
  mf.dispatchFetch(`http://fixture.local${path}`, options);

async function ingest(mailbox: string, subject: string, mime = `\r\nBody of ${subject}\r\n`) {
  const raw = `Message-ID: <fixture-${++seq}@example.test>\r\nFrom: sender@example.test\r\nSubject: ${subject}\r\n${mime}`;
  const to = `${mailbox}@example.test`;
  const response = await request('/email', { method: 'POST', body: raw,
    headers: { 'x-to': to, 'content-length': String(Buffer.byteLength(raw)) } });
  assert.equal(response.status, 202, await response.text());
  const delivery = await db.prepare('SELECT id FROM deliveries WHERE envelope_to = ? ORDER BY rowid DESC LIMIT 1')
    .bind(to).first<{ id: string }>();
  assert.ok(delivery);
  return delivery.id;
}

async function delivery(id: string) {
  const row = await db.prepare('SELECT state, attempts, raw_key, next_attempt_at FROM deliveries WHERE id = ?').bind(id)
    .first<{ state: string; attempts: number; raw_key: string; next_attempt_at: number }>();
  assert.ok(row);
  return row;
}

async function consume(id: string, pause = false) {
  const response = await request(`/deliver?id=${id}&owner=queue-${++seq}${pause ? '&pause' : ''}`);
  assert.equal(response.status, 200);
  return await response.json() as { disposition: 'ack' | 'retry'; completed: boolean | null };
}

async function redrive(id: string) {
  const response = await request(`/redrive?id=${id}`);
  assert.equal(response.status, 200);
  return await response.json();
}

async function ingestDone(mailbox: string, subject: string) {
  const id = await ingest(mailbox, subject);
  assert.equal((await consume(id)).disposition, 'ack');
  assert.equal((await delivery(id)).state, 'done');
  return id;
}

async function ageCompleted(ids: string[], firstDoneAt: number) {
  const result = await db.prepare(`UPDATE deliveries SET done_at = ?1 + CAST(aged.key AS INTEGER),
    created_at = ?1 + CAST(aged.key AS INTEGER) FROM json_each(?2) AS aged
    WHERE deliveries.id = aged.value AND deliveries.state = 'done'`).bind(firstDoneAt, JSON.stringify(ids)).run();
  assert.equal(result.meta.changes, ids.length);
}

async function retainedDone(ids: string[]) {
  const { results } = await db.prepare(`SELECT id FROM deliveries WHERE id IN (SELECT value FROM json_each(?))
    AND state = 'done' ORDER BY done_at`).bind(JSON.stringify(ids)).all<{ id: string }>();
  return results.map(row => row.id);
}

const backupDoneAt = (mailbox: string) => db.prepare('SELECT backup_done_at FROM mailboxes WHERE workspace_id = ? AND id = ?')
  .bind(workspace, mailbox).first<number>('backup_done_at');
const agedDoneAt = () => Date.now() - 36 * 24 * 60 * 60 * 1000;

async function makeDue(id: string) {
  await db.prepare('UPDATE deliveries SET next_attempt_at = 0 WHERE id = ?').bind(id).run();
}

async function requeue(id: string) {
  await makeDue(id);
  assert.equal((await request('/scheduled')).status, 204);
  assert.equal((await consume(id)).disposition, 'ack');
  assert.equal((await delivery(id)).state, 'done');
}

async function advance(mailbox: string, until: (life: Awaited<ReturnType<RecoveryMailbox['lifecycle']>>) => boolean) {
  const target = box(mailbox);
  for (let i = 0; i < 100; i++) {
    const life = await target.lifecycle();
    if (until(life)) return;
    await target.runAlarm();
  }
  assert.fail(`Restore did not reach its checkpoint: ${JSON.stringify(await target.lifecycle())}`);
}

const untilReady = (mailbox: string) => advance(mailbox, life => life?.state === 'ready');

async function flush(mailbox: string) {
  const target = box(mailbox);
  for (let i = 0; i < 30; i++) {
    await target.runAlarm();
    const life = await target.lifecycle();
    if (life?.state === 'ready' && !life.upload && await target.isFlushed()) return;
  }
  assert.fail(`Mailbox did not flush: ${JSON.stringify(await target.lifecycle())}`);
}

async function readObject(key: string) {
  const object = await state.get(key);
  assert.ok(object, `Missing R2 object: ${key}`);
  return Buffer.from(await object.arrayBuffer());
}

async function captureBackup(mailbox: string) {
  const key = manifestKey(mailbox);
  const bytes = await readObject(key);
  const manifest = JSON.parse(bytes.toString()) as MailboxManifest;
  const artifacts = new Map<string, Buffer>();
  const snapshot = manifest.snapshot_key;
  assert.ok(snapshot, 'Expected a published snapshot');
  const head = await readObject(snapshot);
  artifacts.set(snapshot, head);
  const { pages } = JSON.parse(head.toString()) as { pages: number };
  assert.ok(pages > 0);
  for (let i = 1; i <= pages; i++) {
    const page = snapshot.replace(/head\.json$/, `${i}.json`);
    artifacts.set(page, await readObject(page));
  }
  for (const delta of manifest.delta_keys) artifacts.set(delta, await readObject(delta));
  return { key, bytes, manifest, artifacts, pages };
}

async function waitForBarrier(gate: ReturnType<typeof barrier>, operation: Promise<unknown>, label: string) {
  await Promise.race([gate.reached, operation.then(() => assert.fail(`${label} returned before reaching its barrier`)),
    new Promise<never>((_, reject) => AbortSignal.timeout(5_000).addEventListener('abort',
      () => reject(new Error(`${label} did not reach its barrier`)), { once: true }))]);
}

const limits = { timeout: 25_000 };

test('a bootstrap request survives the in-flight Outbox.bumpRecoveryEpoch call', limits, async () => {
  const mailbox = 'bootstrap-fence';
  const target = box(mailbox);
  const id = await ingestDone(mailbox, 'Retained during fence');
  await target.wipe();
  assert.equal(await target.restoreFromBackup(workspace, mailbox), 'restoring');
  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'fence');

  const gate = barrier();
  restoreFenceGate = gate;
  const run = target.runAlarmWithPausedFence();
  try {
    await waitForBarrier(gate, run, 'restore fence');
    await state.delete(manifestKey(mailbox));
    assert.equal(await target.restoreFromBackup(workspace, mailbox, true), 'restoring');
  } finally {
    gate.release();
    try { await run; }
    finally { restoreFenceGate = undefined; }
  }
  const life = await target.lifecycle();
  assert.ok(life?.state === 'restoring' && life.phase === 'takeover');
  assert.equal(life.bootstrap, true, 'the D1 fence must preserve the stored bootstrap request');
  await untilReady(mailbox);
  assert.deepEqual(plain((await target.dump()).messages).map(message => message.id), [id],
    'bootstrap indexed the retained message, rather than recording a skipped receipt');
  assert.ok(await state.head(manifestKey(mailbox)), 'bootstrap recreated the missing manifest');
});

test('a wiped mailbox cannot replace its backup before restore; old state and new delivery survive', limits, async () => {
  const mailbox = 'a';
  const target = box(mailbox);
  const old = await ingestDone(mailbox, 'First report');
  await target.setLabel(workspace, mailbox, 'triage', 'Needs triage');
  await target.setFlags(workspace, mailbox, old, 3, ['triage']);
  await target.saveDraft(workspace, mailbox, 'draft', Uint8Array.from(new TextEncoder().encode('Saved draft body')));
  await target.forceSnapshot();
  await flush(mailbox);
  await target.setLabel(workspace, mailbox, 'later', 'Later');
  await target.setFlags(workspace, mailbox, old, 7, ['triage', 'later']);
  const second = await ingestDone(mailbox, 'Older invoice');
  await flush(mailbox);
  const source = plain(await target.dump());
  assert.deepEqual(source.messages.find(row => row.id === old)?.flags, 7);
  assert.deepEqual(source.messages.find(row => row.id === old)?.labels, '["later","triage"]');
  const backup = await captureBackup(mailbox);
  assert.ok(backup.manifest.delta_keys.length > 0);

  await target.wipe();
  const incoming = await ingest(mailbox, 'Brand new');
  await consume(incoming);
  await target.runAlarm();
  assert.equal((await readObject(backup.key)).equals(backup.bytes), true, 'post-wipe delivery/alarm rewrote the last good manifest');
  const pending = await delivery(incoming);
  assert.deepEqual([pending.state, pending.attempts], ['pending', 0]);
  await target.restoreFromBackup(workspace, mailbox);
  await untilReady(mailbox);
  const manifest = JSON.parse((await readObject(backup.key)).toString()) as MailboxManifest;
  assert.deepEqual([manifest.snapshot_key, manifest.delta_keys, manifest.last_seq, manifest.delivery_cursor],
    [backup.manifest.snapshot_key, backup.manifest.delta_keys, backup.manifest.last_seq, backup.manifest.delivery_cursor]);
  for (const [key, bytes] of backup.artifacts) {
    assert.equal((await readObject(key)).equals(bytes), true, `restore overwrote ${key}`);
  }
  const durable = ({ messages, labels, drafts }: typeof source) => ({
    messages: messages.map(({ subject: _derived, ...message }) => message), labels, drafts,
  });
  assert.deepEqual(durable(plain(await target.dump())), durable(source));
  const draftBytes = objects.get(objectPath(source.drafts[0].raw_key));
  assert.ok(draftBytes);
  assert.equal(Buffer.from(draftBytes).toString(), 'Saved draft body');

  await requeue(incoming);
  await flush(mailbox);
  const restored = plain(await target.dump());
  assert.deepEqual({ ...restored, messages: restored.messages.filter(row => row.id !== incoming) }, source);
  assert.deepEqual(await target.search('report'), [old]);
  assert.deepEqual(await target.search('invoice'), [second]);
  assert.deepEqual(await target.search('new'), [incoming]);
});

test('a completion held across wipe and final replay read is fenced and re-driven', limits, async () => {
  const mailbox = 'b';
  const target = box(mailbox);
  const old = await ingestDone(mailbox, 'Before');
  await target.forceSnapshot();
  await flush(mailbox);
  const incoming = await ingest(mailbox, 'Paused');
  const gate = completeGate = barrier();
  const inFlight = consume(incoming, true);
  try {
    await waitForBarrier(gate, inFlight, 'Outbox.complete');
    assert.equal((await delivery(incoming)).state, 'pending');
    assert.deepEqual(await target.search('paused'), [incoming]);
    await target.wipe();
    await target.restoreFromBackup(workspace, mailbox);
    await untilReady(mailbox);
    assert.deepEqual((await target.dump()).messages.map(row => row.id), [old]);
  } finally {
    gate.release();
  }
  const stale = await inFlight;
  completeGate = undefined;
  assert.deepEqual([stale.completed, (await delivery(incoming)).state], [false, 'pending']);
  await requeue(incoming);
  assert.deepEqual(await target.search('paused'), [incoming]);
  assert.deepEqual((await target.dump()).messages.map(row => row.id).sort(), [old, incoming].sort());
});

test('zero-budget restore persists snapshot and delta progress across re-kicks', limits, async () => {
  const mailbox = 'c';
  const target = box(mailbox);
  const ids = [await ingestDone(mailbox, 'Alpha'), await ingestDone(mailbox, 'Beta')];
  const label = (i: number) => `l${String(i).padStart(3, '0')}`;
  for (let i = 0; i < 150; i++) await target.setLabel(workspace, mailbox, label(i), `Label ${i}`);
  await target.forceSnapshot();
  await flush(mailbox);
  for (let i = 0; i < 70; i++) await target.setFlags(workspace, mailbox, ids[i % ids.length], i, [label(i)]);
  await flush(mailbox);
  const source = plain(await target.dump());
  const backup = await captureBackup(mailbox);
  assert.ok(backup.pages > 1 && backup.manifest.delta_keys.length > 1);

  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  assert.equal((await target.lifecycle())?.state, 'restoring', 'restore did not yield to its alarm');
  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'snapshot' && life.page === 1);
  const snapshotProgress = plain(await target.lifecycle());
  assert.ok(snapshotProgress?.state === 'restoring' && snapshotProgress.phase === 'snapshot' && snapshotProgress.rowNo > 0);
  await target.restoreFromBackup(workspace, mailbox);
  assert.deepEqual(plain(await target.lifecycle()), snapshotProgress);

  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'deltas' && life.delta === 1);
  const deltaProgress = plain(await target.lifecycle());
  await target.restoreFromBackup(workspace, mailbox);
  assert.deepEqual(plain(await target.lifecycle()), deltaProgress);
  await untilReady(mailbox);
  await flush(mailbox);
  assert.deepEqual(plain(await target.dump()), source);
  assert.deepEqual(await target.search('alpha'), [ids[0]]);
  assert.deepEqual(await target.search('beta'), [ids[1]]);
});

test('delivery at seven attempts is deferred unchanged during actual replay and indexes afterwards', limits, async () => {
  const mailbox = 'd';
  const target = box(mailbox);
  await ingestDone(mailbox, 'Snapshot');
  await target.forceSnapshot();
  await flush(mailbox);
  const replay = await ingestDone(mailbox, 'Retained');
  const incoming = await ingest(mailbox, 'While restoring');
  await db.prepare('UPDATE deliveries SET attempts = 7 WHERE id = ?').bind(incoming).run();
  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'deliveries');
  const gate = barrier();
  const path = objectPath((await delivery(replay)).raw_key);
  pausedReads.set(path, gate);
  const restoring = target.runAlarm();
  try {
    await waitForBarrier(gate, restoring, 'Restore raw replay');
    await consume(incoming);
  } finally {
    pausedReads.delete(path);
    gate.release();
  }
  await restoring;
  const pending = await delivery(incoming);
  assert.deepEqual([pending.state, pending.attempts], ['pending', 7]);
  await untilReady(mailbox);
  await requeue(incoming);
  assert.equal((await delivery(incoming)).attempts, 7);
  assert.deepEqual(await target.search('while'), [incoming]);
});

test('wipe before any backup alarm restores from the baseline and retained deliveries', limits, async () => {
  const mailbox = 'e';
  const target = box(mailbox);
  const incoming = await ingestDone(mailbox, 'Only message');
  const baseline = await state.get(manifestKey(mailbox));
  await target.wipe();
  assert.equal(await target.restoreError(workspace, mailbox), null);
  await untilReady(mailbox);
  const manifest = await baseline?.json() as MailboxManifest | undefined;
  assert.ok(manifest);
  assert.deepEqual([manifest.snapshot_key, manifest.delta_keys, manifest.last_seq, manifest.delivery_cursor], [null, [], 0, 0]);
  assert.deepEqual((await target.dump()).messages.map(row => row.id), [incoming]);
  assert.deepEqual(await target.search('only'), [incoming]);
});

test('G-H1: a successful mailbox alarm prunes a covered aged delivery, and restore keeps it', limits, async () => {
  const mailbox = 'retention';
  const target = box(mailbox);
  const key = manifestKey(mailbox);
  const id = await ingestDone(mailbox, 'Retained beyond cutoff');
  assert.deepEqual(await target.search('cutoff'), [id]);
  const baseline = await readObject(key);
  assert.equal((JSON.parse(baseline.toString()) as MailboxManifest).last_seq, 0);

  const doneAt = Date.now() - 36 * 24 * 60 * 60 * 1000;
  await db.prepare('UPDATE deliveries SET created_at = ?1, done_at = ?1 WHERE id = ?2').bind(doneAt, id).run();
  const retained = () => db.prepare('SELECT state FROM deliveries WHERE id = ?').bind(id).first<string>('state');
  const watermark = () => db.prepare('SELECT backup_done_at FROM mailboxes WHERE workspace_id = ? AND id = ?')
    .bind(workspace, mailbox).first<number>('backup_done_at');

  assert.equal((await request('/scheduled')).status, 204);
  assert.equal(await retained(), 'done', 'cron pruned the only replay record before publication');
  assert.equal(await watermark(), 0);
  assert.deepEqual(await readObject(key), baseline);

  const publishAlarm = async () => {
    const alarmCompleted = once(alarmEvents, 'alarm-completed', { signal: AbortSignal.timeout(5_000) });
    await Promise.all([target.expeditePublicationAlarm(), alarmCompleted]);
  };

  await target.failNextManifestPut();
  await publishAlarm();
  assert.equal(await target.refusedManifestPuts(), 1, 'the alarm attempted to publish the manifest');
  assert.deepEqual(await readObject(key), baseline, 'the failed PUT left the previous manifest live');
  assert.equal(await watermark(), 0, 'the watermark did not advance without a successful manifest commit');
  assert.equal((await request('/scheduled')).status, 204);
  assert.equal(await retained(), 'done', 'cron retained the only replay record after publication failed');

  await publishAlarm();
  const manifest = JSON.parse((await readObject(key)).toString()) as MailboxManifest;
  assert.ok(manifest.last_seq > 0 && manifest.delta_keys.length > 0, 'the alarm did not publish the delivery');
  assert.equal(await watermark(), doneAt);
  assert.equal(await retained(), null, 'the successful alarm pruned the covered delivery without a cron tick');
  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await untilReady(mailbox);
  assert.deepEqual((await target.dump()).messages.map(row => row.id), [id]);
  await flush(mailbox);
  assert.deepEqual(await target.search('cutoff'), [id]);
});

test('mailbox pruning drains 150 aged deliveries in bounded pages and re-arms after the full page', limits, async () => {
  const mailbox = 'prune-pages';
  const target = box(mailbox);
  const aged: string[] = [];
  for (let i = 1; i <= 150; i++) aged.push(await ingestDone(mailbox, `Covered delivery ${i}`));
  const recent = await ingestDone(mailbox, 'Covered within retention');
  const old = agedDoneAt();
  await ageCompleted(aged, old);

  const before = Date.now();
  await target.runAlarm();
  const alarm = await target.alarmAt();
  const soon = alarm !== null && alarm >= before && alarm <= Date.now() + 1_100;
  const first = await retainedDone(aged);
  const recentAfterFirst = await retainedDone([recent]);
  const published = await readObject(manifestKey(mailbox));
  assert.equal((JSON.parse(published.toString()) as MailboxManifest).last_seq, 151);
  assert.equal(await target.isFlushed(), true, 'a pending journal must not be what re-armed the alarm');
  await target.runAlarm();
  const second = await retainedDone(aged);

  assert.deepEqual({ leftAfterFirst: first.length, leftAfterSecond: second.length, soon },
    { leftAfterFirst: 50, leftAfterSecond: 0, soon: true });
  assert.deepEqual(first, aged.slice(100), 'the first run pruned the 100 oldest rows');
  assert.deepEqual(recentAfterFirst, [recent]);
  assert.deepEqual(await retainedDone([recent]), [recent], 'covered but recent deliveries survive both runs');
  assert.deepEqual(await readObject(manifestKey(mailbox)), published, 'the continuation did not need a manifest rewrite');
});

test('mailbox pruning leaves an aged completion above the verified publication cursor', limits, async () => {
  const mailbox = 'prune-cursor';
  const target = box(mailbox);
  const covered = await ingestDone(mailbox, 'Covered before the alarm');
  const old = agedDoneAt();
  await ageCompleted([covered], old);
  const gate = manifestPutGate = barrier();
  await target.pauseNextManifestPut();
  const run = target.runAlarm();
  let late: string;
  try {
    await waitForBarrier(gate, run, 'backup manifest PUT');
    late = await ingestDone(mailbox, 'Completed after the cursor was read');
    await ageCompleted([late], old + 1);
  } finally {
    gate.release();
    await run;
    manifestPutGate = undefined;
  }

  assert.deepEqual({ cursor: await backupDoneAt(mailbox), covered: (await retainedDone([covered])).length,
    aboveCursor: (await retainedDone([late])).length }, { cursor: old, covered: 0, aboveCursor: 1 });
});

test('cron never prunes deliveries; a mailbox prunes only its own covered rows with one indexed seek', limits, async () => {
  const { Outbox, PRUNE_COVERED } = await import('../src/outbox.ts');
  const uncovered = 'prune-uncovered';
  const covered = 'prune-covered';
  const old = Date.now() - 36 * 24 * 60 * 60 * 1000;
  const uncoveredIds = Array.from({ length: 13 }, (_, i) => `uncovered-${String(i).padStart(2, '0')}`);
  const coveredIds = ['covered-first', 'covered-second'];
  const insert = (id: string, mailbox: string, done: number) => db.prepare(`INSERT INTO deliveries
    (id, workspace_id, envelope_from, envelope_to, resolved_mailbox_ids, group_post_ids, raw_key,
      state, attempts, next_attempt_at, created_at, done_at)
    VALUES (?1, ?2, 'sender@example.test', ?3, ?4, '[]', 'unused', 'done', 0, 0, ?5, ?5)`)
    .bind(id, workspace, `${mailbox}@example.test`, JSON.stringify([mailbox]), done);
  const retained = async () => (await db.prepare('SELECT id FROM deliveries WHERE envelope_to IN (?, ?) ORDER BY id')
    .bind(`${uncovered}@example.test`, `${covered}@example.test`).all<{ id: string }>()).results.map(row => row.id);
  await db.batch([
    ...uncoveredIds.map((id, i) => insert(id, uncovered, old - 20 + i)),
    ...coveredIds.map((id, i) => insert(id, covered, old + i)),
    db.prepare('UPDATE mailboxes SET backup_done_at = ? WHERE workspace_id = ? AND id = ?').bind(old, workspace, covered),
  ]);
  try {
    assert.equal((await request('/scheduled')).status, 204);
    assert.deepEqual(await retained(), [...coveredIds, ...uncoveredIds], 'the cron must not prune deliveries');
    assert.equal(await new Outbox(db).pruneCovered(workspace, covered, Date.now() - 35 * 24 * 60 * 60 * 1000, old), 1);
    assert.deepEqual(await retained(), ['covered-second', ...uncoveredIds]);
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${PRUNE_COVERED}`).bind(workspace, covered, old, 100)
      .all<{ detail: string }>();
    const plan = results.map(row => row.detail);
    assert.ok(plan.some(detail => /SEARCH deliveries USING (?:COVERING )?INDEX deliveries_mailbox_done \(workspace_id=\? AND <expr>=\? AND done_at[<=>]+\?\)/.test(detail)),
      plan.join('\n'));
    const accesses = plan.filter(detail => /^(SEARCH |SCAN |USE TEMP )/.test(detail));
    assert.equal(accesses.length, 2, plan.join('\n'));
    assert.ok(accesses.some(detail => /^SEARCH deliveries USING (?:COVERING )?INDEX sqlite_autoindex_deliveries_1 \(id=\?\)$/.test(detail)),
      plan.join('\n'));
  } finally {
    await db.batch([
      db.prepare('DELETE FROM deliveries WHERE envelope_to IN (?, ?)').bind(`${uncovered}@example.test`, `${covered}@example.test`),
      db.prepare('UPDATE mailboxes SET backup_done_at = 0 WHERE workspace_id = ? AND id = ?').bind(workspace, covered),
    ]);
  }
});

test('entering the restore window freezes pruning even if the manifest disappears before takeover', limits, async () => {
  const mailbox = 'restore-window';
  const target = box(mailbox);
  const ids = [await ingestDone(mailbox, 'Restore first retained delivery'), await ingestDone(mailbox, 'Restore second retained delivery')];
  await flush(mailbox);
  const old = agedDoneAt();
  await ageCompleted(ids, old);
  assert.ok(Number(await backupDoneAt(mailbox)) >= old + 1);
  const key = manifestKey(mailbox);
  assert.ok(await state.head(key));
  await target.wipe();
  assert.equal(await target.restoreFromBackup(workspace, mailbox), 'restoring');
  assert.ok(await state.head(key), 'the manifest existed when restore began');
  const watermarkAtEntry = await backupDoneAt(mailbox);
  await state.delete(key);

  const window = [watermarkAtEntry === 0];
  for (const step of ['fence', 'takeover', 'missing']) {
    assert.equal((await request('/scheduled')).status, 204);
    window.push(await backupDoneAt(mailbox) === 0);
    await target.runAlarm();
    const life = await target.lifecycle();
    assert.equal(life?.state === 'restoring' ? life.phase : life?.state, step);
    window.push(await backupDoneAt(mailbox) === 0);
  }
  assert.equal(await state.head(key), null, 'restore without bootstrap did not replace the lost manifest');
  const retained = await retainedDone(ids);
  assert.equal(await target.restoreFromBackup(workspace, mailbox, true), 'restoring');
  window.push(await backupDoneAt(mailbox) === 0);
  await untilReady(mailbox);
  const restored = (await target.dump()).messages.map(row => row.id);
  assert.deepEqual({ zeroThroughout: window, retained: ids.map(id => retained.includes(id)),
    restored: ids.map(id => restored.includes(id)), watermarkAfterBootstrap: await backupDoneAt(mailbox) }, {
    zeroThroughout: Array<boolean>(8).fill(true), retained: [true, true], restored: [true, true], watermarkAfterBootstrap: 0,
  });
});

test('backups lost before a covering publication keep the retained rows for bootstrap', limits, async () => {
  const mailbox = 'lost-watermark';
  const target = box(mailbox);
  const first = await ingestDone(mailbox, 'Retained first');
  const second = await ingestDone(mailbox, 'Retained second');
  const old = Date.now() - 36 * 24 * 60 * 60 * 1000;
  await db.prepare(`UPDATE deliveries SET created_at = ?1, done_at = CASE id WHEN ?2 THEN ?1 - 1 ELSE ?1 END
    WHERE id IN (?2, ?3)`).bind(old, first, second).run();
  const watermark = () => db.prepare('SELECT backup_done_at FROM mailboxes WHERE workspace_id = ? AND id = ?')
    .bind(workspace, mailbox).first<number>('backup_done_at');
  const key = manifestKey(mailbox);
  assert.ok(await state.head(key));

  await state.delete(key);
  await target.wipe();
  assert.equal(await target.restoreFromBackup(workspace, mailbox), 'missing');
  assert.equal((await target.lifecycle())?.state, 'missing');
  const missingWatermark = await watermark();
  assert.equal((await request('/scheduled')).status, 204);
  const retained = (await db.prepare('SELECT id FROM deliveries WHERE id IN (?, ?) AND state = ? ORDER BY id')
    .bind(first, second, 'done').all<{ id: string }>()).results.map(row => row.id);
  assert.equal(await state.head(key), null, 'cron did not bootstrap the missing mailbox');

  assert.equal(await target.restoreFromBackup(workspace, mailbox, true), 'restoring');
  await untilReady(mailbox);
  const restored = (await target.dump()).messages.map(row => row.id).sort();
  const expected = [first, second].sort();
  assert.deepEqual({ watermark: missingWatermark, retained, restored }, { watermark: 0, retained: expected, restored: expected });
});

test('a lost manifest clears coverage even when its replacement write fails', limits, async () => {
  const mailbox = 'lost-manifest-put';
  const target = box(mailbox);
  await ingestDone(mailbox, 'Coverage before loss');
  await flush(mailbox);
  const watermark = () => db.prepare('SELECT backup_done_at FROM mailboxes WHERE workspace_id = ? AND id = ?')
    .bind(workspace, mailbox).first<number>('backup_done_at');
  assert.ok((await watermark() ?? 0) > 0, 'the flush recorded coverage');
  const key = manifestKey(mailbox);
  await state.delete(key);
  const refusedBefore = await target.refusedManifestPuts();
  await target.failNextManifestPut();
  await target.runAlarm().catch(() => {});
  assert.deepEqual({ refused: await target.refusedManifestPuts() - refusedBefore, manifest: await state.head(key), watermark: await watermark() },
    { refused: 1, manifest: null, watermark: 0 });
});

test('an incomplete replacement backup clears coverage without pruning an aged delivery', limits, async () => {
  const mailbox = 'incomplete-backup';
  const target = box(mailbox);
  const id = await ingestDone(mailbox, 'Only replayable delivery');
  await flush(mailbox);
  const key = manifestKey(mailbox);
  assert.ok(await state.head(key), 'a backup was published before the loss');
  assert.ok(Number(await backupDoneAt(mailbox)) > 0, 'the published backup covered a delivery');
  await ageCompleted([id], agedDoneAt());
  await state.delete(key);

  await target.failSnapshotPuts(true);
  try {
    await target.runAlarm();
  } finally {
    await target.failSnapshotPuts(false);
  }
  assert.equal((await target.lifecycle())?.state, 'ready');
  assert.equal(await state.head(key), null, 'snapshot failure prevented publication of a replacement manifest');
  const watermark = await backupDoneAt(mailbox);
  const retained = await retainedDone([id]);

  await target.wipe();
  assert.equal(await target.restoreFromBackup(workspace, mailbox), 'missing');
  assert.equal(await target.restoreFromBackup(workspace, mailbox, true), 'restoring');
  await untilReady(mailbox);
  const restored = (await target.dump()).messages.map(row => row.id);
  assert.deepEqual({ watermark, retained, restored }, { watermark: 0, retained: [id], restored: [id] });
});

test('G-H2: loss of a published draft-only mailbox enters missing until explicitly bootstrapped', limits, async () => {
  const mailbox = 'draft-only';
  const target = box(mailbox);
  const key = manifestKey(mailbox);
  await target.saveDraft(workspace, mailbox, 'only-draft', Uint8Array.from(new TextEncoder().encode('Unsent draft')));
  await flush(mailbox);
  assert.deepEqual((await target.dump()).drafts.map(row => row.id), ['only-draft']);
  const manifest = JSON.parse((await readObject(key)).toString()) as MailboxManifest;
  assert.ok(manifest.last_seq > 0 && manifest.delta_keys.length > 0, 'the draft was not published');
  const deliveries = await db.prepare('SELECT count(*) AS count FROM deliveries WHERE envelope_to = ?')
    .bind(`${mailbox}@example.test`).first<number>('count');
  assert.equal(deliveries, 0);

  await state.delete(key);
  await target.wipe();
  assert.equal(await target.restoreFromBackup(workspace, mailbox), 'missing', 'lost backup was treated as a new mailbox');
  await target.runAlarm();
  assert.equal((await target.lifecycle())?.state, 'missing');
  assert.equal(await state.get(key), null, 'restore without bootstrap wrote a baseline');

  assert.equal(await target.restoreFromBackup(workspace, mailbox, true), 'restoring');
  await untilReady(mailbox);
  const restarted = JSON.parse((await readObject(key)).toString()) as MailboxManifest;
  assert.notEqual(restarted.incarnation, manifest.incarnation);
  assert.deepEqual((await target.dump()).drafts.map(row => row.id), []);
});

test('a mailbox lost with its baseline before any publication enters missing, not a new mailbox', limits, async () => {
  const mailbox = 'unpublished-loss';
  const target = box(mailbox);
  await target.saveDraft(workspace, mailbox, 'acknowledged-draft', Uint8Array.from(new TextEncoder().encode('Unsent draft')));
  await state.delete(manifestKey(mailbox));
  await target.wipe();
  assert.equal(await target.restoreFromBackup(workspace, mailbox), 'missing', 'lost backup was treated as a new mailbox');
});

function unparseableMime() {
  const depth = 258;
  const part = (i: number) => `Content-Type: multipart/mixed; boundary="level-${i}"\r\n\r\n`;
  return part(0) + Array.from({ length: depth }, (_, i) => `--level-${i}\r\n${part(i + 1)}`).join('')
    + `--level-${depth}\r\nContent-Type: text/plain\r\n\r\nBody\r\n`
    + Array.from({ length: depth + 1 }, (_, i) => `--level-${depth - i}--\r\n`).join('');
}

test('G-M4: twelve refused terminal alerts do not starve the thirteenth in bounded crons', limits, async () => {
  const ids: string[] = [];
  for (let i = 0; i < 13; i++) {
    const id = await ingest('alert-rotation', `Terminal delivery ${i}`, unparseableMime());
    await db.prepare('UPDATE deliveries SET attempts = 7 WHERE id = ?').bind(id).run();
    assert.equal((await consume(id)).disposition, 'ack');
    assert.equal((await delivery(id)).state, 'failed');
    ids.push(id);
  }
  ids.sort();
  const refused = ids.slice(0, 12);
  const accepted = ids[12];
  refused.forEach(id => refusedAlertKeys.add(id));
  const delivered = () => alerts.filter(alert => ids.includes(alert.key));
  const cron = async () => {
    const before = refusedAlerts.length + delivered().length;
    assert.equal((await request('/scheduled')).status, 204);
    const requests = refusedAlerts.length + delivered().length - before;
    assert.ok(requests <= 12, `cron exceeded the alert page: ${requests} requests`);
  };
  try {
    const before = refusedAlerts.length;
    await cron();
    assert.deepEqual(refusedAlerts.slice(before).map(alert => alert.key), refused);
    assert.deepEqual(delivered(), []);
    await cron();
    await cron();
    assert.deepEqual(delivered(), [
      { source: 'mail:delivery_failed', key: accepted, title: 'Mail delivery exhausted its retries' },
    ], 'the thirteenth alert was not delivered exactly once while the first twelve stayed refused');
  } finally {
    refused.forEach(id => refusedAlertKeys.delete(id));
    await cron();
  }
});

test('S-M3: the twelfth transient index failure raises one stuck alert and the delivery remains pending', limits, async () => {
  const id = await ingest('stuck', 'Persistent indexing outage');
  const path = objectPath((await delivery(id)).raw_key);
  const delivered = () => alerts.filter(alert => alert.key === id);
  unavailable.add(path);
  try {
    for (let retry = 1; retry <= 15; retry++) {
      await makeDue(id);
      assert.equal((await consume(id)).disposition, 'ack');
      const row = await delivery(id);
      assert.deepEqual([row.state, row.attempts, failedReads.get(path)], ['pending', 0, retry]);
      if (retry < 11) continue;
      await makeDue(id);
      assert.equal((await request('/scheduled')).status, 204);
      assert.deepEqual(delivered(), retry < 12 ? [] : [
        { source: 'mail:delivery_stuck', key: id, title: 'Mail delivery is still retrying' },
      ], `stuck alert count after ${retry} transient failures`);
    }
    assert.equal((await delivery(id)).state, 'pending');
  } finally {
    unavailable.delete(path);
  }
});

async function exhaustDelivery(id: string) {
  for (let attempt = 1; attempt <= 8; attempt++) {
    await makeDue(id);
    assert.equal((await consume(id)).disposition, 'ack');
    const row = await delivery(id);
    assert.deepEqual([row.state, row.attempts], [attempt < 8 ? 'pending' : 'failed', attempt]);
  }
}

const obligation = (kind: 'failed' | 'stuck', id: string) => db.prepare('SELECT sent_at FROM mail_alerts WHERE key = ?')
  .bind(`delivery_${kind}:${id}`).first<{ sent_at: number | null }>();

test('MailAdmin re-drive starts a new alert generation; a repeat failure alerts again', limits, async () => {
  const id = await ingest('redrive-failed', 'Unparseable after re-drive', unparseableMime());
  const sent = () => alerts.filter(alert => alert.key === id || alert.key.startsWith(`${id}:`)).map(alert => alert.source);
  await exhaustDelivery(id);
  assert.equal((await request('/scheduled')).status, 204);
  assert.deepEqual(sent(), ['mail:delivery_failed']);
  const original = await obligation('failed', id);
  assert.ok(original?.sent_at);

  for (const [aborted, clause] of [
    ['delivery transition', "BEFORE UPDATE OF state ON deliveries WHEN OLD.state = 'failed' AND NEW.state = 'pending'"],
  ]) {
    await db.prepare(`CREATE TRIGGER fixture_refuse_redrive ${clause} BEGIN SELECT RAISE(ABORT, 'fixture refused re-drive'); END`).run();
    let failedStatus: number;
    try {
      failedStatus = (await request(`/redrive?id=${id}`)).status;
    } finally {
      await db.prepare('DROP TRIGGER fixture_refuse_redrive').run();
    }
    const afterFailure = await delivery(id);
    assert.deepEqual({ status: failedStatus, state: afterFailure.state, attempts: afterFailure.attempts,
      obligationUnchanged: (await obligation('failed', id))?.sent_at === original.sent_at }, {
      status: 500, state: 'failed', attempts: 8, obligationUnchanged: true,
    }, `re-drive must roll back if D1 refuses the ${aborted}`);
  }

  assert.equal(await redrive(id), true);
  assert.equal((await obligation('failed', id))?.sent_at, original.sent_at, 're-drive keeps the earlier obligation');
  await exhaustDelivery(id);
  assert.equal((await request('/scheduled')).status, 204);
  assert.equal((await request('/scheduled')).status, 204);
  assert.deepEqual(sent(), ['mail:delivery_failed', 'mail:delivery_failed']);
});

function alertKeys(kind: 'failed' | 'stuck', id: string) {
  return alerts.filter(alert => alert.source === `mail:delivery_${kind}` &&
    (alert.key === id || alert.key.startsWith(`${id}:`))).map(alert => alert.key);
}

const drainAlerts = async () => assert.equal((await request('/scheduled')).status, 204);

test('a real mailbox RPC reset expires a retried inbound delivery and preserves it for re-drive', limits, async () => {
  const id = await ingest('reset-expiry', 'Recoverable after reset expiry');
  await box('reset-expiry').resetOnNextDelivery();
  assert.equal((await consume(id)).disposition, 'ack');
  const pending = await delivery(id);
  assert.deepEqual([pending.state, pending.attempts], ['pending', 0]);
  await db.prepare('UPDATE deliveries SET reset_since = ?, next_attempt_at = 0 WHERE id = ? AND reset_since IS NOT NULL')
    .bind(Date.now() - 5 * 24 * 60 * 60 * 1000, id).run();

  await box('reset-expiry').resetOnNextDelivery();
  assert.equal((await consume(id)).disposition, 'ack');
  const failed = await delivery(id);
  assert.deepEqual([failed.state, failed.attempts, failed.raw_key], ['failed', 0, pending.raw_key]);
  assert.deepEqual(await obligation('failed', id), { sent_at: null });
  await drainAlerts();
  await drainAlerts();
  assert.deepEqual(alertKeys('failed', id), [id]);
  assert.equal(await redrive(id), true);
  assert.equal((await consume(id)).disposition, 'ack');
  assert.equal((await delivery(id)).state, 'done');
  assert.deepEqual(await box('reset-expiry').search('recoverable'), [id]);
});

async function assertLaterAlertGenerations(kind: 'failed' | 'stuck', id: string,
  trigger: () => Promise<void>, redriveAgain: () => Promise<unknown>) {
  const keys = [id];
  for (const generation of [1, 2]) {
    await trigger();
    await drainAlerts();
    await drainAlerts();
    const key = `${id}:${generation}`;
    keys.push(key);
    assert.deepEqual(alertKeys(kind, id), keys, `generation ${generation} alerts exactly once with its own key`);
    assert.ok((await obligation(kind, key))?.sent_at, 'the generation has its own sent obligation');
    if (generation < 2) assert.equal(await redriveAgain(), true);
  }
}

test('a re-drive right after the eighth rejection, before any cron, still alerts both generations', limits, async () => {
  const id = await ingest('redrive-failed', 'Re-driven before the cron', unparseableMime());
  const sent = () => alerts.filter(alert => alert.key === id || alert.key.startsWith(`${id}:`)).map(alert => alert.key);
  await exhaustDelivery(id);
  assert.equal(await redrive(id), true);
  await exhaustDelivery(id);
  assert.equal((await request('/scheduled')).status, 204);
  assert.equal((await request('/scheduled')).status, 204);
  assert.deepEqual(sent().sort(), [id, `${id}:1`].sort());
});

test('an unsent stuck alert survives re-drive and two later stuck generations get distinct keys', limits, async () => {
  const id = await ingest('redrive-stuck', 'Repeated transient outage');
  const path = objectPath((await delivery(id)).raw_key);
  const original = objects.get(path);
  assert.ok(original);
  const sent = () => alertKeys('stuck', id);
  const stall = async () => {
    const previous = sent();
    unavailable.add(path);
    try {
      for (let retry = 1; retry <= 12; retry++) {
        await makeDue(id);
        assert.equal((await consume(id)).disposition, 'ack');
        if (retry === 11) {
          await makeDue(id);
          assert.equal((await request('/scheduled')).status, 204);
          assert.deepEqual(sent(), previous, 'eleven new retries do not trigger a stuck alert');
        }
      }
      const row = await delivery(id);
      assert.deepEqual([row.state, row.attempts], ['pending', 0]);
      await makeDue(id);
      assert.equal((await request('/scheduled')).status, 204);
    } finally {
      unavailable.delete(path);
    }
  };
  const terminateAndRedrive = async () => {
    objects.set(path, Uint8Array.from(new TextEncoder().encode('Corrupted bytes')).buffer);
    try {
      await exhaustDelivery(id);
    } finally {
      objects.set(path, original);
    }
    return redrive(id);
  };
  refusedAlertKeys.add(id);
  try {
    await stall();
    assert.deepEqual(refusedAlerts.filter(alert => alert.key === id).map(alert => alert.source), ['mail:delivery_stuck']);
    assert.deepEqual(await obligation('stuck', id), { sent_at: null });
    assert.equal(await terminateAndRedrive(), true);
    assert.deepEqual(await obligation('stuck', id), { sent_at: null }, 're-drive keeps the earlier stuck obligation');
  } finally {
    refusedAlertKeys.delete(id);
  }
  await drainAlerts();
  await drainAlerts();
  assert.deepEqual(sent(), [id]);
  assert.ok((await obligation('stuck', id))?.sent_at);
  await assertLaterAlertGenerations('stuck', id, stall, terminateAndRedrive);
});

test('an unsent failed alert survives re-drive and two later failures get distinct keys', limits, async () => {
  const id = await ingest('redrive-queued', 'Queued terminal alert', unparseableMime());
  const sent = () => alertKeys('failed', id);
  await exhaustDelivery(id);
  refusedAlertKeys.add(id);
  try {
    assert.equal((await request('/scheduled')).status, 204);
    assert.equal(refusedAlerts.filter(alert => alert.key === id).length, 1);
    assert.deepEqual(await obligation('failed', id), { sent_at: null });
    assert.deepEqual(sent(), []);
  } finally {
    refusedAlertKeys.delete(id);
  }
  assert.equal(await redrive(id), true);
  assert.equal((await delivery(id)).state, 'pending');
  const pendingAfterRedrive = await obligation('failed', id);
  await drainAlerts();
  await drainAlerts();
  assert.deepEqual({ pendingAfterRedrive, delivered: sent() }, {
    pendingAfterRedrive: { sent_at: null }, delivered: [id],
  });
  assert.ok((await obligation('failed', id))?.sent_at);
  await assertLaterAlertGenerations('failed', id, () => exhaustDelivery(id), () => redrive(id));
});

test('transient indexing failures have capped backoff; eight permanent rejects alert once and allow admin re-drive', limits, async () => {
  const transient = await ingest('transient', 'Temporary outage');
  const path = objectPath((await delivery(transient)).raw_key);
  unavailable.add(path);
  const temporaryResults: Array<[string, number, boolean]> = [];
  try {
    const backoffs = [1, 2, 4, 8, 16, 30, 30, 30, 30, 30, 30];
    for (const minutes of backoffs) {
      await makeDue(transient);
      const start = Date.now();
      await consume(transient);
      const row = await delivery(transient);
      const delay = minutes * 60_000;
      temporaryResults.push([row.state, row.attempts,
        start + delay <= row.next_attempt_at && row.next_attempt_at <= Date.now() + delay]);
    }
  } finally {
    unavailable.delete(path);
  }

  const bad = await ingest('permanent', 'Unparseable', unparseableMime());
  const dispositions = [];
  for (let attempt = 1; attempt <= 8; attempt++) {
    await makeDue(bad);
    dispositions.push((await consume(bad)).disposition);
    const row = await delivery(bad);
    assert.deepEqual([row.state, row.attempts], [attempt < 8 ? 'pending' : 'failed', attempt]);
  }
  assert.equal((await request('/scheduled')).status, 204);
  assert.equal((await request('/scheduled')).status, 204);
  assert.deepEqual(alerts.filter(alert => alert.key === bad), [
    { source: 'mail:delivery_failed', key: bad, title: 'Mail delivery exhausted its retries' },
  ]);
  assert.deepEqual({ afterEleven: temporaryResults.at(-1), rawReadFailures: failedReads.get(path), permanentQueueResult: dispositions.at(-1) },
    { afterEleven: ['pending', 0, true], rawReadFailures: 11, permanentQueueResult: 'ack' });
  assert.ok(temporaryResults.every(result => result[0] === 'pending' && result[1] === 0 && result[2]),
    'transient failures changed attempts, status, or exponential backoff');
  assert.ok(dispositions.every(disposition => disposition === 'ack'));
  assert.ok(!alerts.some(alert => alert.key === transient));
  await requeue(transient);
  assert.deepEqual(await box('transient').search('temporary'), [transient]);

  assert.equal(await redrive(bad), true);
  const pending = await delivery(bad);
  assert.deepEqual([pending.state, pending.attempts], ['pending', 0]);
  assert.equal(await redrive(bad), false);
  assert.equal(await redrive(transient), false);
  const corrected = await ingestDone('permanent', 'Corrected delivery');
  assert.deepEqual(await box('permanent').search('corrected'), [corrected]);

  const repairable = await ingest('permanent', 'Repaired object');
  const repairPath = objectPath((await delivery(repairable)).raw_key);
  const original = objects.get(repairPath);
  assert.ok(original);
  objects.set(repairPath, Uint8Array.from(new TextEncoder().encode('Corrupted bytes')).buffer);
  for (let attempt = 0; attempt < 8; attempt++) {
    await makeDue(repairable);
    assert.equal((await consume(repairable)).disposition, 'ack');
  }
  assert.equal((await delivery(repairable)).state, 'failed');
  objects.set(repairPath, original);
  assert.equal(await redrive(repairable), true);
  assert.equal((await consume(repairable)).disposition, 'ack');
  const repaired = await delivery(repairable);
  assert.deepEqual([repaired.state, repaired.attempts], ['done', 0]);
  assert.deepEqual(await box('permanent').search('repaired'), [repairable]);
});

test('a replayed reply keeps its restored parent thread through background reindex', limits, async () => {
  const mailbox = 'thread';
  const target = box(mailbox);
  const parent = await ingest(mailbox, 'Quarterly numbers');
  const parentHeader = `<fixture-${seq}@example.test>`;
  assert.equal((await consume(parent)).disposition, 'ack');
  assert.equal((await delivery(parent)).state, 'done');
  await target.forceSnapshot();
  await flush(mailbox);
  const reply = await ingest(mailbox, 'Re: Quarterly numbers', `In-Reply-To: ${parentHeader}\r\nReferences: ${parentHeader}\r\n\r\nMy follow up\r\n`);
  assert.equal((await consume(reply)).disposition, 'ack');
  assert.equal((await delivery(reply)).state, 'done');
  const threads = async () => {
    const rows = plain(await target.dump()).messages;
    assert.equal(rows.length, 2);
    const parentRow = rows.find(row => row.id === parent);
    const replyRow = rows.find(row => row.id === reply);
    assert.ok(parentRow && replyRow);
    return [parentRow.thread_id, replyRow.thread_id];
  };
  const [threadId, replyThread] = await threads();
  assert.equal(threadId, replyThread, 'live index did not link the reply');
  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await untilReady(mailbox);
  assert.deepEqual(await threads(), [threadId, threadId], 'restore split a reply from its parent thread');
  await flush(mailbox);
  assert.deepEqual(await target.search('follow'), [reply]);
  assert.deepEqual(await threads(), [threadId, threadId], 'reindex split a reply from its parent thread');
});

test('a ready mailbox can publish again after its manifest disappears', limits, async () => {
  const mailbox = 'missing';
  const target = box(mailbox);
  const first = await ingestDone(mailbox, 'First');
  await flush(mailbox);
  const key = manifestKey(mailbox);
  assert.ok(await state.get(key), 'expected a manifest before simulating its loss');
  await state.delete(key);
  assert.equal(await state.get(key), null);
  const second = await ingestDone(mailbox, 'Second');
  for (let i = 0; i < 3; i++) await target.runAlarm();
  assert.ok(await state.get(key), 'ready mailbox kept accepting mail but three publication runs left the manifest absent');

  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'deliveries');
  assert.deepEqual((await target.dump()).messages.map(row => row.id), [first, second].sort());
  await untilReady(mailbox);
});

test('an empty stored raw object spends the rejection budget', limits, async () => {
  const id = await ingest('size', 'Empty storage read');
  objects.set(objectPath((await delivery(id)).raw_key), new ArrayBuffer(0));
  for (let attempt = 1; attempt <= 8; attempt++) {
    await makeDue(id);
    assert.equal((await consume(id)).disposition, 'ack');
    const row = await delivery(id);
    assert.deepEqual([row.state, row.attempts], [attempt < 8 ? 'pending' : 'failed', attempt]);
  }
});

test('a legacy pending row at eight attempts records a terminal rejection', limits, async () => {
  const id = await ingest('legacy', 'Unparseable', unparseableMime());
  await db.prepare('UPDATE deliveries SET attempts = 8 WHERE id = ?').bind(id).run();
  const outcome = await consume(id);
  const row = await delivery(id);
  assert.deepEqual([outcome.disposition, row.state, row.attempts], ['ack', 'failed', 8]);
});

test('a retained completion for a collected duplicate is recorded as a receipt on restore', limits, async () => {
  const mailbox = 'collected';
  const target = box(mailbox);
  const original = await ingest(mailbox, 'Original', '\r\nSame body\r\n');
  const headerSeq = seq;
  assert.equal((await consume(original)).disposition, 'ack');
  assert.equal((await delivery(original)).state, 'done');
  await target.forceSnapshot();
  await flush(mailbox);
  seq = headerSeq - 1;
  const duplicate = await ingest(mailbox, 'Original', 'Received: by duplicate.example.test\r\n\r\nSame body\r\n');
  assert.equal((await consume(duplicate)).disposition, 'ack');
  const row = await delivery(duplicate);
  assert.equal(row.state, 'done');
  assert.deepEqual((await target.dump()).messages.map(message => message.id), [original]);
  assert.ok(objects.delete(objectPath(row.raw_key)));
  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'deliveries');
  assert.equal(await target.hasReceipt(duplicate), false);
  await untilReady(mailbox);
  assert.equal(await target.hasReceipt(duplicate), true);
  assert.deepEqual((await target.dump()).messages.map(message => message.id), [original]);
});

test('a delivery keeps its raw message until its row is done, however late, and an attempt without a row does not', limits, async () => {
  const mailbox = 'resend';
  const file = ['Content-Type: multipart/mixed; boundary=parts', '', '--parts', 'Content-Type: application/octet-stream; name=data.bin',
    'Content-Disposition: attachment; filename=data.bin', '', 'data\r\n'.repeat(60_000), '--parts--', ''].join('\r\n');
  const message = seq;
  const attempt = (trace: string) => {
    seq = message;
    return ingest(mailbox, 'Report', `Received: by ${trace}.example.test\r\n${file}`);
  };
  const sweeper = sweepers.getByName(workspace);
  const scope = `message:${boxes.idFromName(nameOf(mailbox))}:`;
  const holders = async (key: string) => plain(await sweeper.holders(key));
  const held = (...ids: string[]) => ids.map(holder => ({ holder, state: 'held' }));

  refusePut = 'raw';
  await assert.rejects(attempt('first'));
  refusePut = 'att';
  const interrupted = await attempt('second');
  assert.equal((await consume(interrupted)).disposition, 'ack');
  refusePut = undefined;
  const [unaccepted, attachment] = refusedPuts;
  const { state: waiting, raw_key: raw } = await delivery(interrupted);
  assert.equal(waiting, 'pending');
  assert.deepEqual((await holders(unaccepted)).map(({ state }) => state), ['held'], 'a release that never reviews must keep every hold');

  await sweeper.review();
  assert.deepEqual(await holders(unaccepted), []);
  assert.deepEqual(await holders(raw), held(`delivery:${interrupted}`, `${scope}${interrupted}`));

  const resent = await attempt('third');
  assert.equal((await consume(resent)).disposition, 'ack');
  await requeue(interrupted);
  await flush(mailbox);
  assert.deepEqual((await box(mailbox).dump()).messages.map(row => row.id), [resent]);
  const { raw_key: indexed } = await delivery(resent);
  await sweeper.hold(indexed, `delivery:${resent}`);
  await sweeper.review();
  assert.deepEqual(await holders(raw), []);
  assert.deepEqual(await holders(indexed), held(`${scope}${resent}`));
  assert.deepEqual(await holders(attachment), held(`${scope}${resent}`));
});

test('a restore from deltas still releases what a duplicate delivery held', limits, async () => {
  const mailbox = 'resend-restore';
  const target = box(mailbox);
  const sweeper = sweepers.getByName(workspace);
  const holder = (id: string) => `message:${boxes.idFromName(nameOf(mailbox))}:${id}`;
  const holding = async (key: string) => plain(await sweeper.holders(key)).map(row => row.holder).sort();
  const message = seq;
  const attempt = (trace: string) => {
    seq = message;
    return ingest(mailbox, 'Report', [`Received: by ${trace}.example.test`, 'Content-Type: application/octet-stream; name=data.bin',
      'Content-Disposition: attachment; filename=data.bin', '', 'restored data\r\n'.repeat(20_000)].join('\r\n'));
  };

  refusePut = 'att';
  const late = await attempt('first');
  assert.equal((await consume(late)).disposition, 'ack');
  refusePut = undefined;
  const attachment = refusedPuts.at(-1)!;
  const resent = await attempt('second');
  assert.equal((await consume(resent)).disposition, 'ack');
  await target.forceSnapshot();
  await flush(mailbox);

  await sweeper.failMessageReleases(true);
  await requeue(late);
  await flush(mailbox);
  assert.deepEqual(await holding(attachment), [holder(late), holder(resent)].sort());
  await sweeper.failMessageReleases(false);
  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await untilReady(mailbox);
  assert.equal(await target.hasReceipt(late), true, 'the published receipt must come back from its delta');
  await flush(mailbox);

  assert.deepEqual((await target.dump()).messages.map(row => row.id), [resent]);
  assert.deepEqual(await holding((await delivery(late)).raw_key), []);
  assert.deepEqual(await holding((await delivery(resent)).raw_key), [holder(resent)]);
  assert.deepEqual(await holding(attachment), [holder(resent)]);
});

// The deleted message shares its file with a kept message, and all of its objects with the same message in another mailbox.
async function trashed(mailbox: string) {
  const target = box(mailbox);
  const sweeper = sweepers.getByName(workspace);
  const file = ['Content-Type: application/octet-stream; name=data.bin', 'Content-Disposition: attachment; filename=data.bin', '',
    `${mailbox}\r\n`.repeat(30_000)].join('\r\n');
  const store = async (to: string, subject: string) => {
    const id = await ingest(to, subject, file);
    assert.equal((await consume(id)).disposition, 'ack');
    return id;
  };
  const before = new Set(objects.keys());
  const kept = await store(mailbox, 'Kept');
  const message = seq;
  const deleted = await store(mailbox, 'Deleted');
  seq = message;
  const copy = await store('purge-peer', 'Deleted');
  const { raw_key: raw } = await delivery(deleted);
  assert.equal((await delivery(copy)).raw_key, raw);
  const [attachment, ...others] = [...objects.keys()].filter(path => !before.has(path) && path.startsWith(objectPath('att/')))
    .map(path => path.slice(objectPath('').length));
  assert.ok(attachment);
  assert.deepEqual(others, []);

  const holder = (to: string, id: string) => `message:${boxes.idFromName(nameOf(to))}:${id}`;
  const holding = async (key: string) => plain(await sweeper.holders(key)).map(row => row.holder).sort();
  const survivors = [holder(mailbox, kept), holder('purge-peer', copy)].sort();
  const held = async () => {
    assert.deepEqual(await holding(raw), [holder(mailbox, deleted), holder('purge-peer', copy)].sort());
    assert.deepEqual(await holding(attachment), [...survivors, holder(mailbox, deleted)].sort());
  };
  const listed = async () => (await box(mailbox).dump()).messages.map(row => row.id);
  const gone = async (when: string) => {
    assert.deepEqual(await listed(), [kept], `${when}: deleted mail stays deleted`);
    assert.deepEqual(await holding(raw), [holder('purge-peer', copy)], `${when}: raw message`);
    assert.deepEqual(await holding(attachment), survivors, `${when}: attachment`);
  };
  const restore = async () => {
    await box(mailbox).wipe();
    await box(mailbox).restoreFromBackup(workspace, mailbox);
    await untilReady(mailbox);
  };
  await held();
  await target.setLabel(workspace, mailbox, 'trash', 'Trash');
  await target.setFlags(workspace, mailbox, deleted, 0, ['trash']);
  await target.forceSnapshot();
  await flush(mailbox);
  return { target, sweeper, kept, deleted, raw, listed, held, gone, restore };
}

for (const when of ['before', 'after'] as const) for (const release of [1, 2]) {
  test(`emptying the trash releases every hold after an interruption ${when} release ${release} and a restart`, limits, async () => {
    const mailbox = `purge-${when}-${release}`;
    const { target, sweeper, gone, restore } = await trashed(mailbox);
    await sweeper.interruptMessageRelease(release, when);
    await target.emptyTrash(workspace, mailbox);
    await flush(mailbox);
    assert.equal(await sweeper.interrupted(), true);
    await assert.rejects(target.restart());

    assert.equal(await box(mailbox).emptyTrash(workspace, mailbox), 0);
    await box(mailbox).retryReleases();
    await flush(mailbox);
    await gone('retry');
    await restore();
    await flush(mailbox);
    await gone('restore');
  });
}

for (const backup of ['deltas', 'snapshot'] as const) {
  test(`a restore from ${backup} finishes a deletion whose releases never arrived`, limits, async () => {
    const mailbox = `purge-${backup}`;
    const { target, sweeper, listed, kept, gone, restore } = await trashed(mailbox);
    await sweeper.failMessageReleases(true);
    await target.emptyTrash(workspace, mailbox);
    if (backup === 'snapshot') await target.forceSnapshot();
    await flush(mailbox);
    await restore();
    assert.deepEqual(await listed(), [kept]);
    await sweeper.failMessageReleases(false);
    await box(mailbox).retryReleases();
    await flush(mailbox);
    await gone('restore');
  });
}

test('a deletion keeps its holds until the backup has it, because a restore brings the message back', limits, async () => {
  const mailbox = 'purge-unpublished';
  const { target, listed, kept, deleted, held, gone, restore } = await trashed(mailbox);
  assert.equal(await target.emptyTrash(workspace, mailbox), 1);
  assert.deepEqual(await listed(), [kept]);
  await held();
  await restore();
  assert.deepEqual(await listed(), [kept, deleted]);
  await held();
  await flush(mailbox);
  assert.equal(await box(mailbox).emptyTrash(workspace, mailbox), 1);
  await flush(mailbox);
  await gone('second deletion');
});

test('a message deleted while a restored mailbox indexes it releases the holds that indexing took', limits, async () => {
  const mailbox = 'purge-reindex';
  const { target, sweeper, raw, gone, restore } = await trashed(mailbox);
  await restore();
  const read = barrier();
  pausedReads.set(objectPath(raw), read);
  const indexing = target.runAlarm();
  await waitForBarrier(read, indexing, 'Reindex');
  assert.equal(await target.emptyTrash(workspace, mailbox), 1);
  await sweeper.failMessageReleases(true);
  pausedReads.delete(objectPath(raw));
  read.release();
  await indexing;
  await sweeper.failMessageReleases(false);
  await target.retryReleases();
  await flush(mailbox);
  await gone('reindex');
});

test('S-L4: replay skips a NoSuchKey raw, indexes the next delivery, and alerts once', limits, async () => {
  const mailbox = 'replay-missing';
  const target = box(mailbox);
  const missing = await ingestDone(mailbox, 'Gone');
  const readable = await ingestDone(mailbox, 'Replayable');
  assert.ok(objects.delete(objectPath((await delivery(missing)).raw_key)));

  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'deliveries');
  assert.equal(await target.hasReceipt(missing), false);
  assert.deepEqual((await target.dump()).messages.map(row => row.id), []);
  await target.runAlarm();
  assert.equal(await target.hasReceipt(missing), true, 'NoSuchKey becomes a replay receipt');
  assert.deepEqual((await target.dump()).messages.map(row => row.id), [readable]);
  assert.deepEqual(plain(await target.search('Replayable')), [readable]);
  await untilReady(mailbox);

  const key = boxes.idFromName(nameOf(mailbox)).toString();
  const notices = () => alerts.filter(alert => alert.key === key && alert.source === 'mail:restore_skipped');
  const expected = [{ source: 'mail:restore_skipped', key, title: 'Mailbox restore skipped deliveries with missing mail' }];
  assert.deepEqual(notices(), expected, 'restore did not report its missing raw once');
  await target.expireRestoreSkippedCooldown();
  await target.runAlarm();
  await target.runAlarm();
  assert.deepEqual(notices(), expected, 'later alarms repeated the completed restore alert');
});

test('M3-14b: replay passes a delivery the parser now refuses, and the ready mailbox alerts once', limits, async () => {
  const mailbox = 'replay-refused';
  const target = box(mailbox);
  // An HTML part beside a plain part: PostalMime converts it with htmlToText, which needs it whole.
  const refused = await ingest(mailbox, 'Refused later', 'Content-Type: multipart/mixed; boundary=b\r\n\r\n' +
    '--b\r\nContent-Type: text/plain\r\n\r\nPlain.\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>html</p>\r\n--b--\r\n');
  assert.equal((await consume(refused)).disposition, 'ack');
  assert.equal((await delivery(refused)).state, 'done');
  const readable = await ingestDone(mailbox, 'Replayable');
  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  assert.equal((await request('/parser-working-set?bytes=0')).status, 200);
  try {
    await untilReady(mailbox);
  } finally {
    assert.equal((await request('/parser-working-set?bytes=default')).status, 200);
  }
  assert.equal(await target.hasReceipt(refused), true, 'the refused delivery gets a receipt so replay goes on');
  assert.deepEqual((await target.dump()).messages.map(row => row.id), [readable]);
  await target.runAlarm();
  const key = boxes.idFromName(nameOf(mailbox)).toString();
  const notices = () => alerts.filter(alert => alert.key === key && alert.source === 'mail:restore_refused');
  assert.deepEqual(notices(), [{ source: 'mail:restore_refused', key, title: 'Mailbox restore could not reindex messages within the parser memory bounds' }]);
  await target.runAlarm();
  assert.equal(notices().length, 1, 'one alert per restore');
});

test('delivery replay waits on NoSuchBucket without recording a receipt', limits, async () => {
  const mailbox = 'replay-ambiguous';
  const target = box(mailbox);
  const id = await ingestDone(mailbox, 'Bucketretry');
  const path = objectPath((await delivery(id)).raw_key);
  await target.wipe();
  await target.restoreFromBackup(workspace, mailbox);
  await advance(mailbox, life => life?.state === 'restoring' && life.phase === 'deliveries');
  const before = await target.lifecycle();
  assert.ok(before?.state === 'restoring' && before.phase === 'deliveries');

  missingBuckets.add(path);
  try {
    await target.runAlarm();
    const blocked = await target.lifecycle();
    assert.ok(blocked?.state === 'restoring' && blocked.phase === 'deliveries');
    assert.equal(blocked.failures, before.failures + 1, 'the alarm attempted the GET and retained the failure');
    assert.equal(blocked.after, before.after, 'the failed delivery stays in the replay range');
    assert.equal(await target.hasReceipt(id), false);
  } finally {
    missingBuckets.delete(path);
  }

  await untilReady(mailbox);
  assert.deepEqual(plain(await target.search('Bucketretry')), [id]);
});
