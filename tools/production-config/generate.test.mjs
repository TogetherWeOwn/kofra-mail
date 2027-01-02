import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { unstable_readConfig } from 'wrangler';
import { EXPECTED_BUCKETS } from '../limiter-verify/expected-buckets.ts';
import * as generator from './generate.mjs';
const { generateProductionConfigs } = generator;

const paths = generator.TEMPLATE_PATHS;
const templates = () => Object.fromEntries(Object.entries(paths).map(([role, path]) => [
  role, readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'),
]));
const rates = Object.fromEntries(Object.values(EXPECTED_BUCKETS).map(({ binding }, i) => [binding, String(920001 + i)]));
const directoryId = 'a1111111-b222-4333-8444-c55555555555';
const placeholder = '00000000-0000-0000-0000-000000000000';
const inputs = {
  CLOUDFLARE_D1_DATABASE_ID: directoryId,
  MAIL_RATE_NAMESPACE_IDS: JSON.stringify(rates),
};
const staff = {
  MAIL_BACKEND_ENABLED: 'on', MAIL_STAFF_INBOX_ENABLED: 'on', MAIL_STAFF_WORKSPACE_ID: 'fixture',
  MAIL_SWEEP_ENABLED: 'on', MAIL_RECOVERY_ENABLED: 'on',
  MAIL_STAFF_MAILBOX_ID: 'intake', MAIL_ACCESS_ISSUER: 'https://fixture.cloudflareaccess.com', MAIL_ACCESS_AUDIENCE: 'a'.repeat(64),
};

test('staff inbox requires an explicit scope and stays inbound only', () => {
  const { backend, web } = generateProductionConfigs(templates(), { ...inputs, ...staff }).configs;
  assert.equal(backend.vars.MAIL_STAFF_INBOX_ENABLED, 'on');
  assert.equal(web.vars.MAIL_STAFF_MAILBOX_ID, 'intake');
  assert.equal(web.vars.MAIL_ACCESS_AUDIENCE, staff.MAIL_ACCESS_AUDIENCE);
  assert.equal(web.vars.MAIL_LOCAL_API, 'off');
  assert.equal(backend.vars.MAIL_SEND_ENABLED, 'off');
  assert.equal(web.vars.MAIL_CONTENT_ENABLED, 'off');
  for (const flag of ['MAIL_SEND_ENABLED', 'MAIL_DRAFT_UPLOADS_ENABLED', 'MAIL_CONTENT_ENABLED']) {
    assert.throws(() => generateProductionConfigs(templates(), { ...inputs, ...staff, [flag]: 'on' }), /requires inbound-only mode/);
  }
  assert.throws(() => generateProductionConfigs(templates(), { ...inputs, ...staff, MAIL_ACCESS_AUDIENCE: 'wrong' }), /requires an Access issuer and audience/);
  assert.throws(() => generateProductionConfigs(templates(), { ...inputs, ...staff, MAIL_STAFF_MAILBOX_ID: undefined }), /requires a valid workspace and mailbox ID/);
  assert.throws(() => generateProductionConfigs(templates(), { ...inputs, ...staff, MAIL_SWEEP_ENABLED: 'off' }), /requires case cleanup and recovery/);
  const inactive = generateProductionConfigs(templates(), { ...inputs, ...staff, MAIL_STAFF_INBOX_ENABLED: 'off' }).configs;
  assert.equal(inactive.backend.vars.MAIL_STAFF_WORKSPACE_ID, 'fixture');
  assert.equal(inactive.web.vars.MAIL_ACCESS_AUDIENCE, undefined);
});
const quota = {
  MAIL_SEND_DAILY_QUOTA: '1000', MAIL_SEND_MONTHLY_CEILING: '17000', MAIL_SEND_DAILY_RESET_UTC: '07:15',
};
const content = {
  MAIL_CONTENT_ORIGIN: 'https://content.example.net', LINK_FLOOD_NAMESPACE_ID: '920008',
  KOFRA_S3_ENDPOINT: 'https://objects.example.net', CONTENT_ZONE: 'example.net', CONTENT_SUITE_DOMAIN: 'riaklo.com',
  CONTENT_STORAGE_DOMAIN: 'objects.example.net', CONTENT_ACCOUNT_DOMAIN: 'account.riaklo.com',
  CONTENT_WORKERS_DEV_DOMAIN: 'fixture-account.workers.dev',
};
const firstMigrations = [
  { tag: 'v1', new_sqlite_classes: ['Mailbox', 'Sweeper'] },
  { tag: 'send-quota-v1', new_sqlite_classes: ['SendQuota'] },
];
const baselinePath = 'workers/mail-backend/wrangler.do-migrations.json';
const replace = (role, edit) => (files) => { files[role] = edit(files[role]); };
const inject = (role, key, value) => replace(role, (text) => {
  const rootBrace = text.indexOf('{');
  assert.ok(rootBrace >= 0, 'expected the JSONC root object');
  const afterBrace = rootBrace + 1;
  return `${text.slice(0, afterBrace)}${JSON.stringify(key)}:${JSON.stringify(value)},${text.slice(afterBrace)}`;
});

