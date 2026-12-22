const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { parseArgs } = require("node:util");
const { parse } = require("yaml");

const ROOT = path.resolve(__dirname, "../..");
const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
const lines = (text) => text.split("\n").filter(Boolean);

function grep(pattern, ...paths) {
  try {
    return lines(git("grep", "-nE", pattern, "--", ...paths, ":!.github/scripts/repo-rules.test.cjs"));
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
}

const TEST_FILE = /[\w./*-]+\.test\.(?:ts|mjs|cjs)\b/g;
const globRegex = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);

const UNITTEST_OPTIONS = {
  "start-directory": { type: "string", short: "s", default: "." },
  pattern: { type: "string", short: "p", default: "test*.py" },
};
const pythonTests = (commands) =>
  [...commands.matchAll(/unittest discover((?:\\\n|[^;&|\n])*)/g)].map(([, text]) => {
    const args = text.replace(/["'\\]/g, "").split(/\s+/).filter(Boolean);
    const { values } = parseArgs({ args, options: UNITTEST_OPTIONS, strict: false });
    return `${values["start-directory"]}/${values.pattern}`;
  });

function pullRequestCommands({ on, jobs }) {
  const events = typeof on === "object" && !Array.isArray(on) ? Object.keys(on) : [on].flat();
  if (!events.includes("pull_request")) return "";
  return Object.values(jobs).flatMap((job) => job.steps ?? []).map((step) => step.run ?? "").join("\n");
}

test("every committed test file runs under a package script or a pull request workflow", () => {
  const sources = lines(git("ls-files", "package.json", "*/package.json", ".github/workflows/*.y*ml"));
  const runners = sources.flatMap((source) => {
    const text = fs.readFileSync(path.join(ROOT, source), "utf8");
    const commands = source.endsWith("package.json") ? Object.values(JSON.parse(text).scripts ?? {}).join("\n") : pullRequestCommands(parse(text));
    const base = source.endsWith("package.json") ? path.posix.dirname(source) : ".";
    return [...commands.matchAll(TEST_FILE)].map(([glob]) => glob).concat(pythonTests(commands)).map((glob) => globRegex(path.posix.join(base, glob)));
  });
  const orphans = lines(git("ls-files", "*.test.ts", "*.test.mjs", "*.test.cjs", "*/tests/test_*.py")).filter((file) => !runners.some((runner) => runner.test(file)));
  assert.deepEqual(orphans, [], "No pull request check runs these test files. Add a .test file's directory to a node --test glob in the nearest package.json, and a Python test to the unittest step in ci.yml.");
});

test("no compiler suppressions or any types", () => {
  const suppressions = grep("@ts-(ignore|expect-error|nocheck)", "*.ts", "*.svelte", "*.js", "*.mjs", "*.cjs");
  assert.deepEqual(suppressions, [], "Model the type instead of silencing the compiler.");
  const anys = grep(String.raw`\bas any\b|:\s*any\b|<any>`, "*.ts", "*.svelte", ":!*.test.*", ":!**/test/**", ":!**/tests/**", ":!**/test-rust/**");
  assert.deepEqual(anys, [], "Replace any with the real type, or unknown parsed at the boundary.");
});

const WEB_IMPORTS_OF_WORKERS = [
  "apps/web/src/lib/server/mail-api.ts -> workers/mail-backend/src/link-uploads.ts",
  "apps/web/src/lib/server/mail-api.ts -> workers/mail-backend/src/mailbox-name.ts",
  "apps/web/src/lib/server/mail-api.ts -> workers/mail-backend/src/staff-inbox.ts",
  "apps/web/src/lib/server/staff-inbox-access.ts -> workers/mail-backend/src/bytes.ts",
  "apps/web/src/lib/server/staff-inbox-access.ts -> workers/mail-backend/src/staff-inbox.ts",
];

test("apps/web adds no imports of Worker internals", () => {
  const found = grep(String.raw`from '(\.\./)+workers/`, "apps/web/src").map((hit) => {
    const [file] = hit.split(":");
    const target = /from '([^']+)'/.exec(hit)[1];
    return `${file} -> ${path.posix.normalize(path.posix.join(path.posix.dirname(file), target))}`;
  });
  const added = [...new Set(found)].filter((edge) => !WEB_IMPORTS_OF_WORKERS.includes(edge));
  assert.deepEqual(added, [], "The web app reaches the backend through contracts/mail-api. Move shared code into packages/ or contracts/ instead of importing a Worker's source.");
  const gone = WEB_IMPORTS_OF_WORKERS.filter((edge) => !found.includes(edge));
  assert.deepEqual(gone, [], "These imports are gone. Delete them from WEB_IMPORTS_OF_WORKERS.");
});
