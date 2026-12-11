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
import { parse } from 'yaml';
import { workflowFixture } from './workflow-fixture.mjs';
import { generateProductionConfigs } from '../production-config/generate.mjs';
import { runtime } from './cli.mjs';
import { staffDirectoryBatch } from './staff-inbox.mjs';
import { verifyMailWebDns } from './web-dns.mjs';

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

function fixture({ stage = true, failRole, tag = 'send-quota-v1', previous = before, afterTag = 'send-quota-v1', badClasses, foreignRole, staleAt, phase, badMapping, activeTarget, staffPlacement = true } = {}) {
  const events = [];
  const dir = directory({ current: activeTarget === target ? names : [names[0]] });
  const roles = stage ? ['observability', 'backend', 'content', 'web'] : ['observability', 'backend', 'web'];
  const active = new Map(roles.map(role => [role, previous]));
  const owned = new Map(roles.map(role => [role, activeTarget && `${activeTarget} mail-ci-122.1`]));
  let state;
  let liveTag = tag;
  return { events, active, state: () => state,
    options: { phase: phase ?? (stage ? 'verified' : 's2'), roles, migrations: names,
      baseline: [{ tag: 'v1' }, { tag: 'send-quota-v1' }], tags: ['v1', 'send-quota-v1'], message, target },
    ports: {
      assertCurrent(phase) { if (phase === staleAt) throw new StaleTipError('fixture checkout is stale'); },
      directory(args) { events.push(args.includes('--command') ? 'ledger' : 'apply'); return dir.run(args); },
      snapshot: async role => ({ version: active.get(role), tag: role === 'backend' ? liveTag : undefined,
        annotation: owned.get(role), ...(role === 'backend' ? { staffPlacement } : {}) }),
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
      ensureTriggers: async () => {},
      provisionStaffDirectory: async () => {},
      verifyClasses: async () => { events.push('classes'); if (badClasses) throw new Error('fixture namespace failure'); },
      verifyRoutePreflight: async () => { events.push('preflight'); if (badMapping) throw new Error('fixture mapping failure'); },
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

test('migration diagnostics name the exact SQL restriction', () => {
  for (const [sql, detail] of [['DROP TABLE directory;', /DROP or RENAME/], ['ALTER TABLE directory RENAME TO other;', /DROP or RENAME/],
    [' ', /Empty migration/]]) assert.throws(() => prepareMigrations({ [entries[0][0]]: sql }), detail);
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

test('the private collector deploys before its callers in every phase', async () => {
  for (const stage of [false, true]) {
    const f = fixture({ stage });
    await deployProduction(f.options, f.ports);
    assert.deepEqual(f.events.filter(event => !event.includes(' PASS') && !event.includes(' target')), [
      ...(stage ? ['preflight'] : []), 'ledger', 'apply', 'ledger', 'upload:observability', 'upload:backend',
      ...(stage ? ['upload:content'] : []), 'upload:web', 'classes', ...(stage ? ['routes'] : []),
    ]);
  }
});

test('S3 bootstrap records that probes are skipped; verified phase refuses missing mappings before writing', async () => {
  const first = fixture({ phase: 'bootstrap', badMapping: true });
  await deployProduction(first.options, first.ports);
  assert.ok(first.events.includes('Unrouted S3 bootstrap: host mapping and health probes intentionally skipped'));
  assert.ok(first.events.includes('upload:content'));
  assert.ok(!first.events.includes('preflight') && !first.events.includes('routes'));
  const routed = fixture({ badMapping: true });
  await assert.rejects(deployProduction(routed.options, routed.ports), /fixture mapping failure/);
  assert.deepEqual(routed.events, ['preflight']);
});

test('staff inbox requires Access routing before writes and verifies it after deploy', async () => {
  const unstaged = fixture({ stage: false, staffPlacement: false });
  await assert.rejects(deployProduction({ ...unstaged.options, staff: true }, unstaged.ports), /stage staff mailbox storage/i);
  assert.deepEqual(unstaged.events, []);
  const missing = fixture({ stage: false, badMapping: true });
  await assert.rejects(deployProduction({ ...missing.options, staff: true }, missing.ports), /mapping failure/);
  assert.deepEqual(missing.events, ['preflight']);
  const routed = fixture({ stage: false });
  routed.ports.provisionStaffDirectory = async () => { routed.events.push('staff'); };
  await deployProduction({ ...routed.options, staff: true }, routed.ports);
  assert.deepEqual(routed.events.filter(entry => !entry.includes('PASS') && !entry.includes('target')),
    ['preflight', 'ledger', 'apply', 'ledger', 'staff', 'upload:observability', 'upload:backend', 'upload:web', 'classes', 'routes']);
});

test('staff directory provisions two inbound aliases and replaces only the selected roster', () => {
  const db = new DatabaseSync(':memory:');
  for (const migration of ['0001_directory.sql', '0016_staff_mailbox_access.sql']) {
    db.exec(readFileSync(new URL(`../../workers/mail-backend/migrations/${migration}`, import.meta.url), 'utf8'));
  }
  const scope = { MAIL_STAFF_WORKSPACE_ID: 'fixture', MAIL_STAFF_MAILBOX_ID: 'intake', MAIL_STAFF_INBOX_ENABLED: 'on' };
  const inactive = { ...scope, MAIL_STAFF_INBOX_ENABLED: 'off' };
  const input = subject => JSON.stringify({ domain: 'example.test', roster: [{ subject, email: 'staff@example.test', displayName: 'Test staff' }] });
  const apply = config => {
    const batch = staffDirectoryBatch(config, config.MAIL_STAFF_INBOX_ENABLED === 'on' ? input('staff-subject') : undefined);
    db.exec('BEGIN');
    try {
      for (const { sql, params } of batch) db.prepare(sql).run(...params);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  try {
    db.exec("INSERT INTO mailboxes VALUES ('elsewhere-box', 'elsewhere', 'u', 'x@other.test')");
    for (const row of ["INSERT INTO domains VALUES ('elsewhere-domain', 'elsewhere', 'example.test', 'primary', NULL, 'ready', 'off')",
      "INSERT INTO addresses VALUES ('support@example.test', 'elsewhere', 'mailbox', 'elsewhere-box', 'alias', 'inactive')"]) {
      db.exec(row);
      assert.throws(() => apply(scope), /constraint/i);
      db.exec('DELETE FROM addresses; DELETE FROM domains');
    }
    db.exec('DELETE FROM mailboxes');
    apply({});
    apply(inactive);
    db.exec("INSERT INTO mailboxes VALUES ('intake', 'fixture', 'old-user', 'privacy@example.test')");
    assert.throws(() => apply(inactive), /constraint/i);
    assert.throws(() => apply(scope), /constraint/i);
    db.exec("DELETE FROM mailboxes WHERE id = 'intake'");
    apply(scope);
    db.exec("UPDATE staff_mailbox_access SET access_subject = 'previous-staff'");
    apply(scope);
    assert.deepEqual(db.prepare('SELECT address_norm FROM addresses ORDER BY address_norm').all().map(row => row.address_norm),
      ['privacy@example.test', 'support@example.test']);
    assert.equal(db.prepare('SELECT access_subject FROM staff_mailbox_access').get().access_subject, 'staff-subject');
    apply(inactive);
    assert.throws(() => apply({}), /constraint/i);
    assert.throws(() => apply({ ...inactive, MAIL_STAFF_MAILBOX_ID: 'other' }), /constraint/i);
    assert.throws(() => apply({ ...scope, MAIL_STAFF_WORKSPACE_ID: 'foreign' }), /constraint/i);
    db.exec("INSERT INTO mailboxes VALUES ('other', 'fixture', 'other-user', 'other@example.test')");
    assert.throws(() => apply(scope), /constraint/i);
    assert.throws(() => apply(inactive), /constraint/i);
    assert.equal(db.prepare('SELECT count(*) AS n FROM domains').get().n, 1);
    assert.throws(() => staffDirectoryBatch(scope, '{"domain":"example.test","roster":[]}'), /invalid staff directory roster/i);
  } finally { db.close(); }
});

test('a failed web DNS check reports a fixed message, never the resolver or provider payload', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('fixture-resolver-payload'); });
  await assert.rejects(verifyMailWebDns('mail.example.test'), { message: 'Mail-web public DNS lookup failed' });
  t.mock.method(globalThis, 'fetch', async input => new URL(input).hostname === 'cloudflare-dns.com'
    ? Response.json({ Status: 0, TC: false, Answer: [{ type: 1, data: '192.0.2.1' }] })
    : new Response('fixture-provider-payload', { status: 500 }));
  await assert.rejects(verifyMailWebDns('mail.example.test'), { message: 'Cloudflare public IP ranges could not be fetched' });
});

test('an inactive staff scope must pass the placement guard before any upload', async () => {
  const inactive = fixture({ stage: false });
  inactive.ports.provisionStaffDirectory = async () => { throw new Error('fixture placement conflict'); };
  await assert.rejects(deployProduction(inactive.options, inactive.ports), /placement conflict/);
  assert.ok(!inactive.events.some(entry => entry.startsWith('upload:')));
});

test('staff placement is verified against the active backend version bindings', async t => {
  const staffScope = { MAIL_STAFF_WORKSPACE_ID: 'fixture', MAIL_STAFF_MAILBOX_ID: 'intake' };
  const bindings = Object.entries(staffScope).map(([name, text]) => ({ name, type: 'plain_text', text }));
  let versionBindings = bindings;
  t.mock.method(globalThis, 'fetch', async input => {
    const path = new URL(input).pathname;
    const result = path.endsWith('/deployments') ? { deployments: [{ versions: [{ version_id: before, percentage: 100 }] }] }
      : path.endsWith(`/versions/${before}`) ? { resources: { bindings: versionBindings } }
      : { default_environment: { script: { migration_tag: 'send-quota-v1' } } };
    return Response.json({ success: true, result });
  });
  const ports = runtime(tmpdir(), {}, undefined, {
    staffScope, environment: { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-fixture-token' },
  });
  assert.equal((await ports.snapshot('backend')).staffPlacement, true);
  for (const invalid of [[], [bindings[0]], [...bindings, bindings[0]], [bindings[0], { ...bindings[1], text: 'wrong' }]]) {
    versionBindings = invalid;
    assert.equal((await ports.snapshot('backend')).staffPlacement, false);
  }
});

test('verified release requires the Cloudflare mappings and public DNS before D1 or upload', async t => {
  const domains = { 'content.example.net': 'mail-content', 'mail.example.com': 'kofra-mail-web', 'files.example.com': 'mail-content' };
  const mailHost = 'mail.example.com';
  const a = { type: 1, data: '192.0.2.1' };
  const aaaa = { type: 28, data: '2001:db8:1::1' };
  const answer = (...Answer) => ({ Status: 0, TC: false, Answer });
  const ranges = { success: true, result: { ipv4_cidrs: ['192.0.2.0/24'], ipv6_cidrs: ['2001:db8:1::/48'] } };
  const cases = [
    { name: 'missing mapping', mapping: [], error: /mapping not verified/ },
    { name: 'wrong mapping', mapping: [{ hostname: mailHost, service: 'mail-content', environment: 'production', enabled: true }], error: /mapping not verified/ },
    { name: 'NXDOMAIN', ipv4: { Status: 3 }, error: /missing from public DNS/ },
    { name: 'no addresses in either family', ipv4: answer(), ipv6: answer(), error: /no A or AAAA records/ },
    { name: 'wrong IPv4 mixed with an edge record', ipv4: answer(a, { ...a, data: '198.51.100.1' }), error: /outside Cloudflare edge ranges/ },
    { name: 'wrong IPv6 alongside healthy IPv4', ipv6: answer({ ...aaaa, data: '2001:db8:2::1' }), error: /outside Cloudflare edge ranges/ },
    { name: 'IPv4-mapped IPv6 outside the IPv6 ranges', ipv6: answer({ ...aaaa, data: '::ffff:192.0.2.1' }), error: /outside Cloudflare edge ranges/ },
    { name: 'resolver failure', ipv4: { Status: 2 }, error: /invalid or unsuccessful answer/ },
    { name: 'truncated response', ipv6: { ...answer(aaaa), TC: true }, error: /invalid or unsuccessful answer/ },
    { name: 'malformed ranges', ranges: { success: true, result: { ...ranges.result, ipv6_cidrs: ['2001:db8::/129'] } }, error: /IP ranges could not be verified/ },
    { name: 'healthy IPv4 only', ipv6: answer() },
    { name: 'healthy IPv6 only', ipv4: answer() },
    { name: 'healthy dual stack' },
  ];
  for (const scenario of cases) await t.test(scenario.name, async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (input, options) => {
      const url = new URL(input);
      const hostname = url.searchParams.get('hostname');
      if (url.pathname.endsWith('/workers/domains')) {
        calls.push(`mapping:${hostname}`);
        assert.ok(Object.hasOwn(domains, hostname));
        assert.equal(options.headers.authorization, 'Bearer synthetic-fixture-token');
        const reply = (hostname === mailHost && scenario.mapping) ||
          [{ hostname, service: domains[hostname], environment: 'production', enabled: true }];
        return Response.json({ success: true, result: reply });
      }
      assert.equal(options.headers.authorization, undefined);
      assert.equal(options.redirect, 'error');
      if (url.href === 'https://api.cloudflare.com/client/v4/ips') {
        calls.push('ranges');
        return Response.json(scenario.ranges ?? ranges);
      }
      assert.equal(url.origin + url.pathname, 'https://cloudflare-dns.com/dns-query');
      assert.equal(url.searchParams.get('name'), mailHost);
      const type = url.searchParams.get('type');
      calls.push(type);
      assert.ok(type === 'A' || type === 'AAAA');
      assert.equal(options.headers.accept, 'application/dns-json');
      return Response.json(type === 'A' ? scenario.ipv4 ?? answer(a) : scenario.ipv6 ?? answer(aaaa));
    });
    const f = fixture();
    f.ports.verifyRoutePreflight = runtime(tmpdir(), domains, undefined, { environment: {
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-fixture-token',
    } }).verifyRoutePreflight;
    if (scenario.error) {
      await assert.rejects(deployProduction(f.options, f.ports), scenario.error);
      assert.deepEqual(f.events, []);
      assert.equal(f.state(), undefined);
    } else {
      await deployProduction(f.options, f.ports);
      assert.ok(f.events.includes('apply') && f.events.includes('routes'));
    }
    if (scenario.mapping) {
      assert.deepEqual(calls, ['mapping:content.example.net', 'mapping:mail.example.com']);
    } else {
      assert.deepEqual(calls.slice(0, 5), [...Object.keys(domains).map(host => `mapping:${host}`), 'A', 'AAAA']);
    }
  });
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

test('a DIRECTORY name collision is refused by both generation and release preflight', async () => {
  const template = readFileSync(new URL('../../workers/mail-backend/wrangler.jsonc', import.meta.url), 'utf8');
  const marker = '"d1_databases": [';
  const offset = template.indexOf(marker) + marker.length;
  const decoy = { binding: 'OTHER', database_name: 'DIRECTORY', database_id: foreign };
  assert.ok(offset >= marker.length);
  const changed = `${template.slice(0, offset)}${JSON.stringify(decoy)}, ${template.slice(offset)}`;
  assert.throws(() => generateProductionConfigs({ backend: changed }, { CLOUDFLARE_D1_DATABASE_ID: before }), /ambiguous DIRECTORY/);
  const { deploymentInputs } = await import('./cli.mjs');
  const data = {
    observability: { name: 'mail-observability', workers_dev: false, preview_urls: false },
    backend: { name: 'mail-backend', workers_dev: false, preview_urls: false, migrations: [],
      d1_databases: [decoy, { binding: 'DIRECTORY', database_id: before }] },
    web: { name: 'kofra-mail-web', workers_dev: false, preview_urls: false, vars: { MAIL_CONTENT_ENABLED: 'off' } },
  };
  assert.throws(() => deploymentInputs('s2', role => data[role]), /ambiguous DIRECTORY/);
  data.backend.d1_databases.shift();
  assert.equal(deploymentInputs('s2', role => data[role]).directoryId, before);
});

test('a previously activated backend with missing triggers is repaired on retry without re-uploading', async () => {
  const f = fixture({ stage: false, previous: null, tag: null });
  const upload = f.ports.upload;
  let missing = true;
  f.ports.upload = async (role, annotation) => {
    const version = await upload(role, annotation);
    if (role === 'backend') throw new Error('fixture failed after activation');
    return version;
  };
  f.ports.ensureTriggers = async role => {
    if (role === 'backend' && missing) {
      missing = false;
      f.events.push('repair:backend');
    }
  };
  await assert.rejects(deployProduction(f.options, f.ports), /fixture failed after activation/);
  await rollbackProduction(f.state(), f.ports);
  assert.equal(f.active.get('backend'), next);
  f.events.length = 0;
  await deployProduction({ ...f.options, message: 'mail-ci-124.1' }, f.ports);
  assert.equal(missing, false);
  assert.ok(f.events.indexOf('repair:backend') < f.events.indexOf('backend: already at target PASS'));
  assert.deepEqual(f.events.filter(e => e.startsWith('upload:')), ['upload:web']);
});

test('active version changed after preflight refuses without uploading', async () => {
  const f = fixture();
  const snapshot = f.ports.snapshot;
  let reads = 0;
  f.ports.snapshot = async role => {
    const info = await snapshot(role);
    return role === 'observability' && ++reads === 2 ? { ...info, version: foreign } : info;
  };
  await assert.rejects(deployProduction(f.options, f.ports), /active version changed after preflight/);
  assert.ok(f.events.every(e => !e.startsWith('upload:')));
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
  assert.deepEqual(f.events.filter(event => event.startsWith('rollback:')), ['rollback:content', 'rollback:backend', 'rollback:observability']);
  assert.equal(f.active.get('web'), before);
  assert.ok(f.events.includes('backend: Worker version rollback PASS; triggers and migrations were not restored'));
});

test('a DO tag advance or a foreign active version is not rolled back', async () => {
  const f = fixture({ tag: 'v1', foreignRole: 'web' });
  await assert.rejects(deployProduction(f.options, f.ports), /fixture upload failure/);
  await rollbackProduction(f.state(), f.ports);
  assert.deepEqual(f.events.filter(event => event.startsWith('rollback:')), ['rollback:content', 'rollback:observability']);
  assert.equal(f.active.get('backend'), next);
  assert.equal(f.active.get('web'), foreign);
});

test('Wrangler strict refusal is clear and rollback uses the non-forcing versions command', async () => {
  const { rollbackWithWrangler, uploadArgs, checkUploadResult } = await import('./deploy.mjs');
  assert.deepEqual(uploadArgs(message), ['deploy', '--strict', '--message', message]);
  assert.throws(() => checkUploadResult('backend', { status: 0,
    stderr: 'Aborting the upload operation because of conflicts. To override and upload anyway, remove the `--strict` flag' }),
  /backend: Wrangler strict mode refused the upload; resolve remote conflicts/);
  const calls = [];
  assert.throws(() => rollbackWithWrangler(args => {
    calls.push(args);
    return { status: 1, stderr: 'Synthetic secret change [code: 10220]' };
  }, before, message), /Worker secrets changed \(10220\)/);
  assert.deepEqual(calls, [['versions', 'deploy', `${before}@100%`, '--yes', '--message', `Rollback ${message}`]]);
});

test('current target skips uploads; new config fingerprint at the same SHA uploads', async () => {
  const current = fixture({ activeTarget: target });
  await deployProduction(current.options, current.ports);
  assert.ok(!current.events.includes('apply'));
  assert.deepEqual(current.events.filter(event => event.startsWith('upload:')), []);
  const changed = fixture({ activeTarget: olderTarget });
  await deployProduction(changed.options, changed.ports);
  assert.deepEqual(changed.events.filter(event => event.startsWith('upload:')), uploads);
});

test('current target with an earlier live DO tag still uploads the backend', async () => {
  const f = fixture({ activeTarget: target, tag: 'v1' });
  await deployProduction(f.options, f.ports);
  assert.deepEqual(f.events.filter(event => event.startsWith('upload:')), ['upload:backend']);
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
  assert.throws(() => productionTarget(sha, 's2', { backend: { vars: { LINK_CRED_KEK: 'fixture-value-never-log' } } }),
    { message: 'Credential field in deployment target input' });
});

function executeWorkflow(t, kind, f, { captured = sha, tip = () => sha, verifyCi = () => true, prepareSender, inputMode } = {}) {
  const run = workflowFixture({ kind, sha: captured, tip, verifyCi, prepareSender, inputMode,
    deploy: () => deployProduction(f.options, f.ports),
    sender: mode => f.events.push(`allow-list:${mode}`),
  });
  t.after(() => run.close());
  return run;
}
const writes = f => f.events.filter(event => event.startsWith('upload:') || event.startsWith('allow-list:'));
const uploads = ['upload:observability', 'upload:backend', 'upload:content', 'upload:web'];

test('workflow conditions: all four pending replacements converge backend; only the surviving sender promotes', async t => {
  for (const first of ['release', 'sender']) for (const surviving of ['release', 'sender']) {
    const displaced = fixture();
    const f = fixture({ activeTarget: olderTarget });
    const firstRun = executeWorkflow(t, first, displaced);
    const survivingRun = executeWorkflow(t, surviving, f);
    assert.equal(await firstRun.prepare(), true);
    assert.equal(await survivingRun.prepare(), true);
    // GitHub keeps one pending run per concurrency group: both qualified, only the last executes.
    await survivingRun.finish();
    assert.deepEqual(displaced.events, []);
    assert.deepEqual(writes(f), [...uploads, ...(surviving === 'sender' ? ['allow-list:deploy'] : [])], `${first}→${surviving}`);
    assert.deepEqual(survivingRun.events, []);
  }
});

test('workflow conditions: either current path skips uploads; unverified sender CI never joins the slot', async t => {
  for (const kind of ['release', 'sender']) {
    const f = fixture({ activeTarget: target });
    const run = executeWorkflow(t, kind, f);
    assert.equal(await run.prepare(), true);
    await run.finish();
    assert.deepEqual(writes(f), kind === 'sender' ? ['allow-list:deploy'] : []);
    assert.deepEqual(run.events, []);
  }
  const f = fixture();
  const run = executeWorkflow(t, 'sender', f, { verifyCi: () => false });
  assert.equal(await run.prepare(), false);
  await run.finish();
  assert.equal(run.completed['verify-ci'].result, 'failure');
  assert.deepEqual(f.events, []);
  assert.deepEqual(run.events, []);
});

test('workflow conditions: a stale sender survivor hands off once without uploading or promoting', async t => {
  const staleSha = 'b'.repeat(40);
  for (const kind of ['sender']) for (const activeTarget of [olderTarget, target]) {
    let tip = staleSha;
    const stale = fixture({ activeTarget });
    const run = executeWorkflow(t, kind, stale, { captured: staleSha, tip: () => tip });
    assert.equal(await run.prepare(), true);
    tip = sha;
    const displaced = fixture({ activeTarget });
    const pendingMain = executeWorkflow(t, 'release', displaced);
    assert.equal(await pendingMain.prepare(), true);
    await run.finish();
    assert.deepEqual(displaced.events, []);
    assert.deepEqual(stale.events, []);
    assert.deepEqual(run.events, ['dispatch:main']);
    const f = fixture({ activeTarget });
    const fresh = executeWorkflow(t, 'fresh', f);
    assert.equal(await fresh.prepare(), true);
    await fresh.finish();
    assert.deepEqual(writes(f), activeTarget === target ? [] : uploads);
    assert.deepEqual(fresh.events, []);
  }
});

test('workflow conditions: before the slot, confirmed stale hands off but failing ls-remote fails without dispatch', async t => {
  for (const kind of ['sender']) for (const mode of ['stale', 'unverifiable']) {
    const gate = 'gate';
    const f = fixture();
    const run = executeWorkflow(t, kind, f, { tip: () => mode === 'stale' ? 'b'.repeat(40) : '' });
    assert.equal(await run.prepare(), false, `${kind} ${mode} must not take the slot`);
    await run.finish();
    assert.equal(run.completed[gate].result, mode === 'stale' ? 'success' : 'failure');
    assert.deepEqual(run.events, mode === 'stale' ? ['dispatch:main'] : []);
    assert.deepEqual(f.events, []);
  }
});

test('workflow conditions: stale sender dry runs fail at every tip check without writes or handoff', async t => {
  for (const [staleAt, job, admits] of [[1, 'gate', false], [2, 'sender-allowlist', true], [3, 'sender-allowlist', true]]) {
    await t.test(`tip check ${staleAt}`, async t => {
      const f = fixture();
      let checks = 0;
      const run = executeWorkflow(t, 'sender', f, { inputMode: 'dry-run', tip: () => ++checks < staleAt ? sha : 'b'.repeat(40) });
      assert.equal(await run.prepare(), admits);
      await run.finish();
      assert.equal(run.completed[job].result, 'failure');
      assert.deepEqual(f.events, []);
      assert.deepEqual(run.events, []);
    });
  }
});

test('workflow conditions: a current sender dry run reaches the count step only', async t => {
  const f = fixture();
  const run = executeWorkflow(t, 'sender', f, { inputMode: 'dry-run' });
  assert.equal(await run.prepare(), true);
  await run.finish();
  assert.equal(run.completed['sender-allowlist'].result, 'success');
  assert.deepEqual(f.events, ['allow-list:dry-run']);
  assert.deepEqual(run.events, []);
});

test('workflow conditions: sender becoming stale during exact-SHA CI verification never enters the slot', async t => {
  let tip = sha;
  const f = fixture();
  const run = executeWorkflow(t, 'sender', f, {
    tip: () => tip,
    verifyCi(checked) {
      assert.equal(checked, sha);
      tip = 'b'.repeat(40);
      return true;
    },
  });
  assert.equal(await run.prepare(), false);
  await run.finish();
  assert.deepEqual(f.events, []);
  assert.deepEqual(run.events, ['dispatch:main']);
});

test('workflow conditions: a failed send configuration cannot prevent the backend release from converging', async t => {
  const f = fixture();
  const run = executeWorkflow(t, 'sender', f, { prepareSender() { throw new Error('fixture refuses send config'); } });
  assert.equal(await run.prepare(), true);
  await run.finish();
  assert.deepEqual(writes(f), uploads);
  assert.equal(run.completed['sender-allowlist'].result, 'failure');
});

test('sender setup and root install timeouts reserve time for rollback', () => {
  const steps = parse(readFileSync(new URL('../../.github/workflows/sender-allowlist.yml', import.meta.url), 'utf8')).jobs['sender-allowlist'].steps;
  assert.equal(steps.find(step => step.uses?.startsWith('actions/setup-node@'))['timeout-minutes'], 4);
  assert.equal(steps.find(step => step.run === 'npm ci --ignore-scripts --no-audit --no-fund')['timeout-minutes'], 5);
});

test('every push to main deploys production with no switch, gate or approval ahead of it', () => {
  const source = readFileSync(new URL('../../.github/workflows/deploy-production.yml', import.meta.url), 'utf8');
  const workflow = parse(source);
  assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push, { branches: ['main'] });
  assert.equal(workflow.on.workflow_dispatch?.inputs, undefined);
  assert.equal(workflow.concurrency, undefined);
  assert.deepEqual(Object.keys(workflow.jobs), ['deploy']);
  const job = workflow.jobs.deploy;
  assert.deepEqual(job.concurrency, { group: 'mail-production', 'cancel-in-progress': false });
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  assert.equal(job.needs, undefined);
  assert.deepEqual(job.environment, { name: 'production' });
  assert.equal(job['timeout-minutes'], 15);
  assert.deepEqual(job.permissions, { contents: 'read', statuses: 'write' });
  assert.doesNotMatch(source, /MAIL_DEPLOY|workflow_run|schedule:|mail-send|secrets\.inherit|check-ci|check-main|handoff/);
  const apply = job.steps.find(step => step.id === 'apply');
  assert.equal(apply['timeout-minutes'], 4);
  assert.equal(job.steps.find(step => step.name?.startsWith('Roll back'))['timeout-minutes'], 10);
  assert.ok(apply['timeout-minutes'] + 10 <= job['timeout-minutes'], 'apply plus rollback fits the job timeout');
  assert.match(job.steps.at(-1).with.script, /context: "deploy \/ production"/);
});

for (const [workflowFile, jobName] of [['deploy-production.yml', 'deploy'], ['sender-allowlist.yml', 'sender-allowlist']]) {
  test(`${workflowFile}: deployment builds before API credentials are made available`, () => {
    const credential = /CLOUDFLARE_(?:ACCOUNT_ID|API_TOKEN)/i;
    const workflow = parse(readFileSync(new URL(`../../.github/workflows/${workflowFile}`, import.meta.url), 'utf8'));
    const { env, steps } = workflow.jobs[jobName];
    const build = steps.findIndex(step => step.id === 'build');
    assert.ok(build >= 0 && steps[build].run?.trim(), 'deployment must have an explicit build step');
    assert.equal(steps.filter(step => step.id === 'build').length, 1);
    for (const inherited of [workflow.env, env]) assert.doesNotMatch(JSON.stringify(inherited ?? {}), credential);
    const firstCredential = steps.findIndex(step => credential.test(JSON.stringify(step)));
    assert.ok(firstCredential > build, 'the first API credentials must be scoped to a step after the build');
  });
}
