import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { deliver, dlq } from '../src/deliver.ts';
import { lookupRecipient } from '../src/directory.ts';
import { receive } from '../src/inbound.ts';
import { Outbox } from '../src/outbox.ts';
import { handleEmail, handleQueue, type Env } from '../src/worker.ts';
import { directorySetup, migrateDirectory, seedDirectory, withDirectorySetup } from './fixtures/directory-db.ts';

const bytes = new TextEncoder().encode('Authentication-Results: mx.cloudflare.net; dmarc=fail\r\nAuthentication-Results: mx.cloudflare.net; dmarc=pass\r\n\r\nhello\n');
const digest = createHash('sha256').update(bytes).digest('hex');
const id = '01KBN8ZJ7G0000000000000000';
const rawKey = `raw/${digest}/${id}`;
const recipient = { workspaceId: 'workspace', mailboxId: 'box' };
const mf = new Miniflare(withDirectorySetup({ modules: true, script: 'export default {};', d1Databases: ['DIRECTORY'] }));
let db: D1Database;
before(async () => {
  db = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  const directory = directorySetup(mf);
  await migrateDirectory(directory);
  await seedDirectory(directory, 'workspace', ['box', 'cursor']);
});
after(() => mf.dispose());

function fixture(input = bytes, rawSize = input.byteLength) {
  const calls: string[] = [];
  const message = {
    from: 'sender@example.test', to: 'box@example.test', rawSize,
    raw: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(input); c.close(); } }),
    setReject(reason: string) { assert.equal(reason, 'Unknown recipient'); calls.push('reject'); },
  };
  const ports = {
    lookup: async (_to: string) => recipient as typeof recipient | null,
    register: async (workspaceId: string, hash: string, deliveryId: string) => {
      calls.push('register');
      assert.deepEqual([workspaceId, hash, deliveryId], ['workspace', digest, id]);
      return rawKey;
    },
    put: async (workspaceId: string, key: string, body: Uint8Array<ArrayBuffer>) => {
      calls.push('put');
      assert.deepEqual([workspaceId, key, body], ['workspace', rawKey, bytes]);
    },
    insert: async (row: Parameters<Outbox['insert']>[0]) => { calls.push('insert'); await new Outbox(db).insert(row); },
    send: async (deliveryId: string) => { assert.equal(deliveryId, id); calls.push('send'); },
    newId: (_now: number) => id,
    now: () => 100,
  };
  return { calls, message, ports };
}

test('outbox accepts a lowercase workspace ID and rejects IDs that cannot name a mail bucket', async () => {
  const outbox = new Outbox(db);
  const row = {
    id: '01KBN8ZJ7G0000000000000005', workspaceId: '01arz3ndektsv4rrffq69g5fav',
    mailboxId: 'box', envelopeFrom: 'sender@example.test', envelopeTo: 'box@example.test',
    rawKey, authResults: null, createdAt: 100,
  };
  for (const workspaceId of [row.workspaceId.toUpperCase(), `${row.workspaceId}-`,
    'w1-s3alias', 'w1--ol-s3', 'w1--x-s3', 'w1--table-s3', 'w1--internal',
    's3alias', '-ol-s3', '-x-s3', '-table-s3', 'w1\0extra']) {
    await assert.rejects(outbox.insert({ ...row, workspaceId }), /CHECK constraint failed: length\(workspace_id\)/);
  }
  await outbox.insert(row);
  assert.equal((await outbox.get(row.id))?.workspaceId, row.workspaceId);
});

test('ships off and throws without resolving bindings or permanently rejecting', async () => {
  const { message, calls } = fixture();
  await assert.rejects(handleEmail(message, {}), /disabled/i);
  assert.deepEqual(calls, []);
});

test('durably hands off unchanged MIME before queue send and waits for the send', async () => {
  const { message, calls, ports } = fixture();
  const sent = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  ports.send = async () => { calls.push('send'); sent.resolve(); await finish.promise; };
  let accepted = false;
  const pending = receive(message, ports).then(() => { accepted = true; });
  await Promise.race([sent.promise, pending]);
  const row = await new Outbox(db).get(id);
  assert.equal(accepted, false);
  assert.deepEqual(calls, ['register', 'put', 'insert', 'send']);
  assert.equal(row?.authResults, 'mx.cloudflare.net; dmarc=fail');
  assert.equal(row?.state, 'pending');
  assert.deepEqual(row?.mailboxIds, ['box']);
  assert.equal(row?.rawKey, rawKey);
  finish.resolve();
  await pending;
});

