import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dispatchProductionDeploy } from './handoff.mjs';

const base = 'https://api.github.com/repos/fixture/mail';
const token = 'synthetic-workflow-token';
const env = { GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'fixture/mail', GH_TOKEN: token };

test('a requested hand-off dispatches deploy-production.yml on main exactly once with the workflow token', async () => {
  const requests = [];
  const fakeFetch = async (url, request) => {
    requests.push({ url, method: request.method, input: JSON.parse(request.body), auth: request.headers.authorization, redirect: request.redirect });
    return new Response(null, { status: 204 });
  };
  assert.equal(await dispatchProductionDeploy({ ...env, BACKEND_HANDOFF: 'true' }, fakeFetch), true);
  assert.deepEqual(requests, [{ url: `${base}/actions/workflows/deploy-production.yml/dispatches`, method: 'POST',
    input: { ref: 'main' }, auth: `Bearer ${token}`, redirect: 'error' }]);
  assert.equal(await dispatchProductionDeploy({ ...env, BACKEND_HANDOFF: 'false' }, fakeFetch), false);
  assert.equal(requests.length, 1);
});

test('a rejected GitHub dispatch does not retry or log upstream output', async () => {
  let count = 0;
  await assert.rejects(dispatchProductionDeploy({ ...env, BACKEND_HANDOFF: 'true' }, async () => {
    count++;
    return new Response('synthetic internal message', { status: 403 });
  }), { message: 'Production deploy hand-off failed' });
  assert.equal(count, 1);
});

test('the sender hand-off is outside the deploy group with only Actions write access', () => {
  for (const workflow of ['sender-allowlist.yml']) {
    const yaml = readFileSync(new URL(`../../.github/workflows/${workflow}`, import.meta.url), 'utf8');
    const jobStart = yaml.indexOf('\n  stale-handoff:');
    assert.ok(jobStart >= 0);
    const job = yaml.slice(jobStart);
    assert.match(job, /outputs\.handoff == 'true'/);
    assert.match(job, /permissions:\s+actions: write\s+runs-on:/);
    assert.doesNotMatch(job, /environment:|secrets\.|concurrency:|checks:|contents:/);
    assert.match(job, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  }
});
