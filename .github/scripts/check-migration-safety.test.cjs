const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { inspect } = require("./check-migration-safety.cjs");

const kinds = (sql) => inspect(sql).map((f) => `${f.kind}:${f.name}`);

test("creating tables, columns with a default and indexes is safe", () => {
  assert.deepEqual(
    kinds(`CREATE TABLE a (id TEXT NOT NULL PRIMARY KEY, n INTEGER NOT NULL);
      ALTER TABLE a ADD COLUMN b TEXT;
      ALTER TABLE a ADD COLUMN c INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX a_b ON a (b); DROP INDEX a_b;`),
    [],
  );
});

test("drops and renames are flagged by the name they take away", () => {
  assert.deepEqual(kinds("DROP TABLE IF EXISTS old_thing;"), ["reference:old_thing"]);
  assert.deepEqual(kinds('ALTER TABLE t DROP COLUMN "legacy";'), ["reference:legacy"]);
  assert.deepEqual(kinds("ALTER TABLE t RENAME COLUMN a TO b;"), ["reference:a"]);
  assert.deepEqual(kinds("ALTER TABLE t RENAME TO u;"), ["reference:t"]);
  assert.deepEqual(kinds("ALTER TABLE t DROP CONSTRAINT t_pkey;"), []);
});

test("a NOT NULL column without a default is flagged", () => {
  assert.deepEqual(kinds("ALTER TABLE t ADD COLUMN c TEXT NOT NULL;"), ["not-null:t"]);
  assert.deepEqual(kinds("ALTER TABLE t ALTER COLUMN c SET NOT NULL;"), ["not-null:t"]);
  assert.deepEqual(kinds("ALTER TABLE t ADD COLUMN c TEXT NOT NULL DEFAULT '';"), []);
});

test("NOT NULL additions require a recognized non-NULL default or virtual generated literal", () => {
  for (const column of [
    "bad INTEGER NOT NULL DEFAULT NULL",
    "bad INTEGER NOT NULL DEFAULT ((NuLl))",
    "bad INTEGER NOT NULL DEFAULT (NULL COLLATE binary)",
    "bad INTEGER NOT NULL DEFAULT (1 / 0)",
    "bad INTEGER NOT NULL DEFAULT CURRENT_TIMESTAMP",
    "bad INTEGER NOT NULL DEFAULT CURRENT_DATE",
    "bad INTEGER NOT NULL DEFAULT (CURRENT_TIME)",
    "bad INTEGER NOT NULL DEFAULT 1 DEFAULT NULL",
    "bad INTEGER REFERENCES parent(id) ON DELETE SET DEFAULT NOT NULL",
    "generated INTEGER NOT NULL",
    "score INTEGER GENERATED ALWAYS AS (id + 1) VIRTUAL NOT NULL",
    "score INTEGER AS (id + 1) NOT NULL",
    "score INTEGER AS (TRUE) VIRTUAL NOT NULL",
    "score INTEGER AS (0) STORED NOT NULL",
  ]) {
    assert.deepEqual(kinds(`ALTER TABLE sample ADD COLUMN ${column};`), ["not-null:sample"], column);
  }
  for (const column of [
    "generated INTEGER NOT NULL DEFAULT 0",
    "label TEXT DEFAULT 'NULL' NOT NULL",
    "label TEXT NOT NULL DEFAULT null$label",
    "score REAL NOT NULL DEFAULT.5",
    "score INTEGER NOT NULL DEFAULT (1)",
    "score INTEGER REFERENCES parent(id) ON DELETE SET DEFAULT NOT NULL DEFAULT 0",
    "score INTEGER NOT NULL DEFAULT 0 REFERENCES parent(id) ON DELETE SET DEFAULT",
    "score INTEGER NOT NULL DEFAULT NULL DEFAULT 1",
    "score INTEGER GENERATED ALWAYS AS (0) VIRTUAL NOT NULL",
    "score INTEGER NOT NULL AS ((-1))",
    "label TEXT AS ('not null; DEFAULT') VIRTUAL NOT NULL",
  ]) {
    assert.deepEqual(kinds(`ALTER TABLE sample ADD ${column};`), [], column);
  }
});