const failures = [
  ['database placeholder as input', { CLOUDFLARE_D1_DATABASE_ID: placeholder }, 'CLOUDFLARE_D1_DATABASE_ID: invalid UUID'],
  ['bad UUID', { CLOUDFLARE_D1_DATABASE_ID: 'not-a-uuid' }, 'CLOUDFLARE_D1_DATABASE_ID: invalid UUID'],
  ['uppercase UUID', { CLOUDFLARE_D1_DATABASE_ID: directoryId.toUpperCase() }, 'CLOUDFLARE_D1_DATABASE_ID: invalid UUID'],
  ['bad host', { CONTENT_ACCOUNT_DOMAIN: 'https://nope.example.test/path' }, 'CONTENT_ACCOUNT_DOMAIN: invalid hostname'],
  ['IP instead of host', { CONTENT_ACCOUNT_DOMAIN: '127.0.0.1' }, 'CONTENT_ACCOUNT_DOMAIN: invalid hostname'],
  ['mixed-case flag', { MAIL_SEND_ENABLED: 'On' }, 'MAIL_SEND_ENABLED: expected on or off'],
  ['local API input', { MAIL_LOCAL_API: 'on' }, 'MAIL_LOCAL_API: must be off'],
  ['local API template', {}, 'MAIL_LOCAL_API: must be off', replace('backend', (s) => s.replace('"vars": {', '"vars": { "MAIL_LOCAL_API": "on",'))],
  ['dev session binding', {}, 'MAIL_DEV_SESSION: forbidden binding', inject('web', 'kv_namespaces', [{ binding: 'MAIL_DEV_SESSION' }])],
  ['secret input', { LINK_CRED_KEK: 'fixture-value-never-log' }, 'Worker secret variable: forbidden'],
  ['OIDC client secret input', { MAIL_OIDC_CLIENT_SECRET: 'fixture-value-never-log' }, 'Worker secret variable: forbidden'],
  ['empty secret from the environment', generator.inputsFromEnvironment({ LINK_CRED_KEK: '' }), 'Worker secret variable: forbidden'],
  ['empty dev session from the environment', generator.inputsFromEnvironment({ MAIL_DEV_SESSION: '' }), 'MAIL_DEV_SESSION: forbidden binding'],
  ['secret template variable', {}, 'Worker secret variable: forbidden', replace('backend', (s) => s.replace('"vars": {', '"vars": { "CONTENT_S3_ACCESS_KEY_ID": "fixture-value-never-log",'))],
  ['renamed DO class', {}, 'Durable Object migrations: destructive changes forbidden', replace('backend', (s) => s.replace('"new_sqlite_classes": ["SendQuota"]', '"renamed_classes": [{"from":"SendQuota","to":"Other"}]'))],
  ['deleted DO class', {}, 'Durable Object migrations: destructive changes forbidden', replace('backend', (s) => s.replace('"new_sqlite_classes": ["SendQuota"]', '"deleted_classes": ["SendQuota"]'))],
  ['reordered DO tags', {}, 'Durable Object migrations: committed prefix required', replace('backend', (s) => s.replace('"tag": "v1"', '"tag": "later"').replace('"tag": "send-quota-v1"', '"tag": "v1"').replace('"tag": "later"', '"tag": "send-quota-v1"'))],
  ['send without backend', { ...quota, MAIL_SEND_ENABLED: 'on' }, 'MAIL_SEND_ENABLED: requires MAIL_BACKEND_ENABLED'],
  ['send without quotas', { MAIL_SEND_ENABLED: 'on', MAIL_BACKEND_ENABLED: 'on' }, 'MAIL_SEND_ENABLED: requires all quota values'],
  ['invalid numeric quota', { MAIL_SEND_DAILY_QUOTA: '1e3' }, 'MAIL_SEND_DAILY_QUOTA: expected positive integer'],
  ['invalid quota reset', { MAIL_SEND_DAILY_RESET_UTC: '24:00' }, 'MAIL_SEND_DAILY_RESET_UTC: expected HH:MM UTC'],
  ['invalid limiter ID', { MAIL_RATE_NAMESPACE_IDS: JSON.stringify({ ...rates, MAIL_RATE_READS: 'nonnumeric' }) }, 'MAIL_RATE_NAMESPACE_IDS: expected seven named numeric IDs'],
  ['duplicate limiter ID', { MAIL_RATE_NAMESPACE_IDS: JSON.stringify({ ...rates, MAIL_RATE_READS: rates.MAIL_RATE_WRITES }) }, 'Rate limiter namespace IDs: must be distinct'],
  ['cross-worker duplicate limiter ID', { LINK_FLOOD_NAMESPACE_ID: rates.MAIL_RATE_READS }, 'Rate limiter namespace IDs: must be distinct'],
  ['content on with missing origin', { MAIL_CONTENT_ENABLED: 'on', ...content, MAIL_CONTENT_ORIGIN: undefined }, 'MAIL_CONTENT_ENABLED: requires separate content origin'],
  ['content on without proxy configuration', { ...content, MAIL_CONTENT_ENABLED: 'on', CONTENT_STORAGE_DOMAIN: undefined }, 'CONTENT_STORAGE_DOMAIN: required when content is on'],
  ['content on without object endpoint', { ...content, MAIL_CONTENT_ENABLED: 'on', KOFRA_S3_ENDPOINT: undefined }, 'CONTENT_S3_ENDPOINT: required when content is on'],
  ['content with a non-Workers.dev proxy domain', { ...content, MAIL_CONTENT_ENABLED: 'on', CONTENT_WORKERS_DEV_DOMAIN: 'worker.example.net' }, 'CONTENT_WORKERS_DEV_DOMAIN: expected Workers.dev subdomain'],
  ['same registrable content origin', { ...content, MAIL_CONTENT_ENABLED: 'on', MAIL_CONTENT_ORIGIN: 'https://content.riaklo.com' }, 'MAIL_CONTENT_ENABLED: requires separate content origin'],
  ['content on without binding', { ...content, MAIL_CONTENT_ENABLED: 'on' }, 'MAIL_CONTENT: expected service binding', replace('web', (s) => s.replace('"binding": "MAIL_CONTENT"', '"binding": "OTHER"'))],
  ['content on without flood namespace', { ...content, MAIL_CONTENT_ENABLED: 'on', LINK_FLOOD_NAMESPACE_ID: undefined }, 'LINK_FLOOD_NAMESPACE_ID: required when content is on'],
  ['web without LinkUsage binding', {}, 'LINK_USAGE: expected service binding', replace('web', (s) => s.replace('"binding": "LINK_USAGE"', '"binding": "OTHER"'))],
  ['link host rejected by check', { ...content, LINK_HOST: 'files.riaklo.com', LINK_HOSTS: 'files.riaklo.com' }, 'LINK_HOST: shared_domain'],
  ['sending file links without content serving', { ...quota, ...content, MAIL_SEND_ENABLED: 'on', MAIL_BACKEND_ENABLED: 'on',
    LINK_HOST: 'files.example.org', LINK_HOSTS: 'files.example.org' }, 'LINK_HOST: sending requires MAIL_CONTENT_ENABLED'],
  ['Wrangler upload overrides', {}, 'unsafe: forbidden in production', inject('backend', 'unsafe', { metadata: { migrations: [] } })],
  ['preserving dashboard vars', {}, 'keep_vars: forbidden in production', inject('backend', 'keep_vars', true)],
  ['missing D1 placeholder', {}, 'backend: expected exactly one DIRECTORY database placeholder', replace('backend', (s) => s.replace(placeholder, directoryId))],
  ['duplicate D1 placeholder', {}, 'backend: expected exactly one DIRECTORY database placeholder', inject('backend', 'example', placeholder)],
  ['unconsumed placeholder', {}, 'web: unresolved placeholder', inject('web', 'example', '__UNEXPECTED__')],
  ['placeholder in discarded template vars', {}, 'web: unresolved placeholder', replace('web', (s) => s.replace('"vars": {', '"vars": { "EXAMPLE": "__UNEXPECTED__",'))],
  ['ambiguous duplicate config property', {}, 'web: invalid JSONC template', inject('web', 'workers_dev', true)],
  ['send quota outside the backend namespace', {}, 'SEND_QUOTA: expected Durable Object binding',
    replace('send', (s) => s.replace('"class_name": "SendQuota", "script_name": "mail-backend"', '"class_name": "SendQuota"'))],
  ['send email managed by another deployer', {}, 'send_email: managed by the sender allow-list', inject('send', 'send_email', [{ name: 'EMAIL' }])],
  ['public development URL', {}, 'web: production template must be route-free', replace('web', (s) => s.replace('"workers_dev": false', '"workers_dev": true'))],
  ['wrong alerts target', { MAIL_ALERTS_SERVICE: 'mail-alerts-unexpected' }, 'MAIL_ALERTS_SERVICE: expected production alerts service'],
];

