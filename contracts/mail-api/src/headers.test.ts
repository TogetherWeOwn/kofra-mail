import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasHeaderControl, indexedAttachmentName, isSafeMessageId, LIMITS, MESSAGE_ID_MAX, shortenedAttachmentName, threadingHeaders } from './index.ts';

const id = (n: number, bytes = 20) => {
  const tail = `.${n}@example.net>`;
  return `<${'x'.repeat(bytes - 1 - tail.length)}${tail}`;
};

test('header text refuses CR, LF and other controls but allows tab', () => {
  for (const text of ['a\rb', 'a\nb', 'a\u0000b', 'a\u007fb', 'a\u0085b']) assert.ok(hasHeaderControl(text), JSON.stringify(text));
  for (const text of ['plain', 'tab\tseparated', 'é and 日本']) assert.ok(!hasHeaderControl(text), text);
});

test('threading headers keep the first id and the last 10 when they fit', () => {
  assert.deepEqual(threadingHeaders([], LIMITS), {});
  assert.deepEqual(threadingHeaders([id(1)], LIMITS), { inReplyTo: id(1), references: id(1) });
  const chain = Array.from({ length: 15 }, (_, i) => id(i + 1));
  const { inReplyTo, references } = threadingHeaders(chain, LIMITS);
  assert.equal(inReplyTo, id(15));
  assert.deepEqual(references?.split(' '), [chain[0], ...chain.slice(-10)]);
});

test('threading headers trim References by bytes, newest ids first', () => {
  const limits = { headerValueBytes: 100 };
  const chain = Array.from({ length: 6 }, (_, i) => id(i + 1, 30));
  assert.deepEqual(threadingHeaders(chain, limits).references?.split(' '), [chain[0], chain[4], chain[5]]);
});

test('an id longer than the header limit is never sent', () => {
  const limits = { headerValueBytes: 50 };
  const huge = id(9, 60);
  assert.deepEqual(threadingHeaders([id(1), huge], limits), { references: id(1) });
  assert.deepEqual(threadingHeaders([huge, id(2)], limits), { inReplyTo: id(2), references: id(2) });
  assert.deepEqual(threadingHeaders([id(1, 30), id(2, 30)], limits), { inReplyTo: id(2, 30), references: id(2, 30) });
});

test('threading headers drop ids that are not safe to repeat in a header', () => {
  const unsafe = ['<a@example.net>\rBcc: victim@example.org', '<a@example.net>\nX: 1', '<a\u0000@example.net>', '<a b@example.net>', '<é@example.net>', 'a@example.net', '<a<b@example.net>'];
  for (const value of unsafe) assert.ok(!isSafeMessageId(value), JSON.stringify(value));
  assert.ok(isSafeMessageId('<a.b+c@example.net>'));
  assert.deepEqual(threadingHeaders([id(1), ...unsafe, id(2)], LIMITS), { inReplyTo: id(2), references: `${id(1)} ${id(2)}` });
  assert.deepEqual(threadingHeaders([id(1), unsafe[0]], LIMITS), { references: id(1) });
  assert.deepEqual(threadingHeaders([unsafe[0]], LIMITS), {});
});

test('an id too long for one header line is never repeated', () => {
  assert.ok(isSafeMessageId(id(1, MESSAGE_ID_MAX)));
  assert.ok(!isSafeMessageId(id(1, MESSAGE_ID_MAX + 1)));
  assert.ok(`In-Reply-To: ${id(1, MESSAGE_ID_MAX)}`.length <= 998);
});

test('third-party attachment names lose controls and path separators', () => {
  assert.equal(indexedAttachmentName('a\r\nb/c\\d.txt'), 'abcd.txt');
  assert.equal(indexedAttachmentName('\u0000'), 'attachment');
  assert.equal(indexedAttachmentName('invoice\u202efdp.exe'), 'invoicefdp.exe');
  assert.equal(indexedAttachmentName('a\u2066b\u2069\u200fc'), 'abc');
  assert.equal(indexedAttachmentName('d\u061ce'), 'de');
  assert.ok(Buffer.byteLength(indexedAttachmentName('é'.repeat(300))) <= 255);
  assert.equal(indexedAttachmentName('é'.repeat(300)), 'é'.repeat(127));
  const started = performance.now();
  assert.equal(Buffer.byteLength(indexedAttachmentName('x'.repeat(1 << 20))), 255);
  assert.ok(performance.now() - started < 1000, 'trimming is linear');
});

test('a received attachment name that is too long keeps its extension', () => {
  const report = '報告書'.repeat(40);
  assert.equal(shortenedAttachmentName(`${report}.pdf`), `${report.slice(0, 83)}.pdf`);
  assert.equal(shortenedAttachmentName(`${'x'.repeat(300)}.tar.gz`), `${'x'.repeat(252)}.gz`);
  assert.equal(shortenedAttachmentName(`${'x'.repeat(300)}.e\u202exe/`), `${'x'.repeat(251)}.exe`);
  // A dot or a space before the extension does not hide it.
  assert.equal(shortenedAttachmentName(`${'x'.repeat(300)}....pdf`), `${'x'.repeat(251)}.pdf`);
  assert.equal(shortenedAttachmentName(`${'x'.repeat(300)} .pdf`), `${'x'.repeat(251)}.pdf`);
  for (const name of [`${report}.pdf`, `${'😀'.repeat(80)}.docx`, `a${'é'.repeat(200)}.xlsx`]) {
    const short = shortenedAttachmentName(name);
    assert.ok(Buffer.byteLength(short) <= 255 && Buffer.byteLength(short) > 250);
    assert.equal(indexedAttachmentName(short), short);
  }
  // Nothing to keep: a short name, no extension, a sentence that ends in a dot or a last word that is not an extension.
  for (const name of ['a/b.pdf', 'plain.txt', '', '..', 'x'.repeat(300), `${'x'.repeat(300)}.`, `.${'x'.repeat(300)}`, `${'x'.repeat(300)}. end of it`,
    `${'x'.repeat(300)}.${'y'.repeat(17)}`]) assert.equal(shortenedAttachmentName(name), name);
  const started = performance.now();
  shortenedAttachmentName('x.'.repeat(1 << 19));
  assert.ok(performance.now() - started < 1000, 'shortening is linear');
});
