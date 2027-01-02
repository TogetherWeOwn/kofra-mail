const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, posix } = require("node:path");
const { before, test } = require("node:test");
const { parse, parseDocument, stringify } = require("yaml");
const { decide } = require("./ci-changes.cjs");

const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((file) => {
    const text = readFileSync(join(dir, file), "utf8");
    return { file, text, workflow: parse(text) };
  });

const workflowFor = (file) => workflows.find((w) => w.file === file).workflow;
const { "runs-on": image } = workflowFor("ci.yml").jobs.lint;

function someScalar(value, matches, key = "") {
  if (!value || typeof value !== "object") return matches(String(value), key);
  return Object.entries(value).some(([name, item]) => matches(name, "") || someScalar(item, matches, name));
}

function declaresWrite({ permissions }) {
  return permissions === "write-all" || permissions?.contents === "write" || permissions?.packages === "write";
}

function canWrite(job, workflow) {
  if (job.permissions == null && declaresWrite(workflow)) return true;
  const grant = /(?:contents|packages)["']?:\s*["']?write|write-all|create-github-app-token/;
  return someScalar(job, (text, key) => grant.test(`${key}: ${text}`));
}

function runsProjectCode(job) {
  const command = /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/;
  return someScalar(job, (text) => command.test(text));
}

// Use the smallest permitted budget for the exact upstream dispatch contract.
// Any edit to that file needs fresh verification of the lower bound.
function cutOffJobs(workflow, text = "") {
  return Object.entries(workflow.jobs).flatMap(([name, job]) => {
    // GitHub stops a job after 360 minutes by default. An expression has no value until the run, so only whole minutes are allowed.
    let limit = job["timeout-minutes"] ?? 360;
    if (name === "codex" && limit === "${{ fromJSON(inputs.timeout_minutes) }}" &&
        require("node:crypto").createHash("sha256").update(text).digest("hex") === "ad9820480751e2f577904ee97ca8aa669cb0b64580c6f2f8070a5923d9b2ef83") {
      assert.match(job.steps[0].run, /TIMEOUT_MINUTES < 5 .* TIMEOUT_MINUTES > 300/);
      limit = 5;
    }
    const parts = (job.steps ?? []).flatMap((step) => step["timeout-minutes"] ?? []);
    const odd = [limit, ...parts].filter((minutes) => !Number.isInteger(minutes) || minutes < 1);
    if (odd.length > 0) return [`${name} has the time limit ${odd.join(", ")}. Write whole minutes.`];
    const needed = parts.reduce((total, minutes) => total + minutes, 0);
    return needed > limit ? [`${name} stops after ${limit} minutes but its steps may use ${needed}`] : [];
  });
}

function skippedRunTakesSlot(workflow) {
  const group = String(workflow.concurrency?.group ?? workflow.concurrency ?? "");
  const first = Object.values(workflow.jobs).filter((job) => !job.needs);
  return group !== "" && !group.includes("github.run_id") && first.every((job) => job.if !== undefined);
}

// Only a plain, single-line display name can mention secrets outside a step.
// Keep the YAML node for that distinction, including escapes in quoted names.
function sharedSecrets(text) {
  const doc = parseDocument(text);
  assert.deepEqual(doc.errors, []);
  const { jobs, ...top } = doc.toJS();
  function exposed({ name, ...fields }, path) {
    const node = doc.getIn([...path, "name"], true);
    const plain = node?.type === "PLAIN" && /^\w[\w ,.()/-]*$/.test(text.slice(...node.range.slice(0, 2)));
    return /secrets|\\[xu]/i.test(JSON.stringify(plain ? fields : { name, ...fields }));
  }
  return [
    ...(exposed(top, []) ? ["the workflow"] : []),
    ...Object.entries(jobs)
      // A call of a reusable workflow passes secrets: explicitly.
      .filter(([id, { steps, ...job }]) => !job.uses && exposed(job, ["jobs", id]))
      .map(([id]) => id),
  ];
}

// A ref can reach checkout through an environment variable or a script.
// Check the source of the value, including inputs to reusable workflows.
function usesPullRequestHead(workflow) {
  const head = /\bgithub\.(?:head_ref|event\.pull_request\.head\.(?:sha|ref))\b|\bGITHUB_HEAD_REF\b/i;
  return someScalar(workflow, (text) => head.test(text.replace(/\[\s*'(\w+)'\s*\]/g, ".$1").replace(/\s*\.\s*/g, ".")));
}

for (const { file, text, workflow } of workflows) {
  test(`${file}: third-party actions are pinned to a full commit SHA`, () => {
    const actions = Object.values(workflow.jobs).flatMap((job) => [job, ...(job.steps ?? [])]);
    for (const { uses: ref } of actions) {
      if (!ref) continue;
      // ./ and $/ are actions in this repository; $/ reads them at the workflow's own commit.
      if (ref.startsWith("./") || ref.startsWith("$/") || ref.startsWith("docker://")) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not pinned to a commit SHA`);
    }
  });

  test(`${file}: permissions are declared, at the top or on every job`, () => {
    if (workflow.permissions != null) return;
    for (const [name, job] of Object.entries(workflow.jobs)) {
      assert.ok(job.permissions, `${name} has no permissions block`);
    }
  });

  test(`${file}: write permissions are scoped to individual jobs`, () => {
    const { permissions } = workflow;
    assert.notEqual(permissions, "write-all", "Grant only read permissions to the whole workflow");
    assert.ok(!Object.values(permissions ?? {}).includes("write"), "Grant write permissions only in the job that needs them");
  });

  test(`${file}: secrets reach steps, never the whole workflow or job`, () => {
    assert.deepEqual(sharedSecrets(text), []);
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (job.uses) continue;
      assert.ok(!(canWrite(job, workflow) && runsProjectCode(job)), `${name} can write and runs code`);
    }
  });

  test(`${file}: a job's timeout covers the time limits of its steps`, () => {
    assert.deepEqual(cutOffJobs(workflow, text), [], "The last steps, such as a rollback, can be cut off. Raise the job's timeout-minutes.");
  });

  test(`${file}: a run that skips every job never takes a concurrency slot`, () => {
    assert.ok(
      !skippedRunTakesSlot(workflow),
      "A run whose jobs all skip still joins a workflow-level concurrency group and cancels the run waiting in it. Move concurrency: into the job.",
    );
  });

  test(`${file}: every job runs on the image that pull requests test`, () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      // A job that calls a reusable workflow has no runner of its own.
      if (job.uses) continue;
      assert.equal(job["runs-on"], image, `${name} runs on an image that no pull request tests. Set runs-on: ${image}, as ci.yml does.`);
    }
  });

  if (triggers(workflow).includes("pull_request_target")) {
    test(`${file}: pull_request_target never checks out the pull request's code`, () => {
      assert.equal(usesPullRequestHead(workflow), false, "Keep PR head refs out of privileged workflow inputs and scripts");
    });
  }
}

test("the PR head check follows the source of a ref through inputs, environment and scripts", () => {
  const ref = "${{ github.event.pull_request.head.sha }}";
  const checkout = { with: { ref: "${{ env.SOURCE }}" } };
  for (const workflow of [
    { env: { SOURCE: ref }, jobs: { a: { steps: [checkout] } } },
    { jobs: { a: { env: { SOURCE: ref }, steps: [checkout] } } },
    { jobs: { a: { steps: [{ env: { SOURCE: ref }, run: 'git checkout "$SOURCE"' }] } } },
    { jobs: { a: { steps: [{ run: "git checkout ${{ github.event.pull_request.head['ref'] }}" }] } } },
    { jobs: { a: { with: { ref } } } },
  ]) assert.equal(usesPullRequestHead(workflow), true);
  assert.equal(usesPullRequestHead({ jobs: { a: { steps: [{ with: { ref: "${{ github.event.repository.default_branch }}" } }] } } }), false);
});

test("the PR head check follows refs in a job container", () => {
  const ref = "${{ github.event.pull_request.head.sha }}";
  assert.ok(usesPullRequestHead({ jobs: { a: { container: { env: { ref } } } } }));
});

test("a job can request a write token separately from its own permissions", () => {
  for (const scope of ["contents", "packages"]) {
    const job = { steps: [{ uses: "./token", with: { [`permission-${scope}`]: "write" } }, { run: "npm ci" }] };
    assert.ok(canWrite(job, { permissions: {} }) && runsProjectCode(job));
    job.steps[0].with[`permission-${scope}`] = "read";
    assert.equal(canWrite(job, { permissions: {} }), false);
  }
});

test("a trailing line of spaces does not hide a project command from the write-token check", () => {
  const job = parse("permissions: { contents: write }\nsteps:\n  - run: |-\n      echo\n      npm ci\n        \n");
  assert.ok(canWrite(job, {}) && runsProjectCode(job));
  assert.equal(runsProjectCode({ steps: [{ run: "echo" }] }), false);
});

function assertPinnedRunnerImage(runner) {
  assert.match(runner, /^(?!.*-latest(?:-|$))[a-z][a-z\d-]*-\d+(?:\.\d+)*(?:-[a-z\d]+)*$/i,
    "Name a versioned runner image, such as ubuntu-24.04.");
}

test("ci.yml pins its runner image", () => {
  assertPinnedRunnerImage(image);
});

test("ci.yml rejects an expression-selected runner image", () => {
  assert.throws(() => assertPinnedRunnerImage("${{ 'ubuntu-latest' }}"), /Name a versioned runner image/);
});

test("the dispatch budget covers explicit steps even at the minimum and rejects drift", () => {
  const { text, workflow } = workflows.find(({ file }) => file === "codex-agent.yml");
  assert.deepEqual(cutOffJobs(workflow, text), []);
  assert.ok(cutOffJobs(workflow, text + "# changed").length);
  const extended = structuredClone(workflow);
  extended.jobs.codex.steps.push({ "timeout-minutes": 6 });
  assert.ok(cutOffJobs(extended, text).length);
});

test("the timeout check adds up step limits, knows GitHub's default job limit and takes only whole minutes", () => {
  for (const [cutOff, job] of [
    [true, "{ timeout-minutes: 15, steps: [{ timeout-minutes: 12 }, { run: build }, { timeout-minutes: 10 }] }"],
    [true, "{ timeout-minutes: 15, steps: [{ timeout-minutes: 16 }, { timeout-minutes: '${{ vars.LIMIT }}' }] }"],
    [true, "{ steps: [{ timeout-minutes: 200 }, { timeout-minutes: 200 }] }"],
    [false, "{ timeout-minutes: 22, steps: [{ timeout-minutes: 12 }, { run: build }, { timeout-minutes: 10 }] }"],
    [true, "{ timeout-minutes: 15, steps: [{ timeout-minutes: '${{ vars.LIMIT }}' }] }"],
    [true, "{ timeout-minutes: '${{ vars.LIMIT }}', steps: [{ timeout-minutes: 12 }] }"],
    [true, "{ timeout-minutes: 15, steps: [{ timeout-minutes: 7.5 }] }"],
    [true, "{ timeout-minutes: 15, steps: [{ timeout-minutes: 0 }] }"],
    [false, "{ steps: [{ timeout-minutes: 160 }, { timeout-minutes: 200 }] }"],
    [false, "{ uses: ./.github/workflows/build.yml }"],
  ]) assert.equal(cutOffJobs(parse(`jobs: { deploy: ${job} }`)).length > 0, cutOff, job);
});

test("the queue check fails only when every job can skip and runs share a workflow-level group", () => {
  const runId = "'sweep-${{ github.run_id }}'";
  for (const [taken, workflow] of [
    [true, "{ concurrency: sweep, jobs: { sweep: { if: vars.ON } } }"],
    [true, `{ concurrency: { group: sweep }, env: { RUN: ${runId} }, jobs: { sweep: { if: vars.ON } } }`],
    [true, "{ concurrency: sweep, jobs: { sweep: { if: vars.ON }, report: { needs: sweep } } }"],
    [false, "{ jobs: { sweep: { if: vars.ON, concurrency: sweep } } }"],
    [false, `{ concurrency: { group: ${runId} }, jobs: { sweep: { if: vars.ON } } }`],
    [false, "{ concurrency: sweep, jobs: { sweep: { if: vars.ON }, always: { steps: [] } } }"],
  ]) assert.equal(skippedRunTakesSlot(parse(workflow)), taken, workflow);
});

