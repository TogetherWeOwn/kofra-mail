import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';

const S2 = ['observability', 'backend', 'web'];
const S3 = ['observability', 'backend', 'content', 'web'];
const same = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
export const WORKERS = Object.freeze({ observability: 'mail-observability', backend: 'mail-backend', content: 'mail-content', web: 'kofra-mail-web' });
export const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const LEDGER_SQL = 'SELECT name FROM d1_migrations ORDER BY id';
export const EMPTY_DATABASE_SQL = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' LIMIT 1";
export class DeployError extends Error {}
export class TemporaryReadError extends DeployError {}

export async function readAfterWrite(read, stale = () => false) {
  for (const wait of [500, 1000, 2000]) {
    try {
      const result = await read();
      if (!stale(result)) return result;
    } catch (error) {
      if (!(error instanceof TemporaryReadError)) throw error;
    }
    await delay(wait);
  }
  return read();
}

function updatedSnapshot(ports, role, previous) {
  return readAfterWrite(
    async () => validSnapshot(await ports.snapshot(role), role),
    snapshot => snapshot.version === null || snapshot.version === previous,
  );
}

const refuse = (message) => { throw new DeployError(message); };
const targetPattern = /^m1:[a-f0-9]{40}:[a-zA-Z0-9_-]{43}$/;
const runPattern = /^mail-ci-\d+\.\d+$/;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().filter(key => key !== 'database_id').map(key => {
    if (/(?:^|_)(?:secret|token|password|kek|credentials|access_key_id)(?:_|$)/i.test(key)) {
      refuse('Credential field in deployment target input');
    }
    return [key, canonical(value[key])];
  }));
}
export function productionTarget(sha, phase, configs) {
  if (!/^[a-f0-9]{40}$/.test(sha) || !['s2', 'bootstrap', 'verified'].includes(phase)) refuse('Invalid deployment target');
  const hash = createHash('sha256').update(JSON.stringify(canonical({ phase, configs }))).digest('base64url');
  return `m1:${sha}:${hash}`;
}
function targetMatches(annotation, target) {
  return typeof annotation === 'string' && annotation.startsWith(`${target} `) && runPattern.test(annotation.slice(target.length + 1));
}

export function prepareMigrations(files) {
  const names = Object.keys(files).sort();
  if (!names.length || names.length > 9999) refuse('Invalid migration count');
  for (const [i, name] of names.entries()) {
    if (!/^\d{4}_[a-z0-9_-]+\.sql$/.test(name) || Number(name.slice(0, 4)) !== i + 1) refuse('Migrations must have contiguous ordinals');
    if (typeof files[name] !== 'string' || !files[name].trim()) refuse('Empty migration refused');
    if (/\b(?:DROP|RENAME)\b/i.test(files[name])) refuse('Migration containing DROP or RENAME refused');
  }
  return names;
}
const query = (sql) => ['d1', 'execute', 'DIRECTORY', '--remote', '--json', '--command', sql];
function parse(text) { try { return JSON.parse(text); } catch { return undefined; } }
function readRows(result) {
  const response = parse(result.stdout);
  if (result.status !== 0 || !Array.isArray(response) || response.length !== 1 || response[0]?.success !== true ||
      !Array.isArray(response[0].results) || response[0].results.some(row => typeof row?.name !== 'string')) refuse('D1 migration ledger read failed');
  return response[0].results.map(row => row.name);
}
function missingLedger(result) {
  if (result.status !== 1) return false;
  // Wrangler serializes SQLite errors as JSON. For an API error, allow only
  // the exact SQLite cause, with Wrangler's optional D1 error-code suffix.
  const output = parse(result.stderr) ?? parse(result.stdout);
  const error = output?.error;
  const missing = /^no such table: d1_migrations(?:: SQLITE_ERROR)?(?: \[code: 7500\])?$/;
  return typeof error?.text === 'string' && (missing.test(error.text) ||
    (error?.name === 'APIError' && error.code === 7500 && /^A request to the Cloudflare API \(.+\) failed\.$/.test(error.text) && Array.isArray(error.notes) &&
      error.notes.length === 1 && typeof error.notes[0]?.text === 'string' && missing.test(error.notes[0].text)));
}
export function ensureDirectory(names, run, assertCurrent = () => {}) {
  const result = run(query(LEDGER_SQL));
  let applied;
  if (missingLedger(result)) {
    if (readRows(run(query(EMPTY_DATABASE_SQL))).length) refuse('Missing migration ledger with application tables');
    applied = [];
  } else applied = readRows(result);
  if (!same(applied, names.slice(0, applied.length))) refuse('Applied migration ledger is not an exact prefix');
  if (same(applied, names)) return;
  assertCurrent('migrations');
  if (run(['d1', 'migrations', 'apply', 'DIRECTORY', '--remote']).status !== 0) refuse('D1 migrations apply failed');
  if (!same(readRows(run(query(LEDGER_SQL))), names)) refuse('Applied migration ledger is incomplete');
}

