import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { deliver, type AlertEvent, type MailboxOutcome } from '../src/deliver.ts';
import type { HandoffStuckAlert } from '../src/internal-handoff.ts';
import type { LinkReportedAlert, ViewRefusedAlert } from '../src/mail-alerts.ts';
import { MailAlerts } from '../src/mail-alerts.ts';
import { dailySendAlertKey, SEND_ALERT_DAY_MS, SUPPRESSION_DIGEST } from '../src/send-alert-events.ts';
import { mailAlert } from '../src/alerts.ts';
import { LEASE_MS, Outbox, RECONCILE_PAGE } from '../src/outbox.ts';
import { reconcile, RETENTION_MS } from '../src/reconcile.ts';
import { handleScheduled, type Env } from '../src/worker.ts';
import { migrateDirectory, seedDirectory } from './fixtures/directory-db.ts';

const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: ['OUTBOX'] });
let db: D1Database;
let outbox: Outbox;
const id = (n: number) => `01KBN8ZJ7G${n.toString().padStart(16, '0')}`;
before(async () => {
  db = await mf.getD1Database('OUTBOX') as unknown as D1Database;
  await migrateDirectory(db);
  await seedDirectory(db, 'workspace', ['mailbox']);
  outbox = new Outbox(db);
});
beforeEach(async () => { await db.batch([db.prepare('DELETE FROM deliveries'), db.prepare('DELETE FROM mail_alerts')]); });
after(() => mf.dispose());

async function insert(n: number, createdAt = 100) {
  await outbox.insert({ id: id(n), workspaceId: 'workspace', envelopeFrom: 'sender@example.test', envelopeTo: 'box@example.test',
    mailboxId: 'mailbox', rawKey: `raw/${'a'.repeat(64)}`, authResults: null, createdAt });
}

const SWEEPER = { getByName: () => ({ confirm: async () => ['held'] }) };

function ports(now: number) {
  const alerts: (AlertEvent | HandoffStuckAlert | LinkReportedAlert | ViewRefusedAlert)[] = [];
  const queued: string[] = [];
  return { alerts, queued, outbox, now: () => now,
    retain: async () => {},
    send: async (deliveryId: string) => { queued.push(deliveryId); },
    alert: async (event: AlertEvent | HandoffStuckAlert | LinkReportedAlert | ViewRefusedAlert) => { alerts.push(event); },
    index: async (): Promise<MailboxOutcome> => 'indexed', release: async () => {},
  };
}

test('cron reads an indexed page bounded even when every row is due', async () => {
  for (let n = 0; n <= RECONCILE_PAGE; n++) await insert(n);
  const plans: string[] = [];
  const tracing = new Outbox({
    ...db,
    withSession: () => ({ prepare: (query: string) => { plans.push(query); return db.prepare(query); } }),
  } as unknown as D1Database);
  const due = await tracing.due(100);
  assert.equal(due.length, RECONCILE_PAGE);
  const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${plans[0]}`).bind(100, RECONCILE_PAGE).all<{ detail: string }>();
  assert.ok(results.some(row => /SEARCH .*deliveries_due/.test(row.detail)), JSON.stringify(results));
  assert.ok(!results.some(row => /SCAN|TEMP B-TREE/.test(row.detail)), JSON.stringify(results));
  const p = ports(100);
  await reconcile(p);
  assert.equal(p.queued.length, RECONCILE_PAGE);
  assert.equal((await outbox.get(id(RECONCILE_PAGE)))?.attempts, 0);
});

test('mailbox cursor and replay range use the workspace and mailbox index', async () => {
  const queries: string[] = [];
  const tracing = new Outbox({ withSession: () => ({ prepare: (query: string) => {
    queries.push(query);
    return db.prepare(query);
  } }) } as unknown as D1Database);
  await tracing.deliveryCursor('workspace', 'mailbox');
  await tracing.replayPage('workspace', 'mailbox', 0);
  for (const [i, query] of queries.entries()) {
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${query}`)
      .bind(...['workspace', 'mailbox', ...(i ? [0] : [])]).all<{ detail: string }>();
    const indexed = results.find(row => /SEARCH .*deliveries_mailbox_done/.test(row.detail));
    assert.ok(indexed, JSON.stringify(results));
    if (i === 1) assert.match(indexed.detail, /done_at\s*>\s*\?/);
    assert.ok(!results.some(row => /SCAN|TEMP B-TREE/.test(row.detail)), JSON.stringify(results));
  }
});

