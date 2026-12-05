import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../src/bytes.ts';
import { parseMail } from '../src/parse-mail.ts';
import { enableRustMime, installRustMime, rustStats } from '../src/rust-mime.ts';
import { installDigestStream } from '../test/fixtures/digest-stream.ts';
import { corpusMessage } from '../test/fixtures/mail-corpus.ts';
import { loadModule } from './rust-module.ts';

// parseMail with MAIL_RUST_PARSE on must return what it returns with the flag off, for every message,
// and with the flag off the Rust module must never be called.

installDigestStream();
const enc = new TextEncoder();
const bytesOf = (text: string) => new Uint8Array(enc.encode(text));
const keyOf = async (raw: Uint8Array<ArrayBuffer>) => `raw/${await sha256(raw)}/01KBN8ZJ7G0000000000000000`;
const outcome = async (raw: Uint8Array<ArrayBuffer>, key: string) => {
  try {
    const { attachments, ...rest } = await parseMail(raw, key, true);
    return { rest, rows: attachments.map(({ external, ...row }) => ({ ...row, stored: external !== null })) };
  } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
};

// An HTML part with no plain text of its own, in a message that has plain text elsewhere, gets its text from htmlToText.
const html = (body: string) => bytesOf('From: Sender <sender@example.test>\r\nTo: rcpt@example.test\r\nSubject: Html only\r\nMessage-ID: <h@example.test>\r\nMIME-Version: 1.0\r\n' +
  `Content-Type: multipart/mixed; boundary=b0\r\n\r\n--b0\r\nContent-Type: text/plain\r\n\r\nplain part\r\n--b0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${body}\r\n--b0\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="a.bin"\r\n\r\nxyz\r\n--b0--\r\n`);

test('parseMail gives the same result with the flag on and off, and never calls Rust with it off', async t => {
  installRustMime(await loadModule());
  const messages = [
    html('<!DOCTYPE html><html><head><title>T</title></head><body><p>Hello <b>there</b> &amp; <a href="https://e.test/a">link</a></p><ul><li> one</li></ul><hr><script>x</script></body></html>'),
    html('<<b>hr> <hr> &#x1F600; &#X41; &nbsp;&copy; <a href=x>y</a>'),
    html(''),
    ...Array.from({ length: 200 }, (_, seed) => corpusMessage(seed)),
  ];
  let usedRust = 0;
  for (const [i, raw] of messages.entries()) {
    const key = await keyOf(raw);
    enableRustMime('off');
    const before = rustStats.calls;
    const off = await outcome(raw, key);
    assert.equal(rustStats.calls, before, `message ${i}: Rust called with the flag off`);
    for (const flag of ['on', undefined, 'ON', '1', 'true']) {
      enableRustMime(flag);
      const calls = rustStats.calls;
      const result = await outcome(raw, key);
      assert.deepEqual(result, off, `message ${i}: flag ${String(flag)}`);
      if (flag !== 'on') assert.equal(rustStats.calls, calls, `message ${i}: only exactly 'on' enables Rust`);
      else if (rustStats.calls > calls) usedRust++;
    }
  }
  t.diagnostic(`${messages.length} messages, ${usedRust} converted HTML in Rust`);
  assert.ok(usedRust >= 20, `${usedRust} messages reached the Rust path`);
  enableRustMime('off');
});

test('a part over the size cap stays on the TypeScript path with the flag on', async () => {
  installRustMime(await loadModule());
  enableRustMime('on');
  const raw = html(`<p>${'word '.repeat(300_000)}</p>`);
  const key = await keyOf(raw);
  const calls = rustStats.calls;
  const on = await outcome(raw, key);
  enableRustMime('off');
  assert.deepEqual(on, await outcome(raw, key));
  assert.equal(rustStats.calls, calls);
});

// A hand-assembled module with the Rust ABI whose conversion always traps, standing in for a panic
// (panic = abort) or memory that cannot grow. The message must still parse, through the TypeScript.
function trappingModule(): WebAssembly.Module {
  const str = (name: string) => [name.length, ...[...name].map(c => c.charCodeAt(0))];
  const section = (id: number, body: number[]) => [id, body.length, ...body];
  const funcBody = (...code: number[]) => [code.length + 2, 0, ...code, 0x0b];
  const exports = [['memory', 2, 0], ['rmp_abi_version', 0, 0], ['rmp_alloc', 0, 1], ['rmp_free', 0, 2], ['rmp_html_to_text', 0, 3], ['rmp_result_ptr', 0, 4], ['rmp_result_len', 0, 5], ['rmp_release', 0, 6]] as const;
  const bytes = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, [4, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 0, 0x60, 0, 0]),
    ...section(3, [7, 0, 1, 2, 2, 0, 0, 3]),
    ...section(5, [1, 0, 1]),
    ...section(7, [exports.length, ...exports.flatMap(([name, kind, index]) => [...str(name), kind, index])]),
    ...section(10, [7, ...funcBody(0x41, 1), ...funcBody(0x41, 0), ...funcBody(0x01), ...funcBody(0x00), ...funcBody(0x41, 0), ...funcBody(0x41, 0), ...funcBody(0x01)]),
  ];
  const Module = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module;
  return new Module(new Uint8Array(bytes));
}

test('a trap in the Rust module falls back to the TypeScript path and the module is not used again', async () => {
  installRustMime(trappingModule());
  const raw = html('<p>Hello <b>there</b> &amp; <a href="https://e.test/a">link</a></p>');
  const key = await keyOf(raw);
  enableRustMime('off');
  const off = await outcome(raw, key);
  enableRustMime('on');
  const calls = rustStats.calls;
  assert.deepEqual(await outcome(raw, key), off);
  assert.equal(rustStats.failure, 'trap');
  assert.equal(rustStats.calls, calls);
  rustStats.failure = undefined;
  assert.deepEqual(await outcome(raw, key), off);
  assert.equal(rustStats.failure, undefined, 'a trapped module is not instantiated again');
  enableRustMime('off');
});
