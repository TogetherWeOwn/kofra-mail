const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync, readdirSync, readFileSync } = require("node:fs");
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
