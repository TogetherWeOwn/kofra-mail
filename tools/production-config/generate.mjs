import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import { separateContentOrigin } from '../../apps/web/src/lib/content-origin.ts';
import { deploymentLocations, refusedZones } from '../../packages/link-storage/src/index.ts';
import MIGRATION_BASELINE from '../../workers/mail-backend/wrangler.do-migrations.json' with { type: 'json' };
import { EXPECTED_BUCKETS } from '../limiter-verify/expected-buckets.ts';
import { linkHostCheck } from '../link-storage-check/check.ts';

export const TEMPLATE_PATHS = Object.freeze({
  backend: 'workers/mail-backend/wrangler.jsonc',
  send: 'workers/mail-send/wrangler.jsonc',
  web: 'apps/web/wrangler.jsonc',
  content: 'workers/mail-content/wrangler.jsonc',
  observability: 'workers/mail-observability/wrangler.jsonc',
});
const WORKER_NAMES = { backend: 'mail-backend', send: 'mail-send', web: 'kofra-mail-web', content: 'mail-content',
  observability: 'mail-observability' };
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const ALERTS_PLACEHOLDER = 'mail-alerts';
const ALERTS_SERVICE = 'velmora-alerts';
const APP_ORIGIN = new URL('https://mail.riaklo.com');
const WEB_RATES = Object.values(EXPECTED_BUCKETS);
const FLOOD = { binding: 'LINK_FLOOD', limit: 120, period: 60 };
const NATIVE_MAIL_TELEMETRY_OFF = { enabled: false, logs: { enabled: false }, traces: { enabled: false } };
const MAIL_TELEMETRY_SOURCES = ['backend', 'send', 'web'];
const telemetrySettings = enabled => ({
  enabled, redact_query_string: true,
  logs: { enabled, invocation_logs: false, head_sampling_rate: 1 },
  traces: { enabled, head_sampling_rate: 1 },
});
const FLAGS = {
  backend: ['MAIL_BACKEND_ENABLED', 'MAIL_SEND_ENABLED', 'MAIL_DRAFT_UPLOADS_ENABLED', 'MAIL_CONTENT_ENABLED',
    'MAIL_RECOVERY_ENABLED', 'MAIL_SWEEP_ENABLED', 'MAIL_STAFF_INBOX_ENABLED'],
  send: ['MAIL_SEND_ENABLED'],
  web: ['MAIL_SEND_ENABLED', 'MAIL_DRAFT_UPLOADS_ENABLED', 'MAIL_CONTENT_ENABLED', 'MAIL_STAFF_INBOX_ENABLED'],
  content: ['MAIL_CONTENT_ENABLED'],
};
const QUOTAS = ['MAIL_SEND_DAILY_QUOTA', 'MAIL_SEND_MONTHLY_CEILING', 'MAIL_SEND_DAILY_RESET_UTC'];
const STAFF_SCOPE = ['MAIL_STAFF_WORKSPACE_ID', 'MAIL_STAFF_MAILBOX_ID'];
const ACCESS_CONFIG = ['MAIL_ACCESS_ISSUER', 'MAIL_ACCESS_AUDIENCE'];
const CONTENT_HOSTS = ['CONTENT_ZONE', 'CONTENT_SUITE_DOMAIN', 'CONTENT_STORAGE_DOMAIN',
  'CONTENT_ACCOUNT_DOMAIN', 'CONTENT_WORKERS_DEV_DOMAIN'];
// These values are provided to Workers out of band. The OIDC client-secret
// name is not fixed yet; do not accept it under any OIDC secret name.
const WORKER_SECRETS = new Set([
  'KOFRA_S3_ACCESS_KEY_ID', 'KOFRA_S3_SECRET_ACCESS_KEY', 'CONTENT_S3_ACCESS_KEY_ID', 'CONTENT_S3_SECRET_ACCESS_KEY',
  'CONTENT_URL_KEYS', 'LINK_CRED_KEK', 'LINK_WRITE_CREDENTIALS', 'LINK_READ_CREDENTIALS', 'R2_PROBE_SECRET',
]);
const secretName = (name) => WORKER_SECRETS.has(name) || /(?:^|_)OIDC(?:_[A-Z0-9]+)*_SECRET(?:_|$)/.test(name);