test('missing initial queue send is recovered; duplicate queue copies do not spend attempts', async () => {
  await insert(1);
  const p = ports(100);
  await reconcile(p);
  assert.deepEqual(p.queued, [id(1)]);
  const ack = Promise.withResolvers<void>();
  const indexing = Promise.withResolvers<void>();
  let calls = 0;
  let releases = 0;
  p.index = async () => { calls++; indexing.resolve(); await ack.promise; return 'indexed'; };
  p.release = async () => { assert.equal((await outbox.get(id(1)))?.state, 'done'); releases++; };
  const running = deliver(id(1), p, 'first');
  try {
    await Promise.race([indexing.promise, running]);
    const claimed = await outbox.get(id(1));
    assert.equal(claimed?.state, 'pending');
    assert.equal(claimed.attempts, 0);
    assert.equal(claimed.lease, 1);
    await deliver(id(1), p, 'distinct-queue-copy');
    assert.equal(calls, 1);
    assert.deepEqual(await outbox.get(id(1)), claimed);
  } finally {
    ack.resolve();
    await running;
  }
  assert.equal(releases, 1);
});

test('a stale lease cannot complete after a newer reservation, even for the same owner', async () => {
  await insert(2);
  const first = await outbox.claim(id(2), 100, 'owner');
  assert.equal(first?.lease, 1);
  assert.equal(first.attempts, 0);
  const p = ports(first.nextAttemptAt);
  await reconcile(p);
  assert.deepEqual(p.queued, [id(2)]);
  const current = await outbox.claim(id(2), first.nextAttemptAt, 'owner');
  assert.equal(current?.lease, 2);
  assert.equal(current.attempts, 0);
  assert.equal(await outbox.complete(id(2), first.lease, first.nextAttemptAt, 'owner'), false);
  assert.equal(await outbox.complete(id(2), current.lease, first.nextAttemptAt, 'distinct-owner'), false);
  assert.equal(await outbox.complete(id(2), current.lease, first.nextAttemptAt, 'owner'), true);
});

test('the eighth rejected message is terminal and alerted; failed raw holders are retained', async () => {
  await insert(3);
  let now = 100;
  for (let attempt = 1; attempt <= 8; attempt++) {
    const p = ports(now);
    p.index = async () => 'rejected';
    p.release = async () => { assert.fail('failed delivery released'); };
    await deliver(id(3), p, 'poison');
    const row = await outbox.get(id(3));
    assert.equal(row?.attempts, attempt);
    assert.equal(row.retries, 0);
    if (attempt < 8) {
      assert.equal(row.state, 'pending');
      assert.equal(row.nextAttemptAt - now, Math.min(30, 2 ** (attempt - 1)) * 60_000);
      now = row.nextAttemptAt;
    }
  }
  assert.equal((await outbox.get(id(3)))?.state, 'failed');
  assert.deepEqual((await db.prepare("SELECT key, source, sent_at AS sentAt FROM mail_alerts").all()).results,
    [{ key: `delivery_failed:${id(3)}`, source: 'mail:delivery_failed', sentAt: null }]);
  assert.deepEqual(await outbox.alertDue(), []);
  const p = ports(now);
  await reconcile(p);
  assert.deepEqual(p.queued, []);
});

