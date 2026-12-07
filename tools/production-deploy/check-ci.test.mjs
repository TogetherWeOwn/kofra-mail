import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { qualifiedCi } from './check-ci.mjs';

const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const firstRun = { id: 40, head_sha: sha, head_branch: 'main', event: 'push', check_suite_id: 4,
  run_number: 1, run_attempt: 1, status: 'completed', conclusion: 'success' };
const workflowReply = (...workflow_runs) => ({ total_count: workflow_runs.length, workflow_runs });
const runs = workflowReply(firstRun);
const checkUrl = id => `https://api.github.com/repos/fixture/mail/check-runs/${id}`;
const success = { id: 10, url: checkUrl(10), name: 'Check', head_sha: sha, check_suite: { id: 4 }, app: { slug: 'github-actions' },
  status: 'completed', conclusion: 'success' };
const reply = checks => ({ total_count: checks.length, check_runs: checks });
const noAttemptRead = () => assert.fail('must refuse without reading attempt jobs');
const loadJobs = (run, check) => async (id, attempt) => {
  assert.deepEqual([id, attempt], [run.id, run.run_attempt]);
  return { total_count: 1, jobs: [{ run_id: id, run_attempt: attempt, head_sha: sha, name: 'Check',
    status: 'completed', conclusion: 'success', check_run_url: check.url }] };
};

test('a dispatch with an exact successful Check may join the deployment group', async () => {
  const jobs = loadJobs(firstRun, success);
  assert.equal(await qualifiedCi(sha, runs, reply([success]), jobs), true);
  assert.equal(await qualifiedCi(sha, workflowReply({ ...firstRun, event: 'workflow_dispatch' }), reply([success]), jobs), true);
});

test('a dispatch cannot join on absent, stale, foreign, pending, or failed CI', async () => {
  for (const checks of [[], [{ ...success, head_sha: old }], [{ ...success, check_suite: { id: 5 } }],
    [{ ...success, app: { slug: 'not-actions' } }], [{ ...success, status: 'in_progress' }],
    [success, { ...success, id: 11, url: checkUrl(11), conclusion: 'failure' }]]) {
    assert.equal(await qualifiedCi(sha, runs, reply(checks), noAttemptRead), false);
  }
  assert.equal(await qualifiedCi(sha, workflowReply({ ...firstRun, event: 'pull_request' }), reply([success]), noAttemptRead), false);
});

test('an older successful suite cannot qualify when the latest main CI run is pending or failed', async () => {
  const newerRun = { ...firstRun, id: 41, run_number: 2, check_suite_id: 5 };
  const newerCheck = { ...success, id: 11, url: checkUrl(11), check_suite: { id: 5 } };
  assert.equal(await qualifiedCi(sha, workflowReply(firstRun, { ...newerRun, status: 'queued', conclusion: null }),
    reply([success]), noAttemptRead), false);
  assert.equal(await qualifiedCi(sha, workflowReply(newerRun, firstRun), reply([success]), noAttemptRead), false);
  assert.equal(await qualifiedCi(sha, workflowReply(firstRun, { ...newerRun, conclusion: 'failure' }),
    reply([success, newerCheck]), noAttemptRead), false);
  assert.equal(await qualifiedCi(sha, workflowReply(firstRun, newerRun), reply([success, newerCheck]), loadJobs(newerRun, newerCheck)), true);
});

test('a newer pending check from a suite not yet in the workflow snapshot fails closed', async () => {
  const pending = { ...success, id: 11, url: checkUrl(11), check_suite: { id: 5 }, status: 'queued', conclusion: null };
  assert.equal(await qualifiedCi(sha, runs, reply([success, pending]), noAttemptRead), false);
});

test('rerunning the same CI suite cannot qualify using a successful check from its previous attempt', async () => {
  const retry = { ...firstRun, run_attempt: 2, status: 'in_progress', conclusion: null };
  assert.equal(await qualifiedCi(sha, workflowReply(retry), reply([success]), noAttemptRead), false);
});

test('even a completed rerun must return the exact Check check from that attempt', async () => {
  const retry = { ...firstRun, run_attempt: 2 };
  const newCheck = { ...success, id: 11, url: checkUrl(11) };
  const load = loadJobs(retry, newCheck);
  assert.equal(await qualifiedCi(sha, workflowReply(retry), reply([success]), load), false);
  assert.equal(await qualifiedCi(sha, workflowReply(retry), reply([newCheck]), load), true);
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