for (const [name, input, message, edit] of failures) {
  test(`refuses ${name} with a fixed message`, () => {
    const files = templates();
    edit?.(files);
    assert.throws(() => generateProductionConfigs(files, { ...inputs, ...input }), { message });
  });
}

test('the disabled configuration is unrouted, injects D1 and web limits, fixes the environment and targets MailAlerts', () => {
  const { configs, warnings } = generateProductionConfigs(templates(), inputs);
  assert.deepEqual(warnings, []);
  for (const config of Object.values(configs)) {
    if (config.vars) assert.equal(config.vars.MAIL_ENVIRONMENT, 'production');
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    assert.equal(config.routes, undefined);
    assert.ok(Object.entries(config.vars ?? {}).every(([key, val]) => !key.endsWith('_ENABLED') || val === 'off'));
  }
  for (const name of ['backend', 'send', 'web']) assert.equal(configs[name].d1_databases[0].database_id, directoryId);
  for (const name of ['backend', 'send']) assert.deepEqual(configs[name].services[0], {
    binding: 'ALERTS', service: 'velmora-alerts', entrypoint: 'MailAlerts',
  });
  assert.equal(configs.send.send_email, undefined);
  assert.equal(configs.web.vars.MAIL_LOCAL_API, 'off');
  assert.ok(!configs.web.services?.some(({ binding }) => binding === 'MAIL_CONTENT'));
  assert.deepEqual(configs.web.services.find(({ binding }) => binding === 'LINK_USAGE'), {
    binding: 'LINK_USAGE', service: 'mail-backend', entrypoint: 'LinkUsage',
  });
  for (const { binding, limit, period } of Object.values(EXPECTED_BUCKETS)) {
    assert.deepEqual(configs.web.ratelimits.find(({ name }) => name === binding), {
      name: binding, namespace_id: rates[binding], simple: { limit, period },
    });
  }
  assert.equal(configs.content.ratelimits?.length ?? 0, 0);
  assert.equal(configs.backend.vars.LINK_HOST, undefined);
});

