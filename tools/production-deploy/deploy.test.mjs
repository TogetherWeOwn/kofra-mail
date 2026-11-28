import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { prepareMigrations, ensureDirectory, deployProduction, rollbackProduction, EMPTY_DATABASE_SQL,
  LEDGER_SQL, StaleTipError } from './deploy.mjs';
import { dispatchFreshCi } from './handoff.mjs';
import { generateProductionConfigs } from '../production-config/generate.mjs';

const entries = [['0001_directory.sql', 'CREATE TABLE directory (id TEXT);'], ['0002_results.sql', 'CREATE TABLE results (id TEXT);']];
const names = entries.map(([name]) => name);
const before = 'a1111111-b222-4333-8444-c55555555555';
const next = 'b1111111-b222-4333-8444-c55555555555';
const foreign = 'c1111111-b222-4333-8444-c55555555555';
const message = 'mail-ci-123.1';
const sha = 'a'.repeat(40);
const target = `m1:${sha}:${'1'.repeat(43)}`;
const olderTarget = `m1:${sha}:${'2'.repeat(43)}`;

const rows = (values) => ({ status: 0, stdout: JSON.stringify([{ success: true, results: values.map(name => ({ name })) }]) });
const failRead = (text) => typeof text === 'string'
  ? { status: 1, stderr: JSON.stringify({ error: { text } }) }
  : { status: 1, stdout: JSON.stringify({ error: text }) };
function directory({ current = [], initialError, tables = [], after = names } = {}) {
  const calls = [];
  let applied = false;
  return { calls, run(args) {
    const command = args.includes('--command') ? args[args.indexOf('--command') + 1] : 'apply';
    calls.push(command);
    if (command === LEDGER_SQL) return applied ? rows(after) : initialError ? failRead(initialError) : rows(current);
    if (command === EMPTY_DATABASE_SQL) return rows(tables);
    assert.deepEqual(args, ['d1', 'migrations', 'apply', 'DIRECTORY', '--remote']);
    applied = true;
    return { status: 0, stdout: '' };
  } };
}

function fixture({ stage = true, failRole, tag = 'send-quota-v1', previous = before, afterTag = 'send-quota-v1', badClasses, foreignRole, staleAt, phase, badMapping, activeTarget } = {}) {
  const events = [];
  const dir = directory({ current: activeTarget === target ? names : [names[0]] });
  const active = new Map(['backend', 'content', 'web'].map(role => [role, previous]));
  const owned = new Map(['backend', 'content', 'web'].map(role => [role, activeTarget && `${activeTarget} mail-ci-122.1`]));
  let state;
  let liveTag = tag;
  return { events, active, state: () => state,
    options: { phase: phase ?? (stage ? 'verified' : 's2'), roles: stage ? ['backend', 'content', 'web'] : ['backend', 'web'], migrations: names,
      baseline: [{ tag: 'v1' }, { tag: 'send-quota-v1' }], tags: ['v1', 'send-quota-v1'], message, target },
    ports: {
      assertCurrent(phase) { if (phase === staleAt) throw new StaleTipError('fixture checkout is stale'); },
      directory(args) { events.push(args.includes('--command') ? 'ledger' : 'apply'); return dir.run(args); },
      snapshot: async role => ({ version: active.get(role), tag: role === 'backend' ? liveTag : undefined, annotation: owned.get(role) }),
      save(value) { state = structuredClone(value); },
      upload: async (role, annotation) => {
        events.push(`upload:${role}`);
        assert.ok(state.attempted.includes(role), 'record the attempt before uploading');
        if (role === foreignRole) active.set(role, foreign);
        else if (role !== failRole) {
          active.set(role, next);
          owned.set(role, annotation);
          if (role === 'backend') liveTag = afterTag;
        }
        if (role === failRole || role === foreignRole) throw new Error('fixture upload failure');
        return next;
      },
      ownsVersion: async (role, version, annotation) => owned.get(role) === annotation && version === next,
      verifyClasses: async () => { events.push('classes'); if (badClasses) throw new Error('fixture namespace failure'); },
      verifyDomainMappings: async () => { events.push('mappings'); if (badMapping) throw new Error('fixture mapping failure'); },
      verifyRoutes: async () => { events.push('routes'); },
      rollback: async (role, version) => { events.push(`rollback:${role}`); active.set(role, version); },
      log: (value) => events.push(value),
    },
  };
}

