import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { quotedAddress, version } from './directory.ts';

const [mode, command, strictFlag, configFlag, configPath] = process.argv.slice(2);
console.log(`Wrangler listed ${quotedAddress}`);
console.error(`Wrangler debug ${quotedAddress}`);
assert.equal(command, 'deploy');
assert.equal(strictFlag, '--strict');
assert.equal(configFlag, '--config');
assert.equal(process.env.CLOUDFLARE_D1_DATABASE_ID, undefined);
const config = JSON.parse(await readFile(configPath, 'utf8'));
assert.equal(config.main, mode === 'generated' ? 'src/entry.ts' : 'src/index.ts');
if (mode === 'generated') {
  assert.equal(config.vars.MAIL_SEND_ENABLED, 'off');
  assert.deepEqual(config.services, [{ binding: 'ALERTS', service: 'velmora-alerts', entrypoint: 'MailAlerts' }]);
}
assert.deepEqual(config.send_email, mode === 'empty' || mode === 'generated'
  ? undefined : [{ name: 'EMAIL', allowed_sender_addresses: [quotedAddress] }]);
if (mode === 'failure') process.exit(1);
await writeFile(process.env.WRANGLER_OUTPUT_FILE_PATH!, `${JSON.stringify({
  type: 'deploy', version: 1, worker_name: 'mail-send', version_id: version,
})}\n`);
