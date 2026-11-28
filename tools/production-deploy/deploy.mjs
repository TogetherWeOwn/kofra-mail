const S2 = ['backend', 'web'];
const S3 = ['backend', 'content', 'web'];
const same = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
export const WORKERS = Object.freeze({ backend: 'mail-backend', content: 'mail-content', web: 'kofra-mail-web' });
export const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const LEDGER_SQL = 'SELECT name FROM d1_migrations ORDER BY id';
export const EMPTY_DATABASE_SQL = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' LIMIT 1";
export class DeployError extends Error {}
const refuse = (message) => { throw new DeployError(message); };

export function prepareMigrations(files) {
  const names = Object.keys(files).sort();
  if (!names.length || names.length > 9999) refuse('Invalid migration count');
  for (const [i, name] of names.entries()) {
    if (!/^\d{4}_[a-z0-9_-]+\.sql$/.test(name) || Number(name.slice(0, 4)) !== i + 1) refuse('Migrations must have contiguous ordinals');
    if (typeof files[name] !== 'string' || !files[name].trim() || /\b(?:DROP|RENAME)\b/i.test(files[name])) refuse('Destructive or empty migration refused');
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
  assertCurrent('migrations');
  if (run(['d1', 'migrations', 'apply', 'DIRECTORY', '--remote']).status !== 0) refuse('D1 migrations apply failed');
  if (!same(readRows(run(query(LEDGER_SQL))), names)) refuse('Applied migration ledger is incomplete');
}

export const uploadArgs = message => ['deploy', '--strict', '--message', message];

export async function nonForceRollback(request, url, token, version) {
  if (typeof version !== 'string' || !versionId.test(version)) refuse('Invalid rollback version');
  const response = await request(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ strategy: 'percentage', versions: [{ version_id: version, percentage: 100 }] }),
  });
  const reply = await response.json();
  if (!response.ok || reply?.success !== true) {
    if (Array.isArray(reply?.errors) && reply.errors.some(error => error?.code === 10220)) {
      refuse('Rollback refused: Worker secrets changed (10220)');
    }
    refuse('Cloudflare refused the non-force rollback');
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
export async function deployProduction({ phase, roles, migrations, baseline, tags, message }, ports) {
  if (!validRoles(roles) || !['s2', 'bootstrap', 'verified'].includes(phase) ||
      (phase === 's2') === roles.includes('content') || !/^mail-ci-\d+\.\d+$/.test(message)) refuse('Invalid deployment plan');
  if (!Array.isArray(baseline) || !Array.isArray(tags) || !baseline.length ||
      !same(baseline.map(entry => entry.tag), tags.slice(0, baseline.length))) refuse('Invalid migration tag baseline');
  ports.assertCurrent('preflight');
  const previous = {};
  for (const role of roles) previous[role] = validSnapshot(await ports.snapshot(role), role);
  const priorTag = previous.backend.tag;
  if (priorTag !== null && !baseline.some(entry => entry.tag === priorTag)) refuse('Unknown active Durable Object migration tag');
  if (phase === 'verified') await ports.verifyDomainMappings();
  for (const role of roles) ports.log(`${role}: rollback target ${previous[role].version ?? 'none'}`);
  const state = { roles, previous, attempted: [], message };
  ports.save(state);
  ensureDirectory(migrations, ports.directory, ports.assertCurrent);
  ports.log('Directory migrations: PASS');
  for (const role of roles) {
    state.attempted.push(role);
    ports.save(state);
    ports.assertCurrent(role);
    const uploaded = await ports.upload(role, message);
    if (!versionId.test(uploaded)) refuse(`${role}: upload did not return a version`);
    const active = validSnapshot(await ports.snapshot(role), role);
    if (active.version !== uploaded || (role === 'backend' && active.tag !== tags.at(-1))) refuse(`${role}: deployment verification failed`);
    ports.log(`${role}: active version PASS`);
  }
  await ports.verifyClasses();
  if (phase === 'verified') await ports.verifyRoutes();
  if (phase === 'bootstrap') ports.log('Unrouted S3 bootstrap: host mapping and health probes intentionally skipped');
}

export async function rollbackProduction(state, ports) {
  if (!validRoles(state?.roles) || !Array.isArray(state.attempted) ||
      !same(state.attempted, state.roles.slice(0, state.attempted.length)) || !/^mail-ci-\d+\.\d+$/.test(state.message)) refuse('Invalid rollback state');
  let failed = false;
  for (const role of [...state.attempted].reverse()) {
    try {
      const prior = validSnapshot(state.previous?.[role], role);
      const active = validSnapshot(await ports.snapshot(role), role);
      if (prior.version === active.version) continue;
      if (prior.version === null) { ports.log(`${role}: first deploy has no rollback target`); continue; }
      if (role === 'backend' && active.tag !== prior.tag) { ports.log('backend: Durable Object migration prevents rollback'); continue; }
      if (!active.version || !await ports.ownsVersion(role, active.version, state.message)) {
        ports.log(`${role}: rollback refused; current version is not from this run`);
        failed = true;
        continue;
      }
      const current = validSnapshot(await ports.snapshot(role), role);
      if (current.version !== active.version || current.tag !== active.tag) refuse('Rollback target changed during verification');
      await ports.rollback(role, prior.version);
      if ((await ports.snapshot(role)).version !== prior.version) refuse('Rollback verification failed');
      ports.log(`${role}: rollback PASS`);
    } catch (error) {
      ports.log(error instanceof DeployError ? `${role}: ${error.message}` : `${role}: rollback failed`);
      failed = true;
    }
  }
  return !failed;
}
