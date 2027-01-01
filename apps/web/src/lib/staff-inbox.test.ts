import assert from 'node:assert/strict';
import test from 'node:test';
import { mailboxContext } from '@riaklo/mail-contract';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { handleMailApi, handleStaffAttachment, type MailApiEnvironment } from './server/mail-api.ts';

test('only an assigned Access identity can read the shared inbox or download its attachments', async t => {
  const issuer = 'https://test-team.cloudflareaccess.com';
  const audience = 'a'.repeat(64);
  const subject = 'staff-subject';
  // Keep the 60-second fixture valid even if CI pauses between requests.
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1) });
  const now = Math.floor(Date.now() / 1000);
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = { ...await exportJWK(publicKey), kid: 'fixture-key', alg: 'RS256' };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, issuer + '/cdn-cgi/access/certs');
    return Response.json({ keys: [key] });
  });
  const token = (overrides = {}) => new SignJWT({
    iss: issuer, aud: [audience], sub: subject, email: 'staff@example.test', type: 'app',
    iat: now, nbf: now, exp: now + 60, ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: key.kid }).sign(privateKey);

  let assigned = true;
  let calls = 0;
  const operations: unknown[] = [];
  const namespace = {
    getByName(name: string) {
      assert.equal(name, '["fixture","staff-inbox"]');
      calls++;
      return {
        async mailApi(_ws: string, _mb: string, op: string, params: Record<string, string>) {
          operations.push([op, params]);
          if (op === 'getThread') {
            if (params.threadId !== 'valid-id_1') return { error: { code: 'not_found' as const } };
            return { body: { thread: { id: params.threadId }, messages: [] } };
          }
          return { body: { state: 'fixture-state' } };
        },
        async mailContent() {
          return { body: { stream: new Blob(['fixture']).stream(), name: 'example.txt', sizeBytes: 7 } };
        },
      };
    },
  };
  const env: MailApiEnvironment = {
    MAIL_STAFF_INBOX_ENABLED: 'on', MAIL_STAFF_WORKSPACE_ID: 'fixture', MAIL_STAFF_MAILBOX_ID: 'staff-inbox',
    MAIL_ACCESS_ISSUER: issuer, MAIL_ACCESS_AUDIENCE: audience,
    MAIL_RATE_WRITES: { limit: async () => ({ success: true }) },
    MAIL_RATE_READS: { limit: async () => ({ success: true }) },
    DIRECTORY: {
      prepare() { assert.fail('must read assignment from primary'); },
      withSession(consistency) {
        assert.equal(consistency, 'first-primary');
        return {
          prepare(sql) {
            assert.match(sql, /staff_mailbox_access/);
            return {
              bind(ws, mb, sub, email) {
                assert.equal(ws, 'fixture');
                assert.equal(mb, 'staff-inbox');
                return {
                  ...this,
                  async first<T>() {
                    if (assigned && sub === subject && email === 'staff@example.test') {
                      return { display_name: 'Staff member', id: 'staff-inbox', primary_address: 'staff-inbox@example.test' } as T;
                    }
                    return null;
                  },
                };
              },
              async first() { assert.fail('assignment parameters missing'); },
              async all<T>() { return { results: [] as T[] }; },
            };
          },
          async batch() { assert.fail('read must not write assignments'); },
        };
      },
      async batch() { assert.fail('read must not write assignments'); },
    },
    MAILBOX: {
      getByName() { assert.fail('must use EU jurisdiction'); },
      jurisdiction(region) { assert.equal(region, 'eu'); return namespace; },
    },
  };

  const request = (jwt?: string, path = '/api/v1/session') => new Request('https://mail.example.test' + path,
    jwt ? { headers: { 'cf-access-jwt-assertion': jwt } } : {});
  const valid = await token();
  const download = (jwt?: string) => handleStaffAttachment(request(jwt, '/api/staff/attachment?messageId=message&part=1'), env);
  for (const denied of [undefined, await token({ aud: ['b'.repeat(64)] }), await token({ exp: now - 1 }),
    await token({ sub: 'unassigned' }), await token({ email: 'someone-else@example.test' }), await token({ type: 'org' })]) {
    assert.equal((await handleMailApi(request(denied), env)).status, 401);
    assert.equal((await download(denied)).status, 401);
  }
  assert.equal(calls, 0);

  const session = await handleMailApi(request(valid), env);
  assert.equal(session.status, 200);
  const { features, csrfToken } = await session.json();
  assert.deepEqual(features, {
    drive: false, htmlContent: false, m3: false, draftUploads: false, fileLinks: false, staffInbox: true,
  });
  assert.equal((await handleMailApi(request(valid, '/drafts'), env)).status, 404);
  const attachment = await download(valid);
  assert.equal(attachment.status, 200);
  assert.equal(attachment.headers.get('cache-control'), 'no-store');
  assert.equal(attachment.headers.get('content-type'), 'application/octet-stream');
  assert.match(attachment.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.equal(await attachment.text(), 'fixture');
  assert.equal(calls, 2);

  const readThread = (threadId: string) => {
    const thread = request(valid, `/api/v1/thread?threadId=${threadId}&bound=1`);
    thread.headers.set('X-Mail-Context', mailboxContext(subject, 'fixture', 'staff-inbox'));
    return handleMailApi(thread, env);
  };
  const found = await readThread('valid-id_1');
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), { thread: { id: 'valid-id_1' }, messages: [] });
  assert.equal((await readThread('valid-id1')).status, 404);
  for (const method of ['PATCH', 'DELETE']) {
    const change = () => new Request(request(valid, '/api/v1/label?labelId=work'), {
      method, body: method === 'PATCH' ? JSON.stringify({ name: 'Work' }) : undefined,
    });
    assert.equal((await handleMailApi(change(), env)).status, 403);
    const write = change();
    write.headers.set('origin', 'https://mail.example.test');
    write.headers.set('x-csrf-token', csrfToken);
    write.headers.set('content-type', 'application/json');
    assert.equal((await handleMailApi(write, env)).status, method === 'PATCH' ? 200 : 204);
  }
  assert.deepEqual(operations, [
    ['getSession', {}],
    ['getThread', { threadId: 'valid-id_1' }], ['getThread', { threadId: 'valid-id1' }],
    ['renameLabel', { labelId: 'work' }], ['deleteLabel', { labelId: 'work' }],
  ]);
  assert.equal(calls, 6);

  const read = request(valid, '/api/v1/threads?q=floor&bound=1');
  read.headers.set('X-Mail-Context', mailboxContext(subject, 'fixture', 'staff-inbox'));
  const revoked = await handleMailApi(read, {
    ...env, MAIL_RATE_READS: { async limit() { assigned = false; return { success: true }; } },
  });
  assert.equal(revoked.status, 403);
  assert.equal(calls, 6);
  assert.equal(assigned, false);
  assert.equal((await handleMailApi(request(valid), env)).status, 401);
  assert.equal((await download(valid)).status, 401);
  assert.equal(calls, 6);
});
