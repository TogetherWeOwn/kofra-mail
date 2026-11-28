import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../../mail-backend/src/bytes.ts';
import { installDigestStream } from '../../mail-backend/test/fixtures/digest-stream.ts';
import { proveAttachment, verifiedAttachmentStream } from '../src/object-reader.ts';

// Workers have crypto.DigestStream; Node does not.
installDigestStream();

// A part held whole, read in 64 KiB blocks as the viewer reads a decoded part.
const part = (bytes: Uint8Array<ArrayBuffer>) => ({
  size: bytes.byteLength,
  head: (n: number) => bytes.slice(0, n),
  *blocks() { for (let at = 0; at < bytes.byteLength; at += 65_536) yield bytes.slice(at, at + 65_536); },
});

function source(bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    type: 'bytes',
    start(controller) { controller.enqueue(bytes.slice()); controller.close(); },
  });
}

test('attachment verification emits a clean control, but never emits a corrupted block', async () => {
  const clean = new Uint8Array(256 * 1024).fill(65);
  const digest = await sha256(clean);
  const proof = await proveAttachment(`att/${digest}/01Z00000000000000000000000`, part(clean));
  const verified = new Response(verifiedAttachmentStream(source(clean), proof));
  assert.equal(await sha256(new Uint8Array(await verified.arrayBuffer())), digest);

  const corrupt = clean.slice();
  corrupt[64 * 1024]++;
  const reader = verifiedAttachmentStream(source(corrupt), proof).getReader();
  try {
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(first.value?.length, 64 * 1024);
    assert.equal(await sha256(new Uint8Array(first.value!)), await sha256(clean.subarray(0, 64 * 1024)));
    await assert.rejects(reader.read(), /attachment bytes mismatch/);
  } finally { await reader.cancel().catch(() => {}); }
});
