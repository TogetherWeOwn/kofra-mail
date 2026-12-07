import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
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
  // The request path names the Worker; a number in it is not a not-found code.
  assert.equal(workerAbsent('A request to the Cloudflare API (/accounts/abc/workers/scripts/ts-kofra-mail-pr10007-web) failed.\n  Authentication error [code: 10000]'), false);
  assert.equal(workerAbsent('Could not delete ts-kofra-mail-pr10007-web: 10007 requests queued'), false);
  assert.equal(workerAbsent('Route not found'), false);
  assert.equal(workerAbsent(''), false);
});
