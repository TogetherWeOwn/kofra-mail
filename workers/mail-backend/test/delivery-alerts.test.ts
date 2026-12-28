import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import { MailAlerts } from '../src/mail-alerts.ts';
import { handleScheduled, type Env } from '../src/worker.ts';
import { directorySetup, migrateDirectory, withDirectorySetup } from './fixtures/directory-db.ts';

test('the receiver counts stuck and failed alerts once per generation after lost acknowledgements', async t => {
  const mf = new Miniflare(withDirectorySetup({ modules: true, script: 'export default {};', d1Databases: ['DIRECTORY'] }));
  t.after(() => mf.dispose());
  await migrateDirectory(directorySetup(mf));
  const db = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  const alerts = new MailAlerts(db);
  const id = '01KBN8ZJ7G000000000000000A';
  await alerts.recordStuck(id, 0, 100);
  await alerts.recordFailed(id, 0, 200);
  await alerts.recordStuck(id, 1, 300);
  await alerts.recordFailed(id, 1, 400);

  const occurrences = new Map<string | symbol, string>();
  let posts = 0;
  const env = {
    MAIL_BACKEND_ENABLED: 'on', DIRECTORY: db, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    ALERTS: { async fetch(_url: string, init: RequestInit) {
      const { source, key } = JSON.parse(String(init.body));
      const token = new Headers(init.headers).get('idempotency-key');
      occurrences.set(token ?? Symbol(), `${source}:${key}`);
      if (++posts <= 4) throw new Error('acknowledgement lost');
      return new Response(null, { status: 204 });
    } },
  } as Env;
  await handleScheduled({} as ScheduledController, env);
  await handleScheduled({} as ScheduledController, env);
  assert.equal(posts, 8);
  assert.deepEqual([...occurrences.values()].sort(), [
    `mail:delivery_failed:${id}`, `mail:delivery_failed:${id}:1`,
    `mail:delivery_stuck:${id}`, `mail:delivery_stuck:${id}:1`,
  ]);
});