test('mail sources and private collector enable Issues, independently of collector logs and traces', () => {
  const { configs } = generateProductionConfigs(templates(), inputs);
  const enabled = generateProductionConfigs(templates(), { ...inputs, MAIL_OBSERVABILITY_ENABLED: 'on' }).configs;
  for (const role of ['backend', 'web', 'send']) {
    assert.deepEqual(enabled[role].observability, {
      enabled: false, logs: { enabled: false }, traces: { enabled: false },
      issues: { enabled: true },
    }, role);
    assert.deepEqual(enabled[role].observability, configs[role].observability);
    assert.equal(configs[role].version_metadata, undefined);
    assert.ok(!configs[role].services.some(service => service.binding === 'MAIL_OBSERVABILITY'));
    assert.deepEqual(enabled[role].version_metadata, { binding: 'MAIL_VERSION' });
    assert.deepEqual(enabled[role].services.at(-1), {
      binding: 'MAIL_OBSERVABILITY', service: 'mail-observability', entrypoint: 'MailObservability',
    });
  }
  for (const [mode, enabledFlag] of [[configs, false], [enabled, true]]) {
    assert.deepEqual(mode.observability.observability, {
      enabled: enabledFlag, redact_query_string: true,
      issues: { enabled: true },
      logs: { enabled: enabledFlag, invocation_logs: false, head_sampling_rate: 1 },
      traces: { enabled: enabledFlag, head_sampling_rate: 1 },
    });
    assert.equal(mode.observability.services, undefined);
    assert.equal(mode.observability.workers_dev, false);
  }
  assert.deepEqual(configs.send.analytics_engine_datasets, [
    { binding: 'MAIL_SEND_ERROR_METRICS', dataset: 'kofra_mail_send_errors' },
  ]);
});