export class ConfigError extends Error {}
const refuse = (message) => { throw new ConfigError(message); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = (value) => Array.isArray(value) ? value : [];
const entries = (value) => value !== null && typeof value === 'object' ? Object.entries(value) : [];

function parseJsonc(text, message) {
  if (typeof text !== 'string') refuse(message);
  const { config, error } = ts.parseConfigFileTextToJson('config.jsonc', text);
  if (error || !record(config)) refuse(message);
  function check(node) {
    if (ts.isObjectLiteralExpression(node)) {
      const keys = new Set();
      for (const property of node.properties) {
        const name = property.name?.text;
        if (typeof name !== 'string' || keys.has(name) || name === '__proto__') refuse(message);
        keys.add(name);
      }
    }
    ts.forEachChild(node, check);
  }
  check(ts.parseJsonText('config.jsonc', text));
  return config;
}

function json(text, message) {
  try { return JSON.parse(text); } catch { refuse(message); }
}

function count(value, expected) {
  if (value === expected) return 1;
  return entries(value).reduce((total, [key, child]) => total + Number(key === expected) + count(child, expected), 0);
}

const hasPlaceholder = (text) => text.includes(ZERO_UUID) || text === ALERTS_PLACEHOLDER || /__[A-Z][A-Z0-9_]*__/.test(text);

function inspectTemplate(value, role, allowedMarkers) {
  for (const [key, child] of entries(value)) {
    if (hasPlaceholder(key) || (typeof child === 'string' && hasPlaceholder(child) && !allowedMarkers.has(child))) {
      refuse(`${role}: unresolved placeholder`);
    }
    if (key === 'MAIL_DEV_SESSION' || ((key === 'binding' || key === 'name') && child === 'MAIL_DEV_SESSION')) {
      refuse('MAIL_DEV_SESSION: forbidden binding');
    }
    if (key === 'MAIL_LOCAL_API' && child !== 'off') refuse('MAIL_LOCAL_API: must be off');
    if (key === 'CONTENT_LOCAL_LOOPBACK' && child !== 'off') refuse('CONTENT_LOCAL_LOOPBACK: must be off');
    if (key === 'vars') {
      if (!record(child)) refuse('Template vars: expected object');
      if (Object.keys(child).some(secretName)) refuse('Worker secret variable: forbidden');
      if (Object.entries(child).some(([name, setting]) => name.endsWith('_ENABLED') && setting !== 'off')) {
        refuse('Template flags: must be off');
      }
    }
    inspectTemplate(child, role, allowedMarkers);
  }
}

function validateMigrations(role, migrations, baseline = MIGRATION_BASELINE, prefixMessage = 'Durable Object migrations: committed prefix required') {
  if (migrations === undefined && role !== 'backend') return;
  if (!Array.isArray(migrations) || migrations.some(entry => !record(entry))) refuse('Durable Object migrations: invalid list');
  if (migrations.some(entry => ['deleted_classes', 'renamed_classes', 'transferred_classes'].some(key => Object.hasOwn(entry, key)))) {
    refuse('Durable Object migrations: destructive changes forbidden');
  }
  if (role !== 'backend' || !Array.isArray(baseline) || !isDeepStrictEqual(migrations.slice(0, baseline.length), baseline)) {
    refuse(prefixMessage);
  }
  const tags = new Set();
  const classes = new Set();
  for (const { tag, ...change } of migrations) {
    if (typeof tag !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(tag) || tags.has(tag) ||
        !Object.keys(change).length || Object.keys(change).some(key => !['new_classes', 'new_sqlite_classes'].includes(key))) {
      refuse('Durable Object migrations: expected distinct additive tags');
    }
    tags.add(tag);
    for (const added of Object.values(change)) {
      if (!Array.isArray(added) || !added.length) refuse('Durable Object migrations: expected distinct additive tags');
      for (const name of added) {
        if (typeof name !== 'string' || !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) || classes.has(name)) {
          refuse('Durable Object migrations: expected distinct additive tags');
        }
        classes.add(name);
      }
    }
  }
}

