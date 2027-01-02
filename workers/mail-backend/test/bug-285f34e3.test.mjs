import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrateDirectory, seedDirectory } from './fixtures/directory-db.ts';
import { MAILBOX_SCHEMA } from '../src/mailbox-schema.ts';

// Node needs the Workers base class and TypeScript parameter properties. The
// plain-text fixture never generates IDs, parses HTML or enables Rust.
const shims = {
  'cloudflare:workers': 'export class WorkerEntrypoint { constructor(env) { this.env = env } }',
  'ulid': 'export function ulid() { throw Error("unexpected ID generation") }',
  'htmlparser2': 'export class Parser { constructor() { throw Error("unexpected HTML") } }',
};
const hooks = registerHooks({
  load(url, context, next) {
    const file = next(url, context);
    if (!url.endsWith('.ts')) return file;
    return { format: 'module', source: stripTypeScriptTypes(file.source.toString(), { mode: 'transform' }) };
  },
  resolve(name, context, next) {
    const source = name.endsWith('.wasm') ? 'export default undefined' : shims[name];
    if (source) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    return next(name, context);
  },
});
const { handleMailApi } = await import('../../../apps/web/src/lib/server/mail-api.ts');
const { MailboxApi } = await import('../src/mailbox-api.ts');
const { ContentLookup } = await import('../src/content-lookup.ts');
const { contentRecord, threadChanges } = await import('../src/mailbox-api-messages.ts');
const { handleScheduled } = await import('../src/worker.ts');
const { ContentMint, serveContent } = await import('../../mail-content/src/entry.ts');
const { parseMail: referenceParseMail } = await import('./fixtures/parse-mail-reference.ts');
hooks.deregister();

function directory(db) {
  function prepare(query, values = []) {
    return {
      bind: (...args) => prepare(query, args),
      async first(column) {
        const row = db.prepare(query).get(...values);
        return (column ? row?.[column] : row) ?? null;
      },
      async all() { return { results: db.prepare(query).all(...values) }; },
      async run() { return { meta: db.prepare(query).run(...values) }; },
    };
  }
  return {
    prepare,
    withSession() { return this; },
    async batch(statements) { for (const statement of statements) await statement.run(); },
  };
}

async function seedTrashMessage(db) {
  db.exec(MAILBOX_SCHEMA);
  const sql = { exec: (query, ...values) => ({ toArray: () => db.prepare(query).all(...values) }) };

  // The earlier index accepted this folded address. Its truncated preview
  // lets the reader request "Show full message" on the stored copy.
  const raw = new TextEncoder().encode('From: sender@example.test\r\nTo: ' + 'name '.repeat(120) +
    '\r\n ' + 'name '.repeat(120) + 'a@example.test\r\n\r\n' + 'Long message.\r\n'.repeat(5000));
  const rawKey = 'raw/' + hash('sha256', raw) + '/01KBN8ZJ7G0000000000000000';
  const mail = await referenceParseMail(raw, rawKey, true);
  assert.equal(mail.display.textTruncated, true);
  const received = Date.UTC(2026, 0, 1);
  db.prepare(`INSERT INTO messages (id, raw_key, size, sender, recipients, cc, subject, snippet, thread_id,
    flags, internal_date, dedupe_key) VALUES ('m', ?, ?, ?, ?, '', '', ?, 't', 0, ?, ?)`)
    .run(rawKey, mail.size, mail.sender, mail.to, mail.snippet, received, mail.dedupeKey ?? 'delivery/m');
  db.prepare("INSERT INTO mailbox_api_display VALUES ('m', ?, NULL)").run(JSON.stringify(mail.display));
  const [move] = threadChanges(sql, { ids: ['t'], set: { folder: 'trash' } }, received);
  db.prepare("UPDATE messages SET flags = ? WHERE id = 'm'").run(move.flags);
  db.prepare("INSERT INTO mailbox_api_expiry VALUES ('m', ?)").run(move.expiresAt);
  return { sql, raw, rawKey, expiresAt: move.expiresAt };
}

