import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('credential-free deployment gate admits lowercase on only', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mail-deploy-gate-'));
  try {
    const script = fileURLToPath(new URL('./check-deploy-gate.sh', import.meta.url));
    for (const [i, input] of ['', 'On', 'ON', ' on', 'off', 'on'].entries()) {
      const output = join(directory, `${i}.out`);
      const result = spawnSync('bash', [script], { encoding: 'utf8', env: {
        MAIL_DEPLOY: input, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(directory, 'summary'),
      } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, 'utf8'), `deploy=${input === 'on'}\n`);
      assert.equal(result.stdout, '');
    }
  } finally { rmSync(directory, { recursive: true }); }
});

test('namespace verification follows pages and excludes preview and dispatch-namespace matches', async () => {
  const { verifyProductionNamespaces } = await import('./production-namespaces.ts');
  const names = ['Mailbox', 'SendQuota'];
  const ns = (name, more) => ({ class: name, script: 'mail-backend', ...more });
  const queries = [];
  const client = (results) => async (query) => {
    const page = Number(query.get('page'));
    queries.push(page);
    return { result: [results[page - 1]], result_info: { page, per_page: 1, total_count: results.length } };
  };
  await verifyProductionNamespaces(client([ns('Mailbox'), ns('SendQuota')]), names);
  assert.deepEqual(queries, [1, 2]);
  for (const wrong of [{ preview: false }, { dispatch_namespace: 'preview' }, { script: 'other-worker' }]) {
    await assert.rejects(verifyProductionNamespaces(client([ns('Mailbox'), ns('SendQuota', wrong)]), names), /production Durable Objects/);
  }
  await assert.rejects(verifyProductionNamespaces(async () => ({ result: [ns('Mailbox')],
    result_info: { page: 1, per_page: 1, total_count: 2 } }), names), /pagination/);
});

test('namespace verification accepts total_pages without total_count and rejects disagreements', async () => {
  const { verifyProductionNamespaces } = await import('./production-namespaces.ts');
  const names = ['Mailbox', 'SendQuota'];
  const pages = [];
  await verifyProductionNamespaces(async query => {
    const page = Number(query.get('page'));
    pages.push(page);
    return { result: [{ script: 'mail-backend', class: names[page - 1] }], result_info: { page, total_pages: 2 } };
  }, names);
  assert.deepEqual(pages, [1, 2]);
  const inconsistent = [];
  await assert.rejects(verifyProductionNamespaces(async query => {
    const page = Number(query.get('page'));
    inconsistent.push(page);
    return { result: [{ script: 'mail-backend', class: names[page - 1] }],
      result_info: { page, per_page: 1, total_pages: 2, total_count: 3 } };
  }, names), /Namespace total_pages disagrees with total_count and per_page/);
  assert.deepEqual(inconsistent, [1]);
});

test('namespace verification refuses an empty advertised final page even when required classes were found', async () => {
  const { verifyProductionNamespaces } = await import('./production-namespaces.ts');
  await assert.rejects(verifyProductionNamespaces(async query => {
    const page = Number(query.get('page'));
    return { result: page === 1 ? [{ script: 'mail-backend', class: 'Mailbox' }] : [],
      result_info: { page, per_page: 1, total_pages: 2 } };
  }, ['Mailbox']), /Incomplete namespace pagination/);
});

test('namespace verification identifies the missing totals needed to prove listing completeness', async () => {
  const { verifyProductionNamespaces } = await import('./production-namespaces.ts');
  await assert.rejects(verifyProductionNamespaces(async () => ({ result: [{ script: 'mail-backend', class: 'Mailbox' }],
    result_info: { page: 1, per_page: 1000, count: 1 } }), ['Mailbox']), /Namespace pagination is missing total_pages and total_count/);
});
