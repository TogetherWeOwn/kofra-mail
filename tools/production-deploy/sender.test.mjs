import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { senderFiles, verifySender } from './sender.mjs';

const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-sender-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};
const configHash = 'a'.repeat(64);
const mark = { name: 'MAIL_SEND_CONFIG_SHA256', type: 'plain_text', text: configHash };
const live = (commit, { tag = commit, versions = [{ version_id: 'v1', percentage: 100 }], marks = [mark] } = {}) => async path => path.endsWith('/deployments')
  ? { deployments: [{ versions }] }
  : { annotations: tag ? { 'workers/tag': tag } : {}, resources: { bindings: commit ? [{ name: 'RELEASE_SHA', type: 'plain_text', text: commit }, ...marks] : [] } };

test('the sender files are its config, its entry and the backend code that it bundles', t => {
  const files = senderFiles(scratch(t));
  for (const file of ['workers/mail-send/wrangler.jsonc', 'workers/mail-send/src/entry.ts', 'workers/mail-backend/src/send-consumer.ts',
    'packages/link-storage/src/store.ts']) assert.ok(files.includes(file), file);
  assert.ok(!files.includes('workers/mail-backend/src/worker.ts'));
  for (const file of files) assert.ok(existsSync(new URL(`../../${file}`, import.meta.url)), file);
});

test('a live sender passes until one of its files changes on main', async t => {
  const dir = scratch(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } }).trim();
  const commit = (file, text) => {
    writeFileSync(join(dir, file), text);
    git('add', '.');
    git('commit', '--quiet', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet');
  const first = commit('sender.ts', '1');
  commit('backend.ts', '1');
  const files = ['sender.ts'];
  await verifySender(live(first), files, configHash, dir);
  await verifySender(live(first, { tag: undefined }), files, configHash, dir);
  const second = commit('sender.ts', '2');
  await assert.rejects(verifySender(live(first), files, configHash, dir), /older than its code/);
  await verifySender(live(second), files, configHash, dir);
  await assert.rejects(verifySender(live(second), files, undefined, dir), /generated config mark is missing/);
  for (const marks of [[], [mark, mark], [{ ...mark, type: 'secret_text' }], [{ ...mark, text: 'b'.repeat(64) }]]) {
    await assert.rejects(verifySender(live(second, { marks }), files, configHash, dir), /does not match the generated config/);
  }

  await assert.rejects(verifySender(live('d'.repeat(40)), files, configHash, dir), /could not be compared/);
  const half = [{ version_id: 'v1', percentage: 50 }, { version_id: 'v2', percentage: 50 }];
  for (const read of [live(undefined), live(second, { tag: first }), live(second, { versions: half }), async () => ({})]) {
    await assert.rejects(verifySender(read, files, configHash, dir), /does not name its commit/);
  }
});
