const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const list = (text) => text.split("\0").filter(Boolean).sort();

function write(dir, file, text) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

function link(dir, file) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.symlinkSync(path.join(dir, "package.json"), path.join(dir, file));
}

// A fixed tree, so that the result does not depend on which files the repository tracks. An export copies all of it.
const CI = "on: pull_request\njobs:\n  lint:\n    steps:\n      - run: node --test .github/scripts/*.test.cjs\n";
const COPIED = {
  ".agents/skills/zz/helpers/zz.mjs": "export {};\n",
  ".github/actions/zz/action.yml": "name: zz\n",
  ".github/agent-check.sh": fs.readFileSync(path.join(ROOT, ".github/agent-check.sh"), "utf8"),
  ".github/scripts/repo-rules.test.cjs": fs.readFileSync(path.join(ROOT, ".github/scripts/repo-rules.test.cjs"), "utf8"),
  ".github/workflows/ci.yml": CI,
  ".gitignore": "node_modules/\n.env*\n",
  "apps/web/src/zz.svelte": "<p>zz</p>\n",
  "package.json": "{}\n",
  "scripts/lint-workflows.sh": "true\n",
  "tools/zz/action.yml": "name: zz\n",
  "workers/mail-backend/migrations/0001_zz.sql": "SELECT 1;\n",
  "workers/mail-backend/tsconfig.json": "{}\n",
  "workers/zz/src/zz.ts": "export {};\n",
};
// The other rules need files that this tree does not have.
const RULES = "^(every committed test file runs|no compiler suppressions)";

function makeTree(t, plant) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-check-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const tree = path.join(base, "tree");
  for (const [file, text] of Object.entries(COPIED)) write(tree, file, text);
  plant(tree);
  return { base, tree };
}

// npm is a stub that records what the check would run on. The real rules then run with this checkout's packages.
function runCheck({ base, tree }) {
  const [bin, tmp] = ["bin", "tmp"].map((name) => path.join(base, name));
  for (const dir of [bin, tmp]) fs.mkdirSync(dir, { recursive: true });
  const [disk, index] = ["disk", "index"].map((name) => path.join(base, name));
  for (const file of [disk, index]) fs.rmSync(file, { force: true });
  fs.writeFileSync(
    path.join(bin, "npm"),
    `#!/bin/sh\nfind . -path ./.git -prune -o ! -type d -printf '%P\\0' > "${disk}"\ngit ls-files -z > "${index}"\n`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: tmp,
    XDG_CACHE_HOME: path.join(base, "cache"),
    NODE_PATH: path.join(ROOT, "node_modules"),
    NODE_OPTIONS: `--test-name-pattern="${RULES}"`,
  };
  delete env.NODE_TEST_CONTEXT;
  const { status, stdout, stderr } = spawnSync("bash", [".github/agent-check.sh", "workflow-tests"], { cwd: tree, env, encoding: "utf8" });
  assert.deepEqual(fs.readdirSync(tmp), [], "The check left a temporary copy behind.");
  const read = (file) => (fs.existsSync(file) ? list(fs.readFileSync(file, "utf8")) : null);
  return { status, output: stdout + stderr, disk: read(disk), index: read(index) };
}

function asCheckout(tree) {
  git(tree, "init", "-q");
  git(tree, "-c", "core.hooksPath=/dev/null", "add", "-A");
}

// Split so that the suppression rule does not match this file.
const SUPPRESSION = `// @ts-${"ignore"} planted-content\n`;
for (const [file, text, checkout] of [
  ["services/zz.test.ts", "// planted-content\n", 1],
  ["zz.test.ts", "// planted-content\n", 1],
  ["docs/zz.ts", SUPPRESSION, 1],
  ["apps/web/src/.zz.ts", SUPPRESSION, 1],
  ["packages/zz-link.test.ts", null, 1],
  ["eslint.config.mjs", "// planted-content\n", 0],
  ["apps/web/src/lib/zz.mts", "// planted-content\n", 0],
  ["apps/web/src/lib/zz.tsx", "// planted-content\n", 0],
  ["services/zz/action.yml", "# planted-content\n", 0],
  ["services/zz/action.yaml", "# planted-content\n", 0],
]) {
  test(`an export is refused when it cannot check ${file}, and a checkout exits ${checkout}`, (t) => {
    const fixture = makeTree(t, (tree) => (text === null ? link(tree, file) : write(tree, file, text)));
    const exported = runCheck(fixture);
    assert.equal(exported.status, 1, exported.output);
    assert.ok(exported.output.split("\n").some((line) => line.trim() === file), exported.output);
    assert.doesNotMatch(exported.output, /planted-content/);
    asCheckout(fixture.tree);
    const { status, output } = runCheck(fixture);
    assert.equal(status, checkout, output);
  });
}

test("an export passes, as the checkout does, and copies only the files it needs", (t) => {
  const fixture = makeTree(t, (tree) => {
    for (const file of [
      ".agents/skills/zz/SKILL.md",
      ".agents/skills/zz/node_modules/zz/index.mjs",
      ".agents/skills/zz/zz.pem",
      "apps/web/.env",
      "apps/web/src/zz.css",
      "apps/web/zz.key",
      "docs/zz-notes.txt",
      "node_modules/zz/index.test.ts",
      "workers/mail-backend/zz.sql",
      "workers/zz/tsconfig.json",
      "zz.pem",
    ]) write(tree, file, SUPPRESSION);
    for (const file of [".agents/skills/zz/zz-link.mjs", "apps/web/src/zz-link.ts", "docs/zz-link.ts"]) link(tree, file);
  });
  const exported = runCheck(fixture);
  assert.equal(exported.status, 0, exported.output);
  assert.deepEqual(exported.index, Object.keys(COPIED).sort());
  assert.deepEqual(exported.disk, exported.index);
  asCheckout(fixture.tree);
  const checkout = runCheck(fixture);
  assert.equal(checkout.status, 0, checkout.output);
});
