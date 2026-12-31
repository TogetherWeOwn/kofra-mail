import assert from 'node:assert/strict';
import test from 'node:test';
import { handleMailApi, handleStaffAttachment } from './server/mail-api.ts';

const env = { MAIL_STAFF_INBOX_ENABLED: 'on' };
const marker = 'privateMarker';
const host = 'https://mail.example.test';

for (const [method, target] of [
  ['GET', '/api/v1/threads/privateMarker%40example.test'],
  ['GET', '/api/v1/threads/privateMarker'],
  ['PATCH', '/api/v1/labels/privateMarker'],
  ['DELETE', '/api/v1/labels/privateMarker'],
]) test(method + ' ' + target + ' cannot reach a binding failure', async () => {
  const request = new Request(host + target, { method });
  assert.equal((await handleMailApi(request, env)).status, 404);
});

test('legacy attachment paths cannot reach a binding failure', async () => {
  const request = new Request(host + '/api/staff/messages/privateMarker/attachments/1');
  // Also exercise the previous route's decoded arguments when run against main.
  const response = await Reflect.apply(handleStaffAttachment, undefined, [request, env, marker, '1']);
  assert.equal(response.status, 404);
});

test('staff thread reads reject malformed identifiers before resolving bindings', async () => {
  for (const [query, status, expectedReads] of [
    ['', 400, 0],
    ['threadId=', 400, 0],
    ['threadId=a&threadId=b', 400, 0],
    ['threadId=bad+id', 400, 0],
    ['threadId=' + 'a'.repeat(65), 400, 0],
    ['threadId=a', 503, 1],
    ['threadId=valid-id_1', 503, 1],
    ['threadId=' + 'a'.repeat(64), 503, 1],
  ] as const) {
    let reads = 0;
    const bindings = { ...env, get DIRECTORY() { reads++; return undefined; } };
    const request = new Request(host + '/api/v1/thread?' + query);
    assert.equal((await handleMailApi(request, bindings)).status, status, query);
    assert.equal(reads, expectedReads, query);
  }
});
