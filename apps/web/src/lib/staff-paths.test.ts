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
