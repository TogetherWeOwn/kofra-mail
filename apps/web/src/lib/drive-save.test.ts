import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { API_PREFIX, LIMITS, ROUTES } from '@riaklo/mail-contract';
import type { Operation } from '@riaklo/mail-contract';
import { testDatabase } from '../../../../packages/link-storage/test/d1.ts';
import { handleMailApi, type LocalPrincipal, type MailApiEnvironment } from './server/mail-api.ts';
import type { DriveBinding } from './server/drive-save.ts';

const origin = 'http://127.0.0.1:4178';
const member: LocalPrincipal = { userId: 'member-user', accountId: 'account-member', name: 'Member', workspaceId: 'workspace-a',
  role: 'member', authTime: Date.now(), credentialEpoch: 1, csrfToken: 'fixture-csrf' };
const owner: LocalPrincipal = { ...member, userId: 'owner-user', accountId: 'account-owner' };
const minute = 60_000;

function fixture(t: TestContext) {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const db = testDatabase();
  db.raw.exec("INSERT INTO mailboxes (id, workspace_id, user_id, primary_address) VALUES ('mailbox-a', 'workspace-a', 'member-user', 'member@example.com')");
  const attachments = new Map([['m1:1', 'agenda bytes'], ['m1:2', 'budget bytes']]);
  const files = new Map<string, { account: string; name: string; bytes: string }>();
  let fault: 'lose' | 'crash' | undefined;
  let crashed = false;
  const drive: DriveBinding = {
    async find(accountId, operationId) {
      const file = files.get(operationId);
      return file?.account === accountId ? { ok: true, value: { id: operationId, name: file.name } } : { ok: false, problem: 'missing' };
    },
    async save(accountId, operationId, name, bytes) {
      if (!files.has(operationId)) files.set(operationId, { account: accountId, name, bytes: new TextDecoder().decode(bytes) });
      const injected = fault;
      fault = undefined;
      if (injected === 'crash') crashed = true;
      if (injected) throw new Error('reply lost after Drive stored the file');
      return { ok: true, value: { id: operationId, name } };
    },
  };
  // A crash after Drive stored the file: no further write of this request reaches D1.
  const directory = new Proxy(db, { get(target, property) {
    if (property === 'prepare') return (sql: string) => {
      if (!crashed || sql.startsWith('SELECT')) return target.prepare(sql);
      const stopped = { bind: () => stopped, run: () => Promise.reject(new Error('the Worker stopped')) };
      return stopped;
    };
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const box = {
    async mailApi() { return { body: { state: 'fixture' } }; },
    async mailContent(_ws: string, _mb: string, messageId: string, part: number) {
      const text = attachments.get(`${messageId}:${part}`);
      if (text === undefined) return { error: { code: 'not_found' as const } };
      return { body: { stream: new Blob([text]).stream(), name: `part-${part}.txt`, sizeBytes: text.length } };
    },
  };
  const limiter = { async limit() { return { success: true }; } };
  let user = member;
  const env: MailApiEnvironment = {
    MAIL_LOCAL_API: 'on', MAIL_DEV_SESSION: { resolve: async () => user },
    MAIL_RATE_READS: limiter, MAIL_RATE_WRITES: limiter,
    DIRECTORY: directory, MAILBOX: { getByName: () => box as never }, DRIVE: drive,
  };
  async function call(op: Operation, params: Record<string, string> = {}, key?: string) {
    const { method, path } = ROUTES[op];
    const headers = new Headers({ origin, 'x-csrf-token': member.csrfToken });
    if (key) headers.set('idempotency-key', key);
    const url = `${origin}${API_PREFIX}${path.replace(/\{(\w+)\}/g, (_, name: string) => params[name])}`;
    const response = await handleMailApi(new Request(url, { method, headers }), env);
    crashed = false;
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined, replayed: response.headers.get('idempotency-replayed') };
  }
  const save = (part: string, key: string) => call('saveAttachmentToDrive', { messageId: 'm1', part }, key);
  return {
    env, files, save, call, attachments,
    as(next: LocalPrincipal) { user = next; },
    advance(ms: number) { clock += ms; },
    fail(next: 'lose' | 'crash') { fault = next; },
    ownerChange() { db.raw.exec("UPDATE mailboxes SET user_id = 'owner-user'"); },
  };
}

test('Drive save is offered only with a Drive binding and a core account', async (t) => {
  const f = fixture(t);
  assert.equal((await f.call('getSession')).body.features.drive, true);
  f.as({ ...member, accountId: undefined });
  assert.equal((await f.call('getSession')).body.features.drive, false);
  assert.equal((await f.save('1', 'k')).status, 501);
  f.as(member);
  delete f.env.DRIVE;
  assert.equal((await f.save('1', 'k')).status, 501);
  assert.equal((await f.call('importFromDrive', {}, 'k')).status, 501);
});

test('an attachment is saved once into the account user\'s Drive and a retry returns the first file', async (t) => {
  const f = fixture(t);
  const first = await f.save('1', 'save-1');
  assert.equal(first.status, 201);
  assert.equal(first.body.name, 'part-1.txt');
  assert.deepEqual([...f.files.values()], [{ account: 'account-member', name: 'part-1.txt', bytes: 'agenda bytes' }]);
  const again = await f.save('1', 'save-1');
  assert.deepEqual([again.status, again.body, again.replayed], [201, first.body, 'true']);
  assert.equal((await f.save('2', 'save-1')).body.code, 'idempotency_key_reused');
  const separate = await f.save('1', 'save-2');
  assert.notEqual(separate.body.driveFileId, first.body.driveFileId);
  assert.equal(f.files.size, 2);
  assert.equal((await f.save('9', 'save-3')).status, 404);
  assert.equal(f.files.size, 2);
});

test('a lost reply after Drive stored the file reconciles at once and pins the key', async (t) => {
  const f = fixture(t);
  f.fail('lose');
  assert.equal((await f.save('1', 'lost')).status, 503);
  assert.equal(f.files.size, 1);
  assert.equal((await f.save('2', 'lost')).body.code, 'idempotency_key_reused');
  f.attachments.clear();
  const recovered = await f.save('1', 'lost');
  assert.equal(recovered.status, 201, 'the retry asks Drive before reading the attachment again');
  assert.equal(recovered.body.name, 'part-1.txt');
  assert.equal(f.files.size, 1);
});

test('after a crash the key is busy for five minutes, then the retry reconciles without a second file', async (t) => {
  const f = fixture(t);
  f.fail('crash');
  assert.equal((await f.save('1', 'crash')).status, 503);
  assert.equal(f.files.size, 1);
  const busy = await f.save('1', 'crash');
  assert.deepEqual([busy.status, busy.body.code], [409, 'idempotency_in_progress']);
  f.advance(5 * minute);
  assert.equal((await f.save('2', 'crash')).body.code, 'idempotency_key_reused');
  const recovered = await f.save('1', 'crash');
  assert.equal(recovered.status, 201);
  assert.equal(f.files.size, 1);
  f.advance(LIMITS.idempotencyRetentionSeconds * 1000);
  assert.equal((await f.save('2', 'crash')).status, 201, 'the key is free again after the retention window');
});

test('a new mailbox owner saves into their own Drive, even with the previous owner\'s key', async (t) => {
  const f = fixture(t);
  const before = await f.save('1', 'shared-key');
  f.ownerChange();
  f.as(owner);
  const theirs = await f.save('1', 'shared-key');
  assert.equal(theirs.status, 201);
  assert.equal(theirs.replayed, null);
  assert.notEqual(theirs.body.driveFileId, before.body.driveFileId);
  assert.deepEqual([...f.files.values()].map(({ account }) => account), ['account-member', 'account-owner']);
});
