import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { previewConfig, previewName, PreviewError } from './preview.mjs';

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