test('mail sources require Issues alone and web and backend must deploy the protected entry points', () => {
  for (const role of ['backend', 'web', 'send']) {
    for (const change of [
      config => { delete config.observability.issues; },
      config => { config.observability.issues.enabled = false; },
      config => { config.observability.logs.enabled = true; },
      config => { config.observability.traces.enabled = true; },
      config => { config.tail_consumers = [{ service: 'other' }]; },
      ...(role === 'send' ? [] : [config => { config.main = role === 'web' ? '.svelte-kit/cloudflare/_worker.js' : 'src/worker.ts'; }]),
    ]) {
      const files = templates();
      const { config } = ts.parseConfigFileTextToJson(paths[role], files[role]);
      change(config);
      files[role] = JSON.stringify(config);
      assert.throws(() => generateProductionConfigs(files, inputs), new RegExp(role + ': unexpected mail observability settings'));
    }
  }
});

test('refuses native sender logs, bound collectors and invalid activation values', () => {
  const fixtures = templates();
  assert.throws(() => generateProductionConfigs(fixtures, { ...inputs, MAIL_OBSERVABILITY_ENABLED: 'true' }),
    /MAIL_OBSERVABILITY_ENABLED: expected on or off/);
  fixtures.send = fixtures.send.replace('"logs": { "enabled": false }', '"logs": { "enabled": true }');
  assert.throws(() => generateProductionConfigs(fixtures, inputs), /send: unexpected mail observability settings/);
  const unsafe = templates();
  inject('observability', 'services', [{ binding: 'OTHER', service: 'other' }])(unsafe);
  assert.throws(() => generateProductionConfigs(unsafe, inputs), /private, unbound collector/);
});

test('enabled content keeps its bindings and reuses the checked origin; link-domain override produces a names-only warning', () => {
  const { configs, warnings } = generateProductionConfigs(templates(), {
    ...inputs, ...content, ...quota, MAIL_BACKEND_ENABLED: 'on', MAIL_SEND_ENABLED: 'on', MAIL_CONTENT_ENABLED: 'on',
    KOFRA_S3_ENDPOINT: 'https://objects.example.net',
    LINK_HOST: 'files.riaklo.com', LINK_HOSTS: 'files.riaklo.com', LINK_HOST_ALLOW_SHARED_DOMAIN: '1',
    LINK_REFUSED_ZONES: '["riaklo.com","example.net"]',
  });
  assert.deepEqual(configs.web.services.find(({ binding }) => binding === 'MAIL_CONTENT'), {
    binding: 'MAIL_CONTENT', service: 'mail-content', entrypoint: 'ContentMint',
  });
  assert.equal(configs.web.vars.MAIL_CONTENT_ORIGIN, content.MAIL_CONTENT_ORIGIN);
  assert.equal(configs.content.vars.CONTENT_ORIGIN, content.MAIL_CONTENT_ORIGIN);
  assert.equal(configs.content.observability.logs.invocation_logs, false, 'content request URLs carry tokens');
  assert.equal(configs.content.vars.CONTENT_S3_ENDPOINT, content.KOFRA_S3_ENDPOINT);
  assert.equal(configs.content.vars.CONTENT_WORKERS_DEV_DOMAIN, content.CONTENT_WORKERS_DEV_DOMAIN);
  assert.equal(configs.web.vars.LINK_REFUSED_ZONES, '["riaklo.com","example.net"]');
  assert.equal(configs.content.vars.LINK_REFUSED_ZONES, configs.web.vars.LINK_REFUSED_ZONES);
  assert.equal(configs.content.ratelimits[0].namespace_id, content.LINK_FLOOD_NAMESPACE_ID);
  assert.equal(configs.content.services.find(({ binding }) => binding === 'ACCOUNT_EPOCH').entrypoint, 'CredentialEpoch');
  assert.equal(configs.backend.vars.MAIL_SEND_DAILY_QUOTA, quota.MAIL_SEND_DAILY_QUOTA);
  assert.equal(configs.send.vars.MAIL_SEND_ENABLED, 'on');
  assert.deepEqual(warnings, ['LINK_HOST: shared_domain_allowed']);
});

