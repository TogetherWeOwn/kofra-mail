import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Parser } from 'htmlparser2';
import { ChunkedHtmlParser } from '../src/html-chunks.ts';
import { rng } from './fixtures/mail-corpus.ts';

// The chunked parser reports what the stock parser reports for the whole
// string: tag names, closing tags, text, and the parts of attribute values its
// readers use (src from its first non-whitespace character, all of srcset).
const use = (name: string) => name === 'src' ? 'start' as const : name === 'srcset' ? 'all' as const : 'none' as const;
function events(make: (cbs: ConstructorParameters<typeof Parser>[0]) => { write(chunk: string): void; end(): void }, chunks: string[]) {
  const out: string[] = [];
  let text = '';
  const flush = () => { if (text) out.push(`text:${text}`); text = ''; };
  const parser = make({
    onopentag(name, attrs) {
      flush();
      out.push(`open:${name}:${JSON.stringify([(attrs.src ?? '').trimStart().slice(0, 16), attrs.srcset ?? null, 'src' in attrs])}`);
    },
    onclosetag(name) { flush(); out.push(`close:${name}`); },
    ontext(value) { text += value; },
  });
  for (const chunk of chunks) parser.write(chunk);
  parser.end();
  flush();
  return out;
}

test('the chunked parser reports the events of the stock parser on the whole string', () => {
  const atoms = ['<p>', '</p>', 'text ', '&amp;', '&#x20;', '&nbsp', '<!--', '-->', '--!>', '<!---->', '<!-->', '<![CDATA[', ']]>', '<!x>', '<?pi?>',
    '<!DOCTYPE html>', '<svg>', '</svg>', '<img src="', ' \t', 'http://e.test/i.png', 'data:image/png;base64,AAAA', '">', '<img srcset="',
    'a.png 1x, https://e.test/b.png 2x', '<source src=', 'x', '>', '<script>', '</script>', '<style>', '</style>', '<b title="', "'", '"', '<', '>', 'é', '😀'];
  const r = rng(91);
  const int = (n: number) => Math.floor(r() * n);
  for (let n = 0; n < 3000; n++) {
    let html = '';
    for (let i = 0, length = 1 + int(60); i < length; i++) html += atoms[int(atoms.length)];
    const chunks: string[] = [];
    for (let at = 0; at < html.length;) {
      let end = Math.min(html.length, at + 1 + int(40));
      if (end < html.length && /[\ud800-\udbff]/.test(html[end - 1])) end++;
      chunks.push(html.slice(at, end));
      at = end;
    }
    const stock = events(cbs => new Parser(cbs, { decodeEntities: true }), [html]);
    assert.deepEqual(events(cbs => new ChunkedHtmlParser(cbs!, use), chunks), stock, JSON.stringify(chunks));
  }
});

test('the chunked parser holds neither a long comment nor a long attribute value', () => {
  const chunk = 'x'.repeat(64 * 1024);
  const buffered = (parser: unknown) => (parser as { buffers: string[] }).buffers.reduce((size, buffer) => size + buffer.length, 0);
  for (const [open, close] of [['<!--', '-->'], ['<img src="data:image/png;base64,', '"><p>after</p>']] as const) {
    const parser = new ChunkedHtmlParser({}, use);
    parser.write(`<p>before</p>${open}`);
    for (let i = 0; i < 64; i++) parser.write(chunk);
    assert.ok(buffered(parser) <= 2 * chunk.length, `${open}: ${buffered(parser)} characters held`);
    assert.ok((parser as unknown as { attribvalue: string }).attribvalue.length <= 16);
    parser.write(close);
    parser.end();
  }
});