test('the eighth rejection rolls back if its alert obligation cannot be written, and the delivery retries', async () => {
  await insert(10);
  await db.prepare('UPDATE deliveries SET attempts = 7 WHERE id = ?').bind(id(10)).run();
  const claim = await outbox.claim(id(10), 100, 'final-attempt');
  assert.ok(claim);
  await db.prepare("CREATE TRIGGER fixture_refuse_alert BEFORE INSERT ON mail_alerts BEGIN SELECT RAISE(ABORT, 'fixture refused alert'); END").run();
  try {
    await assert.rejects(outbox.reject(id(10), claim.lease, 'final-attempt', 100), /fixture refused alert/);
  } finally {
    await db.prepare('DROP TRIGGER fixture_refuse_alert').run();
  }
  const kept = await outbox.get(id(10));
  assert.deepEqual([kept?.state, kept?.attempts], ['pending', 7], 'the transition must roll back with the alert write');
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, []);
  await outbox.reject(id(10), claim.lease, 'final-attempt', 100);
  assert.deepEqual([(await outbox.get(id(10)))?.state, (await outbox.get(id(10)))?.attempts], ['failed', 8]);
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, [{ key: `delivery_failed:${id(10)}` }]);
});

const fiveDays = 5 * 24 * 60 * 60 * 1000;
const resetMailbox = async (): Promise<never> => {
  throw Object.assign(new Error('Mailbox reset'), { durableObjectReset: true });
};
const resetSince = (n: number) => db.prepare('SELECT reset_since FROM deliveries WHERE id = ?').bind(id(n)).first<number>('reset_since');

test('repeated inbound mailbox resets expire at five days without spending processing attempts', async () => {
  const deadline = fiveDays + 100;
  await insert(11);
  await db.prepare('UPDATE deliveries SET attempts = 2 WHERE id = ?').bind(id(11)).run();
  const p = { ...ports(100), index: resetMailbox, release: async () => assert.fail('failed delivery released') };
  await deliver(id(11), p, 'first-reset');
  assert.equal(await resetSince(11), 100);
  const cron = ports(deadline - 1);
  await reconcile(cron);
  assert.deepEqual(cron.queued, [id(11)]);
  p.now = () => deadline - 1;
  await deliver(id(11), p, 'reset-before-deadline');
  const pending = await outbox.get(id(11));
  assert.deepEqual([pending?.state, pending?.attempts, pending?.retries], ['pending', 2, 2]);
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, []);

  await db.prepare('UPDATE deliveries SET next_attempt_at = ? WHERE id = ?').bind(deadline, id(11)).run();
  p.now = () => deadline;
  await deliver(id(11), p, 'reset-at-deadline');
  const failed = await outbox.get(id(11));
  assert.deepEqual([failed?.state, failed?.attempts, failed?.rawKey], ['failed', 2, pending?.rawKey]);
  await deliver(id(11), { ...p, index: async () => assert.fail('failed delivery retried') }, 'duplicate');
  assert.deepEqual((await db.prepare('SELECT key, source FROM mail_alerts').all()).results,
    [{ key: `delivery_failed:${id(11)}`, source: 'mail:delivery_failed' }]);

  assert.equal(await outbox.redrive(id(11), deadline), true);
  assert.equal(await resetSince(11), null);
  await deliver(id(11), p, 'redrive-reset');
  assert.equal((await outbox.get(id(11)))?.state, 'pending');
  assert.equal(await resetSince(11), deadline);
  p.now = () => deadline + fiveDays;
  await deliver(id(11), p, 'redrive-expiry');
  assert.equal((await outbox.get(id(11)))?.state, 'failed');
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts ORDER BY key').all()).results,
    [{ key: `delivery_failed:${id(11)}` }, { key: `delivery_failed:${id(11)}:1` }]);
});

test('the cutoff leaves initial, internal and ordinary transient failures pending and permits late success', async () => {
  const now = fiveDays + 101;
  for (const n of [12, 13, 14, 15, 16]) await insert(n);
  await reconcile(ports(now));
  await db.prepare("UPDATE deliveries SET source = 'internal' WHERE id = ?").bind(id(13)).run();
  await deliver(id(12), { ...ports(now), index: resetMailbox }, 'initial');
  await deliver(id(13), { ...ports(now), index: resetMailbox }, 'internal');
  await deliver(id(14), { ...ports(now), index: async () => { throw new Error('Object storage unavailable'); } }, 'outage');
  await deliver(id(15), { ...ports(now), index: async () => 'deferred' }, 'not-ready');
  await deliver(id(16), ports(now), 'late-success');
  for (const n of [12, 13, 14, 15]) {
    const row = await outbox.get(id(n));
    assert.deepEqual([row?.state, row?.attempts], ['pending', 0]);
    assert.ok(row && row.nextAttemptAt > now);
  }
  assert.equal(await resetSince(12), now);
  assert.equal(await resetSince(13), null);
  assert.equal((await outbox.get(id(16)))?.state, 'done');
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, []);
});

