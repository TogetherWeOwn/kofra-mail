import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import workerThreads from 'node:worker_threads';
import { Miniflare } from 'miniflare';
import { directorySetup, migrateDirectory, seedDirectory, withDirectorySetup } from './fixtures/directory-db.ts';

// Miniflare's synchronous proxy wakes before its reply can be read, as it did at random in CI.
function loseSyncReplies(t: TestContext) {
  const receive = workerThreads.receiveMessageOnPort;
  return t.mock.method(workerThreads, 'receiveMessageOnPort', (port: Parameters<typeof receive>[0]) => { receive(port); return undefined; });
}

test('directory setup does not depend on the synchronous D1 proxy', async t => {
  const mf = new Miniflare(withDirectorySetup({ modules: true, script: 'export default {};', d1Databases: ['DIRECTORY'] }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DIRECTORY') as unknown as D1Database;
  const lost = loseSyncReplies(t);
  await assert.rejects(migrateDirectory(db), /message\?\.id === id/, 'the proxy path fails on a lost reply');
  const attempts = lost.mock.callCount();
  assert.ok(attempts > 0);
  const directory = directorySetup(mf);
  await migrateDirectory(directory);
  await seedDirectory(directory, 'workspace', ['box']);
  await assert.rejects(seedDirectory(directory, 'workspace', ['box']), /UNIQUE constraint failed/, 'a failed statement fails setup');
  assert.equal(lost.mock.callCount(), attempts, 'setup made no synchronous call');
  lost.mock.restore();
  assert.deepEqual((await db.prepare('SELECT id, workspace_id, primary_address FROM mailboxes').all()).results,
    [{ id: 'box', workspace_id: 'workspace', primary_address: 'box@example.test' }], 'the Worker under test reads the same database');
});
