import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { commit, quotedAddress, version } from './directory.ts';

const [mode, command, strictFlag, tagFlag, tag, configFlag, configPath] = process.argv.slice(2);
console.log(`Wrangler listed ${quotedAddress}`);
console.error(`Wrangler debug ${quotedAddress}`);
assert.equal(command, 'deploy');
assert.equal(strictFlag, '--strict');
assert.deepEqual([tagFlag, tag], ['--tag', commit]);
assert.equal(configFlag, '--config');
assert.equal(process.env.CLOUDFLARE_D1_DATABASE_ID, undefined);
const config = JSON.parse(await readFile(configPath, 'utf8'));
const observed = mode === 'generated-observability';
const generated = mode === 'generated' || observed;
assert.equal(config.vars.RELEASE_SHA, commit);
assert.equal(config.main, generated ? 'src/entry.ts' : 'src/index.ts');
if (generated) {
  assert.equal(config.vars.MAIL_SEND_ENABLED, 'off');
  assert.match(config.vars.MAIL_SEND_CONFIG_SHA256, /^[a-f0-9]{64}$/);
  const services = [{ binding: 'ALERTS', service: 'velmora-alerts', entrypoint: 'MailAlerts' }];
  if (observed) {
    services.push({ binding: 'MAIL_OBSERVABILITY', service: 'mail-observability', entrypoint: 'MailObservability' });
  }
  assert.deepEqual(config.services, services);
  assert.deepEqual(config.version_metadata, observed ? { binding: 'MAIL_VERSION' } : undefined);
  assert.deepEqual(config.observability, {
    enabled: false, issues: { enabled: true }, logs: { enabled: false }, traces: { enabled: false },
  });
}
assert.deepEqual(config.send_email, mode === 'empty' || generated
  ? undefined : [{ name: 'EMAIL', allowed_sender_addresses: [quotedAddress] }]);
if (mode === 'failure') process.exit(1);
await writeFile(process.env.WRANGLER_OUTPUT_FILE_PATH!, `${JSON.stringify({
  type: 'deploy', version: 1, worker_name: 'mail-send', version_id: version,
})}\n`);