test('an ordinary failure or an unreported lease breaks the run of mailbox resets', async () => {
  await insert(18);
  await insert(19);
  const first = { ...ports(100), index: resetMailbox };
  await deliver(id(18), first, 'first-reset');
  await deliver(id(19), first, 'first-reset');
  const now = 100 + fiveDays;
  const transient = { ...ports(now), index: async () => { throw new Error('Object storage unavailable'); } };
  await deliver(id(18), transient, 'storage-unavailable');
  assert.equal(await resetSince(18), null);

  const interrupted = await outbox.claim(id(19), now, 'stopped-mid-claim');
  assert.ok(interrupted);
  await reconcile(ports(interrupted.nextAttemptAt));
  assert.equal(await resetSince(19), null);

  const retry = { ...first, now: () => now + 2 * LEASE_MS };
  for (const n of [18, 19]) {
    await deliver(id(n), retry, 'fresh-reset');
    assert.equal((await outbox.get(id(n)))?.state, 'pending');
    assert.equal(await resetSince(n), retry.now());
  }
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, []);
});

test('a queued retry arriving after its reservation expired must start a fresh reset window', async () => {
  await insert(20);
  await deliver(id(20), { ...ports(100), index: resetMailbox }, 'first-reset');
  const firstRetry = await outbox.get(id(20));
  assert.ok(firstRetry);
  const cron = ports(firstRetry.nextAttemptAt);
  await reconcile(cron);
  assert.deepEqual(cron.queued, [id(20)]);
  const reserved = await outbox.get(id(20));
  assert.ok(reserved && reserved.nextAttemptAt < fiveDays + 100);

  const now = fiveDays + 100;
  await deliver(id(20), { ...ports(now), index: resetMailbox }, 'delayed-queue-copy');
  assert.equal((await outbox.get(id(20)))?.state, 'pending');
  assert.equal(await resetSince(20), now);
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, []);
});

test('expiry is fenced by lease and recovery epoch, and rolls back if its alert write fails', async () => {
  const now = fiveDays + 100;
  await insert(17);
  await deliver(id(17), { ...ports(100), index: resetMailbox }, 'first-reset');
  const stale = await outbox.claim(id(17), now, 'stale-owner');
  assert.ok(stale);
  const claimAt = stale.nextAttemptAt;
  const current = await outbox.claim(id(17), claimAt, 'old-epoch');
  assert.ok(current);
  assert.equal(await resetSince(17), null, 'taking over an unreported lease clears the window');
  await outbox.deferReset(id(17), stale.lease, 'stale-owner', claimAt);
  await outbox.bumpRecoveryEpoch('workspace', 'mailbox');
  await outbox.deferReset(id(17), current.lease, 'old-epoch', claimAt);
  assert.equal(await resetSince(17), null);
  assert.equal((await outbox.get(id(17)))?.state, 'pending');
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, []);

  const p = { ...ports(current.nextAttemptAt), index: resetMailbox };
  await deliver(id(17), p, 'new-epoch-reset');
  p.now = () => current.nextAttemptAt + fiveDays;
  await db.prepare("CREATE TRIGGER fixture_refuse_alert BEFORE INSERT ON mail_alerts BEGIN SELECT RAISE(ABORT, 'fixture refused alert'); END").run();
  try {
    await assert.rejects(deliver(id(17), p, 'current-owner'), /fixture refused alert/);
  } finally {
    await db.prepare('DROP TRIGGER fixture_refuse_alert').run();
  }
  assert.equal((await outbox.get(id(17)))?.state, 'pending');
  await deliver(id(17), p, 'current-owner');
  assert.equal((await outbox.get(id(17)))?.state, 'failed');
  assert.deepEqual((await db.prepare('SELECT key FROM mail_alerts').all()).results, [{ key: `delivery_failed:${id(17)}` }]);
});

