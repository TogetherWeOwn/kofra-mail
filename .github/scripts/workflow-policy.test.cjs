const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { parse } = require("yaml");
const { decide } = require("./ci-changes.cjs");

const dir = join(__dirname, "..", "workflows");
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => {
    const source = readFileSync(join(dir, f), "utf8");
    return { file: f, text: source.replace(/^\s*#.*\n/gm, ""), workflow: parse(source) };
  });

const { "runs-on": image } = workflows.find(({ file }) => file === "ci.yml").workflow.jobs.lint;

function jobs(text) {
  const body = text.split(/^jobs:\n/m)[1] ?? "";
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const workflow = (file) => workflows.find((w) => w.file === file).text;
// A shell other than bash can skip a script and still succeed.
const otherShell = (text) => /^ *["']?shell["']?\s*:(?! *bash *$)/m.test(text);
const header = (block) => block.split(/^ {4}steps:\n/m)[0];
const steps = (block) => block.split(/^ {6}- /m).slice(1);
const canWrite = (block) =>
  /contents: write|write-all|create-github-app-token|packages: write/.test(block);
const runsProjectCode = (block) =>
  /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/.test(
    block,
  );

function cutOffJobs(workflow) {
  return Object.entries(workflow.jobs).flatMap(([name, job]) => {
    // GitHub stops a job after 360 minutes by default. An expression has no value until the run, so only whole minutes are allowed.
    const limit = job["timeout-minutes"] ?? 360;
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

// Outside the steps of a job the word may not appear at all, because YAML can spread one expression over several lines.
// An escape such as "\\x73" could spell it, so that counts too.
// Only a plain name on one line is free, because it is text for people.
function sharedSecrets(text) {
  const named = /secrets|\\[xu]/i;
  const outsideSteps = (block) => block.replace(/^ {4}steps:\n(?: {6}.*\n| *\n)*/m, "").replace(/^ {4}name: \w[\w ,.()/-]*$/m, "");
  return [
    ...(named.test(text.split(/^jobs:\n/m)[0].replace(/^name: \w[\w ,.()/-]*$/m, "")) ? ["the workflow"] : []),
    ...Object.entries(jobs(text))
      // A call of a reusable workflow passes secrets: explicitly.
      .filter(([, block]) => !/^ {4}uses: /m.test(block) && named.test(outsideSteps(block)))
      .map(([name]) => name),
  ];
}

for (const { file, text, workflow } of workflows) {
  test(`${file}: third-party actions are pinned to a full commit SHA`, () => {
    for (const m of text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      const ref = m[1];
      // ./ and $/ are actions in this repository; $/ reads them at the workflow's own commit.
      if (ref.startsWith("./") || ref.startsWith("$/") || ref.startsWith("docker://")) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not pinned to a commit SHA`);
    }
  });

  test(`${file}: permissions are declared, at the top or on every job`, () => {
    if (/^permissions:/m.test(text)) return;
    for (const [name, block] of Object.entries(jobs(text))) {
      assert.match(header(block), /^ {4}permissions:/m, `${name} has no permissions block`);
    }
  });

  test(`${file}: secrets reach steps, never the whole workflow or job`, () => {
    assert.deepEqual(sharedSecrets(text), []);
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue;
      assert.ok(!(canWrite(block) && runsProjectCode(block)), `${name} can write and runs code`);
    }
  });

  test(`${file}: a job's timeout covers the time limits of its steps`, () => {
    assert.deepEqual(cutOffJobs(workflow), [], "The last steps, such as a rollback, can be cut off. Raise the job's timeout-minutes.");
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

  if (/^\s*pull_request_target:/m.test(text)) {
    test(`${file}: pull_request_target never checks out the pull request's code`, () => {
      assert.doesNotMatch(
        text,
        /ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)/,
        "pull_request_target runs with secrets; checking out the PR head runs untrusted code with them",
      );
    });
  }
}

test("ci.yml pins its runner image", () => {
  assert.doesNotMatch(image, /-latest$/, "GitHub moves -latest to a new image without a commit here. Name a version, such as ubuntu-24.04.");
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
    const text = workflow(file);
    const [first] = Object.entries(jobs(text)).find(([, block]) => /^ {4}steps:/m.test(block));
    for (const env of [
      "env:\n  TOKEN: ${{ secrets.EXAMPLE }}\n",
      "env:\n  TOKEN: >-\n    ${{\n    secrets.EXAMPLE\n    }}\n",
      "env:\n  TOKEN: |\n    ${{\n\n    secrets['EXAMPLE'] }}\n",
      "env:\n  A: b\n\n  ALL: ${{ toJSON(secrets) }}\n",
      "env: { TOKEN: '${{ secrets.EXAMPLE }}' }\n",
      'env: { TOKEN: "${{ \\x73ecrets.EXAMPLE }}" }\n',
    ]) {
      const inJob = env.replace(/^(?=.)/gm, "    ");
      const inStep = env.replace(/^(?=.)/gm, "        ");
      const step = `      - run: echo\n${inStep}`;
      assert.deepEqual(
        sharedSecrets(text.replace(/^jobs:\n/m, (jobsKey) => env + jobsKey)),
        ["the workflow"],
        `${file}: ${env}`,
      );
      assert.deepEqual(
        sharedSecrets(text.replace(/^ {4}steps:\n/m, (stepsKey) => inJob + stepsKey)),
        [first],
        `${file}, before the steps: ${env}`,
      );
      assert.deepEqual(
        sharedSecrets(`on: push\njobs:\n  a:\n    steps:\n${step}${inJob}`),
        ["a"],
        `after the steps: ${env}`,
      );
      assert.deepEqual(
        sharedSecrets(text.replace(/^ {4}steps:\n/m, (stepsKey) => stepsKey + step)),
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

// The names under `on:`, in any of the forms that GitHub accepts. An inline mapping also returns its inner keys.
function triggers(text) {
  const [, inline, block] = /^["']?on["']?:(.*)\n((?:(?: .*)?\n)*)/m.exec(text);
  const flow = inline.replace(/#.*/, "").trim();
  if (flow) return `${flow}\n${block.replace(/#.*/g, "")}`.match(/\w+/g) ?? [];
  const indent = /^ +/.exec(block)[0];
  return [...block.matchAll(new RegExp(`^${indent}(?:- *)?["']?(\\w+)`, "gm"))].map((m) => m[1]);
}

// A job reaches production through the environment that holds its credentials, or by starting a workflow that does.
// A workflow that names a production deploy counts, however it would start one. A message about it does not.
const reachesProduction = (text) =>
  Object.values(jobs(text)).some((block) =>
    /production|\$\{\{/i.test(/^ {4}environment:(.*\n(?: {6}.*\n)*)/m.exec(block)?.[1] ?? ""),
  ) || /deploy(?:-[\w-]*| )production/i.test(text.replace(/^name:.*$|^ *#.*$|^ *echo "(?:[^"$`]|\$\{?\w)*"(?: >&2)?$/gm, ""));

test("only a manual run starts a workflow that can reach production", () => {
  const reaching = workflows.filter(({ text }) => reachesProduction(text));
  assert.ok(reaching.some(({ file }) => file === "deploy-production.yml"), "deploy-production.yml is not recognized");
  for (const { file, text } of reaching) {
    assert.deepEqual(triggers(text), ["workflow_dispatch"], `${file} can reach production without a manual run`);
  }
});

const productionTag = "refs/tags/production-20261228-180000";
const ownIf = (block) =>
  (/^ {4}if:(.*\n(?: {6,}.*\n)*)/m.exec(header(block))?.[1] ?? "true").replace(/^\s*[>|]-?\s*\n/, "").replace(/\$\{\{|\}\}/g, "").trim();
const needed = (block) => {
  const [, inline, list] = /^ {4}needs:(.*)\n((?: {6}- .*\n)*)/m.exec(header(block)) ?? [null, "", ""];
  return `${inline}\n${list}`.match(/[\w-]+(?=[\s,\]]|$)/g)?.filter((name) => name !== "-") ?? [];
};
// A condition that reads a value this test doesn't vary fails the test instead of passing unseen.
const strict = (context, values) =>
  new Proxy(values, {
    get(target, key) {
      assert.ok(key in target, `Give this test values for ${context}.${String(key)}`);
      return target[key];
    },
  });
// Whether a job can start on `ref` for some event, attempt and result of the jobs it needs. A job that needs a skipped
// one is skipped too, unless its own condition asks for the state of the run.
function canStart(all, name, ref, inputs = {}) {
  const condition = ownIf(all[name]);
  const needs = needed(all[name]);
  const asks = /\b(?:always|cancelled|failure|success)\(\)/.test(condition);
  if (!asks && !needs.every((need) => canStart(all, need, ref, inputs))) return false;
  const evaluate = new Function("github", "inputs", "needs", "startsWith", "always", "cancelled", "failure", `return (${condition})`);
  const [, type, refName] = /^refs\/(head|tag)s\/(.+)$/.exec(ref);
  const known = { repository: "TogetherWeOwn/kofra-mail", ref, ref_name: refName, ref_type: type === "head" ? "branch" : "tag" };
  const runs = ["workflow_dispatch", "schedule", "push"].flatMap((event_name) =>
    [1, 2].flatMap((run_attempt) => [true, false].map((ref_protected) => ({ ...known, event_name, run_attempt, ref_protected }))),
  );
  return runs.some((github) => ["success", "failure"].some((result) =>
    evaluate(
      strict("github", github),
      strict("inputs", inputs),
      Object.fromEntries(needs.map((need) => [need, { result, outputs: { deploy: "true" } }])),
      (value, prefix) => value.startsWith(prefix),
      () => true,
      () => false,
      () => result === "failure",
    ),
  ));
}
const environmentName = (block) => {
  const [, inline, nested] = /^ {4}environment:(.*)\n((?: {6}.*\n)*)/m.exec(block) ?? [null, "", ""];
  const value = `${inline}\n${nested}`;
  return (/\bname["']?: *["']?(\$\{\{.*?\}\}[\w-]*|[\w-]+)/.exec(value)?.[1] ?? value).trim();
};
// An expression can be `production`.
const productionJobs = (all) =>
  all.flatMap(({ file, text }) =>
    Object.entries(jobs(text))
      .filter(([, block]) => /production|\$\{\{/i.test(environmentName(block)))
      .map(([name]) => ({ file, name, all: jobs(text) })),
  );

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
    const text = `on: workflow_dispatch\njobs:\n  new:\n    environment:${environment}\n    steps:\n      - run: true\n`;
    const found = productionJobs([{ file: "new.yml", text }]);
    assert.equal(found.length, count, environment);
    for (const { all, name } of found) assert.equal(canStart(all, name, "refs/heads/main"), true, "a job without a condition passes");
  }
  const tagOr = (more) => ({ new: `    if: startsWith(github.ref, 'refs/tags/production-') || ${more}\n    steps:\n` });
  for (const more of ["github.run_attempt > 1", "github.event_name == 'schedule'", "github.ref_name == 'main'", "!github.ref_protected"]) {
    assert.equal(canStart(tagOr(more), "new", "refs/heads/main"), true, more);
  }
  assert.throws(() => canStart(tagOr("github.actor == 'x'"), "new", "refs/heads/main"), /values for github\.actor/);
  const found = productionJobs(workflows);
  assert.deepEqual(found.map(({ file, name }) => `${file} ${name}`).sort(), [
    "deploy-production.yml deploy",
    "sender-allowlist.yml sender-allowlist",
  ]);
  const modes = [{ mode: "dry-run" }, { mode: "deploy" }];
  for (const { file, name, all } of found) {
    assert.ok(modes.some((input) => canStart(all, name, productionTag, input)), `${file} ${name} refuses the tag`);
    for (const ref of ["refs/heads/main", "refs/heads/production-x", "refs/tags/main", "refs/tags/v2026.1228.0", "refs/tags/preproduction-1", "refs/tags/production", "refs/tags/productionTest"]) {
      for (const input of modes) assert.equal(canStart(all, name, ref, input), false, `${file} ${name} gets production on ${ref}`);
    }
  }
});

test("only the test-site sweep gets the test-sites environment, every hour and on main", () => {
  const all = workflows.flatMap(({ file, text }) => Object.entries(jobs(text)).map(([name, block]) => ({ file, name, block })));
  assert.deepEqual(all.filter(({ block }) => /test-sites/i.test(environmentName(block))).map(({ file, name }) => `${file} ${name}`), ["test-site-sweep.yml sweep"]);
  const { text } = workflows.find(({ file }) => file === "test-site-sweep.yml");
  assert.deepEqual(triggers(text), ["schedule", "workflow_dispatch"]);
  assert.equal(canStart(jobs(text), "sweep", "refs/heads/main"), true);
  for (const ref of [productionTag, "refs/heads/feature"]) assert.equal(canStart(jobs(text), "sweep", ref), false, ref);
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
    assert.equal(reachesProduction(`on: push\njobs:\n  a:\n    steps:\n      - run: |\n            ${command}\n`), true, command);
  }
  assert.equal(reachesProduction('on: push\njobs:\n  a:\n    steps:\n      # deploy-production.yml\n      - run: |\n          echo "Start deploy-production.yml."\n'), false);
});

test("no automatic workflow has a token that can start another workflow", () => {
  const starts = (text) => /actions["']?: *["']?write|write-all/.test(text) || !/^permissions:/m.test(text);
  // Closes issues without an answer; it needs the permission for its own saved state.
  const allowed = ["stale-needs-more-info.yml"];
  const found = workflows.filter(({ file, text }) => starts(text) && triggers(text).some((name) => name !== "workflow_dispatch") && !allowed.includes(file));
  assert.deepEqual(found.map(({ file }) => file), []);
});

test("the manual-run rule sees an automatic trigger in every form", () => {
  for (const on of [
    "on:\n  push:\n    branches:\n      - main\n  workflow_dispatch:\n",
    "on:\n  workflow_dispatch:\n  schedule:\n    - cron: \"17 9 * * *\"\n",
    "on:\n  workflow_run: # after CI\n    workflows: [CI]\n",
    "on:\n  - workflow_dispatch\n  - push\n",
    "on: [push, workflow_dispatch]\n",
    "on: [workflow_dispatch,\n  push]\n",
    "on: [\n  workflow_dispatch, push]\n",
    "on: push\n",
    "on: { push: { branches: [main] } }\n",
  ]) {
    assert.notDeepEqual(triggers(`name: x\n\n${on}\njobs:\n`), ["workflow_dispatch"], on);
  }
  assert.deepEqual(triggers("on:\n  workflow_dispatch:\n    inputs:\n      push:\n        type: string\n\njobs:\n"), [
    "workflow_dispatch",
  ]);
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
const gateStep = (step) =>
  /^ {8}run: bash \.github\/scripts\/release-gate\.sh$/m.test(step) && !otherShell(step) && !/^(?: {8})?["']?(?:if|continue-on-error)["']?\s*:/m.test(step);

function ungatedJobs(text) {
  return Object.entries(jobs(text))
    .filter(([, block]) => {
      const all = steps(block);
      const secret = all.findIndex((step) => /secrets|\\[xu]/i.test(step));
      const gate = all.findIndex(gateStep);
      return /^ {4}["']?continue-on-error["']?\s*:/m.test(header(block)) || otherShell(text.split(/^jobs:/m)[0]) || otherShell(header(block)) || (secret >= 0 && (gate < 0 || gate >= secret));
    })
    .map(([name]) => name);
}

test("each production job checks its commit before it reads a secret", () => {
  const text = workflow("deploy-production.yml");
  assert.deepEqual(ungatedJobs(text), []);
  const run = "        run: bash .github/scripts/release-gate.sh\n";
  for (const broken of [
    "",
    `        if: false\n${run}`,
    `        continue-on-error: true\n${run}`,
    `        shell: echo {0}\n${run}`,
    `        "continue-on-error": true\n${run}`,
    `        'if': false\n${run}`,
    `${run}        env:\n          TOKEN: \${{ secrets.TOKEN }}\n`,
    `${run}        env:\n          TOKEN: \${{ secrets['TOKEN'] }}\n`,
    `${run}        env:\n          ALL: \${{ toJSON(secrets) }}\n`,
  ]) {
    assert.notDeepEqual(ungatedJobs(text.replace(run, broken)), [], broken || "the gate removed");
  }
  const shell = "defaults:\n  run:\n    shell: echo {0}\n";
  for (const broken of [text.replace(/^jobs:/m, `${shell}$&`), text.replace(/^ {4}steps:/gm, `${shell.replace(/^/gm, "    ").trimEnd()}\n$&`)]) {
    assert.notDeepEqual(ungatedJobs(broken), [], "a shell that does not run the gate");
  }
});

// The script of a `run: |` step, as the runner gets it.
const script = (step) => /^ {8}run: \|\n((?: {10}.*\n)+)/m.exec(step)[1].replace(/^ {10}/gm, "");
const MIGRATIONS = "workers/mail-backend/migrations/";

test("a deploy asks production before it changes anything", async (t) => {
  const { WORKERS } = await import("../../tools/production-deploy/deploy.mjs");
  const { TEMPLATE_PATHS } = await import("../../tools/production-config/generate.mjs");
  const block = jobs(workflow("deploy-production.yml")).deploy;
  assert.match(block, /fetch-depth: 0/, "the live commit is not in a shallow checkout");
  const all = steps(block);
  const check = all.findIndex((step) => step.includes("shared-check live-base"));
  assert.ok(check > all.findIndex((step) => step.includes("release-gate.sh")), "no check follows the release gate");
  assert.doesNotMatch(all[check], /^(?: {8})?["']?(?:if|continue-on-error|shell)["']?\s*:|\|\||set \+e/m);
  assert.ok(all.slice(0, check).every((step) => !/CLOUDFLARE_API_TOKEN/.test(step)), "a step before the check can change production");
  assert.ok(check < all.findIndex((step) => step.includes("cli.mjs apply")), "the check comes after the deploy");

  // What the step really asks for: the shell runs it with a stand-in that prints its arguments.
  const repo = mkdtempSync(join(tmpdir(), "live-base-step-"));
  t.after(() => rmSync(repo, { recursive: true }));
  mkdirSync(join(repo, "scripts"));
  writeFileSync(join(repo, "scripts/shared-check"), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const done = spawnSync("bash", ["-e", "-c", script(all[check])], { cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, CLOUDFLARE_D1_DATABASE_ID: "the-database" } });
  const args = done.stdout.trim().split("\n");
  const given = (flag) => args.filter((_, i) => args[i - 1] === flag).sort();
  // The deploy also uploads Workers without a database. No migration can break those.
  const bound = Object.entries(WORKERS).filter(([role]) => readFileSync(join(ROOT, TEMPLATE_PATHS[role]), "utf8").includes('"d1_databases"'));
  assert.deepEqual(given("--worker"), bound.map(([, name]) => name).sort(), "the check asks about other Workers than the deploy changes");
  assert.deepEqual(given("--d1"), [`${MIGRATIONS}=the-database`]);
  assert.match(all[check], /CLOUDFLARE_D1_DATABASE_ID: \$\{\{ secrets\.CLOUDFLARE_D1_DATABASE_ID \}\}/);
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
  const ci = script(steps(jobs(workflow("ci.yml")).migrations).find((step) => step.includes("check-migration-safety.cjs")));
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
  for (const { file, text } of workflows) {
    for (const [name, block] of Object.entries(jobs(text))) {
      for (const step of steps(block)) {
        if (!/uses: actions\/checkout@/.test(step)) continue;
        if (/persist-credentials: true/.test(step)) {
          assert.ok(canWrite(block), `${file} ${name} keeps checkout credentials but never writes`);
        }
      }
    }
  }
});

test("test-site-sweep.yml: the sweep gets its own read-only token, never the deploy token, and names it when it is missing", () => {
  const { text, workflow } = workflows.find((w) => w.file === "test-site-sweep.yml");
  assert.deepEqual([...new Set(text.match(/secrets\.\w+/g))].sort(),
    ["secrets.CLOUDFLARE_ACCOUNT_ID", "secrets.TEST_SITE_SWEEP_CLOUDFLARE_API_TOKEN"]);
  const copy = structuredClone(workflow);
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
  const ci = jobs(workflows.find((w) => w.file === "ci.yml").text);
  const check = ci.check;
  assert.match(header(check), /^ {4}name: Check$/m);
  assert.match(header(check), /^ {4}if: \$\{\{ always\(\) \}\}$/m);
  const needs = /^ {4}needs:\s*\[([^\]]*)\]/m.exec(header(check))[1].split(",").map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(needs.sort(), Object.keys(ci).filter((name) => name !== "check").sort());
  const filter = /jq -e --arg event "\$EVENT" '([^']*)'/.exec(check)[1];
  const passes = (results, event = "pull_request") =>
    spawnSync("jq", ["-e", "--arg", "event", event, filter], { input: JSON.stringify(results) }).status === 0;
  const all = (result, test = "true") =>
    Object.fromEntries(needs.map((name) => [name, { result, outputs: { typecheck: "true", build: "true", test } }]));
  assert.equal(passes(all("success")), true);
  assert.equal(passes({ ...all("success"), rust_content: { result: "cancelled" } }), false);
  assert.equal(passes({ ...all("success"), rust_content: { result: "skipped" } }), false);
  assert.equal(passes({ ...all("success", "false"), rust_content: { result: "skipped" } }), true);
});

test("ci.yml: the browser jobs run every browser test once, whatever the length of their list", () => {
  const { name, strategy, steps } = workflows.find((w) => w.file === "ci.yml").workflow.jobs.mail_browser;
  const { shard, ...others } = strategy.matrix;
  assert.deepEqual(others, {}, "strategy.job-total counts every matrix job, so it is the number of shards only when shard is the only key");
  assert.deepEqual([...shard].sort((a, b) => a - b), shard.map((_, i) => i + 1), "List each shard from 1 to the number of jobs once");
  assert.equal(name, "Browser (shard ${{ matrix.shard }}/${{ strategy.job-total }})");
  const { run, env } = steps.find((step) => step.run?.includes("test:e2e"));
  assert.match(run, / --shard="\$SHARD\/\$SHARDS"$/);
  assert.deepEqual(env, { SHARD: "${{ matrix.shard }}", SHARDS: "${{ strategy.job-total }}" });
});

test("change detection fails open: an unknown path or an unresolved diff runs every job", () => {
  assert.deepEqual(decide([".github/workflows/deploy-production.yml"], false).affected, ["everything"]);
  assert.deepEqual(decide(null, false).affected, ["everything"]);
  assert.deepEqual(decide(["docs/guide.md"], false).affected, []);
});

const ROOT = join(__dirname, "../..");

// An exported copy of the workflow tests may leave the Makefile out.
test("ci.yml: the Test jobs run every command of make test once, with no backend shard missing or repeated", { skip: !existsSync(join(ROOT, "Makefile")) && "no Makefile in this copy" }, () => {
  const commands = (target) => {
    const { PATH, HOME } = process.env;
    const { status, stdout, stderr } = spawnSync("make", ["-n", target], { cwd: ROOT, encoding: "utf8", env: { PATH, HOME } });
    assert.equal(status, 0, stderr);
    return stdout.split("\n").filter(Boolean);
  };
  const { strategy, steps } = workflows.find((w) => w.file === "ci.yml").workflow.jobs.test;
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

test("ci.yml: browser shards upload Playwright failure traces to distinct artifacts", () => {
  const { steps } = workflows.find((w) => w.file === "ci.yml").workflow.jobs.mail_browser;
  const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.ok(upload, "Add an actions/upload-artifact step to mail_browser so failed runs keep Playwright traces.");
  assert.equal(upload.if, "${{ failure() }}");
  assert.equal(upload.with?.path, "apps/web/test-results");
  assert.equal(upload.with?.["if-no-files-found"], "ignore");
  assert.match(String(upload.with?.name ?? ""), /\$\{\{\s*matrix\.shard\s*\}\}/, "Include matrix.shard in the artifact name so parallel shards do not collide.");
  const config = readFileSync(join(__dirname, "..", "..", "apps", "web", "playwright.config.ts"), "utf8");
  assert.match(config, /trace:\s*['"]retain-on-failure['"]/, "Keep trace: 'retain-on-failure' in apps/web/playwright.config.ts so failed shards write traces to upload.");
});
