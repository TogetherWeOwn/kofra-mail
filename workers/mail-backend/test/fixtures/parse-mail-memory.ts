// Run from workers/mail-backend: node --expose-gc test/fixtures/parse-mail-memory.ts <case> [--view] [--report-only]
// Cases: see parse-mail-memory-cases.ts. --report-only prints the peak without the 64 MiB assertion.
// Without --view it measures the index path (inbound mail and the sent copy);
// with --view, the message-viewing path in mail-content: the parse, then each
// attachment's bytes in turn, as a download reads them.
import assert from 'node:assert/strict';
import { MAX_RAW_BYTES, sha256 } from '../../src/bytes.ts';
import { installDigestStream } from './digest-stream.ts';
import { attachmentsMessage, CASES } from './parse-mail-memory-cases.ts';
// A namespace import, so this also runs against a parser without the part functions.
import * as parser from '../../src/parse-mail.ts';
import { MailParseRefused, viewMime } from '../../src/bounded-mime.ts';
import { probe } from '../../src/html-to-text.ts';
import { admitView, EXTERNAL_PART_BYTES, htmlInput, proveAttachment } from '../../../mail-content/src/object-reader.ts';
import { boundedPlainText, maxBodyHtmlBytes } from '../../../mail-content/src/sanitise.ts';

assert.ok(globalThis.gc, 'run with --expose-gc');
installDigestStream();
const MiB = 1024 ** 2;
const kind = process.argv[2];
const reportOnly = process.argv.includes('--report-only');
const view = process.argv.includes('--view');

// Only the encoded message stays reachable; its source string is dropped.
const encode = (source: string) => new Uint8Array(new TextEncoder().encode(source));
const width = /^base64-width-(\d+)$/.exec(kind ?? '');
assert.ok(!width || (Number.isSafeInteger(Number(width[1])) && Number(width[1]) > 0), 'base64 width must be a positive integer');
// concurrent-N: N messages of 25/N MiB, each with HTML that htmlToText converts
// at the largest size its own working set allows, viewed at once.
const concurrent = /^concurrent-([2-9])$/.exec(kind ?? '');
assert.ok(!concurrent || view, 'concurrent cases measure the viewing path');
// Each concurrent message is built only once its flight is admitted, as
// mail-content reads a raw message only then.
const concurrentSize = concurrent ? Math.floor(MAX_RAW_BYTES / Number(concurrent[1])) : 0;
const buildConcurrent = () => encode(CASES['html-beside-plain'](concurrentSize));
let raws: Array<Uint8Array<ArrayBuffer>> | null = concurrent
  ? Array.from({ length: Number(concurrent[1]) }, () => new Uint8Array(0))
  : [width ? encode(attachmentsMessage(1, Number(width[1]))) : CASES[kind] ? encode(CASES[kind]()) : assert.fail(`unknown case ${kind}`)];
for (const message of raws) assert.ok(message.byteLength <= MAX_RAW_BYTES, `fixture too large: ${message.byteLength}`);
let raw: Uint8Array<ArrayBuffer> | null = raws[0];
const rawBytes = concurrent ? concurrentSize * raws.length : raws[0].byteLength;
const rawKey = `raw/${await sha256(raw)}/01KBN8ZJ7G0000000000000000`;

// External already includes ArrayBuffers. Print the components and the literal
// sum too, but count backing stores only once for the memory gate.
const used = (sample: NodeJS.MemoryUsage) => sample.heapUsed + sample.external;
const sum = (sample: NodeJS.MemoryUsage) => used(sample) + sample.arrayBuffers;
const mib = (bytes: number) => Number((bytes / MiB).toFixed(2));
const gc = globalThis.gc;
for (let i = 0; i < 3; i++) gc();
const baseline = process.memoryUsage();
let peak = baseline;
let sumPeak = sum(baseline);
let samples = 0;
// Two full collections: after one, the backing stores of buffers that just
// died (such as streamed 64 KiB blocks) can still count as external memory.
// Building a concurrent case's message is not part of the measured path (in
// mail-content the raw bytes are read into one buffer after admission).
let building = false;
const sample = () => {
  if (building) return;
  gc();
  gc();
  samples++;
  const current = process.memoryUsage();
  if (used(current) > used(peak)) peak = current;
  sumPeak = Math.max(sumPeak, sum(current));
};
// Inside htmlToText's steps too: a step's output is collected before any later sample.
probe.sample = sample;

