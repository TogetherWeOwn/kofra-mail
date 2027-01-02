import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { TextEncoder, TextDecoder } from 'node:util';
import { build } from 'esbuild';
import { Miniflare, Response, type Request } from 'miniflare';
import { sha256 } from '../src/bytes.ts';
import type { JournalEvent } from '../src/mail-journal.ts';
import type { MailboxManifest } from '../src/mailbox-recovery.ts';
import { Outbox } from '../src/outbox.ts';
import { directorySetup, migrateDirectory, seedDirectory, withDirectorySetup, type SetupDatabase } from './fixtures/directory-db.ts';
import type { AlarmMailbox, FixtureMailbox, FixtureSweeper } from './fixtures/mailbox-worker.ts';

const mime = (header = '', messageId = 'first', body = 'Evidence for tomorrow') => new TextEncoder().encode(`${header}Message-ID: <${messageId}@example.test>\r\nFrom: sender@example.test\r\nTo: reader@example.test\r\nSubject: A report\r\nContent-Type: text/plain\r\n\r\n${body}\r\n`);
let mf: Miniflare;
type Fixture = Pick<FixtureMailbox, 'ingest' | 'ingestError' | 'search' | 'label' | 'flags' | 'draft' | 'bayes' | 'flush' | 'replay' | 'replayError' | 'state' | 'wipe' |
  'publishBackup' | 'waitForManifest' | 'releaseManifest' | 'restoreBackup' | 'setting' | 'createBaseline' | 'publishOnce' | 'publishError' |
  'beginRestore' | 'advanceRestore' | 'restoreStepError' | 'restoreCursor' | 'rebuildSearch' | 'failNextSnapshotPage' | 'rawGetCount' | 'seedBayes' |
  'readIndexed' | 'emptyTrash' | 'failSql' | 'labelError' | 'emptyTrashError' | 'forgetCopies' | 'visible'>;
let sweep: Pick<FixtureSweeper, 'register' | 'hold' | 'release' | 'held' | 'candidates' | 'deleteDue'>;
let refNamespace: { getByName(name: string): typeof sweep };
const state = async (box: Fixture, after = '') => JSON.parse(await box.state(after)) as {
  modseq: number; messages: Record<string, unknown>[]; labels: unknown[]; drafts: unknown[]; bayes: unknown[]; settings: unknown[];
};
let api: { getByName(name: string): Fixture };
let alarmApi: { getByName(name: string): Pick<AlarmMailbox, 'setLabel' | 'saveDraft' | 'scheduledAt' | 'publishNow' |
  'wipe' | 'restoreState' | 'restoreFromBackup' | 'deliver' | 'setFlags' | 'emptyTrash' | 'visible'>; idFromName(name: string): { toString(): string } };
let db: D1Database;
const kofraRaw = new Map<string, Uint8Array<ArrayBuffer>>();
let raw: Awaited<ReturnType<Miniflare['getR2Bucket']>>;
let journal: Awaited<ReturnType<Miniflare['getR2Bucket']>>;
before(async () => {
  const compiled = await build({ entryPoints: [fileURLToPath(new URL('./fixtures/mailbox-worker.ts', import.meta.url))],
    bundle: true, external: ['cloudflare:workers'], format: 'esm', platform: 'browser', write: false });
  mf = new Miniflare(withDirectorySetup({ modules: [{ type: 'ESModule', path: 'worker.mjs', contents: compiled.outputFiles[0].text }],
    compatibilityDate: '2025-06-01', durableObjects: {
      BOX: { className: 'FixtureMailbox', useSQLite: true },
      SWEEP: { className: 'FixtureSweeper', useSQLite: true },
      MAILBOX: { className: 'AlarmMailbox', useSQLite: true },
    },
    r2Buckets: { RAW: 'raw', STATE: 'state', MAIL_STATE: 'state' }, d1Databases: ['DIRECTORY'],
    bindings: { MAIL_BACKEND_ENABLED: 'on', MAIL_RECOVERY_ENABLED: 'on', KOFRA_S3_ENDPOINT: 'https://object-store.example.test',
      KOFRA_S3_ACCESS_KEY_ID: 'fixture', KOFRA_S3_SECRET_ACCESS_KEY: 'fixture' },
    outboundService: async (request: Request) => {
      const { pathname } = new URL(request.url);
      if (request.method === 'GET') {
        const bytes = kofraRaw.get(pathname);
        if (!bytes) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
        return new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } });
      }
      assert.equal(request.method, 'PUT');
      assert.match(pathname, /\/drafts\/[a-f0-9]{64}$/);
      await request.arrayBuffer();
      return new Response(null, { status: 201 });
    },
  }));
  api = await mf.getDurableObjectNamespace('BOX') as unknown as typeof api;
  alarmApi = await mf.getDurableObjectNamespace('MAILBOX') as unknown as typeof alarmApi;
  raw = await mf.getR2Bucket('RAW');
  refNamespace = await mf.getDurableObjectNamespace('SWEEP') as unknown as typeof refNamespace;
  sweep = refNamespace.getByName('workspace');
  journal = await mf.getR2Bucket('STATE');
  db = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  await fillDirectory(directorySetup(mf));
});
async function fillDirectory(db: SetupDatabase) {
  await migrateDirectory(db);
  await seedDirectory(db, 'fixture', ['orchestrated', 'many-copies', 'body-kept', 'body-lost', 'headers-kept', 'headers-lost', 'headers-damaged']);
  await db.prepare("INSERT INTO mailboxes (id, workspace_id, user_id, primary_address) VALUES ('draft-deadline', 'workspace', 'user-draft-deadline', 'draft-deadline@other.test')").run();
}
after(async () => { await mf?.dispose(); });

async function upload(bytes = mime()) {
  const key = await sweep.register('raw', await sha256(bytes), 'fixture:upload');
  await raw.put(key, bytes);
  await sweep.release(key, 'fixture:upload');
  return key;
}

async function readArtifact(key: string) {
  const object = await journal.get(key);
  assert.ok(object, `missing ${key}`);
  return { etag: object.etag, bytes: Buffer.from(await object.arrayBuffer()) };
}

async function readManifest(scope: string) {
  const key = `journal/${scope}/manifest.json`;
  const artifact = await readArtifact(key);
  return { key, ...artifact, value: JSON.parse(artifact.bytes.toString()) as MailboxManifest };
}

async function deltaEvents(key: string) {
  const { bytes } = await readArtifact(key);
  const { rows } = JSON.parse(bytes.toString()) as { rows: Array<{ seq: number; event: string }> };
  return rows.map(({ seq, event }) => ({ seq, event: JSON.parse(event) as JournalEvent }));
}

const ids = ['01KBN8ZJ7G0000000000000000', '01KBN8ZJ7G0000000000000001', '01KBN8ZJ7G0000000000000002', '01KBN8ZJ7G0000000000000003'];

test('dedupes wire-header variants but preserves distinct bodies and Message-IDs in FTS5', async () => {
  const box = api.getByName('dedupe');
  const first = await upload();
  const second = await upload(mime('Received: by server.example.test\r\n'));
  const distinct = await upload(mime('', 'first', 'Evidence for next week'));
  const otherMessageId = await upload(mime('', 'second'));
  assert.notEqual(first, second);
  await box.ingest(ids[0], first);
  await box.ingest(ids[1], second);
  await box.ingest(ids[2], distinct);
  await box.ingest(ids[3], otherMessageId);
  assert.deepEqual((await box.search('tomorrow')).sort(), [ids[0], ids[3]]);
  assert.deepEqual(await box.search('week'), [ids[2]]);
  assert.deepEqual((await state(box)).messages.map(message => message.id), [ids[0], ids[2], ids[3]]);
});

