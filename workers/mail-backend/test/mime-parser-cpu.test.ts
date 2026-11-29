import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HEADER_LIMITS, MAX_MIME_PARTS, MailParseRefused } from '../src/bounded-mime.ts';
import { sha256 } from '../src/bytes.ts';
import { readMailMime } from '../src/parse-mail.ts';

const encode = (mime: string) => new Uint8Array(new TextEncoder().encode(mime));
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const keyOf = async (raw: Uint8Array<ArrayBuffer>) => `raw/${await sha256(raw)}/01KBN8ZJ7G0000000000000000`;
const read = async (raw: Uint8Array<ArrayBuffer>) => readMailMime(raw, await keyOf(raw));
const multipart = (count: number, final = '--b--\r\n') => 'Content-Type: multipart/mixed; boundary=b\r\n\r\n' +
  '--b\r\n\r\n'.repeat(count) + final;
const fromChunks = (result: { chunks(): Iterable<string> }) => Array.from(result.chunks()).join('');

test('mailbox reads keep CPU and latency bounded as MIME inputs grow', async t => {
  const cases = [
    {
      name: 'header folds and sibling fields',
      sizes: [1000, 4000],
      message: (n: number) => `Subject: text${'\r\n x'.repeat(n)}\r\n${'X-Note: y\r\n'.repeat(n)}\r\nbody`,
      check: ({ parsed }: Awaited<ReturnType<typeof read>>, n: number) => {
        assert.equal(parsed.subject, 'text' + ' x'.repeat(n));
        assert.equal(parsed.headerLines.length, n + 1);
        assert.equal(parsed.headerLines[0].line, 'Subject: text' + '\n x'.repeat(n));
      },
    },
    {
      name: 'repeated recipient fields',
      sizes: [1000, 4000],
      message: (n: number) => 'To: r@example.test\r\n'.repeat(n) + '\r\nbody',
      check: ({ parsed }: Awaited<ReturnType<typeof read>>, n: number) => assert.equal(parsed.to?.length, n),
    },
    {
      name: 'multipart siblings without headers',
      sizes: [2000, 8000],
      message: multipart,
      check: ({ parsed }: Awaited<ReturnType<typeof read>>) => assert.equal(parsed.attachments.length, 0),
    },
    {
      name: 'calendar line breaks',
      // The read normalizes the attachment to measure it and again to return
      // it. Both passes must fit the budget on shared CI runners.
      sizes: [16_384, 65_536],
      message: (n: number) => 'Content-Type: text/calendar; charset=utf-8\r\n\r\nBEGIN:VCALENDAR\r\n' +
        '\r\n'.repeat(n) + 'END:VCALENDAR\r\n' + '\r\n'.repeat(n),
      check: ({ parts: [calendar] }: Awaited<ReturnType<typeof read>>, n: number) => {
        assert.equal(decode(calendar.head(calendar.size)), 'BEGIN:VCALENDAR\n' + '\n'.repeat(n) + 'END:VCALENDAR\n');
      },
    },
    {
      name: 'flowed lines with DelSp',
      sizes: [32_768, 131_072],
      message: (n: number) => 'Content-Type: text/plain; charset=utf-8; format=flowed; delsp=yes\r\n\r\n' +
        ' abc \r\n'.repeat(n) + 'end\r\n-- \r\nsignature\r\n',
      check: ({ text }: Awaited<ReturnType<typeof read>>, n: number) => {
        assert.equal(fromChunks(text), 'abc' + ' abc'.repeat(n - 1) + 'end\n-- \nsignature\n');
      },
    },
  ];
  for (const { name, sizes, message, check } of cases) {
    const samples = [];
    for (const n of sizes) {
      const raw = encode(message(n));
      const key = await keyOf(raw);
      const run = async () => check(await readMailMime(raw, key), n);
      await run();
      const cpu = process.cpuUsage();
      const start = performance.now();
      for (let i = 0; i < 3; i++) await run();
      const used = process.cpuUsage(cpu);
      samples.push({ cpu: (used.user + used.system) / 3000, wall: (performance.now() - start) / 3 });
    }
    const [small, large] = samples;
    t.diagnostic(`${name}, ${sizes.join(' → ')}: CPU ${small.cpu.toFixed(1)} → ${large.cpu.toFixed(1)} ms, wall ${small.wall.toFixed(1)} → ${large.wall.toFixed(1)} ms`);
    assert.ok(large.cpu < 1500, `${name}: ${large.cpu.toFixed(1)} ms CPU exceeds 1500 ms`);
    assert.ok(large.wall < 2500, `${name}: ${large.wall.toFixed(1)} ms elapsed exceeds 2500 ms`);
    assert.ok(large.cpu < 8 * small.cpu + 50, `${name}: ${small.cpu.toFixed(1)} → ${large.cpu.toFixed(1)} ms CPU exceeds the scaling budget`);
  }
});

test('mailbox reads enforce structure and unfolded address limits', async () => {
  const word = 'Display word '.repeat(16);
  const folded = (n: number) => Array.from({ length: n }, () => word.trimEnd()).join('\r\n ');
  const listed = `To: ${folded(8)} <reader@example.test>\r\n\r\nbody`;
  assert.equal((await read(encode(listed))).parsed.to?.[0]?.address, 'reader@example.test');

  const missingAngle = `To: ${folded(8)}\r\n\r\nbody`;
  assert.ok(word.length * 8 > HEADER_LIMITS.addressLine);
  for (const mime of [missingAngle, `To: Group: ${folded(8)};\r\n\r\nbody`]) {
    await assert.rejects(() => read(encode(mime)), (error: unknown) =>
      error instanceof MailParseRefused && error.reason === 'headers');
  }

  const atLimit = MAX_MIME_PARTS - 1; // The root counts as a node.
  await read(encode(multipart(atLimit)));
  await assert.rejects(() => read(encode(multipart(atLimit + 1))), (error: unknown) =>
    error instanceof MailParseRefused && error.reason === 'structure');
});

test('empty inline forwards at EOF count their nested root against the MIME node limit', async () => {
  const closingPart = '--b\r\nContent-Type: message/rfc822\r\n\r\n';
  // Count the outer root, the part's wrapper, and the forward's own root.
  await read(encode(multipart(MAX_MIME_PARTS - 3, closingPart)));
  await assert.rejects(() => read(encode(multipart(MAX_MIME_PARTS - 2, closingPart))), (error: unknown) =>
    error instanceof MailParseRefused && error.reason === 'structure');
});
