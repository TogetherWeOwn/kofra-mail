import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { previewConfig, previewName, workerAbsent, PreviewError } from './preview.mjs';

const template = readFileSync(new URL('../../apps/web/wrangler.jsonc', import.meta.url), 'utf8');

test('only a pull request number names a preview, inside the test-site namespace', () => {
  assert.equal(previewName(42), 'ts-kofra-mail-pr42-web');
  for (const bad of ['', '0', '01', '-1', '4 2', 'main', '42;rm', '1234567890', undefined]) {
    assert.throws(() => previewName(bad), PreviewError);
  }
});

test('the preview config reaches no production route, domain or binding', () => {
  const config = previewConfig(7, template);
  assert.equal(config.name, 'ts-kofra-mail-pr7-web');
  assert.equal(config.workers_dev, true);
  assert.equal(config.preview_urls, false);
  for (const key of ['route', 'routes', 'd1_databases', 'durable_objects', 'services', 'ratelimits', 'queues', 'r2_buckets', 'kv_namespaces', 'migrations']) {
    assert.equal(Object.hasOwn(config, key), false, key);
  }
  assert.match(config.main, /_worker\.js$/);
  assert.equal(config.vars.MAIL_ENVIRONMENT, 'preview');
  assert.equal(config.vars.MAIL_SEND_ENABLED, 'off');
  assert.doesNotMatch(JSON.stringify(config), /riaklo\.com|kofra\.app|mail-backend|mail-content/);
});

test('a failed delete counts as success only when Wrangler reports the Worker absent', () => {
  const absent = 'A request to the Cloudflare API (/accounts/abc/workers/scripts/ts-kofra-mail-pr7-web) failed.\n  This Worker does not exist on your account. [code: 10007]';
  assert.equal(workerAbsent(absent), true);
  assert.equal(workerAbsent('This Worker does not exist on your account.'), true);
  assert.equal(workerAbsent('A request to the Cloudflare API (/accounts/abc/workers/scripts/ts-kofra-mail-pr10007-web) failed.\n  Authentication error [code: 10000]'), false);
  assert.equal(workerAbsent('Could not delete ts-kofra-mail-pr10007-web: 10007 requests queued'), false);
  assert.equal(workerAbsent('Route not found'), false);
  assert.equal(workerAbsent(''), false);
});

test('the preview job runs pull request code only with test-site credentials, and only after the build', () => {
  const job = parse(readFileSync(new URL('../../.github/workflows/mail-preview.yml', import.meta.url), 'utf8')).jobs.deploy_preview;
  assert.match(job.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.deepEqual(job.environment, { name: 'preview' });
  assert.deepEqual([...new Set(JSON.stringify(job).match(/secrets\.\w+/g))].sort(),
    ['secrets.PREVIEW_CLOUDFLARE_ACCOUNT_ID', 'secrets.PREVIEW_CLOUDFLARE_API_TOKEN']);
  const firstSecret = job.steps.findIndex(step => /secrets\./.test(JSON.stringify(step)));
  assert.ok(firstSecret > job.steps.findIndex(step => step.run === 'npm run build'), 'credentials reach no step before the build');
});