async function viewRefusedMessage(t, reportOffset) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const DIRECTORY = directory(db);
  await migrateDirectory(DIRECTORY);
  await seedDirectory(DIRECTORY, 'w', ['a']);
  const { sql, raw, rawKey, expiresAt } = await seedTrashMessage(db);
  let now = expiresAt - 1000;
  t.mock.method(Date, 'now', () => now);
  const origin = 'http://127.0.0.1:4178';
  const contentOrigin = 'http://localhost:4179';
  const allow = { limit: async () => ({ success: true }) };
  const env = {
    DIRECTORY, MAIL_BACKEND_ENABLED: 'on', MAIL_CONTENT_ENABLED: 'on',
    MAILBOX: { getByName: () => ({
      mailApi: (ws, mb, ...args) => new MailboxApi(null, sql, ws, mb, 'fixture', now).call(...args),
      contentRecord: async (ws, mb, msg) => contentRecord(sql, msg, now),
    }) },
    MAIL_LOCAL_API: 'on', MAIL_RATE_READS: allow, MAIL_RATE_WRITES: allow,
    MAIL_DEV_SESSION: { resolve: async () => ({ userId: 'user-a', workspaceId: 'w', credentialEpoch: 1, csrfToken: 'test' }) },
    MAIL_CONTENT_ORIGIN: contentOrigin, CONTENT_ORIGIN: contentOrigin, MAIL_APP_ORIGIN: origin, CONTENT_LOCAL_LOOPBACK: 'on',
    CONTENT_URL_KEYS: JSON.stringify({ current: 'test', keys: { test: Buffer.alloc(32, 7).toString('base64') } }),
    CONTENT_S3_ENDPOINT: 'https://objects.example', CONTENT_S3_ACCESS_KEY_ID: 'test', CONTENT_S3_SECRET_ACCESS_KEY: 'test',
    ACCOUNT_EPOCH: { credentialEpoch: async () => 1 },
  };
  env.MAIL_CONTENT = new ContentMint(env);
  const link = await handleMailApi(new Request(origin + '/api/v1/messages/m/body-url', {
    method: 'POST', headers: { origin, 'x-csrf-token': 'test', 'content-type': 'application/json' },
    body: JSON.stringify({ remoteImages: false }),
  }), env);
  assert.equal(link.status, 200);
  const { url } = await link.json();

  t.mock.method(globalThis, 'fetch', async request => {
    assert.equal(request.url, 'https://objects.example/mail-w/' + rawKey);
    return new Response(raw, { headers: { 'content-length': String(raw.length) } });
  });
  const errors = [];
  t.mock.method(console, 'error', message => errors.push(message));
  // Hold the service call in transit while waitUntil keeps it alive.
  const delivery = Promise.withResolvers();
  class DelayedLookup extends ContentLookup {
    async reportViewRefusal(...args) {
      await delivery.promise;
      return super.reportViewRefusal(...args);
    }
  }
  env.MAIL_LOOKUP = new DelayedLookup(env);
  now = expiresAt - 1;
  const pending = [];
  const response = await serveContent(new Request(url), env, { now: Date.now }, { waitUntil: p => pending.push(p) });
  assert.equal(response.status, 404);
  assert.equal(await response.text(), '');
  now = expiresAt + reportOffset;
  delivery.resolve();
  await Promise.all(pending);
  assert.deepEqual(errors.map(message => JSON.parse(message)), [{ code: 'mail_view_refused', reason: 'headers' }]);

  now = expiresAt + 60_000;
  const alerts = [];
  const outcome = await handleScheduled({}, {
    ...env, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    ALERTS: { async fetch(url, init) {
      const { source, key } = JSON.parse(init.body);
      alerts.push(`${source}:${key}`);
      return new Response(null, { status: 204 });
    } },
  });
  assert.equal(outcome, 'ok');
  return alerts;
}

const expected = ['mail:view_refused:headers:m'];

test('control: the operator receives one alert when the report arrives just before expiry', async t => {
  assert.deepEqual(await viewRefusedMessage(t, -1), expected);
});

test('bug 285f34e3: the operator still gets one alert if the message expires after the viewer refuses it', async t => {
  const actual = await viewRefusedMessage(t, 0);
  assert.deepEqual(actual, expected, "bug 285f34e3");
});