// The parser does not yield to timers, so sample at the allocation points a
// MIME parser can use for a large part: Blob assembly and reads, large text
// decoding and encoding, copies into large buffers and digests.
const restore: Array<() => void> = [];
function wrap<T extends object, K extends keyof T>(target: T, key: K, wrapper: (original: T[K]) => T[K]) {
  const original = target[key];
  target[key] = wrapper(original);
  restore.push(() => { target[key] = original; });
}
const large = (value: unknown) => ArrayBuffer.isView(value) ? value.byteLength >= 64 * 1024
  : value instanceof ArrayBuffer ? value.byteLength >= 64 * 1024 : typeof value === 'string' && value.length >= 64 * 1024;
const globals = globalThis as unknown as { Blob: typeof Blob };
const OriginalBlob = globals.Blob;
wrap(globals, 'Blob', () => class extends OriginalBlob {
  constructor(...args: ConstructorParameters<typeof Blob>) { super(...args); sample(); }
  async arrayBuffer() { sample(); const value = await super.arrayBuffer(); sample(); return value; }
} as typeof Blob);
// PostalMime decodes every line, so this also samples along the parse.
let decodes = 0;
wrap(TextDecoder.prototype, 'decode', decode => function (this: TextDecoder, input, options) {
  const value = decode.call(this, input, options);
  if (large(input) || ++decodes % 16_384 === 0) sample();
  return value;
});
// The decoders collect a line's decoded chunks in an array that is then
// drained; the drain iterates it while every chunk is still alive.
wrap(Array.prototype, Symbol.iterator, values => function (this: unknown[]) {
  if (this.length >= 1024) sample();
  return values.call(this);
});
wrap(TextEncoder.prototype, 'encode', encode => function (this: TextEncoder, input) {
  const value = encode.call(this, input);
  if (large(input)) sample();
  return value;
});
wrap(Uint8Array.prototype, 'set', set => function (this: Uint8Array, array, offset) {
  set.call(this, array, offset);
  if (this.byteLength >= MiB) sample();
});
wrap(crypto.subtle, 'digest', digest => async function (this: SubtleCrypto, algorithm, data) {
  sample();
  const value = await digest.call(this, algorithm, data);
  sample();
  return value;
});
// Whole-string text work (PostalMime's textToHtml, htmlToText, joins and the
// calendar rewrite) builds each result while its input is alive: sample after
// each large replace, split and join, while both are still reachable.
const strings = String.prototype as unknown as Record<'replace' | 'replaceAll' | 'split', (...args: unknown[]) => unknown>;
for (const key of ['replace', 'replaceAll', 'split'] as const) {
  wrap(strings, key, original => function (this: string, ...args: unknown[]) {
    const value = original.apply(this, args);
    if (this.length >= 64 * 1024) sample();
    return value;
  });
}
wrap(Array.prototype, 'join', join => function (this: unknown[], separator?: string) {
  const value = join.call(this, separator);
  if (value.length >= 64 * 1024) sample();
  return value;
});

