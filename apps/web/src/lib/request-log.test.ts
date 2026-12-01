import assert from 'node:assert/strict';
import test from 'node:test';
import { logRequestError, logRequestOutcome } from './server/request-log.ts';

test('omits token queries, presigned URLs and request paths from output', (t) => {
  const route = { id: '/api/v1/[...operation]' } as const;
  const request = new Request('https://mail.example.test/api/v1/admin/aliases/fixture%40example.test?token=fixture-token&key=fixture-key&code=fixture-code');
  const signed = new URL('https://storage.example.test/private-object?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=fixture-credential&X-Amz-Signature=fixture-signature&X-Amz-Security-Token=fixture-session');
  const event = { url: new URL(request.url), route };
  const info = t.mock.method(console, 'info', () => {});
  const error = t.mock.method(console, 'error', () => {});

  logRequestOutcome(event, 200);
  logRequestOutcome({ url: new URL(signed), route: { id: null } }, 503);
  const failure = { event, kind: 'unknown' as const, error: new Error(`Storage failed: ${signed}`) };
  logRequestError(failure);

  assert.deepEqual(info.mock.calls.map(({ arguments: args }) => args), [
    [{ code: 'mail_web_request', path: route.id, query: '[redacted]', status: 200 }],
  ]);
  assert.deepEqual(error.mock.calls.map(({ arguments: args }) => args), [
    [{ code: 'mail_web_request', path: null, query: '[redacted]', status: 503 }],
    [{ code: 'mail_web_error', path: route.id, query: '[redacted]', kind: 'unknown' }],
  ]);
});
