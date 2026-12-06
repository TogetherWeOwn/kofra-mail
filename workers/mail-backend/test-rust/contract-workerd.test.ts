import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { before, test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

// The Worker with the real wasm module import, in workerd: only MAIL_RUST_CONTRACT=on reaches the Rust
// module, and every run answers the same fixed battery identically. A missing, stale or trapping module
// falls back to the TypeScript.

const WASM = fileURLToPath(new NodeURL('../src/rust/riaklo_mail_parse.wasm', import.meta.url));

type Answer = { result: unknown; calls: number; failure: string | null };
let script: string;
let wasm: Buffer;

before(async () => {
  const compiled = await build({
    entryPoints: [fileURLToPath(new NodeURL('./fixtures/contract-worker.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'browser',
    external: ['cloudflare:workers'],
    plugins: [{ name: 'wasm-module', setup: b => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: './riaklo_mail_parse.wasm', external: true })) }],
  });
  script = compiled.outputFiles[0].text;
  wasm = await readFile(WASM);
});

async function run(bindings: Record<string, string>, module: Uint8Array = wasm, path = '/', body?: string): Promise<Answer> {
  const mf = new Miniflare({
    compatibilityDate: '2026-06-25',
    modules: [{ type: 'ESModule', path: 'worker.mjs', contents: script }, { type: 'CompiledWasm', path: 'riaklo_mail_parse.wasm', contents: module }],
    bindings,
  });
  try {
    const response = await mf.dispatchFetch(`http://example.test${path}`, { method: 'POST', body });
    assert.equal(response.status, 200);
    return await response.json() as Answer;
  } finally { await mf.dispose(); }
}

test('the Worker runs the Rust module only with MAIL_RUST_CONTRACT exactly on, and answers identically', async () => {
  const baseline = await run({});
  assert.equal(baseline.calls, 0);
  assert.equal(baseline.failure, null);
  const spot = baseline.result as { auth: string[]; keys: Array<{ kind: string } | null>; hosts: boolean[] };
  assert.deepEqual(spot.auth.slice(0, 3), ['pass', 'unaligned', 'fail']);
  assert.equal(spot.keys[0]?.kind, 'raw');
  assert.equal(spot.hosts.at(-1), false);
  for (const flag of ['off', 'ON', 'On', 'true', '1', '', ' on']) {
    const off = await run({ MAIL_RUST_CONTRACT: flag });
    assert.equal(off.calls, 0, `flag ${JSON.stringify(flag)} must not reach Rust`);
    assert.equal(off.failure, null);
    assert.deepEqual(off.result, baseline.result);
  }
  const on = await run({ MAIL_RUST_CONTRACT: 'on' });
  assert.ok(on.calls > 40, `the flag on reached the Rust module in workerd (calls ${on.calls}, failure ${String(on.failure)})`);
  assert.equal(on.failure, null);
  assert.deepEqual(on.result, baseline.result);
});

test('with the flag on and no compiled module the TypeScript answers, identically', async () => {
  const baseline = await run({});
  const none = await run({ MAIL_RUST_CONTRACT: 'on', CONTRACT_MODULE: 'none' });
  assert.equal(none.calls, 0);
  assert.equal(none.failure, 'no-module');
  assert.deepEqual(none.result, baseline.result);
});

// A wasm module written by hand: the exports of the parse ABI up to slice 1, and optionally the slice 3 ones.
const leb = (n: number) => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
const text = (s: string) => [...leb(s.length), ...Buffer.from(s)];
const I32 = 0x7f;
const TYPES: Record<string, number[]> = { v_i: [0x60, 0, 1, I32], i_i: [0x60, 1, I32, 1, I32], ii_v: [0x60, 2, I32, I32, 0], v_v: [0x60, 0, 0], ii_i: [0x60, 2, I32, I32, 1, I32], iiiii_i: [0x60, 5, I32, I32, I32, I32, I32, 1, I32] };
const TYPE_ORDER = Object.keys(TYPES);
const base = (traps: boolean): Array<[string, string, number[]]> => [
  ['rmp_abi_version', 'v_i', [0x41, 2]], ['rmp_alloc', 'i_i', [0x41, 0]], ['rmp_free', 'ii_v', []], ['rmp_result_ptr', 'v_i', [0x41, 0]], ['rmp_result_len', 'v_i', [0x41, 0]], ['rmp_release', 'v_v', []],
  ...(traps ? [['rmp_auth_verdict', 'iiiii_i', [0x00]], ['rmp_parse_object_key', 'ii_i', [0x00]], ['rmp_is_object_digest', 'ii_i', [0x00]], ['rmp_is_link_host', 'ii_i', [0x00]],
    ['rmp_is_link_file_name', 'ii_i', [0x00]], ['rmp_is_link_upload_id', 'ii_i', [0x00]]] as Array<[string, string, number[]]> : []),
];
function handWritten(funcs: Array<[string, string, number[]]>): Uint8Array {
  const types = section(1, [...leb(TYPE_ORDER.length), ...TYPE_ORDER.flatMap(t => TYPES[t])]);
  const functions = section(3, [...leb(funcs.length), ...funcs.flatMap(([, t]) => leb(TYPE_ORDER.indexOf(t)))]);
  const memory = section(5, [1, 0, 1]);
  const exports = section(7, [...leb(funcs.length + 1), ...text('memory'), 2, 0, ...funcs.flatMap(([name], i) => [...text(name), 0, ...leb(i)])]);
  const code = section(10, [...leb(funcs.length), ...funcs.flatMap(([, , body]) => { const b = [0, ...body, 0x0b]; return [...leb(b.length), ...b]; })]);
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...functions, ...memory, ...exports, ...code]);
}

