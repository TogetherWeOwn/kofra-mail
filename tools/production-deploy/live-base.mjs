import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DeployError, LEDGER_SQL, prepareMigrations, versionId, WORKERS } from './deploy.mjs';

const directory = 'workers/mail-backend/migrations/';
const scanner = '.github/scripts/check-migration-safety.cjs';
const schemaSql = "SELECT type, name FROM main.sqlite_schema WHERE type IN ('table', 'view', 'index', 'trigger')";
const emptyDatabaseSql = `${schemaSql} AND name NOT GLOB 'sqlite_*' AND NOT (type = 'table' AND name = '_cf_METADATA' COLLATE NOCASE) LIMIT 1`;
const sha = /^[0-9a-f]{40}$/;
const migrationName = /^\d{4}_[a-z0-9_-]+\.sql$/;
const localEnv = {
  PATH: process.env.PATH,
  GIT_ALLOW_PROTOCOL: '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
};
const gitOptions = { env: localEnv, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 };
const gitBytes = (...args) => execFileSync('git', args, gitOptions);
const git = (...args) => gitBytes(...args).toString('utf8');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const lines = text => text.trim().split('\n').filter(Boolean);

class Unavailable extends Error {}
class Finding extends Error {}

function argumentsForCheck(args) {
  const split = args.indexOf('--');
  const expected = ['node', scanner, '{base}', directory];
  if (split < 0 || args.length !== split + 1 + expected.length ||
      expected.some((arg, i) => args[split + 1 + i] !== arg)) throw new Unavailable('Unexpected migration check command');
  const workers = [];
  const overrides = new Map();
  let database;
  for (let i = 0; i < split; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    if (flag === '--worker' && [WORKERS.backend, WORKERS.web].includes(value) && !workers.includes(value)) {
      workers.push(value);
    } else if (flag === '--d1' && database === undefined && value?.startsWith(directory + '=') &&
               versionId.test(value.slice(directory.length + 1))) {
      database = value.slice(directory.length + 1);
    } else if (flag === '--applied' && value?.startsWith(directory)) {
      const [name, blob, extra] = value.slice(directory.length).split('=');
      if (!migrationName.test(name) || !sha.test(blob ?? '') || extra !== undefined || overrides.has(name)) {
        throw new Unavailable('Invalid --applied migration override');
      }
      overrides.set(name, blob);
    } else {
      throw new Unavailable('Invalid live-base arguments');
    }
  }
  if (workers.length !== 2 || !database) throw new Unavailable('Both D1-bound Workers and the directory database are required');
  return { workers, database, overrides, command: expected };
}