export function checkMigrationBaseline(previous, candidate) {
  validateMigrations('backend', candidate, previous, 'Durable Object baseline: append-only');
}

// GitHub Actions exports an absent variable as an empty string. An empty
// secret- or dev-session-named entry is still forbidden, not silently ignored.
export function inputsFromEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) =>
    value !== '' || secretName(name) || name === 'MAIL_DEV_SESSION'));
}

const safeInteger = (value) => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function hostname(value) {
  if (typeof value !== 'string' || value.length > 253) return false;
  const labels = value.split('.');
  return labels.length >= 2 && labels.every(label => dnsLabel.test(label)) && !/^(?:\d+|0x[0-9a-f]*)$/.test(labels.at(-1));
}
function origin(value, message) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || url.protocol !== 'https:' || !hostname(url.hostname) || url.origin !== value || url.port) refuse(message);
  return url.origin;
}
const rateMarker = (binding) => binding === 'LINK_FLOOD' ? '__LINK_FLOOD_NAMESPACE_ID__' : `__${binding}__`;

function readInputs(input, roles) {
  if (Object.keys(input).some(name => input[name] !== undefined && secretName(name))) refuse('Worker secret variable: forbidden');
  if (input.MAIL_DEV_SESSION !== undefined) refuse('MAIL_DEV_SESSION: forbidden binding');
  for (const name of ['MAIL_LOCAL_API', 'CONTENT_LOCAL_LOOPBACK']) {
    if (input[name] !== undefined && input[name] !== 'off') refuse(`${name}: must be off`);
  }
  const flags = {};
  for (const name of new Set(Object.values(FLAGS).flat())) {
    const value = input[name] ?? 'off';
    if (value !== 'on' && value !== 'off') refuse(`${name}: expected on or off`);
    flags[name] = value;
  }
  const staff = flags.MAIL_STAFF_INBOX_ENABLED === 'on';
  if (staff && flags.MAIL_BACKEND_ENABLED !== 'on') refuse('MAIL_STAFF_INBOX_ENABLED: requires MAIL_BACKEND_ENABLED');
  if (staff && ['MAIL_SEND_ENABLED', 'MAIL_DRAFT_UPLOADS_ENABLED', 'MAIL_CONTENT_ENABLED'].some(name => flags[name] === 'on')) {
    refuse('MAIL_STAFF_INBOX_ENABLED: requires inbound-only mode');
  }
  if (staff && (flags.MAIL_SWEEP_ENABLED !== 'on' || flags.MAIL_RECOVERY_ENABLED !== 'on')) {
    refuse('MAIL_STAFF_INBOX_ENABLED: requires case cleanup and recovery');
  }
  if (staff || STAFF_SCOPE.some(name => input[name] !== undefined)) {
    if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(input.MAIL_STAFF_WORKSPACE_ID ?? '') ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(input.MAIL_STAFF_MAILBOX_ID ?? '')) {
      refuse('Staff inbox: requires a valid workspace and mailbox ID');
    }
  }
  if (staff && roles.includes('web') && (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(input.MAIL_ACCESS_ISSUER ?? '') ||
      !/^[a-f0-9]{64}$/.test(input.MAIL_ACCESS_AUDIENCE ?? ''))) {
    refuse('Staff inbox: requires an Access issuer and audience');
  }
  for (const name of QUOTAS) {
    const value = input[name];
    if (value === undefined) continue;
    if (name === 'MAIL_SEND_DAILY_RESET_UTC') {
      if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) refuse(`${name}: expected HH:MM UTC`);
    } else if (!safeInteger(value)) refuse(`${name}: expected positive integer`);
  }
  if (flags.MAIL_SEND_ENABLED === 'on') {
    if (flags.MAIL_BACKEND_ENABLED !== 'on') refuse('MAIL_SEND_ENABLED: requires MAIL_BACKEND_ENABLED');
    if (QUOTAS.some(name => input[name] === undefined)) refuse('MAIL_SEND_ENABLED: requires all quota values');
  }
  const directoryId = input.CLOUDFLARE_D1_DATABASE_ID;
  if (directoryId !== undefined || roles.some(role => MAIL_TELEMETRY_SOURCES.includes(role))) {
    if (typeof directoryId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(directoryId) || directoryId === ZERO_UUID) {
      refuse('CLOUDFLARE_D1_DATABASE_ID: invalid UUID');
    }
  }
  if (input.MAIL_ALERTS_SERVICE !== undefined && input.MAIL_ALERTS_SERVICE !== ALERTS_SERVICE) {
    refuse('MAIL_ALERTS_SERVICE: expected production alerts service');
  }
  for (const name of [...CONTENT_HOSTS, 'LINK_HOST']) {
    if (input[name] !== undefined && !hostname(input[name])) refuse(`${name}: invalid hostname`);
  }
  const objectOrigin = input.KOFRA_S3_ENDPOINT === undefined ? undefined :
    origin(input.KOFRA_S3_ENDPOINT, 'KOFRA_S3_ENDPOINT: invalid HTTPS origin');
  const contentStore = input.CONTENT_S3_ENDPOINT === undefined ? objectOrigin :
    origin(input.CONTENT_S3_ENDPOINT, 'CONTENT_S3_ENDPOINT: invalid HTTPS origin');
  const contentOrigin = input.MAIL_CONTENT_ORIGIN === undefined ? undefined :
    origin(input.MAIL_CONTENT_ORIGIN, 'MAIL_CONTENT_ORIGIN: invalid HTTPS origin');
  if (input.CONTENT_ORIGIN !== undefined && origin(input.CONTENT_ORIGIN, 'CONTENT_ORIGIN: invalid HTTPS origin') !== contentOrigin) {
    refuse('CONTENT_ORIGIN: must match MAIL_CONTENT_ORIGIN');
  }
  if ((contentOrigin !== undefined || flags.MAIL_CONTENT_ENABLED === 'on') && !separateContentOrigin(contentOrigin, APP_ORIGIN, false)) {
    refuse('MAIL_CONTENT_ENABLED: requires separate content origin');
  }
  const workersDev = input.CONTENT_WORKERS_DEV_DOMAIN;
  if (workersDev !== undefined && !workersDev.endsWith('.workers.dev')) {
    refuse('CONTENT_WORKERS_DEV_DOMAIN: expected Workers.dev subdomain');
  }
  if (roles.includes('content') && flags.MAIL_CONTENT_ENABLED === 'on') {
    for (const name of CONTENT_HOSTS) if (input[name] === undefined) refuse(`${name}: required when content is on`);
    if (!contentStore) refuse('CONTENT_S3_ENDPOINT: required when content is on');
  }
  if (input.LINK_HOST !== undefined && flags.MAIL_SEND_ENABLED === 'on' && flags.MAIL_CONTENT_ENABLED !== 'on') {
    refuse('LINK_HOST: sending requires MAIL_CONTENT_ENABLED');
  }
  if (input.LINK_HOST_ALLOW_SHARED_DOMAIN !== undefined && input.LINK_HOST_ALLOW_SHARED_DOMAIN !== '1') {
    refuse('LINK_HOST_ALLOW_SHARED_DOMAIN: expected 1 or unset');
  }
  if (input.LINK_LOCATIONS !== undefined && !deploymentLocations(input.LINK_LOCATIONS)) refuse('LINK_LOCATIONS: invalid configuration');
  if (input.LINK_REFUSED_ZONES !== undefined) {
    const message = 'LINK_REFUSED_ZONES: expected hostname list';
    const zones = json(input.LINK_REFUSED_ZONES, message);
    if (!Array.isArray(zones) || !zones.length || !refusedZones(zones)) refuse(message);
  }
  if (input.LINK_HOSTS !== undefined) {
    if (typeof input.LINK_HOSTS !== 'string' || !input.LINK_HOSTS.split(/[ ,]+/).filter(Boolean).every(hostname)) {
      refuse('LINK_HOSTS: expected hostname list');
    }
  }
  const linkResult = linkHostCheck({ LINK_HOST: input.LINK_HOST, LINK_HOSTS: input.LINK_HOSTS,
    LINK_HOST_ALLOW_SHARED_DOMAIN: input.LINK_HOST_ALLOW_SHARED_DOMAIN, CONTENT_ORIGIN: contentOrigin, MAIL_APP_ORIGIN: APP_ORIGIN.origin });
  if (linkResult && !['ok', 'shared_domain_allowed'].includes(linkResult.result)) refuse(`LINK_HOST: ${linkResult.result}`);
  const warnings = linkResult?.result === 'shared_domain_allowed' ? ['LINK_HOST: shared_domain_allowed'] : [];

  const ids = {};
  if (input.MAIL_RATE_NAMESPACE_IDS !== undefined || roles.includes('web')) {
    const message = 'MAIL_RATE_NAMESPACE_IDS: expected seven named numeric IDs';
    const parsed = json(input.MAIL_RATE_NAMESPACE_IDS, message);
    // JSON.parse rejects non-JSON syntax; the JSONC check also rejects duplicate keys.
    parseJsonc(input.MAIL_RATE_NAMESPACE_IDS, message);
    if (!record(parsed) || Object.keys(parsed).length !== WEB_RATES.length) refuse(message);
    for (const { binding } of WEB_RATES) {
      const value = parsed[binding];
      const id = typeof value === 'number' ? String(value) : value;
      if (!safeInteger(id)) refuse(message);
      ids[binding] = id;
    }
  }
  if (input.LINK_FLOOD_NAMESPACE_ID !== undefined) {
    if (!safeInteger(input.LINK_FLOOD_NAMESPACE_ID)) refuse('LINK_FLOOD_NAMESPACE_ID: expected positive integer');
    ids.LINK_FLOOD = input.LINK_FLOOD_NAMESPACE_ID;
  } else if (roles.includes('content') && flags.MAIL_CONTENT_ENABLED === 'on') {
    refuse('LINK_FLOOD_NAMESPACE_ID: required when content is on');
  }
  if (new Set(Object.values(ids)).size !== Object.keys(ids).length) refuse('Rate limiter namespace IDs: must be distinct');
  const observability = input.MAIL_OBSERVABILITY_ENABLED ?? 'off';
  if (observability !== 'on' && observability !== 'off') refuse('MAIL_OBSERVABILITY_ENABLED: expected on or off');
  return { flags, directoryId, objectOrigin, contentOrigin, contentStore, ids, warnings, observability: observability === 'on' };
}

