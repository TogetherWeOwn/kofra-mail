import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { vectors } from '../test/corpus.ts';
import { WASM } from './rust-module.ts';

// A pool of workerd instances running test-rust/fixtures/sanitise-worker.ts: each case runs in the
// TypeScript and in the Rust module in one isolate, and only disagreements come back.

export interface BatchResult {
  count: number;
  mismatched: number;
  unreached: number;
  mismatches: Array<{ index: number; why: string; input: unknown; ts: string; rust: string; at: number }>;
  calls: number;
  failure: string | null;
}

export interface Pool {
  /** Runs `count` cases of `kind` from `seed`, split over the instances; throws with the seed and the inputs on a mismatch. */
  differential(kind: string, seed: number, count: number, options?: Record<string, unknown>, from?: number): Promise<BatchResult>;
  /** One request to one instance. */
  request(path: string, init?: RequestInit, instance?: number): Promise<Response>;
  dispose(): Promise<void>;
}

const FIXTURE = fileURLToPath(new NodeURL('./fixtures/sanitise-worker.ts', import.meta.url));

export async function bundleWorker(): Promise<string> {
  const compiled = await build({
    entryPoints: [FIXTURE], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2024',
    external: ['cloudflare:workers'],
    plugins: [{ name: 'wasm-module', setup: b => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: './riaklo_mail_content.wasm', external: true })) }],
  });
  return compiled.outputFiles[0].text;
}

export async function startPool(size: number, bindings: Record<string, string> = {}): Promise<Pool> {
  const script = await bundleWorker();
  const wasm = await readFile(WASM);
  const corpus = vectors.map(vector => vector.html);
  const instances = await Promise.all(Array.from({ length: size }, async () => {
    const mf = new Miniflare({
      compatibilityDate: '2026-07-30',
      modules: [{ type: 'ESModule', path: 'worker.mjs', contents: script }, { type: 'CompiledWasm', path: 'riaklo_mail_content.wasm', contents: wasm }],
      bindings,
    });
    const response = await mf.dispatchFetch('http://example.test/corpus', { method: 'POST', body: JSON.stringify(corpus) });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    return mf;
  }));

  const request = (path: string, init?: RequestInit, instance = 0) => instances[instance].dispatchFetch(`http://example.test${path}`, init as never) as unknown as Promise<Response>;

  const differential: Pool['differential'] = async (kind, seed, count, options = {}, from = 0) => {
    const chunk = Math.max(1, Math.min(250, Math.ceil(count / size)));
    const queue: Array<{ from: number; count: number }> = [];
    for (let at = 0; at < count; at += chunk) queue.push({ from: from + at, count: Math.min(chunk, count - at) });
    const total: BatchResult = { count: 0, mismatched: 0, unreached: 0, mismatches: [], calls: 0, failure: null };
    await Promise.all(instances.map(async (_, instance) => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const response = await request('/run', { method: 'POST', body: JSON.stringify({ kind, seed, from: job.from, count: job.count, options }) }, instance);
        if (response.status !== 200) throw new Error(`worker ${kind} seed ${seed} from ${job.from}: ${response.status} ${await response.text()}`);
        const result = await response.json() as BatchResult;
        total.count += result.count;
        total.mismatched += result.mismatched;
        total.unreached += result.unreached;
        total.calls += result.calls;
        total.failure = total.failure ?? result.failure;
        for (const mismatch of result.mismatches) if (total.mismatches.length < 6) total.mismatches.push(mismatch);
      }
    }));
    console.log(`differential ${kind} seed ${seed}: ${total.count} cases, ${total.mismatched} mismatches`);
    assert.equal(total.mismatched, 0, `kind ${kind} seed ${seed} options ${JSON.stringify(options)}: ${total.mismatched} of ${total.count} differ (module failure: ${String(total.failure)}); the first, with inputs escaped:\n${JSON.stringify(total.mismatches, null, 1)}`);
    assert.equal(total.count, count);
    return total;
  };

  return { differential, request, dispose: async () => { await Promise.all(instances.map(mf => mf.dispose())); } };
}
