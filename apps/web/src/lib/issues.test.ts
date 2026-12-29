import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpMailService, ROUTES, type Session } from '@riaklo/mail-contract';
import { handleMailApi, handleStaffAttachment } from './server/mail-api.ts';
import { productionFetch } from './server/production-fetch.ts';

const marker = 'privateMarker';
const host = 'https://mail.example.test';
const env = { MAIL_STAFF_INBOX_ENABLED: 'on' };
const attachment = '/api/staff/attachment';
const ops = [
  ['GET', '/api/v1/session'], ['GET', '/api/v1/views'], ['GET', '/api/v1/threads?q=' + marker],
  ['GET', '/api/v1/thread?threadId=' + marker], ['POST', '/api/v1/threads/update'],
  ['GET', '/api/v1/labels'], ['POST', '/api/v1/labels'], ['PATCH', '/api/v1/label?labelId=' + marker],
  ['DELETE', '/api/v1/label?labelId=' + marker], ['GET', attachment + '?messageId=' + marker + '&part=1'],
];

test('a missing binding still fails on every staff operation, with a fixed Issues path and no reflected data', async () => {
  for (const [method, target] of ops) {
    const request = new Request(host + target, { method, headers: { 'cf-access-jwt-assertion': marker } });
    const path = new URL(request.url).pathname;
    const response = await productionFetch(request, () => path === attachment
      ? handleStaffAttachment(request, env) : handleMailApi(request, env));
    assert.equal(response.status, 503, method + ' ' + path);
    assert.doesNotMatch(path + await response.text(), /privateMarker/);
  }
});

test('only literal paths reach the framework, even for asset misses, aliases and local-only operations', async () => {
  for (const path of ['/', '/__data.json', '/__route.js', '/_app/routes/__route.js', ...ops.map(([, target]) => target)]) {
    const request = new Request(host + path, { headers: { cookie: marker } });
    await assert.rejects(productionFetch(request, async () => { throw new Error(marker, { cause: marker }); }), error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'mail_web_fetch_failed');
      assert.doesNotMatch(error.stack ?? '', /privateMarker/);
      assert.equal('cause' in error, false);
      return true;
    });
  }
  for (const path of [`/${marker}`, `/_app/immutable/${marker}`, `/api/staff/messages/${marker}/attachments/1`,
    '/api/v1/threads/privateMarker%40example.test', '/api/v1/%74hreads', '/api/v1/threads/privateMarker/__data.json',
    ...Object.values(ROUTES).filter(route => route.path.includes('{')).map(route => '/api/v1' + route.path.replace(/\{\w+\}/g, marker))]) {
    const response = await productionFetch(new Request(host + path), async () => assert.fail(path));
    assert.equal(response.status, 404);
  }
});

test('the staff client puts thread and label IDs in the query and retains CSRF and mailbox binding', async () => {
  const calls: string[] = [];
  let session: Session | undefined;
  const api = createHttpMailService({
    expectedMailbox: () => session,
    fetch: async (target, init) => {
      const url = new URL(String(target), host);
      if (url.pathname === '/api/v1/session') return Response.json({
        csrfToken: 'test', features: { staffInbox: true }, mailbox: { id: 'm' }, workspace: { id: 'w' }, user: { id: 'u' },
      });
      const headers = new Headers(init?.headers);
      if (init?.method === 'GET') {
        assert.ok(headers.has('x-mail-context'));
        assert.equal(url.searchParams.get('bound'), '1');
      } else assert.equal(headers.get('x-csrf-token'), 'test');
      assert.equal(url.searchParams.get(init?.method === 'GET' ? 'threadId' : 'labelId'), marker);
      calls.push(init?.method + ' ' + url.pathname);
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({});
    },
  });
  session = await api.getSession();
  await api.getThread(marker);
  await api.renameLabel(marker, { name: marker });
  await api.deleteLabel(marker);
  assert.deepEqual(calls, ['GET /api/v1/thread', 'PATCH /api/v1/label', 'DELETE /api/v1/label']);
});