function cloudflare(database) {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!/^[0-9a-f]{32}$/i.test(account ?? '') || !/^[\w-]{20,256}$/.test(token ?? '')) {
    throw new Unavailable('Cloudflare credentials unavailable');
  }

  async function read(path, label, sql, allowMissingLedger = false) {
    let response, body;
    try {
      response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
        method: sql ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${token}`, ...(sql && { 'content-type': 'application/json' }) },
        body: sql ? JSON.stringify({ sql }) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      body = await response.json();
    } catch {
      throw new Unavailable(`${label}: invalid or unavailable HTTP response`);
    }
    const errors = body?.errors;
    if (allowMissingLedger && (response.ok || response.status === 400) && body?.success === false &&
        (body.result == null || (Array.isArray(body.result) && body.result.length === 0)) &&
        Array.isArray(errors) && errors.length === 1 && errors[0]?.code === 7500 &&
        /^no such table: d1_migrations(?:: SQLITE_ERROR)?$/.test(errors[0]?.message ?? '')) return null;
    if (!response.ok || body?.success !== true || body.result == null ||
        (errors !== undefined && (!Array.isArray(errors) || errors.length))) {
      throw new Unavailable(`${label}: Cloudflare read failed (HTTP ${response.status})`);
    }
    return body.result;
  }

  async function query(sql, label, allowMissingLedger = false) {
    const result = await read(`/d1/database/${database}/query`, label, sql, allowMissingLedger);
    if (result === null) return null;
    if (!Array.isArray(result) || result.length !== 1 || result[0]?.success !== true ||
        !Array.isArray(result[0].results) || !result[0].results.every(row => record(row) && typeof row.name === 'string' && row.name)) {
      throw new Unavailable(`${label}: invalid D1 query result`);
    }
    return result[0].results;
  }

  return {
    async servingCommit(worker) {
      const path = `/workers/scripts/${worker}`;
      const { deployments } = await read(`${path}/deployments`, worker);
      // A rollback is a new deployment of an old version. Use the latest deployment, not the latest upload.
      const versions = Array.isArray(deployments) && deployments[0]?.versions;
      if (!Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100 ||
          typeof versions[0].version_id !== 'string' || !versionId.test(versions[0].version_id)) {
        throw new Unavailable(`${worker}: expected one active version at 100%`);
      }
      const id = versions[0].version_id;
      const detail = await read(`${path}/versions/${id}`, worker);
      const bindings = detail.resources?.bindings;
      if ((detail.id !== undefined && detail.id !== id) || !Array.isArray(bindings) || !bindings.every(record)) {
        throw new Unavailable(`${worker}: invalid active version details`);
      }
      const [d1, extraD1] = bindings.filter(binding => binding.name === 'DIRECTORY');
      if (extraD1 || d1?.type !== 'd1' || d1.id !== database) {
        throw new Unavailable(`${worker}: active DIRECTORY binding does not match the release`);
      }
      const [release, extraRelease] = bindings.filter(binding => binding.name === 'RELEASE_SHA');
      const tag = detail.annotations?.['workers/tag'];
      if (extraRelease || release?.type !== 'plain_text' || typeof release.text !== 'string' || !sha.test(release.text) ||
          (detail.annotations != null && !record(detail.annotations)) || (tag !== undefined && tag !== release.text)) {
        throw new Unavailable(`${worker}: active version has no unambiguous RELEASE_SHA`);
      }
      return release.text;
    },
    async ledger() {
      const entries = await query(LEDGER_SQL, 'D1 migration ledger', true);
      if (entries) return entries.map(row => row.name);
      if ((await query(emptyDatabaseSql, 'D1 empty database check')).length) {
        throw new Unavailable('Missing D1 migration ledger with application schema objects');
      }
      return [];
    },
    async schema() {
      const rows = await query(schemaSql, 'D1 schema');
      if (rows.some(row => !['table', 'view', 'index', 'trigger'].includes(row.type))) {
        throw new Unavailable('D1 schema: invalid object type');
      }
      return rows;
    },
  };
}

function tree(commit) {
  const entries = new Map();
  for (const entry of git('ls-tree', '-z', commit, '--', directory).split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.*)$/.exec(entry);
    const name = match?.[3].slice(directory.length);
    if (!match || !match[3].startsWith(directory) || !migrationName.test(name)) {
      throw new Unavailable('Invalid file in a migration directory tree');
    }
    entries.set(name, match[2]);
  }
  return entries;
}

function checkout(headTree) {
  if (!existsSync(directory) || realpathSync(directory) !== resolve(directory)) {
    throw new Finding('The migration directory differs from HEAD');
  }
  const names = readdirSync(directory);
  if (names.length !== headTree.size) throw new Finding('The migration directory differs from HEAD');
  const files = Object.create(null);
  for (const name of names) {
    const path = directory + name;
    const blob = headTree.get(name);
    if (!blob || !lstatSync(path).isFile()) throw new Finding('The migration directory differs from HEAD');
    const bytes = gitBytes('cat-file', 'blob', blob);
    if (!readFileSync(path).equals(bytes)) throw new Finding(`${name}: migration checkout differs from HEAD`);
    files[name] = bytes.toString('utf8');
  }
  return files;
}

function checkApplied(head, releases, ledger, names, candidate, overrides) {
  if (ledger.some((name, i) => name !== names[i])) throw new Finding('Applied migration ledger is not an exact prefix of HEAD');
  const known = new Map(ledger.map(name => [name, new Set()]));
  for (const [commit, files] of releases) {
    const served = [...files.keys()];
    if (served.some((name, i) => name !== ledger[i])) {
      throw new Finding(`Serving release ${commit.slice(0, 12)} has migrations outside the applied D1 prefix`);
    }
    for (const [name, blob] of files) {
      if (candidate.get(name) !== blob) throw new Finding(`${name}: applied migration text differs from a serving release`);
    }
  }

  for (const name of overrides.keys()) {
    if (!known.has(name)) throw new Unavailable(`${name}: --applied override does not name an applied migration`);
  }
  if (!ledger.length) return;
  // First-parent history is the sequence of main tips eligible for production. Include commits
  // newer than either serving version, since D1 is not rolled back with the Workers.
  for (const commit of lines(git('log', '--first-parent', '--format=%H', head, '--', ...ledger.map(name => directory + name)))) {
    for (const [name, blob] of tree(commit)) known.get(name)?.add(blob);
  }
  for (const [name, blobs] of known) {
    const override = overrides.get(name);
    if (override && !blobs.has(override)) throw new Unavailable(`${name}: --applied blob is absent from main history`);
    if (!override && blobs.size !== 1) {
      throw new Unavailable(`${name}: applied migration text is ambiguous in main history; verify D1 and use --applied FILE=BLOB`);
    }
    if ((override ?? [...blobs][0]) !== candidate.get(name)) throw new Finding(`${name}: applied migration text differs from HEAD`);
  }
}

// Tokenize identifiers and strings together so quoted names, comments, and strings
// containing SQL cannot masquerade as CREATE statements.
function* creates(sql) {
  // SQLite skips a BOM at the start of a token and preserves it within identifiers.
  const tokens = (sql.match(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:""|[^"])*"|`(?:``|[^`])*`|'(?:''|[^'])*'|\[[^\]]*\]|\uFEFF|[\w$\u0080-\uFFFF]+|[^\s]/g) ?? [])
    .filter(token => token !== '\uFEFF' && !token.startsWith('--') && !token.startsWith('/*'));
  for (let i = 0; i < tokens.length; i++) {
    if ((i > 0 && tokens[i - 1] !== ';') || tokens[i].toUpperCase() !== 'CREATE') continue;
    let j = i + 1;
    const modifier = tokens[j]?.toUpperCase();
    if (['TEMP', 'TEMPORARY', 'VIRTUAL', 'UNIQUE'].includes(modifier)) j++;
    const type = tokens[j++]?.toLowerCase();
    if (!['table', 'view', 'index', 'trigger'].includes(type)) continue;
    const guarded = tokens.slice(j, j + 3).join(' ').toUpperCase() === 'IF NOT EXISTS';
    if (guarded) j += 3;
    const identifier = token => {
      if (!token || !/^["'`\[\w$\u0080-\uFFFF]/.test(token)) throw new Finding('Invalid CREATE identifier in a pending migration');
      const quote = token[0];
      if (quote === '[') return token.slice(1, -1);
      return ['"', "'", '`'].includes(quote) ? token.slice(1, -1).replaceAll(quote + quote, quote) : token;
    };
    const qualified = tokens[j + 1] === '.';
    const nameAt = j + (qualified ? 2 : 0);
    const name = identifier(tokens[nameAt]);
    let schema = 'main';
    let target;
    if (qualified) {
      schema = asciiLower(identifier(tokens[j]));
    } else if (['TEMP', 'TEMPORARY'].includes(modifier)) {
      schema = 'temp';
    } else if (type === 'index' || type === 'trigger') {
      // An unqualified index or trigger takes its schema from the ON target.
      // Only triggers allow a qualified target.
      let on = nameAt + 1;
      if (type === 'trigger') {
        while (tokens[on] && tokens[on] !== ';' && tokens[on].toUpperCase() !== 'ON') on++;
      }
      if (tokens[on]?.toUpperCase() !== 'ON' || (type === 'index' && tokens[on + 2] !== '(')) {
        throw new Unavailable(`Cannot resolve the target for CREATE ${type.toUpperCase()}`);
      }
      const targetQualified = tokens[on + 2] === '.';
      schema = targetQualified ? asciiLower(identifier(tokens[on + 1])) : undefined;
      target = asciiLower(identifier(tokens[on + (targetQualified ? 3 : 1)]));
    }
    if (schema !== undefined && !['main', 'temp'].includes(schema)) throw new Finding('Unexpected CREATE schema in a pending migration');
    yield { schema, target, name, type, guarded, virtual: modifier === 'VIRTUAL' };
  }
}

const asciiLower = name => name.replace(/[A-Z]/g, ch => ch.toLowerCase());
const objectKey = (schema, type, name) => JSON.stringify([schema, type === 'trigger' ? 'trigger' : 'object', asciiLower(name)]);

async function checkCollisions(api, pending, files) {
  if (!pending.length) return;
  const keys = (await api.schema()).map(({ name, type }) => objectKey('main', type, name));
  const occupied = new Map(keys.map(key => [key, null]));
  if (occupied.size !== keys.length) throw new Unavailable('D1 schema: duplicate object name');
  const virtualSchemas = new Set();
  const tempRelations = new Map();
  for (const file of pending) {
    for (const create of creates(files[file])) {
      const { target, type, name, guarded, virtual } = create;
      let { schema } = create;
      if (schema === undefined) {
        const tempFile = tempRelations.get(target);
        if (tempFile === file) {
          schema = 'temp';
        } else {
          // Migration files are submitted separately, and virtual tables can create shadow tables.
          if (tempFile || virtualSchemas.has('temp')) {
            throw new Unavailable(`${file}: cannot resolve the schema for CREATE ${type.toUpperCase()}`);
          }
          schema = 'main';
        }
      }
      const key = objectKey(schema, type, name);
      if (guarded && occupied.has(key)) {
        const previous = occupied.get(key);
        if (schema === 'temp' && previous !== file) {
          throw new Unavailable(`${file}: cannot verify CREATE IF NOT EXISTS in the temp schema because SQLite session continuity with ${previous} is unknown`);
        }
        throw new Finding(`${file}: CREATE IF NOT EXISTS collides with an existing schema object`);
      }
      // Virtual table modules can create additional objects with names absent from the SQL.
      if (guarded && virtualSchemas.has(schema)) {
        throw new Unavailable(`${file}: cannot verify CREATE IF NOT EXISTS after a pending virtual table`);
      }
      occupied.set(key, file);
      if (schema === 'temp' && (type === 'table' || type === 'view')) tempRelations.set(asciiLower(name), file);
      if (virtual) virtualSchemas.add(schema);
    }
  }
}

async function main() {
  const { workers, database, overrides, command } = argumentsForCheck(process.argv.slice(2));
  if (git('rev-parse', '--show-prefix').trim() || git('rev-parse', '--is-shallow-repository').trim() !== 'false') {
    throw new Unavailable('Run live-base at the root of a full checkout');
  }
  const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  if (!sha.test(head)) throw new Unavailable('Invalid HEAD commit');
  const candidate = tree(head);
  const files = checkout(candidate);
  const names = Object.keys(files).sort();
  const api = cloudflare(database);
  const history = new Set(lines(git('rev-list', '--first-parent', head)));
  const releases = new Map();
  for (const worker of workers) {
    const commit = await api.servingCommit(worker);
    if (!history.has(commit) || git('cat-file', '-t', commit).trim() !== 'commit') {
      throw new Unavailable(`${worker}: serving commit is unavailable in local main history`);
    }
    if (!releases.has(commit)) releases.set(commit, tree(commit));
  }

  const ledger = await api.ledger();
  checkApplied(head, releases, ledger, names, candidate, overrides);
  const pending = names.slice(ledger.length);
  await checkCollisions(api, pending, files);
  if (git('rev-parse', '--verify', 'HEAD').trim() !== head) throw new Unavailable('HEAD changed during live-base check');

  const [, script, , dir] = command;
  const check = spawnSync(process.execPath, [script, [...releases.keys()].join(','), dir, '--live-pending',
    ...pending.map(name => directory + name)], { env: localEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const verdict = check.stdout?.trimEnd().split('\n').at(-1);
  if (check.status === 1 && verdict === 'Not rollback-safe.') {
    process.stdout.write(check.stdout);
    return 1;
  }
  if (check.status !== 0 || verdict !== `Checked ${pending.length} migration file(s): rollback-safe.`) {
    throw new Unavailable('Migration scanner did not complete');
  }
  prepareMigrations(files);
  process.stdout.write(check.stdout);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  const known = error instanceof Finding || error instanceof Unavailable || error instanceof DeployError;
  console.error(`live-base: ${known ? error.message : 'Local migration or Git input unavailable'}`);
  process.exitCode = error instanceof Finding || error instanceof DeployError ? 1 : 2;
}