const messageIds = async (box: Fixture, after = '') => (await state(box, after)).messages.map(message => message.id);
const withHeader = (line: string, trace = '') => {
  const [head, body] = new TextDecoder().decode(mime(trace)).split('\r\n\r\n');
  const name = line.slice(0, line.indexOf(':') + 1);
  return new TextEncoder().encode(`${[...head.split('\r\n').filter(other => !other.startsWith(name)), line].join('\r\n')}\r\n\r\n${body}`);
};

test('keeps identical messages without a Message-ID apart and indexes each delivery once', async () => {
  const box = api.getByName('no-message-id');
  const key = await upload(new TextEncoder().encode('From: cron@outside.test\r\nSubject: Backup\r\n\r\nBackup finished\r\n'));
  for (const id of [ids[0], ids[1], ids[0], ids[1]]) await box.ingest(id, key);
  assert.deepEqual(await messageIds(box), [ids[0], ids[1]]);
});

// Older versions took no Message-ID of over 512 characters. This one makes 513 between the brackets.
const longId = 'a'.repeat(500);
// A relay's own field above its Received line, and a receiver's results below it.
const relayed = 'X-Relay: 1\r\nReceived: by relay.example.test\r\nARC-Seal: i=1; b=1\r\nX-CF-SpamH-Score: 1\r\n';

test('keeps each message that reuses a Message-ID with another authored header and drops its resend', async () => {
  const box = api.getByName('reused-message-id');
  const lines = ['Subject: A report', 'Subject: Another report', 'From: other@example.test', 'Reply-To: other@example.test', 'To: other@example.test',
    'Cc: other@example.test', 'Date: Wed, 23 Dec 2026 10:00:00 +0000', 'In-Reply-To: <other@example.test>', 'References: <other@example.test>',
    'Content-Type: text/plain; charset=windows-1251', 'Content-Transfer-Encoding: 8bit', 'Content-Disposition: inline',
    'Subject: A  report', 'Sender: other@example.test', 'X-Note: one', 'X-Note: two', 'X-Note: two\r\nX-Note: two', 'X-Other: two',
    'Subject: A\t\treport', 'X-Spam-Status: one\r\nX-Note: two', 'List-Id: <team.example.test>\r\nSender: other@example.test\r\nX-Note: two',
    `Message-ID: <${longId}@example.test>`, `Message-ID: <${longId}@another.test>`, `Message-ID: <${'a'.repeat(983)}@example.test>`,
    'Message-ID: (via <relay@example.test>) <first@example.test>', 'Message-ID: (via <relay@example.test>) <second@example.test>'];
  const deliveries = Array.from({ length: 2 * lines.length + 2 }, (_, i) => `01KBN8ZJ7G00000000000000${String(i).padStart(2, '0')}`);
  for (const [i, line] of lines.entries()) await box.ingest(deliveries[i], await upload(withHeader(line)));
  for (const [i, line] of lines.entries()) await box.ingest(deliveries[lines.length + i], await upload(withHeader(line, relayed)));
  const fromList = withHeader(`${lines[0]}\r\nList-Id: <team.example.test>\r\nPrecedence: list\r\nSender: team@example.test`, relayed);
  await box.ingest(deliveries.at(-2)!, await upload(fromList));
  await box.ingest(deliveries.at(-1)!, await upload(withHeader(lines[0], `Comments: another\r\n${relayed}`)));
  const kept = [...deliveries.slice(0, lines.length), deliveries.at(-1)];
  assert.deepEqual(await messageIds(box), kept);

  const restored = api.getByName('reused-message-id-restored');
  await box.publishBackup('reused-message-id', 100);
  await restored.restoreBackup('reused-message-id', []);
  for (const [i, line] of lines.entries()) await restored.ingest(deliveries[i].replace('ZJ7G', 'ZJ7H'), await upload(withHeader(line)));
  assert.deepEqual(await messageIds(restored), kept);
});

for (const [label, scope, message, id] of [
  ['without a body separator', 'opaque-key', (trace = '') => bodyless('A report', trace), 'first@example.test'],
  ['with a Message-ID of over 512 characters', 'opaque-long-key', (trace = '') => mime(trace, longId), `${longId}@example.test`],
] as const) test(`mail ${label} leaves no Message-ID behind after a purge, and its resend stays dropped`, async () => {
  const box = api.getByName(scope);
  const restored = api.getByName(`${scope}-restored`);
  await box.ingest(ids[0], await upload(message()));
  await box.label('trash', 'Trash');
  await box.flags(ids[0], 0, ['trash']);
  assert.equal(await box.emptyTrash(), 1);
  await box.publishBackup(scope, 100);
  await restored.restoreBackup(scope, []);
  const resend = await upload(message(relayed));
  for (const mailbox of [box, restored]) {
    await mailbox.ingest(ids[1], resend);
    assert.deepEqual(await messageIds(mailbox), []);
  }
  await restored.publishBackup(scope, 100, false, true);
  for (const { key } of (await journal.list({ prefix: `journal/${scope}/` })).objects) {
    assert.ok(!(await readArtifact(key)).bytes.includes(id), key);
  }
});

const latin1 = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));
const report = (subject: string, trace = '', body = 'Evidence for today', id = 'first') => latin1(
  `${trace}Message-ID: <${id}@example.test>\r\nFrom: sender@example.test\r\nSubject: ${subject}\r\n\r\n${body}\r\n`);

test('keeps messages that differ only in bytes that decoding loses and drops their resends', async () => {
  const box = api.getByName('undecodable-bytes');
  const subjects = ['A b', 'A c', '=?ISO-8859-1?Q?=E9?= b', '=?ISO-8859-1?Q?=E8?= b', '\xe9 b', '\xe8 b', '\xef\xbf\xbd b',
    '\xc3\xa0 b', '\xc3 b', '10\xc2\xa0EUR b', '10 EUR b'];
  const doubled = (body: string, trace = '') => latin1(Buffer.from(report('A d', trace, body)).toString('latin1').replaceAll('\r\n', '\r\r\n'));
  const withId = (id: string, trace = '') => report('A e', trace, undefined, id);
  const deliveries = [...subjects.map(subject => report(subject)), doubled('Yes'), doubled('No'), withId('\xe9'), withId('\xc9'),
    ...subjects.map((subject, i) => report(subject.replace(/ b$/, i % 2 ? '\r\n\tb' : ' \r\n  b'), relayed)), doubled('Yes', relayed), doubled('No', relayed),
    withId('\xe9', relayed), withId('\xc9', relayed)];
  for (const [i, bytes] of deliveries.entries()) await box.ingest(deliveryId(i), await upload(bytes));
  assert.deepEqual(await messageIds(box), Array.from({ length: subjects.length + 4 }, (_, i) => deliveryId(i)));
});

const bodyless = (subject: string, trace = '') => new TextEncoder().encode(
  `${trace}Message-ID: <first@example.test>\r\nFrom: sender@example.test\r\nTo: reader@example.test\r\nSubject: ${subject}\r\n`);
const allBytesKey = async (bytes: Uint8Array<ArrayBuffer>) => `raw/${await sha256(bytes)}`;

const bodyKey = async (text: string) => `<first@example.test>:${await sha256(new TextEncoder().encode(`${text}\r\n`))}`;
const deliveryId = (i: number) => `01KBN8ZJ7G${String(i).padStart(16, '0')}`;

async function writeOldKeys(artifacts: string[], oldKeys: string[]) {
  const old = new Map<string, string>();
  for (const artifact of artifacts) {
    const page = (await readArtifact(artifact)).bytes.toString();
    await journal.put(artifact, page.replace(/(?:<first@example\.test>:|copy\/)[a-f0-9]{64}/g, (key: string) => {
      if (!old.has(key)) old.set(key, oldKeys[old.size]);
      return old.get(key)!;
    }));
  }
}