test('a cron holding an older re-drive generation cannot stamp a later failure as alerted', async () => {
  await insert(9);
  await db.prepare("UPDATE deliveries SET state = 'failed', redrives = 1, alerted_at = NULL WHERE id = ?").bind(id(9)).run();
  await outbox.alerted(id(9), 0, 500);
  assert.equal((await db.prepare('SELECT alerted_at AS alertedAt FROM deliveries WHERE id = ?').bind(id(9)).first())?.alertedAt, null);
  await outbox.alerted(id(9), 1, 500);
  assert.equal((await db.prepare('SELECT alerted_at AS alertedAt FROM deliveries WHERE id = ?').bind(id(9)).first())?.alertedAt, 500);
});

test('an invalid send-alert environment does not stop inbound delivery reconciliation', async t => {
  await insert(8);
  await db.prepare(`INSERT INTO send_results (workspace_id, mailbox_id, send_id, fence_epoch, fence_attempt, kind, created_at, notify_after)
    VALUES ('workspace', 'mailbox', ?, 0, 1, 'accepted', 0, 0)`).bind(id(8)).run();
  t.after(() => db.prepare('DELETE FROM send_results WHERE send_id = ?').bind(id(8)).run());
  const queued: string[] = [];
  let sendBatches = 0;
  const env = { MAIL_BACKEND_ENABLED: 'on', MAIL_SEND_ENABLED: 'on', MAIL_ENVIRONMENT: 'invalid environment', DIRECTORY: db,
    DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq', DELIVER: { async send(id: string) { queued.push(id); } }, SWEEPER,
    SEND: { async sendBatch() { sendBatches++; } },
  } as unknown as Env;
  await handleScheduled({} as ScheduledController, env);
  assert.deepEqual(queued, [id(8)]);
  assert.equal(sendBatches, 0);
  assert.deepEqual(await db.prepare('SELECT notify_after FROM send_results WHERE send_id = ?').bind(id(8)).first(), { notify_after: 0 });
});

test('a second cron cannot take a daily send alert during the first reservation', async () => {
  const now = Date.now();
  const outbox = new MailAlerts(db);
  await outbox.recordSend('test', 'send_outage', now);
  const key = dailySendAlertKey('test', 'send_outage', now);
  assert.equal(await outbox.reserveSend(key, now), true);
  assert.equal(await outbox.reserveSend(key, now), false);
  assert.equal(await outbox.reserveSend(key, now + 59_999), false);
  assert.equal(await outbox.reserveSend(key, now + 60_000), true);
});