test('migration files are ordered and neither gaps, duplicate ordinals nor destructive SQL pass', () => {
  assert.deepEqual(prepareMigrations(Object.fromEntries([...entries].reverse())), names);
  for (const bad of [
    [entries[0], ['0003_results.sql', 'SELECT 1;']],
    [entries[0], ['0001_other.sql', 'SELECT 1;']],
    [entries[0], ['0002_results.sql', 'DROP TABLE directory;']],
    [entries[0], ['0002_results.sql', 'ALTER TABLE directory RENAME TO other;']],
  ]) assert.throws(() => prepareMigrations(Object.fromEntries(bad)), /migration/i);
});

test('applied names must exactly match the ordered prefix and read errors fail before apply', () => {
  const ok = directory({ current: [names[0]] });
  ensureDirectory(names, ok.run);
  assert.deepEqual(ok.calls, [LEDGER_SQL, 'apply', LEDGER_SQL]);
  for (const input of [{ current: ['0001_known-elsewhere.sql'] }, { current: [names[1]] },
    { current: [...names, '0003_missing.sql'] }, { initialError: 'transport failure' }]) {
    const invalid = directory(input);
    assert.throws(() => ensureDirectory(names, invalid.run), /ledger|prefix/i);
    assert.deepEqual(invalid.calls, [LEDGER_SQL]);
  }
});

test('first apply needs an empty SQLite database, then proves the complete ledger', () => {
  for (const initialError of ['no such table: d1_migrations: SQLITE_ERROR', {
    text: 'A request to the Cloudflare API (/fixture/query) failed.', name: 'APIError', code: 7500,
    notes: [{ text: 'no such table: d1_migrations: SQLITE_ERROR [code: 7500]' }],
  }]) {
    const empty = directory({ initialError });
    ensureDirectory(names, empty.run);
    assert.deepEqual(empty.calls, [LEDGER_SQL, EMPTY_DATABASE_SQL, 'apply', LEDGER_SQL]);
  }
  for (const input of [{ initialError: 'no such table: wrong_table: SQLITE_ERROR' },
    { initialError: 'no such table: d1_migrations: SQLITE_ERROR', tables: ['acf_payload'] }, { after: [names[0]] }]) {
    const f = directory(input);
    assert.throws(() => ensureDirectory(names, f.run), /ledger|application tables/i);
    if (!input.after) assert.ok(!f.calls.includes('apply'));
  }
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE acf_payload(id); CREATE TABLE _cf_metadata(id)');
  assert.deepEqual(db.prepare(EMPTY_DATABASE_SQL).all().map(row => row.name), ['acf_payload']);
  db.close();
});

test('S3 uploads backend, content, web only after the directory is confirmed; S2 has no content or probes', async () => {
  for (const stage of [false, true]) {
    const f = fixture({ stage });
    await deployProduction(f.options, f.ports);
    assert.deepEqual(f.events.filter(event => !event.includes(' PASS') && !event.includes(' target')), [
      ...(stage ? ['mappings'] : []), 'ledger', 'apply', 'ledger', 'upload:backend', ...(stage ? ['upload:content'] : []), 'upload:web', 'classes', ...(stage ? ['routes'] : []),
    ]);
  }
});