async function rebuildWithOldKeys(box: Fixture, scope: string, oldKeys: string[]) {
  const segments: string[] = [];
  for (let segment = await box.flush(scope); segment; segment = await box.flush(scope)) segments.push(segment);
  await writeOldKeys(segments, oldKeys);
  await box.wipe();
  for (const segment of segments) await box.replay(segment);
}

async function publishWithOldKeys(box: Fixture, scope: string, oldKeys: string[]) {
  await box.publishBackup(scope, 100);
  const head = (await readManifest(scope)).value.snapshot_key!;
  const { pages } = JSON.parse((await readArtifact(head)).bytes.toString()) as { pages: number };
  await writeOldKeys(Array.from({ length: pages }, (_, i) => head.replace(/head\.json$/, `${i + 1}.json`)), oldKeys);
}

test('tells a resend from a reused Message-ID when an older version stored the message', async () => {
  const box = api.getByName('old-dedupe-key');
  await box.ingest(ids[0], await upload());
  await box.ingest(ids[1], await upload(report('\xe9')));
  await rebuildWithOldKeys(box, 'old-dedupe-key', [await bodyKey('Evidence for tomorrow'), await bodyKey('Evidence for today')]);
  const deliveries = [mime(relayed), withHeader('Subject: Another report'), withHeader('Subject: Another report', relayed),
    report('\xe9', relayed), report('\xe8'), report('\xe8', relayed)];
  for (const [i, bytes] of deliveries.entries()) await box.ingest(deliveryId(i + 4), await upload(bytes));
  assert.deepEqual(await messageIds(box), [ids[0], ids[1], deliveryId(5), deliveryId(8)]);
});

test('tells a resend without a body from a reused Message-ID when an older version stored both messages', async () => {
  const box = api.getByName('old-bodyless-key');
  const stored = [bodyless('A report'), bodyless('Another report')];
  for (const [i, bytes] of stored.entries()) await box.ingest(ids[i], await upload(bytes));
  await rebuildWithOldKeys(box, 'old-bodyless-key', await Promise.all(stored.map(allBytesKey)));
  const resends = [bodyless('Another report', relayed), bodyless('A report', relayed)];
  const reused = [bodyless('A third report'), bodyless('A report', 'Reply-To: other@example.test\r\n')];
  const deliveries = ['4', '5', '6', '7'].map(last => `01KBN8ZJ7G000000000000000${last}`);
  for (const [i, bytes] of [...resends, ...reused].entries()) await box.ingest(deliveries[i], await upload(bytes));
  assert.deepEqual(await messageIds(box), [ids[0], ids[1], deliveries[2], deliveries[3]]);
});

test('waits for the restored old copy before it judges a resend without a body', async () => {
  const source = api.getByName('bodyless-source');
  const bytes = bodyless('A report');
  await source.ingest(ids[0], await upload(bytes));
  await publishWithOldKeys(source, 'bodyless', [await allBytesKey(bytes)]);
  const resend = await upload(bodyless('A report', relayed));

  const replayed = api.getByName('bodyless-replayed');
  await replayed.restoreBackup('bodyless', [[ids[1], resend, 101, 102]]);
  assert.deepEqual(await messageIds(replayed), [ids[0]]);

  const live = api.getByName('bodyless-live');
  await live.beginRestore('bodyless');
  while (await live.advanceRestore([]) === 'restoring') {}
  assert.match(await live.ingestError(ids[1], resend), /index is incomplete/);
  await live.rebuildSearch();
  await live.ingest(ids[1], resend);
  assert.deepEqual(await messageIds(live), [ids[0]]);
});

const replyTo = (i: number, trace = '') => bodyless('A report', `${trace}Reply-To: team-${i}@example.test\r\n`);

test('finds the old copy of a resend behind any number of messages with its Message-ID, in bounded attempts', async () => {
  const box = api.getByName('many-old-copies');
  const texts = Array.from({ length: 70 }, (_, i) => `Report ${i}`);
  const stored = [...Array.from({ length: 20 }, (_, i) => replyTo(i)), ...texts.map(text => mime('', 'first', text))];
  for (const [i, bytes] of stored.entries()) await box.ingest(deliveryId(i), await upload(bytes));
  await rebuildWithOldKeys(box, 'many-old-copies', await Promise.all([...stored.slice(0, 20).map(allBytesKey), ...texts.map(bodyKey)]));
  const deliveries = [replyTo(0, relayed), mime(relayed, 'first', texts[0]), replyTo(19, relayed), mime(relayed, 'first', texts[69]), replyTo(20), replyTo(20, relayed)];
  for (const [i, bytes] of deliveries.entries()) {
    const key = await upload(bytes);
    for (let attempt = 0, error = 'first'; error; attempt++) {
      const before = await box.rawGetCount();
      error = await box.ingestError(deliveryId(90 + i), key);
      assert.match(error, /^$|index is incomplete/);
      assert.ok(await box.rawGetCount() - before <= 17 && attempt < 5);
    }
  }
  assert.deepEqual([...await messageIds(box), ...await messageIds(box, deliveryId(63))], [...stored.keys(), 94].map(deliveryId));
});

test('searches again after a restored copy gets its Message-ID behind the point the search had reached', async () => {
  const source = api.getByName('named-later-source');
  await source.ingest(ids[0], await upload(bodyless('A report')));
  await source.ingest(ids[1], await upload());
  await publishWithOldKeys(source, 'named-later', [await allBytesKey(bodyless('A report')), await bodyKey('Evidence for tomorrow')]);
  const box = api.getByName('named-later');
  await box.beginRestore('named-later');
  while (await box.advanceRestore([]) === 'restoring') {}
  await box.ingest(ids[2], await upload(mime(relayed)));
  await box.rebuildSearch();
  await box.ingest(ids[3], await upload(bodyless('A report', relayed)));
  assert.deepEqual(await messageIds(box), [ids[0], ids[1]]);
});

for (const [storedBy, resent] of [['this release', 'another trace'], ['this release', 'the same bytes'], ['an older release', 'the same bytes']]) {
  test(`mail that ${storedBy} stored, that was lost and that an older release restored: a resend with ${resent} stays until it is deleted for good`, async () => {
    const scope = `older-restore-${storedBy}-${resent}`.replaceAll(' ', '-');
    const box = api.getByName(scope);
    const message = (trace: number) => bodyless('A lost report', `Received: by relay${trace}.example.test\r\n`);
    let delivered = 0;
    const deliver = async (trace: number) => { await box.ingest(deliveryId(delivered++), await upload(message(trace))); };
    const restore = async () => { await box.wipe(); await box.restoreBackup(scope, []); };
    const readable = async () => {
      const found = await box.search('lost');
      for (const id of found) await box.readIndexed(id);
      return found.length;
    };

    await deliver(1);
    if (storedBy === 'this release') await box.publishBackup(scope, 100);
    else await publishWithOldKeys(box, scope, [await allBytesKey(message(1))]);
    await raw.delete(await sweep.register('raw', await sha256(message(1)), 'fixture:upload'));
    await restore();
    await box.forgetCopies();
    for (const trace of resent === 'another trace' ? [2, 3, 4] : [1, 1, 2]) {
      await deliver(trace);
      assert.equal(await readable(), 1);
    }
    await box.publishBackup(scope, 100, false, true);
    await restore();
    assert.equal(await readable(), 1);

    await box.label('trash', 'Trash');
    await box.flags((await box.search('lost'))[0], 0, ['trash']);
    assert.equal(await box.emptyTrash(), 1);
    // The key of an older release covers the trace, so there only the same bytes are known to be deleted.
    const again = async () => { for (const trace of storedBy === 'this release' ? [5, 1] : [1]) await deliver(trace); };
    await again();
    await box.publishBackup(scope, 100, false, true);
    await restore();
    await again();
    assert.equal(await readable(), 0);
    await box.publishBackup(scope, 100, false, true);
    for (const { key } of (await journal.list({ prefix: `journal/${scope}/` })).objects) {
      assert.ok(!(await readArtifact(key)).bytes.includes('first@example.test'), key);
    }
  });
}

