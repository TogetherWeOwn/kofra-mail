const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");

const root = join(__dirname, "../..");

function checkTestJobs(t, makefile) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-policy-export-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  for (const file of [
    ".github/workflows",
    ".github/scripts/workflow-policy.test.cjs",
    ".github/scripts/ci-changes.cjs",
    "workers/mail-backend/package.json",
  ]) {
    const destination = join(dir, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, file), destination, { recursive: true });
  }
  if (makefile) cpSync(join(root, "Makefile"), join(dir, makefile));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "junction");

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    "--test", "--test-reporter=tap", "--test-name-pattern=^ci\\.yml: the Test jobs",
    ".github/scripts/workflow-policy.test.cjs",
  ], { cwd: dir, encoding: "utf8", env });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

test("the workflow test matrix check runs in a non-git export with its Makefile", (t) => {
  const { status, output } = checkTestJobs(t, "Makefile");
  assert.equal(status, 0, output);
  assert.match(output, /^# pass 1$/m);
  assert.match(output, /^# skipped 0$/m);
});

for (const makefile of [undefined, "GNUmakefile"]) {
  test(`the workflow test matrix check fails without Makefile in a non-git export (${makefile ?? "no makefile"})`, (t) => {
    const { status, output } = checkTestJobs(t, makefile);
    assert.equal(status, 1, output);
    assert.match(output, /^not ok 1 - ci\.yml: the Test jobs/m);
    assert.match(output, /Makefile: No such file or directory/);
  });
}
