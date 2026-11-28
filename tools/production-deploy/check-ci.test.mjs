import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { qualifiedCi } from './check-ci.mjs';

const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const runs = { total_count: 1, workflow_runs: [{ head_sha: sha, head_branch: 'main', event: 'push', check_suite_id: 4 }] };
const success = { id: 10, name: 'ci-ok', head_sha: sha, check_suite: { id: 4 }, app: { slug: 'github-actions' },
  status: 'completed', conclusion: 'success' };
const reply = checks => ({ total_count: checks.length, check_runs: checks });

test('a dispatch with an exact successful ci-ok may join the deployment group', () => {
  assert.equal(qualifiedCi(sha, runs, reply([success])), true);
  assert.equal(qualifiedCi(sha, { ...runs, workflow_runs: [{ ...runs.workflow_runs[0], event: 'workflow_dispatch' }] }, reply([success])), true);
});

test('a dispatch cannot join on absent, stale, foreign, pending, or failed CI', () => {
  for (const checks of [[], [{ ...success, head_sha: old }], [{ ...success, check_suite: { id: 5 } }],
    [{ ...success, app: { slug: 'not-actions' } }], [{ ...success, status: 'in_progress' }],
    [success, { ...success, id: 11, conclusion: 'failure' }]]) assert.equal(qualifiedCi(sha, runs, reply(checks)), false);
  assert.equal(qualifiedCi(sha, { ...runs, workflow_runs: [{ ...runs.workflow_runs[0], event: 'pull_request' }] }, reply([success])), false);
});

test('the sender dispatch checks CI in a separate read-only job before taking the slot', () => {
  const yaml = readFileSync(new URL('../../.github/workflows/sender-allowlist.yml', import.meta.url), 'utf8');
  const start = yaml.indexOf('\n  verify-ci:');
  const end = yaml.indexOf('\n  sender-allowlist:');
  assert.ok(start >= 0 && end > start);
  const gate = yaml.slice(start, end);
  assert.match(gate, /checks: read/);
  assert.match(gate, /actions: read/);
  assert.doesNotMatch(gate, /environment:|secrets\.|concurrency:/);
  assert.match(yaml.slice(end), /needs: \[gate, verify-ci\]/);
  assert.match(yaml.slice(end), /needs\.verify-ci\.result == 'success'/);
});
