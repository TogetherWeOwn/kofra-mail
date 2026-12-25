import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response, type Request } from 'miniflare';
import { mailboxName } from '../src/mailbox-name.ts';
import { migrateDirectory, seedDirectory } from './fixtures/directory-db.ts';
import type { HoldSweeper, IndexRecoveryMailbox } from './fixtures/mailbox-index-recovery-worker.ts';

const scope = ['workspace', 'mailbox'] as const;
const [late, resent] = ['01KBN8ZJ7G0000000000000000', '01KBN8ZJ7G0000000000000001'];
const limits = { timeout: 30_000 };
const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');
// Attachments from 256 KiB are stored as their own objects.
const files = ['first', 'second'].map(name => `${name} file\n`.repeat(30_000));

const mime = (trace: string) => [`Received: by ${trace}.example.test`, 'Message-ID: <report@example.test>', 'From: sender@example.test',
  'Subject: Report', 'Content-Type: multipart/mixed; boundary=parts', '', ...files.flatMap((content, i) => ['--parts',
    `Content-Type: application/octet-stream; name=${i}.bin`, `Content-Disposition: attachment; filename=${i}.bin`,
    'Content-Transfer-Encoding: base64', '', ...Buffer.from(content).toString('base64').match(/.{1,76}/g)!]),
  '--parts--', ''].join('\r\n');

async function setup(t: TestContext) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./fixtures/mailbox-index-recovery-worker.ts', import.meta.url))],
    bundle: true, external: ['cloudflare:workers'], format: 'esm', platform: 'browser', write: false });
  const objects = new Map<string, ArrayBuffer>();
  const alerts: string[] = [];
  const refused = new Set<string>();
  const runtime = new Miniflare({ modules: [{ type: 'ESModule', path: 'worker.mjs', contents: bundle.outputFiles[0].text }],
    compatibilityDate: '2025-06-01', durableObjects: { MAILBOX: { className: 'IndexRecoveryMailbox', useSQLite: true },
      SWEEPER: { className: 'HoldSweeper', useSQLite: true } },
    bindings: { MAIL_BACKEND_ENABLED: 'on', MAIL_RECOVERY_ENABLED: 'on', MAIL_ENVIRONMENT: 'test',
      KOFRA_S3_ENDPOINT: 'https://object-store.example.test', KOFRA_S3_ACCESS_KEY_ID: 'fixture', KOFRA_S3_SECRET_ACCESS_KEY: 'fixture' },
    r2Buckets: ['MAIL_STATE'], d1Databases: ['DIRECTORY'],
    serviceBindings: { ALERTS: async (request: Request) => {
      alerts.push((await request.json() as { source: string }).source);
      return new Response(null, { status: 202 });
    } },
    outboundService: async (request: Request) => {
      const key = new URL(request.url).pathname.replace(/^\/[^/]+\//, '');
      if (request.method === 'PUT') {
        const body = await request.arrayBuffer();
        if (refused.has(key.split('/')[1])) return new Response(null, { status: 503 });
        objects.set(key, body);
        return new Response(null, { status: 200 });
      }
      const body = objects.get(key);
      return body ? new Response(body, { headers: { 'content-length': String(body.byteLength) } })
        : new Response('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    },
  });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('DIRECTORY');
  await migrateDirectory(db as unknown as D1Database);
  await seedDirectory(db as unknown as D1Database, scope[0], [scope[1]]);
  const boxes = await runtime.getDurableObjectNamespace('MAILBOX');
  const objectId = boxes.idFromName(mailboxName(...scope));
  const box = () => boxes.get(objectId) as unknown as IndexRecoveryMailbox;
  const sweepers = await runtime.getDurableObjectNamespace('SWEEPER') as unknown as { getByName(name: string): HoldSweeper };
  const state = await runtime.getR2Bucket('MAIL_STATE');
  const held = async (id: string) => JSON.parse(await sweepers.getByName(scope[0]).held(`message:${objectId}:${id}`)) as string[];
  const kinds = async (id: string) => (await held(id)).map(key => key.split('/').slice(0, 2).join('/')).sort();
  const rows = async (query: string) => JSON.parse(await box().rows(query)) as Record<string, unknown>[];
  const upload = async (content: string) => {
    const key = await sweepers.getByName(scope[0]).register('raw', sha256(content), 'fixture:upload');
    objects.set(key, new Uint8Array(Buffer.from(content)).buffer);
    return key;
  };
  const evict = async () => { await box().evict().catch(() => {}); };
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await box().expediteReleases().catch(() => {});
      await box().run();
      if (await box().settled()) return;
    }
    assert.fail(`Mailbox did not settle: ${await box().lifecycle()}`);
  };
  return { box, db, objects, alerts, refused, state, manifestKey: `journal/${objectId}/manifest.json`, held, kinds, rows, upload, evict, settle };
}

const rawKind = (content: string) => `raw/${sha256(content)}`;
const attKinds = files.map(content => `att/${sha256(content)}`);