// In every case the object of the first copy is lost and the message is stored again.
for (const [deleted, kept] of [['the second copy', 1], ['both copies', 0], ['the second copy while a restore hides the first', 0],
  ['the first copy while a restore hides the second', 0]] as const) {
  test(`the user deletes ${deleted} for good: another resend leaves ${kept} readable`, async () => {
    for (const storedBy of ['this release', 'an older release']) for (const how of ['missing', 'damaged']) for (const trace of [1, 5]) for (const restored of [false, true]) {
      // Without the exact bytes, nothing tells a lost message of an older release from another one with its Message-ID.
      if (storedBy === 'an older release' && (trace !== 1 || deleted.startsWith('the first'))) continue;
      const scope = `deleted ${deleted} ${storedBy} ${how} ${trace} ${restored}`.replaceAll(' ', '-');
      const box = api.getByName(scope);
      const message = (trace: number) => bodyless('A lost report', `Received: by relay${trace}.example.test\r\n`);
      const keyOf = async (trace: number) => sweep.register('raw', await sha256(message(trace)), 'fixture:upload');
      let delivered = 0;
      const deliver = async (trace: number) => { await box.ingest(deliveryId(++delivered), await upload(message(trace))); };
      const lose = async (trace: number) => {
        if (how === 'missing') await raw.delete(await keyOf(trace));
        else await raw.put(await keyOf(trace), message(trace).with(0, 0));
      };
      const restore = async () => { await box.publishBackup(scope, 100, false, true); await box.wipe(); await box.restoreBackup(scope, []); };
      const readable = async () => (await Promise.all((await box.search('lost')).map(id => box.readIndexed(id).then(() => 1, () => 0)))).filter(Boolean).length;

      await deliver(1);
      if (storedBy === 'an older release') { await publishWithOldKeys(box, scope, [await allBytesKey(message(1))]); await box.wipe(); await box.restoreBackup(scope, []); }
      await lose(1);
      if (deleted.endsWith('hides the first')) await restore();
      await deliver(4);
      if (deleted.endsWith('hides the second')) { await deliver(1); await lose(4); await restore(); }

      await box.label('trash', 'Trash');
      for (const id of deleted === 'both copies' ? [2, 1] : [deleted.startsWith('the first') ? 1 : 2]) {
        await box.flags(deliveryId(id), 0, ['trash']);
        assert.equal(await box.emptyTrash(), 1);
      }
      if (restored) await restore();
      await deliver(trace);
      assert.equal(await readable(), kept, scope);
      if (trace === 1) await lose(1);
      await restore();
      await deliver(6);
      assert.equal(await readable(), kept, `${scope}, then restored`);
    }
  });
}

test('a content hash mismatch cannot create an index entry', async () => {
  const box = api.getByName('corrupt');
  const wrongKey = `raw/${'0'.repeat(64)}/${ids[0]}`;
  await raw.put(wrongKey, mime());
  assert.match(await box.ingestError(ids[0], wrongKey), /digest mismatch/);
  assert.deepEqual(await box.search('tomorrow'), []);
});

test('can delete the mailbox DO contents and rebuild labels, flags, drafts and FTS from a flushed R2 journal', async () => {
  const box = api.getByName('recovery');
  await box.ingest(ids[0], await upload());
  await box.label('triage', 'Needs triage');
  await box.flags(ids[0], 3, ['triage']);
  await box.draft('d1', 'draft body');
  const first = await box.flush('restore-case');
  assert.ok(first);
  await box.flags(ids[0], 7, ['triage']);
  await box.bayes('report', 2, 5);
  const second = await box.flush('restore-case');
  assert.ok(second);
  assert.notEqual(first, second);
  const before = await state(box);
  assert.deepEqual(before.messages.map((m: Record<string, unknown>) => [m.flags, m.labels]), [[7, ['triage']]]);
  assert.equal(before.drafts.length, 1);
  const artifact = await journal.get(first);
  assert.ok(artifact);
  assert.doesNotMatch(await artifact.text(), /Evidence for tomorrow|draft body/);
  await box.wipe();
  assert.equal((await state(box)).messages.length, 0);
  await box.replay(first);
  await box.replay(second);
  await box.replay(second);
  assert.deepEqual(await state(box), before);
  assert.deepEqual(await box.search('tomorrow'), [ids[0]]);
});

test('publishes the manifest last and replays deliveries that finish during publication', async () => {
  const control = api.getByName('backup-control');
  const source = api.getByName('backup-source');
  const restored = api.getByName('backup-target');
  const first = await upload();
  const second = await upload(new TextEncoder().encode(new TextDecoder().decode(mime()).replace('tomorrow', 'next week')));
  const duplicate = await upload(mime('Received: by server.example.test\r\n'));
  for (const box of [source, control]) {
    await box.ingest(ids[0], first);
    await box.label('triage', 'Needs triage');
    await box.flags(ids[0], 7, ['triage']);
  }
  const publish = source.publishBackup('concurrent', 101, true);
  await source.waitForManifest();
  try {
    const baseline = await journal.get('journal/concurrent/manifest.json');
    assert.equal((await baseline?.json() as { snapshot_key: string | null }).snapshot_key, null);
    for (const box of [source, control]) {
      await box.ingest(ids[1], second, 101);
      await box.ingest(ids[2], duplicate, 101);
    }
  } finally {
    await source.releaseManifest();
    await publish;
  }
  const manifest = await journal.get('journal/concurrent/manifest.json');
  assert.ok(manifest);
  const published = await manifest.json() as { last_seq: number; delivery_cursor: number };
  assert.equal(published.last_seq, 5);
  assert.equal(published.delivery_cursor, 101);
  await restored.restoreBackup('concurrent', [[ids[1], second, 101, 102], [ids[2], duplicate, 101, 103]]);
  assert.deepEqual(await state(restored), await state(control));
  assert.deepEqual(await restored.search('tomorrow'), [ids[0]]);
  assert.deepEqual(await restored.search('week'), [ids[1]]);
});

test('applies settings, drafts and flags from a snapshot and its manifest deltas', async () => {
  const source = api.getByName('delta-source');
  const target = api.getByName('delta-target');
  await source.ingest(ids[0], await upload());
  await source.draft('d1', 'first draft');
  await source.setting('filter', 'archive', '{"enabled":true}');
  assert.equal(await source.publishBackup('deltas', 100), true);
  await source.setting('send-as', 'identity', '{"enabled":true}');
  await source.flags(ids[0], 1, []);
  assert.equal(await source.publishBackup('deltas', 100), false);
  const artifact = await journal.get('journal/deltas/manifest.json');
  assert.ok(artifact);
  const manifest = await artifact.json() as { delta_keys: string[]; last_seq: number };
  assert.equal(manifest.delta_keys.length, 1);
  assert.equal(manifest.last_seq, 5);
  await target.restoreBackup('deltas', []);
  assert.deepEqual(await state(target), await state(source));
});

test('conditionally creates an empty baseline without replacing an existing manifest', async () => {
  const scope = 'baseline-create';
  const source = api.getByName('baseline-owner');
  const contender = api.getByName('baseline-contender');
  assert.equal(await source.createBaseline(scope), true);
  const baseline = await readManifest(scope);
  const { incarnation, ...empty } = baseline.value;
  assert.match(incarnation, /^[a-f0-9-]{36}$/);
  assert.deepEqual(empty, { version: 2, rev: 1, snapshot_key: null, delta_keys: [], last_seq: 0, delivery_cursor: 0, last_chain: '' });
  assert.equal(await contender.createBaseline(scope), false);
  assert.deepEqual(await readArtifact(baseline.key), { etag: baseline.etag, bytes: baseline.bytes });
});

