const assert = require("node:assert/strict");
const { test } = require("node:test");
const { decide } = require("./ci-changes.cjs");

test("change detection fails open: an unknown path or an unresolved diff runs every job", () => {
  assert.deepEqual(decide([".github/workflows/deploy-production.yml"], false).affected, ["everything"]);
  assert.deepEqual(decide(null, false).affected, ["everything"]);
  assert.deepEqual(decide(["docs/guide.md"], false).affected, []);
});