test("a table created in the same file may be dropped or renamed there", () => {
  assert.deepEqual(
    kinds("CREATE TABLE t_new (id TEXT); ALTER TABLE t_new RENAME TO t_final; DROP TABLE t_new;"),
    [],
  );
});

test("a rollback-safe comment accepts the next statement only", () => {
  assert.deepEqual(
    kinds("-- rollback-safe: rebuild keeps the name\nDROP TABLE a;\nDROP TABLE b;"),
    ["reference:b"],
  );
  assert.deepEqual(kinds("-- comment mentioning DROP TABLE x;\nSELECT 1;"), []);
  assert.deepEqual(kinds("INSERT INTO t VALUES ('drop table x; here');"), []);
  assert.deepEqual(kinds(`
    -- rollback-safe: callers always provide a usable id
    ALTER TABLE t ADD COLUMN a AS (id) NOT NULL;
    ALTER TABLE t ADD COLUMN b AS (id);
    ALTER TABLE t ADD COLUMN c DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE t ADD COLUMN d AS (id) NOT NULL;
  `), ["not-null:t"]);
});

test("DEFAULT and NOT NULL are read from the column, not from quoted text or CHECK expressions", () => {
  assert.deepEqual(kinds("ALTER TABLE t ADD COLUMN c TEXT NOT NULL CHECK (c <> 'default');"), ["not-null:t"]);
  assert.deepEqual(kinds("ALTER TABLE t ADD COLUMN c TEXT CHECK (c IS NOT NULL OR d IS NULL);"), []);
  assert.deepEqual(kinds("ALTER TABLE t ADD COLUMN c TEXT NOT NULL DEFAULT 'x';"), []);
  assert.deepEqual(kinds('ALTER TABLE t ADD COLUMN "a,b" TEXT NOT NULL;'), ["not-null:t"]);
});

test("SQLite bracket identifiers do not supply column constraints or SQL delimiters", () => {
  const cases = [
    ["[default] INTEGER NOT NULL", ["not-null:directory"]],
    ["[generated] INTEGER NOT NULL", ["not-null:directory"]],
    ["[not null] INTEGER", []],
    ["[a;--,/*(] INTEGER NOT NULL", ["not-null:directory"]],
    ["[default] INTEGER NOT NULL DEFAULT 0", []],
    ['"default" INTEGER NOT NULL', ["not-null:directory"]],
    ["`default` INTEGER NOT NULL", ["not-null:directory"]],
    ["'default' INTEGER NOT NULL", ["not-null:directory"]],
    ["c TEXT NOT /* DEFAULT */ NULL -- DEFAULT 'x'\n", ["not-null:directory"]],
    ["c TEXT NOT NULL CHECK (c <> 'it''s DEFAULT; --')", ["not-null:directory"]],
    ["c TEXT NOT NULL DEFAULT 'it''s DEFAULT; --'", []],
  ];
  assert.deepEqual(
    cases.map(([column]) => kinds(`ALTER TABLE directory ADD COLUMN ${column};`)),
    cases.map(([, expected]) => expected),
  );
});

test("a table created after its drop is a rebuild of a live table, not exempt", () => {
  assert.deepEqual(kinds("DROP TABLE live; CREATE TABLE live (k TEXT);"), ["reference:live"]);
  assert.deepEqual(kinds("CREATE TABLE fresh (k TEXT); DROP TABLE fresh;"), []);
});

test("a table is dropped only in the release after the one that stops using it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "migration-safety-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" },
    }).trim();
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    git("add", ".");
    git("commit", "-qm", "release");
    return git("rev-parse", "HEAD");
  };
  const check = (base) =>
    spawnSync(process.execPath, [path.join(__dirname, "check-migration-safety.cjs"), base], { cwd: dir, encoding: "utf8" }).status;
  try {
    git("init", "-q");
    const live = commit({ "migrations/0001.sql": "CREATE TABLE legacy_thing (id TEXT);\n", "app.ts": "read('legacy_thing');\n" });
    const stopped = commit({ "app.ts": "read('other');\n" });
    commit({ "migrations/0002.sql": "DROP TABLE legacy_thing;\n" });
    assert.equal(check(live), 1);
    assert.equal(check(stopped), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
