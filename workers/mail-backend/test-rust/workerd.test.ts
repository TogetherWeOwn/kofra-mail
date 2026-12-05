import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { sha256 } from '../src/bytes.ts';

// The Worker with the real wasm module import, in workerd: the flag off never calls Rust, the flag on
// does, and the parse result is the same.

const WASM = fileURLToPath(new NodeURL('../src/rust/riaklo_mail_parse.wasm', import.meta.url));
const enc = new TextEncoder();
const body = '<html><body><p>Hello <b>there</b> &amp; <a href="https://e.test/a">link</a> &#x1F600;</p><ul><li> one</li></ul></body></html>';
// An HTML part with no plain text of its own, in a message that has plain text elsewhere, gets its text from htmlToText.
const raw = new Uint8Array(enc.encode('From: Sender <sender@example.test>\r\nTo: rcpt@example.test\r\nSubject: Html only\r\nMessage-ID: <h@example.test>\r\nMIME-Version: 1.0\r\n' +
  `Content-Type: multipart/mixed; boundary=b0\r\n\r\n--b0\r\nContent-Type: text/plain\r\n\r\nplain part\r\n--b0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${body}\r\n--b0\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="a.bin"\r\n\r\nxyz\r\n--b0--\r\n`));

test('the Worker runs the Rust module only with MAIL_RUST_PARSE on, and parses identically', async () => {
  const compiled = await build({
    entryPoints: [fileURLToPath(new NodeURL('./fixtures/parse-worker.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'browser',
    external: ['cloudflare:workers'],
    plugins: [{ name: 'wasm-module', setup: b => b.onResolve({ filter: /\.wasm$/ }, () => ({ path: './riaklo_mail_parse.wasm', external: true })) }],
  });
  const key = `raw/${await sha256(raw)}/01KBN8ZJ7G0000000000000000`;
  const run = async (flag: string | undefined) => {
    const mf = new Miniflare({
      compatibilityDate: '2026-06-25',
      modules: [{ type: 'ESModule', path: 'worker.mjs', contents: compiled.outputFiles[0].text },
        { type: 'CompiledWasm', path: 'riaklo_mail_parse.wasm', contents: await readFile(WASM) }],
      bindings: flag === undefined ? {} : { MAIL_RUST_PARSE: flag },
    });
    try {
      const response = await mf.dispatchFetch('http://example.test/', { method: 'POST', body: raw, headers: { 'x-raw-key': key } });
      assert.equal(response.status, 200);
      return await response.json() as { rest: { text?: string }; calls: number; failure: string | null };
    } finally { await mf.dispose(); }
  };
  const off = await run(undefined);
  const explicitOff = await run('off');
  const on = await run('on');
  assert.equal(off.calls, 0);
  assert.equal(explicitOff.calls, 0);
  assert.ok(on.calls > 0, `the flag on reached the Rust module in workerd (failure: ${String(on.failure)}, text: ${JSON.stringify(on.rest.text)})`);
  const { calls: _a, failure: _c, ...offResult } = off;
  const { calls: _b, failure: _d, ...onResult } = on;
  assert.deepEqual(onResult, offResult);
});
