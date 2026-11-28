import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

test('the workflow fetches the exact SHA from a real origin that the tip check can read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'velmora-workflow-checkout-'));
  try {
    const source = join(dir, 'source');
    const bare = join(dir, 'origin.git');
    const checkout = join(dir, 'checkout');
    mkdirSync(source);
    mkdirSync(checkout);
    const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' };
    const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('-C', source, 'init', '--initial-branch=main', '--quiet');
    git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '--quiet', '-m', 'Fixture main');
    git('clone', '--bare', '--quiet', source, bare);
    const sha = git('-C', source, 'rev-parse', 'HEAD');
    const workflow = parse(readFileSync(new URL('../../.github/workflows/sender-allowlist.yml', import.meta.url), 'utf8'));
    const step = workflow.jobs['verify-ci'].steps.find(candidate => candidate.name === 'Fetch the dispatched SHA without credentials');
    const allowed = new Set([
      'git init --quiet',
      'git remote add origin "https://github.com/$GITHUB_REPOSITORY"',
      'git -c credential.helper= fetch --no-tags --depth=1 origin "$GITHUB_SHA"',
      'git -c advice.detachedHead=false checkout --detach FETCH_HEAD',
    ]);
    const command = step.run.trim().split('\n');
    assert.ok(command.length && command.every(line => allowed.has(line)));
    const fixtureEnv = { ...env, GITHUB_REPOSITORY: 'fixture/mail', GITHUB_SHA: sha, GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(bare).href}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/fixture/mail' };
    const shell = args => execFileSync('bash', args, { cwd: checkout, env: fixtureEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    shell(['-e', '-c', step.run]);
    assert.equal(git('-C', checkout, 'rev-parse', 'HEAD'), sha);
    shell([fileURLToPath(new URL('../sender-allowlist/check-main.sh', import.meta.url)), '--classify']);
  } finally { rmSync(dir, { recursive: true }); }
});
