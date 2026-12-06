import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

// The Worker with the real wasm module import, in workerd: the outbound MIME builders never call
// Rust unless MAIL_RUST_SEND_MIME is exactly 'on', and build the same message either way.

const WASM = fileURLToPath(new NodeURL('../src/rust/riaklo_mail_parse.wasm', import.meta.url));

test('the Worker runs the Rust outbound MIME only with MAIL_RUST_SEND_MIME on, and builds identically', async () => {
  const compiled = await build({
    entryPoints: [fileURLToPath(new NodeURL('./fixtures/send-worker.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'browser',
    external: ['cloudflare:workers'],
    plugins: [{ name: 'wasm-module', setup: b => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: './riaklo_mail_parse.wasm', external: true })) }],
  });
  const attachment = new Uint8Array(300_000).map((_, i) => (i * 31 + 7) & 255);
  const run = async (flag: string | undefined) => {
    const mf = new Miniflare({
      compatibilityDate: '2026-06-25',
      modules: [{ type: 'ESModule', path: 'worker.mjs', contents: compiled.outputFiles[0].text },
        { type: 'CompiledWasm', path: 'riaklo_mail_parse.wasm', contents: await readFile(WASM) }],
      bindings: flag === undefined ? {} : { MAIL_RUST_SEND_MIME: flag },
    });
    try {
      const response = await mf.dispatchFetch('http://example.test/', { method: 'POST', body: attachment });
      assert.equal(response.status, 200);
      return await response.json() as { out: unknown; calls: number; failure: string | null };
    } finally { await mf.dispose(); }
  };
  const off = await run(undefined);
  for (const flag of ['off', 'ON', 'true', '']) assert.equal((await run(flag)).calls, 0, `flag ${JSON.stringify(flag)}`);
  const on = await run('on');
  assert.equal(off.calls, 0);
  assert.ok(on.calls > 0, `the flag on reached the Rust module in workerd (failure: ${String(on.failure)})`);
  assert.equal(on.failure, null);
  assert.deepEqual(on.out, off.out);
  assert.equal((off.out as { v2: { length: number } }).v2.length > 400_000, true);
});