test('a publisher with a foreign incarnation cannot change the takeover manifest', async () => {
  const scope = 'foreign-incarnation';
  const source = api.getByName('foreign-owner');
  const target = api.getByName('foreign-target');
  await source.label('kept', 'Kept');
  await source.publishBackup(scope, 0);
  const prior = await readManifest(scope);
  await target.restoreBackup(scope, []);
  const takeover = await readManifest(scope);
  assert.notEqual(takeover.value.incarnation, prior.value.incarnation);
  await source.label('late', 'Late');
  assert.match(await source.publishError(0), /owned by another incarnation/);
  assert.deepEqual(await readArtifact(takeover.key), { etag: takeover.etag, bytes: takeover.bytes });
});

test('a stale manifest ETag loses the takeover race without overwriting either incarnation’s deltas', { timeout: 10_000 }, async () => {
  const scope = 'stale-etag';
  const source = api.getByName('stale-owner');
  const target = api.getByName('stale-target');
  assert.equal(await source.createBaseline(scope), true);
  const prior = await readManifest(scope);
  await source.label('old', 'Old');
  const publish = source.publishError(0, true);
  await Promise.race([source.waitForManifest(), publish.then(() => assert.fail('publisher did not pause before manifest PUT'))]);
  const staleKey = `journal/${scope}/deltas/${prior.value.incarnation}/0000000000000001-0000000000000001.json`;
  let staleDelta: Awaited<ReturnType<typeof readArtifact>>;
  let takeover: Awaited<ReturnType<typeof readManifest>>;
  try {
    staleDelta = await readArtifact(staleKey);
    await target.restoreBackup(scope, []);
    takeover = await readManifest(scope);
    assert.notEqual(takeover.value.incarnation, prior.value.incarnation);
  } finally {
    await source.releaseManifest();
  }
  assert.match(await publish, /manifest changed during publication/);
  assert.deepEqual(await readArtifact(takeover.key), { etag: takeover.etag, bytes: takeover.bytes });
  await target.publishOnce(0);
  await target.label('new', 'New');
  await target.publishOnce(0);
  const current = (await readManifest(scope)).value;
  const freshKey = `journal/${scope}/deltas/${current.incarnation}/0000000000000001-0000000000000001.json`;
  assert.deepEqual(current.delta_keys, [freshKey]);
  assert.notEqual(freshKey, staleKey);
  assert.deepEqual(await readArtifact(staleKey), staleDelta);
  assert.deepEqual(await deltaEvents(staleKey), [{ seq: 1, event: { type: 'label', id: 'old', name: 'Old' } }]);
  assert.deepEqual(await deltaEvents(freshKey), [{ seq: 1, event: { type: 'label', id: 'new', name: 'New' } }]);
});

test('resumes snapshot and delta restore at the saved cursor after a page GET failure, then rebuilds search', async () => {
  const scope = 'resumable';
  const source = api.getByName('resumable-source');
  const target = api.getByName('resumable-target');
  const first = await upload();
  const second = await upload(mime('', 'second', 'Evidence for next week'));
  const third = await upload(mime('', 'third', 'Evidence for yesterday'));
  await source.label('triage', 'Needs triage');
  await source.ingest(ids[0], first);
  await source.flags(ids[0], 3, ['triage']);
  await source.draft('d1', 'original draft');
  await source.seedBayes(65);
  await source.publishBackup(scope, 100);
  await source.ingest(ids[1], second, 101);
  await source.publishOnce(100);
  await source.setting('send-as', 'identity', '{"enabled":true}');
  await source.flags(ids[0], 7, ['triage']);
  await source.publishOnce(100);
  await source.ingest(ids[2], third, 102);

  await target.beginRestore(scope);
  const cursor = async () => JSON.parse(await target.restoreCursor());
  const expectCursor = async (phase: string, page = 0, rowNo = 0, delta = 0, after = 0) => {
    assert.deepEqual(await cursor(), { phase, page, rowNo, delta, after });
  };
  const stepTo = async (...args: Parameters<typeof expectCursor>) => {
    await target.advanceRestore();
    await expectCursor(...args);
  };
  await expectCursor('reset');
  await stepTo('fence');
  await stepTo('takeover');
  await stepTo('snapshot');
  await stepTo('snapshot', 1, 64);
  const partial = await state(target);
  assert.deepEqual(partial.messages.map(message => [message.id, message.flags]), [[ids[0], 3]]);
  await target.failNextSnapshotPage('GET', 2);
  assert.match(await target.restoreStepError(), /Injected snapshot page GET failure/);
  await expectCursor('snapshot', 1, 64);
  assert.deepEqual(await state(target), partial);
  assert.equal(await target.rawGetCount(), 0);

  await stepTo('snapshot', 2, 71);
  await stepTo('deltas', 2, 71);
  await stepTo('deltas', 2, 71, 1);
  assert.deepEqual((await state(target)).messages.map(message => message.id), [ids[0], ids[1]]);
  await stepTo('deltas', 2, 71, 2);
  await stepTo('deliveries', 2, 71, 2, 100);
  assert.equal(await target.rawGetCount(), 0, 'snapshot and delta replay must not fetch MIME');
  assert.deepEqual(await target.search('tomorrow'), []);
  assert.deepEqual(await target.search('week'), []);

  const deliveries: Parameters<Fixture['advanceRestore']>[0] = [[ids[2], third, 102, 120]];
  await target.advanceRestore(deliveries);
  await expectCursor('deliveries', 2, 71, 2, 120);
  assert.equal(await target.advanceRestore(deliveries), 'ready');
  assert.deepEqual(await cursor(), { phase: 'ready' });
  assert.equal(await target.rawGetCount(), 1, 'only the delivery replay fetched MIME');
  await target.rebuildSearch();
  assert.equal(await target.rawGetCount(), 3, 'reindex fetched the snapshot and delta messages');
  assert.deepEqual(await state(target), await state(source));
  for (const [query, id] of [['tomorrow', ids[0]], ['week', ids[1]], ['yesterday', ids[2]]]) {
    assert.deepEqual(await target.search(query), [id]);
    assert.deepEqual(await target.search(query), await source.search(query));
  }
});

test('a restore step that fails to apply keeps its cursor and leaves no partial state', async () => {
  const scope = 'atomic-restore';
  const source = api.getByName('atomic-restore-source');
  const target = api.getByName('atomic-restore-target');
  await source.label('triage', 'Needs triage');
  await source.bayes('report', 2, 5);
  await source.publishBackup(scope, 100);
  await source.label('later', 'Later');
  await source.publishOnce(100);
  await target.beginRestore(scope);
  await target.label('stale', 'Stale');
  const failOnce = async (statement: string) => {
    const cursor = await target.restoreCursor();
    const before = await state(target);
    await target.failSql(statement);
    assert.match(await target.restoreStepError(), new RegExp(`Injected failure of ${statement}`));
    await target.failSql('');
    assert.equal(await target.restoreCursor(), cursor);
    assert.deepEqual(await state(target), before);
  };
  await failOnce('DELETE FROM fts');
  await target.advanceRestore();
  assert.deepEqual((await state(target)).labels, []);
  while (JSON.parse(await target.restoreCursor()).phase !== 'snapshot') await target.advanceRestore();
  await failOnce('INSERT INTO bayes');
  while (JSON.parse(await target.restoreCursor()).phase !== 'deltas') await target.advanceRestore();
  await failOnce('INSERT INTO journal');
  while (await target.advanceRestore() === 'restoring') {}
  assert.deepEqual(await state(target), await state(source));
});