test("a secret for a whole workflow or job is seen in every form, in any workflow", () => {
  for (const file of ["ci.yml", "deploy-production.yml"]) {
    const source = workflowFor(file);
    const [first, job] = Object.entries(source.jobs).find(([, job]) => job.steps);
    const withJob = (replacement) => stringify({ ...source, jobs: { ...source.jobs, [first]: replacement } });
    for (const env of [
      "env:\n  TOKEN: ${{ secrets.EXAMPLE }}\n",
      "env:\n  TOKEN: >-\n    ${{\n    secrets.EXAMPLE\n    }}\n",
      "env:\n  TOKEN: |\n    ${{\n\n    secrets['EXAMPLE'] }}\n",
      "env:\n  A: b\n\n  ALL: ${{ toJSON(secrets) }}\n",
      "env: { TOKEN: '${{ secrets.EXAMPLE }}' }\n",
      'env: { TOKEN: "${{ \\x73ecrets.EXAMPLE }}" }\n',
    ]) {
      const extra = parse(env);
      assert.deepEqual(sharedSecrets(stringify({ ...source, ...extra })), ["the workflow"], `${file}: ${env}`);
      assert.deepEqual(sharedSecrets(withJob({ ...extra, ...job })), [first], `${file}, before the steps: ${env}`);
      const steps = [{ run: "echo", ...extra }, ...job.steps];
      assert.deepEqual(sharedSecrets(withJob({ ...job, steps, ...extra })), [first], `${file}, after the steps: ${env}`);
      assert.deepEqual(
        sharedSecrets(withJob({ ...job, steps })),
        [],
        `${file}, in one step: ${env}`,
      );
    }
  }
});

test("a name may mention secrets, and an expression in it may not", () => {
  const text = (name, more = "") => `name: ${name}\non: push\njobs:\n  a:\n    name: ${name}\n${more}    steps:\n      - run: echo\n`;
  assert.deepEqual(sharedSecrets(text("Deploy production without shared secrets")), []);
  for (const name of ["${{ secrets.A }}", '"${{ secrets.A }}"', "all\n      ${{ secrets.A }}", '"\\x73ecrets"', ">-\n      ${{\n      secrets.A }}"]) {
    assert.deepEqual(sharedSecrets(text(name)), ["the workflow", "a"], name);
  }
  assert.deepEqual(sharedSecrets(text("secrets", "    env:\n      name: ${{ secrets.A }}\n")), ["a"]);
  assert.deepEqual(sharedSecrets(text("secrets", "    env:\n      A: ${{\n        secrets.A }}\n")), ["a"]);
});

function triggers({ on }) {
  if (typeof on === "string") return [on];
  return Array.isArray(on) ? on : Object.keys(on);
}

