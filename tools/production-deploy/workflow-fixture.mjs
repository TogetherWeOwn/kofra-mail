import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { data, Evaluator, Lexer, Parser } from '@actions/expressions';
import { truthy } from '@actions/expressions/result';
import { parse } from 'yaml';
import { dispatchProductionDeploy } from './handoff.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const readWorkflow = file => parse(readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8'));
const statusFunction = /\b(?:always|success|failure|cancelled)\s*\(/;

function evaluate(expression, context, successful) {
  const source = expression.match(/^\s*\$\{\{([\s\S]+)\}\}\s*$/)?.[1] ?? expression;
  const functions = new Map(Object.entries({ always: true, success: successful, failure: !successful, cancelled: false }).map(([name, value]) =>
    [name, { name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value) }]));
  const ast = new Parser(new Lexer(source).lex().tokens, Object.keys(context), [...functions.values()]).parse();
  return new Evaluator(ast, JSON.parse(JSON.stringify(context), data.reviver), functions).evaluate();
}
function shouldRun(condition, context, successful) {
  if (!condition) return successful;
  return (successful || statusFunction.test(condition)) && truthy(evaluate(condition, context, successful));
}
export function values(spec, context, successful) {
  return Object.fromEntries(Object.entries(spec ?? {}).map(([name, value]) => [name,
    typeof value === 'string' && value.trim().startsWith('${{') ? evaluate(value, context, successful).coerceString() : String(value)]));
}

// Interpret the checked-in job and step conditions with GitHub's evaluator.
// Run only the local shell gates; provider operations are explicit fake ports.
export function workflowFixture({ kind, sha, tip, deploy, sender, verifyCi, prepareSender = () => {}, inputMode = 'deploy' }) {
  const isSender = kind === 'sender';
  const workflow = readWorkflow(isSender ? 'sender-allowlist.yml' : 'deploy-production.yml');
  const dir = mkdtempSync(join(tmpdir(), 'mail-workflow-fixture-'));
  const completed = {};
  const events = [];
  const context = { github: { event_name: isSender || kind === 'fresh' ? 'workflow_dispatch' : 'push', ref: 'refs/heads/main', repository: 'TogetherWeOwn/kofra-mail',
    sha, token: 'fixture-workflow-token', run_id: '1', run_attempt: '1' }, vars: { MAIL_DEPLOY: 'on', MAIL_S3_PHASE: 'verified' },
    secrets: {}, inputs: { mode: inputMode } };
  const deployment = isSender ? 'sender-allowlist' : 'deploy';
  const ready = name => {
    const job = workflow.jobs[name];
    const needNames = [job.needs ?? []].flat();
    const needs = Object.fromEntries(needNames.map(key => [key, completed[key]]));
    const successful = Object.values(needs).every(need => need?.result === 'success');
    return { job, context: { ...context, needs }, successful, admit: shouldRun(job.if, { ...context, needs }, successful) };
  };
  writeFileSync(join(dir, 'git'), '#!/bin/sh\ncase "$*" in *ls-remote*) [ -n "$FIXTURE_TIP" ] || exit 1; printf "%s\\trefs/heads/main\\n" "$FIXTURE_TIP";; "rev-parse HEAD") printf "%s\\n" "$GITHUB_SHA";; *) exit 42;; esac\n', { mode: 0o700 });

  async function execute(name) {
    if (!workflow.jobs[name]) return;
    const { job, context: ctx, admit } = ready(name);
    if (!admit) {
      completed[name] = { result: 'skipped', outputs: {} };
      return;
    }
    const steps = {};
    const stepContext = { ...ctx, steps };
    let successful = true;
    for (const [i, step] of job.steps.entries()) {
      let outcome = 'skipped';
      let outputs = {};
      if (shouldRun(step.if, stepContext, successful)) {
        outcome = 'success';
        const env = values(step.env, stepContext, successful);
        try {
          const command = step.run ?? '';
          const checksTip = command.includes('check-main.sh');
          if (checksTip || /^bash tools\/(production-config\/check-deploy-gate|production-deploy\/check-s3-phase)\.sh$/.test(command)) {
            const output = join(dir, `${name}-${i}.out`);
            const local = spawnSync('bash', ['-e', '-c', command], { cwd: root, encoding: 'utf8', env: {
              ...env, PATH: `${dir}:${process.env.PATH}`, GITHUB_SHA: sha, FIXTURE_TIP: checksTip ? tip() : '',
              GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
            } });
            outputs = existsSync(output) ? Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('='))) : {};
            if (local.status !== 0) throw new Error('fixture shell gate refused');
          } else if (command === 'node tools/production-deploy/check-ci.mjs') {
            if (!verifyCi(sha)) throw new Error('fixture Check refused');
          } else if (command.includes('node tools/production-config/cli.mjs send')) await prepareSender();
          else if (command === 'node tools/production-deploy/cli.mjs apply') await deploy();
          else if (command === 'node tools/sender-allowlist/cli.ts "$MODE"') await sender(env.MODE);
          else if (command === 'node tools/production-deploy/handoff.mjs') {
            await dispatchProductionDeploy({ ...env, GITHUB_REF: context.github.ref, GITHUB_REPOSITORY: 'fixture/mail' }, async (_url, init) => {
              assert.deepEqual(JSON.parse(init.body), { ref: 'main' });
              events.push('dispatch:main');
              return new Response(null, { status: 204 });
            });
          }
        } catch { outcome = 'failure'; successful = false; }
      }
      if (step.id) steps[step.id] = { outputs, outcome };
    }
    completed[name] = { result: successful ? 'success' : 'failure', outputs: values(job.outputs, stepContext, successful) };
  }
  return {
    events, completed, deployment,
    async prepare() {
      if (isSender) {
        await execute('gate');
        await execute('verify-ci');
      }
      const admission = ready(deployment);
      if (admission.admit) {
        const group = (admission.job.concurrency ?? workflow.concurrency).group;
        const value = group.trim().startsWith('${{') ? evaluate(group, admission.context, admission.successful).coerceString() : group;
        assert.equal(value, isSender && inputMode === 'dry-run' ? 'mail-send-dry-run-1-1' : 'mail-production');
      }
      return admission.admit;
    },
    async finish() {
      await execute(deployment);
      await execute('stale-handoff');
    },
    close() { rmSync(dir, { recursive: true }); },
  };
}