test('will not put a key whose digest differs from the registered raw digest', async () => {
  const { message, ports, calls } = fixture();
  ports.register = async () => `raw/${'0'.repeat(64)}/${id}`;
  await assert.rejects(receive(message, ports), /Invalid registered raw key/);
  assert.deepEqual(calls, []);
});

test('an unknown recipient permanently rejects but a directory outage still throws', async () => {
  const miss = fixture();
  miss.ports.lookup = async () => null;
  await receive(miss.message, miss.ports);
  assert.deepEqual(miss.calls, ['reject']);
  const error = fixture();
  error.ports.lookup = async () => { throw new Error('directory unavailable'); };
  await assert.rejects(receive(error.message, error.ports), /directory unavailable/);
  assert.deepEqual(error.calls, []);
});

for (const to of ['+alerts@example.test', '@example.test']) {
  test(`permanently rejects malformed recipient ${to} as unknown`, async () => {
    const { message, ports, calls } = fixture();
    ports.lookup = address => lookupRecipient({ withSession: () => assert.fail('Unexpected directory access') }, address);
    await receive({ ...message, to }, ports);
    assert.deepEqual(calls, ['reject']);
  });
}

for (const failure of ['register', 'put', 'insert', 'send'] as const) {
  test(`throws on ${failure} failure without skipping the handoff order`, async () => {
    const { message, ports, calls } = fixture();
    if (failure === 'send') {
      const second = '01KBN8ZJ7G0000000000000001';
      ports.newId = () => second;
      ports.register = async () => { calls.push('register'); return rawKey; };
      ports.send = async () => { calls.push('send'); throw new Error('send unavailable'); };
      await assert.rejects(receive(message, ports), /send unavailable/);
      assert.equal((await new Outbox(db).get(second))?.state, 'pending');
    } else {
      ports[failure] = async () => { calls.push(failure); throw new Error(`${failure} unavailable`); };
      await assert.rejects(receive(message, ports), /unavailable/);
    }
    assert.deepEqual(calls, ['register', 'put', 'insert', 'send'].slice(0, ['register', 'put', 'insert', 'send'].indexOf(failure) + 1));
  });
}

test('rejects malformed size via exception without touching storage or SMTP rejection', async () => {
  for (const length of [25 * 1024 * 1024 + 1, bytes.length - 1, bytes.length + 1]) {
    const oversized = fixture(bytes, length);
    await assert.rejects(receive(oversized.message, oversized.ports), /size/i);
    assert.deepEqual(oversized.calls, []);
  }
});

test('accepts a 25 MiB raw message without truncating or rewriting it', async () => {
  const max = new Uint8Array(25 * 1024 * 1024);
  max.set(bytes);
  max[max.length - 1] = 0xff;
  const { message, ports, calls } = fixture(max);
  ports.register = async (_workspace, hash) => { calls.push('register'); return `raw/${hash}/${id}`; };
  ports.put = async (_workspace, _key, body) => {
    assert.equal(body.byteLength, max.byteLength);
    assert.equal(body[body.length - 1], 0xff);
    calls.push('put');
  };
  ports.insert = async () => { calls.push('insert'); };
  await receive(message, ports);
  assert.deepEqual(calls, ['register', 'put', 'insert', 'send']);
});

test('a header block that does not end within the first 64 KiB is unauthenticated', async () => {
  const input = new TextEncoder().encode(`Authentication-Results: mx.cloudflare.net; dmarc=pass\r\nX-Fill: ${'a'.repeat(64 * 1024)}\r\n\r\nhello\n`);
  const { message, ports } = fixture(input);
  let authResults: string | null | undefined;
  ports.register = async (_workspace, hash) => `raw/${hash}/${id}`;
  ports.put = async () => {};
  ports.insert = async row => { authResults = row.authResults; };
  await receive(message, ports);
  assert.equal(authResults, null);
});