const environmentName = ({ environment }) => environment?.name ?? environment ?? "";
// An expression can name production. An expression in the environment URL cannot.
const production = (job) => /production|\$\{\{/i.test(environmentName(job));
const productionJobs = (entries) =>
  entries.flatMap(({ file, workflow }) =>
    Object.entries(workflow.jobs)
      .filter(([, job]) => production(job))
      .map(([name]) => ({ file, name, all: workflow.jobs })),
  );

// A workflow can also start a production deploy. A message about it does not count.
function namesDeploy(text) {
  return /deploy(?:-[\w-]*| )production/i.test(text.replace(/^ *#.*$|^ *echo "(?:[^"$`]|\$\{?\w)*"(?: >&2)?$/gm, ""));
}

function reachesProduction({ name, ...workflow }) {
  return Object.values(workflow.jobs).some(production) || someScalar(workflow, namesDeploy);
}

test("only a manual run starts a workflow that can reach production", () => {
  const reaching = workflows.filter(({ workflow }) => reachesProduction(workflow));
  assert.ok(reaching.some(({ file }) => file === "deploy-production.yml"), "deploy-production.yml is not recognized");
  for (const { file, workflow } of reaching) {
    assert.deepEqual(triggers(workflow), ["workflow_dispatch"], `${file} can reach production without a manual run`);
  }
});

const productionTag = "refs/tags/production-20261228-180000";
const needed = (job) => [job.needs ?? []].flat();
const statusFunctions = ["always", "cancelled", "failure", "success"];
let actions, truthy;
before(async () => {
  actions = await import("@actions/expressions");
  ({ truthy } = await import("@actions/expressions/result"));
});

function condition(job) {
  let source = String(job.if ?? true);
  if (source.includes("${{")) {
    assert.ok(source.startsWith("${{") && source.endsWith("}}"), "An Actions expression must occupy the entire condition");
    source = source.slice(3, -2);
  }
  const { tokens } = new actions.Lexer(source).lex();
  const functions = statusFunctions.map((name) => ({ name, minArgs: 0, maxArgs: 0 }));
  const expression = new actions.Parser(tokens, ["github", "inputs", "needs"], functions).parse();
  const asks = tokens.some(({ lexeme }, i) => statusFunctions.includes(lexeme.toLowerCase()) && tokens[i + 1]?.lexeme === "(");
  return { expression, asks };
}

// Sampling refs alone misses a condition that admits just one other branch. Require the
// tag check on every alternative, either here or in a job that must have succeeded.
function requires(expression, match) {
  if (expression.group) return requires(expression.group, match);
  if (expression.operator?.lexeme === "&&") return expression.args.some((arg) => requires(arg, match));
  if (expression.operator?.lexeme === "||") return expression.args.every((arg) => requires(arg, match));
  return match(expression);
}

const isRef = (arg) => arg.expr?.name?.lexeme.toLowerCase() === "github" && arg.index?.literal?.value === "ref";

function isTagGuard(expression) {
  if (expression.functionName?.lexeme.toLowerCase() !== "startswith") return false;
  const [ref, prefix] = expression.args;
  return isRef(ref) && prefix.literal?.value === "refs/tags/production-";
}

function isMainGuard({ operator, left, right }) {
  if (operator?.lexeme !== "==") return false;
  return (isRef(left) && right.literal?.value === "refs/heads/main") ||
    (isRef(right) && left.literal?.value === "refs/heads/main");
}

const requiresSuccess = ({ asks, expression }) =>
  !asks || requires(expression, (arg) => arg.functionName?.lexeme.toLowerCase() === "success");

function requiresRef(all, name, match) {
  const guard = condition(all[name]);
  return requires(guard.expression, match) || (requiresSuccess(guard) && needed(all[name]).some((need) => requiresRef(all, need, match)));
}

const tagOnly = (all, name) => requiresRef(all, name, isTagGuard);

// Fail on a context value the test doesn't vary instead of silently evaluating it as null.
function strict(context, values) {
  const dict = JSON.parse(JSON.stringify(values), actions.data.reviver);
  const get = dict.get.bind(dict);
  dict.get = (key) => {
    const value = get(key);
    assert.ok(value, `Give this test values for ${context}.${key}`);
    return value;
  };
  return dict;
}

function evaluate(expression, github, inputs, results, outcomes = Object.values(results).map(({ result }) => result)) {
  const { data, Evaluator } = actions;
  const context = new data.Dictionary(
    { key: "github", value: strict("github", github) },
    { key: "inputs", value: strict("inputs", inputs) },
    { key: "needs", value: strict("needs", results) },
  );
  const status = {
    always: true,
    success: outcomes.every((result) => result === "success"),
    failure: outcomes.includes("failure"),
    cancelled: outcomes.includes("cancelled"),
  };
  const functions = new Map(statusFunctions.map((name) =>
    [name, { call: () => new data.BooleanData(status[name]) }]));
  return truthy(new Evaluator(expression, context, functions).evaluate());
}

function jobResult(job, result) {
  const outputs = {};
  if (result !== "skipped") {
    for (const [key, value] of Object.entries(job.outputs ?? {})) {
      // Exercise the enabled sender-allowlist switch. Other expressions need their own fixture.
      if (value === "${{ steps.switch.outputs.deploy }}" && job.steps?.some((step) => step.id === "switch")) {
        outputs[key] = "true";
      } else {
        assert.doesNotMatch(String(value), /\$\{\{/, `Give this test a value for output ${key}`);
        outputs[key] = String(value);
      }
    }
  }
  return { result, outputs };
}

// On a normal run, jobs that start succeed. A status function overrides the
// implicit success() check, but still sees which prerequisites were skipped.
function startsNormally(all, name, github, inputs) {
  const outcomes = new Map();
  function outcome(id) {
    if (outcomes.has(id)) return outcomes.get(id);
    const { expression, asks } = condition(all[id]);
    const results = Object.fromEntries(needed(all[id]).map((need) => [need, outcome(need)]));
    const success = Object.values(results).every(({ result }) => result === "success");
    const starts = (asks || success) && evaluate(expression, github, inputs, results);
    const value = jobResult(all[id], starts ? "success" : "skipped");
    outcomes.set(id, value);
    return value;
  }
  return outcome(name).result === "success";
}

// For a specific event, require the job to start on the first attempt. Otherwise
// also probe retries and hypothetical results to catch unintended access.
function canStart(all, name, ref, inputs = {}, event) {
  const [, type, refName] = /^refs\/(head|tag)s\/(.+)$/.exec(ref);
  const known = { repository: "TogetherWeOwn/riaklo-mail", repository_id: "1467905569", ref, ref_name: refName, ref_type: type === "head" ? "branch" : "tag" };
  const events = event ? [event] : ["workflow_dispatch", "schedule", "push"];
  const attempts = event ? [1] : [1, 2];
  // Main is protected. An unprotected run can expose unintended access but cannot prove availability.
  const protections = event && ref === "refs/heads/main" ? [true] : [true, false];
  const runs = events.flatMap((event_name) =>
    attempts.flatMap((run_attempt) => protections.map((ref_protected) => ({ ...known, event_name, run_attempt, ref_protected }))),
  );
  // Failure-only paths cannot establish that an hourly or manual run works.
  const starts = runs.some((github) => startsNormally(all, name, github, inputs));
  if (event || starts) return starts;
  const guard = condition(all[name]);
  const needs = needed(all[name]);
  if (requiresSuccess(guard)) {
    if (!needs.every((need) => canStart(all, need, ref, inputs))) return false;
    const results = Object.fromEntries(needs.map((need) => [need, jobResult(all[need], "success")]));
    return runs.some((github) => evaluate(guard.expression, github, inputs, results));
  }

  // Status checks can admit a mix of results. Fail closed if the matrix becomes too large.
  const states = ["success", "failure", "skipped", "cancelled"];
  const matches = (results, outcomes) => runs.some((github) => evaluate(guard.expression, github, inputs, results, outcomes));
  if (!needs.length) return states.some((status) => matches({}, [status]));
  assert.ok(states.length ** needs.length <= 4096, `Too many prerequisite combinations to check for ${name}`);
  function probe(index, results) {
    if (index === needs.length) return matches(results);
    const id = needs[index];
    return states.some((state) => probe(index + 1, { ...results, [id]: jobResult(all[id], state) }));
  }
  return probe(0, {});
}

function manualWorkflow(jobs) {
  const text = `on: workflow_dispatch\njobs:\n${jobs}\n`;
  return { file: "new.yml", workflow: parse(text) };
}

for (const [form, job, environment = "environment: production", indent = "  "] of [
  ["quoted id", "'extra':"],
  ["commented id", "extra: # manual"],
  ["quoted key", "extra:", '"environment": production'],
  ["job anchor", "extra: &manual"],
  ["four spaces", "extra:", "environment: production", "    "],
  ["alias", "extra:", "name: &target production\n    environment: *target"],
]) {
  test(`a manual job can reach production on main with ${form}`, () => {
    const entry = manualWorkflow(`${indent}${job}
${indent}  ${environment}
${indent}  runs-on: ubuntu-24.04
${indent}  steps: [{ run: echo }]`);
    assert.equal(reachesProduction(entry.workflow), true);
    const found = productionJobs([entry]);
    assert.deepEqual(found.map(({ name }) => name), ["extra"]);
    assert.equal(canStart(found[0].all, "extra", "refs/heads/main"), true);
  });
}

const tagGuard = "startsWith(github.ref, 'refs/tags/production-')";
test("a tag expression must occupy the entire condition", () => {
  const wrapped = "${{ " + tagGuard + " }}";
  assert.equal(tagOnly({ deploy: { if: wrapped } }, "deploy"), true);
  for (const value of [wrapped + " ", wrapped + "\n", " " + wrapped]) {
    assert.throws(() => tagOnly({ deploy: { if: value } }, "deploy"), /entire condition/);
  }
});

for (const [form, condition] of [
  ["a blank line", `>-\n      ${tagGuard}\n\n      || github.ref_name == 'main'`],
  ["one extra space", `${tagGuard}\n     || github.ref_name == 'main'`],
]) {
  test(`a continuation can admit main after ${form}`, () => {
    const entry = manualWorkflow(`  deploy:\n    environment: production\n    runs-on: ubuntu-24.04\n    if: ${condition}\n    steps: [{ run: echo }]`);
    const [{ all }] = productionJobs([entry]);
    assert.equal(canStart(all, "deploy", "refs/heads/main"), true);
    assert.equal(tagOnly(all, "deploy"), false);
  });
}

test("a required gate protects a job unless the job can run after a skip", () => {
  for (const needs of ["gate", "['gate']", "\n      - gate"]) {
    const { workflow: { jobs } } = manualWorkflow(`  deploy:
    environment: production
    "needs": ${needs}
  gate:
    "if": ${tagGuard}`);
    assert.equal(tagOnly(jobs, "deploy"), true, needs);
    assert.equal(canStart(jobs, "deploy", "refs/heads/main"), false, needs);
    assert.equal(canStart(jobs, "deploy", productionTag), true, needs);
    jobs.deploy.if = "success() && github.event_name == 'workflow_dispatch'";
    assert.equal(tagOnly(jobs, "deploy"), true, needs);
    assert.equal(canStart(jobs, "deploy", "refs/heads/main"), false, needs);
    assert.equal(canStart(jobs, "deploy", productionTag), true, needs);
    jobs.deploy.if = "success() || github.ref_name == 'main'";
    assert.equal(tagOnly(jobs, "deploy"), false, needs);
    assert.equal(canStart(jobs, "deploy", "refs/heads/main"), true, needs);
    jobs.deploy.if = "always() && needs.gate.result == 'skipped'";
    assert.equal(tagOnly(jobs, "deploy"), false, needs);
    assert.equal(canStart(jobs, "deploy", "refs/heads/main"), true, needs);
  }
});

test("off-main probes include mixed prerequisite results", () => {
  const jobs = {
    prepare: {},
    ready: {},
    sweep: {
      needs: ["prepare", "ready"],
      if: "github.ref == 'refs/heads/main' || (failure() && needs.prepare.result == 'success' && needs.ready.result == 'failure')",
    },
  };
  assert.equal(canStart(jobs, "sweep", "refs/heads/feature"), true);
  assert.equal(canStart(jobs, "sweep", "refs/heads/main", {}, "schedule"), true);
  jobs.sweep.if = "failure() && cancelled() && needs.prepare.result == 'failure' && needs.ready.result == 'cancelled'";
  assert.equal(canStart(jobs, "sweep", "refs/heads/feature"), true);
  assert.equal(canStart(jobs, "sweep", "refs/heads/main", {}, "schedule"), false);
});

test("a job must declare an output before a dependent job can use it", () => {
  const jobs = { gate: {}, deploy: { needs: "gate", if: "needs.gate.outputs.deploy == 'true'" } };
  for (const [outputs, expected] of [[{}, false], [{ deploy: "false" }, false], [{ deploy: "true" }, true]]) {
    jobs.gate.outputs = outputs;
    for (const event of [undefined, "workflow_dispatch"]) {
      assert.equal(canStart(jobs, "deploy", productionTag, {}, event), expected);
    }
  }
});

test("the tag guard must cover every alternative, even a ref or retry outside the sample", () => {
  for (const extra of ["github.ref_name == 'hotfix-217'", "github.run_attempt > 2"]) {
    assert.equal(tagOnly({ deploy: { if: `${tagGuard} || ${extra}` } }, "deploy"), false);
    assert.equal(tagOnly({ deploy: { if: `${tagGuard} && (${extra} || github.ref_protected)` } }, "deploy"), true);
  }
});

test("a job gets a production environment only on a production- tag", () => {
  for (const [environment, count] of [
    [" production", 1],
    ["\n      name: production", 1],
    ["\n      name: 'production'", 1],
    ['\n      "name": "production"', 1],
    [" 'production'", 1],
    [" {\n      name: production }", 1],
    [" { name: production, deployment: false }", 1],
    [" ${{ inputs.target }}", 1],
    ["\n      url: https://example.com\n      name: ${{ inputs.target || 'production' }}", 1],
    [" staging", 0],
    ["\n      name: staging\n      url: ${{ steps.x.outputs.url }}", 0],
  ]) {
    const found = productionJobs([manualWorkflow(`  new:\n    environment:${environment}\n    steps:\n      - run: true`)]);
    assert.equal(found.length, count, environment);
    for (const { all, name } of found) assert.equal(canStart(all, name, "refs/heads/main"), true, "a job without a condition passes");
  }
  const tagOr = (more) => ({ new: { if: `${tagGuard} || ${more}` } });
  for (const more of ["github.run_attempt > 1", "github.event_name == 'schedule'", "github.ref_name == 'main'", "!github.ref_protected"]) {
    assert.equal(canStart(tagOr(more), "new", "refs/heads/main"), true, more);
  }
  assert.throws(() => canStart(tagOr("github.actor == 'x'"), "new", "refs/heads/main"), /values for github\.actor/);
  const found = productionJobs(workflows);
  assert.deepEqual(found.map(({ file, name }) => `${file} ${name}`).sort(), [
    "deploy-production.yml deploy",
    "sender-allowlist.yml sender-allowlist",
  ]);
  for (const { file, name, all } of found) {
    const modes = file === "sender-allowlist.yml" ? [{ mode: "dry-run" }, { mode: "deploy" }] : [{}];
    for (const input of modes) {
      assert.ok(canStart(all, name, productionTag, input, "workflow_dispatch"), `${file} ${name} refuses the tag for ${input.mode ?? "dispatch"}`);
    }
    for (const ref of ["refs/heads/main", "refs/heads/production-x", "refs/tags/main", "refs/tags/v2026.1228.0", "refs/tags/preproduction-1", "refs/tags/production", "refs/tags/productionTest"]) {
      for (const input of modes) assert.equal(canStart(all, name, ref, input), false, `${file} ${name} gets production on ${ref}`);
    }
    assert.ok(tagOnly(all, name), `${file} ${name} must require a production- tag`);
  }
  const deployJobs = workflowFor("deploy-production.yml").jobs;
  for (const [label, ctx] of [
    ["fork", { repository: "other/riaklo-mail", repository_id: "9999999999" }],
    ["reused former name", { repository: "TogetherWeOwn/kofra-mail", repository_id: "1467905569" }],
    ["wrong repository_id", { repository: "TogetherWeOwn/riaklo-mail", repository_id: "9999999999" }],
  ]) {
    assert.equal(
      startsNormally(deployJobs, "deploy", { ...ctx, ref: productionTag, ref_name: productionTag.slice(10), ref_type: "tag", event_name: "workflow_dispatch", run_attempt: 1, ref_protected: true }, {}),
      false,
      `deploy-production.yml must reject ${label}`,
    );
  }
});

test("only the test-site sweep gets the test-sites environment, every hour and on main", () => {
  const sites = workflows.flatMap(({ file, workflow }) => Object.entries(workflow.jobs)
    .filter(([, job]) => /test-sites/i.test(environmentName(job)))
    .map(([name]) => `${file} ${name}`));
  assert.deepEqual(sites, ["test-site-sweep.yml sweep"]);
  const workflow = workflowFor("test-site-sweep.yml");
  assert.deepEqual(triggers(workflow).slice().sort(), ["schedule", "workflow_dispatch"]);
  assert.ok(hourlySweep(workflow), "test-site-sweep.yml must schedule one run every hour");
  assert.ok(requiresRef(workflow.jobs, "sweep", isMainGuard), "the sweep must require main on every alternative");
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.equal(canStart(workflow.jobs, "sweep", "refs/heads/main", {}, event), true, event);
  }
  for (const ref of [productionTag, "refs/heads/feature"]) assert.equal(canStart(workflow.jobs, "sweep", ref), false, ref);
});

test("a branch or retry outside the sample cannot bypass the sweep's main guard", () => {
  const main = "github.ref == 'refs/heads/main'";
  for (const extra of ["github.ref_name == 'release'", "github.run_attempt > 2"]) {
    assert.equal(requiresRef({ sweep: { if: `${main} || ${extra}` } }, "sweep", isMainGuard), false);
    assert.equal(requiresRef({ sweep: { if: `${main} && (${extra} || github.ref_protected)` } }, "sweep", isMainGuard), true);
  }
});

for (const [event, other] of [["schedule", "workflow_dispatch"], ["workflow_dispatch", "schedule"]]) {
  test(`the ${event} sweep and its prerequisites must work on protected main`, () => {
    const main = "github.ref == 'refs/heads/main'";
    const blocked = `github.event_name == '${other}' || !github.ref_protected`;
    const jobs = {
      prepare: { if: blocked },
      sweep: { needs: "prepare", if: `success() && needs.prepare.result == 'success' && ${main}` },
    };
    const starts = (all) => canStart(all, "sweep", "refs/heads/main", {}, event);
    assert.equal(starts(jobs), false);
    assert.equal(starts({ sweep: { if: `${main} && (${blocked})` } }), false);
    jobs.prepare.if = "github.ref_protected";
    assert.equal(starts(jobs), true);
  });
}

test("the sweep sees each prerequisite's result on the same event", () => {
  const main = "github.ref == 'refs/heads/main'";
  const jobs = {
    prepare: { if: "github.event_name == 'workflow_dispatch'" },
    ready: {},
    sweep: { needs: ["prepare", "ready"] },
  };
  const starts = (event) => canStart(jobs, "sweep", "refs/heads/main", {}, event);
  for (const guard of ["success() && needs.prepare.result == 'success'", "success()", "always() && needs.prepare.result == 'success'", "true"]) {
    jobs.sweep.if = `${guard} && ${main}`;
    assert.equal(starts("schedule"), false, guard);
    assert.equal(starts("workflow_dispatch"), true, guard);
  }
  jobs.sweep.if = `always() && needs.prepare.result == 'skipped' && needs.ready.result == 'success' && ${main}`;
  assert.equal(starts("schedule"), true);
  assert.equal(starts("workflow_dispatch"), false);
  jobs.prepare.if = main;
  jobs.sweep.if = `success() && needs.prepare.result == 'success' && ${main}`;
  assert.equal(starts("schedule"), true);
  assert.equal(starts("workflow_dispatch"), true);
});

function hourlySweep({ on }) {
  const schedule = on.schedule;
  if (!Array.isArray(schedule) || schedule.length !== 1) return false;
  const [minute, hours, ...days] = String(schedule[0]?.cron).trim().split(/\s+/);
  if (!/^[0-5]?\d$/.test(minute) || days.length !== 3 || !days.every((field) => field === "*")) return false;
  if (hours === "*" || hours === "*/1") return true;
  const covered = new Set();
  for (const part of hours.split(",")) {
    const range = /^(\d{1,2})(?:-(\d{1,2})(?:\/1)?)?$/.exec(part);
    if (!range) return false;
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    if (first > last || last > 23) return false;
    for (let hour = first; hour <= last; hour++) covered.add(hour);
  }
  return covered.size === 24;
}

test("the sweep schedule accepts one fixed minute per hour", () => {
  for (const [cron, hourly] of [
    ["0 * * * *", true],
    ["59 * * * *", true],
    ["17 */1 * * *", true],
    ["17 0-23 * * *", true],
    ["17 0-11,12-23 * * *", true],
    ["17 0-22 * * *", false],
    ["17 */2 * * *", false],
    ["17 0-23 * * 1", false],
    ["60 * * * *", false],
    ["17 9 * * *", false],
    ["*/15 * * * *", false],
  ]) assert.equal(hourlySweep(parse(`on: { schedule: [{ cron: '${cron}' }] }`)), hourly, cron);
  assert.equal(hourlySweep(parse("on: workflow_dispatch")), false);
  assert.equal(hourlySweep(parse("on: { schedule: [{ cron: '0 * * * *' }, { cron: '30 * * * *' }] }")), false);
});

test("the manual-run rule sees every way to name a production deploy", () => {
  for (const command of [
    "gh workflow run deploy-production.yml --ref main",
    "gh workflow run \\\n            deploy-production.yml",
    "gh workflow run --ref main deploy-production.yml",
    "gh workflow run -R o/r 'Deploy production'",
    "gh api -X POST repos/o/r/actions/workflows/deploy-production.yml/dispatches",
    'echo "$(gh workflow run --ref main deploy-production.yml)"',
  ]) {
    assert.equal(reachesProduction(parse(`on: push\njobs:\n  a:\n    steps:\n      - run: |\n            ${command}\n`)), true, command);
  }
  assert.equal(reachesProduction(parse('on: push\njobs:\n  a:\n    steps:\n      # deploy-production.yml\n      - run: |\n          echo "Start deploy-production.yml."\n')), false);
});

function canDispatch(workflow) {
  if (!workflow.permissions) return true;
  return someScalar(workflow, (text, key) => {
    // An app token has its own permissions, independent of GITHUB_TOKEN.
    if (key.toLowerCase() === "permission-actions") return text !== "read" && text !== "none";
    return /actions["']?:\s*["']?write|write-all/i.test(`${key}: ${text}`);
  });
}

test("no automatic workflow has a token that can start another workflow", () => {
  // Closes issues without an answer; it needs the permission for its own saved state.
  const allowed = ["stale-needs-more-info.yml"];
  const found = workflows.filter(({ file, workflow }) => canDispatch(workflow) && triggers(workflow).some((name) => name !== "workflow_dispatch") && !allowed.includes(file));
  assert.deepEqual(found.map(({ file }) => file), []);
});

for (const [grant, expected] of [["write", true], ["read", false]]) {
  test(`the token check ${expected ? "flags" : "allows"} Actions ${grant} access in step and job inputs`, () => {
    for (const key of ["permission-actions", "actions", "token-actions", "github_actions"]) {
      const inputs = parse(`"${key}": '${grant}'`);
      const app = { uses: "actions/create-github-app-token", with: inputs };
      const call = { uses: "./.github/workflows/build.yml", with: inputs };
      for (const job of [{ steps: [app] }, call]) {
        assert.equal(canDispatch({ on: "push", permissions: {}, jobs: { build: job } }), expected, key);
      }
    }
  });
}

for (const [location, grant, expected] of [
  ["script", "write", true],
  ["env", "write", true],
  ["script", "read", false],
  ["env", "read", false],
]) {
  test(`the token check ${expected ? "flags" : "allows"} Actions ${grant} in a step's ${location}`, () => {
    const body = `{"permissions":{"actions": "${grant}"}}`;
    const step = location === "script"
      ? { run: `curl -X POST "$URL" -d '${body}'` }
      : { env: { BODY: body }, run: 'curl -X POST "$URL" -d "$BODY"' };
    assert.equal(canDispatch({ on: "push", permissions: {}, jobs: { build: { steps: [step] } } }), expected);
  });
}

test("token permissions can also be supplied as a single input", () => {
  for (const [inputs, expected] of [
    [{ permissions: "contents: read\nactions: write" }, true],
    [{ permissions: "actions: read" }, false],
    [{ permissions: "write-all" }, true],
    [{ "permission-actions": "${{ inputs.permission }}" }, true],
  ]) {
    assert.equal(canDispatch({ permissions: {}, jobs: { call: { with: inputs } } }), expected);
  }
});

test("the manual-run rule sees an automatic trigger in every form", () => {
  for (const on of [
    "on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n",
    "on:\n  workflow_dispatch:\n  schedule:\n    - cron: \"17 9 * * *\"\n",
    'on:\n  workflow_dispatch:\n  "\\x70ush":\n',
    "on:\n  workflow_run: # after CI\n    workflows: [CI]\n",
    "on:\n  - workflow_dispatch\n  - push\n",
    "on: [push, workflow_dispatch]\n",
    "on: [workflow_dispatch,\n  push]\n",
    "on: [\n  workflow_dispatch, push]\n",
    "on: push\n",
    "on: { push: { branches: [main] } }\n",
  ]) {
    assert.ok(triggers(parse(on)).some((name) => name !== "workflow_dispatch"), on);
  }
  assert.deepEqual(triggers(parse("on:\n  workflow_dispatch:\n    inputs:\n      push:\n        type: string\n")), ["workflow_dispatch"]);
  assert.deepEqual(triggers(parse("on: { workflow_dispatch: { inputs: { push: { type: string } } } }")), ["workflow_dispatch"]);
});

test("a release stops unless its commit is the head of main with a passed Check", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "release-gate-"));
  t.after(() => rmSync(bin, { recursive: true }));
  writeFileSync(
    join(bin, "gh"),
    '#!/usr/bin/env bash\ncase $2 in\n  */commits/main) cat "$MAIN" ;;\n  */check-runs\\?check_name=Check*) echo "$CHECKS"; [[ -z $NEXT ]] || echo "$NEXT" > "$MAIN" ;;\n  *) exit 1 ;;\nesac\n',
    { mode: 0o755 },
  );
  const sha = "a".repeat(40);
  // `next` is where main moves to while the gate reads the Check.
  const gateWhile = (next, main, ...check_runs) => {
    writeFileSync(join(bin, "main"), main && JSON.stringify({ sha: main }));
    return spawnSync("bash", [join(__dirname, "release-gate.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_SHA: sha,
        MAIN: join(bin, "main"),
        NEXT: next && JSON.stringify({ sha: next }),
        CHECKS: JSON.stringify({ check_runs }),
      },
    });
  };
  const gate = (...answers) => gateWhile("", ...answers);
  const passed = { status: "completed", conclusion: "success" };
  assert.equal(gate(sha, passed).status, 0);
  const moved = gate("b".repeat(40), passed);
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /main is at b{40}/);
  assert.equal(gateWhile("b".repeat(40), sha, passed).status, 1, "main moved while the gate read the Check");
  for (const [name, stopped] of Object.entries({
    failed: gate(sha, { status: "completed", conclusion: "failure" }),
    "still running": gate(sha, { status: "in_progress", conclusion: null }),
    "one of two failed": gate(sha, passed, { status: "completed", conclusion: "failure" }),
    missing: gate(sha),
    "unreadable main": gate("", passed),
  })) {
    assert.notEqual(stopped.status, 0, `a release starts with a Check that is ${name}`);
  }
});

// The gate counts only as a step of its own that always runs and whose failure stops the job.
const otherShell = (shell) => shell !== undefined && shell !== "bash";
const gateStep = (step) =>
  step.run === "bash .github/scripts/release-gate.sh" && !otherShell(step.shell) && !("if" in step || "continue-on-error" in step);

function ungatedJobs(workflow) {
  return Object.entries(workflow.jobs)
    .filter(([, job]) => {
      const steps = job.steps ?? [];
      const secret = steps.findIndex((step) => /secrets|\\[xu]/i.test(JSON.stringify(step)));
      const gate = steps.findIndex(gateStep);
      return "continue-on-error" in job || otherShell(workflow.defaults?.run?.shell) || otherShell(job.defaults?.run?.shell) ||
        (secret >= 0 && (gate < 0 || gate >= secret));
    })
    .map(([name]) => name);
}

test("each production job checks its commit before it reads a secret", () => {
  const deploy = workflowFor("deploy-production.yml");
  assert.deepEqual(ungatedJobs(deploy), []);
  const run = "run: bash .github/scripts/release-gate.sh\n";
  for (const broken of [
    "",
    `if: false\n${run}`,
    `continue-on-error: true\n${run}`,
    `shell: echo {0}\n${run}`,
    `"continue-on-error": true\n${run}`,
    `'if': false\n${run}`,
    `${run}env:\n  TOKEN: \${{ secrets.TOKEN }}\n`,
    `${run}env:\n  TOKEN: \${{ secrets['TOKEN'] }}\n`,
    `${run}env:\n  ALL: \${{ toJSON(secrets) }}\n`,
  ]) {
    const copy = structuredClone(deploy);
    const steps = copy.jobs.deploy.steps;
    steps.splice(steps.findIndex(gateStep), 1, ...(broken ? [parse(broken)] : []));
    assert.notDeepEqual(ungatedJobs(copy), [], broken || "the gate removed");
  }
  for (const jobDefault of [true, false]) {
    const copy = structuredClone(deploy);
    (jobDefault ? copy.jobs.deploy : copy).defaults = { run: { shell: "echo {0}" } };
    assert.notDeepEqual(ungatedJobs(copy), [], "a shell that does not run the gate");
  }
});

const MIGRATIONS = "workers/mail-backend/migrations/";

test("a deploy asks production before it changes anything", async (t) => {
  const { WORKERS } = await import("../../tools/production-deploy/deploy.mjs");
  const { TEMPLATE_PATHS } = await import("../../tools/production-config/generate.mjs");
  const all = workflowFor("deploy-production.yml").jobs.deploy.steps;
  const checkout = all.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with["fetch-depth"], 0, "the live commit is not in a shallow checkout");
  const check = all.findIndex((step) => step.run?.includes("shared-check live-base"));
  const gate = all.findIndex(gateStep);
  assert.ok(gate >= 0 && check > gate, "no check follows the release gate");
  for (const key of ["if", "continue-on-error", "shell"]) assert.ok(!(key in all[check]), key);
  assert.doesNotMatch(all[check].run, /\|\||set \+e/);
  assert.doesNotMatch(JSON.stringify(all.slice(0, check)), /CLOUDFLARE_API_TOKEN/, "a step before the check can change production");
  assert.ok(check < all.findIndex((step) => step.run?.includes("cli.mjs apply")), "the check comes after the deploy");

  // What the step really asks for: the shell runs it with a stand-in that prints its arguments.
  const repo = mkdtempSync(join(tmpdir(), "live-base-step-"));
  t.after(() => rmSync(repo, { recursive: true }));
  mkdirSync(join(repo, "scripts"));
  writeFileSync(join(repo, "scripts/shared-check"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const done = spawnSync("bash", ["-e", "-c", all[check].run], { cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, CLOUDFLARE_D1_DATABASE_ID: "the-database" } });
  const args = done.stdout.trim().split("\n");
  const given = (flag) => args.filter((_, i) => args[i - 1] === flag).sort();
  // The deploy also uploads Workers without a database. No migration can break those.
  const bound = Object.entries(WORKERS).filter(([role]) => readFileSync(join(ROOT, TEMPLATE_PATHS[role]), "utf8").includes('"d1_databases"'));
  assert.deepEqual(given("--worker"), bound.map(([, name]) => name).sort(), "the check asks about other Workers than the deploy changes");
  assert.deepEqual(given("--d1"), [`${MIGRATIONS}=the-database`]);
  assert.equal(all[check].env.CLOUDFLARE_D1_DATABASE_ID, "${{ secrets.CLOUDFLARE_D1_DATABASE_ID }}");
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["node", ".github/scripts/check-migration-safety.cjs", "{base}", MIGRATIONS]);
});

test("a merged migration that production lacks can go when the later ones are renumbered, an applied one stays", async (t) => {
  const { prepareMigrations } = await import("../../tools/production-deploy/deploy.mjs");
  const repo = mkdtempSync(join(tmpdir(), "take-out-"));
  t.after(() => rmSync(repo, { recursive: true }));
  const run = (command, args, env = {}) => spawnSync(command, args, { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } });
  const git = (...args) => {
    const done = run("git", ["-c", "user.name=t", "-c", "user.email=none", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args]);
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  // Commits exactly these migrations.
  const commit = (files) => {
    rmSync(join(repo, MIGRATIONS), { recursive: true, force: true });
    mkdirSync(join(repo, MIGRATIONS), { recursive: true });
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(repo, MIGRATIONS, name), sql);
    git("add", "-A");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  const ci = workflowFor("ci.yml").jobs.migrations.steps.find((step) => step.run?.includes("check-migration-safety.cjs")).run;
  const inCi = (base) => run("bash", ["-e", "-c", ci], { BASE_SHA: base });
  const inDeploy = (base) => run("node", [".github/scripts/check-migration-safety.cjs", base, MIGRATIONS]);

  git("init", "-q");
  mkdirSync(join(repo, ".github/scripts"), { recursive: true });
  cpSync(join(__dirname, "check-migration-safety.cjs"), join(repo, ".github/scripts/check-migration-safety.cjs"));
  writeFileSync(join(repo, "a.ts"), "SELECT live_col FROM things\n");
  const things = { "0001_things.sql": "CREATE TABLE things (id TEXT, live_col TEXT);\n" };
  const history = "CREATE TABLE history (id TEXT);\n";
  const live = commit(things);
  const merged = { ...things, "0002_drop.sql": "ALTER TABLE things DROP COLUMN live_col;\n", "0003_history.sql": history };
  const main = commit(merged);
  assert.throws(() => prepareMigrations(merged), /DROP or RENAME refused/);

  const gap = { ...things, "0003_history.sql": history };
  assert.throws(() => prepareMigrations(gap), /contiguous ordinals/);

  const renumbered = { ...things, "0002_history.sql": history };
  commit(renumbered);
  const warned = inCi(main);
  assert.equal(warned.status, 0, warned.stdout + warned.stderr);
  assert.match(warned.stdout, /^::warning file=.*0002_drop\.sql/m);
  assert.doesNotMatch(warned.stdout, /^::error/m);
  assert.equal(inDeploy(live).status, 0, "the deploy refuses the renumbered migrations");
  assert.deepEqual(prepareMigrations(renumbered), ["0001_things.sql", "0002_history.sql"]);
  assert.notEqual(inCi("no-commit").status, 0, "CI passes when the check did not run");

  for (const [change, files] of Object.entries({
    edited: { ...renumbered, "0001_things.sql": "CREATE TABLE things (id TEXT);\n" },
    renamed: { "0001_other.sql": things["0001_things.sql"], "0002_history.sql": history },
    removed: { "0001_history.sql": history },
  })) {
    commit(files);
    const stopped = inDeploy(live);
    assert.equal(stopped.status, 1, `the deploy accepts an applied migration that is ${change}`);
    assert.match(stopped.stdout, /0001_things\.sql is on main, so it already ran in production/);
  }
});

test("every job that checks out code does not keep the token unless it pushes", () => {
  for (const { file, workflow } of workflows) {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("actions/checkout@")) continue;
        if (String(step.with?.["persist-credentials"]) === "true") {
          assert.ok(declaresWrite(job), `${file} ${name} must declare write access on the job to keep checkout credentials`);
        }
      }
    }
  }
});

