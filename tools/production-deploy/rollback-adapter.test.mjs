import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('the real rollback adapter invokes Wrangler with only the Worker name in its config', async () => {
  const { runtime } = await import('./cli.mjs');
  const work = mkdtempSync(join(tmpdir(), 'velmora-rollback-adapter-'));
  try {
    const wrangler = join(work, 'wrangler-fixture.mjs');
    writeFileSync(wrangler, `import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const i = args.indexOf('--config');
const config = JSON.parse(readFileSync(args[i + 1], 'utf8'));
writeFileSync(new URL('./invocation.json', import.meta.url), JSON.stringify({ args: args.slice(0, i), config }));
`);
    const version = 'a1111111-b222-4333-8444-c55555555555';
    const ports = runtime(work, {}, undefined, { wrangler, environment: { PATH: process.env.PATH,
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-fixture-token' } });
    await ports.rollback('backend', version, 'mail-ci-123.1');
    assert.deepEqual(JSON.parse(readFileSync(join(work, 'invocation.json'), 'utf8')), {
      args: ['versions', 'deploy', `${version}@100%`, '--yes', '--message', 'Rollback mail-ci-123.1'],
      config: { name: 'mail-backend' },
    });
  } finally { rmSync(work, { recursive: true }); }
});

test('the real upload adapter tags the version with the commit of the run', async () => {
  const { runtime } = await import('./cli.mjs');
  const work = mkdtempSync(join(tmpdir(), 'mail-upload-adapter-'));
  try {
    const version = 'a1111111-b222-4333-8444-c55555555555';
    const wrangler = join(work, 'wrangler-fixture.mjs');
    writeFileSync(wrangler, `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./args.json', import.meta.url), JSON.stringify(process.argv.slice(2, -2)));
writeFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: 'deploy', version: 1, worker_name: 'mail-backend', version_id: '${version}' }));
`);
    const commit = 'c'.repeat(40);
    const ports = runtime(work, {}, undefined, { wrangler, environment: { PATH: process.env.PATH, GITHUB_SHA: commit,
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-fixture-token' } });
    assert.equal(await ports.upload('backend', 'mail-ci-123.1'), version);
    assert.deepEqual(JSON.parse(readFileSync(join(work, 'args.json'), 'utf8')),
      ['deploy', '--strict', '--message', 'mail-ci-123.1', '--tag', commit]);
  } finally { rmSync(work, { recursive: true }); }
});