// The tag and the variable RELEASE_SHA tell the next deploy which commit serves.
export const uploadArgs = (message, commit) => ['deploy', '--strict', '--message', message, '--tag', commit];

const commandOutput = result => `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
export function checkUploadResult(role, result) {
  if (commandOutput(result).includes('Aborting the upload operation because of conflicts.')) {
    refuse(`${role}: Wrangler strict mode refused the upload; resolve remote conflicts`);
  }
  if (result.status !== 0) refuse(`${role}: Wrangler upload failed`);
}

export function rollbackWithWrangler(run, version, message) {
  if (typeof version !== 'string' || !versionId.test(version) || !runPattern.test(message)) refuse('Invalid rollback target');
  // The pinned versions deploy command does not retry with force on 10220.
  const result = run(['versions', 'deploy', `${version}@100%`, '--yes', '--message', `Rollback ${message}`]);
  if (result.status !== 0) {
    if (commandOutput(result).includes('[code: 10220]')) refuse('Rollback refused: Worker secrets changed (10220)');
    refuse('Wrangler refused the non-force rollback');
  }
}

export async function verifyDomainMappings(domains, lookup) {
  for (const [hostname, service] of Object.entries(domains)) {
    const matches = await lookup(hostname);
    if (!Array.isArray(matches) || matches.length !== 1 || matches[0]?.hostname !== hostname ||
        matches[0].service !== service || matches[0].environment !== 'production' || matches[0].enabled !== true) {
      refuse('Production custom-domain mapping not verified');
    }
  }
}

function validRoles(roles) { return Array.isArray(roles) && (same(roles, S2) || same(roles, S3)); }
function validSnapshot(snapshot, role) {
  if (!snapshot || (snapshot.version !== null && !versionId.test(snapshot.version)) ||
      (role === 'backend' && (snapshot.version === null ? snapshot.tag !== null : typeof snapshot.tag !== 'string' || !snapshot.tag))) {
    refuse(`${role}: active deployment is not a single verified version`);
  }
  return snapshot;
}
export async function deployProduction({ phase, roles, migrations, baseline, tags, message, target, staff = false, sending = false }, ports) {
  if (!validRoles(roles) || !['s2', 'bootstrap', 'verified'].includes(phase) ||
      (phase === 's2') === roles.includes('content') || !runPattern.test(message) || !targetPattern.test(target) ||
      `${target} ${message}`.length > 120) refuse('Invalid deployment plan');
  if (!Array.isArray(baseline) || !Array.isArray(tags) || !baseline.length ||
      !same(baseline.map(entry => entry.tag), tags.slice(0, baseline.length))) refuse('Invalid migration tag baseline');
  ports.assertCurrent('preflight');
  const previous = {};
  for (const role of roles) previous[role] = validSnapshot(await ports.snapshot(role), role);
  const priorTag = previous.backend.tag;
  if (priorTag !== null && !baseline.some(entry => entry.tag === priorTag)) refuse('Unknown active Durable Object migration tag');
  if (staff && previous.backend.staffPlacement !== true) refuse('Stage staff mailbox storage with access off before activation');
  if (phase === 'verified' || staff) await ports.verifyRoutePreflight();
  if (sending) await ports.verifySender();
  for (const role of roles) ports.log(`${role}: rollback target ${previous[role].version ?? 'none'}`);
  const state = { roles, previous, attempted: [], message, target };
  const annotation = `${target} ${message}`;
  ports.save(state);
  ensureDirectory(migrations, ports.directory, ports.assertCurrent);
  ports.log('Directory migrations: PASS');
  ports.assertCurrent('staff directory');
  await ports.provisionStaffDirectory();
  for (const role of roles) {
    ports.assertCurrent(role);
    const snapshot = validSnapshot(await ports.snapshot(role), role);
    if (snapshot.version !== previous[role].version || snapshot.tag !== previous[role].tag) {
      refuse(`${role}: active version changed after preflight`);
    }
    if (snapshot.version && targetMatches(snapshot.annotation, target) && (role !== 'backend' || snapshot.tag === tags.at(-1))) {
      await ports.ensureTriggers(role, snapshot.version);
      ports.log(`${role}: already at target PASS`);
      continue;
    }
    state.attempted.push(role);
    ports.save(state);
    ports.assertCurrent(role);
    const uploaded = await ports.upload(role, annotation);
    if (!versionId.test(uploaded)) refuse(`${role}: upload did not return a version`);
    const active = await updatedSnapshot(ports, role, snapshot.version);
    if (active.version !== uploaded || active.annotation !== annotation || (role === 'backend' && active.tag !== tags.at(-1))) {
      refuse(`${role}: deployment verification failed`);
    }
    await ports.ensureTriggers(role, uploaded);
    ports.log(`${role}: active version PASS`);
  }
  await ports.verifyClasses();
  if (phase === 'verified' || staff) await ports.verifyRoutes();
  if (phase === 'bootstrap') ports.log('Unrouted S3 bootstrap: host mapping and health probes intentionally skipped');
}

export async function rollbackProduction(state, ports) {
  if (!validRoles(state?.roles) || !Array.isArray(state.attempted) ||
      !same(state.attempted, state.roles.filter(role => state.attempted.includes(role))) ||
      !runPattern.test(state.message) || !targetPattern.test(state.target)) refuse('Invalid rollback state');
  const annotation = `${state.target} ${state.message}`;
  let failed = false;
  for (const role of [...state.attempted].reverse()) {
    try {
      const prior = validSnapshot(state.previous?.[role], role);
      const active = validSnapshot(await ports.snapshot(role), role);
      if (prior.version === active.version) continue;
      if (prior.version === null) { ports.log(`${role}: first deploy has no rollback target`); continue; }
      if (role === 'backend' && active.tag !== prior.tag) { ports.log('backend: Durable Object migration prevents rollback'); continue; }
      if (!active.version || !await ports.ownsVersion(role, active.version, annotation)) {
        ports.log(`${role}: rollback refused; current version is not from this run`);
        failed = true;
        continue;
      }
      const current = validSnapshot(await ports.snapshot(role), role);
      if (current.version !== active.version || current.tag !== active.tag) refuse('Rollback target changed during verification');
      await ports.rollback(role, prior.version, state.message);
      if ((await updatedSnapshot(ports, role, active.version)).version !== prior.version) refuse('Rollback verification failed');
      ports.log(`${role}: Worker version rollback PASS; triggers and migrations were not restored`);
    } catch (error) {
      ports.log(error instanceof DeployError ? `${role}: ${error.message}` : `${role}: rollback failed`);
      failed = true;
    }
  }
  return !failed;
}