test('Mailbox.restoreFromBackup defers real delivery until the alarm finishes replay', async () => {
  const box = alarmApi.getByName(JSON.stringify(['fixture', 'orchestrated']));
  await box.setLabel('fixture', 'orchestrated', 'triage', 'Triage');
  await box.publishNow();
  const bytes = mime('', 'orchestrated');
  const id = '01KBN8ZJ7G0000000000000004';
  const rawKey = `raw/${await sha256(bytes)}/${id}`;
  kofraRaw.set(`/mail-fixture/${rawKey}`, bytes);
  await new Outbox(db).insert({ id, rawKey, workspaceId: 'fixture', mailboxId: 'orchestrated',
    envelopeFrom: 'sender@example.test', envelopeTo: 'reader@example.test', authResults: null, createdAt: 100 });

  await box.wipe();
  assert.equal(await box.restoreFromBackup('fixture', 'orchestrated'), 'restoring');
  assert.equal(await box.deliver(id), 'deferred');
  assert.deepEqual(JSON.parse(await box.restoreState()), { labels: [], messages: [] });
  await box.publishNow();
  assert.equal(await box.deliver(id), 'indexed');
  assert.deepEqual(JSON.parse(await box.restoreState()), {
    labels: [{ id: 'triage', name: 'Triage' }], messages: [{ id }],
  });
});

test('the alarm finishes the search for the old copy of a deferred resend', async () => {
  const name = JSON.stringify(['fixture', 'many-copies']);
  const box = alarmApi.getByName(name);
  const source = api.getByName('many-copies-source');
  const stored = Array.from({ length: 24 }, (_, i) => replyTo(i));
  for (const [i, bytes] of stored.entries()) {
    const key = await upload(bytes);
    kofraRaw.set(`/mail-fixture/${key}`, bytes);
    await source.ingest(deliveryId(i), key);
  }
  await publishWithOldKeys(source, alarmApi.idFromName(name).toString(), await Promise.all(stored.map(allBytesKey)));
  const id = deliveryId(24);
  const resend = replyTo(23, relayed);
  const rawKey = `raw/${await sha256(resend)}/${id}`;
  kofraRaw.set(`/mail-fixture/${rawKey}`, resend);
  await new Outbox(db).insert({ id, rawKey, workspaceId: 'fixture', mailboxId: 'many-copies',
    envelopeFrom: 'sender@example.test', envelopeTo: 'reader@example.test', authResults: null, createdAt: 200 });

  assert.equal(await box.restoreFromBackup('fixture', 'many-copies'), 'restoring');
  for (let i = 0; i < 3; i++) await box.publishNow();
  assert.equal(await box.deliver(id), 'deferred');
  for (let i = 0; i < 2; i++) await box.publishNow();
  assert.equal(await box.deliver(id), 'indexed');
  assert.deepEqual(JSON.parse(await box.restoreState()).messages, stored.map((_, i) => ({ id: deliveryId(i) })));
});

for (const [i, mailboxId] of ['body-kept', 'body-lost', 'headers-kept', 'headers-lost', 'headers-damaged'].entries()) {
  test(`resends leave one readable copy until it is deleted for good: ${mailboxId}`, async () => {
    const lost = !mailboxId.endsWith('kept');
    const box = alarmApi.getByName(JSON.stringify(['fixture', mailboxId]));
    await box.setLabel('fixture', mailboxId, 'trash', 'Trash');
    const deliver = async (n: number) => {
      const bytes = (i < 2 ? mime : (trace: string) => bodyless('A report', trace))(`Received: by relay${n}.example.test\r\n`);
      const id = deliveryId(100 + 10 * i + n);
      const rawKey = `raw/${await sha256(bytes)}/${id}`;
      kofraRaw.set(`/mail-fixture/${rawKey}`, bytes);
      await new Outbox(db).insert({ id, rawKey, workspaceId: 'fixture', mailboxId, envelopeFrom: 'sender@example.test',
        envelopeTo: 'reader@example.test', authResults: null, createdAt: 100 + n });
      assert.equal(await box.deliver(id), 'indexed');
      return { id, bytes, path: `/mail-fixture/${rawKey}` };
    };
    const restore = async () => {
      await box.publishNow();
      await box.wipe();
      assert.equal(await box.restoreFromBackup('fixture', mailboxId), 'restoring');
      for (let step = 0; step < 3; step++) await box.publishNow();
    };
    const visible = async () => JSON.parse(await box.visible()) as string[];

    const first = await deliver(1);
    if (mailboxId.endsWith('lost')) kofraRaw.delete(first.path);
    if (mailboxId.endsWith('damaged')) kofraRaw.set(first.path, first.bytes.map((byte, at) => at === 'Received: '.length ? byte ^ 1 : byte));
    const second = await deliver(2);
    await deliver(3);
    const kept = lost ? second : first;
    assert.deepEqual(await visible(), lost ? [first.id, second.id] : [first.id]);
    await restore();
    await deliver(4);
    assert.deepEqual(await visible(), [kept.id]);
    assert.ok(kofraRaw.has(kept.path));

    await box.setFlags('fixture', mailboxId, kept.id, 0, ['trash']);
    assert.equal(await box.emptyTrash('fixture', mailboxId), 1);
    await deliver(5);
    await restore();
    await deliver(6);
    assert.deepEqual(await visible(), []);
  });
}

test('one scheduled alarm publishes a draft behind 65 unflushed events by the settings deadline', async () => {
  const workspace = 'workspace';
  const mailbox = 'draft-deadline';
  const name = JSON.stringify([workspace, mailbox]);
  const scope = alarmApi.idFromName(name).toString();
  const box = alarmApi.getByName(name);
  await box.setLabel(workspace, mailbox, 'label', 'Initial');
  await box.publishNow();
  assert.equal((await readManifest(scope)).value.last_seq, 1);
  for (let i = 0; i < 65; i++) await box.setLabel(workspace, mailbox, 'label', `Edit ${i}`);
  const draftAt = Date.now();
  const draft = new TextEncoder().encode('draft due at the next alarm');
  await box.saveDraft(workspace, mailbox, 'due', draft);
  const scheduled = await box.scheduledAt();
  await box.publishNow();
  const { value } = await readManifest(scope);
  assert.equal(value.last_seq, 67);
  const events = (await Promise.all(value.delta_keys.map(deltaEvents))).flat();
  const tail = events.at(-1);
  assert.ok(tail?.event.type === 'draft');
  assert.equal(tail.seq, 67);
  assert.equal(tail.event.id, 'due');
  assert.equal(tail.event.rawKey, `drafts/${await sha256(draft)}`);
  assert.ok(scheduled !== null && scheduled <= draftAt + 46_000, 'alarm must leave time to publish before the 60-second deadline');
});

test('publishes a settings delta made between bounded runs of an in-flight snapshot', async () => {
  const scope = 'settings-in-flight';
  const source = api.getByName('settings-source');
  await source.label('before', 'Before');
  await source.publishBackup(scope, 100);
  const previous = (await readManifest(scope)).value;
  await source.seedBayes(65);
  await source.publishOnce(100);
  await source.seedBayes(16_319, 65);
  assert.deepEqual(JSON.parse(await source.publishOnce(100, true)), { more: true, snapshotError: null });
  const inFlight = (await readManifest(scope)).value;
  assert.equal(inFlight.snapshot_key, previous.snapshot_key);
  assert.equal(inFlight.last_seq, 8_258);

  await source.setting('filter', 'after-capture', '{"enabled":true}');
  assert.deepEqual(JSON.parse(await source.publishOnce(100)), { more: true, snapshotError: null });
  const withSetting = (await readManifest(scope)).value;
  assert.equal(withSetting.snapshot_key, previous.snapshot_key);
  assert.equal(withSetting.last_seq, 16_386);
  const settingKey = withSetting.delta_keys.at(-1);
  assert.ok(settingKey);
  assert.deepEqual(await deltaEvents(settingKey), [{ seq: 16_386,
    event: { type: 'setting', kind: 'filter', id: 'after-capture', definition: '{"enabled":true}' } }]);

  assert.deepEqual(JSON.parse(await source.publishOnce(100)), { more: false, snapshotError: null });
  const published = (await readManifest(scope)).value;
  assert.ok(published.snapshot_key);
  assert.notEqual(published.snapshot_key, previous.snapshot_key);
  const head = JSON.parse((await readArtifact(published.snapshot_key)).bytes.toString());
  assert.equal(head.seq, 16_385, 'snapshot must describe the original immutable capture');
  assert.equal(published.last_seq, 16_386);
  assert.deepEqual(published.delta_keys, [settingKey]);
});

