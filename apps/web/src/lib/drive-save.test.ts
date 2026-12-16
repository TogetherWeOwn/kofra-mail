import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { API_PREFIX, LIMITS, ROUTES } from '@riaklo/mail-contract';
import type { Operation } from '@riaklo/mail-contract';
import { testDatabase } from '../../../../packages/link-storage/test/d1.ts';
import { handleMailApi, type LocalPrincipal, type MailApiEnvironment } from './server/mail-api.ts';
import type { DriveBinding } from './server/drive-save.ts';
import { driveSaveKey } from './drive-saves.ts';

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
  let failDone = false;
  // A held Drive call waits until the test releases it, optionally with a problem for that save.
  const holds: { reached: PromiseWithResolvers<void>; released: PromiseWithResolvers<string | undefined> }[] = [];
  const drive: DriveBinding = {
    async find(accountId, operationId) {
      const held = holds.shift();
      if (held) {
        held.reached.resolve();
        const problem = await held.released.promise;
        if (problem === 'interrupted') throw new Error('the Drive call was interrupted');
        if (problem) problems.save = problem;
      }
      const injected = problems.find;
      delete problems.find;
      if (injected === 'interrupted') throw new Error('the Drive call was interrupted');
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
      if (failDone && sql.startsWith('UPDATE')) return { bind: (...args: (string | number | null)[]) => {
        if (!String(args[0]).startsWith('{"done":true')) return target.prepare(sql).bind(...args);
        failDone = false;
        return { run: () => Promise.reject(new Error('D1 refused the completion write')) };
      } };
      if (!crashed || sql.startsWith('SELECT')) return target.prepare(sql);
      const stopped = { bind: () => stopped, run: () => Promise.reject(new Error('the Worker stopped')) };
      return stopped;
    };
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const box = {
    // The mailbox answers the save's attachment read through its contract operation; it has no other read.
    async mailApi(_ws: string, _mb: string, operation: string, params: Record<string, string>) {
      if (operation !== 'saveAttachmentToDrive') return { body: { state: 'fixture' } };
      const found = attachments.get(`${params.messageId}:${params.part}`);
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
      answeredBy: response.headers.get('idempotency-key'),
      retryAfter: response.headers.get('retry-after') };
  }
  const save = (part: string, key: string, messageId = 'm1') => call('saveAttachmentToDrive', { messageId, part }, key);
  return {
    db, env, files, save, call, attachments, eligible, problems,
    as(next: LocalPrincipal) { user = next; },
    advance(ms: number) { clock += ms; },
    fail(next: 'lose' | 'crash') { fault = next; },
    failNextCompletion() { failDone = true; },
    hold() {
      const held = { reached: Promise.withResolvers<void>(), released: Promise.withResolvers<string | undefined>() };
      holds.push(held);
      return { reached: held.reached.promise, release: (problem?: string) => held.released.resolve(problem) };
    },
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
  assert.deepEqual([first.status, first.replayed], [201, null], 'a new save is not a replay');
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
  assert.deepEqual([recovered.status, recovered.replayed], [201, 'true'], 'the retry asks Drive before reading the attachment again, and says it replays');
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

test('a final Drive refusal is not retried and frees a fresh key, while a discard or an outage keeps it pinned', async (t) => {
  const f = fixture(t);
  for (const [problem, status, code] of [['tooLarge', 413, 'payload_too_large'], ['duplicate', 422, 'limit_reached'], ['partMismatch', 500, 'internal']] as const) {
    f.problems.save = problem;
    const refused = await f.save('1', `refused-${problem}`);
    assert.deepEqual([refused.status, refused.body.code, refused.retryAfter], [status, code, null]);
  }
  assert.equal((await f.save('2', 'refused-tooLarge')).status, 201, 'a refused request leaves its key free');
  f.problems.save = 'missing';
  assert.equal((await f.save('1', 'discarded')).status, 404);
  assert.equal((await f.save('2', 'discarded')).body.code, 'idempotency_key_reused', 'a save discarded in Drive keeps its key, so no retry starts a new operation');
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
  const rows = f.db.dump('directory_api_keys') as { key: string; result: string }[];
  const { nonce, ...marker } = JSON.parse(rows[0].result) as { done: true; nonce: string };
  assert.deepEqual([rows.length, marker, typeof nonce], [1, { done: true }, 'string']);
  const stored = JSON.stringify(rows);
  assert.ok(!stored.includes(saved.body.driveFileId) && !stored.includes(saved.body.name), 'no Drive file id or name stays in Mail');
  f.db.raw.prepare('UPDATE directory_api_keys SET result = ?').run(JSON.stringify({ file: saved.body, nonce }));
  f.attachments.clear();
  const replay = await f.save('1', 'marker');
  assert.deepEqual([replay.status, replay.body, replay.replayed, f.files.size], [201, saved.body, 'true', 1]);
});

test('an interrupted Drive lookup answers 503 with Retry-After on a fresh save and on a replay, and a retry returns the same file', async (t) => {
  const f = fixture(t);
  const outage = (r: Awaited<ReturnType<typeof f.save>>) => [r.status, r.body.code, r.body.retryAfterSeconds, r.retryAfter];
  f.problems.find = 'interrupted';
  assert.deepEqual(outage(await f.save('1', 'lookup')), [503, 'unavailable', 1, '1']);
  assert.equal(f.files.size, 0);
  const first = await f.save('1', 'lookup');
  assert.equal(first.status, 201);
  f.problems.find = 'interrupted';
  assert.deepEqual(outage(await f.save('1', 'lookup')), [503, 'unavailable', 1, '1'], 'a completed save answers an outage like a fresh one');
  const again = await f.save('1', 'lookup');
  assert.deepEqual([again.status, again.body, again.replayed], [201, first.body, 'true']);
  assert.equal(f.files.size, 1);
});

test('a save whose completion Mail cannot record keeps the key pinned, and the key starts a new save only after its record expires', async (t) => {
  const f = fixture(t);
  f.failNextCompletion();
  const failed = await f.save('1', 'pinned');
  assert.deepEqual([failed.status, failed.retryAfter], [503, '1']);
  assert.equal((await f.save('2', 'pinned')).body.code, 'idempotency_key_reused', 'Drive holds a file for this key');
  const retry = await f.save('1', 'pinned');
  assert.deepEqual([retry.status, retry.replayed, f.files.size], [201, 'true', 1]);
  f.advance(LIMITS.idempotencyRetentionSeconds * 1000 + minute);
  const later = await f.save('1', 'pinned');
  assert.equal(later.status, 201);
  assert.notEqual(later.body.driveFileId, retry.body.driveFileId, 'an expired key never returns or recreates the earlier file');
  assert.equal(f.files.size, 2);
});

test('once the first save\'s record has expired, a page starting over gets the latest save however many came before', async (t) => {
  const f = fixture(t);
  const hour = 60 * minute;
  const keys = [await driveSaveKey('m1', 1)];
  for (let i = 0; i < 150; i++) keys.push(await driveSaveKey('m1', 1, keys[i]));
  for (const key of keys.slice(0, 150)) assert.equal((await f.save('1', key)).status, 201);
  f.advance(23 * hour);
  f.fail('lose');
  assert.equal((await f.save('1', keys[150])).status, 503, 'the last save\'s reply is lost after Drive stored it');
  f.advance(2 * hour);
  const recovered = await f.save('1', keys[0]);
  assert.deepEqual([recovered.status, recovered.body.driveFileId, recovered.replayed, recovered.answeredBy, f.files.size], [201, 'file-151', 'true', keys[150], 151]);
  f.advance(22 * hour);
  const later = await f.save('1', keys[0]);
  assert.deepEqual([later.body.driveFileId, later.replayed, later.answeredBy], ['file-152', null, null], 'after the latest record expires, the first key is a new save');
});

test('a fresh page still finds the latest save after a later save was refused or its record could not be written', async (t) => {
  const f = fixture(t);
  const hour = 60 * minute;
  const first = await driveSaveKey('m1', 1), second = await driveSaveKey('m1', 1, first), third = await driveSaveKey('m1', 1, second);
  assert.equal((await f.save('1', first)).status, 201);
  f.advance(23 * hour);
  assert.equal((await f.save('1', second)).status, 201);
  f.problems.save = 'tooLarge';
  assert.equal((await f.save('1', third)).status, 413, 'Drive refuses the third save, which frees its key');
  f.db.raw.exec(`CREATE TRIGGER no_record BEFORE INSERT ON directory_api_keys WHEN NEW.key GLOB 'drive:*' BEGIN SELECT RAISE(ABORT, 'no record'); END`);
  assert.equal((await f.save('1', third)).status, 503, 'Mail cannot record the third save, so it does not start it');
  f.db.raw.exec('DROP TRIGGER no_record');
  f.advance(2 * hour);
  const recovered = await f.save('1', first);
  assert.deepEqual([recovered.body.driveFileId, recovered.replayed, recovered.answeredBy, f.files.size], ['file-2', 'true', second, 2]);
});

test('a later save that stored nothing does not hide the lost save from a reload, even when Mail could not free its key', async (t) => {
  for (const later of ['refused, key not freed', 'Drive unavailable'] as const) {
    const f = fixture(t);
    const first = await driveSaveKey('m1', 1), second = await driveSaveKey('m1', 1, first);
    assert.equal((await f.save('1', first)).status, 201, 'Drive stores the file, and the page never sees the reply');
    f.advance(60 * minute);
    if (later === 'Drive unavailable') f.problems.save = 'unavailable';
    else {
      f.problems.save = 'quota';
      f.db.raw.exec(`CREATE TRIGGER keep BEFORE DELETE ON directory_api_keys WHEN OLD.key GLOB 'drive:*' BEGIN SELECT RAISE(ABORT, 'delete failed'); END`);
    }
    const refused = await f.save('1', second);
    assert.equal(refused.status, later === 'Drive unavailable' ? 503 : 422, `${later}: the other tab's save reports Drive's answer`);
    f.db.raw.exec('DROP TRIGGER IF EXISTS keep');
    f.advance(6 * minute);
    const reload = await f.save('1', first);
    assert.deepEqual([reload.body.driveFileId, reload.replayed, reload.answeredBy, f.files.size], ['file-1', 'true', null, 1], `${later}: the reload gets the lost file`);
    const next = await f.save('1', second);
    assert.deepEqual([next.status, next.body.driveFileId, f.files.size], [201, 'file-2', 2], `${later}: the next click is one new file`);
  }
});

test('a refused save keeps nothing, so nothing of a page\'s saves outlives their 24 hours', async (t) => {
  const f = fixture(t);
  const hour = 60 * minute;
  const stored = () => (f.db.dump('directory_api_keys') as { key: string; expires_at: number }[]).filter((row) => row.key.startsWith('drive:'));
  let key = await driveSaveKey('m1', 1);
  assert.equal((await f.save('1', key)).status, 201);
  const [saved] = stored();
  // Engineering's trace: the same page's next saves are refused at hours 23, 46 and 69.
  for (const refusedAt of [23, 46, 69]) {
    f.advance(23 * hour);
    const before = JSON.stringify(stored());
    key = await driveSaveKey('m1', 1, key);
    f.problems.save = 'tooLarge';
    assert.equal((await f.save('1', key)).status, 413);
    assert.equal(JSON.stringify(stored()), before, `the refused save at hour ${refusedAt} adds nothing and keeps nothing longer`);
    assert.ok(stored().every((row) => row.expires_at <= saved.expires_at), 'nothing outlives the hour 0 save\'s 24 hours');
  }
  // A page whose every save is refused keeps nothing at all.
  f.problems.save = 'tooLarge';
  assert.equal((await f.save('2', await driveSaveKey('m1', 2))).status, 413);
  assert.deepEqual(stored(), [saved]);
});

test('a reload gets a lost save back after older tabs\' saves fail, whichever fails first', async (t) => {
  const hour = 60 * minute;
  const keys = [await driveSaveKey('m1', 1)];
  for (let i = 0; i < 4; i++) keys.push(await driveSaveKey('m1', 1, keys[i]));
  for (const problem of ['interrupted', 'quota']) for (const order of [[0, 1], [1, 0]]) {
    const f = fixture(t);
    for (const key of keys.slice(0, 3)) assert.equal((await f.save('1', key)).status, 201);
    f.advance(25 * hour);
    f.fail('lose');
    assert.equal((await f.save('1', keys[3])).status, 503, 'the newest page\'s save stores a file and its reply is lost');
    // Two older tabs send their next keys. Both reach Drive, and neither stores a file.
    const held = [f.hold(), f.hold()];
    const first = f.save('1', keys[1]);
    await held[0].reached;
    const second = f.save('1', keys[2]);
    await held[1].reached;
    for (const i of order) { held[i].release(problem); assert.notEqual((await [first, second][i]).status, 201); }
    const reload = await f.save('1', keys[0]);
    assert.deepEqual([reload.body.driveFileId, reload.replayed, reload.answeredBy, f.files.size], ['file-4', 'true', keys[3], 4], `${problem} ${order}: a reload gets the lost file`);
    const next = await f.save('1', await driveSaveKey('m1', 1, reload.answeredBy!));
    assert.deepEqual([next.status, next.replayed, f.files.size], [201, null, 5], 'the next click is one new file');
  }
});

test('a save that stopped after Drive stored its file stays recoverable after a later save fails', async (t) => {
  const f = fixture(t);
  const keys = [await driveSaveKey('m1', 1)];
  for (let i = 0; i < 3; i++) keys.push(await driveSaveKey('m1', 1, keys[i]));
  assert.equal((await f.save('1', keys[0])).status, 201);
  f.fail('crash');
  assert.equal((await f.save('1', keys[1])).status, 503, 'the Worker stops after Drive stored the second file');
  f.problems.save = 'tooLarge';
  assert.equal((await f.save('1', keys[2])).status, 413, 'an older tab\'s save is refused');
  f.advance(6 * minute);
  const reload = await f.save('1', keys[0]);
  assert.deepEqual([reload.body.driveFileId, reload.replayed, reload.answeredBy, f.files.size], ['file-2', 'true', keys[1], 2]);
  assert.deepEqual([(await f.save('1', keys[2])).status, f.files.size], [201, 3]);
});

test('a reload after a lost reply gets that file back, even after a client saved the attachment with its own key', async (t) => {
  const f = fixture(t);
  const hour = 60 * minute;
  const keys = [await driveSaveKey('m1', 1)];
  for (let i = 0; i < 4; i++) keys.push(await driveSaveKey('m1', 1, keys[i]));
  assert.equal((await f.save('1', keys[0])).status, 201);
  f.advance(hour);
  assert.equal((await f.save('1', keys[1])).status, 201);
  f.advance(21 * hour);
  f.fail('lose');
  assert.equal((await f.save('1', keys[2])).status, 503, 'the third save\'s reply is lost after Drive stored it');
  f.advance(0.25 * hour);
  const client = await f.save('1', 'client-chosen-key');
  assert.deepEqual([client.status, client.replayed, client.answeredBy, f.files.size], [201, null, null, 4], 'a client\'s own key is a new save');
  f.advance(2.75 * hour);
  const recovered = await f.save('1', keys[0]);
  assert.deepEqual([recovered.body.driveFileId, recovered.replayed, recovered.answeredBy, f.files.size], ['file-3', 'true', keys[2], 4], 'a reload gets the lost save, not the client\'s');
  const again = await f.save('1', 'client-chosen-key');
  assert.deepEqual([again.body.driveFileId, again.replayed, again.answeredBy], [client.body.driveFileId, 'true', null], 'the client\'s retry gets its own file');
  const next = await f.save('1', keys[3]);
  assert.deepEqual([next.status, next.replayed, f.files.size], [201, null, 5], 'the page\'s next click is a new save');
});

test('a reload after a lost reply gets that file back when a client saved in the page\'s key format, at the last number or the next one', async (t) => {
  const first = await driveSaveKey('m1', 1), stem = first.replace(/-0$/, '-');
  // The page's next key after an answered key, as the page derives it.
  const after = (key: string) => driveSaveKey('m1', 1, key);
  const hour = 60 * minute;

  // Top: a client save one below the last number. The page follows it, saves with the last number, and its reply is lost.
  const f = fixture(t);
  await f.save('1', `${stem}999999999999998`);
  const reached = await f.save('1', first);
  assert.deepEqual([reached.replayed, reached.answeredBy], ['true', `${stem}999999999999998`], 'the page gets the client save');
  f.fail('lose');
  assert.equal((await f.save('1', await after(reached.answeredBy!))).status, 503, 'the save with the last number stores a file and its reply is lost');
  assert.equal(f.files.size, 2);
  const top = await f.save('1', first);
  assert.deepEqual([top.body.driveFileId, top.replayed, top.answeredBy, f.files.size], ['file-2', 'true', `${stem}999999999999999`, 2], 'a reload gets the lost file');
  const wrapped = await f.save('1', await after(top.answeredBy!));
  assert.deepEqual([wrapped.status, wrapped.replayed, f.files.size], [201, null, 3], 'the next click goes on from 1 with one new file');

  // Next number taken: the page saves, clients save numbers 2 and the last, the page's next save is lost, and the first expires.
  const g = fixture(t);
  assert.equal((await g.save('1', first)).status, 201);
  g.advance(2 * hour);
  await g.save('1', `${stem}2`);
  await g.save('1', `${stem}999999999999999`);
  g.fail('lose');
  assert.equal((await g.save('1', await after(first))).status, 503, 'the page\'s second save stores a file and its reply is lost');
  g.advance(23 * hour);
  const lost = await g.save('1', first);
  assert.deepEqual([lost.body.driveFileId, lost.replayed, lost.answeredBy, g.files.size], ['file-4', 'true', await after(first), 4], 'a reload gets the lost file');
  const occupied = await g.save('1', await after(lost.answeredBy!));
  assert.deepEqual([occupied.body.driveFileId, occupied.replayed, g.files.size], ['file-2', 'true', 4], 'the next number is the client\'s save, answered as already saved');
  const saved = await g.save('1', await after(await after(lost.answeredBy!)));
  assert.deepEqual([saved.status, saved.replayed, g.files.size], [201, null, 5], 'then a new save');
  assert.deepEqual([(await g.save('1', `${stem}999999999999999`)).body.driveFileId, g.files.size], ['file-3', 5], 'the client still replays its own file');
});

test('a 404 for the latest save names it, so the page\'s next click is new', async (t) => {
  const f = fixture(t);
  const hour = 60 * minute;
  const keys = [await driveSaveKey('m1', 1)];
  for (let i = 0; i < 3; i++) keys.push(await driveSaveKey('m1', 1, keys[i]));
  assert.equal((await f.save('1', keys[0])).status, 201);
  assert.equal((await f.save('1', keys[1])).status, 201);
  f.advance(25 * hour);
  assert.equal((await f.save('1', keys[2])).status, 201);
  const [, third] = [...f.files].find(([, file]) => file.name === 'part-1 (3).txt')!;
  f.files.forEach((file, operation) => { if (file === third) f.files.delete(operation); });
  const gone = await f.save('1', keys[0]);
  assert.deepEqual([gone.status, gone.answeredBy], [404, keys[2]], 'the member deleted the latest file in Drive');
  const next = await f.save('1', keys[3]);
  assert.deepEqual([next.status, next.replayed], [201, null]);
});
