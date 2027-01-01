"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { parse } = require("yaml");

const root = join(__dirname, "../..");
const dir = "workers/mail-backend/migrations/";
const backend = "mail-backend";
const web = "kofra-mail-web";
const account = "a".repeat(32);
const token = "synthetic-token-never-print";
const database = "00000000-0000-0000-0000-000000000001";
const active = "00000000-0000-0000-0000-000000000002";
const inactive = "00000000-0000-0000-0000-000000000003";
const initial = "0001_directory.sql";
const later = "0002_later.sql";
const next = "0003_next.sql";
const initialSql = "CREATE TABLE directory (id TEXT);";
const laterSql = "CREATE TABLE later (id TEXT);";
const ledgerSql = "SELECT name FROM d1_migrations ORDER BY id";
const schemaSql = "SELECT type, name FROM main.sqlite_schema WHERE type IN ('table', 'view', 'index', 'trigger')";
const workflow = parse(readFileSync(join(root, ".github/workflows/deploy-production.yml"), "utf8"));
const step = workflow.jobs.deploy.steps.find(({ run }) => run?.includes("scripts/shared-check live-base")).run;
const version = (version_id = active, percentage = 100) => ({ version_id, percentage });
const success = result => ({ success: true, errors: [], result });
const query = results => success([{ success: true, results }]);
const worker = (name, endpoint) => `/workers/scripts/${name}/${endpoint}`;
const d1Path = `/d1/database/${database}/query`;
const missingLedger = { status: 400, reply: { success: false, errors: [{ code: 7500, message: "no such table: d1_migrations: SQLITE_ERROR" }] } };

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "kofra-live-base-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, "bin");
  const home = join(cwd, "home");
  const cache = join(cwd, "cache");
  const gitBin = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  for (const path of [bin, home, cache]) mkdirSync(path);
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CACHE_HOME: cache, RUNNER_TEMP: cache,
    GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args) => execFileSync(gitBin, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { cwd, env, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(bin, "git"), `#!/bin/bash
case "$1" in
  rev-parse|rev-list|ls-tree|cat-file|log|show|grep) exec "${gitBin}" "$@" ;;
  *) printf '%s\\n' "$1" >> git-forbidden; exit 97 ;;
esac
`, { mode: 0o755 });
  // This fake source would fail even if the old wrapper accidentally came back.
  git("remote", "add", "origin", "https://must-not-resolve.invalid/fixture");
  for (const path of ["scripts/shared-check", ".github/scripts/check-migration-safety.cjs",
    "tools/production-deploy/live-base.mjs", "tools/production-deploy/deploy.mjs"]) {
    cpSync(join(root, path), join(cwd, path));
  }
  writeFileSync(join(cwd, "http.cjs"), `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { mock, databaseSql } = JSON.parse(fs.readFileSync('http.json', 'utf8'));
const db = databaseSql === undefined ? null : new DatabaseSync(':memory:');
if (db) {
  db.exec(databaseSql);
  db.exec('PRAGMA query_only = ON');
}
globalThis.fetch = async (url, options) => {
  const base = ${JSON.stringify(`https://api.cloudflare.com/client/v4/accounts/${account}`)};
  assert.ok(url.startsWith(base + '/'));
  const entry = { path: url.slice(base.length), method: options.method };
  if (options.body) entry.sql = JSON.parse(options.body).sql;
  fs.appendFileSync('requests', JSON.stringify(entry) + '\\n');
  assert.equal(options.headers.authorization, ${JSON.stringify(`Bearer ${token}`)});
  assert.equal(options.redirect, 'error');
  const response = mock[entry.sql || entry.path];
  if (!response && db && entry.path === ${JSON.stringify(d1Path)} && entry.method === 'POST') {
    try {
      const results = db.prepare(entry.sql).all();
      return Response.json({ success: true, result: [{ success: true, results }] });
    } catch (error) {
      if (entry.sql !== ${JSON.stringify(ledgerSql)} || error.message !== 'no such table: d1_migrations') throw error;
      const { status, reply } = ${JSON.stringify(missingLedger)};
      return Response.json(reply, { status });
    }
  }
  if (!response) throw Error('Unexpected mocked request');
  if (response.offline) throw Error(${JSON.stringify(token)});
  return new Response(response.raw ?? JSON.stringify(response.reply), { status: response.status ?? 200 });
};
`);
  function commit(files, code = "") {
    rmSync(join(cwd, dir), { recursive: true, force: true });
    mkdirSync(join(cwd, dir), { recursive: true });
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(cwd, dir, name), sql);
    writeFileSync(join(cwd, "use.ts"), code);
    git("add", "--", dir, "use.ts");
    git("commit", "-qm", "fixture", "--allow-empty");
    return git("rev-parse", "HEAD");
  }
  function run({ serves, ledger = [initial], schema = [], change = {}, override = "", credentials = token, databaseSql }) {
    const mock = {};
    for (const [name, commit] of Object.entries(serves)) {
      mock[worker(name, "deployments")] = { reply: success({ deployments: [
        { versions: [version()] }, { versions: [version(inactive)] },
      ] }) };
      mock[worker(name, `versions/${active}`)] = { reply: success({ id: active,
        annotations: name === backend ? { "workers/tag": commit } : {},
        resources: { bindings: [
          { name: "DIRECTORY", type: "d1", id: database },
          { name: "RELEASE_SHA", type: "plain_text", text: commit },
        ] },
      }) };
    }
    if (databaseSql === undefined) {
      mock[ledgerSql] = { reply: query(ledger.map(name => ({ name }))) };
      mock[schemaSql] = { reply: query(schema) };
    }
    writeFileSync(join(cwd, "http.json"), JSON.stringify({ mock: { ...mock, ...change }, databaseSql }));
    writeFileSync(join(cwd, "requests"), "");
    const invocation = override ? step.replace(" -- \\", ` ${override} -- \\`) : step;
    if (override) assert.notEqual(step, invocation);
    const result = spawnSync("bash", ["-e", "-c", invocation], {
      cwd, encoding: "utf8", timeout: 10_000,
      env: {
        ...env, NODE_OPTIONS: "--require ./http.cjs", SHARED_CHECK_SOURCE: "https://must-not-resolve.invalid/fixture",
        CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: credentials, CLOUDFLARE_D1_DATABASE_ID: database,
      },
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token));
    assert.deepEqual(readdirSync(cache), []);
    assert.deepEqual(readdirSync(home), []);
    assert.ok(!readdirSync(cwd).includes("git-forbidden"), "unexpected git command");
    const requests = readFileSync(join(cwd, "requests"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    return { ...result, requests };
  }
  return { cwd, commit, git, run };
}

function outcome(done, status, message) {
  const output = done.stdout + done.stderr;
  assert.equal(done.status, status, output);
  assert.match(output, message);
}

test("cold workflow invocation checks both active Workers and only the unapplied suffix after a rollback", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const servingWeb = commit({ [initial]: initialSql }, "export const web = true;");
  // This was applied but neither Worker is serving the release. Its contents would fail the pending scanner.
  commit({ [initial]: initialSql, [later]: "ALTER TABLE directory ADD COLUMN ready INT NOT NULL;" });
  commit({ [initial]: initialSql, [later]: "ALTER TABLE directory ADD COLUMN ready INT NOT NULL;", [next]: "CREATE TABLE next (id TEXT);" });
  const result = run({ serves: { [backend]: base, [web]: servingWeb }, ledger: [initial, later] });
  outcome(result, 0, /Checked 1 migration file/);
  assert.deepEqual(result.requests, [
    { path: worker(backend, "deployments"), method: "GET" },
    { path: worker(backend, `versions/${active}`), method: "GET" },
    { path: worker(web, "deployments"), method: "GET" },
    { path: worker(web, `versions/${active}`), method: "GET" },
    { path: d1Path, method: "POST", sql: ledgerSql },
    { path: d1Path, method: "POST", sql: schemaSql },
  ]);
});

test("zero pending still checks serving Workers and the D1 ledger", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  commit({ [initial]: initialSql, [later]: laterSql });
  const result = run({ serves: { [backend]: base, [web]: base }, ledger: [initial, later] });
  outcome(result, 0, /Checked 0 migration file/);
  assert.equal(result.requests.length, 5);
  assert.equal(result.requests.at(-1).sql, ledgerSql);
});

test("existing scanner findings stop the workflow and preserve the verdict", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  commit({ [initial]: initialSql, [later]: "ALTER TABLE directory ADD COLUMN ready INT NOT NULL;" });
  const done = run({ serves: { [backend]: base, [web]: base } });
  outcome(done, 1, /without a DEFAULT/);
  assert.match(done.stdout, /Not rollback-safe\.\n$/);
});

test("a bracket-quoted column named default still needs a real DEFAULT", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(initialSql + "INSERT INTO directory VALUES ('existing');");
  const add = "ALTER TABLE directory ADD COLUMN [default] INTEGER NOT NULL";
  assert.throws(() => database.exec(add), /Cannot add a NOT NULL column with default value NULL/);
  const safe = add + " DEFAULT 0;";
  database.exec(safe + "INSERT INTO directory (id) VALUES ('old writer');");
  assert.deepEqual(database.prepare("SELECT [default] FROM directory ORDER BY id").all().map(row => row.default), [0, 0]);

  commit({ [initial]: initialSql, [later]: add + ";" });
  outcome(run({ serves }), 1, /without a DEFAULT/);
  commit({ [initial]: initialSql, [later]: safe });
  outcome(run({ serves }), 0, /Checked 1 migration file/);
});

for (const [column, suffix, safeSuffix] of [
  ["bad", " DEFAULT NULL", " DEFAULT 0"],
  ["generated", "", " GENERATED ALWAYS AS (0) VIRTUAL"],
]) {
  test(`cold workflow rejects a NOT NULL addition with ${column === "bad" ? "DEFAULT NULL" : "a column named generated"}`, t => {
    const { commit, run } = fixture(t);
    const create = "CREATE TABLE sample (id TEXT);";
    const base = commit({ [initial]: create });
    const serves = { [backend]: base, [web]: base };
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const populated = create + "INSERT INTO sample VALUES ('existing');";
    const databaseSql = populated + "CREATE TABLE d1_migrations (id, name);" +
      `INSERT INTO d1_migrations VALUES (1, '${initial}');`;
    db.exec(populated);

    const add = `ALTER TABLE sample ADD COLUMN ${column} INTEGER NOT NULL`;
    const unsafe = add + suffix + ";";
    assert.throws(() => db.exec(unsafe), /Cannot add a NOT NULL column with default value NULL/);
    commit({ [initial]: create, [later]: unsafe });
    const result = run({ serves, databaseSql });
    outcome(result, 1, /adds a NOT NULL column to sample without a DEFAULT/);
    assert.match(result.stdout, /Not rollback-safe\.\n$/);

    const safe = add + safeSuffix + ";";
    db.exec(safe + "INSERT INTO sample (id) VALUES ('old writer');");
    assert.deepEqual(db.prepare(`SELECT ${column} AS value FROM sample ORDER BY id`).all().map(row => row.value), [0, 0]);
    commit({ [initial]: create, [later]: safe });
    outcome(run({ serves, databaseSql }), 0, /Checked 1 migration file/);
  });
}

test("the cold workflow rejects generated NOT NULL columns that can break legacy inserts", t => {
  const { commit, run } = fixture(t);
  const create = "CREATE TABLE mailboxes (id TEXT PRIMARY KEY);";
  const base = commit({ [initial]: create });
  const serves = { [backend]: base, [web]: base };
  const populated = create + "INSERT INTO mailboxes VALUES ('existing');";
  const databaseSql = populated + "CREATE TABLE d1_migrations (id, name);" +
    `INSERT INTO d1_migrations VALUES (1, '${initial}');`;
  const insert = "INSERT INTO mailboxes (id) VALUES ('legacy');";
  for (const [prefix, expression, safe] of [
    ["", "CASE WHEN id = 'legacy' THEN NULL ELSE 0 END", false],
    ["GENERATED ALWAYS ", "CASE WHEN id = 'legacy' THEN NULL ELSE 0 END", false],
    ["", "0", true],
  ]) {
    const sql = `ALTER TABLE mailboxes ADD COLUMN extra INTEGER ${prefix}AS (${expression}) VIRTUAL NOT NULL;`;
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(populated + sql);
    if (safe) {
      db.exec(insert);
      assert.equal(db.prepare("SELECT extra FROM mailboxes WHERE id = 'legacy'").get().extra, 0);
    } else {
      assert.throws(() => db.exec(insert), /NOT NULL constraint failed: mailboxes.extra/);
    }

    commit({ [initial]: create, [later]: sql });
    const result = run({ serves, databaseSql });
    outcome(result, safe ? 0 : 1, safe ? /Checked 1 migration file/ : /adds a NOT NULL column to mailboxes/);
  }
});

test("the scanner checks references at each serving commit and HEAD, and deploy refuses DROP even without a reference", t => {
  const { commit, run } = fixture(t);
  const backendBase = commit({ [initial]: initialSql });
  const webBase = commit({ [initial]: initialSql }, "SELECT id FROM directory;");
  const files = { [initial]: initialSql, [later]: "DROP TABLE directory;" };
  commit(files);
  outcome(run({ serves: { [backend]: backendBase, [web]: webBase } }), 1, new RegExp(`live release \\(${webBase.slice(0, 12)}\\) still uses`));
  const serves = { [backend]: backendBase, [web]: backendBase };
  outcome(run({ serves }), 1, /Migration containing DROP or RENAME refused/);
  commit(files, "SELECT id FROM directory;");
  outcome(run({ serves }), 1, /this change still uses "directory"/);
});

test("guarded CREATE collides case-insensitively with live objects and earlier pending objects", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  for (const [sql, schema] of [
    ['\uFEFF-- lead comment\nCREATE TABLE IF /* guard */ NOT EXISTS main.[DiReCtOrY] (id TEXT);', [{ name: "directory", type: "view" }]],
    ['CREATE UNIQUE INDEX IF NOT EXISTS main."mixed Name" ON directory(id);', [{ name: "MIXED name", type: "index" }]],
    ['CREATE TRIGGER IF NOT EXISTS `on_write` AFTER UPDATE ON directory BEGIN SELECT 1; END;', [{ name: "ON_write", type: "trigger" }]],
    ['CREATE TABLE duplicate (id TEXT); CREATE VIEW IF NOT EXISTS "Duplicate" AS SELECT id FROM directory;', []],
  ]) {
    commit({ [initial]: initialSql, [later]: sql });
    outcome(run({ serves, schema }), 1, /CREATE IF NOT EXISTS collides/);
  }
  commit({ [initial]: initialSql, [later]: "CREATE VIEW IF NOT EXISTS later AS SELECT 'CREATE TABLE IF NOT EXISTS directory' AS value;" });
  outcome(run({ serves, schema: [{ name: "directory", type: "table" }, { name: "later", type: "trigger" }] }), 0, /rollback-safe/);
  commit({ [initial]: initialSql, [later]: "CREATE VIRTUAL TABLE search USING fts5(body); CREATE TABLE IF NOT EXISTS search_data (id TEXT);" });
  outcome(run({ serves }), 2, /cannot verify CREATE IF NOT EXISTS after a pending virtual table/);
});

test("guarded CREATE handles a BOM before CREATE and within a SQLite identifier", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  const ledger = `CREATE TABLE d1_migrations (id, name); INSERT INTO d1_migrations VALUES (1, '${initial}');`;
  for (const [prefix, name] of [["\uFEFF", "occupied"], ["", "occ\uFEFFupied"]]) {
    commit({ [initial]: initialSql, [later]: `${prefix}CREATE TABLE IF NOT EXISTS ${name} (expected TEXT);` });
    const databaseSql = ledger + `CREATE TABLE "${name}" (existing TEXT);`;
    outcome(run({ serves, databaseSql }), 1, /CREATE IF NOT EXISTS collides/);
    outcome(run({ serves, databaseSql: ledger }), 0, /Checked 1 migration file/);
  }
});

const pendingTable = "CREATE TEMP TABLE pending_table(a, b);";
const permanentTable = "CREATE TABLE pending_table(a, b);";
const tempIndex = "CREATE INDEX temp.pending_index ON pending_table(a);";
const mainIndex = "CREATE INDEX main.pending_index ON pending_table(a);";
const guardedIndex = "CREATE INDEX IF NOT EXISTS pending_index ON pending_table(b);";
const tempTrigger = "CREATE TRIGGER temp.pending_trigger AFTER UPDATE OF a ON pending_table BEGIN SELECT 1; END;";
const mainTrigger = "CREATE TRIGGER main.pending_trigger AFTER INSERT ON pending_table BEGIN SELECT 1; END;";
const guardedTrigger = target => `CREATE TRIGGER IF NOT EXISTS pending_trigger AFTER INSERT ON ${target} BEGIN SELECT 2; END;`;

for (const [label, live, setup, guarded, schema, skipped] of [
  ["index on a temp table collides in temp", "", pendingTable + tempIndex, guardedIndex, "temp", true],
  ["implicit unique index occupies the temp namespace", "", pendingTable +
    'CREATE UNIQUE INDEX pending_index ON "PENDING_TABLE"(a);', guardedIndex, "temp", true],
  ["index on a temp table can share a main index name", permanentTable + mainIndex, pendingTable, guardedIndex, "temp", false],
  ["index on a permanent table collides in main", permanentTable + mainIndex, "", guardedIndex, "main", true],
  ["trigger on a temp table collides in temp", "", pendingTable + tempTrigger, guardedTrigger("pending_table"), "temp", true],
  ["trigger on an unqualified temp table can share a main trigger name", permanentTable + mainTrigger,
    pendingTable, guardedTrigger("pending_table"), "temp", false],
  ["trigger on a qualified temp table can share a main trigger name", permanentTable + mainTrigger,
    pendingTable, guardedTrigger("temp.pending_table"), "temp", false],
  ["trigger on a qualified main table collides in main", permanentTable + mainTrigger,
    pendingTable, guardedTrigger("main.pending_table"), "main", true],
  ["trigger on a permanent table collides in main", permanentTable + mainTrigger,
    "", guardedTrigger("pending_table"), "main", true],
]) {
  test(label, t => {
    const databaseSql = `CREATE TABLE d1_migrations (id, name); INSERT INTO d1_migrations VALUES (1, '${initial}');` + live;
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec(databaseSql + setup + guarded);
    const row = database.prepare(`SELECT sql FROM ${schema}.sqlite_schema WHERE name IN ('pending_index', 'pending_trigger')`).get();
    assert.ok(row);
    assert.equal(/\(b\)$|SELECT 2; END$/.test(row.sql), !skipped, row.sql);

    const { commit, run } = fixture(t);
    const base = commit({ [initial]: initialSql });
    commit({ [initial]: initialSql, [later]: setup + guarded });
    const done = run({ serves: { [backend]: base, [web]: base }, databaseSql });
    if (skipped) outcome(done, 1, /CREATE IF NOT EXISTS collides/);
    else outcome(done, 0, /Checked 1 migration file/);
  });
}

test("implicit CREATE fails closed when an earlier migration may shadow the target", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: permanentTable });
  commit({ [initial]: permanentTable, [later]: pendingTable, [next]: guardedIndex });
  outcome(run({ serves: { [backend]: base, [web]: base }, schema: [{ name: "pending_table", type: "table" }] }),
    2, /cannot resolve the schema for CREATE INDEX/);
});

test("explicitly guarded temp names depend on session continuity across migrations", t => {
  const { cwd, commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  const databasePath = join(cwd, "sessions.sqlite");
  const shared = new DatabaseSync(databasePath);
  t.after(() => shared.close());
  shared.exec(initialSql);
  const first = "CREATE TEMP TABLE pending_table (original INTEGER);";
  const guarded = "CREATE TABLE IF NOT EXISTS temp.[PENDING_TABLE] (replacement INTEGER);";

  shared.exec(first);
  shared.exec(guarded);
  assert.equal(shared.prepare("PRAGMA temp.table_info(pending_table)").get().name, "original");
  const fresh = new DatabaseSync(databasePath);
  t.after(() => fresh.close());
  assert.equal(fresh.prepare("PRAGMA temp.table_info(pending_table)").get(), undefined);
  fresh.exec(guarded);
  assert.equal(fresh.prepare("PRAGMA temp.table_info(pending_table)").get().name, "replacement");

  commit({ [initial]: initialSql, [later]: first + guarded });
  outcome(run({ serves }), 1, /CREATE IF NOT EXISTS collides/);
  commit({ [initial]: initialSql, [later]: first, [next]: guarded });
  outcome(run({ serves }), 2, /cannot verify CREATE IF NOT EXISTS.*temp schema.*session continuity/i);
});

test("guarded permanent names keep their collision checks across migrations", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  const guarded = "CREATE TABLE IF NOT EXISTS main.[PENDING_TABLE] (replacement INTEGER);";
  commit({ [initial]: initialSql, [later]: permanentTable, [next]: guarded });
  outcome(run({ serves }), 1, /CREATE IF NOT EXISTS collides/);
  commit({ [initial]: initialSql, [later]: pendingTable, [next]: guarded });
  outcome(run({ serves }), 0, /Checked 2 migration file/);
});

test("merged pending files can be removed and renumbered before production applies them", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  commit({ [initial]: initialSql, [later]: "ALTER TABLE directory DROP COLUMN id;", [next]: laterSql });
  commit({ [initial]: initialSql, "0002_replacement.sql": laterSql });
  outcome(run({ serves: { [backend]: base, [web]: base } }), 0, /Checked 1 migration file/);
});

test("applied edits, renames, deletions, and dirty migration files stop before apply", t => {
  const { cwd, commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql, [later]: laterSql });
  const serves = { [backend]: base, [web]: base };
  const ledger = [initial, later];
  for (const [files, message] of [
    [{ [initial]: initialSql + " -- edited", [later]: laterSql }, /applied migration text differs/],
    [{ "0001_renamed.sql": initialSql, [later]: laterSql }, /not an exact prefix/],
    [{ [initial]: initialSql }, /not an exact prefix/],
  ]) {
    commit(files);
    outcome(run({ serves, ledger }), 1, message);
  }
  commit({ [initial]: initialSql, [later]: laterSql });
  writeFileSync(join(cwd, dir, initial), "dirty");
  outcome(run({ serves, ledger }), 1, /checkout differs from HEAD/);
  rmSync(join(cwd, dir, initial));
  outcome(run({ serves, ledger }), 1, /directory differs from HEAD/);
});

test("ambiguous applied text after rollback requires the verified historical blob", t => {
  const { commit, git, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  const ledger = [initial, later];
  const old = commit({ [initial]: initialSql, [later]: laterSql });
  commit({ [initial]: initialSql, [later]: laterSql + " -- edited" });
  outcome(run({ serves, ledger }), 2, /applied migration text is ambiguous/);
  outcome(run({ serves, ledger, override: `--applied ${dir}${later}=${"f".repeat(40)}` }), 2, /absent from main history/);
  outcome(run({ serves, ledger, override: `--applied ${dir}${later}=${git("rev-parse", `${old}:${dir}${later}`)}` }), 1, /differs from HEAD/);
  outcome(run({ serves, ledger, override: `--applied ${dir}${later}=${git("rev-parse", `HEAD:${dir}${later}`)}` }), 0, /Checked 0 migration file/);
});

test("split traffic, absent or conflicting release marks, bindings, and missing Git objects fail closed", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  const deployments = worker(web, "deployments");
  const details = worker(web, `versions/${active}`);
  const binding = { name: "DIRECTORY", type: "d1", id: database };
  const mark = { name: "RELEASE_SHA", type: "plain_text", text: base };
  for (const versions of [[], [version(active, 99)], [version(), version(inactive, 0)]]) {
    outcome(run({ serves, change: { [deployments]: { reply: success({ deployments: [{ versions }] }) } } }),
      2, /kofra-mail-web: expected one active version at 100%/);
  }
  for (const [bindings, annotations, message] of [
    [[binding], {}, /unambiguous RELEASE_SHA/],
    [[binding, mark, mark], {}, /unambiguous RELEASE_SHA/],
    [[binding, mark], { "workers/tag": "f".repeat(40) }, /unambiguous RELEASE_SHA/],
    [[{ ...binding, id: inactive }, mark], {}, /DIRECTORY binding does not match/],
  ]) {
    outcome(run({ serves, change: { [details]: { reply: success({ resources: { bindings }, annotations }) } } }), 2, message);
  }
  outcome(run({ serves: { ...serves, [web]: "f".repeat(40) } }), 2, /unavailable in local main history/);
});

test("unavailable API inputs, malformed ledger and schema replies, and non-prefix ledger stop the workflow", t => {
  const { commit, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  commit({ [initial]: initialSql, [later]: laterSql });
  const serves = { [backend]: base, [web]: base };
  const noToken = run({ serves, credentials: "" });
  outcome(noToken, 2, /credentials unavailable/);
  assert.deepEqual(noToken.requests, []);
  for (const change of [{ status: 403, reply: { success: false, errors: [{ message: token }] } }, { raw: "invalid" },
    { offline: true }, { reply: success([{ success: false, results: [] }]) }, { reply: query([{ name: 7 }]) }]) {
    outcome(run({ serves, change: { [ledgerSql]: change } }), 2, /D1 migration ledger/);
  }
  outcome(run({ serves, change: { [schemaSql]: { reply: query([{ name: "directory", type: "unknown" }]) } } }), 2, /invalid object type/);
  for (const ledger of [[later], [initial, initial], [initial, later, next]]) {
    outcome(run({ serves, ledger }), 1, /not an exact prefix/);
  }
  outcome(run({ serves, ledger: [] }), 1, /outside the applied D1 prefix/);
});

test("missing checkout objects and a scanner crash are unavailable inputs", t => {
  const { cwd, commit, git, run } = fixture(t);
  const base = commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  const blob = git("rev-parse", `HEAD:${dir}${initial}`);
  const object = join(cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  const bytes = readFileSync(object);
  rmSync(object);
  const missing = run({ serves });
  outcome(missing, 2, /Git input unavailable/);
  assert.deepEqual(missing.requests, []);
  writeFileSync(object, bytes);
  writeFileSync(join(cwd, ".github/scripts/check-migration-safety.cjs"), "process.exit(1);\n");
  outcome(run({ serves }), 2, /Migration scanner did not complete/);
});

test("an explicitly missing ledger requires a database without application objects", t => {
  const { commit, run } = fixture(t);
  const base = commit({});
  commit({ [initial]: initialSql });
  const serves = { [backend]: base, [web]: base };
  for (const databaseSql of ["", "CREATE TABLE _cf_METADATA (id);"]) {
    outcome(run({ serves, databaseSql }), 0, /Checked 1 migration file/);
  }
  for (const databaseSql of [
    "CREATE TABLE payload (id);",
    "CREATE VIEW payload AS SELECT 1;",
    "CREATE TABLE _cf_application (id);",
    "CREATE VIEW _cf_metadata AS SELECT 1;",
  ]) {
    const done = run({ serves, databaseSql });
    outcome(done, 2, /Missing D1 migration ledger/);
    assert.ok(!done.requests.some(request => request.sql === schemaSql));
  }
});