test('committed DO migrations can be followed by a new additive tag', () => {
  const files = templates();
  files.backend = files.backend.replace('"new_sqlite_classes": ["SendQuota"] }',
    '"new_sqlite_classes": ["SendQuota"] }, { "tag": "v2", "new_sqlite_classes": ["Additional"] }');
  const { configs } = generateProductionConfigs(files, inputs);
  assert.deepEqual(configs.backend.migrations.map(({ tag }) => tag), ['v1', 'send-quota-v1', 'v2']);
});

test('a reviewed baseline can only grow by appending, even after a first append', () => {
  const firstAppend = { tag: 'future-one', new_sqlite_classes: ['One'] };
  const secondAppend = { tag: 'future-two', new_sqlite_classes: ['Two'] };
  const previous = [...firstMigrations, firstAppend];
  for (const edited of [
    [...firstMigrations, { ...firstAppend, new_sqlite_classes: ['Changed'] }],
    [...firstMigrations, secondAppend, firstAppend],
    [...firstMigrations].reverse().concat(firstAppend),
    firstMigrations,
  ]) assert.throws(() => generator.checkMigrationBaseline(previous, edited), { message: 'Durable Object baseline: append-only' });
  assert.doesNotThrow(() => generator.checkMigrationBaseline(previous, [...previous, secondAppend]));
});

test('the repository baseline matches the backend template and extends the Git base', () => {
  const previousSha = process.env.PRODUCTION_CONFIG_BASE_SHA;
  const repo = new URL('../../', import.meta.url);
  const baseline = JSON.parse(readFileSync(new URL(baselinePath, repo), 'utf8'));
  let previous = firstMigrations;
  if (previousSha !== undefined) {
    assert.match(previousSha, /^[a-f0-9]{40}$/);
    const tracked = execFileSync('git', ['ls-tree', '--name-only', previousSha, '--', baselinePath], { cwd: repo, encoding: 'utf8' }).trim();
    if (tracked) previous = JSON.parse(execFileSync('git', ['show', `${previousSha}:${baselinePath}`], { cwd: repo, encoding: 'utf8' }));
  }
  generator.checkMigrationBaseline(previous, baseline);
  const { configs } = generateProductionConfigs({ backend: templates().backend }, inputs);
  assert.deepEqual(configs.backend.migrations, baseline, 'a template adding a tag must also append it to the reviewed baseline');
});

test('Wrangler preserves the generated observability settings without API credentials', () => {
  const { configs } = generateProductionConfigs(templates(), { ...inputs, ...content, MAIL_CONTENT_ENABLED: 'on' });
  const temporary = mkdtempSync(join(tmpdir(), 'production-config-'));
  try {
    for (const [role, config] of Object.entries(configs)) {
      const file = join(temporary, `${role}.json`);
      writeFileSync(file, JSON.stringify(config));
      const resolved = unstable_readConfig({ config: file });
      assert.equal(resolved.name, config.name);
      assert.deepEqual(resolved.observability, config.observability, role);
    }
  } finally {
    rmSync(temporary, { recursive: true });
  }
});

test('each Worker carries its commit in the variable that the next deploy reads', () => {
  const commit = 'c'.repeat(40);
  const { configs } = generateProductionConfigs(templates(), { ...inputs, GITHUB_SHA: commit });
  for (const [role, { vars }] of Object.entries(configs)) {
    assert.equal(vars?.RELEASE_SHA, commit, role);
  }
  assert.throws(() => generateProductionConfigs(templates(), { ...inputs, GITHUB_SHA: 'main' }), { message: 'GITHUB_SHA: expected full commit' });
});

