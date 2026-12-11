import assert from 'node:assert/strict';
import test from 'node:test';
import { observeMailInvocation, safeMailObservation, type MailObservation } from './observability.ts';

test('only allowlisted observation fields cross the collector boundary', () => {
  const event = { source: 'mail-backend', operation: 'email', requestId: crypto.randomUUID(), durationMs: 15, outcome: 'ok' };
  const marker = 'fixture@example.test';
  assert.deepEqual(safeMailObservation({ ...event,
    from: marker, to: marker, body: 'fixture body', path: '/private-object', authorization: 'secret',
    cfRay: marker, version: marker, status: 200, error: new Error(marker),
  }), event);
  for (const extra of [{ source: '__proto__' }, { operation: marker }, { operation: 'api' },
    { outcome: marker }, { requestId: marker }, { durationMs: Infinity }]) {
    assert.equal(safeMailObservation({ ...event, ...extra }), undefined);
  }
});

test('a failed invocation still fails while its observation contains only the failure category', async () => {
  const jobs: Promise<unknown>[] = [];
  const entries: MailObservation[] = [];
  const ctx = { waitUntil(task: Promise<unknown>) { jobs.push(task); } };
  const env = { MAIL_OBSERVABILITY: { async record(entry: MailObservation) { entries.push(entry); } } };
  const failure = new Error('fixture private content');
  await assert.rejects(observeMailInvocation(ctx, env, 'mail-send', 'send', async () => { throw failure; }), failure);
  await Promise.all(jobs);
  assert.equal(entries.length, 1);
  const { requestId, durationMs, ...categories } = entries[0]!;
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(categories, { source: 'mail-send', operation: 'send', outcome: 'failed' });
});

test('an unavailable collector has no effect on the invocation or its settlement', async () => {
  const jobs: Promise<unknown>[] = [];
  const ctx = { waitUntil(task: Promise<unknown>) { jobs.push(task); } };
  for (const record of [() => { throw new Error('collector down'); }, async () => { throw new Error('collector down'); }]) {
    await observeMailInvocation(ctx, { MAIL_OBSERVABILITY: { record } }, 'mail-send', 'send', async () => 'ok');
  }
  await Promise.all(jobs);
});