test("test-site-sweep.yml: the sweep gets its own read-only token, never the deploy token, and names it when it is missing", () => {
  const text = JSON.stringify(workflowFor("test-site-sweep.yml"));
  assert.deepEqual([...new Set(text.match(/secrets\.\w+/g))].sort(),
    ["secrets.CLOUDFLARE_ACCOUNT_ID", "secrets.TEST_SITE_SWEEP_CLOUDFLARE_API_TOKEN"]);
  const copy = structuredClone(workflowFor("test-site-sweep.yml"));
  const { run, env } = copy.jobs.sweep.steps.find(({ env }) => env?.CLOUDFLARE_API_TOKEN);
  assert.equal(env.CLOUDFLARE_API_TOKEN, "${{ secrets.TEST_SITE_SWEEP_CLOUDFLARE_API_TOKEN }}");
  assert.equal(env.CLOUDFLARE_ACCOUNT_ID, "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}");
  delete env.CLOUDFLARE_API_TOKEN;
  delete env.CLOUDFLARE_ACCOUNT_ID;
  assert.doesNotMatch(JSON.stringify(copy), /\bsecrets\b/i);
  // An unset secret reaches the step as an empty string.
  const { status, stderr } = spawnSync("bash", ["-e", "-c", run], { encoding: "utf8", env: { PATH: process.env.PATH, CLOUDFLARE_API_TOKEN: "" } });
  assert.notEqual(status, 0);
  assert.match(stderr, /Add TEST_SITE_SWEEP_CLOUDFLARE_API_TOKEN/);
});

