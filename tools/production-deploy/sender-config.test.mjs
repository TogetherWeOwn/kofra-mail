import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { generateProductionConfigs } from '../production-config/generate.mjs';
import { credentials, directoryFixture } from '../sender-allowlist/fixtures/directory.ts';

const run = promisify(execFile);
const directory = fileURLToPath(new URL('../sender-allowlist/fixtures/run-cli.ts', import.meta.url));

test('the workflow sender config path delivers real generator output to the CLI, not its template', async t => {
  const fixture = await directoryFixture(t);
  const scratch = await mkdtemp(join(tmpdir(), 'velmora-sender-config-'));
  t.after(() => rm(scratch, { recursive: true }));
  const source = await readFile(new URL('../../workers/mail-send/wrangler.jsonc', import.meta.url), 'utf8');
  const { configs } = generateProductionConfigs({ send: source }, { CLOUDFLARE_D1_DATABASE_ID: credentials.CLOUDFLARE_D1_DATABASE_ID });
  const expected = join(scratch, 'workers/mail-send/wrangler.production.generated.json');
  await mkdir(dirname(expected), { recursive: true });
  await writeFile(expected, JSON.stringify(configs.send), { mode: 0o600 });
  const yaml = parse(await readFile(new URL('../../.github/workflows/sender-allowlist.yml', import.meta.url), 'utf8'));
  const sender = yaml.jobs['sender-allowlist'].steps.find(step => step.id === 'sender');
  const supplied = sender?.env?.MAIL_SEND_CONFIG;
  const args = [directory, fixture.origin, 'deploy', scratch, 'generated'];
  // No override means the real CLI falls back to the non-deployable template.
  await assert.rejects(run(process.execPath, args, { env: credentials }), { code: 2, stdout: '', stderr: '' });
  assert.equal(fixture.control.preflights, 0);
  const execution = await run(process.execPath, args, { cwd: scratch, env: { ...credentials, ...(supplied && { MAIL_SEND_CONFIG: supplied }) } });
  assert.equal(execution.stderr, '');
  assert.equal(JSON.parse(execution.stdout).listed, 0);
  assert.deepEqual(fixture.events, ['verify']);
});
