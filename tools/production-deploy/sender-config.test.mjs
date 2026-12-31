import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { commit, credentials, directoryFixture } from '../sender-allowlist/fixtures/directory.ts';
import { values } from './workflow-fixture.mjs';

const run = promisify(execFile);
const directory = fileURLToPath(new URL('../sender-allowlist/fixtures/run-cli.ts', import.meta.url));

async function configFixture(t) {
  const scratch = await mkdtemp(join(tmpdir(), 'velmora-sender-config-'));
  t.after(() => rm(scratch, { recursive: true }));
  const root = new URL('../../', import.meta.url);
  for (const file of ['tools/production-config/cli.mjs', 'tools/production-config/generate.mjs',
    'workers/mail-backend/wrangler.do-migrations.json', 'workers/mail-send/wrangler.jsonc']) {
    const path = join(scratch, file);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(new URL(file, root), path);
  }
  for (const path of ['node_modules', 'apps', 'packages', 'tools/limiter-verify', 'tools/link-storage-check', 'workers/mail-content']) {
    await symlink(fileURLToPath(new URL(path, root)), join(scratch, path), 'dir');
  }
  return scratch;
}

async function checkSenderWorkflow(t, observability) {
  const fixture = await directoryFixture(t);
  const scratch = await configFixture(t);
  const yaml = parse(await readFile(new URL('../../.github/workflows/sender-allowlist.yml', import.meta.url), 'utf8'));
  const generate = yaml.jobs['sender-allowlist'].steps.find(step => step.name === 'Generate the sender config');
  assert.match(generate?.run, /^node tools\/production-config\/cli\.mjs send$/);
  const synthetic = {
    secrets: { CLOUDFLARE_D1_DATABASE_ID: credentials.CLOUDFLARE_D1_DATABASE_ID },
    vars: { MAIL_BACKEND_ENABLED: 'off', MAIL_SEND_ENABLED: 'off', MAIL_OBSERVABILITY_ENABLED: observability, MAIL_SEND_DAILY_QUOTA: '1000',
      MAIL_SEND_MONTHLY_CEILING: '17000', MAIL_SEND_DAILY_RESET_UTC: '03:00', MAIL_ALERTS_SERVICE: 'velmora-alerts' },
  };
  assert.ok(Object.keys(generate.env ?? {}).every(key => Object.hasOwn(synthetic.secrets, key) || Object.hasOwn(synthetic.vars, key)));
  const result = await run(process.execPath, generate.run.split(' ').slice(1), {
    cwd: scratch, env: { ...values(generate.env, synthetic, true), GITHUB_SHA: commit },
  });
  assert.equal(result.stdout, 'send: production config PASS\n');
  const sender = yaml.jobs['sender-allowlist'].steps.find(step => step.id === 'sender');
  const supplied = sender?.env?.MAIL_SEND_CONFIG;
  const mode = observability === 'on' ? 'generated-observability' : 'generated';
  const args = [directory, fixture.origin, 'deploy', scratch, mode];
  await assert.rejects(run(process.execPath, args, { env: credentials }), { code: 2, stdout: '', stderr: '' });
  assert.equal(fixture.control.preflights, 0);
  const execution = await run(process.execPath, args, { cwd: scratch, env: { ...credentials, ...(supplied && { MAIL_SEND_CONFIG: supplied }) } });
  assert.equal(execution.stderr, '');
  assert.equal(JSON.parse(execution.stdout).listed, 0);
  assert.deepEqual(fixture.events, ['verify']);
}

test('the sender workflow deploys its generated config with observability off', t => checkSenderWorkflow(t, 'off'));
test('the sender workflow deploys its generated config with the collector binding', t => checkSenderWorkflow(t, 'on'));

test('the sender config mark changes with generator output and ignores release SHA and comments', async t => {
  const cwd = await configFixture(t);
  const generator = join(cwd, 'tools/production-config/generate.mjs');
  const output = join(cwd, 'workers/mail-send/wrangler.production.generated.json');
  const source = await readFile(generator, 'utf8');
  async function generate(sha) {
    await run(process.execPath, ['tools/production-config/cli.mjs', 'send'], { cwd, env: {
      PATH: process.env.PATH, GITHUB_SHA: sha, CLOUDFLARE_D1_DATABASE_ID: credentials.CLOUDFLARE_D1_DATABASE_ID,
      MAIL_BACKEND_ENABLED: 'on', MAIL_SEND_ENABLED: 'on', MAIL_SEND_DAILY_QUOTA: '1000',
      MAIL_SEND_MONTHLY_CEILING: '17000', MAIL_SEND_DAILY_RESET_UTC: '03:00',
    } });
    const config = JSON.parse(await readFile(output, 'utf8'));
    await rm(output);
    return config.vars;
  }
  const before = await generate(commit);
  assert.match(before.MAIL_SEND_CONFIG_SHA256, /^[a-f0-9]{64}$/);
  await writeFile(generator, `${source}\n// Synthetic comment-only edit.\n`);
  assert.deepEqual(await generate('b'.repeat(40)), { ...before, RELEASE_SHA: 'b'.repeat(40) });
  await writeFile(generator, source.replace("vars.SEND_DLQ_NAME = 'send-dlq';", "vars.SEND_DLQ_NAME = 'send-dlq-fixture';"));
  const after = await generate(commit);
  assert.equal(after.SEND_DLQ_NAME, 'send-dlq-fixture');
  assert.notEqual(after.MAIL_SEND_CONFIG_SHA256, before.MAIL_SEND_CONFIG_SHA256);
});