test('continues to publish recoverable deltas when a snapshot page PUT fails', async () => {
  const scope = 'snapshot-put-failure';
  const source = api.getByName('snapshot-put-source');
  const target = api.getByName('snapshot-put-target');
  await source.label('old', 'Old');
  await source.publishBackup(scope, 100);
  const previous = (await readManifest(scope)).value;
  await source.setting('filter', 'recent', '{"enabled":true}');
  await source.failNextSnapshotPage('PUT', 1);
  const result = JSON.parse(await source.publishOnce(150, true));
  assert.equal(result.snapshotError, 'Injected snapshot page PUT failure');
  const published = (await readManifest(scope)).value;
  assert.equal(published.snapshot_key, previous.snapshot_key);
  assert.equal(published.delivery_cursor, 100);
  assert.equal(published.last_seq, 2);
  assert.equal(published.delta_keys.length, 1);
  await target.restoreBackup(scope, []);
  assert.deepEqual(await state(target), await state(source));
});

test('cannot replay a journal segment across a gap', async () => {
  const source = api.getByName('gap-source');
  await source.label('one', 'One');
  await source.flush('gap-case');
  await source.label('two', 'Two');
  const last = await source.flush('gap-case');
  assert.ok(last);
  const empty = api.getByName('gap-empty');
  assert.match(await empty.replayError(last), /journal gap/i);
  assert.deepEqual((await state(empty)).labels, []);
});

test('a failed journal write rolls back the state change it records', async () => {
  const box = api.getByName('journal-atomic');
  await box.ingest(ids[0], await upload(mime('Received: journal-atomic.example.test\r\n')));
  await box.label('trash', 'Trash');
  await box.flags(ids[0], 0, ['trash']);
  const before = await state(box);
  const second = await upload(mime('Received: journal-atomic.example.test\r\n', 'journal-atomic-second'));
  await box.failSql('INSERT INTO journal');
  assert.match(await box.labelError('triage', 'Needs triage'), /Injected failure of INSERT INTO journal/);
  assert.match(await box.ingestError(ids[1], second), /Injected failure of INSERT INTO journal/);
  assert.match(await box.emptyTrashError(), /Injected failure of INSERT INTO journal/);
  await box.failSql('');
  assert.deepEqual(await state(box), before);
});

test('two mailboxes share raw MIME and an attachment; one empties Trash and the other reads both', async () => {
  const attachmentBytes = 256 * 1024;
  const content = Buffer.alloc(attachmentBytes, 37).toString('base64').match(/.{1,76}/g)?.join('\r\n');
  const wire = new TextEncoder().encode([
    'Message-ID: <shared@example.test>', 'Subject: Shared report', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=split', '', '--split', 'Content-Type: text/plain', '', 'Shareable',
    '--split', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename=share.bin',
    'Content-Transfer-Encoding: base64', '', content, '--split--', '',
  ].join('\r\n'));
  const key = await upload(wire);
  const a = api.getByName('shared-a');
  const b = api.getByName('shared-b');
  await a.ingest(ids[0], key);
  await b.ingest(ids[0], key);
  const surviving = await b.readIndexed(ids[0]);
  assert.deepEqual(surviving, [wire.byteLength, attachmentBytes]);
  await a.label('trash', 'Trash');
  await a.flags(ids[0], 0, ['trash']);
  assert.equal(await a.emptyTrash(), 1);
  assert.deepEqual(await a.readIndexed(ids[0]), []);
  await a.ingest(ids[0], key);
  assert.deepEqual(await a.readIndexed(ids[0]), []);
  assert.deepEqual(await b.readIndexed(ids[0]), surviving);
  const grace = 35 * 24 * 60 * 60 * 1000;
  assert.ok(!(await sweep.candidates(100 + grace)).includes(key));
  await b.label('trash', 'Trash');
  await b.flags(ids[0], 0, ['trash']);
  assert.equal(await b.emptyTrash(), 1);
  assert.ok(!(await sweep.candidates(100 + grace - 1)).includes(key));
  const candidates = await sweep.candidates(100 + grace);
  assert.ok(candidates.includes(key));
  const digest = await sha256(new Uint8Array(attachmentBytes).fill(37));
  assert.ok(candidates.some(candidate => candidate.startsWith(`att/${digest}/`)));
});

test('restore replays a purge without leaving a reconstructed raw holder', async () => {
  const box = api.getByName('purged-recovery');
  const key = await upload(mime('Received: restore-purge.example.test\r\n'));
  const due = 100 + 35 * 24 * 60 * 60 * 1000;
  await box.ingest(ids[0], key);
  await box.label('trash', 'Trash');
  await box.flags(ids[0], 0, ['trash']);
  await box.emptyTrash();
  const segment = await box.flush('purged-recovery');
  assert.ok(segment);
  assert.ok((await sweep.candidates(due)).includes(key));
  await box.wipe();
  await box.replay(segment);
  assert.deepEqual(await box.readIndexed(ids[0]), []);
  assert.ok((await sweep.candidates(due)).includes(key));
});

test('a lost holder-release reply can be retried without changing the grace cutoff', async () => {
  const holder = `delivery:${ids[0]}`;
  const key = await sweep.register('raw', '5'.repeat(64), holder);
  const grace = 35 * 24 * 60 * 60 * 1000;
  await sweep.hold(key, holder, 100);
  await sweep.hold(key, holder, 150);
  assert.ok(!(await sweep.candidates(150 + grace)).includes(key));
  await sweep.release(key, holder, 200);
  await sweep.release(key, holder, 250);
  assert.ok(!(await sweep.candidates(200 + grace - 1)).includes(key));
  assert.ok((await sweep.candidates(200 + grace)).includes(key));
  await sweep.hold(key, holder, 200 + grace);
  assert.ok(!(await sweep.candidates(200 + grace)).includes(key));
});

test('a late ambiguous DELETE cannot touch a same-digest re-registration', async () => {
  const ledger = refNamespace.getByName('ambiguous');
  const bytes = mime();
  const digest = await sha256(bytes);
  const oldKey = await ledger.register('raw', digest, 'old', 100);
  assert.equal(await ledger.register('raw', digest, 'deduped', 100), oldKey);
  await raw.put(oldKey, bytes);
  await ledger.release(oldKey, 'old', 200);
  await ledger.release(oldKey, 'deduped', 200);
  const due = 200 + 35 * 24 * 60 * 60 * 1000;
  assert.equal(await ledger.deleteDue(due, oldKey, 503), JSON.stringify([oldKey]));
  const replacement = await ledger.register('raw', digest, 'replacement', due);
  assert.notEqual(replacement, oldKey);
  assert.ok(replacement.startsWith(`raw/${digest}/`));
  await raw.put(replacement, bytes);
  await raw.delete(oldKey);
  assert.equal(await raw.head(oldKey), null);
  assert.equal(await sha256(new Uint8Array(await (await raw.get(replacement))!.arrayBuffer())), digest);
});