function binding(listValue, field, name, message) {
  const matches = list(listValue).filter(entry => entry?.[field] === name);
  if (matches.length !== 1) refuse(message);
  return matches[0];
}
function service(config, name, expectedService, entrypoint) {
  const message = `${name}: expected service binding`;
  const entry = binding(config.services, 'binding', name, message);
  if (entry.service !== expectedService || entry.entrypoint !== entrypoint) refuse(message);
  return entry;
}
function directory(config, role, id) {
  const message = `${role}: expected exactly one DIRECTORY database placeholder`;
  // Wrangler resolves the positional selector by binding OR database_name.
  const matches = list(config.d1_databases).filter(entry => entry?.binding === 'DIRECTORY' || entry?.database_name === 'DIRECTORY');
  if (matches.length > 1) refuse(`${role}: ambiguous DIRECTORY database binding`);
  const [entry] = matches;
  if (entry?.binding !== 'DIRECTORY') refuse(message);
  if (['migrations_dir', 'migrations_pattern', 'migrations_table'].some(key => Object.hasOwn(entry, key))) {
    refuse(`${role}: custom D1 migration settings are forbidden`);
  }
  if (entry.database_name !== 'mail-directory' || entry.database_id !== ZERO_UUID || count(config, ZERO_UUID) !== 1) refuse(message);
  entry.database_id = id;
}
function doBinding(config, name, className, scriptName) {
  const message = `${name}: expected Durable Object binding`;
  const entry = binding(config.durable_objects?.bindings, 'name', name, message);
  if (entry.class_name !== className || entry.script_name !== scriptName) refuse(message);
}
function queueBindings(config, producer, consumer, deadLetter) {
  const message = `${producer}: expected queue bindings`;
  if (binding(config.queues?.producers, 'binding', producer, message).queue !== consumer ||
      binding(config.queues?.consumers, 'queue', consumer, message).dead_letter_queue !== deadLetter) refuse(message);
  binding(config.queues?.consumers, 'queue', deadLetter, message);
}
function limitBinding(config, { binding: name, limit, period }, id) {
  const marker = rateMarker(name);
  const message = `${name}: expected exactly one limiter placeholder`;
  const entry = binding(config.ratelimits, 'name', name, message);
  if (entry.namespace_id !== marker || count(config, marker) !== 1 || !isDeepStrictEqual(entry.simple, { limit, period })) refuse(message);
  if (id === undefined) config.ratelimits = config.ratelimits.filter(other => other !== entry);
  else entry.namespace_id = id;
}
function put(target, name, value) { if (value !== undefined) target[name] = value; }