const start = performance.now();
let indexed = 0;
let stored = 0;
// Stored attachments decoded again from the raw message (digest and stream).
let replayed = 0;
// The viewing path: attachments whose bytes were read, and refusals by reason.
let viewed = 0;
const refused: string[] = [];
const refusal = (error: unknown) => {
  if (!(error instanceof MailParseRefused)) throw error;
  refused.push(error.reason);
  return null;
};
// The viewing path as mail-content runs it: the raw message and its text pool
// reserved from the isolate's working set, the parse, the body page, and each
// part as a download reads it; then the reservation is released.
async function viewOnce(prebuilt: Uint8Array<ArrayBuffer>) {
  const size = concurrent ? concurrentSize : prebuilt.byteLength;
  const { textPool, claim } = await admitView(size, new AbortController().signal, 600_000);
  const release = claim();
  try {
    let message = prebuilt;
    if (concurrent) {
      building = true;
      try { message = buildConcurrent(); } finally { building = false; }
      assert.ok(Math.abs(message.byteLength - size) < 64 * 1024, `concurrent message ${message.byteLength}`);
    }
    const mime = await viewMime(message, { textPool }).catch(refusal);
    sample();
    if (mime) {
      // The body page: the plain text up to the page limit, and the HTML read
      // through once as the sanitiser reads it (its output is capped at the same limit).
      if (mime.parsed.text) boundedPlainText(mime.text.whole ?? mime.text.chunks(), maxBodyHtmlBytes);
      sample();
      const html = mime.parsed.html ? htmlInput(mime.html) : '';
      if (typeof html !== 'string') {
        const reader = html.getReader();
        let size = 0;
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          size += chunk.value.byteLength;
          if (size % (4 * MiB) < chunk.value.byteLength) sample();
        }
      }
      sample();
      // Each part as a download reads it: small ones whole, larger ones as a block proof.
      for (const part of mime.parts) {
        if (part.size < EXTERNAL_PART_BYTES) part.head(part.size);
        else {
          const stream = new crypto.DigestStream('SHA-256');
          const writer = stream.getWriter();
          for (const block of part.blocks()) await writer.write(block);
          await writer.close();
          const digest = Array.from(new Uint8Array(await stream.digest), byte => byte.toString(16).padStart(2, '0')).join('');
          sample();
          const proof = await proveAttachment(`att/${digest}/01KBN8ZJ7G0000000000000000`, part);
          assert.equal(proof.size, part.size);
        }
        sample();
        viewed++;
      }
    }
  } finally { release(); }
}

try {
  if (view) {
    await Promise.all(raws.map(viewOnce));
  } else {
  // The inbound index path without storage: parse, then hash and stream each
  // stored attachment in turn, as holdAndStore does.
  const parsed = await parser.parseMail(raw, rawKey, true);
  sample();
  indexed = parsed.attachments.length;
  for (const { external } of parsed.attachments) {
    if (!external) continue;
    if (external instanceof Uint8Array) await sha256(external);
    else {
      const digest = await parser.partDigest(external);
      sample();
      const reader = parser.partStream(external, digest).getReader();
      let size = 0;
      for (let block = await reader.read(); !block.done; block = await reader.read()) {
        size += block.value.byteLength;
        if (size % (4 * MiB) < block.value.byteLength) sample();
      }
      assert.equal(size, external.size);
      replayed++;
    }
    stored++;
  }
  }
  sample();
} finally {
  for (const undo of restore.reverse()) undo();
}
raw = null;
raws = null;
const elapsedMs = Math.round(performance.now() - start);
console.log(JSON.stringify({ case: kind, node: process.version, rawBytes, rawMiB: mib(rawBytes), path: view ? 'view' : 'index', indexed, stored, replayed, viewed, refused, samples, elapsedMs,
  baselineMiB: mib(used(baseline)), peakMiB: mib(used(peak)), deltaMiB: mib(used(peak) - used(baseline)),
  heapUsedMiB: mib(peak.heapUsed), externalMiB: mib(peak.external), arrayBuffersMiB: mib(peak.arrayBuffers),
  literalSumPeakMiB: mib(sumPeak), maxRssMiB: mib(process.resourceUsage().maxRSS * 1024),
}));
if (!reportOnly) assert.ok(used(peak) <= 64 * MiB, `${kind} parse peak ${mib(used(peak))} MiB exceeds the 64 MiB budget`);
