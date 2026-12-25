const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const RULES = ".github/scripts/repo-rules.test.cjs";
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

// The repository's own files, with repo-rules as the only workflow test so that this test does not run itself.
function makeTree(t, plant) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-check-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const tree = path.join(base, "tree");
  for (const file of list(git(ROOT, "ls-files", "-z"))) {
    if (/^\.github\/scripts\/.*\.test\.cjs$/.test(file) && file !== RULES) continue;
    const from = path.join(ROOT, file);
    if (!fs.lstatSync(from, { throwIfNoEntry: false })?.isFile()) continue;
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
    fs.copyFileSync(from, path.join(tree, file));
  }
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
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp, XDG_CACHE_HOME: path.join(base, "cache"), NODE_PATH: path.join(ROOT, "node_modules") };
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
for (const [file, text] of [
  ["services/zz.test.ts", "// planted-content\n"],
  ["zz.test.ts", "// planted-content\n"],
  ["docs/zz.ts", SUPPRESSION],
  ["apps/web/src/.zz.ts", SUPPRESSION],
  ["packages/zz-link.test.ts", null],
]) {
  test(`an export fails, as the checkout does, when it cannot check ${file}`, (t) => {
    const fixture = makeTree(t, (tree) => (text === null ? link(tree, file) : write(tree, file, text)));
    const exported = runCheck(fixture);
    assert.equal(exported.status, 1, exported.output);
    assert.ok(exported.output.split("\n").some((line) => line.trim() === file), exported.output);
    assert.doesNotMatch(exported.output, /planted-content/);
    asCheckout(fixture.tree);
    assert.equal(runCheck(fixture).status, 1);
  });
}

test("an export passes, as the checkout does, and leaves unrelated files and symlinks out of its copy", (t) => {
  const files = ["docs/zz-notes.txt", "zz.pem", "apps/web/zz.key", "apps/web/.env", "node_modules/zz/index.test.ts"];
  const links = ["docs/zz-link.ts", "apps/web/src/zz-link.ts"];
  const fixture = makeTree(t, (tree) => {
    for (const file of files) write(tree, file, SUPPRESSION);
    for (const file of links) link(tree, file);
  });
  const exported = runCheck(fixture);
  assert.equal(exported.status, 0, exported.output);
  assert.ok(exported.index.includes("package.json"));
  assert.deepEqual(exported.disk, exported.index);
  assert.deepEqual(exported.index.filter((file) => [...files, ...links].includes(file)), []);
  asCheckout(fixture.tree);
  const checkout = runCheck(fixture);
  assert.equal(checkout.status, 0, checkout.output);
});
