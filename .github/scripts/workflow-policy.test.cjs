const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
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
const header = (block) => block.split(/^ {4}steps:\n/m)[0];
const steps = (block) => block.split(/^ {6}- /m).slice(1);
const canWrite = (block) =>
  /contents: write|write-all|create-github-app-token|packages: write/.test(block);
const runsProjectCode = (block) =>
  /setup-ci-deps|setup-vp@|\b(?:vp|pnpm|npm|npx|yarn|bun|cargo|uv|pip|poetry|go|make) (?:install|i|ci|run|build|test|exec|sync|get|generate)\b/.test(
    block,
  );

const DEFAULT_JOB_TIMEOUT_MINUTES = 360;
const STATIC_NUMERIC_EXPRESSION = /^\$\{\{\s*(0[xX][0-9a-fA-F]+|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*\}\}$/;

function parseTimeoutMinutes(raw, defaultMinutes) {
  if (raw === undefined) {
    return defaultMinutes === undefined ? { kind: "omitted" } : { kind: "known", minutes: defaultMinutes };
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0
      ? { kind: "known", minutes: raw }
      : { kind: "invalid", raw: String(raw), reason: "must be a positive finite number" };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const numericExpr = STATIC_NUMERIC_EXPRESSION.exec(trimmed);
    if (numericExpr) {
      const minutes = Number(numericExpr[1]);
      return Number.isFinite(minutes) && minutes > 0
        ? { kind: "known", minutes }
        : { kind: "invalid", raw: trimmed, reason: "must be a positive finite number" };
    }
    if (trimmed.startsWith("${{") && trimmed.endsWith("}}")) {
      return { kind: "unknown", raw: trimmed };
    }
  }
  return {
    kind: "invalid",
    raw: JSON.stringify(raw),
    reason: "must be a positive number or ${{ ... }} expression",
  };
}

function describeStep(step, index) {
  const label =
    typeof step?.name === "string" && step.name.trim() !== ""
      ? step.name.trim()
      : typeof step?.id === "string" && step.id.trim() !== ""
        ? step.id.trim()
        : null;
  return label ? `step ${index + 1} (${label})` : `step ${index + 1}`;
}

const formatStepDurations = (entries) => entries.map(({ label, raw }) => `${label} = ${raw}`).join(", ");

function cutOffJobs(workflow) {
  return Object.entries(workflow?.jobs ?? {}).flatMap(([name, job]) => {
    if (!job) return [];
    const issues = [];
    const jobLimit = parseTimeoutMinutes(job["timeout-minutes"], DEFAULT_JOB_TIMEOUT_MINUTES);
    if (jobLimit.kind === "invalid") {
      issues.push(`${name} has invalid timeout-minutes (${jobLimit.raw}), which ${jobLimit.reason}.`);
    }

    const jobSteps = job.steps ?? [];
    if (!Array.isArray(jobSteps)) return [...issues, `${name} steps must be a list. Start each step with a dash.`];

    let knownStepTotal = 0;
    const unknownSteps = [];
    const invalidSteps = [];
    for (const [index, step] of jobSteps.entries()) {
      if (step === null) {
        issues.push(`${name} step ${index + 1} is empty. Complete the step or remove its dash.`);
        continue;
      }
      const duration = parseTimeoutMinutes(step["timeout-minutes"]);
      if (duration.kind === "known") {
        knownStepTotal += duration.minutes;
      } else if (duration.kind === "unknown") {
        unknownSteps.push({ label: describeStep(step, index), raw: duration.raw });
      } else if (duration.kind === "invalid") {
        invalidSteps.push({ label: describeStep(step, index), raw: duration.raw, reason: duration.reason });
      }
    }

    if (invalidSteps.length > 0) {
      const details = invalidSteps.map(({ label, raw, reason }) => `${label} (${raw}, ${reason})`).join(", ");
      issues.push(`${name} has invalid step timeout-minutes on ${details}.`);
    }

    if (jobLimit.kind === "known") {
      const limitMinutes = jobLimit.minutes;
      if (unknownSteps.length === 0) {
        if (knownStepTotal > limitMinutes) {
          issues.push(
            `${name} stops after ${limitMinutes} minutes, but its known step timeouts total ${knownStepTotal} minutes. Raise ${name}'s timeout-minutes to at least ${knownStepTotal} or lower step timeout-minutes.`,
          );
        }
      } else if (knownStepTotal > limitMinutes) {
        issues.push(
          `${name} stops after ${limitMinutes} minutes, but its known step timeouts already total ${knownStepTotal} minutes and unknown step timeout-minutes (${formatStepDurations(unknownSteps)}) cannot be treated as zero. Replace dynamic step timeout-minutes with positive numbers and raise ${name}'s timeout-minutes above ${knownStepTotal}.`,
        );
      } else if (knownStepTotal > 0) {
        const remaining = limitMinutes - knownStepTotal;
        issues.push(
          `${name} stops after ${limitMinutes} minutes and known step timeouts reserve ${knownStepTotal} minutes (${remaining} minutes remaining), so unknown step timeout-minutes (${formatStepDurations(unknownSteps)}) cannot be verified to fit within the job limit. Replace dynamic step timeout-minutes with positive numbers.`,
        );
      } else {
        issues.push(
          `${name} stops after ${limitMinutes} minutes, so unknown step timeout-minutes (${formatStepDurations(unknownSteps)}) cannot be verified to fit within the job limit. Replace dynamic step timeout-minutes with positive numbers.`,
        );
      }
    } else if (jobLimit.kind === "unknown") {
      if (knownStepTotal > 0 && unknownSteps.length > 0) {
        issues.push(
          `${name} has unknown timeout-minutes (${jobLimit.raw}), known step timeouts total ${knownStepTotal} minutes, and unknown step timeout-minutes (${formatStepDurations(unknownSteps)}) cannot be verified against it. Set positive numeric timeout-minutes on ${name} and its steps.`,
        );
      } else if (knownStepTotal > 0) {
        issues.push(
          `${name} has unknown timeout-minutes (${jobLimit.raw}), so it cannot be verified to cover known step timeouts totaling ${knownStepTotal} minutes. Set ${name}'s timeout-minutes to at least ${knownStepTotal}.`,
        );
      } else if (unknownSteps.length > 0) {
        issues.push(
          `${name} has unknown timeout-minutes (${jobLimit.raw}) and unknown step timeout-minutes (${formatStepDurations(unknownSteps)}), so the timeout budget cannot be verified. Set positive numeric timeout-minutes on ${name} and its steps.`,
        );
      }
    }

    return issues;
  });
}

function skippedRunTakesSlot(workflow) {
  const group = String(workflow.concurrency?.group ?? workflow.concurrency ?? "");
  const first = Object.values(workflow.jobs).filter((job) => !job.needs);
  return group !== "" && !group.includes("github.run_id") && first.every((job) => job.if !== undefined);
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
    const top = text.split(/^jobs:\n/m)[0];
    assert.doesNotMatch(top, /secrets\./, "workflow-level env holds a secret");
    for (const [name, block] of Object.entries(jobs(text))) {
      // A job that calls a reusable workflow takes no env:; it passes secrets: explicitly.
      if (/^ {4}uses: /m.test(block)) continue;
      const env = /^ {4}env:\n((?: {6}.*\n)*)/m.exec(header(block))?.[1] ?? "";
      assert.doesNotMatch(env, /secrets\./, `${name} puts a secret in job-level env`);
    }
  });

  test(`${file}: no job both holds a write token and installs or runs project code`, () => {
    for (const [name, block] of Object.entries(jobs(text))) {
      if (/^ {4}uses: /m.test(block)) continue;
      assert.ok(!(canWrite(block) && runsProjectCode(block)), `${name} can write and runs code`);
    }
  });

  test(`${file}: a job's timeout covers the time limits of its steps`, () => {
    assert.deepEqual(
      cutOffJobs(workflow),
      [],
      "The last steps, such as a rollback, can be cut off when step timeouts exceed or cannot be verified against the job timeout.",
    );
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

test("the timeout check adds up known step limits and knows GitHub's default job limit", () => {
  for (const [cutOff, job] of [
    [true, "{ timeout-minutes: 15, steps: [{ timeout-minutes: 12 }, { run: build }, { timeout-minutes: 10 }] }"],
    [true, "{ timeout-minutes: 15, steps: [{ timeout-minutes: '${{ 12 }}' }, { timeout-minutes: 10 }] }"],
    [true, "{ timeout-minutes: 21, steps: [{ timeout-minutes: '${{ 1.2e+1 }}' }, { timeout-minutes: 10 }] }"],
    [true, "{ timeout-minutes: '${{ 15 }}', steps: [{ timeout-minutes: 12 }, { timeout-minutes: 10 }] }"],
    [true, "{ timeout-minutes: 17, steps: [{ timeout-minutes: 17.00000000001 }] }"],
    [true, "{ timeout-minutes: 17, steps: [{ timeout-minutes: 18 }] }"],
    [true, "{ timeout-minutes: '${{ 17 }}', steps: [{ timeout-minutes: '${{ 17.00000000001 }}' }] }"],
    [true, "{ steps: [{ timeout-minutes: 180 }, { timeout-minutes: 180.00000000001 }] }"],
    [true, "{ steps: [{ timeout-minutes: 200 }, { timeout-minutes: 200 }] }"],
    [false, "{ timeout-minutes: 17, steps: [{ timeout-minutes: 17 }] }"],
    [false, "{ timeout-minutes: 22, steps: [{ timeout-minutes: 12 }, { run: build }, { timeout-minutes: 10 }] }"],
    [false, "{ timeout-minutes: 22, steps: [{ timeout-minutes: '${{ 1.2e+1 }}' }, { timeout-minutes: 10 }] }"],
    [false, "{ timeout-minutes: 25, steps: [{ timeout-minutes: '${{ 12 }}' }, { timeout-minutes: 10 }] }"],
    [false, "{ timeout-minutes: '${{ 25 }}', steps: [{ timeout-minutes: 12 }, { timeout-minutes: 10 }] }"],
    [false, "{ timeout-minutes: '${{ fromJSON(vars.JOB_LIMIT) }}', steps: [{ run: build }] }"],
    [false, "{ steps: [{ timeout-minutes: 160 }, { timeout-minutes: 200 }] }"],
    [false, "{ uses: ./.github/workflows/build.yml }"],
  ]) assert.equal(cutOffJobs(parse(`jobs: { deploy: ${job} }`)).length > 0, cutOff, job);
});

test("the timeout check rejects steps written without a list dash", () => {
  const issues = cutOffJobs(parse("jobs: { deploy: { timeout-minutes: 15, steps: { run: echo, timeout-minutes: 15 } } }"));
  assert.equal(issues.length, 1);
  assert.match(issues[0], /deploy.*steps.*list/);
});

test("the timeout check identifies an empty step in the list", () => {
  const issues = cutOffJobs(parse("jobs: { deploy: { timeout-minutes: 15, steps: [{ run: echo, timeout-minutes: 15 }, null] } }"));
  assert.equal(issues.length, 1);
  assert.match(issues[0], /deploy.*step 2/);
});

test("the timeout check distinguishes known and unknown durations with actionable diagnostics", () => {
  for (const expr of [
    "${{ inputs.deploy_timeout }}",
    "${{ fromJSON(vars.DEPLOY_TIMEOUT) }}",
    "${{ github.event_name == 'push' && 12 || 4 }}",
    "${{ matrix.timeout }}",
  ]) {
    const issues = cutOffJobs(
      parse(`
jobs:
  deploy:
    timeout-minutes: 15
    steps:
      - name: Deploy
        timeout-minutes: "${expr}"
        run: echo deploy
      - name: Roll back
        timeout-minutes: 10
        run: echo rollback
`),
    );
    assert.equal(issues.length, 1, expr);
    assert.match(issues[0], /\bdeploy\b/);
    assert.match(issues[0], /\b15 minutes\b/);
    assert.match(issues[0], /\b10 minutes\b/);
    assert.match(issues[0], /\b5 minutes remaining\b/);
    assert.match(issues[0], /step 1 \(Deploy\)/);
    assert.ok(issues[0].includes(expr), `${issues[0]} did not include ${expr}`);
    assert.match(issues[0], /unknown/i);
    assert.doesNotMatch(issues[0], /steps may use 10\b/);
  }

  const smallOverrun = cutOffJobs(
    parse("jobs: { deploy: { timeout-minutes: 17, steps: [{ timeout-minutes: 17.00000000001 }] } }"),
  );
  assert.equal(smallOverrun.length, 1);
  assert.match(smallOverrun[0], /\b17 minutes\b/);
  assert.match(smallOverrun[0], /\b17\.00000000001 minutes\b/);
  assert.match(smallOverrun[0], /at least 17\.00000000001\b/);

  const smallOverrunWithUnknown = cutOffJobs(
    parse(`
jobs:
  deploy:
    timeout-minutes: 17
    steps:
      - name: Deploy
        timeout-minutes: 17.00000000001
        run: echo deploy
      - name: Roll back
        timeout-minutes: \${{ fromJSON(vars.ROLLBACK_TIMEOUT) }}
        run: echo rollback
`),
  );
  assert.equal(smallOverrunWithUnknown.length, 1);
  assert.match(smallOverrunWithUnknown[0], /\b17\.00000000001 minutes\b/);
  assert.match(smallOverrunWithUnknown[0], /above 17\.00000000001\b/);
  assert.ok(smallOverrunWithUnknown[0].includes("${{ fromJSON(vars.ROLLBACK_TIMEOUT) }}"));

  const exactFitWithUnknown = cutOffJobs(
    parse(`
jobs:
  deploy:
    timeout-minutes: 17
    steps:
      - name: Deploy
        timeout-minutes: 17
        run: echo deploy
      - name: Roll back
        timeout-minutes: \${{ fromJSON(vars.ROLLBACK_TIMEOUT) }}
        run: echo rollback
`),
  );
  assert.equal(exactFitWithUnknown.length, 1);
  assert.match(exactFitWithUnknown[0], /\b0 minutes remaining\b/);
  assert.ok(exactFitWithUnknown[0].includes("${{ fromJSON(vars.ROLLBACK_TIMEOUT) }}"));

  const alreadyOver = cutOffJobs(
    parse(`
jobs:
  deploy:
    timeout-minutes: 15
    steps:
      - name: Deploy
        timeout-minutes: 16
        run: echo deploy
      - name: Roll back
        timeout-minutes: \${{ fromJSON(vars.ROLLBACK_TIMEOUT) }}
        run: echo rollback
`),
  );
  assert.equal(alreadyOver.length, 1);
  assert.match(alreadyOver[0], /\b16 minutes\b/);
  assert.match(alreadyOver[0], /step 2 \(Roll back\)/);
  assert.ok(alreadyOver[0].includes("${{ fromJSON(vars.ROLLBACK_TIMEOUT) }}"));
  assert.match(alreadyOver[0], /unknown/i);
  assert.doesNotMatch(alreadyOver[0], /steps may use 16\b/);

  const unknownJob = cutOffJobs(
    parse(`
jobs:
  deploy:
    timeout-minutes: \${{ fromJSON(vars.JOB_LIMIT) }}
    steps:
      - name: Deploy
        timeout-minutes: 12
        run: echo deploy
      - name: Roll back
        timeout-minutes: 10
        run: echo rollback
`),
  );
  assert.equal(unknownJob.length, 1);
  assert.ok(unknownJob[0].includes("${{ fromJSON(vars.JOB_LIMIT) }}"));
  assert.match(unknownJob[0], /\b22 minutes\b/);
  assert.match(unknownJob[0], /unknown/i);

  const bothUnknown = cutOffJobs(
    parse(`
jobs:
  deploy:
    timeout-minutes: \${{ fromJSON(vars.JOB_LIMIT) }}
    steps:
      - id: apply
        timeout-minutes: \${{ inputs.deploy_timeout }}
        run: echo deploy
      - name: Roll back
        timeout-minutes: 10
        run: echo rollback
`),
  );
  assert.equal(bothUnknown.length, 1);
  assert.ok(bothUnknown[0].includes("${{ fromJSON(vars.JOB_LIMIT) }}"));
  assert.ok(bothUnknown[0].includes("${{ inputs.deploy_timeout }}"));
  assert.match(bothUnknown[0], /step 1 \(apply\)/);
  assert.match(bothUnknown[0], /\b10 minutes\b/);

  const unknownOnlyStep = cutOffJobs(
    parse(`
jobs:
  deploy:
    timeout-minutes: 15
    steps:
      - timeout-minutes: \${{ inputs.deploy_timeout }}
        run: echo deploy
`),
  );
  assert.equal(unknownOnlyStep.length, 1);
  assert.match(unknownOnlyStep[0], /\b15 minutes\b/);
  assert.match(unknownOnlyStep[0], /step 1\b/);
  assert.ok(unknownOnlyStep[0].includes("${{ inputs.deploy_timeout }}"));
  assert.doesNotMatch(unknownOnlyStep[0], /reserve 0 minutes/);

  const unknownJobAndStepOnly = cutOffJobs(
    parse(`
jobs:
  deploy:
    timeout-minutes: \${{ fromJSON(vars.JOB_LIMIT) }}
    steps:
      - timeout-minutes: \${{ inputs.deploy_timeout }}
        run: echo deploy
`),
  );
  assert.equal(unknownJobAndStepOnly.length, 1);
  assert.ok(unknownJobAndStepOnly[0].includes("${{ fromJSON(vars.JOB_LIMIT) }}"));
  assert.ok(unknownJobAndStepOnly[0].includes("${{ inputs.deploy_timeout }}"));

  const negativeWithOverflow = cutOffJobs(
    parse("jobs: { deploy: { timeout-minutes: 15, steps: [{ timeout-minutes: -5 }, { timeout-minutes: 18 }] } }"),
  );
  assert.equal(negativeWithOverflow.length, 2);
  assert.match(negativeWithOverflow[0], /invalid/i);
  assert.match(negativeWithOverflow[1], /\b18 minutes\b/);

  for (const [label, yaml] of [
    ["zero job timeout", "{ timeout-minutes: 0, steps: [{ run: build }] }"],
    ["negative job timeout", "{ timeout-minutes: -5, steps: [{ run: build }] }"],
    ["null job timeout", "{ timeout-minutes: null, steps: [{ run: build }] }"],
    ["string job timeout", "{ timeout-minutes: '15', steps: [{ timeout-minutes: 10 }] }"],
    ["zero step timeout", "{ timeout-minutes: 15, steps: [{ timeout-minutes: 0 }, { timeout-minutes: 10 }] }"],
    ["null step timeout", "{ timeout-minutes: 15, steps: [{ timeout-minutes: null }, { timeout-minutes: 10 }] }"],
    ["boolean step timeout", "{ timeout-minutes: 15, steps: [{ timeout-minutes: true }, { timeout-minutes: 10 }] }"],
    ["plain string step timeout", "{ timeout-minutes: 15, steps: [{ timeout-minutes: '12' }, { timeout-minutes: 10 }] }"],
    ["zero expression step timeout", "{ timeout-minutes: 15, steps: [{ timeout-minutes: '${{ 0 }}' }, { timeout-minutes: 10 }] }"],
    ["negative expression step timeout", "{ timeout-minutes: 15, steps: [{ timeout-minutes: '${{ -5 }}' }, { timeout-minutes: 10 }] }"],
  ]) {
    const issues = cutOffJobs(parse(`jobs: { deploy: ${yaml} }`));
    assert.ok(issues.length > 0, `expected failure for ${label}`);
    assert.match(issues[0], /invalid/i, `${label}: ${issues[0]}`);
  }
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

// These hold a production credential and run on a schedule. None of them publishes code.
const scheduled = {
  // Deletes leftover `ts-` test sites.
  "test-site-sweep.yml": ["schedule", "workflow_dispatch"],
};

test("only a manual run starts a workflow that can reach production", () => {
  const reaching = workflows.filter(({ text }) => reachesProduction(text));
  assert.ok(reaching.some(({ file }) => file === "deploy-production.yml"), "deploy-production.yml is not recognized");
  for (const { file, text } of reaching) {
    assert.deepEqual(triggers(text), scheduled[file] ?? ["workflow_dispatch"], `${file} can reach production without a manual run`);
  }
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
  /^ {8}run: bash \.github\/scripts\/release-gate\.sh$/m.test(step) && !/^(?: {8})?(?:if|continue-on-error):/m.test(step);

function ungatedJobs(text) {
  return Object.entries(jobs(text))
    .filter(([, block]) => {
      const all = steps(block);
      const secret = all.findIndex((step) => /secrets\./.test(step));
      const gate = all.findIndex(gateStep);
      return /^ {4}continue-on-error:/m.test(header(block)) || (secret >= 0 && (gate < 0 || gate >= secret));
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
    `${run}        env:\n          TOKEN: \${{ secrets.TOKEN }}\n`,
  ]) {
    assert.notDeepEqual(ungatedJobs(text.replace(run, broken)), [], broken || "the gate removed");
  }
});

test("a deploy checks its migrations against every release that can be live, not against the merge before", (t) => {
  const block = jobs(workflow("deploy-production.yml"))["deploy"];
  assert.match(block, /fetch-depth: 0/, "the live release is not in a shallow checkout");
  assert.match(block, /^ {6}actions: read\b/m, "the deploy runs are unreadable");
  const all = steps(block);
  const check = all.findIndex((step) => step.includes("live-release.sh"));
  assert.ok(check > all.findIndex((step) => step.includes("release-gate.sh")), "no check follows the release gate");
  assert.doesNotMatch(all[check], /^(?: {8})?(?:if|continue-on-error):/m);
  assert.ok(all.slice(0, check).every((step) => !/secrets\.CLOUDFLARE_API_TOKEN/.test(step)), "a step before the check can change production");
  const script = /^ {8}run: \|\n((?: {10}.*\n)+)/m.exec(all[check])[1].replace(/^ {10}/gm, "");

  const repo = mkdtempSync(join(tmpdir(), "live-release-"));
  t.after(() => rmSync(repo, { recursive: true }));
  const git = (...args) => {
    const done = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { cwd: repo, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  const commit = (files) => {
    for (const [file, text] of Object.entries(files)) {
      spawnSync("mkdir", ["-p", join(repo, file, "..")]);
      writeFileSync(join(repo, file), text);
    }
    git("add", "-A");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const scripts = Object.fromEntries(
    [".github/scripts/live-release.sh", ".github/scripts/check-migration-safety.cjs"].map((file) => [file, readFileSync(join(__dirname, "../..", file), "utf8")]),
  );
  const before = commit({ ...scripts, "workers/a.ts": "SELECT id FROM things\n", "workers/mail-backend/migrations/0001_things.sql": "CREATE TABLE things (id TEXT, live_col TEXT);\n" });
  const reads = commit({ "workers/a.ts": "SELECT live_col FROM things\n" });
  // GitHub names the step that decides whether a deploy goes on, so its name has to be the one the script looks for.
  const liveCheck = /^check="(.+)"$/m.exec(scripts[".github/scripts/live-release.sh"])?.[1] ?? "Check the migrations against the live release";
  const named = `      - name: ${liveCheck}\n`;
  assert.ok(block.includes(named), "the script looks for another step");
  const stopped = commit({ "workers/a.ts": "SELECT id FROM things\n", ".github/workflows/deploy-production.yml": named });
  const drops = commit({ "workers/mail-backend/migrations/0002_drop.sql": "ALTER TABLE things DROP COLUMN live_col;\n" });
  writeFileSync(
    join(repo, ".git/gh"),
    '#!/usr/bin/env bash\n[[ -z $BROKEN || $2 != *"$BROKEN"* ]] || exit 1\npath=${2#repos/o/r/}\nif [[ $path == *created=* ]]; then\n  range=${path#*created=} range=${range%%&*} range=${range/"%3C%3D"/0..}\n  jq -c --arg from "${range%..*}" --arg to "${range#*..}" --argjson all "$([[ $* == *--paginate* ]] && echo true || echo false)" "[.runs[] | select(.created_at >= \\$from and .created_at <= \\$to)] | sort_by(.created_at) | reverse | (length + (\\$ENV.UNLISTED | tonumber)) as \\$total | range(0; if \\$all then ([length, 1] | max) else 1 end; 100) as \\$i | {total_count: \\$total, workflow_runs: .[\\$i:\\$i + 100]}" <<<"$ANSWERS"\n  exit\nfi\nif [[ $path == */statuses* ]]; then none="[]"; else none="{\\"total_count\\": 0, \\"workflow_runs\\": []}"; fi\njq -c --arg path "${path%[?&]per_page=*}" --argjson none "$none" ".[\\$path] // \\$none" <<<"$ANSWERS"\n',
    { mode: 0o755 },
  );
  writeFileSync(
    join(repo, ".git/curl"),
    '#!/usr/bin/env bash\nfor url; do :; done\npath=${url##*/scripts/}\n[[ -z $BROKEN || $path != *"$BROKEN"* ]] || exit 22\nkey=${path#*/}\n[[ $key != deployments || -z $ONLY || ${path%%/*} == "$ONLY" ]] || key=unchanged\njq -ec --arg key "$key" ".[\\$key]" <<<"$SERVING"\n',
    { mode: 0o755 },
  );
  // The newest success serves, and `back` serves next to it after a rollback by hand. A version was uploaded inside the
  // run that deployed it, or by hand, when no run was going on.
  const serving = (states, { back, by = "version_upload", hand = false, ended = "success", rerun = false, busy = false, twin, other, during, stuck } = {}) => {
    const live = git("rev-list", "HEAD").split("\n").filter((sha) => states[sha]?.includes("success"));
    const ran = (head_sha, from, to, conclusion = "success") => ({ head_sha, status: "completed", conclusion, created_at: from, updated_at: to });
    const runs = live.map((sha) => ran(sha, "2026-01-01T00:00:00Z", "2026-01-01T00:15:00Z"));
    if (stuck) runs.push({ head_sha: stuck, status: "queued", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });
    // Later runs that fill the first page of GitHub's answer.
    if (busy) runs.push(...Array.from({ length: 100 }, () => ran(live[0], "2026-01-02T00:05:00Z", "2026-01-02T00:06:00Z")));
    const cloudflare = {};
    const items = [];
    const version = (id, number, code, day, trigger, run) => {
      const annotations = { "workers/triggered_by": trigger };
      items.unshift({ id, number, annotations });
      cloudflare[`versions/${id}`] = { result: { number, resources: { script: { etag: code } }, metadata: { created_on: `2026-01-0${day}T00:10:00.123456Z` }, annotations } };
      if (run) runs.push(ran(code, `2026-01-0${day}T00:00:00Z`, `2026-01-0${day}T00:15:00Z`, ended));
    };
    const secret = back && by === "secret";
    if (twin) {
      version("twin", 5, back, 1, "upload", false);
      runs.push(ran(twin, "2026-01-01T00:00:00Z", "2026-01-01T00:15:00Z"));
    }
    if (other) {
      version("other", 6, other, 1, "upload", false);
      runs.push(ran(other, "2026-01-01T00:00:00Z", "2026-01-01T00:15:00Z"));
    }
    if (during) runs.push(ran(during, "2026-01-04T00:00:00Z", "2026-01-04T00:15:00Z"));
    if (secret) version("source", 10, back, 2, "upload", !rerun);
    if (back && !secret) version("back", 20, back, 2, by, !hand && !rerun);
    if (back && rerun) runs.push(ran(back, "2025-12-10T00:00:00Z", "2026-01-02T00:15:00Z"));
    if (live.length) version("now", 30, live[0], 3, "upload", true);
    if (secret) version("back", 40, back, 4, by, false);
    const list = (names) => ({ result: { deployments: [{ versions: names.map((name) => ({ version_id: name, percentage: 50 })) }] } });
    const names = [...(live.length ? ["now"] : []), ...(back ? ["back"] : [])];
    Object.assign(cloudflare, { deployments: list(names), unchanged: list(["now"]), "versions?per_page=100": { result: { items } } });
    return { cloudflare, github: { runs } };
  };
  // A started deploy is a commit, or a commit with what its migration check said in each attempt.
  const answers = (states, started) => {
    const all = {};
    for (const [sha, list] of Object.entries(states)) {
      all[`commits/${sha}/statuses`] = list.map((state) => ({ context: "deploy / production", state }));
    }
    for (const [id, run] of (started ?? []).entries()) {
      const { sha = run, checks = ["success"], status = "completed", listed = checks, unlisted = {} } = run;
      all[`actions/workflows/deploy-production.yml/runs?head_sha=${sha}`] = {
        total_count: 1 + (unlisted.runs ?? 0),
        workflow_runs: [{ id, status, run_attempt: checks.length }],
      };
      all[`actions/runs/${id}/jobs?filter=all`] = {
        total_count: listed.length * 2 + (unlisted.jobs ?? 0),
        jobs: listed.flatMap((conclusion, attempt) => [
          { run_attempt: attempt + 1, conclusion: "failure", steps: [{ name: "Checkout", conclusion: "success" }, { name: liveCheck, conclusion }] },
          { run_attempt: attempt + 1, conclusion: "skipped", steps: [] },
        ]),
      };
    }
    if (!started) {
      for (const sha of git("rev-list", "HEAD").split("\n")) {
        all[`actions/workflows/deploy-production.yml/runs?head_sha=${sha}`] = {};
      }
    }
    return all;
  };
  const deploy = (states, broken = "", started = [], run = script, base = "", hand = {}) =>
    spawnSync("bash", ["-e", "-c", run], {
      cwd: repo,
      encoding: "utf8",
      env: {
        PATH: `${join(repo, ".git")}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "o/r",
        BROKEN: broken,
        UNLISTED: String(hand.unlisted ?? 0),
        BASE_SHA: base,
        ANSWERS: JSON.stringify({ ...answers(states, started), ...serving(states, hand).github }),
        SERVING: JSON.stringify(serving(states, hand).cloudflare),
        ONLY: hand.only ?? "",
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "token",
        API_WORKER: "API_WORKER",
        CONSOLE_WORKER: "CONSOLE_WORKER",
      },
    });
  const batch = deploy({ [reads]: ["success"] });
  assert.notEqual(batch.status, 0, "a column goes while the live release still reads it");
  assert.match(batch.stdout + batch.stderr, /live_col/);
  assert.notEqual(deploy({ [stopped]: ["failure"], [reads]: ["success"] }).status, 0, "a failed deploy counts as live");
  const next = deploy({ [stopped]: ["success"], [reads]: ["success"] });
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.equal(deploy({ [stopped]: ["failure", "success"] }).status, 0, "a later failed run hides the live release");
  assert.equal(deploy({ [drops]: ["success"] }).status, 0, "the live release cannot be deployed again");
  assert.notEqual(deploy({}).status, 0, "a deploy goes on without a known live release");
  assert.notEqual(deploy({ [stopped]: ["success"] }, drops).status, 0, "a deploy goes on when GitHub does not answer");
  assert.equal(deploy({ [before]: ["success"] }).status, 0, "a merge that was never deployed counts as live");
  for (const states of [{}, { [reads]: ["failure"] }]) {
    const lost = deploy({ ...states, [before]: ["success"] }, "", [reads]);
    assert.notEqual(lost.status, 0, "a column goes while a deploy without a recorded success can still read it");
    assert.match(lost.stdout + lost.stderr, /live_col/);
  }
  assert.equal(deploy({ [stopped]: ["success"] }, "", [reads]).status, 0, "a deploy before the live release counts as live");
  assert.notEqual(deploy({ [before]: ["success"] }, "", null).status, 0, "a deploy goes on when the deploy runs are unreadable");

  // A rollback by hand puts an older release back. GitHub still calls the newer one the last success.
  const releases = { [reads]: ["success"], [stopped]: ["success"] };
  const after = (hand, broken) => deploy(releases, broken, [], script, "", hand);
  assert.equal(after({}).status, 0, "a drop that no serving version reads is refused");
  const workers = [...script.matchAll(/live-release\.sh((?: [^\s)]+)*)\)/g)].flatMap(([, list]) => list.trim().split(" ")).map((name) => name.replace(/["$]|:.*/g, ""));
  assert.deepEqual(workers, ["mail-backend", "kofra-mail-web"], "the deploy ships other Workers than the check asks for");
  for (const only of workers) {
    const rolled = after({ back: reads, only });
    assert.notEqual(rolled.status, 0, `a column goes while a rollback of ${only} still reads it`);
    assert.match(rolled.stdout + rolled.stderr, /live_col/);
  }
  const unknown = after({ back: stopped, hand: true });
  assert.notEqual(unknown.status, 0, "a version that no deploy uploaded counts as the newest release");
  assert.match(unknown.stderr, /No deploy uploaded the code/);
  // A changed secret makes a new version of older code, so the upload of that code tells which releases it can be.
  for (const [why, hand] of Object.entries({
    "after a hundred later runs": { back: reads, by: "secret", busy: true },
    "from a deploy that failed later": { back: reads, by: "secret", ended: "failure" },
    "that two releases share": { back: stopped, by: "secret", twin: reads },
    "when the secret changed during another deploy": { back: reads, by: "secret", during: stopped },
    "from a run that started again after a hundred others": { back: reads, rerun: true, busy: true },
  })) {
    const hidden = deploy({ [stopped]: ["success"] }, "", [], script, "", hand);
    assert.notEqual(hidden.status, 0, `a column goes while Cloudflare serves code ${why}`);
    assert.match(hidden.stdout + hidden.stderr, /live_col/, why);
  }
  assert.equal(after({ back: stopped, by: "secret", other: reads }).status, 0, "a changed secret stops a deploy although its code is known");
  assert.notEqual(after({ unlisted: 1 }).status, 0, "a deploy goes on when GitHub does not list every run");
  for (const broken of ["/deployments", "/versions/", "created=", "created=2025-12-02"]) {
    assert.notEqual(after({}, broken).status, 0, `a deploy goes on when ${broken} does not answer`);
  }
  assert.equal(after({ stuck: reads }).status, 0, "a deploy that never started counts as serving");
  // A drop that is applied already must not stop the deploy that brings newer code back.
  for (const hand of [{ back: reads }, { back: reads, by: "secret" }]) {
    const past = deploy({ ...releases, [drops]: ["success"] }, "", [], script, "", hand);
    assert.equal(past.status, 0, `a rollback past an applied drop stops every deploy: ${past.stdout}${past.stderr}`);
  }
  // The check also reads the code of this commit, so a Worker whose source did not change since needs no older release.
  const asks = (worker) => deploy(releases, "", [], `bash .github/scripts/live-release.sh ${worker}`, "", { back: reads }).stdout.trim().split("\n").length === 3;
  assert.equal(asks("one"), true, "the release that serves again is missing");
  assert.equal(asks("one:workers"), true, "a Worker with other source than this commit is left out");
  assert.equal(asks("one:docs"), false, "a Worker with the source of this commit still counts as older");

  // A merge is no release: the pull request that takes the drop out again has to pass CI, or no deploy can start any more.
  const runs = [...workflow("ci.yml").matchAll(/^ {8}run: (?:\|\n((?: {10}.*\n)+)|(.*)\n)/gm)].map(([, lines, line]) => lines ?? line);
  const ci = runs.find((run) => run.includes('node .github/scripts/check-migration-safety.cjs "$BASE_SHA" workers/mail-backend/migrations/')).replace(/^ {10}/gm, "");
  git("rm", "-q", "workers/mail-backend/migrations/0002_drop.sql");
  commit({});
  const revert = (states, broken, started) => deploy(states, broken, started, ci, drops);
  const undone = revert({ [reads]: ["success"] });
  assert.equal(undone.status, 0, `a drop that was never deployed cannot be reverted: ${undone.stdout}${undone.stderr}`);
  assert.notEqual(revert({ [reads]: ["success"] }, "", [drops]).status, 0, "a migration that a deploy can have applied goes");
  assert.notEqual(revert({ [reads]: ["success"] }, drops).status, 0, "a migration goes when GitHub does not answer");

  // The live check stopped a deploy of the drop before it changed anything. That deploy must not stand in the way of the revert.
  const live = { [reads]: ["success"] };
  const refusedRun = (checks, more) => revert(live, "", [{ sha: drops, checks, ...more }]);
  const names = (checks, more, sha = drops) => {
    const run = deploy(live, "", [{ sha, checks, ...more }], "bash .github/scripts/live-release.sh");
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.stdout.split("\n").includes(sha);
  };
  for (const checks of [["failure"], ["skipped"], ["cancelled"], ["failure", "failure"]]) {
    const refused = refusedRun(checks);
    assert.equal(refused.status, 0, `a deploy that was stopped (${checks}) blocks its revert: ${refused.stdout}${refused.stderr}`);
    assert.equal(names(checks), false, `a deploy that was stopped (${checks}) counts as live`);
  }
  for (const [why, checks, more, sha] of [
    ["passed the check", ["success"]],
    ["passed it before a retry was stopped", ["success", "failure"]],
    ["passed it in a retry", ["failure", "success"]],
    ["lost its runner", [null]],
    ["is still running", ["failure"], { status: "in_progress" }],
    ["has an attempt that GitHub does not list", ["failure", "failure"], { listed: ["failure"] }],
    ["has a job that GitHub does not list", ["failure"], { unlisted: { jobs: 1 } }],
    ["has a run that GitHub does not list", ["failure"], { unlisted: { runs: 1 } }],
    ["had no such check yet", ["failure"], {}, reads],
  ]) {
    if (sha) assert.equal(deploy({ [before]: ["success"] }, "", [{ sha, checks, ...more }], "bash .github/scripts/live-release.sh").stdout.split("\n").includes(sha), true, `a deploy that ${why} does not count as live`);
    else assert.equal(names(checks, more), true, `a deploy that ${why} does not count as live`);
  }
  assert.notEqual(deploy(live, "/jobs", [{ sha: drops, checks: ["failure"] }]).status, 0, "a deploy goes on when the jobs of a run are unreadable");

  // Main reads the column again and nothing is deployed yet. A drop now breaks the code that the same deploy ships.
  const again = commit({ "workers/a.ts": "SELECT live_col FROM things\n" });
  commit({ "workers/mail-backend/migrations/0002_drop.sql": "ALTER TABLE things DROP COLUMN live_col;\n" });
  assert.notEqual(deploy({ [before]: ["success"] }, "", [], ci, again).status, 0, "a column goes that the new code reads");
  assert.notEqual(deploy({ [before]: ["success"] }).status, 0, "a deploy drops a column that its own code reads");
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
  assert.match(scripts.test, / \$\{TEST_SHARD:\+--test-shard=\$TEST_SHARD\} test\/\*\.test\.ts$/);
});