test('the UTC suppression digest reports a count once, with a stable count and key on retries', async () => {
  const mailAlerts = new MailAlerts(db);
  const first = `mailbox-a:${id(1)}:0`;
  await Promise.all([mailAlerts.recordSuppression('test', first), mailAlerts.recordSuppression('test', first)]);
  await mailAlerts.recordSuppression('test', `mailbox-b:${id(1)}:0`);
  await mailAlerts.recordSuppression('other', first);
  const { results: due } = await db.prepare(`SELECT fact.sent_at AS recorded, digest.created_at AS due FROM mail_alerts fact
    JOIN mail_alerts digest ON digest.key = fact.source WHERE fact.key LIKE 'send-suppression:%'`).all<{ recorded: number; due: number }>();
  assert.equal(due.length, 3);
  for (const row of due) assert.equal(row.due, (Math.floor(row.recorded / SEND_ALERT_DAY_MS) + 1) * SEND_ALERT_DAY_MS, 'due when its UTC day ends');
  // D1 refuses a day that its own clock has not finished, so move the facts to the day before D1 recorded them.
  const dayEnd = Math.floor(Math.min(...due.map(row => row.recorded)) / SEND_ALERT_DAY_MS) * SEND_ALERT_DAY_MS;
  const digest = dailySendAlertKey('test', SUPPRESSION_DIGEST, dayEnd - 1);
  await db.batch([
    db.prepare("UPDATE mail_alerts SET source = ?, sent_at = ? WHERE key LIKE 'send-suppression:test:%'").bind(digest, dayEnd - 1),
    db.prepare("UPDATE OR REPLACE mail_alerts SET key = ?, created_at = ? WHERE key LIKE 'send-event:test:send_suppressed:%'").bind(digest, dayEnd),
  ]);
  const tomorrow = dayEnd + 2 * SEND_ALERT_DAY_MS;
  assert.equal(await mailAlerts.reserveSend(digest, tomorrow, tomorrow), false, 'a day D1 has not finished cannot be reported');
  await mailAlerts.recordSuppression('test', first);
  const alerts: Record<string, unknown>[] = [];
  const sendAlert = mailAlert({ fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
    alerts.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: alerts.length === 1 ? 503 : 204 });
  } });
  await reconcile({ ...ports(dayEnd - 1), mailAlerts, sendAlert });
  assert.equal(alerts.length, 0, 'nothing is sent in the last millisecond of the day');
  for (const at of [dayEnd, dayEnd + 60_000, dayEnd + 120_000]) await reconcile({ ...ports(at), mailAlerts, sendAlert });
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts[0], alerts[1]);
  assert.deepEqual(alerts[0], { source: 'mail:send_suppressed', title: 'Outbound mail recipients suppressed',
    environment: 'test', time: dayEnd - SEND_ALERT_DAY_MS, count: 2, key: alerts[0].key });
  assert.match(String(alerts[0].key), /^[a-f0-9]{64}$/);
});

test('a malformed daily send alert cannot pin the bounded outbox page', async () => {
  const now = Date.now();
  const seen: string[] = [];
  for (let i = 0; i < 12; i++) await db.prepare(`INSERT INTO mail_alerts (key, source, created_at)
    VALUES (?, 'mail:unknown', ?)`).bind(`send-event:invalid:${i}`, now - 1).run();
  await db.prepare("INSERT INTO mail_alerts (key, source, created_at) VALUES (?, 'mail:delivery_dlq', ?)")
    .bind(`delivery_dlq:${id(8)}`, now).run();
  const env = {
    MAIL_BACKEND_ENABLED: 'on', DIRECTORY: db, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    ALERTS: { fetch: async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)).source);
      return new Response(null, { status: 204 });
    } },
  } as Env;
  await handleScheduled({} as ScheduledController, env);
  await handleScheduled({} as ScheduledController, env);
  assert.deepEqual(seen, ['mail:delivery_dlq']);
});

test('a view refusal sent again after a lost acknowledgement counts once at the receiver', async () => {
  await new MailAlerts(db).recordViewRefused('html_to_text', '01KBN8ZJ7G0000000000000000', Date.now() - 1);
  // The receiver counts one occurrence per idempotency key; a request without one is always new.
  const occurrences = new Set<string>();
  const keys: Array<string | null> = [];
  const env = {
    MAIL_BACKEND_ENABLED: 'on', DIRECTORY: db, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    ALERTS: { fetch: async (_url: string, init: RequestInit) => {
      const key = new Headers(init.headers).get('idempotency-key');
      const body = JSON.parse(String(init.body)) as { source: string; key: string };
      keys.push(key);
      occurrences.add(`${body.source}:${key ?? crypto.randomUUID()}`);
      if (keys.length === 1) throw new Error('connection reset');
      return new Response(null, { status: 204 });
    } },
  } as Env;
  await handleScheduled({} as ScheduledController, env);
  await handleScheduled({} as ScheduledController, env);
  assert.equal(keys.length, 2, 'sent, then sent again');
  assert.deepEqual([...occurrences], ['mail:view_refused:html_to_text:01KBN8ZJ7G0000000000000000'], 'occurrences counted');
  assert.deepEqual(keys, ['html_to_text:01KBN8ZJ7G0000000000000000', 'html_to_text:01KBN8ZJ7G0000000000000000']);
  assert.ok((await db.prepare("SELECT sent_at FROM mail_alerts WHERE key LIKE 'view_refused:%'").first<{ sent_at: number | null }>())?.sent_at);
});

