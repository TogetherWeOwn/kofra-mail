import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

test('workerd invokes the deployed DO surfaces and a damaged mailbox still rejects its alarm', async t => {
  const bundle = await build({
    stdin: { resolveDir: import.meta.dirname, contents: `
      import { Mailbox } from '../src/entry.ts';
      export { Mailbox, SendQuota, Sweeper } from '../src/entry.ts';
      export class Damaged extends Mailbox {
        async runAlarm(value) {
          this.ctx.storage.sql.exec('INSERT INTO lifecycle VALUES (1, ?)', value);
          try { await this.alarm(); }
          catch (error) { return { message: error.message, stack: error.stack, cause: 'cause' in error }; }
        }
      }
    ` },
    bundle: true, write: false, format: 'esm', external: ['cloudflare:workers'], loader: { '.wasm': 'empty' },
  });
  const mf = new Miniflare({
    compatibilityDate: '2025-06-01',
    modules: [{ type: 'ESModule', path: 'issues.mjs', contents: bundle.outputFiles[0].text }],
    bindings: { MAIL_BACKEND_ENABLED: 'on', MAIL_SEND_DAILY_RESET_UTC: '00:00' },
    durableObjects: Object.fromEntries(['Mailbox', 'Sweeper', 'SendQuota', 'Damaged'].map(className =>
      [className, { className, useSQLite: true }])),
  });
  t.after(() => mf.dispose());
  const stub = async name => (await mf.getDurableObjectNamespace(name)).getByName('fixture');
  assert.equal((await (await stub('Mailbox')).claimSend('w', 'm', 'send')).reason, 'disabled');
  assert.deepEqual(await (await stub('Sweeper')).confirm([]), []);
  assert.ok(await (await stub('SendQuota')).resetAt() > Date.now());
  // Inspect the error inside workerd, before the Miniflare RPC bridge rewrites it.
  const error = await (await stub('Damaged')).runAlarm('privateMarker');
  assert.equal(error.message, 'mail_stored_json_invalid');
  assert.doesNotMatch(error.stack, /privateMarker/);
  assert.equal(error.cause, false);
});