test("ci.yml: Check needs every other job, always runs, and fails a job skipped without a reason", () => {
  const ci = workflowFor("ci.yml").jobs;
  const check = ci.check;
  assert.equal(check.name, "Check");
  assert.equal(check.if, "${{ always() }}");
  const needs = needed(check);
  assert.deepEqual(needs.sort(), Object.keys(ci).filter((name) => name !== "check").sort());
  const filter = /jq -e --arg event "\$EVENT" '([^']*)'/.exec(check.steps.map((step) => step.run).join("\n"))[1];
  const passes = (results, event = "pull_request") =>
    spawnSync("jq", ["-e", "--arg", "event", event, filter], { input: JSON.stringify(results) }).status === 0;
  const all = (result, test = "true") =>
    Object.fromEntries(needs.map((name) => [name, { result, outputs: { typecheck: "true", build: "true", test } }]));
  assert.equal(passes(all("success")), true);
  assert.equal(passes({ ...all("success"), rust_content: { result: "cancelled" } }), false);
  assert.equal(passes({ ...all("success"), rust_content: { result: "skipped" } }), false);
  assert.equal(passes({ ...all("success", "false"), rust_content: { result: "skipped" } }), true);
  // Check sees reported job results. The browser job may skip when changes explicitly says tests are unnecessary.
  for (const result of ["failure", "cancelled", "skipped"]) {
    assert.equal(passes({ ...all("success"), mail_browser: { result } }), false, result);
  }
  assert.equal(passes({ ...all("success", "false"), mail_browser: { result: "skipped" } }), true);
});

