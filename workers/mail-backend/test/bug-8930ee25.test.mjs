import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as mfLib from 'miniflare';
import { MAX_ATTEMPTS, Outbox } from '../src/outbox.ts';
import { migrateDirectory, seedDirectory } from './fixtures/directory-db.ts';

// The offline checkout lacks ulid. Queue and scheduled jobs use existing IDs.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'ulid') {
      return { shortCircuit: true, url: 'data:text/javascript,export function ulid(){throw Error("unexpected ID generation")}' };
    }
    return next(specifier, context);
  },
});
const { default: worker } = await import('../src/worker.ts').finally(() => hook.deregister());

const a = '01KBN8ZJ7G000000000000000A';
const b = '01KBN8ZJ7G000000000000000B';
const expected = [a, b, `${a}:1`];

async function failureAlerts(t, delayFirstAck) {
  const options = { modules: true, script: 'export default {};', d1Databases: ['DIRECTORY'] };
  const mf = new mfLib.Miniflare(mfLib.convertV4MiniflareOptions?.(options) ?? options);
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DIRECTORY');
  await migrateDirectory(db);
  await seedDirectory(db, 'workspace', ['box']);
  const outbox = new Outbox(db);
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);

  const accepted = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const posts = [];
  const queue = [];
  const env = {
    MAIL_BACKEND_ENABLED: 'on', DIRECTORY: db, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    DELIVER: { async send(id) { queue.push(id); } },
    MAILBOX: { getByName: () => ({ deliver: async () => 'rejected' }) },
    ALERTS: { async fetch(url, init) {
      const { source, key } = JSON.parse(init.body);
      const token = new Headers(init.headers).get('idempotency-key');
      posts.push({ url, method: init.method, source, key, token });
      if (posts.length === 1) {
        accepted.resolve();
        if (delayFirstAck) await ack.promise;
      }
      return new Response(null, { status: 204 });
    } },
  };
  const cron = () => worker.scheduled({ scheduledTime: now }, env);

  async function exhaust(id) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      now = (await outbox.get(id)).nextAttemptAt;
      await cron();
      assert.deepEqual(queue.splice(0), [id]);
      const message = { id: `${id}-${now}`, body: id, ack() {}, retry: () => assert.fail('queue retry') };
      await worker.queue({ queue: 'deliver', messages: [message] }, env);
    }
    assert.equal((await outbox.get(id)).state, 'failed');
    now += 60_000;
  }

  async function failNew(id) {
    await outbox.insert({
      id, workspaceId: 'workspace', mailboxId: 'box', envelopeFrom: 'sender@example.test',
      envelopeTo: 'box@example.test', rawKey: `raw/${'a'.repeat(64)}/${id}`, authResults: null, createdAt: now,
    });
    await exhaust(id);
  }

  await failNew(a);
  const first = cron();
  try {
    await Promise.race([first, accepted.promise]);
    assert.deepEqual(posts.map(post => post.key), [a]);
    if (!delayFirstAck) await first;
    now += 60_000;
    await cron();
  } finally {
    ack.resolve();
    await first;
  }

  now += 60_000;
  await failNew(b);
  await cron();
  now += 60_000;
  assert.equal(await outbox.redrive(a, now), true);
  await exhaust(a);
  await cron();

  // The receiver in reconcile.test.ts counts each unkeyed POST separately.
  const occurrences = new Map();
  for (const { url, method, source, key, token } of posts) {
    assert.equal(new URL(url).pathname, '/v1/alert');
    assert.equal(method, 'POST');
    assert.equal(source, 'mail:delivery_failed');
    occurrences.set(token ?? Symbol(), key);
  }
  return [...occurrences.values()];
}

test('prompt acknowledgement counts each failed delivery and its redrive once', async t => {
  assert.deepEqual(await failureAlerts(t, false), expected);
});

test('bug 8930ee25: the receiver counts each failure once even when the acknowledgement arrives late', async t => {
  const actual = await failureAlerts(t, true);
  assert.deepEqual(actual, expected, "bug 8930ee25");
});
