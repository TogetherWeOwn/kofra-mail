import assert from 'node:assert/strict';
import test from 'node:test';
import { reportWebRequest } from './server/request-log.ts';
import { handleMailApi } from './server/mail-api.ts';
import type { MailObservation, MailObservationEnv } from '../../../../packages/mail-core/src/observability.ts';

test('the problem body, response header and reported outcome share a request ID', async (t) => {
  t.mock.method(Date, 'now', () => 123);
  const requestId = crypto.randomUUID();
  const request = new Request('https://mail.example.test/api/v1/admin/aliases/fixture%40example.test?token=fixture-token', {
    headers: { 'x-request-id': 'caller-value' },
  });
  const response = await handleMailApi(request, {}, requestId);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('x-request-id'), requestId);
  assert.equal((await response.json()).requestId, requestId);

  const entries: MailObservation[] = [];
  const jobs: Promise<unknown>[] = [];
  const env: MailObservationEnv = { MAIL_OBSERVABILITY: { async record(entry) { entries.push(entry); } } };
  reportWebRequest(env, task => jobs.push(task), '/api/v1/[...operation]', requestId, 120, response.status, 'a234567890abcded-CDG');
  reportWebRequest(env, task => jobs.push(task), '/fixture%40example.test', requestId, 119, 503, 'header-token');
  await Promise.all(jobs);
  assert.deepEqual(entries, [
    { source: 'kofra-mail-web', operation: 'api', status: 404, outcome: 'rejected', durationMs: 3, requestId, cfRay: 'a234567890abcded' },
    { source: 'kofra-mail-web', operation: 'unrouted', status: 503, outcome: 'failed', durationMs: 4, requestId },
  ]);
});

test('a disabled or unavailable collector has no effect on a response', async () => {
  const requestId = crypto.randomUUID();
  reportWebRequest({}, () => assert.fail('scheduled a disabled collector'), null, requestId, 0, 200, null);
  const jobs: Promise<unknown>[] = [];
  const env = { MAIL_OBSERVABILITY: { async record() { throw new Error('fixture credentials and URL'); } } };
  reportWebRequest(env, task => jobs.push(task), null, requestId, 0, 503, null);
  assert.equal(jobs.length, 1);
  await Promise.all(jobs);
});
