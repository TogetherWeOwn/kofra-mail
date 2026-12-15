import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { API_PREFIX, LIMITS, ROUTES } from '@riaklo/mail-contract';
import type { Operation } from '@riaklo/mail-contract';
import { testDatabase } from '../../../../packages/link-storage/test/d1.ts';
import { handleMailApi, type LocalPrincipal, type MailApiEnvironment } from './server/mail-api.ts';
import type { DriveBinding } from './server/drive-save.ts';
import { DRIVE_SAVE_SWEEP_LIMIT, sweepDriveSaves } from '../../../../workers/mail-backend/src/drive-save-sweep.ts';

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
  const attachments = new Map([['m1:1', ['part-1.txt', 'agenda bytes']], ['m1:2', ['part-2.txt', 'budget bytes']],
    ['m2:1', ['part-1.txt', 'other agenda bytes']]]);
  // Like Drive: the entry id is not the operation id, a taken name gets " (2)", and only eligible accounts get answers.
  const files = new Map<string, { id: string; account: string; name: string; bytes: string }>();
  const eligible = new Set(['account-member', 'account-owner']);
  const problems: { find?: string; save?: string } = {};
  let fault: 'lose' | 'crash' | undefined;
  let crashed = false;
  const drive: DriveBinding = {
    async find(accountId, operationId) {
      const injected = problems.find;
      delete problems.find;
      if (injected) return { ok: false, problem: injected };
      if (!eligible.has(accountId)) return { ok: false, problem: 'unauthorized' };
      const file = files.get(operationId);
      return file?.account === accountId ? { ok: true, value: { id: file.id, name: file.name } } : { ok: false, problem: 'missing' };
    },
    async save(accountId, operationId, name, bytes) {
      const injected = problems.save;
      delete problems.save;
      if (injected) return { ok: false, problem: injected };
      if (!eligible.has(accountId)) return { ok: false, problem: 'unauthorized' };
      if (!files.has(operationId)) {
        const taken = new Set([...files.values()].filter((file) => file.account === accountId).map((file) => file.name));
        let free = name;
        for (let n = 2; taken.has(free); n++) free = name.replace(/(\.[^.]*)?$/, ` (${n})$1`);
        files.set(operationId, { id: `file-${files.size + 1}`, account: accountId, name: free, bytes: new TextDecoder().decode(bytes) });
      }
      const file = files.get(operationId)!;
      const lost = fault;
      fault = undefined;
      if (lost === 'crash') crashed = true;
      if (lost) throw new Error('reply lost after Drive stored the file');
      return { ok: true, value: { id: file.id, name: file.name } };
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
      const found = attachments.get(`${messageId}:${part}`);
      if (found === undefined) return { error: { code: 'not_found' as const } };
      const [name, text] = found;
      return { body: { stream: new Blob([text]).stream(), name, sizeBytes: text.length } };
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
    return { status: response.status, body: text ? JSON.parse(text) : undefined, replayed: response.headers.get('idempotency-replayed'),
      retryAfter: response.headers.get('retry-after') };
  }
  const save = (part: string, key: string, messageId = 'm1') => call('saveAttachmentToDrive', { messageId, part }, key);
  return {
    db, env, files, save, call, attachments, eligible, problems,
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
  assert.deepEqual([...f.files.values()], [{ id: 'file-1', account: 'account-member', name: 'part-1.txt', bytes: 'agenda bytes' }]);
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

test('two messages with the same attachment name each get their own file, and each retry returns its own', async (t) => {
  const f = fixture(t);
  const first = await f.save('1', 'first-message');
  f.fail('lose');
  assert.equal((await f.save('1', 'second-message', 'm2')).status, 503);
  const second = await f.save('1', 'second-message', 'm2');
  assert.deepEqual([first.body.name, second.body.name], ['part-1.txt', 'part-1 (2).txt']);
  assert.deepEqual(await Promise.all([f.save('1', 'first-message'), f.save('1', 'second-message', 'm2')]).then((all) => all.map((r) => r.body)),
    [first.body, second.body]);
  assert.deepEqual([...f.files.values()].map(({ name, bytes }) => [name, bytes]),
    [['part-1.txt', 'agenda bytes'], ['part-1 (2).txt', 'other agenda bytes']]);
});

test('a final Drive refusal is not retried and frees a fresh key, while an outage keeps it pinned', async (t) => {
  const f = fixture(t);
  for (const [problem, status, code] of [['tooLarge', 413, 'payload_too_large'], ['duplicate', 422, 'limit_reached'], ['partMismatch', 500, 'internal']] as const) {
    f.problems.save = problem;
    const refused = await f.save('1', `refused-${problem}`);
    assert.deepEqual([refused.status, refused.body.code, refused.retryAfter], [status, code, null]);
  }
  assert.equal((await f.save('2', 'refused-tooLarge')).status, 201, 'a refused request leaves its key free');
  f.problems.save = 'unavailable';
  const outage = await f.save('1', 'outage');
  assert.deepEqual([outage.status, outage.retryAfter], [503, '1']);
  assert.equal((await f.save('2', 'outage')).body.code, 'idempotency_key_reused');
  assert.equal((await f.save('1', 'outage')).status, 201);
});

test('an inherited key stays pinned when Drive cannot be asked, then reconciles to the one file', async (t) => {
  const f = fixture(t);
  f.fail('crash');
  assert.equal((await f.save('1', 'inherited')).status, 503);
  f.advance(5 * minute);
  f.problems.find = 'unavailable';
  assert.equal((await f.save('1', 'inherited')).status, 503);
  assert.equal((await f.save('2', 'inherited')).body.code, 'idempotency_key_reused');
  assert.equal((await f.save('1', 'inherited')).status, 201);
  assert.equal(f.files.size, 1);
});

test('a replay asks Drive again, so it shows nothing to an account that lost Drive or a file that is gone', async (t) => {
  const f = fixture(t);
  const saved = await f.save('1', 'replay');
  f.eligible.delete('account-member');
  assert.deepEqual([(await f.save('1', 'replay')).status, f.files.size], [403, 1]);
  f.eligible.add('account-member');
  f.files.clear();
  assert.equal((await f.save('1', 'replay')).status, 404);
  assert.equal(f.files.size, 0, 'a replay never saves again');
  assert.equal(saved.status, 201);
});

test('Mail keeps only a completion marker, and a record that still holds the file replays through Drive', async (t) => {
  const f = fixture(t);
  const saved = await f.save('1', 'marker');
  const rows = f.db.dump('directory_api_keys') as { result: string }[];
  assert.deepEqual(rows.map(({ result }) => result), ['{"done":true}']);
  const stored = JSON.stringify(rows);
  assert.ok(!stored.includes(saved.body.driveFileId) && !stored.includes(saved.body.name), 'no Drive file id or name stays in Mail');
  f.db.raw.prepare('UPDATE directory_api_keys SET result = ?').run(JSON.stringify({ file: saved.body }));
  f.attachments.clear();
  const replay = await f.save('1', 'marker');
  assert.deepEqual([replay.status, replay.body, replay.replayed, f.files.size], [201, saved.body, 'true', 1]);
});

test('the scheduled sweep deletes expired Drive save records in bounded batches and leaves every other record', async (t) => {
  const f = fixture(t);
  const retention = LIMITS.idempotencyRetentionSeconds * 1000;
  const expired = await f.save('1', 'expires');
  // Other records share the table: an admin key, a link storage key and another workspace's Drive saves.
  const row = f.db.raw.prepare('INSERT INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)');
  row.run('workspace-a', 'admin-key', 'f', '{"body":{}}', Date.now() + retention);
  row.run('workspace-a', 'link-storage:key', 'f', '{"body":{}}', Date.now() + retention);
  for (let i = 0; i < DRIVE_SAVE_SWEEP_LIMIT + 20; i++) row.run('workspace-b', `drive:${i}`, 'f', '{"done":true}', Date.now() + retention);
  row.run('workspace-b', 'drive:live', 'f', '{"done":true}', Date.now() + 2 * retention);
  f.advance(retention - 2 * minute);
  f.fail('crash');
  assert.equal((await f.save('2', 'active')).status, 503);
  f.advance(2 * minute);
  const keys = () => (f.db.dump('directory_api_keys') as { workspace_id: string; key: string }[]).map((r) => `${r.workspace_id}/${r.key}`);
  const before = keys();
  assert.equal(await sweepDriveSaves(f.db, Date.now()), DRIVE_SAVE_SWEEP_LIMIT, 'one run deletes at most one batch');
  assert.equal(await sweepDriveSaves(f.db, Date.now()), 21);
  assert.equal(await sweepDriveSaves(f.db, Date.now()), 0);
  const after = keys();
  assert.deepEqual(after, before.filter((key) => after.includes(key)), 'nothing is added or rewritten');
  assert.deepEqual(after.filter((key) => !key.includes('/drive:')), ['workspace-a/admin-key', 'workspace-a/link-storage:key'], 'only Drive save records are swept');
  assert.equal(after.filter((key) => key.startsWith('workspace-b/')).join(), 'workspace-b/drive:live', 'another workspace keeps its live record');
  assert.equal(after.filter((key) => key.startsWith('workspace-a/drive:')).length, 1, 'the active retry keeps its pin');
  assert.equal((await f.save('1', 'active')).body.code, 'idempotency_key_reused');
  f.advance(5 * minute);
  const recovered = await f.save('2', 'active');
  assert.deepEqual([recovered.status, f.files.size], [201, 2], 'the active retry reconciles to its one file');
  const again = await f.save('1', 'expires');
  assert.deepEqual([again.status, again.body, f.files.size], [201, expired.body, 2], 'a swept key asks Drive first, so it finds the same file');
});