test('the send config can be generated without unrelated web/content settings for the dedicated deployer', () => {
  const { configs } = generateProductionConfigs({ send: templates().send }, { CLOUDFLARE_D1_DATABASE_ID: directoryId });
  assert.deepEqual(Object.keys(configs), ['send']);
  assert.equal(configs.send.d1_databases[0].database_id, directoryId);
  assert.equal(configs.send.send_email, undefined);
});

test('CLI interprets empty GitHub variables as unset without writing them into production config', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const temporary = mkdtempSync(join(tmpdir(), 'velmora-production-config-'));
  try {
    mkdirSync(join(temporary, 'tools'), { recursive: true });
    mkdirSync(join(temporary, 'workers/mail-backend'), { recursive: true });
    symlinkSync(join(root, 'apps'), join(temporary, 'apps'));
    for (const path of ['node_modules', 'packages', 'tools/limiter-verify', 'tools/link-storage-check']) {
      symlinkSync(join(root, path), join(temporary, path));
    }
    symlinkSync(join(root, 'workers/mail-content'), join(temporary, 'workers/mail-content'));
    cpSync(join(root, 'tools/production-config'), join(temporary, 'tools/production-config'), { recursive: true });
    writeFileSync(join(temporary, paths.backend), templates().backend);
    writeFileSync(join(temporary, baselinePath), JSON.stringify(firstMigrations));
    const optional = Object.fromEntries([
      'MAIL_SEND_ENABLED', 'MAIL_BACKEND_ENABLED', 'MAIL_CONTENT_ENABLED', 'MAIL_DRAFT_UPLOADS_ENABLED',
      'MAIL_SEND_DAILY_QUOTA', 'MAIL_SEND_MONTHLY_CEILING', 'MAIL_SEND_DAILY_RESET_UTC',
      'MAIL_CONTENT_ORIGIN', 'CONTENT_ACCOUNT_DOMAIN', 'KOFRA_S3_ENDPOINT', 'LINK_HOST', 'LINK_LOCATIONS', 'LINK_REFUSED_ZONES',
    ].map(name => [name, '']));
    const result = spawnSync(process.execPath, [join(temporary, 'tools/production-config/cli.mjs'), 'backend'], {
      env: { ...optional, CLOUDFLARE_D1_DATABASE_ID: directoryId }, encoding: 'utf8',
    });
    assert.equal(result.stderr, '');
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 'backend: production config PASS\n');
    const config = JSON.parse(readFileSync(join(temporary, 'workers/mail-backend/wrangler.production.generated.json'), 'utf8'));
    assert.equal(config.vars.MAIL_SEND_ENABLED, 'off');
    assert.equal(config.vars.LINK_HOST, undefined);
  } finally { rmSync(temporary, { recursive: true }); }
});

test('CLI errors log no setting values or underlying path diagnostics', () => {
  const fixture = 'fixture-value-never-log';
  const result = spawnSync(process.execPath, [new URL('./cli.mjs', import.meta.url).pathname, 'backend'], {
    env: { CLOUDFLARE_D1_DATABASE_ID: fixture }, encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'CLOUDFLARE_D1_DATABASE_ID: invalid UUID\n');
  assert.ok(!result.stderr.includes(fixture));
});

test('no generated or checked-in configuration sets a MAIL_RUST_ flag', () => {
  const sources = templates();
  for (const [role, source] of Object.entries(sources)) assert.ok(!source.includes('MAIL_RUST_'), `${role} template`);
  for (const path of ['workers/mail-content/wrangler.local.jsonc', 'workers/mail-backend/wrangler.local.jsonc']) {
    assert.ok(!readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').includes('MAIL_RUST_'), path);
  }
  const { configs } = generateProductionConfigs(sources, {
    ...inputs, MAIL_RUST_CONTENT: 'on', MAIL_RUST_PARSE: 'on',
  });
  for (const [role, config] of Object.entries(configs)) {
    assert.deepEqual(Object.keys(config.vars ?? {}).filter(name => name.startsWith('MAIL_RUST_')), [], role);
  }
});