function render(role, config, input, settings) {
  const { flags, directoryId, objectOrigin, contentOrigin, contentStore, ids, observability } = settings;
  if (role === 'observability') {
    if (Object.keys(config).some(key => !['name', 'main', 'compatibility_date', 'workers_dev', 'preview_urls', 'observability'].includes(key)) ||
        config.main !== 'src/entry.ts' || !isDeepStrictEqual(config.observability, telemetrySettings(false))) {
      refuse('observability: expected a private, unbound collector with telemetry off');
    }
    return { ...config, observability: telemetrySettings(observability) };
  }
  if (MAIL_TELEMETRY_SOURCES.includes(role)) {
    if (!isDeepStrictEqual(config.observability, NATIVE_MAIL_TELEMETRY_OFF) ||
        Object.hasOwn(config, 'tail_consumers') || Object.hasOwn(config, 'streaming_tail_consumers')) {
      refuse(`${role}: native mail telemetry must be off`);
    }
    if (config.version_metadata || count(config, 'MAIL_OBSERVABILITY') || count(config, 'MAIL_VERSION')) {
      refuse(`${role}: observability bindings are generated`);
    }
    if (observability) {
      config.services = [...list(config.services), { binding: 'MAIL_OBSERVABILITY', service: WORKER_NAMES.observability, entrypoint: 'MailObservability' }];
      config.version_metadata = { binding: 'MAIL_VERSION' };
    }
  }
  if (role !== 'content') directory(config, role, directoryId);
  if (role === 'backend' || role === 'send') {
    const alerts = service(config, 'ALERTS', ALERTS_PLACEHOLDER, undefined);
    if (count(config, ALERTS_PLACEHOLDER) !== 1) refuse(`${role}: expected exactly one ALERTS service placeholder`);
    alerts.service = ALERTS_SERVICE;
    alerts.entrypoint = 'MailAlerts';
  }
  const vars = Object.fromEntries(FLAGS[role].map(name => [name, flags[name]]));
  vars.MAIL_ENVIRONMENT = 'production';
  if (role === 'backend' || role === 'web') {
    for (const name of STAFF_SCOPE) put(vars, name, input[name]);
  }
  if (role !== 'content') doBinding(config, 'MAILBOX', 'Mailbox', role === 'backend' ? undefined : 'mail-backend');
  if (role === 'backend' || role === 'send') doBinding(config, 'SEND_QUOTA', 'SendQuota', role === 'backend' ? undefined : 'mail-backend');
  if (role === 'backend') {
    doBinding(config, 'SWEEPER', 'Sweeper');
    if (binding(config.r2_buckets, 'binding', 'MAIL_STATE', 'MAIL_STATE: expected storage binding').bucket_name !== 'mail-state') {
      refuse('MAIL_STATE: expected storage binding');
    }
    queueBindings(config, 'DELIVER', 'mail-deliver', 'mail-deliver-dlq');
    const send = binding(config.queues?.producers, 'binding', 'SEND', 'SEND: expected queue binding');
    if (send.queue !== 'send') refuse('SEND: expected queue binding');
    vars.DELIVERY_QUEUE_NAME = 'mail-deliver';
    vars.DEAD_LETTER_QUEUE_NAME = 'mail-deliver-dlq';
    for (const name of QUOTAS) put(vars, name, input[name]);
    put(vars, 'KOFRA_S3_ENDPOINT', objectOrigin);
    put(vars, 'LINK_HOST', input.LINK_HOST);
  } else if (role === 'send') {
    queueBindings(config, 'SEND', 'send', 'send-dlq');
    vars.SEND_QUEUE_NAME = 'send';
    vars.SEND_DLQ_NAME = 'send-dlq';
  } else if (role === 'web') {
    vars.MAIL_LOCAL_API = 'off';
    if (flags.MAIL_STAFF_INBOX_ENABLED === 'on') for (const name of ACCESS_CONFIG) put(vars, name, input[name]);
    for (const rate of WEB_RATES) limitBinding(config, rate, ids[rate.binding]);
    if (flags.MAIL_CONTENT_ENABLED === 'on') service(config, 'MAIL_CONTENT', 'mail-content', 'ContentMint');
    else config.services = list(config.services).filter(entry => entry?.binding !== 'MAIL_CONTENT');
    // A workspace can manage its own locations independently of a deployment-default link host.
    service(config, 'LINK_USAGE', 'mail-backend', 'LinkUsage');
    put(vars, 'MAIL_CONTENT_ORIGIN', contentOrigin);
    put(vars, 'LINK_LOCATIONS', input.LINK_LOCATIONS);
    put(vars, 'LINK_REFUSED_ZONES', input.LINK_REFUSED_ZONES);
  } else {
    if (flags.MAIL_CONTENT_ENABLED === 'on') {
      service(config, 'MAIL_LOOKUP', 'mail-backend', 'ContentLookup');
      service(config, 'ACCOUNT_EPOCH', 'kofra-api', 'CredentialEpoch');
    }
    if (ids.LINK_FLOOD !== undefined || count(config, rateMarker(FLOOD.binding)) > 0 ||
        list(config.ratelimits).some(entry => entry?.name === FLOOD.binding)) {
      limitBinding(config, FLOOD, ids.LINK_FLOOD);
    }
    if (config.ratelimits?.length === 0) delete config.ratelimits;
    put(vars, 'CONTENT_ORIGIN', contentOrigin);
    vars.MAIL_APP_ORIGIN = APP_ORIGIN.origin;
    put(vars, 'CONTENT_S3_ENDPOINT', contentStore);
    for (const name of [...CONTENT_HOSTS, 'LINK_HOSTS', 'LINK_REFUSED_ZONES', 'LINK_LOCATIONS']) put(vars, name, input[name]);
  }
  config.vars = vars;
  const output = JSON.stringify(config);
  if (output.includes(ZERO_UUID) || /"mail-alerts"|__[A-Z][A-Z0-9_]*__/.test(output)) refuse(`${role}: unresolved placeholder`);
  return config;
}