test('a module that lacks a required export falls back with failure abi', async () => {
  const baseline = await run({});
  const stale = await run({ MAIL_RUST_CONTRACT: 'on' }, handWritten(base(false)));
  assert.equal(stale.calls, 0);
  assert.equal(stale.failure, 'abi');
  assert.deepEqual(stale.result, baseline.result);
});

test('a module that traps is retired and the TypeScript answers, identically', async () => {
  const baseline = await run({});
  const trapping = await run({ MAIL_RUST_CONTRACT: 'on' }, handWritten(base(true)));
  assert.equal(trapping.calls, 0);
  assert.equal(trapping.failure, 'trap');
  assert.deepEqual(trapping.result, baseline.result);
});

// The code points whose lower-casing the Rust module leaves to the TypeScript (auth_verdict.rs): exactly the
// ones where workerd (Unicode 16 data) and Rust (Unicode 17) differ. Any other difference fails this test.
const UNSUPPORTED = [[0x295, 0x295], [0xa7ce, 0xa7cf], [0xa7d2, 0xa7d2], [0xa7d4, 0xa7d4], [0x16ea0, 0x16eb8], [0x16ebb, 0x16ed3]];

test('workerd lower-cases every code point as the Rust module does, except the reported unsupported set', { timeout: 600_000 }, async () => {
  const table: Array<[number, string]> = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const s = String.fromCodePoint(cp);
    if (s.toLowerCase() !== s) table.push([cp, s.toLowerCase()]);
  }
  const answer = await run({}, wasm, '/lowercase', JSON.stringify(table)) as unknown as { mismatches: string[]; declined: number[]; cases: number; calls: number; failure: string | null };
  console.log(`workerd lowercase probe: ${answer.cases} cases, ${answer.calls} answered by Rust, ${answer.cases - answer.calls} left to the TypeScript`);
  assert.equal(answer.failure, null);
  assert.ok(answer.calls > 6_000_000);
  assert.deepEqual(answer.mismatches, []);
  const reported = new Set(UNSUPPORTED.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)));
  // The cases that Rust left to the TypeScript involve the reported set, and nothing else.
  assert.deepEqual(new Set(answer.declined), reported);
});