test('a late cron leases deliveries at run time rather than its stale scheduled time', async () => {
  await insert(8);
  const now = Date.now();
  await db.prepare('UPDATE deliveries SET next_attempt_at = ? WHERE id = ?').bind(now - 60_000, id(8)).run();
  const queued: string[] = [];
  const env = {
    MAIL_BACKEND_ENABLED: 'on', DIRECTORY: db, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    DELIVER: { send: async (id: string) => { queued.push(id); } }, SWEEPER,
  } as unknown as Env;
  await handleScheduled({ scheduledTime: now - 3_600_000 } as ScheduledController, env);
  assert.deepEqual(queued, [id(8)]);
  assert.ok((await outbox.get(id(8)))!.nextAttemptAt > now);
});

test('scheduled terminal alerts persist until the bound service accepts the POST', async () => {
  await insert(8);
  await db.prepare("UPDATE deliveries SET state = 'failed' WHERE id = ?").bind(id(8)).run();
  const seen: unknown[] = [];
  const env = {
    MAIL_BACKEND_ENABLED: 'on', DIRECTORY: db, DELIVERY_QUEUE_NAME: 'deliver', DEAD_LETTER_QUEUE_NAME: 'dlq',
    ALERTS: { fetch: async (url: string, init: RequestInit) => {
      seen.push([new URL(url).pathname, init.method, JSON.parse(String(init.body))]);
      return new Response(null, { status: seen.length === 1 ? 503 : 202 });
    } },
  } as Env;
  const unsent = () => db.prepare("SELECT key FROM mail_alerts WHERE sent_at IS NULL AND key LIKE 'delivery_failed:%'").all();
  await handleScheduled({} as ScheduledController, env);
  assert.deepEqual(await outbox.alertDue(), []);
  assert.deepEqual((await unsent()).results, [{ key: `delivery_failed:${id(8)}` }]);
  await handleScheduled({} as ScheduledController, env);
  assert.deepEqual((await unsent()).results, []);
  await handleScheduled({} as ScheduledController, env);
  assert.deepEqual(seen, Array.from({ length: 2 }, () => ['/v1/alert', 'POST', {
    source: 'mail:delivery_failed', key: id(8), title: 'Mail delivery exhausted its retries',
  }]));
});

test('a broken queue moves the due row off the head with capped backoff and never fails it', async () => {
  await insert(4);
  let now = 100;
  for (let retry = 1; retry <= 10; retry++) {
    const p = ports(now);
    p.send = async deliveryId => { p.queued.push(deliveryId); throw new Error('queue unavailable'); };
    assert.deepEqual(await outbox.due(now), [{ id: id(4), workspaceId: 'workspace', rawKey: `raw/${'a'.repeat(64)}`,
      lease: retry - 1, retries: retry - 1, redrives: 0 }]);
    await reconcile(p);
    assert.deepEqual(p.queued, [id(4)]);
    assert.deepEqual(await outbox.due(now), []);
    const row = await outbox.get(id(4));
    assert.equal(row?.state, 'pending');
    assert.equal(row.attempts, 0);
    assert.equal(row.lease, retry);
    assert.equal(row.retries, retry);
    assert.equal(row.nextAttemptAt - now, Math.min(30, 2 ** (retry - 1)) * 60_000);
    assert.deepEqual(p.alerts, []);
    now = row.nextAttemptAt;
  }
});