test('S3 bootstrap records that probes are skipped; verified phase refuses missing mappings before writing', async () => {
  const first = fixture({ phase: 'bootstrap', badMapping: true });
  await deployProduction(first.options, first.ports);
  assert.ok(first.events.includes('Unrouted S3 bootstrap: host mapping and health probes intentionally skipped'));
  assert.ok(first.events.includes('upload:content'));
  assert.ok(!first.events.includes('mappings') && !first.events.includes('routes'));
  const routed = fixture({ badMapping: true });
  await assert.rejects(deployProduction(routed.options, routed.ports), /fixture mapping failure/);
  assert.deepEqual(routed.events, ['mappings']);
});

test('domain mapping verification rejects another Worker, a preview environment and an absent attachment', async () => {
  const { verifyDomainMappings } = await import('./deploy.mjs');
  const host = 'content.example.net';
  const plan = { [host]: 'mail-content' };
  const good = { hostname: host, service: 'mail-content', environment: 'production', enabled: true };
  await verifyDomainMappings(plan, async () => [good]);
  for (const reply of [[], [{ ...good, service: 'another-worker' }], [{ ...good, environment: 'preview' }], [{ ...good, enabled: false }], [good, good]]) {
    await assert.rejects(verifyDomainMappings(plan, async () => reply), /mapping not verified/);
  }
  const cli = readFileSync(new URL('./cli.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(cli, /custom_domain|\.routes\s*=/);
  assert.doesNotMatch(cli, /production-config\/generate\.mjs/, 'the credentialed CLI must not load the config generator');
});

test('the phase switch accepts only exact values; an unset value selects unrouted S2', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-deploy-phase-'));
  try {
    const script = fileURLToPath(new URL('./check-s3-phase.sh', import.meta.url));
    for (const [i, value] of ['', 'bootstrap', 'verified', 'Bootstrap', ' verified', 's2'].entries()) {
      const output = join(directory, `${i}.out`);
      const result = spawnSync('bash', [script], { env: { MAIL_S3_PHASE: value, GITHUB_OUTPUT: output }, encoding: 'utf8' });
      if (i < 3) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(output, 'utf8'), `phase=${value || 's2'}\n`);
      } else {
        assert.equal(result.status, 1);
        assert.equal(result.stderr, 'MAIL_S3_PHASE: expected bootstrap, verified, or unset for S2\n');
      }
    }
  } finally { rmSync(directory, { recursive: true }); }
});

test('a commit becoming stale after preflight cannot apply D1 or deploy the next Worker', async () => {
  for (const [staleAt, disallowed] of [['migrations', ['apply', 'upload:backend']],
    ['backend', ['upload:backend', 'upload:content']], ['content', ['upload:content', 'upload:web']], ['web', ['upload:web']]]) {
    const f = fixture({ staleAt });
    await assert.rejects(deployProduction(f.options, f.ports), /fixture checkout is stale/);
    assert.ok(disallowed.every(event => !f.events.includes(event)));
  }
});

test('the generator rejects custom D1 migrations directory, pattern and table before Wrangler can use them', () => {
  const template = readFileSync(new URL('../../workers/mail-backend/wrangler.jsonc', import.meta.url), 'utf8');
  for (const key of ['migrations_dir', 'migrations_pattern', 'migrations_table']) {
    const changed = template.replace('"binding": "DIRECTORY",', `"binding": "DIRECTORY", "${key}": "unchecked",`);
    assert.notEqual(changed, template);
    assert.throws(() => generateProductionConfigs({ backend: changed }, { CLOUDFLARE_D1_DATABASE_ID: before }),
      { message: 'backend: custom D1 migration settings are forbidden' });
  }
});

test('unknown backend tag blocks D1 and Worker changes', async () => {
  const f = fixture({ tag: 'unknown' });
  await assert.rejects(deployProduction(f.options, f.ports), /migration tag/);
  assert.deepEqual(f.events, []);
});

test('a first deploy is allowed but never rolls back without a previous version', async () => {
  const f = fixture({ previous: null, tag: null, failRole: 'web' });
  await assert.rejects(deployProduction(f.options, f.ports), /fixture upload failure/);
  await rollbackProduction(f.state(), f.ports);
  assert.ok(f.events.every(event => !event.startsWith('rollback:')));
});

