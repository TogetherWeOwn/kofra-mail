import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import { LIMITS } from '@riaklo/mail-contract';
import { saveAttachmentToDrive, type DriveBinding } from '../../../apps/web/src/lib/server/drive-save.ts';
import { driveSaveKey } from '../../../apps/web/src/lib/drive-saves.ts';
import type { LinkDatabase } from '../../../packages/link-storage/src/store.ts';
import { DRIVE_SAVE_SWEEP_LIMIT, sweepDriveSaves } from '../src/drive-save-sweep.ts';
import { handleScheduled, type Env } from '../src/worker.ts';
import { directoryMigrationBatches } from './fixtures/directory-db.ts';

const minute = 60_000;
const retention = LIMITS.idempotencyRetentionSeconds * 1000;

test('the scheduled sweep deletes expired Drive save records in bounded batches and leaves every other record', async (t) => {
  const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: ['DIRECTORY'] });
  t.after(() => mf.dispose());
  const d1 = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  for (const statements of await directoryMigrationBatches()) await d1.batch(statements.map((s) => d1.prepare(s)));
  const db = d1 as unknown as LinkDatabase;
  // Like Drive: one file per operation id, and a reply that can be lost after the file is stored.
  const files = new Map<string, string>();
  let lose = false;
  const drive: DriveBinding = {
    async find(_account, operationId) {
      const id = files.get(operationId);
      return id ? { ok: true, value: { id, name: 'agenda.md' } } : { ok: false, problem: 'missing' };
    },
    async save(_account, operationId) {
      if (!files.has(operationId)) files.set(operationId, `file-${files.size + 1}`);
      if (lose) { lose = false; throw new Error('reply lost after Drive stored the file'); }
      return { ok: true, value: { id: files.get(operationId)!, name: 'agenda.md' } };
    },
  };
  const save = (idempotencyKey: string, part: number, now: number) => saveAttachmentToDrive({
    db, drive, workspaceId: 'workspace-a', mailboxId: 'mailbox-a', accountId: 'account-a', idempotencyKey, messageId: 'm1', part, now,
    async read() { return { name: 'agenda.md', bytes: new ArrayBuffer(1) }; },
  }).catch((error: { problem?: { code: string } }) => error.problem?.code);
  // Both saves come from a page, so each also keeps its attachment's latest-save row.
  const [expires, active] = [await driveSaveKey('m1', 1), await driveSaveKey('m1', 2)];
  const start = Date.now();
  const expired = await save(expires, 1, start);
  // Other records share the table: an admin key, a link storage key, and another workspace's Drive saves.
  const row = (ws: string, key: string, result: string, expiresAt: number) => d1.prepare(
    'INSERT INTO directory_api_keys (workspace_id, key, fingerprint, result, expires_at) VALUES (?, ?, ?, ?, ?)').bind(ws, key, 'f', result, expiresAt);
  await d1.batch([row('workspace-a', 'admin-key', '{"body":{}}', start + retention), row('workspace-a', 'link-storage:key', '{"body":{}}', start + retention),
    ...Array.from({ length: DRIVE_SAVE_SWEEP_LIMIT + 20 }, (_, i) => row('workspace-b', `drive:${i}`, '{"done":true}', start + retention)),
    row('workspace-b', 'drive:live', '{"done":true}', start + 2 * retention)]);
  // An active retry: its reply was lost just before the others expire, so its key stays pinned.
  lose = true;
  assert.equal(await save(active, 2, start + retention - 2 * minute), 'unavailable');
  const now = start + retention;
  const keys = async () => (await d1.prepare('SELECT workspace_id, key FROM directory_api_keys ORDER BY workspace_id, key')
    .all<{ workspace_id: string; key: string }>()).results.map((r) => `${r.workspace_id}/${r.key}`);
  const before = await keys();
  assert.equal(await sweepDriveSaves(db, now), DRIVE_SAVE_SWEEP_LIMIT, 'one run deletes at most one batch');
  assert.equal(await sweepDriveSaves(db, now), 22, 'the rest, with the expired save\'s latest-save row');
  assert.equal(await sweepDriveSaves(db, now), 0);
  const after = await keys();
  assert.deepEqual(after, before.filter((key) => after.includes(key)), 'nothing is added or rewritten');
  assert.deepEqual(after.filter((key) => !key.includes('/drive:')), ['workspace-a/admin-key', 'workspace-a/link-storage:key'], 'only Drive save records are swept');
  assert.equal(after.filter((key) => key.startsWith('workspace-b/')).join(), 'workspace-b/drive:live', 'another workspace keeps its live record');
  assert.equal(after.filter((key) => key.startsWith('workspace-a/drive:')).length, 2, 'the active retry keeps its pin and its latest-save row');
  assert.equal(await save(active, 1, now), 'idempotency_key_reused');
  assert.deepEqual([await save(active, 2, now), files.size], [{ body: { driveFileId: 'file-2', name: 'agenda.md' }, replayed: true }, 2], 'the retry reconciles to its one file, as a replay');
  const again = await save(expires, 1, now);
  assert.ok(typeof again === 'object' && again.body?.driveFileId !== (expired as { body: { driveFileId: string } }).body.driveFileId && files.size === 3, 'a swept key starts a new Drive operation, never the earlier file');
});

test('the cron runs the sweep on the full migration chain and reports only a real sweep failure', async (t) => {
  const mf = new Miniflare({ modules: true, script: 'export default {};', d1Databases: ['DIRECTORY'] });
  t.after(() => mf.dispose());
  const d1 = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  for (const statements of await directoryMigrationBatches()) await d1.batch(statements.map((s) => d1.prepare(s)));
  const errors: unknown[] = [];
  t.mock.method(console, 'error', (entry: unknown) => { errors.push(entry); });
  const env = { DIRECTORY: d1, DELIVERY_QUEUE_NAME: 'inbound', DEAD_LETTER_QUEUE_NAME: 'dlq', MAIL_BACKEND_ENABLED: 'on' } as unknown as Env;
  const scheduled = (at: number) => handleScheduled({} as ScheduledController, env, () => at);
  await d1.prepare("INSERT INTO directory_api_keys VALUES ('w1', 'drive:expired', 'f', '{\"done\":true}', 1)").run();

  assert.equal(await scheduled(minute), 'ok');
  assert.deepEqual(errors, []);
  assert.equal((await d1.prepare('SELECT count(*) AS n FROM directory_api_keys').first<{ n: number }>())?.n, 0);

  await d1.prepare('DROP TABLE directory_api_keys').run();
  assert.equal(await scheduled(minute), 'failed');
  assert.deepEqual(errors, [{ code: 'drive_save_sweep_failed' }]);
});