test('an interrupted delivery keeps its attachments through repeated failures until its retry stores the message', limits, async t => {
  const { box, objects, refused, held, kinds, rows, upload, evict, settle } = await setup(t);
  const rawKey = await upload(mime('only'));
  const all = [rawKind(mime('only')), ...attKinds].sort();

  refused.add(sha256(files[1]));
  for (let round = 0; round < 2; round++) {
    assert.notEqual(await box().ingest(late, rawKey), '');
    assert.deepEqual(await kinds(late), all, 'the retry needs what the failed attempt holds');
    await evict();
  }
  refused.clear();
  await box().failCommit(true);
  assert.match(await box().ingest(late, rawKey), /Injected commit failure/);
  await evict();
  await box().failCommit(false);
  assert.equal(await box().ingest(late, rawKey), '');
  await settle();

  assert.deepEqual(await rows('SELECT id FROM messages'), [{ id: late }]);
  assert.deepEqual(await kinds(late), all);
  for (const key of await held(late)) assert.ok(objects.has(key), `${key} must stay readable`);
});

test('an interrupted delivery releases its attachments when its retry is a duplicate of a deleted message', limits, async t => {
  const { box, objects, refused, held, kinds, rows, upload, evict, settle } = await setup(t);
  const lateRaw = await upload(mime('late'));
  refused.add(sha256(files[1]));
  assert.notEqual(await box().ingest(late, lateRaw), '');
  refused.clear();
  await evict();
  assert.equal((await kinds(late)).length, 3);

  assert.equal(await box().ingest(resent, await upload(mime('resent'))), '');
  await box().purge(resent);
  await settle();
  assert.deepEqual(await rows('SELECT id FROM messages'), []);

  const stored = [...objects.keys()];
  await box().failCommit(true);
  for (let round = 0; round < 2; round++) {
    assert.match(await box().ingest(late, lateRaw), /Injected commit failure/);
    await evict();
  }
  await box().failCommit(false);
  assert.equal(await box().ingest(late, lateRaw), '');
  await settle();
  assert.deepEqual(await rows('SELECT id FROM messages'), [], 'the deletion stands');
  assert.deepEqual(await held(late), []);
  assert.deepEqual([...objects.keys()], stored, 'a duplicate stores nothing');

  assert.equal(await box().ingest(late, lateRaw), '');
  await settle();
  assert.deepEqual(await held(late), []);
});

test('a duplicate releases only its own holds while the stored copy stays readable', limits, async t => {
  const { box, objects, refused, held, kinds, rows, upload, settle } = await setup(t);
  const lateRaw = await upload(mime('late'));
  refused.add(sha256(files[1]));
  assert.notEqual(await box().ingest(late, lateRaw), '');
  refused.clear();
  assert.equal(await box().ingest(resent, await upload(mime('resent'))), '');
  assert.equal(await box().ingest(late, lateRaw), '');
  await settle();
  assert.deepEqual(await rows('SELECT id FROM messages'), [{ id: resent }]);
  assert.deepEqual(await held(late), []);
  assert.deepEqual(await kinds(resent), [rawKind(mime('resent')), ...attKinds].sort());
  for (const key of await held(resent)) assert.ok(objects.has(key), `${key} must stay readable`);
});

test('a restore drops alerts and link counters of the state it replaces, however often it restarts', limits, async t => {
  const { box, alerts, rows, settle } = await setup(t);
  assert.equal(await box().setLabel(...scope, 'kept', 'Kept'), undefined);
  await settle();
  for (let round = 0; round < 2; round++) {
    await box().seed(`INSERT INTO mailbox_send_result_alerts VALUES ('gone', 1, 1, 'unapplied', 1), ('gone', 1, 1, 'stuck', 1);
      INSERT INTO mailbox_link_counters VALUES ('gone', 1, 2, 3);
      INSERT INTO mailbox_alerts VALUES ('holder_source_lost', 1, NULL), ('send_invariant', 1, ${Date.now()})`);
    await box().restartRestore();
    await settle();
    assert.deepEqual(alerts, [], 'nothing in the restored mailbox deserves an alert');
    for (const table of ['mailbox_send_result_alerts', 'mailbox_link_counters', 'mailbox_alerts']) {
      assert.deepEqual(await rows(`SELECT * FROM ${table}`), [], table);
    }
    assert.deepEqual(await rows('SELECT id FROM labels'), [{ id: 'kept' }]);
  }
});

test('an operator event that nobody received yet survives a restore and is recorded once', limits, async t => {
  const { box, db, rows, settle } = await setup(t);
  assert.equal(await box().setLabel(...scope, 'kept', 'Kept'), undefined);
  await settle();
  const now = Date.now();
  const day = Math.floor(now / 86_400_000);
  for (let round = 0; round < 2; round++) {
    await box().seed(`INSERT INTO mailbox_send_event_outbox VALUES (${day}, 'send_deadline', ${now})`);
    await box().restartRestore();
    await settle();
    assert.deepEqual(await rows('SELECT * FROM mailbox_send_event_outbox'), []);
    const { results } = await db.prepare('SELECT key FROM mail_alerts').all();
    assert.deepEqual(results, [{ key: `send-event:test:send_deadline:${day}` }]);
  }
});

test('a restore that restarts while it is blocked keeps the cooldown of its alert', limits, async t => {
  const { box, alerts, state, manifestKey, settle } = await setup(t);
  assert.equal(await box().setLabel(...scope, 'kept', 'Kept'), undefined);
  await settle();
  await state.delete(manifestKey);
  for (let round = 0; round < 3; round++) {
    await box().restartRestore();
    await box().run();
    assert.equal(JSON.parse(await box().lifecycle()).state, 'missing');
    assert.deepEqual(alerts, ['mail:restore_blocked']);
  }
});