test('claiming the final reservation late leaves a full processing window', async () => {
  await insert(6);
  await db.prepare('UPDATE deliveries SET attempts = 7 WHERE id = ?').bind(id(6)).run();
  await reconcile(ports(100));
  const reserved = await outbox.get(id(6));
  assert.equal(reserved?.attempts, 7);
  const claimAt = reserved.nextAttemptAt - 1;
  const claim = await outbox.claim(id(6), claimAt, 'last-queue-copy');
  assert.equal(claim?.attempts, 7);
  assert.equal(claim.lease, reserved.lease);
  assert.equal(claim.nextAttemptAt, claimAt + LEASE_MS);
  const early = ports(claim.nextAttemptAt - 1);
  await reconcile(early);
  assert.deepEqual(early.queued, []);
  assert.equal(await outbox.claim(id(6), early.now(), 'distinct-copy'), null);
  assert.equal(await outbox.complete(id(6), claim.lease, early.now(), 'last-queue-copy'), true);
});

test('a second copy of a queue message releases the hold when the first copy loses its completion answer', async () => {
  await insert(20);
  const p = ports(100);
  const claimed = Promise.withResolvers<void>();
  const first = deliver(id(20), {
    ...p,
    index: async () => { await claimed.promise; return 'indexed'; },
    outbox: {
      claim: outbox.claim.bind(outbox), get: outbox.get.bind(outbox),
      defer: outbox.defer.bind(outbox), deferReset: outbox.deferReset.bind(outbox), reject: outbox.reject.bind(outbox),
      complete: async (...args: Parameters<Outbox['complete']>) => { await outbox.complete(...args); throw new Error('Completion answer lost'); },
    },
  }, 'queue-id');
  let releases = 0;
  await deliver(id(20), {
    ...p,
    index: async () => { claimed.resolve(); await assert.rejects(first, /Completion answer lost/); return 'indexed'; },
    release: async () => { releases++; },
  }, 'queue-id');
  assert.equal(releases, 1);
});

test('the same queue message can resume an active lease after a D1 completion failure', async () => {
  await insert(7);
  await db.prepare('UPDATE deliveries SET attempts = 7 WHERE id = ?').bind(id(7)).run();
  const p = ports(100);
  let calls = 0;
  p.index = async () => { calls++; return 'indexed'; };
  let fail = true;
  const transient = {
    ...p,
    outbox: {
      claim: outbox.claim.bind(outbox), get: outbox.get.bind(outbox),
      defer: outbox.defer.bind(outbox), deferReset: outbox.deferReset.bind(outbox), reject: outbox.reject.bind(outbox),
      complete: async (...args: Parameters<Outbox['complete']>) => {
        if (fail) { fail = false; throw new Error('D1 completion unavailable'); }
        return outbox.complete(...args);
      },
    },
  };
  await assert.rejects(deliver(id(7), transient, 'original-queue-id'), /D1 completion unavailable/);
  const pending = await outbox.get(id(7));
  assert.equal(pending?.state, 'pending');
  await deliver(id(7), transient, 'independent-queue-id');
  assert.equal(calls, 1);
  assert.deepEqual(await outbox.get(id(7)), pending);
  await deliver(id(7), transient, 'original-queue-id');
  const done = await outbox.get(id(7));
  assert.equal(calls, 2);
  assert.equal(done?.state, 'done');
  assert.equal(done.attempts, 7);
  assert.equal(done.lease, pending.lease);
  assert.equal(done.nextAttemptAt, pending.nextAttemptAt);
});

test('completed rows are pruned only past retention and at or below a confirmed backup cursor, never by cron', async () => {
  await insert(5);
  await deliver(id(5), ports(200), 'complete');
  const doneAt = (await outbox.get(id(5)))!.doneAt!;
  await reconcile(ports(doneAt + RETENTION_MS));
  assert.equal((await outbox.get(id(5)))?.state, 'done');
  assert.equal(await outbox.pruneCovered('workspace', 'mailbox', doneAt - 1, doneAt), 0);
  assert.equal(await outbox.pruneCovered('workspace', 'mailbox', doneAt, doneAt - 1), 0);
  assert.equal((await outbox.get(id(5)))?.state, 'done');
  assert.equal(await outbox.pruneCovered('workspace', 'mailbox', doneAt, doneAt), 1);
  assert.equal(await outbox.get(id(5)), null);
});
