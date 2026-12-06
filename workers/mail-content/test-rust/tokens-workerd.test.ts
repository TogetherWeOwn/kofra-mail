import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { scenarios, type ScenarioResult } from '../test/token-scenarios.ts';
import { WASM } from './rust-module.ts';

// The same acceptance in workerd (the production runtime): the fixture Worker imports the wasm as a
// CompiledWasm module, the C1 scenarios pass with the flag on, the flag off never reaches the module, and
// the differential fuzzers agree inside workerd's own V8, JSON, atob and crypto.subtle.

const SCALE = Number(process.env.TOKEN_FUZZ_SCALE ?? '1');
const CHECK = Math.round(30_000 * SCALE);
const MINT = Math.round(20_000 * SCALE);

describe('content tokens with MAIL_RUST_CONTENT in workerd', () => {
  let runtime: Miniflare;
  const call = async (query: Record<string, string>) => {
    const url = new NodeURL('https://content.example/');
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return await (await runtime.dispatchFetch(url.href)).json() as Record<string, any>;
  };
  before(async () => {
    const built = await build({
      entryPoints: [fileURLToPath(new NodeURL('./tokens-fixture-worker.ts', import.meta.url))], bundle: true, write: false, format: 'esm', target: 'es2024',
      plugins: [{ name: 'wasm-module', setup: (b) => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: './riaklo_mail_content.wasm', external: true })) }],
    });
    runtime = new Miniflare({
      compatibilityDate: '2026-07-30',
      modules: [{ type: 'ESModule', path: 'worker.mjs', contents: built.outputFiles[0].text },
        { type: 'CompiledWasm', path: 'riaklo_mail_content.wasm', contents: await readFile(WASM) }],
    });
    assert.deepEqual(await call({}) as unknown, scenarios.map((scenario) => scenario.name));
  });
  after(() => runtime?.dispose());

  for (const { name } of scenarios) {
    test(`${name} (flag on)`, async () => {
      const result = await call({ run: 'scenario', name, flag: 'on' }) as ScenarioResult & { calls: number; failure: string | null };
      assert.equal(result.error, undefined);
      assert.ok(result.ok);
      assert.deepEqual(result.logs, []);
      assert.equal(result.failure, null);
    });
  }

  test('the flag off never calls the module, and on does', async () => {
    const names = scenarios.slice(0, 6).map((scenario) => scenario.name);
    for (const name of names) {
      const off = await call({ run: 'scenario', name, flag: 'off' });
      assert.ok(off.ok, name);
      assert.equal(off.calls, 0, `${name}: the flag off reached the Rust module`);
    }
    let on = 0;
    for (const name of names) {
      const result = await call({ run: 'scenario', name, flag: 'on' });
      assert.ok(result.ok, name);
      on += result.calls;
    }
    assert.ok(on > 0, 'the flag on reached the Rust module in workerd');
  });

  test('edge cases with the specified answer', async () => {
    const result = await call({ run: 'edges' });
    assert.equal(result.error, undefined);
    assert.equal(result.failure, null);
    console.log(`workerd edges: ${result.stats.cases} cases`);
  });

  for (const seed of [11, 22]) {
    test(`checkToken differential, seed ${seed}`, async () => {
      const result = await call({ run: 'check', seed: String(seed), count: String(CHECK) });
      assert.equal(result.error, undefined);
      assert.equal(result.failure, null);
      console.log(`workerd checkToken seed ${seed}: ${result.stats.cases} cases, ${result.stats.accepted} accepted`);
      assert.equal(result.stats.cases, CHECK);
    });
    test(`mint differential, seed ${seed}`, async () => {
      const result = await call({ run: 'mint', seed: String(seed), count: String(MINT) });
      assert.equal(result.error, undefined);
      assert.equal(result.failure, null);
      console.log(`workerd mint seed ${seed}: ${result.stats.cases} cases, ${result.stats.accepted} minted`);
      assert.equal(result.stats.cases, MINT);
    });
  }
});