/** Pure, no I/O. Pass only the roles being generated; errors never contain their input values. */
export function generateProductionConfigs(templates, input) {
  const roles = Object.keys(templates);
  if (!roles.length || roles.some(role => !Object.hasOwn(TEMPLATE_PATHS, role))) refuse('Production templates: invalid roles');
  const configs = {};
  for (const role of roles) {
    const config = parseJsonc(templates[role], `${role}: invalid JSONC template`);
    const allowedMarkers = new Set([
      ...(role !== 'content' ? [ZERO_UUID] : []),
      ...(role === 'backend' || role === 'send' ? [ALERTS_PLACEHOLDER] : []),
      ...(role === 'web' ? WEB_RATES.map(({ binding }) => rateMarker(binding)) : []),
      ...(role === 'content' ? [rateMarker(FLOOD.binding)] : []),
    ]);
    inspectTemplate(config, role, allowedMarkers);
    validateMigrations(role, config.migrations);
    if (Object.hasOwn(config, 'send_email')) refuse('send_email: managed by the sender allow-list');
    for (const key of ['unsafe', 'keep_vars']) if (Object.hasOwn(config, key)) refuse(`${key}: forbidden in production`);
    if (config.name !== WORKER_NAMES[role] || config.workers_dev !== false || config.preview_urls !== false ||
        ['route', 'routes', 'env', 'build'].some(key => Object.hasOwn(config, key))) {
      refuse(`${role}: production template must be route-free`);
    }
    configs[role] = config;
  }
  const settings = readInputs(input, roles);
  for (const role of roles) configs[role] = render(role, configs[role], input, settings);
  return { configs, warnings: settings.warnings };
}