const browserCommand = 'npm run test:e2e -w @riaklo/mail-web -- --shard="$SHARD/$SHARDS"';
const shellAssignment = /^[A-Za-z_]\w*=/;
// Tokenize literal shell words without expanding or executing workflow text.
const shellToken = /(?<comment>#[^\r\n]*)|(?<redirect>\d*(?:<<<|<<-|<<|<>|<&|<|>>|>&|>\||>)|&>>?)|(?<separator>[;&|()\r\n])|(?<word>(?:\$'(?:\\[\s\S]|[^'\\])*'|\$"(?:\\[\s\S]|[^"\\])*"|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\(?:\r?\n|[\s\S])|[^ \t\r\n'"\\;&|()<>])+)/g;
const installCommand = "npm exec -- playwright install --with-deps chromium";
const tracePath = "apps/web/test-results";

function unquoteAnsiC(text) {
  const decoded = text.replace(
    /\\([abefnrtvE\\'"?]|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c[\s\S])/g,
    (_, esc) => {
      const map = {
        a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n",
        r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
      };
      if (esc in map) return map[esc];
      if (esc[0] === "x" || esc[0] === "u" || esc[0] === "U") return String.fromCodePoint(parseInt(esc.slice(1), 16));
      if (esc[0] === "c") return String.fromCharCode(esc.charCodeAt(1) & 0x1f);
      return String.fromCharCode(parseInt(esc, 8) & 0xff);
    },
  );
  const nul = decoded.indexOf("\0");
  return nul === -1 ? decoded : decoded.slice(0, nul);
}

function unquoteShellWord(word) {
  return word.replace(
    /\$'((?:\\[\s\S]|[^'\\])*)'|\$"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\(\r?\n|[\s\S])/g,
    (_, ansi, locale, single, double, escaped) => {
      if (ansi !== undefined) return unquoteAnsiC(ansi);
      const dbl = locale ?? double;
      if (dbl !== undefined) return dbl.replace(/\\(\r?\n|[$`"\\])/g, (_, char) => char.replace(/\r?\n/, ""));
      if (single !== undefined) return single;
      return escaped.replace(/\r?\n/, "");
    },
  );
}

function* shellCommands(run) {
  const tokens = new RegExp(shellToken);
  const heredocs = [];
  let words = [];
  let redirect;
  for (let token; (token = tokens.exec(run)); ) {
    const { separator, redirect: operator, word } = token.groups;
    if (separator) {
      yield words;
      words = [];
      redirect = undefined;
      if (separator === "\n") {
        // Heredoc bodies start on the next line, in redirection order.
        for (const { delimiter, stripTabs } of heredocs) {
          while (tokens.lastIndex < run.length) {
            const start = tokens.lastIndex;
            const newline = run.indexOf("\n", start);
            const end = newline === -1 ? run.length : newline;
            tokens.lastIndex = newline === -1 ? end : end + 1;
            const line = run.slice(start, end).replace(/\r$/, "");
            if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
          }
        }
        heredocs.length = 0;
      }
    } else if (operator) {
      redirect = operator;
    } else if (word && !/^(?:\\\r?\n)+$/.test(word)) {
      if (redirect && /^\d*<<-?$/.test(redirect)) {
        heredocs.push({ delimiter: unquoteShellWord(word), stripTabs: redirect.endsWith("-") });
      } else if (!redirect && (words.length || !shellAssignment.test(word))) {
        words.push(unquoteShellWord(word));
      }
      redirect = undefined;
    }
  }
  yield words;
}

function isBrowserInvocation(words) {
  let i = 0;
  if (words[i] === "command") {
    i++;
    if (words[i] === "-p") i++;
    if (words[i] === "--") i++;
  }
  if (words[i] === "env") {
    i++;
    while (shellAssignment.test(words[i] ?? "")) i++;
  }
  if (words[i] === "npm") {
    i++;
    while (i < words.length) {
      if (["-w", "--workspace", "--prefix", "-C", "--loglevel"].includes(words[i])) i += 2;
      else if (/^--(?:workspace|prefix|loglevel)=/.test(words[i]) ||
        ["-s", "--silent", "-q", "--quiet"].includes(words[i])) i++;
      else break;
    }
    if (["run", "run-script"].includes(words[i])) return words[i + 1] === "test:e2e";
    if (words[i] !== "exec" || words[i + 1] !== "--") return false;
    i += 2;
  } else if (words[i] === "npx") {
    i++;
  }
  return words[i] === "playwright" && words[i + 1] === "test";
}

function browserStep(steps) {
  const browser = steps.find((step) => step.run === browserCommand);
  assert.ok(browser, "Run the browser tests with the sharded mail-web command");
  assert.deepEqual(browser.env, { SHARD: "${{ matrix.shard }}", SHARDS: "${{ strategy.job-total }}" });
  return browser;
}

const ungroup = (node) => node.group ? ungroup(node.group) : node;
const stringValue = (node) => {
  const value = ungroup(node).literal?.value;
  return typeof value === "string" ? value.toLowerCase() : undefined;
};

function isTestOutput(node) {
  for (const key of ["test", "outputs", "changes"]) {
    const { expr, index } = ungroup(node);
    if (!index || stringValue(index) !== key) return false;
    node = expr;
  }
  return ungroup(node).name?.lexeme.toLowerCase() === "needs";
}

function hasBrowserGuard(job) {
  if (typeof job.if !== "string") return false;
  const guard = ungroup(condition({ if: job.if.trim() }).expression);
  if (guard.operator?.lexeme !== "&&" || guard.args.length !== 2) return false;
  const [left, right] = guard.args.map(ungroup);
  const notCancelled = (node) =>
    node.operator?.lexeme === "!" && ungroup(node.expr).functionName?.lexeme.toLowerCase() === "cancelled";
  const testsNeeded = (node) => node.operator?.lexeme === "!=" && (
    (isTestOutput(node.left) && stringValue(node.right) === "false") ||
    (isTestOutput(node.right) && stringValue(node.left) === "false")
  );
  return (notCancelled(left) && testsNeeded(right)) || (notCancelled(right) && testsNeeded(left));
}

function assertBrowserJob(jobs) {
  const browserJobs = Object.entries(jobs).flatMap(([id, { steps }]) =>
    (steps ?? []).flatMap(({ run }) => [...shellCommands(run ?? "")]
      .filter(isBrowserInvocation).map(() => id)));
  assert.deepEqual(browserJobs, ["mail_browser"], "Run the sharded browser command exactly once, in mail_browser");
  const job = jobs.mail_browser;
  assert.deepEqual(needed(job), ["changes"], "mail_browser must depend only on changes");
  // Match the two predicates directly so an extra event, ref, or retry rule cannot change when shards start.
  assert.ok(hasBrowserGuard(job), "Run mail_browser when not cancelled and needs.changes.outputs.test != 'false'");

  const { name, strategy, steps } = job;
  const { shard, ...others } = strategy?.matrix ?? {};
  assert.deepEqual(others, {}, "strategy.job-total counts every matrix job, so it is the number of shards only when shard is the only key");
  assert.ok(Array.isArray(shard) && shard.length > 0, "List at least one browser shard");
  assert.deepEqual([...shard].sort((a, b) => a - b), shard.map((_, i) => i + 1), "List each shard from 1 to the number of jobs once");
  assert.equal(name, "Browser (shard ${{ matrix.shard }}/${{ strategy.job-total }})");
  browserStep(steps);
}

test("ci.yml: the browser job runs every browser test once when tests are needed", () => {
  assertBrowserJob(workflowFor("ci.yml").jobs);
});

function browserJobsFixture() {
  return {
    mail_browser: {
      name: "Browser (shard ${{ matrix.shard }}/${{ strategy.job-total }})",
      needs: "changes",
      if: "${{ !cancelled() && needs.changes.outputs.test != 'false' }}",
      strategy: { matrix: { shard: Array.from({ length: 12 }, (_, i) => i + 1) } },
      steps: [{ run: browserCommand, env: { SHARD: "${{ matrix.shard }}", SHARDS: "${{ strategy.job-total }}" } }],
    },
    check: { needs: ["changes", "mail_browser"] },
  };
}

test("ci.yml: browser policy rejects a second shard matrix even when Check needs it", () => {
  const jobs = browserJobsFixture();
  jobs.mail_browser_copy = structuredClone(jobs.mail_browser);
  jobs.check.needs.push("mail_browser_copy");
  assert.throws(() => assertBrowserJob(jobs), /exactly once, in mail_browser/);
});

test("ci.yml: browser policy rejects a duplicate command with adjacent redirection", () => {
  const jobs = browserJobsFixture();
  jobs.mail_browser_copy = structuredClone(jobs.mail_browser);
  jobs.mail_browser_copy.steps[0].run = `npm run 'test:e2e'>/dev/null -w @riaklo/mail-web -- --shard="$SHARD/$SHARDS"`;
  jobs.check.needs.push("mail_browser_copy");
  assert.throws(() => assertBrowserJob(jobs), /exactly once, in mail_browser/);
});

for (const command of [
  "npm run test:'e2e'>/dev/null",
  'npm run "test:"e2e 2>&1',
  'npm run 2>/dev/null test:e\\2e',
]) {
  test(`ci.yml: browser policy rejects the duplicate command ${command}`, () => {
    const jobs = browserJobsFixture();
    jobs.extra_coverage = { steps: [{ run: command }] };
    assert.throws(() => assertBrowserJob(jobs), /exactly once, in mail_browser/);
  });
}

for (const command of [
  "npm --silent run test:e2e",
  "command npm run test:e2e",
  "(npm run test:e2e)",
]) {
  test(`ci.yml: browser policy rejects the wrapped duplicate ${command}`, () => {
    const jobs = browserJobsFixture();
    jobs.extra_coverage = { steps: [{ run: command }] };
    assert.throws(() => assertBrowserJob(jobs), /exactly once, in mail_browser/);
  });
}

for (const [label, run] of [
  ["a single-quoted delimiter", "cat <<'EOF'\nnpm run test:e2e\nEOF"],
  ["multiple delimiters and tab stripping", `cat <<"FIRST" <<-'SECOND'
npm run test:e2e
FIRST
\tnpm run test:e2e
\tSECOND`],
]) {
  test(`ci.yml: browser policy ignores a heredoc body with ${label}`, () => {
    const jobs = browserJobsFixture();
    jobs.diagnostics = { steps: [{ run }] };
    assertBrowserJob(jobs);
  });
}

test("ci.yml: browser policy checks commands after a quoted heredoc", () => {
  const jobs = browserJobsFixture();
  jobs.extra_coverage = { steps: [{ run: "cat <<'EOF'\nBrowser diagnostics\nEOF\nnpm run test:e2e" }] };
  assert.throws(() => assertBrowserJob(jobs), /exactly once, in mail_browser/);
});

for (const [label, axis, command, uploadTraces] of [
  ["without trace upload", "shard", "npm run test:e2e --", false],
  ["with a different matrix axis", "part", "npm exec -- playwright test", true],
  ["with workspace flag before run", "part", 'npm --workspace @riaklo/mail-web run test:e2e --', true],
  ["with a chained command", "shard", "cd apps/web && \\\n  npm run test:e2e --", false],
  ["with an environment assignment", "shard", "env CI=true npm run test:e2e --", false],
  ["with a single-quoted npm script", "shard", "npm run 'test:e2e' -w @riaklo/mail-web --", false],
  ["with a double-quoted npm script", "shard", 'npm run "test:e2e" -w @riaklo/mail-web --', false],
]) {
  test(`ci.yml: browser policy rejects a differently named second 12-shard job ${label}`, () => {
    const jobs = structuredClone(workflowFor("ci.yml").jobs);
    const extra = structuredClone(jobs.mail_browser);
    const browser = browserStep(extra.steps);
    const trace = assertTraceDelivery(extra);
    extra.name = "Additional Playwright coverage";
    if (axis !== "shard") {
      extra.strategy.matrix = { include: extra.strategy.matrix.shard.map((shard) => ({ [axis]: shard })) };
    }
    browser.run = `${command} --shard="\${{ matrix.${axis} }}/12"`;
    delete browser.env;
    if (uploadTraces) {
      browser["working-directory"] = "apps/web";
      trace.with.name = `extra-playwright-traces-\${{ matrix.${axis} }}`;
    } else {
      extra.steps.splice(extra.steps.indexOf(trace), 1);
    }
    jobs.extra_coverage = extra;
    jobs.check.needs.push("extra_coverage");
    assert.throws(() => assertBrowserJob(jobs), /exactly once, in mail_browser/);
  });
}

test("ci.yml: browser policy accepts a resized matrix, equivalent guard syntax, and unrelated jobs", () => {
  const jobs = browserJobsFixture();
  const browser = jobs.mail_browser;
  browser.needs = ["changes"];
  browser.if = "('false' != needs['changes'].outputs.test) && (!cancelled())";
  browser.strategy.matrix.shard = [2, 1];
  jobs.diagnostics = { steps: [{ run: 'echo "Shell command; npm run test:e2e"\n# example && npx playwright test' }] };
  jobs.reusable = { uses: "./.github/workflows/diagnostics.yml" };
  jobs.check.needs.push("diagnostics", "reusable");
  assertBrowserJob(jobs);

  const { expression } = condition(browser);
  const runs = (test, result = "success") =>
    evaluate(expression, {}, {}, { changes: { result, outputs: { test } } });
  assert.equal(runs("true"), true);
  assert.equal(runs(""), true);
  assert.equal(runs("false"), false);
  assert.equal(runs("true", "cancelled"), false);
  browser.if = parse("|\n  ${{ " + browser.if + " }}\n");
  assertBrowserJob(jobs);
});

test("ci.yml: browser policy ignores quoted npm script names in diagnostics and other scripts", () => {
  const jobs = browserJobsFixture();
  jobs.diagnostics = { steps: [
    { run: `echo npm run 'test:e2e' && npm run "test:e2e:report"` },
    { run: `npm run 'test:e2e':report>/dev/null` },
    { run: `npm run test:'e2e:report'>/dev/null` },
    { run: `npm run test:'e2e>/dev/null'` },
    { run: `echo >'npm' run test:'e2e'` },
  ] };
  jobs.check.needs.push("diagnostics");
  assertBrowserJob(jobs);
});

for (const [label, guard] of [
  ["an omitted guard", undefined],
  ["a disabled job", false],
  ["a false expression", "${{ false }}"],
  ["an unconditional run", "${{ !cancelled() }}"],
  ["an unguarded cancellation", "${{ needs.changes.outputs.test != 'false' }}"],
  ["a boolean output comparison", "${{ !cancelled() && needs.changes.outputs.test != false }}"],
  ["an opt-in gate", "${{ !cancelled() && needs.changes.outputs.test == 'true' }}"],
  ["a retry restriction", "${{ !cancelled() && needs.changes.outputs.test != 'false' && github.run_attempt == 1 }}"],
  ["an alternate event", "${{ (!cancelled() && needs.changes.outputs.test != 'false') || github.event_name == 'push' }}"],
]) {
  test(`ci.yml: browser policy rejects ${label}`, () => {
    const jobs = browserJobsFixture();
    jobs.mail_browser.if = guard;
    assert.throws(() => assertBrowserJob(jobs), /Run mail_browser when not cancelled/);
  });
}

test("ci.yml: browser policy requires changes as the sole dependency and at least one shard", () => {
  const jobs = browserJobsFixture();
  const browser = jobs.mail_browser;
  browser.needs = ["changes", "lint"];
  assert.throws(() => assertBrowserJob(jobs), /depend only on changes/);
  browser.needs = "changes";
  browser.strategy.matrix.shard = [];
  assert.throws(() => assertBrowserJob(jobs), /List at least one browser shard/);
});

test("change detection fails open: an unknown path or an unresolved diff runs every job", () => {
  assert.deepEqual(decide([".github/workflows/deploy-production.yml"], false).affected, ["everything"]);
  assert.deepEqual(decide(null, false).affected, ["everything"]);
  assert.deepEqual(decide(["docs/guide.md"], false).affected, []);
});

const ROOT = join(__dirname, "../..");

test("ci.yml: the Test jobs run every command of make test once, with no backend shard missing or repeated", () => {
  const commands = (target) => {
    const { PATH, HOME } = process.env;
    const { error, status, stdout, stderr } = spawnSync("make", ["-f", "Makefile", "-n", target], { cwd: ROOT, encoding: "utf8", env: { PATH, HOME } });
    assert.ifError(error);
    assert.equal(status, 0, stderr);
    return stdout.split("\n").filter(Boolean);
  };
  const { strategy, steps } = workflowFor("ci.yml").jobs.test;
  const step = steps.find(({ name }) => name === "Test");
  assert.equal(step.run, 'make "$TARGET"');
  assert.equal(step.env.TARGET, "${{ matrix.target }}");
  assert.equal(step.env.TEST_SHARD, "${{ matrix.shard }}");

  const legs = strategy.matrix.include;
  const targets = [...new Set(legs.map(({ target }) => target))];
  assert.deepEqual(targets.flatMap(commands).sort(), commands("test").sort());
  for (const target of targets) {
    const shards = legs.filter((leg) => leg.target === target).map(({ shard }) => shard);
    const expected = target === "test-backend" ? shards.map((_, i) => `${i + 1}/${shards.length}`) : [undefined];
    assert.deepEqual(shards.sort(), expected, `${target} must run each of its parts once`);
  }
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "workers/mail-backend/package.json"), "utf8"));
  // Node ignores --test-shard after the file names, and every shard would run every file.
  assert.match(scripts.test, / \$\{TEST_SHARD:\+--test-shard=\$TEST_SHARD\} test\/\*\.test\.ts test\/\*\.test\.mjs$/);
});

function assertBrowserRunContext(step, defaults) {
  const shell = step.shell ?? defaults.shell;
  assert.ok(shell === undefined || shell === "bash" || shell === "sh", "Use bash or sh for the Chromium install and browser tests");
  const directory = step["working-directory"] ?? defaults["working-directory"] ?? ".";
  const relative = directory.replace(/^\$\{\{\s*github\.workspace\s*\}\}(?=\/|$)/i, ".");
  assert.equal(posix.normalize(relative).replace(/\/$/, ""), ".", "Run the Chromium install and browser tests from the workspace root");
}

function assertTraceDelivery(job, workflow = {}) {
  const { strategy, steps } = job;
  assert.equal(strategy["fail-fast"], false, "Set fail-fast to false so a failing shard cannot cancel the others");
  const browser = browserStep(steps);
  const install = steps.findIndex((step) => step.run === installCommand);
  assert.ok(install >= 0 && install < steps.indexOf(browser), "Install Chromium before running the browser tests");
  const defaults = { ...workflow.defaults?.run, ...job.defaults?.run };
  assertBrowserRunContext(steps[install], defaults);
  assertBrowserRunContext(browser, defaults);
  // Evaluate the step guards once the shard has started and setup has succeeded.
  const runsAfterSetup = (step) => evaluate(condition(step).expression, {}, {}, {}, ["success"]);
  assert.ok(runsAfterSetup(steps[install]), "Run the Chromium install after successful setup");
  assert.ok(runsAfterSetup(browser), "Run the browser tests after successful setup");
  assert.ok(
    !("continue-on-error" in browser) || browser["continue-on-error"] === false,
    "Omit continue-on-error or set it to false so browser failures trigger the upload",
  );
  assert.ok(
    !("continue-on-error" in job) || job["continue-on-error"] === false,
    "Omit job continue-on-error or set it to false so Check sees failed browser shards",
  );
  const traceParts = tracePath.split("/");
  const tracePrefixes = traceParts.map((_, i) => traceParts.slice(0, i + 1).join("/"));
  function overlapsTraces(line) {
    const input = line.trim().replaceAll("\\", "/");
    const negation = input.match(/^!*/)[0];
    const include = input.slice(negation.length);
    if (!include || include.startsWith("#") || negation.length % 2 !== 0) return false;

    // Compare paths rooted at GitHub's workspace with the relative trace directory.
    const workspaceRelative = include.replace(/^\$\{\{\s*github\.workspace\s*\}\}(?=\/|$)/i, ".");
    // The artifact action treats brace expansion and extglob syntax as literal text.
    const pattern = posix.normalize(workspaceRelative).replace(/\/$/, "")
      .replace(/[\\{}()]/g, "\\$&");
    if (pattern === ".") return true;

    // An upload can match the trace directory, one of its parents, or a path inside it.
    const parts = pattern.split("/");
    return tracePrefixes.some((prefix) => posix.matchesGlob(prefix, pattern)) ||
      parts.some((_, i) => i > 0 && posix.matchesGlob(tracePath, parts.slice(0, i).join("/")));
  }
  const uploads = steps.filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@") &&
    String(step.with?.path ?? "").split("\n").some(overlapsTraces)
  );
  assert.equal(uploads.length, 1, "Keep exactly one trace upload in mail_browser");
  const [upload] = uploads;
  assert.ok(steps.indexOf(upload) > steps.indexOf(browser), "Upload traces after the browser tests");
  const days = upload.with?.["retention-days"];
  assert.ok(days === 7 || days === "7", "Retain each failed shard trace for seven days");
  assert.equal(upload.if, "${{ failure() }}");
  assert.equal(upload.with?.path, tracePath, "Upload exactly the Playwright results directory");
  assert.equal(upload.with?.["if-no-files-found"], "ignore");
  assert.match(String(upload.with?.name ?? ""), /\$\{\{\s*matrix\.shard\s*\}\}/, "Include matrix.shard in the artifact name so parallel shards do not collide.");
  return upload;
}

function assertPlaywrightTraces(text) {
  const ts = require("typescript");
  const source = ts.createSourceFile("playwright.config.ts", text, ts.ScriptTarget.Latest, true);
  const call = source.statements.find(ts.isExportAssignment)?.expression;
  assert.ok(call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) &&
    call.expression.text === "defineConfig" && call.arguments.length === 1,
    "Set trace options in the exported Playwright defineConfig call");

  const constants = source.statements
    .filter((node) => ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Const))
    .flatMap((node) => [...node.declarationList.declarations]);
  const deviceImports = source.statements.flatMap((node) => {
    if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== "@playwright/test") return [];
    const bindings = node.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings)
      ? bindings.elements.filter(({ name, propertyName }) => (propertyName ?? name).text === "devices")
      : [];
  });

  const compilerOptions = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(compilerOptions);
  host.getSourceFile = (name) => name === source.fileName ? source : undefined;
  const checker = ts.createProgram([source.fileName], compilerOptions, host).getTypeChecker();
  const constDeclaration = (identifier) => {
    const symbol = ts.isShorthandPropertyAssignment(identifier.parent) && identifier.parent.name === identifier
      ? checker.getShorthandAssignmentValueSymbol(identifier.parent)
      : checker.getSymbolAtLocation(identifier);
    const declaration = symbol?.valueDeclaration;
    if (constants.includes(declaration) && declaration.end <= identifier.pos) return declaration;
  };
  const unparenthesize = (expression) => {
    while (expression && ts.isParenthesizedExpression(expression)) expression = expression.expression;
    return expression;
  };
  const isStaticPrimitive = (expression, seen = new Set()) => {
    expression = unparenthesize(expression);
    if (!expression) return false;
    if (
      ts.isLiteralExpression(expression) ||
      expression.kind === ts.SyntaxKind.TrueKeyword ||
      expression.kind === ts.SyntaxKind.FalseKeyword ||
      expression.kind === ts.SyntaxKind.NullKeyword
    ) return true;
    if (ts.isIdentifier(expression)) {
      if (expression.text === "undefined" && !checker.getSymbolAtLocation(expression)) return true;
      const declaration = constDeclaration(expression);
      if (!declaration || seen.has(declaration)) return false;
      seen.add(declaration);
      return isStaticPrimitive(declaration.initializer, seen);
    }
    if (
      ts.isPrefixUnaryExpression(expression) &&
      [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.ExclamationToken, ts.SyntaxKind.TildeToken].includes(expression.operator)
    ) return isStaticPrimitive(expression.operand, seen);
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return staticString(expression) !== undefined;
    }
    return false;
  };

  function spreadInitializer(identifier) {
    const declaration = constDeclaration(identifier);
    if (!declaration) return;
    const binding = checker.getSymbolAtLocation(identifier);
    const initializer = unparenthesize(declaration.initializer);
    const hasNestedReference = !initializer || !ts.isObjectLiteralExpression(initializer) ||
      initializer.properties.some((prop) => {
        if (ts.isPropertyAssignment(prop)) return !isStaticPrimitive(prop.initializer);
        if (ts.isShorthandPropertyAssignment(prop)) return !isStaticPrimitive(prop.name);
        return true;
      });
    function mayModify(node, hoisted = false) {
      const inHoisted = hoisted || ts.isFunctionDeclaration(node);
      if (node !== declaration.name && ts.isIdentifier(node) && node.text === identifier.text) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        if (symbol === binding) {
          let reference = node;
          while (ts.isParenthesizedExpression(reference.parent)) reference = reference.parent;
          const isSpreadRead = ts.isSpreadAssignment(reference.parent) &&
            reference.parent.expression === reference &&
            (!hasNestedReference || (reference.pos >= call.pos && reference.end <= call.end));
          if (isSpreadRead) return false;
          if (inHoisted || hasNestedReference || node.pos < identifier.pos) return true;
        }
      }
      return Boolean(ts.forEachChild(node, (child) => mayModify(child, inHoisted)));
    }
    assert.ok(!mayModify(source), `Playwright spread constant ${identifier.text} may be modified before spreading`);
    return initializer;
  }

  function staticString(expression) {
    expression = unparenthesize(expression);
    if (!expression) return;
    if (ts.isStringLiteralLike(expression)) return expression.text;
    if (ts.isIdentifier(expression)) return staticString(constDeclaration(expression)?.initializer);
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticString(expression.left);
      const right = staticString(expression.right);
      if (left !== undefined && right !== undefined) return left + right;
    }
  }

  const property = (object, key) => {
    assert.ok(ts.isObjectLiteralExpression(object), "Use object literals for Playwright config, projects and use options");
    // The last property wins, including properties supplied by a spread.
    for (let i = object.properties.length - 1; i >= 0; i--) {
      const node = object.properties[i];
      if (ts.isSpreadAssignment(node)) {
        const expression = unparenthesize(node.expression);
        // Playwright's built-in device descriptors do not set trace options.
        if (key === "trace" && ts.isElementAccessExpression(expression) &&
          ts.isStringLiteralLike(expression.argumentExpression) && ts.isIdentifier(expression.expression) &&
          deviceImports.some(({ name }) => name.text === expression.expression.text)) continue;

        const spread = ts.isIdentifier(expression) ? spreadInitializer(expression) : expression;
        assert.ok(spread && ts.isObjectLiteralExpression(spread),
          `Use an object literal or an earlier const object for spreads that may set Playwright ${key}`);
        const value = property(spread, key);
        if (value) return value;
      } else {
        const { name } = node;
        let propertyName = name?.text;
        if (name && ts.isComputedPropertyName(name)) {
          propertyName = staticString(name.expression);
          assert.notEqual(propertyName, undefined, "Use statically known Playwright property names");
        }
        if (propertyName === key) {
          assert.ok(ts.isPropertyAssignment(node), `Give Playwright ${key} an explicit value`);
          return node.initializer;
        }
      }
    }
  };
  const [config] = call.arguments;
  const projects = property(config, "projects");
  assert.ok(!projects || ts.isArrayLiteralExpression(projects), "List Playwright projects in an array");
  for (const entry of [config, ...(projects?.elements ?? [])]) {
    const use = property(entry, "use");
    const trace = use && property(use, "trace");
    if (entry === config || trace) {
      assert.ok(trace && ts.isStringLiteralLike(trace) && trace.text === "retain-on-failure",
        "Set Playwright trace to 'retain-on-failure' for every shard");
    }
    const output = property(entry, "outputDir");
    assert.ok(!output || (ts.isStringLiteralLike(output) &&
      posix.normalize(output.text).replace(/\/$/, "") === posix.basename(tracePath)),
      `Write Playwright results to ${tracePath} so CI can upload the traces`);
  }
}

test("ci.yml: browser shards upload Playwright failure traces to distinct artifacts", () => {
  const ci = workflowFor("ci.yml");
  assertTraceDelivery(ci.jobs.mail_browser, ci);
  const config = readFileSync(join(ROOT, "apps", "web", "playwright.config.ts"), "utf8");
  assertPlaywrightTraces(config);
});

test("ci.yml: Playwright must enable failure traces in the exported config", () => {
  for (const config of [
    "{ /* trace: 'retain-on-failure' */ use: { trace: 'off' } }",
    "{ use: { trace: 'retain-on-failure' }, projects: [{ use: { trace: 'off' } }] }",
  ]) {
    assert.throws(() => assertPlaywrightTraces(`export default defineConfig(${config});`), /Set Playwright trace/);
  }
});

test("ci.yml: Playwright writes traces where the workflow uploads them", () => {
  const use = "use: { trace: 'retain-on-failure' }";
  for (const output of ["outputDir: './other-results'", "projects: [{ outputDir: './other-results' }]"]) {
    assert.throws(() => assertPlaywrightTraces(`export default defineConfig({ ${use}, ${output} });`), /Write Playwright results/);
  }
  assertPlaywrightTraces(`export default defineConfig({ ${use}, outputDir: './test-results/' });`);
});

for (const [label, setup, config, reason] of [
  ["global trace", "", "{ use: { trace: 'retain-on-failure', ...{ trace: 'off' } } }", /Set Playwright trace/],
  ["global trace via a computed key", "", "{ use: { trace: 'retain-on-failure', ...{ ['tr' + 'ace']: 'off' } } }", /Set Playwright trace/],
  ["global trace via a constant in a computed key", "const suffix = 'ace';", "{ use: { trace: 'retain-on-failure', ...{ ['tr' + suffix]: 'off' } } }", /Set Playwright trace/],
  ["project trace", "const options = { trace: 'off' };", "{ use: { trace: 'retain-on-failure' }, projects: [{ ...{ use: { ...options } } }] }", /Set Playwright trace/],
  ["global outputDir", "const options = { outputDir: './other-results' };", "{ use: { trace: 'retain-on-failure' }, outputDir: './test-results', ...options }", /Write Playwright results/],
  ["global outputDir via a computed key", "", "{ use: { trace: 'retain-on-failure' }, outputDir: './test-results', ...{ ['output' + 'Dir']: './other-results' } }", /Write Playwright results/],
  ["global outputDir via a constant in a computed key", "const key = 'outputDir';", "{ use: { trace: 'retain-on-failure' }, outputDir: './test-results', ...{ [key]: './other-results' } }", /Write Playwright results/],
  ["an unknown computed key", "const key = getKey();", "{ use: { trace: 'retain-on-failure', ...{ [key]: 'off' } } }", /statically known Playwright property names/],
  ["global trace in a parenthesized spread", "", "{ use: { trace: 'retain-on-failure', ...({ trace: 'off' }) } }", /Set Playwright trace/],
  ["project outputDir", "", "{ use: { trace: 'retain-on-failure' }, projects: [{ ...{ outputDir: './other-results' } }] }", /Write Playwright results/],
]) {
  test(`ci.yml: Playwright rejects spreads that override ${label}`, () => {
    assert.throws(() => assertPlaywrightTraces(`${setup} export default defineConfig(${config});`), reason);
  });
}

for (const [label, initializer, mutation, config] of [
  ["trace", "{ trace: 'retain-on-failure' }", "options.trace = 'off'", "{ use: { ...options } }"],
  ["outputDir", "{ outputDir: './test-results' }", "options.outputDir = './other-results'", "{ use: { trace: 'retain-on-failure' }, ...options }"],
  ["a computed key", "{ trace: 'retain-on-failure' }", "options['trace'] = 'off'", "{ use: { ...(options) } }"],
]) {
  test(`ci.yml: Playwright rejects a mutated spread setting ${label}`, () => {
    assert.throws(() => assertPlaywrightTraces(`
      const options = ${initializer};
      ${mutation};
      export default defineConfig(${config});
    `), /modified before spreading/);
  });
}

test("ci.yml: Playwright accepts a spread before a later mutation of a copied setting", () => {
  assertPlaywrightTraces(`
    const options = { trace: 'retain-on-failure' };
    export default defineConfig({ use: { ...options } });
    options.trace = 'off';
  `);
});

test("ci.yml: Playwright accepts a flat shallow copy mutated independently before spreading", () => {
  assertPlaywrightTraces(`
    const options = { trace: 'retain-on-failure' };
    const copy = { ...options };
    copy.trace = 'off';
    export default defineConfig({ use: { ...options } });
  `);
  assertPlaywrightTraces(`
    const color = 'dark';
    const options = { trace: 'retain-on-failure', colorScheme: color };
    const copy = { ...options };
    copy.trace = 'off';
    export default defineConfig({ use: { ...options } });
  `);
  assertPlaywrightTraces(`
    const colorScheme = 'dark';
    const options = { trace: 'retain-on-failure', colorScheme };
    const copy = { ...options };
    copy.trace = 'off';
    export default defineConfig({ use: { ...options } });
  `);
});

test("ci.yml: Playwright rejects hoisted function and shallow-copy nested mutations of spread constants", () => {
  assert.throws(() => assertPlaywrightTraces(`
    const options = { trace: 'retain-on-failure' };
    setTrace();
    export default defineConfig({ use: { ...options } });
    function setTrace() { options.trace = 'off'; }
  `), /modified before spreading/);
  assert.throws(() => assertPlaywrightTraces(`
    const options = { use: { trace: 'retain-on-failure' } };
    const copy = { ...options };
    copy.use.trace = 'off';
    export default defineConfig({ ...options });
  `), /modified before spreading/);
  assert.throws(() => assertPlaywrightTraces(`
    const nested = { trace: 'retain-on-failure' };
    const options = { use: nested };
    const copy = { ...options };
    copy.use.trace = 'off';
    export default defineConfig({ ...options });
  `), /modified before spreading/);
  assert.throws(() => assertPlaywrightTraces(`
    const options = { use: { trace: 'retain-on-failure' } };
    export default defineConfig({ ...options });
    options.use.trace = 'off';
  `), /modified before spreading/);
});

test("ci.yml: heredoc scanner closes ANSI-C quoted delimiters before later browser runs", () => {
  const cmds = [...shellCommands("cat <<$'EOF'\nhello\nEOF\nnpm run test:e2e\n")];
  assert.ok(cmds.some(isBrowserInvocation), "expected browser run after <<$'EOF' heredoc to be detected");
  const nulCmds = [...shellCommands("cat <<$'EOF\\0ignored'\nhello\nEOF\nnpm run test:e2e\n")];
  assert.ok(nulCmds.some(isBrowserInvocation), "expected browser run after NUL-truncated <<$'EOF\\0ignored' heredoc to be detected");
  const tailCmds = [...shellCommands("cat <<$'EOF\\x00ignored'TAIL\nhello\nEOFTAIL\nnpm run test:e2e\n")];
  assert.ok(tailCmds.some(isBrowserInvocation), "expected browser run after <<$'EOF\\x00ignored'TAIL heredoc to be detected");
});

test("ci.yml: Playwright accepts spreads that preserve trace settings and the results directory", () => {
  assertPlaywrightTraces(`
    const layout = { name: 'desktop' };
    const options = { trace: 'off', colorScheme: 'dark' };
    export default defineConfig({
      use: { ...options, trace: 'retain-on-failure' },
      ...{ outputDir: './test-results/' },
      projects: [{ use: { ...{ colorScheme: 'light' } }, ...layout }],
    });
  `);
});

test("ci.yml: Playwright accepts computed keys that restore trace settings and the results directory", () => {
  assertPlaywrightTraces(`
    export default defineConfig({
      use: { trace: 'off', ...{ [('t' + 'r') + 'ace']: 'retain-on-failure' } },
      outputDir: './other-results',
      ...{ ['output' + 'Dir']: './test-results/' },
    });
  `);
});

test("ci.yml: Playwright accepts constant computed keys that restore trace settings and the results directory", () => {
  assertPlaywrightTraces(`
    const suffix = 'ace';
    const key = ('output' + 'Dir');
    export default defineConfig({
      use: { trace: 'off', ...{ ['tr' + suffix]: 'retain-on-failure' } },
      outputDir: './other-results',
      ...{ [key]: './test-results/' },
    });
  `);
});

test("ci.yml: Playwright accepts parenthesized spreads that preserve trace settings and the results directory", () => {
  assertPlaywrightTraces(`
    export default defineConfig({
      use: { trace: 'retain-on-failure', ...({ colorScheme: 'dark' }) },
      outputDir: './test-results/',
    });
  `);
  assertPlaywrightTraces(`
    const output = ({ outputDir: './test-results/' });
    export default defineConfig({
      use: { trace: 'retain-on-failure' },
      ...(output),
    });
  `);
});

for (const [key, bad, good, reason] of [
  ["shell", "echo {0}", "bash", /Use bash or sh/],
  ["working-directory", "workers/mail-backend", "${{ github.workspace }}", /from the workspace root/],
]) {
  test(`ci.yml: trace policy rejects a browser ${key} override that changes execution`, () => {
    const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
    const browser = browserStep(job.steps);
    const install = job.steps.find((step) => step.run === installCommand);
    for (const step of [install, browser]) {
      step[key] = bad;
      assert.throws(() => assertTraceDelivery(job), reason);
      delete step[key];
    }
    const defaults = { run: { [key]: bad } };
    assert.throws(() => assertTraceDelivery(job, { defaults }), reason);
    job.defaults = defaults;
    assert.throws(() => assertTraceDelivery(job), reason);
    browser[key] = good;
    install[key] = good;
    assertTraceDelivery(job);
  });
}

test("ci.yml: trace policy ignores a diagnostic echo before the real browser run", () => {
  const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
  job.steps.unshift({ if: false, run: `echo ${browserCommand}` });
  assertTraceDelivery(job);
});

for (const [change, mutate, reason] of [
  ["only a diagnostic echo", (step) => { step.run = `echo ${browserCommand}`; }, /Run the browser tests/],
  ["only an installation", (step) => { step.run = "npm install test:e2e"; }, /Run the browser tests/],
  ["the wrong workspace", (step) => { step.run = browserCommand.replace("mail-web", "mail-core"); }, /Run the browser tests/],
  ["an unsharded run", (step) => { step.run = "npm run test:e2e -w @riaklo/mail-web"; }, /Run the browser tests/],
  ["a fixed shard", (step) => { step.env.SHARD = "1"; }, /SHARD/],
  ["a missing shard count", (step) => { delete step.env.SHARDS; }, /SHARDS/],
  ["missing Chromium installation", (_, steps) => {
    steps.find((step) => step.run === installCommand).run = `echo ${installCommand}`;
  }, /Install Chromium/],
  ["execution before install", (browser, steps) => {
    steps.splice(steps.indexOf(browser), 1);
    steps.splice(steps.findIndex((step) => step.run === installCommand), 0, browser);
  }, /Install Chromium/],
]) {
  test(`ci.yml: trace policy rejects ${change}`, () => {
    const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
    mutate(browserStep(job.steps), job.steps);
    assert.throws(() => assertTraceDelivery(job), reason);
  });
}

test("ci.yml: the browser step may omit continue-on-error or set it to literal false", () => {
  const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
  job["continue-on-error"] = false;
  const browser = browserStep(job.steps);
  delete browser["continue-on-error"];
  assertTraceDelivery(job);
  browser["continue-on-error"] = parse("false");
  assertTraceDelivery(job);
  for (const value of ["'false'", "null", "0", "${{ false }}", "${{ matrix.shard == 1 }}"]) {
    browser["continue-on-error"] = parse(value);
    assert.throws(() => assertTraceDelivery(job), /Omit continue-on-error/, value);
  }
});

function assertTraceRetention(job) {
  const inputs = assertTraceDelivery(job).with;
  for (const value of ["7", "'7'"]) {
    inputs["retention-days"] = parse(value);
    assertTraceDelivery(job);
  }
  for (const value of ["6", "'8'", "'07'", "'7.0'", "' 7 '", "'7 days'", "[7]", "${{ matrix.shard == 1 && 7 || 8 }}"]) {
    inputs["retention-days"] = parse(value);
    assert.throws(() => assertTraceDelivery(job), /Retain each failed shard trace/, value);
  }
  delete inputs["retention-days"];
  assert.throws(() => assertTraceDelivery(job), /Retain each failed shard trace/);
}

test("ci.yml: trace retention accepts only seven days as a number or canonical string", () => {
  assertTraceRetention(structuredClone(workflowFor("ci.yml").jobs.mail_browser));
});

for (const [position, offset] of [["before", 0], ["after", 1]]) {
  test(`ci.yml: trace retention ignores a test report ${position} the trace upload`, () => {
    const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
    const trace = assertTraceDelivery(job);
    const path = parse(`|
  apps/web/playwright-report
  ./apps/w?b/playwright-report/**
  apps/*/test-results-report
  apps/web/test-[p]*/**
  apps/web/test-{results,reports}/**
  apps/web/test-@(results|reports)/**
  !apps/web/test-*/**
  # apps/web/test-*/**`);
    const report = { uses: trace.uses, with: { name: "report", path, "retention-days": 30 } };
    job.steps.splice(job.steps.indexOf(trace) + offset, 0, report);
    assertTraceRetention(job);
    assert.equal(report.with["retention-days"], 30);
  });
}

for (const [name, command, reason] of [
  ["Chromium install", installCommand, /Run the Chromium install/],
  ["browser", browserCommand, /Run the browser tests/],
]) {
  for (const [guard, runs] of [
    ["true", true],
    ["success()", true],
    ["${{ !cancelled() && !failure() }}", true],
    ["always()", true],
    ["false", false],
    ["${{ false }}", false],
    ["cancelled()", false],
    ["${{ failure() }}", false],
  ]) {
    test(`ci.yml: trace policy ${runs ? "accepts" : "rejects"} ${name} if: ${guard}`, () => {
      const { text } = workflows.find(({ file }) => file === "ci.yml");
      const workflow = parseDocument(text);
      const path = ["jobs", "mail_browser", "steps"];
      const index = workflow.getIn(path, true).items.findIndex((step) => step.get("run") === command);
      assert.notEqual(index, -1, `Find the ${name} command in ci.yml`);
      workflow.setIn([...path, index, "if"], parse(guard));
      const job = parse(String(workflow)).jobs.mail_browser;
      if (runs) assertTraceDelivery(job);
      else assert.throws(() => assertTraceDelivery(job), reason);
    });
  }
}

test("ci.yml: trace policy ignores an unrelated skipped step", () => {
  const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
  job.steps.unshift({ if: false, run: "echo skipped" });
  assertTraceDelivery(job);
});

for (const [position, offset, path] of [
  ["before the allowed upload", 0, "apps/web/test-results"],
  ["after the allowed upload", 1, "apps/web/test-results"],
  ["among multiple paths", 1, "|\n  logs\n    apps/web/test-results  \n  reports"],
  ["with a trailing slash", 0, "apps/web/test-results/"],
  ["with a relative prefix", 1, "./apps/web/test-results"],
  ["with a recursive glob", 0, "apps/web/test-results/**"],
  ["with a wildcard trace directory before the allowed upload", 0, "apps/web/test-*/**"],
  ["with a wildcard trace directory after the allowed upload", 1, "apps/web/test-*/**"],
  ["with a GitHub workspace-prefixed trace directory", 0, "${{ github.workspace }}/apps/web/test-results"],
  ["with a GitHub workspace-prefixed trace glob among multiple paths", 1, "|\n  logs\n  ${{ github.workspace }}/apps/web/test-*/**\n  reports"],
  ["with backslashes in a nested trace path", 0, String.raw`apps\web\test-results\example\trace.zip`],
  ["with mixed separators in a workspace-prefixed trace glob", 1, "${{ github.workspace }}\\apps/web\\test-*\\**"],
  ["with a single-character wildcard", 0, "./apps/web/test-?esults/"],
  ["with a character class in a parent directory", 1, "apps/w[b-e]b/"],
  ["with a leading globstar and a nested trace", 1, "'**/test-results/**/trace.zip'"],
  ["with a globstar matching no directories", 0, "apps/**/web/test-*/trace.zip"],
  ["with a wildcard among multiple paths", 1, "|\n  logs\n    ./apps/web/test-*/**  \n  reports"],
  ["with two leading negations", 0, "'!!apps/web/test-*/**'"],
  ["of the workspace directory", 1, "./"],
  ["of a nested trace", 1, "apps/web/test-results/example/trace.zip"],
  ["of the parent directory", 0, "apps/web"],
  ["with a glob among multiple paths", 1, "|\n  logs\n  ./apps/web/test-results/**\n  reports"],
]) {
  test(`ci.yml: trace policy rejects a second 30-day trace upload ${position}`, () => {
    const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
    const trace = assertTraceDelivery(job);
    const extra = { ...trace.with, name: `extra-${trace.with.name}`, path: parse(path), "retention-days": 30 };
    job.steps.splice(job.steps.indexOf(trace) + offset, 0, { ...trace, with: extra });
    assert.throws(() => assertTraceDelivery(job), /exactly one trace upload/);
  });
}

test("ci.yml: trace policy allows unrelated logs and reports on either side of the trace upload", () => {
  const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
  const trace = assertTraceDelivery(job);
  job.steps.unshift({ uses: trace.uses, with: { name: "logs", path: parse("|\n  logs\n  reports"), "retention-days": 30 } });
  const reports = parse("|\n  apps/web/playwright-report/**\n  apps/web/test-results-report\n  apps/web/test\n");
  job.steps.push({ uses: trace.uses, with: { name: "reports", path: reports, "retention-days": 30 } });
  assert.equal(assertTraceDelivery(job), trace);
});

test("ci.yml: trace policy allows unrelated uploads with GitHub workspace prefixes", () => {
  const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
  const trace = assertTraceDelivery(job);
  const reports = parse("|\n  ${{ github.workspace }}/apps/web/playwright-report/**\n  ${{github.workspace}}/apps/web/test-results-report\n  ${{ github.workspace }}\\apps/web\\playwright-report\\**");
  job.steps.push({ uses: trace.uses, with: { name: "reports", path: reports, "retention-days": 30 } });
  assert.equal(assertTraceDelivery(job), trace);
});

for (const [change, mutate, reason] of [
  ["a glob replacing the required trace directory", (job) => {
    assertTraceDelivery(job).with.path = parse("apps/web/test-results/**");
  }, /Upload exactly the Playwright results directory/],
  ["30-day trace retention", (job) => {
    assertTraceDelivery(job).with["retention-days"] = 30;
  }, /Retain each failed shard trace for seven days/],
  ["missing fail-fast", ({ strategy }) => { delete strategy["fail-fast"]; }, /Set fail-fast to false/],
  ["fail-fast enabled", ({ strategy }) => { strategy["fail-fast"] = true; }, /Set fail-fast to false/],
  ["upload before browser tests", (job) => {
    const { steps } = job;
    const trace = assertTraceDelivery(job);
    steps.splice(steps.indexOf(trace), 1);
    const browser = steps.indexOf(browserStep(steps));
    steps.splice(browser, 0, trace);
  }, /Upload traces after/],
  ["browser failures ignored", ({ steps }) => {
    browserStep(steps)["continue-on-error"] = true;
  }, /Omit continue-on-error/],
  ["shard failures ignored by Check", (job) => {
    job["continue-on-error"] = true;
  }, /Omit job continue-on-error/],
]) {
  test(`ci.yml: trace policy rejects ${change}`, () => {
    const job = structuredClone(workflowFor("ci.yml").jobs.mail_browser);
    mutate(job);
    assert.throws(() => assertTraceDelivery(job), reason);
  });
}