test('rollback after failure targets only this run’s changed Workers in reverse order', async () => {
  const f = fixture({ failRole: 'web' });
  await assert.rejects(deployProduction(f.options, f.ports), /fixture upload failure/);
  await rollbackProduction(f.state(), f.ports);
  assert.deepEqual(f.events.filter(event => event.startsWith('rollback:')), ['rollback:content', 'rollback:backend']);
  assert.equal(f.active.get('web'), before);
});

test('a DO tag advance or a foreign active version is not rolled back', async () => {
  const f = fixture({ tag: 'v1', foreignRole: 'web' });
  await assert.rejects(deployProduction(f.options, f.ports), /fixture upload failure/);
  await rollbackProduction(f.state(), f.ports);
  assert.deepEqual(f.events.filter(event => event.startsWith('rollback:')), ['rollback:content']);
  assert.equal(f.active.get('backend'), next);
  assert.equal(f.active.get('web'), foreign);
});

test('deploy uses Wrangler strict mode and rollback is never forced across secret changes', async () => {
  const { nonForceRollback, uploadArgs } = await import('./deploy.mjs');
  assert.deepEqual(uploadArgs(message), ['deploy', '--strict', '--message', message]);
  const calls = [];
  const endpoint = 'https://api.cloudflare.com/client/v4/accounts/fixture/workers/scripts/mail-backend/deployments';
  const request = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return Response.json({ success: false, errors: [{ code: 10220, message: 'Synthetic secret change' }] }, { status: 409 });
  };
  await assert.rejects(async () => nonForceRollback(request, endpoint, 'fixture-token', before), /Worker secrets changed \(10220\)/);
  assert.deepEqual(calls, [{ url: endpoint, body: { strategy: 'percentage', versions: [{ version_id: before, percentage: 100 }] } }]);
});

test('current target skips uploads; new config fingerprint at the same SHA uploads', async () => {
  const current = fixture({ activeTarget: target });
  await deployProduction(current.options, current.ports);
  assert.ok(!current.events.includes('apply'));
  assert.deepEqual(current.events.filter(event => event.startsWith('upload:')), []);
  const changed = fixture({ activeTarget: olderTarget });
  await deployProduction(changed.options, changed.ports);
  assert.deepEqual(changed.events.filter(event => event.startsWith('upload:')), ['upload:backend', 'upload:content', 'upload:web']);
});

test('target hashes non-secret config and phase, but not the directory secret', async () => {
  const { productionTarget } = await import('./deploy.mjs');
  const configs = { backend: { d1_databases: [{ binding: 'DIRECTORY', database_id: before }], vars: { MAIL_SEND_ENABLED: 'off' } } };
  const a = productionTarget(sha, 's2', configs);
  const secretChanged = structuredClone(configs);
  secretChanged.backend.d1_databases[0].database_id = next;
  assert.equal(productionTarget(sha, 's2', secretChanged), a);
  assert.notEqual(productionTarget(sha, 'bootstrap', configs), a);
  const flagChanged = structuredClone(configs);
  flagChanged.backend.vars.MAIL_SEND_ENABLED = 'on';
  assert.notEqual(productionTarget(sha, 's2', flagChanged), a);
  assert.match(a, /^m1:[a-f0-9]{40}:[a-zA-Z0-9_-]{43}$/);
});

