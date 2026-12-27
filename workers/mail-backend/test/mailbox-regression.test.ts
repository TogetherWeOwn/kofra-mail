import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { TextEncoder } from 'node:util';
import { build } from 'esbuild';
import { Miniflare, Response, type Request } from 'miniflare';
import type { JournalEvent, JournalRow } from '../src/mail-journal.ts';
import type { Lifecycle, MailboxManifest } from '../src/mailbox-recovery.ts';
import { Outbox } from '../src/outbox.ts';
import { mailboxName } from '../src/mailbox-name.ts';
import { ATTACHMENT_SEARCH_BOUNDARY, MAILBOX_SCHEMA, upgradeMailboxSchema } from '../src/mailbox-schema.ts';
import { directorySetup, migrateDirectory, seedDirectory, withDirectorySetup } from './fixtures/directory-db.ts';
import type { RegressionMailbox } from './fixtures/mailbox-regression-worker.ts';

const scope = ['workspace', 'mailbox'] as const;
const id = '01KBN8ZJ7G0000000000000000';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const message = new TextEncoder().encode('From: sender@example.test\r\nSubject: Reindex me\r\n\r\nFixture body\r\n');
const rawKey = `raw/${sha256(message)}/${id}`;
const workerdTest = { timeout: 15_000 };

async function setup(t: TestContext, getRaw?: (path: string) => Response | Promise<Response>,
  onAlert?: (source: unknown) => Promise<void>, beforeDraftPut?: () => Promise<void>) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./fixtures/mailbox-regression-worker.ts', import.meta.url))],
    bundle: true, external: ['cloudflare:workers'], format: 'esm', platform: 'browser', write: false });
  const alerts: unknown[] = [];
  const draftObjects = new Map<string, ArrayBuffer>();
  const runtime = new Miniflare(withDirectorySetup({ modules: [{ type: 'ESModule', path: 'worker.mjs', contents: bundle.outputFiles[0].text }],
    compatibilityDate: '2025-06-01', durableObjects: { MAILBOX: { className: 'RegressionMailbox', useSQLite: true },
      SWEEPER: { className: 'Sweeper', useSQLite: true } },
    bindings: { MAIL_BACKEND_ENABLED: 'on', MAIL_RECOVERY_ENABLED: 'on', MAIL_LOCAL_API: 'on', KOFRA_S3_ENDPOINT: 'https://object-store.example.test',
      KOFRA_S3_ACCESS_KEY_ID: 'fixture', KOFRA_S3_SECRET_ACCESS_KEY: 'fixture' },
    r2Buckets: ['MAIL_STATE'], d1Databases: ['DIRECTORY'],
    serviceBindings: { ALERTS: async (request: Request) => {
      const body = await request.json() as { source: unknown };
      alerts.push(body.source);
      await onAlert?.(body.source);
      return new Response(null, { status: 202 });
    } },
    outboundService: async (request: Request) => {
      const { pathname } = new URL(request.url);
      if (request.method === 'GET') {
        const draft = draftObjects.get(pathname);
        if (draft) return new Response(draft, { headers: { 'content-length': String(draft.byteLength) } });
        assert.ok(getRaw, 'unexpected mail object GET');
        return getRaw(pathname);
      }
      assert.equal(request.method, 'PUT');
      assert.match(pathname, /\/(?:drafts\/[a-f0-9]{64}|raw\/[a-f0-9]{64}\/[A-Z0-9]{26})$/);
      const bytes = await request.arrayBuffer();
      await beforeDraftPut?.();
      draftObjects.set(pathname, bytes);
      return new Response(null, { status: 201 });
    },
  }));
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database('DIRECTORY');
  const directory = directorySetup(runtime);
  await migrateDirectory(directory);
  await seedDirectory(directory, scope[0], [scope[1]]);
  const boxes = await runtime.getDurableObjectNamespace('MAILBOX');
  const objectId = boxes.idFromName(mailboxName(...scope));
  const stub = () => boxes.get(objectId) as unknown as RegressionMailbox;
  const box = stub();
  const journal = await runtime.getR2Bucket('MAIL_STATE');
  const manifestKey = `journal/${objectId}/manifest.json`;
  const manifest = async () => {
    const object = await journal.get(manifestKey);
    assert.ok(object, 'mailbox manifest is missing');
    const body = await object.text();
    return { etag: object.etag, body, value: JSON.parse(body) as MailboxManifest };
  };
  const lifecycle = async () => JSON.parse(await box.lifecycle()) as Lifecycle;
  const pending = async () => JSON.parse(await box.journal()) as { modseq: number; flushed: number };
  return { box, stub, db, journal, manifest, manifestKey, alerts, lifecycle, pending };
}

test('mail API reads an M1 delivery and applies whole-thread set mutations', workerdTest, async t => {
  const { box, db } = await setup(t, path => {
    assert.ok(path.endsWith(rawKey));
    return new Response(message, { headers: { 'content-length': String(message.byteLength) } });
  });
  const options = { canSendAs: ['member@example.test'] };
  await box.prepare();
  const first = await box.mailApi(...scope, 'getSession', {}, undefined, options);
  await new Outbox(db as unknown as D1Database).insert({ id, workspaceId: scope[0], mailboxId: scope[1], rawKey,
    envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt: 1000, authResults: null });
  assert.equal(await box.deliver(id), 'indexed');
  const page = await box.mailApi(...scope, 'listThreads', { view: 'inbox', q: 'from:sender "fixture body"' }, undefined, options);
  assert.deepEqual((page.body as { items: { id: string; unread: boolean }[] }).items.map(x => [x.id, x.unread]), [[id, true]]);
  assert.notDeepEqual((page.body as { state: string }).state, (first.body as { state: string }).state);
  const other = await box.mailApi('other', scope[1], 'getThread', { threadId: id }, undefined, options);
  assert.deepEqual(other.error, { code: 'not_found' });
  const content = await box.mailContent(...scope, id);
  assert.match((content.body as { text: string }).text, /Fixture body/);
  const bad = await box.mailApi(...scope, 'updateThreads', {}, { ids: [id, 'missing'], set: { folder: 'archive' } }, options);
  assert.equal(bad.error?.code, 'not_found');
  const unchanged = await box.mailApi(...scope, 'listThreads', { view: 'inbox', q: 'from:sender "fixture body"' }, undefined, options);
  assert.deepEqual(unchanged.body, page.body);
  const moved = await box.mailApi(...scope, 'updateThreads', {}, { ids: [id], set: { folder: 'archive', starred: true } }, options);
  const starred = await box.mailApi(...scope, 'listThreads', { view: 'starred' }, undefined, options);
  assert.equal((starred.body as { items: { id: string }[] }).items[0].id, id);
  assert.equal((starred.body as { state: string }).state, (moved.body as { state: string }).state);
  await box.setFlags(...scope, id, 0xffff, []);
  const m1 = await box.mailApi(...scope, 'listThreads', { view: 'inbox', q: 'from:sender "fixture body"' }, undefined, options);
  assert.deepEqual((m1.body as { items: { id: string; unread: boolean }[] }).items.map(x => [x.id, x.unread]), [[id, true]], 'M1 flag bits are not folder or read state');
});

