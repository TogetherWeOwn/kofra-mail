const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const limits = require("./pr-limits.cjs");

test("pr-limits.yml: every job is a dry run until PR_LIMITS_ENFORCE is true", () => {
  const text = readFileSync(join(__dirname, "../workflows/pr-limits.yml"), "utf8");
  const switches = [...text.matchAll(/DRY_RUN: \$\{\{ (.*) \}\}/g)].map((m) => m[1]);
  assert.equal(switches.length, 2);
  for (const expression of switches) assert.match(expression, /^vars\.PR_LIMITS_ENFORCE != 'true'(?: \|\||$)/);
});

function fakeGitHub() {
  const writes = [];
  const hoursAgo = (n) => new Date(Date.now() - n * 3_600_000).toISOString();
  const labels = { nodes: [{ name: "triage:closing" }] };
  const github = {
    writes,
    graphql: async (_query, variables) => {
      if (variables.q) return { search: { nodes: [{ number: 1 }, { number: 2 }, { number: 3 }] } };
      if (variables.number) return { repository: { pullRequest: { state: "OPEN", mergeable: "MERGEABLE", updatedAt: hoursAgo(100), labels } } };
      const pr = { number: 9, mergeable: "MERGEABLE", baseRefName: "main", updatedAt: hoursAgo(100), author: { login: "newcomer-test" }, labels,
        timelineItems: { nodes: [{ createdAt: hoursAgo(100), label: { name: "triage:closing" } }] } };
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [pr] } } };
    },
    rest: {
      repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission: "read" } }) },
      issues: { createComment: async () => writes.push("comment"), removeLabel: async () => writes.push("unlabel") },
      pulls: { update: async () => writes.push("close") },
    },
  };
  return github;
}

const core = { info() {}, notice() {}, warning() {} };
const repo = { owner: "example", repo: "mail" };

test("a dry run labels, comments on and closes nothing; enforcing closes the same PRs", async () => {
  const author = { login: "newcomer-test", type: "User" };
  const context = { repo, payload: { action: "opened", sender: author, pull_request: { number: 4, user: author, labels: [] } } };
  for (const dryRun of [true, false]) {
    const github = fakeGitHub();
    await limits.enforceOpenLimit({ github, context, core, dryRun });
    await limits.sweep({ github, context: { repo }, core, dryRun });
    assert.deepEqual(github.writes, dryRun ? [] : ["comment", "close", "comment", "close", "unlabel"]);
  }
});

test("an empty or malformed exemption list throws instead of reading as nobody exempt", () => {
  assert.deepEqual([...limits.parseExemptions("# trusted\ngithub:Example-User\n")], ["example-user"]);
  for (const text of ["", "# only a comment\n", "github:ok\nnot a login\n"]) assert.throws(() => limits.parseExemptions(text));
});
