import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runtime } from './cli.mjs';
import { deployProduction, rollbackProduction } from './deploy.mjs';

const prior = 'a1111111-b222-4333-8444-c55555555555';
const uploaded = 'b1111111-b222-4333-8444-c55555555555';
const foreign = 'c1111111-b222-4333-8444-c55555555555';
const plan = {
  phase: 's2', roles: ['observability', 'backend', 'web'], migrations: [],
  tags: ['v1'], baseline: [{ tag: 'v1' }], message: 'mail-ci-123.1',
  target: `m1:${'a'.repeat(40)}:${'b'.repeat(43)}`,
};

function scenario(t, reads, restored = []) {
  const environment = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'secret'.repeat(5) };
  const api = runtime('/tmp', {}, undefined, { environment });
  const active = new Map();
  const writes = [];
  let state;
  t.mock.method(globalThis, 'fetch', async () => {
    const status = (active.get('web').version === uploaded ? reads : restored).shift();
    return Response.json({ success: false, errors: [{ code: 10090, message: environment.CLOUDFLARE_API_TOKEN }] }, { status });
  });
  const ports = {
    assertCurrent() {}, log() {}, provisionStaffDirectory() {}, ensureTriggers() {}, verifyClasses() {},
    directory: () => ({ status: 0, stdout: '[{"success":true,"results":[]}]' }),
    save(value) { state = structuredClone(value); },
    async snapshot(role) {
      const current = active.get(role);
      if (role === 'web' && current) {
        const queue = current.version === uploaded ? reads : restored;
        if (typeof queue[0] === 'number') return api.snapshot(role);
        if (queue.length) return { version: queue.shift() };
      }
      return current ?? { version: prior, tag: 'v1' };
    },
    upload(role, annotation) {
      writes.push(role);
      active.set(role, { version: uploaded, annotation, tag: 'v1' });
      return uploaded;
    },
    ownsVersion: (role, version, annotation) => active.get(role).annotation === annotation && version === uploaded,
    rollback(role, version) {
      writes.push('undo-' + role);
      active.set(role, { version, tag: 'v1' });
    },
  };
  return { writes, deploy: () => deployProduction(plan, ports), undo: () => rollbackProduction(state, ports) };
}

test('delayed reads after upload and rollback never repeat a write', async t => {
  const run = scenario(t, [503, prior], [uploaded]);
  await run.deploy();
  assert.equal(await run.undo(), true);
  assert.deepEqual(run.writes, [...plan.roles, 'undo-web', 'undo-backend', 'undo-observability']);
});

test('rollback tolerates a missing service and the pre-rollback version', async t => {
  const run = scenario(t, [], [404, uploaded]);
  await run.deploy();
  assert.equal(await run.undo(), true);
  assert.deepEqual(run.writes.slice(3), ['undo-web', 'undo-backend', 'undo-observability']);
});

test('lasting server errors fail after four reads', async t => {
  const run = scenario(t, Array(4).fill(503));
  await assert.rejects(run.deploy(), /kofra-mail-web failed \(HTTP 503\)/);
});

test('refused reads report only the relative endpoint and status and stop immediately', async t => {
  const run = scenario(t, [403]);
  await assert.rejects(run.deploy(), { message: 'Cloudflare GET /workers/services/kofra-mail-web failed (HTTP 403)' });
});

test('a different active version is never retried past', async t => {
  await assert.rejects(scenario(t, [foreign]).deploy(), /deployment verification failed/);
});

test('lasting stale rollback fails and continues restoring the other Workers', async t => {
  const run = scenario(t, [], Array(4).fill(uploaded));
  await run.deploy();
  assert.equal(await run.undo(), false);
  assert.deepEqual(run.writes.slice(-3), ['undo-web', 'undo-backend', 'undo-observability']);
});