async function filenameMailbox(t: TestContext) {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  let reads = 0;
  const unavailable = new Map<string, number>();
  const { stub, db } = await setup(t, path => {
    const status = unavailable.get(path.split('/').at(-1)!);
    if (status) return new Response(status === 404 ? '<Error><Code>NoSuchKey</Code></Error>' : null, { status });
    const raw = objects.get(path.split('/').at(-1)!);
    assert.ok(raw);
    reads++;
    return new Response(raw, { headers: { 'content-length': String(raw.byteLength) } });
  });
  const outbox = new Outbox(db as unknown as D1Database);
  const deliver = async (id: string, files: string[]) => {
    const raw = new TextEncoder().encode([
      'From: sender@example.test', `Subject: Pack ${id}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=pack', '',
      '--pack', 'Content-Type: text/plain', '', 'Fixture body',
      ...files.flatMap((name, i) => ['--pack', 'Content-Type: application/octet-stream', `Content-Disposition: attachment; filename="${name}"`,
        'Content-Transfer-Encoding: base64', '', Buffer.from(`part-${i + 1}`).toString('base64')]),
      '--pack--', '',
    ].join('\r\n'));
    objects.set(id, raw);
    await outbox.insert({ id, workspaceId: scope[0], mailboxId: scope[1], rawKey: `raw/${sha256(raw)}/${id}`,
      envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt: 1000, authResults: null });
    assert.equal(await stub().deliver(id), 'indexed');
  };
  const search = async (q: string, limit = '50') => {
    const result = await stub().mailApi(...scope, 'listThreads', { view: 'all', q, limit }, undefined, { canSendAs: [] });
    assert.equal(result.error, undefined);
    const { items, state } = result.body as { items: { id: string }[]; state: string };
    return { ids: items.map(item => item.id).sort(), state };
  };
  return { stub, deliver, search, unavailable, reads: () => reads };
}

test('filename search uses the displayed legacy names before and after opening a thread', workerdTest, async t => {
  const { stub, deliver, search } = await filenameMailbox(t);
  let box = stub();
  await box.prepare();
  await box.setMailApiEnabled(false);
  const prefix = Array.from({ length: 33 }, () => 'x'.repeat(250));
  await deliver(id, [...prefix, 'floor/plan.pdf', 'next' + 'y'.repeat(251) + ' hiddenmarker.txt']);
  await box.setMailApiEnabled(true);
  assert.deepEqual((await search('floorplan')).ids, [id]);
  assert.deepEqual((await search('hiddenmarker')).ids, []);
  await box.run();
  await box.seedClippedFilenames(prefix.join(' ').slice(0, 8192));
  await assert.rejects(box.evict());
  box = stub();
  await box.run();
  const check = async () => {
    assert.deepEqual((await search('floorplan')).ids, [id]);
    assert.deepEqual((await search('"floorplan.pdf"')).ids, [id]);
    assert.deepEqual((await search('hiddenmarker')).ids, []);
    assert.deepEqual((await search('"pdf next"')).ids, []);
  };
  await check();
  const before = await search('floorplan');
  const opened = await box.mailApi(...scope, 'getThread', { threadId: id }, undefined, { canSendAs: [] });
  assert.equal(opened.error, undefined);
  const files = (opened.body as { messages: { attachments: { name: string }[] }[] }).messages[0].attachments;
  assert.deepEqual(files.slice(-2).map(file => file.name), ['floorplan.pdf', 'next' + 'y'.repeat(251)]);
  await check();
  assert.deepEqual(await search('floorplan'), before);
});

for (const legacy of [false, true]) test(`only a real attachment can match the overflow summary (legacy: ${legacy})`, workerdTest, async t => {
  const { stub, deliver, search, reads } = await filenameMailbox(t);
  const real = id.slice(0, -1) + '1';
  const files = Array.from({ length: 511 }, () => 'ordinary-part.txt');
  let box = stub();
  await box.prepare();
  if (legacy) {
    await box.setMailApiEnabled(false);
    await box.simulateUnmarkedFilenames();
  }
  await deliver(id, [...files, 'unlisted.txt', 'hidden.txt']);
  await deliver(real, [...files, '(2 more attachments)']);
  const check = async () => {
    assert.deepEqual((await search('"more attachments"')).ids, [real]);
    assert.deepEqual((await search('unlisted')).ids, []);
    assert.deepEqual((await search('hidden')).ids, []);
  };
  if (legacy) await box.setMailApiEnabled(true);
  else await check();
  await box.run();
  await box.seedClippedFilenames(files.join(' ').slice(0, 8192));
  await assert.rejects(box.evict());
  box = stub();
  await box.run();
  await check();
  assert.equal(reads(), legacy ? 4 : 2, 'only ambiguous unmarked parts need another MIME read');
  for (const [threadId, count] of [[id, 511], [real, 512]] as const) {
    const opened = await box.mailApi(...scope, 'getThread', { threadId }, undefined, { canSendAs: [] });
    assert.equal((opened.body as { messages: { attachments: unknown[] }[] }).messages[0].attachments.length, count);
  }
  await check();
  await box.seedClippedFilenames('ordinary (2 more attachments)', id);
  await assert.rejects(box.evict());
  box = stub();
  await check();
  const { body } = await box.mailContent(...scope, real, 512);
  assert.ok(body && 'stream' in body);
  assert.equal(await new globalThis.Response(body.stream).text(), 'part-512');
  assert.equal((await box.mailContent(...scope, id, 512)).error?.code, 'not_found');
});

for (const kind of ['file', 'summary', 'both']) test(`first search waits for legacy part 512 verification: ${kind}`, workerdTest, async t => {
  const { stub, deliver, reads, search, unavailable } = await filenameMailbox(t);
  const summary = id.slice(0, -1) + '1';
  const prefix = Array.from({ length: 511 }, () => 'ordinary.txt');
  let box = stub();
  await box.prepare();
  await box.setMailApiEnabled(false);
  await box.simulateUnmarkedFilenames();
  if (kind !== 'summary') await deliver(id, [...prefix, '(2 more attachments)']);
  if (kind !== 'file') await deliver(summary, [...prefix, 'first.txt', 'second.txt']);
  await box.seedUnmarkedNames();
  await assert.rejects(box.evict());
  box = stub();
  const before = reads();
  for (const [q, limit] of [['attachments', '1'], ['"more attachments"', '50'], ['(', '100']]) {
    const page = await box.mailApi(...scope, 'listThreads', { view: 'all', q, limit }, undefined, { canSendAs: [] });
    assert.deepEqual(page.error, { code: 'mailbox_restoring', retryAfterSeconds: 1 });
    assert.equal(page.body, undefined);
  }
  assert.equal(reads(), before, 'repeated searches leave MIME verification to the alarm');
  assert.ok(await box.filenameTimer());
  await assert.rejects(box.evict());
  box = stub();
  if (kind === 'file') {
    await box.failFilenameCheckpoint(true);
    unavailable.set(id, 503);
    await box.expediteFilenameRetry();
    unavailable.clear();
    await box.failFilenameCheckpoint(false);
  } else if (kind === 'both') {
    await box.failFilenameCheckpoint(true);
    for (let attempt = 0; attempt < 8; attempt++) {
      const start = Date.now();
      await box.expediteFilenameRetry();
      const due = await box.filenameTimer();
      assert.ok(Number(due) >= start + 60_000);
      const page = await box.mailApi(...scope, 'listThreads', { view: 'all', q: 'attachments' }, undefined, { canSendAs: [] });
      assert.equal(page.error?.code, 'mailbox_restoring');
      assert.equal(await box.filenameTimer(), due, 'search respects the alarm backoff');
      assert.equal(reads() - before, 2, 'retry the failed checkpoint without rereading both originals');
    }
    await box.failFilenameCheckpoint(false);
  }
  await box.expediteFilenameRetry();
  for (const q of ['attachments', '"more attachments"', '(']) {
    assert.deepEqual((await search(q)).ids, kind === 'summary' ? [] : [id]);
  }
  assert.equal(reads() - before, kind === 'both' ? 2 : 1);
  assert.equal(await box.filenameTimer(), undefined);
});

test('filename search waits for the full index before paging matches', workerdTest, async t => {
  const { stub, deliver, search, reads } = await filenameMailbox(t);
  let box = stub();
  await box.prepare();
  await box.setMailApiEnabled(false);
  const keys = Array.from({ length: 16 }, (_, n) => id.slice(0, -2) + String(n + 1).padStart(2, '0'));
  const legacy = async () => {
    await box.seedUnmarkedNames();
    await assert.rejects(box.evict());
    box = stub();
  };
  const page = (q: string, limit: string, cursor?: string) => box.mailApi(...scope, 'listThreads',
    { view: 'all', q, limit, ...(cursor && { cursor }) }, undefined, { canSendAs: [] });
  for (const key of keys) {
    await deliver(key, [key === keys[9] ? 'in/voice.pdf' : 'order.pdf', 'x'.repeat(255) + ' hidden', ...Array(14).fill('plain.txt')]);
    if (key === keys[9]) {
      await legacy();
      assert.deepEqual((await search('invoice', '50')).ids, [key]);
      await box.setMailApiEnabled(false);
    }
  }
  for (const query of ['plain', 'hidden', 'absent']) {
    await legacy();
    assert.equal((await page('has:attachment', '1')).error, undefined);
    const first = await page(query, query === 'absent' ? '100' : '1');
    assert.deepEqual(first.error, { code: 'mailbox_restoring', retryAfterSeconds: 1 });
    assert.equal(first.body, undefined);
    if (query !== 'plain') {
      assert.deepEqual((await search(query, '100')).ids, []);
      continue;
    }
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const result = await page(query, '1', cursor ?? undefined);
      assert.equal(result.error, undefined);
      const body = result.body as { items: { id: string }[]; nextCursor: string | null };
      assert.equal(body.items.length, 1);
      ids.push(body.items[0].id);
      assert.ok(ids.length <= keys.length);
      cursor = body.nextCursor;
      if (ids.length === 1) await box.run();
    } while (cursor);
    assert.deepEqual(ids, keys.toReversed());
  }
  assert.equal(reads(), keys.length);
});

test('unmarked filenames never expose hidden terms while repair is pending', workerdTest, async t => {
  const { stub, deliver, search } = await filenameMailbox(t);
  let box = stub();
  await box.prepare();
  await box.setMailApiEnabled(false);
  await box.simulateUnmarkedFilenames();
  const keys = Array.from({ length: 18 }, (_, i) => id.slice(0, -2) + String(i).padStart(2, '0'));
  for (const key of keys) await deliver(key, ['floor/plan.pdf', 'x'.repeat(255) + ' invisible !!! tag:private', 'normal.txt']);
  await box.seedUnmarkedNames();
  const restart = async () => { await assert.rejects(box.evict()); box = stub(); };
  await restart();
  assert.deepEqual((await search('floorplan')).ids, keys, 'the first result page spans repair batches');
  for (const query of ['invisible', '!!!']) {
    await box.seedUnmarkedNames();
    await restart();
    assert.deepEqual((await search(query, '1')).ids, [], 'an older writer replaced text beyond the first batch');
  }
  for (const stage of ['cold', 'partial', 'restarted', 'complete']) {
    if (stage === 'restarted') await restart();
    if (stage === 'partial' || stage === 'complete') await box.run();
    for (const query of ['invisible', '"invisible"', '!!!', '"!!!"', 'tag:private', 'body invisible']) {
      assert.deepEqual((await search(query)).ids, [], stage + ' ' + query);
    }
    for (const query of ['floorplan', '"floorplan.pdf"', 'body normal', 'fixture']) {
      assert.deepEqual((await search(query)).ids, keys, stage + ' ' + query);
    }
  }
});

for (const status of [404, 503]) test(`an unreadable original hides only uncertain parts and retries after ${status}`, workerdTest, async t => {
  const { stub, deliver, search, unavailable } = await filenameMailbox(t);
  const real = id.slice(0, -1) + '1';
  const next = id.slice(0, -1) + '2';
  const prefix = Array.from({ length: 511 }, () => 'ordinary.txt');
  let box = stub();
  await box.prepare();
  await box.setMailApiEnabled(false);
  await box.simulateUnmarkedFilenames();
  await deliver(id, [...prefix, 'unlisted.txt', 'hidden.txt']);
  await deliver(real, [...prefix, '(2 more attachments)']);
  await deliver(next, [...prefix.slice(0, 510), 'blueprint.txt', '(budget more attachments)']);
  await box.seedClippedFilenames('ordinary');
  await box.seedUnverifiedLastPart(next);
  unavailable.set(id, status);
  unavailable.set(real, status);
  await assert.rejects(box.evict());
  box = stub();
  await box.run();
  await box.expediteFilenameRetry();
  assert.deepEqual((await search('blueprint')).ids, [next]);
  assert.deepEqual((await search('attachments')).ids, [next]);
  assert.deepEqual((await search('ordinary')).ids, [id, real, next]);
  for (const messageId of [id, real]) {
    const meta = await box.mailApi(...scope, 'getAttachmentUrl', { messageId, part: '512' }, undefined, { canSendAs: [] });
    assert.equal(meta.error?.code, 'not_found');
    assert.equal((await box.mailContent(...scope, messageId, 512)).error?.code, 'not_found');
    if (status === 404) {
      const thread = await box.mailApi(...scope, 'getThread', { threadId: messageId }, undefined, { canSendAs: [] });
      assert.equal((thread.body as { messages: { attachments: unknown[] }[] }).messages[0].attachments.length, 511);
    }
  }
  unavailable.clear();
  await assert.rejects(box.evict());
  box = stub();
  await box.expediteFilenameRetry();
  assert.deepEqual((await search('"more attachments"')).ids, [real, next]);
  const { body } = await box.mailContent(...scope, real, 512);
  assert.ok(body && 'stream' in body);
  assert.equal(await new globalThis.Response(body.stream).text(), 'part-512');
  assert.equal((await box.mailContent(...scope, id, 512)).error?.code, 'not_found');
  assert.equal(await box.filenameTimer(), undefined);
});

test('filename retries stop for a persistently unavailable original', workerdTest, async t => {
  const { stub, deliver, unavailable, search } = await filenameMailbox(t);
  let box = stub();
  await box.prepare();
  await box.setMailApiEnabled(false);
  await box.simulateUnmarkedFilenames();
  await deliver(id, [...Array.from({ length: 511 }, () => 'ordinary.txt'), '(2 more attachments)']);
  await box.seedClippedFilenames('ordinary');
  unavailable.set(id, 503);
  await assert.rejects(box.evict());
  box = stub();
  for (let i = 0; i < 6; i++) await box.expediteFilenameRetry();
  assert.equal(await box.filenameTimer(), undefined);
  assert.deepEqual((await search('ordinary')).ids, [id]);
  assert.deepEqual((await search('attachments')).ids, []);
  assert.equal(await box.filenameTimer(), undefined);
  unavailable.clear();
  await box.setMailApiClock(Date.now() + 2 * 60 * 60_000);
  await search('ordinary');
  await box.expediteFilenameRetry();
  assert.deepEqual((await search('attachments')).ids, [id]);
  assert.equal(await box.filenameTimer(), undefined);
});

test('a populated mailbox repairs clipped filename searches in place across failure and eviction', workerdTest, async t => {
  const prefix = Array.from({ length: 32 }, (_, i) => String(i).padStart(255, 'x'));
  const names = [...prefix, 'blueprint.txt', 'floor plan.pdf'];
  const { stub, deliver, search, reads } = await filenameMailbox(t);
  let box = stub();
  const restart = async () => { await assert.rejects(box.evict()); box = stub(); };
  const keys = Array.from({ length: 19 }, (_, i) => id.slice(0, -2) + String(i + 1).padStart(2, '0'));
  const ids = keys.slice(16);
  await box.prepare();
  for (const key of keys.slice(0, 16)) await deliver(key, ['ordinary.txt']);
  for (const key of ids) await deliver(key, names);
  await box.run();
  const clipped = prefix.join(` ${ATTACHMENT_SEARCH_BOUNDARY} `);
  await box.seedClippedFilenames(clipped);
  await restart();
  // Inspect the alarm's work directly. A user search must finish checking
  // the remaining rows before it can return a page.
  const checkpoint = async () => {
    const session = await box.mailApi(...scope, 'getSession', {}, undefined, { canSendAs: [] });
    return { ids: await box.indexedFilenames('blueprint'), state: (session.body as { state: string }).state };
  };
  const before = await checkpoint();
  const queries = ['blueprint', '"blueprint.txt"', 'floor', '"floor plan.pdf"'];
  for (const q of queries) assert.deepEqual(await box.indexedFilenames(q), []);
  await box.run();
  assert.deepEqual(await checkpoint(), before, 'first batch stops at 16 short lists');
  await box.failFilenameCheckpoint(true);
  await box.expediteFilenameRetry();
  assert.deepEqual(await checkpoint(), before, 'failed checkpoint rolls back the search rows too');
  await box.failFilenameCheckpoint(false);
  await restart();
  await box.expediteFilenameRetry();
  const partial = await checkpoint();
  assert.deepEqual(partial.ids, ids.slice(0, 2));
  assert.notEqual(partial.state, before.state);
  await restart();
  assert.deepEqual(await checkpoint(), partial);
  await Promise.all([box.expediteFilenameRetry(), deliver(id, names)]);
  await restart();
  await box.run();
  for (const q of queries) assert.deepEqual((await search(q)).ids, [id, ...ids]);
  assert.deepEqual((await search('"fixture body"')).ids, [id, ...keys]);
  assert.deepEqual((await search('"txt floor"')).ids, []);
  await box.seedClippedFilenames(clipped, id);
  await restart();
  assert.deepEqual(await box.indexedFilenames('blueprint'), ids, 'an older writer clipped the hydrated message during rollback');
  assert.deepEqual((await search('blueprint')).ids, [id, ...ids], 'the first search repairs displayed names too');
  await box.run();
  for (const q of queries) assert.deepEqual((await search(q)).ids, [id, ...ids]);
  const repaired = await search('blueprint');
  await box.expediteFilenameRetry();
  await restart();
  await box.run();
  assert.deepEqual(await search('blueprint'), repaired, 'revisiting healthy rows leaves the state unchanged');
  assert.deepEqual(await box.searchRowIds(), [id, ...keys]);
  assert.deepEqual(await box.deliveredIds(), [id, ...keys]);
  assert.equal(reads(), keys.length + 1, 'only deliveries read raw objects');
  for (const part of [33, 34]) {
    const { body } = await box.mailContent(...scope, ids[0], part);
    assert.ok(body && 'stream' in body);
    assert.equal(body.name, names[part - 1]);
    assert.equal(await new globalThis.Response(body.stream).text(), `part-${part}`);
  }
});

test('mail API hydrates legacy indexed M1 messages from verified MIME once', workerdTest, async t => {
  const wire = new TextEncoder().encode([
    'From: Legacy Sender <sender@example.test>', 'Subject: M1 message', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=legacy', '', '--legacy',
    'Content-Type: text/html; charset=UTF-8', '', '<p>Legacy body</p><img src="https://example.test/image.png">',
    ...['blue', 'train.txt', 'green fields.pdf'].flatMap((name) => ['--legacy',
      'Content-Type: application/octet-stream', `Content-Disposition: attachment; filename="${name}"`, '', 'test']),
    '--legacy--', '',
  ].join('\r\n'));
  const key = `raw/${sha256(wire)}/${id}`;
  let reads = 0;
  const { box, db } = await setup(t, path => {
    reads++;
    assert.ok(path.endsWith(key));
    return new Response(wire, { headers: { 'content-length': String(wire.byteLength) } });
  });
  await box.prepare();
  await box.setMailApiEnabled(false);
  await box.simulateUnmarkedFilenames();
  await new Outbox(db as unknown as D1Database).insert({ id, workspaceId: scope[0], mailboxId: scope[1], rawKey: key,
    envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt: 1000, authResults: null });
  assert.equal(await box.deliver(id), 'indexed');
  const options = { canSendAs: ['member@example.test'] };
  assert.equal((await box.mailApi(...scope, 'getThread', { threadId: id }, undefined, options)).error?.code, 'not_implemented');
  await box.setMailApiEnabled(true);
  const search = async (q: string) => {
    const result = await box.mailApi(...scope, 'listThreads', { view: 'all', q }, undefined, options);
    assert.equal(result.error, undefined);
    return (result.body as { items: { id: string }[] }).items.map(item => item.id);
  };
  assert.deepEqual(await search('from:sender@example.test'), [id]);
  assert.deepEqual(await search('from:"legacy sender"'), []);
  assert.deepEqual(await search('"blue train"'), [], 'a legacy phrase must not span filenames');
  assert.deepEqual(await search('blue train'), [id], 'legacy unquoted terms can match separate filenames');
  assert.deepEqual(await search('"legacy body" blue'), [id], 'a body phrase can combine with an unquoted filename term');
  assert.deepEqual(await search('"green fields"'), [], 'legacy quoted filename matches wait for hydration');
  const thread = () => box.mailApi(...scope, 'getThread', { threadId: id }, undefined, options);
  const result = await thread();
  assert.deepEqual(await search('from:"legacy sender"'), [id]);
  assert.deepEqual(await search('"blue train"'), []);
  assert.deepEqual(await search('"green fields"'), [id], 'a phrase can match inside a hydrated filename');
  const [first] = (result.body as { messages: { from: { name: string }; hasHtml: boolean; remoteImages: boolean }[] }).messages;
  assert.equal(first.from.name, 'Legacy Sender');
  assert.equal(first.hasHtml, true);
  assert.equal(first.remoteImages, true);
  assert.equal(reads, 2);
  assert.deepEqual((await thread()).body, result.body);
  assert.equal(reads, 2, 'the digest-verified metadata is persisted in the derived index');
});

test('a stored message gains its background image flag on open, and still opens when its raw object cannot be read', workerdTest, async t => {
  const wire = new TextEncoder().encode('From: sender@example.test\r\nSubject: Stored\r\nContent-Type: text/html\r\n\r\n' +
    '<p style="background:url(https://example.test/image.png)">Stored body</p>');
  const key = `raw/${sha256(wire)}/${id}`;
  let reads = 0;
  let storage: 'up' | 'down' | 'stalled' = 'up';
  const stalled = Promise.withResolvers<Response>();
  const { box, db } = await setup(t, () => {
    reads++;
    if (storage === 'down') return new Response(null, { status: 503 });
    return storage === 'stalled' ? stalled.promise : new Response(wire, { headers: { 'content-length': String(wire.byteLength) } });
  });
  await box.prepare();
  await new Outbox(db as unknown as D1Database).insert({ id, workspaceId: scope[0], mailboxId: scope[1], rawKey: key,
    envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt: 1000, authResults: null });
  assert.equal(await box.deliver(id), 'indexed');
  const open = async () => {
    const { body, error } = await box.mailApi(...scope, 'getThread', { threadId: id }, undefined, { canSendAs: ['member@example.test'] });
    assert.equal(error, undefined);
    return (body as { messages: { remoteImages: boolean }[] }).messages.map(row => row.remoteImages);
  };
  assert.deepEqual(await open(), [true]);
  await box.forgetBackgrounds(id);
  for (storage of ['down', 'stalled'] as const) assert.deepEqual(await open(), [false], storage);
  stalled.resolve(new Response(null, { status: 503 }));
  storage = 'up';
  assert.deepEqual(await open(), [true]);
  const after = reads;
  assert.deepEqual(await open(), [true]);
  assert.equal(reads, after, 'a message is read again only once');
});

test('mail API keeps healthy legacy thread rows when one raw object is confirmed missing', workerdTest, async t => {
  const replyId = `${id.slice(0, -1)}1`;
  const first = new TextEncoder().encode('From: Healthy Sender <first@example.test>\r\nSubject: Legacy thread\r\n' +
    'Message-ID: <legacy@example.test>\r\n\r\nFirst body');
  const reply = new TextEncoder().encode('From: Missing Sender <reply@example.test>\r\nSubject: Re: Legacy thread\r\n' +
    'In-Reply-To: <legacy@example.test>\r\n\r\nReply body');
  const firstKey = `raw/${sha256(first)}/${id}`;
  const replyKey = `raw/${sha256(reply)}/${replyId}`;
  let replyStatus = 200;
  const { box, db } = await setup(t, path => {
    if (path.endsWith(replyKey) && replyStatus === 404) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    if (path.endsWith(replyKey) && replyStatus === 503) return new Response(null, { status: 503 });
    assert.ok(path.endsWith(firstKey) || path.endsWith(replyKey));
    const source = path.endsWith(firstKey) ? first : reply;
    return new Response(source, { headers: { 'content-length': String(source.byteLength) } });
  });
  await box.prepare();
  await box.setMailApiEnabled(false);
  const outbox = new Outbox(db as unknown as D1Database);
  for (const [messageId, key, createdAt] of [[id, firstKey, 1000], [replyId, replyKey, 2000]] as const) {
    await outbox.insert({ id: messageId, workspaceId: scope[0], mailboxId: scope[1], rawKey: key,
      envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt, authResults: null });
    assert.equal(await box.deliver(messageId), 'indexed');
  }
  await box.setMailApiEnabled(true);
  const thread = () => box.mailApi(...scope, 'getThread', { threadId: id }, undefined, { canSendAs: ['member@example.test'] });
  replyStatus = 503;
  assert.equal((await thread()).error?.code, 'unavailable');
  replyStatus = 404;
  const result = await thread();
  assert.equal(result.error?.code, undefined);
  const { messages } = result.body as { messages: { id: string; from: { name: string; email: string }; text: string }[] };
  assert.deepEqual(messages.map(row => [row.id, row.from.name, row.from.email, row.text]), [
    [id, 'Healthy Sender', 'first@example.test', 'First body\n'],
    [replyId, '', 'reply@example.test', 'Reply body\n'],
  ]);
});

test('getThread hydrates at most two legacy messages at once and answers only after both reads settle', workerdTest, async t => {
  const ids = [0, 1, 2].map(n => `${id.slice(0, -1)}${n}`);
  const wires = ids.map((_, n) => new TextEncoder().encode(`From: sender@example.test\r\nSubject: ${n ? 'Re: ' : ''}Legacy\r\n` +
    `${n ? 'In-Reply-To' : 'Message-ID'}: <legacy@example.test>\r\n\r\nBody ${n}`));
  const keys = wires.map((wire, n) => `raw/${sha256(wire)}/${ids[n]}`);
  let inFlight = 0, most = 0, failNext = false;
  const { box, db } = await setup(t, async path => {
    const n = keys.findIndex(key => path.endsWith(key));
    assert.ok(n >= 0);
    most = Math.max(most, ++inFlight);
    try {
      const fail = failNext;
      failNext = false;
      await new Promise(resolve => setTimeout(resolve, fail ? 50 : 300));
      if (fail) return new Response(null, { status: 503 });
      return new Response(wires[n], { headers: { 'content-length': String(wires[n].byteLength) } });
    } finally { inFlight--; }
  });
  await box.prepare();
  await box.setMailApiEnabled(false);
  const outbox = new Outbox(db as unknown as D1Database);
  for (const [n, messageId] of ids.entries()) {
    await outbox.insert({ id: messageId, workspaceId: scope[0], mailboxId: scope[1], rawKey: keys[n],
      envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt: 1000 + n, authResults: null });
    assert.equal(await box.deliver(messageId), 'indexed');
  }
  await box.setMailApiEnabled(true);
  const thread = () => box.mailApi(...scope, 'getThread', { threadId: id }, undefined, { canSendAs: ['member@example.test'] });
  failNext = true;
  assert.equal((await thread()).error?.code, 'unavailable');
  assert.equal(inFlight, 0, 'the read beside the failed one settled first');
  assert.equal((await thread()).error, undefined);
  assert.equal(most, 2, 'reads in flight at once');
});

test('mail API search folds Unicode literal operators and content keeps full plain text', workerdTest, async t => {
  const plain = `ref:ÉTÉ ${'abcdefghij'.repeat(7000)} plain-tail`;
  const wire = new TextEncoder().encode(`From: sender@example.test\r\nSubject: Plain fixture\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${plain}`);
  const key = `raw/${sha256(wire)}/${id}`;
  const { box, db } = await setup(t, path => {
    assert.ok(path.endsWith(key));
    return new Response(wire, { headers: { 'content-length': String(wire.byteLength) } });
  });
  await box.prepare();
  await new Outbox(db as unknown as D1Database).insert({ id, workspaceId: scope[0], mailboxId: scope[1], rawKey: key,
    envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt: 1000, authResults: null });
  assert.equal(await box.deliver(id), 'indexed');
  const options = { canSendAs: ['member@example.test'] };
  const page = await box.mailApi(...scope, 'listThreads', { view: 'inbox', q: 'ref:été' }, undefined, options);
  assert.deepEqual((page.body as { items: { id: string }[] }).items.map(item => item.id), [id]);
  const thread = await box.mailApi(...scope, 'getThread', { threadId: id }, undefined, options);
  const [first] = (thread.body as { messages: { text: string; textTruncated: boolean }[] }).messages;
  assert.equal(first.textTruncated, true);
  assert.match(first.text, /^ref:ÉTÉ/);
  assert.doesNotMatch(first.text, /plain-tail/);
  const content = await box.mailContent(...scope, id);
  assert.match((content.body as { text: string }).text, /plain-tail/);
});

test('mail API draft idempotency replays the original revision after replacement and deletion', workerdTest, async t => {
  const { box } = await setup(t);
  await box.prepare();
  const options = { canSendAs: ['member@example.test'] };
  const createOptions = { ...options, idempotencyKey: 'create-draft' };
  const input = { from: options.canSendAs[0], to: [], cc: [], bcc: [], subject: 'first', body: 'Draft body', attachments: [] };
  const first = await box.mailApi(...scope, 'createDraft', {}, input, createOptions);
  const draft = first.body as { id: string; revision: string };
  assert.ok(draft.revision);
  const params = { draftId: draft.id };
  const changed = await box.mailApi(...scope, 'replaceDraft', params, { ...input, subject: 'next' }, { ...options, ifMatch: draft.revision });
  const next = changed.body as typeof draft;
  assert.notEqual(next.revision, draft.revision);
  assert.equal((await box.mailApi(...scope, 'deleteDraft', params, undefined, { ...options, ifMatch: draft.revision })).error?.code,
    'revision_mismatch');
  const removed = await box.mailApi(...scope, 'deleteDraft', params, undefined, { ...options, ifMatch: next.revision });
  assert.equal(removed.error, undefined);
  assert.equal(removed.body, undefined);
  const replay = await box.mailApi(...scope, 'createDraft', {}, input, createOptions);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.body, first.body);
  assert.equal((await box.mailApi(...scope, 'createDraft', {}, { ...input, subject: 'different' }, createOptions)).error?.code,
    'idempotency_key_reused');
});

test('mail API reads and replays a maximum-size draft whose characters expand in JSON', workerdTest, async t => {
  const { box } = await setup(t);
  await box.prepare();
  const options = { canSendAs: ['member@example.test'], idempotencyKey: 'escape-draft' };
  const body = '\u0000'.repeat(1024 * 1024);
  const input = { from: options.canSendAs[0], to: [], cc: [], bcc: [], subject: 'Escaped draft', body, attachments: [] };
  const create = () => box.mailApi(...scope, 'createDraft', {}, input, options);
  const first = await create();
  assert.equal(first.error, undefined);
  const { id } = first.body as { id: string };
  const read = await box.mailApi(...scope, 'getDraft', { draftId: id }, undefined, options);
  assert.equal(read.error?.code, undefined);
  assert.equal((read.body as { body: string }).body === body, true);
  const replay = await create();
  assert.equal(replay.error?.code, undefined);
  assert.equal(replay.replayed, true);
  assert.equal((replay.body as { body: string }).body === body, true);
  const second = await box.mailApi(...scope, 'createDraft', {}, { ...input, subject: 'Another large draft' },
    { ...options, idempotencyKey: 'escape-draft-2' });
  assert.equal(second.error?.code, undefined);
  const page = await box.mailApi(...scope, 'listDrafts', { limit: '2' }, undefined, options);
  const firstPage = page.body as { items: { id: string }[]; nextCursor: string };
  assert.equal(firstPage.items.length, 1);
  assert.ok(firstPage.nextCursor);
  const next = await box.mailApi(...scope, 'listDrafts', { limit: '2', cursor: firstPage.nextCursor }, undefined, options);
  const nextPage = next.body as typeof firstPage;
  assert.equal(nextPage.items.length, 1);
  assert.notEqual(nextPage.items[0].id, firstPage.items[0].id);
  assert.equal(nextPage.nextCursor, null);
});

test('mail API reports an in-progress draft create while the first object write is paused', workerdTest, async t => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { box } = await setup(t, undefined, undefined, async () => { entered.resolve(); await release.promise; });
  await box.prepare();
  const options = { canSendAs: ['member@example.test'], idempotencyKey: 'concurrent-create' };
  const input = { from: options.canSendAs[0], to: [], cc: [], bcc: [], subject: 'first', body: 'Draft body', attachments: [] };
  const create = () => box.mailApi(...scope, 'createDraft', {}, input, options);
  const first = create();
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail('Draft PUT did not reach the fixture gate'))]);
    const blocked = await create();
    assert.deepEqual(blocked.error, { code: 'idempotency_in_progress', retryAfterSeconds: 1 });
  } finally { release.resolve(); }
  const committed = await first;
  assert.equal(committed.error, undefined);
  const replay = await create();
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.body, committed.body);
});

test('mail API backup restores draft revisions, expired messages, and committed replay keys', workerdTest, async t => {
  const { box, db, lifecycle, manifest } = await setup(t, readRetainedMessage);
  await box.prepare({ snapshotDue: true });
  await new Outbox(db as unknown as D1Database).insert({ id, workspaceId: scope[0], mailboxId: scope[1], rawKey,
    envelopeFrom: 'sender@example.test', envelopeTo: 'member@example.test', createdAt: 1000, authResults: null });
  assert.equal(await box.deliver(id), 'indexed');
  const options = { canSendAs: ['member@example.test'] };
  const call = (operation: Parameters<typeof box.mailApi>[2], params: Record<string, string>, input?: unknown, add = {}) =>
    box.mailApi(...scope, operation, params, input, { ...options, ...add });
  assert.equal((await call('updateThreads', {}, { ids: [id], set: { folder: 'trash' } })).error, undefined);
  const draftInput = { from: options.canSendAs[0], to: [], cc: [], bcc: [], subject: 'Draft subject', body: 'Persist me', attachments: [], inReplyTo: id };
  const created = await call('createDraft', {}, draftInput, { idempotencyKey: 'persist-draft' });
  const original = created.body as { id: string; revision: string };
  const params = { draftId: original.id };
  assert.ok(original.revision);
  assert.equal((await call('updateSettings', {}, { signature: 'Original' })).error, undefined);
  await box.run();
  assert.ok((await manifest()).value.snapshot_key, 'M2 state was snapshotted');
  const replacement = await call('replaceDraft', params, { ...draftInput, subject: 'Revised' }, { ifMatch: original.revision });
  assert.equal(replacement.error, undefined);
  await box.run();
  const published = (await manifest()).value;
  assert.ok(published.delta_keys.length, 'Replacement is in a delta beyond the snapshot');
  const triggers = await box.filenameTriggers();
  assert.ok(triggers.includes('mailbox_filename_checkpoint'));
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  assert.equal((await call('getDraft', params)).error?.code, 'mailbox_restoring');
  for (let slice = 0; slice < 10 && (await lifecycle()).state !== 'ready'; slice++) await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  await box.run();
  assert.deepEqual(await box.filenameTriggers(), triggers);
  const restored = await call('listThreads', { view: 'trash', q: 'fixture' });
  assert.equal(restored.error, undefined);
  assert.deepEqual((restored.body as { items: { id: string }[] }).items.map(item => item.id), [id]);
  assert.deepEqual((await call('getDraft', params)).body, replacement.body);
  assert.equal(((await call('getSettings', {})).body as { signature: string }).signature, 'Original');
  const replay = await call('createDraft', {}, draftInput, { idempotencyKey: 'persist-draft' });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.body, created.body);
  const expiredAt = Date.parse(((await call('listThreads', { view: 'trash' })).body as { items: { expiresAt: string }[] }).items[0].expiresAt);
  await box.setMailApiClock(expiredAt);
  assert.equal((await call('getThread', { threadId: id })).error?.code, 'not_found');
  assert.equal((await box.mailContent(...scope, id)).error?.code, 'not_found');
  assert.equal((await call('replaceDraft', params, { ...draftInput, subject: 'Parent expired' },
    { ifMatch: (replacement.body as typeof original).revision })).error, undefined, 'A retained reply survives parent expiry');
});

async function runScheduled(box: RegressionMailbox) {
  await box.expediteScheduledAlarm();
  await box.waitForScheduledRun();
}

async function whilePaused<T>(run: Promise<void>, entered: Promise<T>, release: () => Promise<void> | void,
  check: (point: T) => Promise<void>) {
  try {
    const point = await Promise.race([entered, run.then(() => assert.fail('mailbox alarm did not reach the I/O gate'))]);
    await check(point);
  } finally {
    await release();
    await run;
  }
}

test('G-M1: a draft is in the live manifest while the first snapshot page PUT is paused', workerdTest, async t => {
  const { box, journal, manifest } = await setup(t);
  await box.prepare({ snapshotDue: true });
  const draft = new TextEncoder().encode('unsent fixture message');
  await box.saveDraft(...scope, 'draft-1', draft);
  await box.pauseNextIo('first snapshot page PUT');

  await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async pageKey => {
    assert.equal(await journal.head(pageKey), null, 'the paused snapshot page has not been uploaded');
    const { value } = await manifest();
    assert.equal(value.snapshot_key, null, 'the snapshot has not been installed');
    assert.equal(value.last_seq, 1, 'the live manifest must already cover the draft');
    assert.equal(value.delta_keys.length, 1);
    const delta = await journal.get(value.delta_keys[0]);
    assert.ok(delta, 'the live manifest references a stored delta');
    const { rows } = JSON.parse(await delta.text()) as { rows: JournalRow[] };
    assert.equal(rows.length, 1);
    const event = JSON.parse(rows[0].event) as JournalEvent;
    assert.equal(rows[0].seq, 1);
    assert.ok(event.type === 'draft');
    assert.equal(event.id, 'draft-1');
    assert.equal(event.rawKey, `drafts/${sha256(draft)}`);
  });
  assert.notEqual((await manifest()).value.snapshot_key, null, 'the snapshot finished after the gate opened');
});

test('S-M1 Mailbox: an alarm fired while disabled keeps a wake-up and publishes after re-enable', workerdTest, async t => {
  const { box, manifest, pending } = await setup(t);
  await box.prepare();
  await box.setLabel(...scope, 'scheduled', 'Scheduled');
  const baseline = await manifest();
  await box.setBackendEnabled(false);
  await box.expediteScheduledAlarm();
  await box.waitForScheduledRun();

  assert.deepEqual(await manifest(), baseline, 'the disabled alarm did not publish');
  assert.deepEqual(await pending(), { modseq: 1, flushed: 0 });
  assert.notEqual(await box.alarmAt(), null, 'the disabled alarm must leave a scheduled wake-up');
  await box.setBackendEnabled(true);
  await box.expediteScheduledAlarm();
  await box.waitForScheduledRun();
  assert.equal((await manifest()).value.last_seq, 1);
  assert.deepEqual(await pending(), { modseq: 1, flushed: 1 });
});

test('S-M2: an edit during a failed publication run schedules retry within about 45 seconds', workerdTest, async t => {
  const { box, lifecycle, pending } = await setup(t);
  await box.prepare({ failures: 8 });
  await box.pauseNextIo('failed manifest GET');
  await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async () => {
    await box.setLabel(...scope, 'during-failure', 'During failure');
    assert.deepEqual(await pending(), { modseq: 1, flushed: 0 });
  });

  const life = await lifecycle();
  assert.ok(life.state === 'ready');
  assert.equal(life.failures, 9, 'publication really failed');
  const alarm = await box.alarmAt();
  assert.ok(alarm !== null);
  const seconds = Math.round((alarm - Date.now()) / 1000);
  assert.ok(seconds <= 47, `next alarm delay ${seconds} s exceeds 47 s`);
});

test('S-M2: a reindex failure does not increase publication failures', workerdTest, async t => {
  let gets = 0;
  const { box, lifecycle, manifest } = await setup(t, path => {
    assert.ok(path.endsWith(`/${rawKey}`));
    gets++;
    return new Response(null, { status: 503 });
  });
  await box.prepare();
  await box.seedUnindexed(id, rawKey);
  await box.setLabel(...scope, 'publishable', 'Publishable');
  await box.run();

  assert.equal(gets, 1, 'the alarm tried and failed to reindex the message');
  assert.equal((await manifest()).value.last_seq, 1, 'publication succeeded');
  const life = await lifecycle();
  assert.ok(life.state === 'ready');
  assert.equal(life.failures, 0, 'the reindex failure must not count as a publication failure');
  const now = Date.now();
  const retryAt = life.reindexRetryAt ?? 0;
  assert.ok(retryAt > now, 'the failed reindex must have its own future retry');
  const next = await box.alarmAt();
  assert.ok(next !== null && next <= retryAt, 'the next alarm must wake by the reindex retry deadline');
});

test('M3-14b: a restored message the parser refuses is hidden and alerts once', workerdTest, async t => {
  // An HTML part that PostalMime converts with htmlToText, too large to decode whole in bounded memory.
  const refused = new TextEncoder().encode('From: sender@example.test\r\nSubject: Too large\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n' +
    `--b\r\nContent-Type: text/plain\r\n\r\nPlain.\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>${'html '.repeat(650_000)}</p>\r\n--b--\r\n`);
  const refusedKey = `raw/${sha256(refused)}/${id}`;
  const { box, lifecycle, alerts } = await setup(t, path => {
    assert.ok(path.endsWith(`/${refusedKey}`));
    return new Response(refused, { headers: { 'content-length': String(refused.byteLength) } });
  });
  await box.prepare();
  await box.seedUnindexed(id, refusedKey);
  await box.run();
  await box.run();
  assert.deepEqual(alerts.filter(source => source === 'mail:restore_refused'), ['mail:restore_refused']);
  const life = await lifecycle();
  assert.ok(life.state === 'ready' && !life.restoreRefused, 'the report is cleared once sent');
  await box.run();
  assert.deepEqual(alerts.filter(source => source === 'mail:restore_refused'), ['mail:restore_refused'], 'one alert per refusal');
});

test('S-L1: explicit bootstrap unblocks a restoring mailbox stuck at takeover without a manifest', workerdTest, async t => {
  const { box, journal, manifest, manifestKey, lifecycle } = await setup(t);
  await box.prepare();
  const beforeWipe = await manifest();
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  await journal.delete(manifestKey);
  await box.run();
  assert.equal((await lifecycle()).state, 'missing');
  assert.equal(await journal.head(manifestKey), null);
  assert.equal(await box.restoreFromBackup(...scope), 'missing');

  assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
  await box.run();
  assert.equal((await lifecycle()).state, 'ready', 'explicit bootstrap must recover the mailbox');
  const restored = await manifest();
  assert.notEqual(restored.value.incarnation, beforeWipe.value.incarnation);
  assert.equal(restored.value.last_seq, 0);
});

async function retainDelivery(db: Awaited<ReturnType<typeof setup>>['db']) {
  await db.prepare(`INSERT INTO deliveries (id, workspace_id, envelope_from, envelope_to, resolved_mailbox_ids,
    group_post_ids, raw_key, state, attempts, next_attempt_at, created_at, done_at)
    VALUES (?, ?, 'sender@example.test', 'recipient@example.test', ?, '[]', ?, 'done', 1, 0, 1, 2)`)
    .bind(id, scope[0], JSON.stringify([scope[1]]), rawKey).run();
}

function readRetainedMessage(path: string) {
  assert.ok(path.endsWith(`/${rawKey}`));
  return new Response(message, { headers: { 'content-length': String(message.byteLength) } });
}

test('the restore fence preserves bootstrap requested while its D1 work is paused', workerdTest, async t => {
  const { box, journal, manifestKey, lifecycle } = await setup(t);
  await box.prepare();
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  await box.pauseNextIo('restore fence');

  await whilePaused(box.runThroughFence(), box.waitForIo(), () => box.resumeIo(), async () => {
    const before = await lifecycle();
    assert.ok(before.state === 'restoring' && before.phase === 'fence');
    assert.equal(before.bootstrap, false);
    await journal.delete(manifestKey);
    assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
    const requested = await lifecycle();
    assert.ok(requested.state === 'restoring' && requested.bootstrap);
  });

  const after = await lifecycle();
  assert.ok(after.state === 'restoring' && after.phase === 'takeover');
  assert.equal(after.bootstrap, true, 'the fence must not overwrite the stored bootstrap request');
  await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.ok(await journal.head(manifestKey), 'bootstrap created the missing manifest');
});

test('explicit bootstrap requested during a missing alarm gets an immediate wake-up', workerdTest, async t => {
  const alertEntered = Promise.withResolvers<void>();
  const releaseAlert = Promise.withResolvers<void>();
  const { box, db, lifecycle } = await setup(t, readRetainedMessage, async source => {
    assert.equal(source, 'mail:restore_blocked');
    alertEntered.resolve();
    await releaseAlert.promise;
  });
  await retainDelivery(db);
  assert.equal(await box.restoreFromBackup(...scope), 'missing');
  await whilePaused(box.run(), alertEntered.promise, () => releaseAlert.resolve(), async () => {
    assert.equal((await lifecycle()).state, 'missing');
    await box.expectIgnoredAlarm();
    assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
    await box.waitForIgnoredAlarm();
    assert.equal(await box.alarmAt(), null);
    await box.allowNextScheduledRun();
  });

  const delay = await box.scheduledAlarmDelay();
  assert.ok(delay !== null, 'the original alarm must schedule the recovery wake-up');
  assert.ok(delay <= 2000, `next alarm delay ${Math.round(delay / 1000)} s exceeds 2 s`);
  await box.waitForScheduledRun();
  assert.equal((await lifecycle()).state, 'ready');
  assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
});

for (const missing of [true, false]) {
  const reason = missing ? 'a confirmed absent manifest' : 'a transient manifest read failure';
  test(`restore snapshot handles ${reason}`, workerdTest, async t => {
    const { box, db, journal, manifestKey, lifecycle } = await setup(t, readRetainedMessage);
    await box.prepare();
    await retainDelivery(db);
    await box.wipe();
    assert.equal(await box.restoreFromBackup(...scope), 'restoring');
    await box.pauseNextIo(missing ? 'manifest GET' : 'failed manifest GET', 2);
    await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async key => {
      assert.equal(key, manifestKey);
      const life = await lifecycle();
      assert.ok(life.state === 'restoring' && life.phase === 'snapshot');
      if (missing) await journal.delete(manifestKey);
    });

    const life = await lifecycle();
    if (missing) {
      assert.equal(life.state, 'missing');
      assert.equal(life.failures, 0);
      assert.equal(await box.restoreFromBackup(...scope), 'missing');
      assert.equal(await journal.head(manifestKey), null, 'normal restore must not recreate the manifest');
      assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
    } else {
      assert.ok(life.state === 'restoring' && life.phase === 'snapshot');
      assert.equal(life.failures, 1);
    }
    await box.run();
    assert.equal((await lifecycle()).state, 'ready');
    assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
  });
}

test('a manifest confirmed absent at the read that verifies takeover moves the mailbox to missing', workerdTest, async t => {
  const { box, db, journal, manifestKey, lifecycle } = await setup(t, readRetainedMessage);
  await box.prepare();
  await retainDelivery(db);
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  await box.pauseNextIo('manifest GET', 1);
  await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async key => {
    assert.equal(key, manifestKey);
    const life = await lifecycle();
    assert.ok(life.state === 'restoring' && life.phase === 'takeover');
    await journal.delete(manifestKey);
  });
  const life = await lifecycle();
  assert.deepEqual({ state: life.state, failures: life.state === 'restoring' || life.state === 'missing' ? life.failures : null },
    { state: 'missing', failures: 0 });
  assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
  await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
});

for (const skip of [0, 1]) {
  const read = skip === 0 ? 'the first takeover read' : 'the read that verifies takeover';
  test(`bootstrap requested during ${read} recovers a missing manifest`, workerdTest, async t => {
    const { box, db, journal, manifestKey, lifecycle } = await setup(t, readRetainedMessage);
    await box.prepare();
    await retainDelivery(db);
    await box.wipe();
    assert.equal(await box.restoreFromBackup(...scope), 'restoring');
    if (skip === 0) await journal.delete(manifestKey);

    await box.pauseNextIo('manifest GET', skip);
    await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async key => {
      assert.equal(key, manifestKey);
      const life = await lifecycle();
      assert.ok(life.state === 'restoring' && life.phase === 'takeover');
      if (skip === 1) await journal.delete(manifestKey);
      assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
    });

    for (let i = 0; i < 3 && (await lifecycle()).state !== 'ready'; i++) await box.run();
    assert.equal((await lifecycle()).state, 'ready');
    assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
  });
}

test('an approved bootstrap survives a manifest lost again at the read that verifies its baseline', workerdTest, async t => {
  const { box, db, journal, manifestKey, lifecycle } = await setup(t, readRetainedMessage);
  await box.prepare();
  await retainDelivery(db);
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  await journal.delete(manifestKey);
  await box.run();
  assert.equal((await lifecycle()).state, 'missing');
  assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
  await box.pauseNextIo('manifest GET', 1);
  await whilePaused(box.run().catch(() => {}), box.waitForIo(), () => box.resumeIo(), async key => {
    assert.equal(key, manifestKey);
    await journal.delete(manifestKey);
  });
  const life = await lifecycle();
  assert.deepEqual({ state: life.state, bootstrap: life.state === 'restoring' ? life.bootstrap : null },
    { state: 'restoring', bootstrap: true }, 'the approval must not be dropped by a move to missing');
  await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
});

test('a bootstrap approved during the snapshot phase is honoured once the manifest is confirmed missing', workerdTest, async t => {
  const { box, db, journal, manifestKey, lifecycle } = await setup(t, readRetainedMessage);
  await box.prepare();
  await retainDelivery(db);
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  await box.pauseNextIo('manifest GET', 2);
  await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async key => {
    assert.equal(key, manifestKey);
    const life = await lifecycle();
    assert.ok(life.state === 'restoring' && life.phase === 'snapshot');
    assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
    await journal.delete(manifestKey);
  });
  for (let i = 0; i < 3 && (await lifecycle()).state !== 'ready'; i++) await box.run();
  assert.equal((await lifecycle()).state, 'ready', 'one bootstrap request must be enough');
  assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
});

test('a manifest that keeps vanishing under an approved bootstrap backs off and raises restore_blocked', workerdTest, async t => {
  const { box, db, journal, manifestKey, lifecycle, alerts } = await setup(t, readRetainedMessage);
  await box.prepare();
  await retainDelivery(db);
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
  for (let round = 1; round <= 3; round++) {
    await box.pauseNextIo('manifest GET', round === 1 ? 2 : 3);
    await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async key => {
      assert.equal(key, manifestKey);
      await journal.delete(manifestKey);
    });
    const life = await lifecycle();
    assert.deepEqual(life.state === 'restoring' ? { phase: life.phase, bootstrap: life.bootstrap, restarts: life.restarts } : life,
      { phase: 'reset', bootstrap: true, restarts: round }, 'a restart ends the slice instead of looping');
    const at = await box.alarmAt();
    assert.ok(at !== null && at >= Date.now() + 5_000 * 2 ** (round - 1) - 1_000, `restart ${round} backs off`);
  }
  assert.ok(alerts.includes('mail:restore_blocked'), 'repeated restarts must not keep restore_blocked silent');
  await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
});

test('an approved bootstrap clears a committed delta after deltas-phase manifest loss', workerdTest, async t => {
  const { box, db, journal, manifestKey, lifecycle, pending } = await setup(t, readRetainedMessage);
  await box.prepare();
  await box.setLabel(...scope, 'partial', 'Partial');
  await box.run();
  await retainDelivery(db);
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
  await box.pauseNextIo('manifest GET', 4);
  await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async key => {
    assert.equal(key, manifestKey);
    const life = await lifecycle();
    assert.ok(life.state === 'restoring' && life.phase === 'deltas' && life.delta === 1);
    assert.deepEqual(JSON.parse(await box.labels()), [{ id: 'partial', name: 'Partial' }]);
    assert.equal((await pending()).modseq, 1);
    await journal.delete(manifestKey);
  });
  await box.pauseNextIo('manifest GET');
  await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async key => {
    assert.equal(key, manifestKey);
    const life = await lifecycle();
    assert.ok(life.state === 'restoring' && life.phase === 'takeover' && life.restarts === 1);
    assert.deepEqual(JSON.parse(await box.labels()), [], 'partial restore rows must be cleared');
    assert.deepEqual(await pending(), { modseq: 0, flushed: 0 }, 'the cursor must reset before retained deliveries are replayed');
  });
  for (let i = 0; i < 3 && (await lifecycle()).state !== 'ready'; i++) await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.ok(await journal.head(manifestKey), 'the bootstrap recreated the manifest');
  assert.deepEqual(JSON.parse(await box.labels()), []);
  assert.deepEqual(JSON.parse(JSON.stringify(await box.deliveredIds())), [id]);
});

test('client calls during a restart backoff do not pull the restore alarm forward', workerdTest, async t => {
  const { box, db, journal, manifestKey, lifecycle } = await setup(t, readRetainedMessage);
  await box.prepare();
  await retainDelivery(db);
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope, true), 'restoring');
  await box.pauseNextIo('manifest GET', 2);
  await whilePaused(box.run(), box.waitForIo(), () => box.resumeIo(), async () => {
    await journal.delete(manifestKey);
  });
  const life = await lifecycle();
  assert.ok(life.state === 'restoring' && life.restarts === 1);
  const before = await box.alarmAt();
  assert.ok(before !== null && before >= Date.now() + 3_000, 'the restart armed a backoff');
  await box.setLabel(...scope, 'during-backoff', 'During backoff').catch(() => {});
  assert.equal(await box.alarmAt(), before, 'a client call must not cancel the restart backoff');
});

test('a client call replaces a lost alarm for a restoring mailbox', workerdTest, async t => {
  const { box, db, lifecycle } = await setup(t, readRetainedMessage);
  await box.prepare();
  await retainDelivery(db);
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  await box.dropAlarm();
  assert.equal(await box.alarmAt(), null);
  await box.expectIgnoredAlarm();
  assert.equal(await box.setLabelError(...scope, 'lost-alarm', 'Lost alarm'), 'Mailbox not ready; retry');
  assert.deepEqual(JSON.parse(await box.labels()), [], 'the rejected edit must not write a label');
  assert.equal((await lifecycle()).state, 'restoring');
  await Promise.race([box.waitForIgnoredAlarm(), new Promise((_, reject) =>
    setTimeout(() => reject(new Error('no alarm replaced the lost one')), 2_000))]);
});

test('S-L2: the first edit in an alarm after over two idle hours does not trigger a stale alert', workerdTest, async t => {
  const getStarted = Promise.withResolvers<void>();
  const releaseGet = Promise.withResolvers<void>();
  const { box, pending, alerts } = await setup(t, async path => {
    assert.ok(path.endsWith(`/${rawKey}`));
    getStarted.resolve();
    await releaseGet.promise;
    return new Response(message, { headers: { 'content-length': String(message.byteLength) } });
  });
  await box.prepare({ idleForMs: 2 * 60 * 60_000 + 60_000 });
  await box.seedUnindexed(id, rawKey);

  await whilePaused(box.run(), getStarted.promise, () => releaseGet.resolve(), async () => {
    assert.deepEqual(await pending(), { modseq: 0, flushed: 0 });
    await box.setLabel(...scope, 'fresh', 'Fresh');
  });
  assert.deepEqual(await pending(), { modseq: 1, flushed: 0 }, 'the edit arrived after this alarm published');
  assert.deepEqual(alerts, [], 'a fresh edit in an idle mailbox must not emit backup_stale');
});

test('S-L3: a same-incarnation remote manifest ahead of a rewound journal causes BackupConflict without modification', workerdTest, async t => {
  const { box, manifest, pending } = await setup(t);
  await box.prepare();
  const baseline = await manifest();
  await box.setLabel(...scope, 'old-first', 'Old first');
  await box.setLabel(...scope, 'old-second', 'Old second');
  await box.run();
  const ahead = await manifest();
  assert.equal(ahead.value.incarnation, baseline.value.incarnation);
  assert.notEqual(ahead.etag, baseline.etag);
  assert.equal(ahead.value.last_seq, 2);
  await box.rewindToBaseline();
  await box.setLabel(...scope, 'new-first', 'New first');
  assert.deepEqual(await pending(), { modseq: 1, flushed: 0 });

  assert.equal(await box.publishConflicts(), true, 'publication must throw BackupConflict rather than adopt future history');
  assert.deepEqual(await manifest(), ahead, 'the remote manifest ETag and bytes must remain identical');
  assert.deepEqual(await pending(), { modseq: 1, flushed: 0 });
});

test('a rewound mailbox that passes the published sequence cannot extend the divergent history', workerdTest, async t => {
  const { box, journal, manifest, lifecycle, pending, alerts } = await setup(t);
  await box.prepare();
  await box.setLabel(...scope, 'old-first', 'Old first');
  await box.setLabel(...scope, 'old-second', 'Old second');
  await box.run();
  const published = await manifest();
  assert.equal(published.value.last_seq, 2);

  await box.rewindToBaseline();
  await box.setLabel(...scope, 'new-first', 'New first');
  await box.setLabel(...scope, 'new-second', 'New second');
  await box.setLabel(...scope, 'new-third', 'New third');
  await box.run();
  await box.run();

  const live = await manifest();
  const labels: string[] = [];
  for (const key of live.value.delta_keys) {
    const delta = await journal.get(key);
    assert.ok(delta, 'a live delta is missing');
    const { rows } = JSON.parse(await delta.text()) as { rows: JournalRow[] };
    for (const row of rows) {
      const event = JSON.parse(row.event) as JournalEvent;
      assert.equal(event.type, 'label');
      labels.push(event.id);
    }
  }
  const life = await lifecycle();
  assert.deepEqual({ labels, ...await pending(), lastSeq: live.value.last_seq,
    etagUnchanged: live.etag === published.etag, bytesUnchanged: live.body === published.body,
    conflict: life.state === 'ready' && 'conflict' in life && Boolean(life.conflict), alerts }, {
    labels: ['old-first', 'old-second'], modseq: 3, flushed: 0, lastSeq: 2,
    etagUnchanged: true, bytesUnchanged: true, conflict: true, alerts: ['mail:backup_conflict'],
  });
});

for (const trailingEdit of [false, true]) {
  test(`same-tip divergence blocks ${trailingEdit ? 'publication of a new tail' : 'adoption without new events'}`, workerdTest, async t => {
    const { box, journal, manifest, lifecycle, pending, alerts } = await setup(t);
    await box.prepare();
    await box.setLabel(...scope, 'a', 'A');
    await box.setLabel(...scope, 'b', 'B');
    await runScheduled(box);
    const published = await manifest();
    assert.equal(published.value.last_seq, 2);

    await box.rewindToBaseline();
    await box.setLabel(...scope, 'x', 'X');
    await box.setLabel(...scope, 'b', 'B');
    if (trailingEdit) await box.setLabel(...scope, 'c', 'C');
    await runScheduled(box);
    await runScheduled(box);

    const live = await manifest();
    const backedUp: string[] = [];
    for (const key of live.value.delta_keys) {
      const delta = await journal.get(key);
      assert.ok(delta, 'a live delta is missing');
      const { rows } = JSON.parse(await delta.text()) as { rows: JournalRow[] };
      for (const row of rows) {
        const event = JSON.parse(row.event) as JournalEvent;
        assert.ok(event.type === 'label');
        backedUp.push(event.id);
      }
    }
    const life = await lifecycle();
    assert.deepEqual({ backedUp, ...await pending(), lastSeq: live.value.last_seq,
      etagUnchanged: live.etag === published.etag, bytesUnchanged: live.body === published.body,
      conflict: life.state === 'ready' && Boolean(life.conflict), alerts }, {
      backedUp: ['a', 'b'], modseq: trailingEdit ? 3 : 2, flushed: 0, lastSeq: 2,
      etagUnchanged: true, bytesUnchanged: true, conflict: true, alerts: ['mail:backup_conflict'],
    });
  });
}

async function seedCrowdedHistory(box: RegressionMailbox, journal: Awaited<ReturnType<Miniflare['getR2Bucket']>>,
  manifestKey: string, baseline: MailboxManifest, count: number) {
  const history = await box.seedPublishedEdits(count);
  const prefix = `${manifestKey.slice(0, -'manifest.json'.length)}deltas/${baseline.incarnation}/`;
  const delta_keys = Array.from({ length: count }, (_, i) => {
    const seq = String(i + 1).padStart(16, '0');
    return `${prefix}${seq}-${seq}.json`;
  });
  await journal.put(manifestKey, JSON.stringify({ ...baseline, rev: 2, delta_keys, last_seq: count, ...history }));
}

test('a crowded manifest already covers the new draft while the first compaction page PUT is paused', workerdTest, async t => {
  const { box, journal, manifest, manifestKey } = await setup(t);
  await box.prepare();
  const count = 19_999;
  await seedCrowdedHistory(box, journal, manifestKey, (await manifest()).value, count);
  const draft = new TextEncoder().encode('draft due before compaction');
  await box.saveDraft(...scope, 'crowded-draft', draft);
  await box.pauseNextIo('first snapshot page PUT');

  await whilePaused(runScheduled(box), box.waitForIo(), () => box.resumeIo(), async pageKey => {
    assert.equal(await journal.head(pageKey), null, 'the paused compaction page is not uploaded');
    const { value } = await manifest();
    assert.equal(value.snapshot_key, null, 'the compaction has not switched the snapshot');
    assert.equal(value.last_seq, count + 1, 'the live manifest must already cover the draft sequence');
    assert.equal(value.delta_keys.length, count + 1);
    const delta = await journal.get(value.delta_keys.at(-1)!);
    assert.ok(delta, 'the live manifest references the draft delta');
    const { rows } = JSON.parse(await delta.text()) as { rows: JournalRow[] };
    assert.equal(rows.length, 1);
    assert.equal(rows[0].seq, count + 1);
    const event = JSON.parse(rows[0].event) as JournalEvent;
    assert.ok(event.type === 'draft');
    assert.equal(event.id, 'crowded-draft');
    assert.equal(event.rawKey, `drafts/${sha256(draft)}`);
  });
  assert.ok((await manifest()).value.snapshot_key, 'compaction switched the snapshot after the gate opened');
});

test('a crowded manifest switches to a snapshot before the regular snapshot deadline', workerdTest, async t => {
  const { box, journal, manifest, manifestKey, lifecycle, pending } = await setup(t);
  await box.prepare();
  const { value: baseline } = await manifest();
  const count = 20_000;
  await seedCrowdedHistory(box, journal, manifestKey, baseline, count);
  await box.setLabel(...scope, 'one-more', 'One more');
  await box.run();
  await box.run();

  const { value: compacted } = await manifest();
  const life = await lifecycle();
  assert.deepEqual({ snapshot: compacted.snapshot_key !== null, deltas: compacted.delta_keys.length,
    rev: compacted.rev, lastSeq: compacted.last_seq, ...await pending(), failures: life.state === 'ready' ? life.failures : null }, {
    snapshot: true, deltas: 0, rev: 4, lastSeq: count + 1, modseq: count + 1, flushed: count + 1, failures: 0,
  });
  assert.ok(compacted.snapshot_key);
  const head = await journal.get(compacted.snapshot_key);
  assert.ok(head, 'the compacted manifest references a stored snapshot');
  const snapshot = JSON.parse(await head.text()) as { seq: number };
  assert.equal(snapshot.seq, count + 1);

  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  for (let i = 0; i < 3 && (await lifecycle()).state === 'restoring'; i++) await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.deepEqual(JSON.parse(await box.labels()), [{ id: 'one-more', name: 'One more' }, { id: 'seed', name: 'Seed' }]);
});

test('adopting a manifest restarts an unswitched upload whose page was removed', workerdTest, async t => {
  const { box, journal, manifest, manifestKey, lifecycle } = await setup(t);
  await box.prepare({ snapshotDue: true });
  await box.setLabel(...scope, 'first', 'First');
  await box.setLabel(...scope, 'second', 'Second');
  const wanted = JSON.parse(await box.labels()) as unknown;
  await box.failNextSnapshotSwitch();
  await runScheduled(box);

  const staged = await lifecycle();
  assert.ok(staged.state === 'ready' && staged.upload?.done, 'an upload was staged but not switched');
  const oldKey = staged.upload.key;
  const lostPage = oldKey.replace(/head\.json$/, '1.json');
  assert.ok(await journal.head(lostPage), 'the old generation uploaded its first page');
  const published = await manifest();
  assert.equal(published.value.snapshot_key, null);
  assert.equal(published.value.last_seq, 2);

  await journal.put(manifestKey, JSON.stringify({ ...published.value, rev: published.value.rev + 1 }));
  const adopted = await manifest();
  assert.notEqual(adopted.etag, staged.etag);
  await journal.delete(lostPage);
  await runScheduled(box);

  const switched = (await manifest()).value;
  assert.ok(switched.snapshot_key, 'the upload switched after adoption');
  assert.equal(switched.rev, adopted.value.rev + 1);
  assert.notEqual(switched.snapshot_key, oldKey, 'adoption must restart under a new snapshot generation');
  assert.ok(await journal.head(switched.snapshot_key.replace(/head\.json$/, '1.json')));
  assert.equal(await journal.head(oldKey), null, 'cleanup retired the old generation');
  assert.equal(switched.delta_keys.length, 0, 'restore must use the new snapshot, not the old deltas');

  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');
  await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.deepEqual(JSON.parse(await box.labels()), wanted);
});

test('advancing a restore resets consecutive failures and never alerts restore_blocked', workerdTest, async t => {
  const deliveries = Array.from({ length: 6 }, (_, i) => {
    const id = String(i + 1).padStart(26, '0');
    const bytes = new TextEncoder().encode(`From: sender@example.test\r\nSubject: delivery ${i + 1}\r\n\r\nBody ${i + 1}\r\n`);
    return { id, bytes, rawKey: `raw/${sha256(bytes)}/${id}`, doneAt: i + 1 };
  });
  let readable = 0;
  let checkpoint = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  const { box, db, lifecycle, alerts } = await setup(t, async path => {
    const delivery = deliveries.find(row => path.endsWith(`/${row.rawKey}`));
    assert.ok(delivery, 'replay requested an unexpected raw object');
    if (delivery.doneAt > readable) {
      checkpoint.resolve();
      await release.promise;
      return new Response(null, { status: 503 });
    }
    return new Response(delivery.bytes, { headers: { 'content-length': String(delivery.bytes.byteLength) } });
  });
  await box.prepare();
  await db.batch(deliveries.map(({ id, rawKey, doneAt }) => db.prepare(`INSERT INTO deliveries
    (id, workspace_id, envelope_from, envelope_to, resolved_mailbox_ids, group_post_ids,
     raw_key, state, attempts, next_attempt_at, created_at, done_at)
    VALUES (?, ?, 'sender@example.test', 'mailbox@example.test', ?, '[]', ?, 'done', 0, 0, 0, ?)`)
    .bind(id, scope[0], JSON.stringify([scope[1]]), rawKey, doneAt)));
  await box.wipe();
  assert.equal(await box.restoreFromBackup(...scope), 'restoring');

  const progress: Array<{ after: number; advancedFailures: number; failedReadCount: number }> = [];
  for (readable = 1; readable < deliveries.length; readable++) {
    checkpoint = Promise.withResolvers<void>();
    release = Promise.withResolvers<void>();
    let advancedFailures = -1;
    await whilePaused(box.run(), checkpoint.promise, () => release.resolve(), async () => {
      const advancing = await lifecycle();
      assert.ok(advancing.state === 'restoring' && advancing.phase === 'deliveries');
      assert.equal(advancing.after, readable, 'the previous raw object was successfully replayed');
      advancedFailures = advancing.failures;
    });
    const life = await lifecycle();
    assert.ok(life.state === 'restoring' && life.phase === 'deliveries');
    progress.push({ after: life.after, advancedFailures, failedReadCount: life.failures });
  }
  const duringRestore = [...alerts];
  await box.run();
  assert.equal((await lifecycle()).state, 'ready');
  assert.deepEqual(Array.from(await box.deliveredIds()), deliveries.map(row => row.id));
  assert.deepEqual({ progress, alerts: duringRestore }, {
    progress: deliveries.slice(0, -1).map(({ doneAt }) => ({ after: doneAt, advancedFailures: 0, failedReadCount: 1 })),
    alerts: [],
  });
});

test('a failed cleanup scan after a snapshot switch wakes within a minute and retries', workerdTest, async t => {
  const { box, journal, manifest, manifestKey } = await setup(t);
  await box.prepare({ snapshotDue: true });
  const obsolete = `${manifestKey.slice(0, -'manifest.json'.length)}snapshots/00000000-0000-0000-0000-000000000001/head.json`;
  await journal.put(obsolete, '{}');
  await box.setLabel(...scope, 'snapshot-edit', 'Snapshot edit');
  await box.failNextCleanupList();
  await runScheduled(box);

  const switched = await manifest();
  assert.ok(switched.value.snapshot_key, 'publication completed despite the cleanup error');
  assert.equal(await box.failedCleanupLists(), 1);
  assert.ok(await journal.head(obsolete), 'the failed scan did not clean the obsolete object');
  const alarm = await box.alarmAt();
  const remaining = alarm === null ? null : Math.round((alarm - Date.now()) / 1000);
  await runScheduled(box);
  assert.deepEqual(await manifest(), switched, 'there was no second snapshot switch');
  assert.ok(await journal.head(switched.value.snapshot_key), 'cleanup preserved the live snapshot');
  assert.deepEqual({ rearmedWithinMinute: remaining !== null && remaining > 0 && remaining <= 61,
    obsoleteRemoved: await journal.head(obsolete) === null }, {
    rearmedWithinMinute: true, obsoleteRemoved: true,
  });
});

const ADDED = [['messages', 'folder_rev'], ['mailbox_sends', 'raw_key'], ['mailbox_sends', 'released_at'], ['mailbox_send_links', 'expired_at'],
  ['mailbox_filename_reindex', 'check_visibility'], ['mailbox_filename_reindex', 'checked_through']];

function columnsAfterUpgrade(written: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(':memory:');
  db.exec(MAILBOX_SCHEMA);
  written(db);
  const sql = { exec: (query: string) => {
    const rows = /^\s*SELECT/i.test(query) ? db.prepare(query).all() : (db.exec(query), []);
    return { toArray: () => rows };
  } };
  upgradeMailboxSchema(sql as unknown as SqlStorage);
  return [...new Set(ADDED.map(([table]) => table))].map(table => db.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all().map(({ name }) => name));
}

test('a mailbox written before the added columns gains them in the column order a new mailbox has', () => {
  const fresh = columnsAfterUpgrade(() => {});
  const old = columnsAfterUpgrade(db => { for (const [table, column] of ADDED) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`); });
  assert.deepEqual(old, fresh);
});