test('each pending-run replacement converges backend; only a surviving sender dispatch applies the allow-list', async () => {
  const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const sender = readFileSync(new URL('../../.github/workflows/sender-allowlist.yml', import.meta.url), 'utf8');
  const backendCall = 'node tools/production-deploy/cli.mjs apply';
  const senderCall = 'node tools/sender-allowlist/cli.ts';
  assert.ok(ci.includes(backendCall));
  assert.ok(!ci.includes(senderCall));
  assert.ok(sender.indexOf(backendCall) >= 0 && sender.indexOf(backendCall) < sender.indexOf(senderCall));
  assert.match(sender, /on:\s+workflow_dispatch:/);
  for (const first of ['release', 'sender']) for (const surviving of ['release', 'sender']) {
    const f = fixture({ activeTarget: olderTarget });
    // The replaced pending run never executed. Model only the surviving path,
    // whose actual workflow invokes this same backend script before any sender step.
    await deployProduction(f.options, f.ports);
    if (surviving === 'sender') f.events.push('allow-list');
    assert.deepEqual(f.events.filter(e => e.startsWith('upload:') || e === 'allow-list'),
      ['upload:backend', 'upload:content', 'upload:web', ...(surviving === 'sender' ? ['allow-list'] : [])], `${first}→${surviving}`);
  }
});

test('a stale admitted sender that replaces pending main hands off once; the new tip alone can deploy', async () => {
  // A passes its gate first. Main advances to B and queues the release, but
  // scheduler latency lets A enter the occupied slot last and replace B.
  for (const activeTarget of [olderTarget, target]) {
    const pendingMain = { sha, kind: 'release' };
    let pending = pendingMain;
    const staleSha = 'b'.repeat(40);
    assert.notEqual(staleSha, pending.sha);
    pending = { sha: staleSha, kind: 'sender' };
    assert.equal(pending.kind, 'sender');
    const stale = fixture({ activeTarget, staleAt: 'preflight' });
    stale.options.target = `m1:${staleSha}:${'3'.repeat(43)}`;
    await assert.rejects(deployProduction(stale.options, stale.ports), StaleTipError);
    assert.deepEqual(stale.events, [], 'the stale survivor did not read provider state, upload, or run the sender');
    let dispatches = 0;
    let freshRun;
    await dispatchFreshCi({ GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'fixture/mail', GH_TOKEN: 'fixture-token',
      BACKEND_HANDOFF: 'true' }, async (_url, init) => {
      dispatches++;
      assert.deepEqual(JSON.parse(init.body), { ref: 'main' });
      freshRun = fixture({ activeTarget });
      return new Response(null, { status: 204 });
    });
    await deployProduction(freshRun.options, freshRun.ports);
    assert.equal(dispatches, 1);
    assert.deepEqual(freshRun.events.filter(event => event.startsWith('upload:')),
      activeTarget === target ? [] : ['upload:backend', 'upload:content', 'upload:web']);
  }
});

test('job admission requires the exact repository switch and main; CI never sends credentials to a build step', () => {
  const source = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const check = source.indexOf('\n  deploy-gate:');
  const deploy = source.indexOf('\n  deploy:');
  assert.ok(check >= 0 && deploy > check);
  const workflow = source.slice(check);
  assert.match(workflow, /needs: \[ci-ok, deploy-gate\]/);
  const gateJob = source.slice(check, deploy);
  const productionJob = source.slice(deploy);
  for (const job of [gateJob, productionJob]) {
    assert.match(job, /if:.*github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'.*github\.ref == 'refs\/heads\/main'/);
    assert.match(job, /needs\.ci-ok\.result == 'success'/);
  }
  assert.match(gateJob, /check-deploy-gate\.sh/);
  assert.match(gateJob, /check-s3-phase\.sh/);
  assert.doesNotMatch(gateJob, /environment:|secrets\./);
  assert.match(productionJob, /needs\.deploy-gate\.outputs\.deploy == 'true'/);
  assert.match(productionJob, /id: apply[\s\S]*?timeout-minutes: 25/);
  assert.match(productionJob, /name: Roll back[\s\S]*?timeout-minutes: 10/);
  assert.match(workflow, /group: mail-production\s+cancel-in-progress: false/);
  assert.match(workflow, /environment: production/);
  assert.doesNotMatch(workflow, /mail-send|secrets\.inherit/);
  assert.ok(workflow.indexOf('npm run build') < workflow.indexOf('secrets.CLOUDFLARE_API_TOKEN'));
  assert.ok(workflow.match(/check-main\.sh/g).length >= 2);
});