test('queue failure leaves pending, then an acknowledgement marks done before releasing', async () => {
  const box = new Outbox(db);
  let indexed = 0;
  let released = 0;
  let current = 200;
  const ports = {
    outbox: box,
    index: async (_workspaceId: string, _mailboxId: string, received: string) => { indexed++; assert.equal(received, id); return 'indexed' as const; },
    release: async () => {
      assert.equal((await box.get(id))?.state, 'done');
      if (++released === 1) throw new Error('sweeper unavailable');
    },
    now: () => current,
  };
  await deliver(id, { ...ports, index: async () => { throw new Error('DO unavailable'); } }, 'first');
  const pending = await box.get(id);
  assert.equal(pending?.state, 'pending');
  assert.equal(pending.attempts, 0);
  assert.equal(pending.retries, 1);
  assert.equal(released, 0);
  current = pending.nextAttemptAt;
  await assert.rejects(deliver(id, ports, 'retry'), /sweeper unavailable/);
  assert.equal((await box.get(id))?.state, 'done');
  await deliver(id, ports, 'retry');
  assert.equal(indexed, 1);
  assert.equal(released, 2);
});

test('the indexed mailbox cursor replays a later acknowledgement at the same wall-clock timestamp', async () => {
  const outbox = new Outbox(db);
  const first = '01KBN8ZJ7G0000000000000002';
  const later = '01KBN8ZJ7G0000000000000003';
  for (const deliveryId of [first, later]) await outbox.insert({ id: deliveryId, workspaceId: 'workspace', mailboxId: 'cursor',
    envelopeFrom: 'sender@example.test', envelopeTo: 'cursor@example.test', rawKey, authResults: null, createdAt: 100 });
  const firstClaim = await outbox.claim(first, 200, 'first');
  assert.ok(firstClaim);
  assert.ok(await outbox.complete(first, firstClaim.lease, 200, 'first'));
  const before = await outbox.deliveryCursor('workspace', 'cursor');
  assert.equal(before, 200);
  const laterClaim = await outbox.claim(later, 200, 'later');
  assert.ok(laterClaim);
  assert.ok(await outbox.complete(later, laterClaim.lease, 200, 'later'));
  assert.deepEqual(await outbox.replayPage('workspace', 'cursor', before), [
    { id: later, rawKey, createdAt: 100, doneAt: before + 1, authResults: null, source: 'inbound', kind: 'deliver', fileMessageId: null, fileFolderRev: null },
  ]);
  assert.deepEqual(await outbox.replayPage('other', 'cursor', before), []);
});

test('DLQ records its redacted alert obligation in D1 before acknowledging, without posting', async () => {
  const calls: unknown[] = [];
  let acks = 0;
  let retries = 0;
  const batch = { queue: 'dlq', messages: [{ id: 'queue-message-1', body: { envelopeFrom: 'private@example.test' },
    ack: () => { acks++; }, retry: () => { retries++; } }] } as unknown as MessageBatch<unknown>;
  const env = {
    MAIL_BACKEND_ENABLED: 'on', DIRECTORY: db, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    ALERTS: { fetch: async (url: string, init: RequestInit) => {
      calls.push([new URL(url).pathname, init.method]);
      return new Response(null, { status: 204 });
    } },
  } as Env;
  await handleQueue(batch, env);
  assert.deepEqual([acks, retries], [1, 0]);
  assert.deepEqual(calls, []);
  const row = await db.prepare("SELECT key, source, sent_at AS sentAt FROM mail_alerts WHERE key LIKE 'delivery_dlq:%'").first();
  assert.deepEqual(row, { key: 'delivery_dlq:invalid:queue-message-1', source: 'mail:delivery_dlq', sentAt: null });
});

test('DLQ emits a redacted signal even for malformed input', async () => {
  const events: unknown[] = [];
  await dlq(id, async event => { events.push(event); });
  await dlq({ envelopeFrom: 'private@example.test' }, async event => { events.push(event); });
  assert.deepEqual(events, [{ code: 'delivery_dlq', deliveryId: id }, { code: 'delivery_dlq' }]);
});