test('retired generations are re-deleted with backoff until 204 or 404', async () => {
  for (const status of [204, 404]) {
    const ledger = refNamespace.getByName(`delete-${status}`);
    const key = await ledger.register('att', '8'.repeat(64), 'old', 100);
    await ledger.release(key, 'old', 100);
    const due = 100 + 35 * 24 * 60 * 60 * 1000;
    assert.equal(await ledger.deleteDue(due - 1, key, 503), '[]');
    assert.equal(await ledger.deleteDue(due, key, 503), JSON.stringify([key]));
    assert.equal(await ledger.deleteDue(due + 1, key, 500), '[]');
    assert.equal(await ledger.deleteDue(due + 60_000, key, 500), JSON.stringify([key]));
    assert.equal(await ledger.deleteDue(due + 180_000, key, status), JSON.stringify([key]));
    assert.equal(await ledger.deleteDue(due + 86_400_000, key, status), '[]');
  }
});

test('indexes a meeting invitation containing a calendar part', async () => {
  const box = api.getByName('meeting');
  const wire = new TextEncoder().encode([
    'Message-ID: <meeting@example.test>', 'Subject: Calendar invitation', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary=split', '', '--split', 'Content-Type: text/plain', '', 'Invitation',
    '--split', 'Content-Type: text/calendar; method=REQUEST', '',
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:one@example.test',
    'SUMMARY:Meeting', 'END:VEVENT', 'END:VCALENDAR', '--split--', '',
  ].join('\r\n'));
  assert.equal(await box.ingestError(ids[0], await upload(wire)), '');
  assert.deepEqual(await box.search('invitation'), [ids[0]]);
});

test('indexes text from HTML-only mail without indexing script or head contents', async () => {
  const box = api.getByName('html-only');
  const wire = new TextEncoder().encode([
    'Message-ID: <html@example.test>', 'Subject: Status', 'Content-Type: text/html; charset=utf-8', '',
    '<html><head><title>ignoretitle</title></head><body><p>visible</p><p>evid&#101;nce</p>',
    '<script>ignorescript</script></body></html>', '',
  ].join('\r\n'));
  await box.ingest(ids[0], await upload(wire));
  assert.deepEqual(await box.search('visible evidence'), [ids[0]]);
  assert.deepEqual(await box.search('ignorescript'), []);
  assert.deepEqual(await box.search('ignoretitle'), []);
});

// The history of one message. 3: it arrives with trace 3. o: it arrives with trace 1 and an older release stores it. x3: the object of that copy
// is lost. l8: eight others arrive that have its Message-ID and look the same in the list. -3,1: the user deletes these copies for good.
// -*: the user deletes every copy in the list. b: a full backup. r: a backup of the changes since then, and a restore.
async function live(scope: string, history: string, damaged = false) {
  const box = api.getByName(scope);
  const message = (trace: string, header = '') => bodyless('A lost report', `Received: by relay${trace}.example.test\r\nReply-To: ${scope}@example.test\r\n${header}`);
  const traces = new Map<string, string>();
  let delivered = 0;
  const ingest = async (id: number, key: string) => { while (await box.ingestError(deliveryId(id), key).then(error => /index is incomplete/.test(error) || assert.equal(error, ''))); };
  const deliver = async (trace: string) => {
    const key = await upload(message(trace));
    traces.set(key, trace);
    await ingest(++delivered, key);
  };
  const listed = async () => {
    const visible = JSON.parse(await box.visible()) as string[];
    return (await state(box)).messages.filter(({ id, rawKey }) => traces.has(rawKey as string) && visible.includes(id as string));
  };
  const restore = async () => { await box.wipe(); await box.restoreBackup(scope, []); };
  const run = async (steps: string) => {
    for (const [step] of steps.matchAll(/\S+/g)) {
      const what = step.slice(1);
      if (/^\d/.test(step)) await deliver(step);
      else if (step === 'o') { await deliver('1'); await publishWithOldKeys(box, scope, [await allBytesKey(message('1'))]); await restore(); }
      else if (step === 'b') await box.publishBackup(scope, 100, false, true);
      else if (step === 'r') { await box.publishBackup(scope, 100); await restore(); }
      else if (step[0] === 'l') for (let i = 0; i < Number(what); i++) await ingest(1000 + i, await upload(message('1', `X-Other: ${i}\r\n`)));
      else if (step[0] === 'x') {
        const key = await upload(message(what));
        if (damaged) await raw.put(key, message(what).with(0, 0)); else await raw.delete(key);
      } else {
        await box.label('trash', 'Trash');
        for (const { id, rawKey } of await listed()) if (what === '*' || what.split(',').includes(traces.get(rawKey as string)!)) await box.flags(id as string, 0, ['trash']);
        assert.ok(await box.emptyTrash() > 0, step);
      }
    }
  };
  await run(history);
  return { box, run, objects: [...traces.keys()], returnObjects: async () => { for (const trace of traces.values()) await upload(message(trace)); },
    readable: async () => (await Promise.all((await listed()).map(({ id }) => box.readIndexed(id as string).then(() => 1, () => 0)))).filter(Boolean).length };
}

test('no note links a message to its deliveries after the user deleted every copy', async () => {
  const counts = [{ id: 'sender:friend@example.test', ham: 3, spam: 5 }];
  for (const [i, deletions] of ['-4 b -1', '-1 b -4', 'b -1,4', '-4 r 5 b -5'].entries()) for (const damaged of [false, true]) {
    const { box, run, readable } = await live(`links-${i}-${damaged}`, '1 x1 4', damaged);
    await box.bayes('sender:friend@example.test', 3, 5);
    await run(deletions);
    assert.deepEqual((await state(box)).bayes, counts, deletions);
    await run('r 6 r');
    assert.deepEqual((await state(box)).bayes, counts, `${deletions}, then restored`);
    assert.equal(await readable(), 0);
    await box.forgetCopies(`copy/left/${'a'.repeat(64)}/${ids[0]}`);
    assert.deepEqual((await state(box)).bayes, counts, 'the link of an older release');
  }
});

test('the copies that a restore hid go with the last copy that the user deletes', async () => {
  for (const [i, history] of ['1 x1 r 8 x8 1 l1 -*', '1 x1 r 4 l1 -4', '1 x1 4 1 x4 r l1 -1', '1 x1 r 4 x4 r 5 l1 -5', 'o x1 4 1 x4 r l1 -1'].entries()) for (const damaged of [false, true]) {
    const { box, run, objects, returnObjects, readable } = await live(`hidden-${i}-${damaged}`, history, damaged);
    assert.deepEqual(await messageIds(box), [deliveryId(1000)], history);
    for (const key of objects) assert.ok(!await sweep.held(key), history);
    await returnObjects();
    await run('r 9 r');
    assert.equal(await readable(), 0, `${history}, then restored`);
    await box.readIndexed(deliveryId(1000));
  }
});

for (const others of [8, 64]) {
  test(`a copy that is known to be the message counts after ${others} others arrived that look the same`, async () => {
    const histories = { [`1 x1 4 l${others} -4`]: 1, [`o x1 4 1 x1 l${others} -4`]: 1, [`o 2 x1 3 l${others} -3`]: 1,
      [`1 x1 4 l${others} -1,4`]: 0, [`o 2 x1 3 l${others} -1,3`]: 0, [`o x1 4 l${others} -4`]: 0 };
    await Promise.all(Object.entries(histories).map(async ([history, kept], i) => {
      const { run, readable } = await live(`others-${others}-${i}`, `${history} 5`);
      assert.equal(await readable(), kept, history);
      await run('r 6');
      assert.equal(await readable(), kept, `${history}, then restored`);
    }));
  });
}
