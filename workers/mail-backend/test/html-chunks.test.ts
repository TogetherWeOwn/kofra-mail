import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Parser } from 'htmlparser2';
import { ChunkedHtmlParser, NAME_CHARS } from '../src/html-chunks.ts';
import { bodyForIndex, bodyFromChunks } from '../src/mail-text.ts';
import { imageAttributes, remoteSrcset, srcsetReader } from '../src/parse-mail.ts';
import { rng, type Rng } from './fixtures/mail-corpus.ts';

// The chunked parser reports what the stock parser reports for the whole
// string: tag names, closing tags, text, and what hasRemoteImages reads of an
// image's attributes (src from its first non-whitespace character, whether
// remoteSrcset holds for srcset).
type Make = (cbs: ConstructorParameters<typeof Parser>[0]) => { write(chunk: string): void; end(): void };
function events(make: Make, chunks: string[], cut = (name: string) => name) {
  const out: string[] = [];
  let text = '';
  const flush = () => { if (text) out.push(`text:${text}`); text = ''; };
  const parser = make({
    onopentag(name, attrs) {
      flush();
      const image = name === 'img' || name === 'source'
        ? [name === 'img' ? (attrs.src ?? '').trimStart().slice(0, 16) : null, remoteSrcset(attrs.srcset ?? ''), name === 'img' && 'src' in attrs] : [];
      out.push(`open:${cut(name)}:${JSON.stringify(image)}:${Object.keys(attrs).map(cut).join(',')}`);
    },
    onclosetag(name) { flush(); out.push(`close:${cut(name)}`); },
    // Text comes in pieces either way; only the pieces' join is compared.
    ontext(value) { text += value; },
  });
  for (const chunk of chunks) parser.write(chunk);
  parser.end();
  flush();
  return out;
}
const stockParser: Make = cbs => new Parser(cbs, { decodeEntities: true });
const chunkedParser: Make = cbs => new ChunkedHtmlParser(cbs!, imageAttributes);

// Pieces of 1 to `most` characters, never ending inside a surrogate pair.
function pieces(r: Rng, value: string, most = 40): string[] {
  const chunks: string[] = [];
  for (let at = 0; at < value.length;) {
    let end = Math.min(value.length, at + 1 + Math.floor(r() * most));
    if (end < value.length && /[\ud800-\udbff]/.test(value[end - 1])) end++;
    chunks.push(value.slice(at, end));
    at = end;
  }
  return chunks;
}

test('the chunked parser reports the events of the stock parser on the whole string', () => {
  const atoms = ['<p>', '</p>', 'text ', '&amp;', '&#x20;', '&nbsp', '<!--', '-->', '--!>', '<!---->', '<!-->', '<![CDATA[', ']]>', ']', '<!x>', '<?pi?>',
    '<!DOCTYPE html>', '<!DOCTYPE', '<svg>', '</svg>', '<math>', '</math>', '<img src="', ' \t', '   \r\n  ', 'http://e.test/i.png', 'data:image/png;base64,AAAA', '">',
    '<img srcset="', '<source srcset="', '<div srcset="', '<img src=x srcset=', 'a.png 1x, https://e.test/b.png 2x', ' 2x, ', '(1, 2)', ',', ', //e.test/c.png',
    'x.png,', '&#', '&#x', '00', '47;', '4', '<source src=', 'x', '>', '/>', '<script>', '</script>', '<style>', '</style>', '<b title="', "'", '"', '=', '<', '>', 'é', '😀'];
  const r = rng(91);
  const int = (n: number) => Math.floor(r() * n);
  for (let n = 0; n < 4000; n++) {
    let html = '';
    for (let i = 0, length = 1 + int(60); i < length; i++) html += atoms[int(atoms.length)];
    const chunks = pieces(r, html);
    assert.deepEqual(events(chunkedParser, chunks), events(stockParser, [html]), JSON.stringify(chunks));
  }
});

test('srcsetReader gives what remoteSrcset gives of the whole value, read in any pieces', () => {
  const atoms = [' ', '\t', '\n', ',', ', ', 'a.png', 'https://e.test/b.png', 'HTTP://E.TEST/X', '//e.test/c', 'http:', '/', 'data:image/png;base64,AA,BB',
    ' 1x', ' 2x,', '(', ')', ' (1, 2)', 'x,', 'é', '😀'];
  const r = rng(17);
  let remote = 0;
  for (let n = 0; n < 20_000; n++) {
    let value = '';
    for (let i = 0, length = Math.floor(r() * 12); i < length; i++) value += atoms[Math.floor(r() * atoms.length)];
    const reader = srcsetReader();
    for (const piece of pieces(r, value, 6)) reader.add(piece);
    const expected = remoteSrcset(value);
    if (expected) remote++;
    assert.equal(remoteSrcset(reader.value()), expected, JSON.stringify(value));
  }
  assert.ok(remote > 2000 && remote < 18_000, `${remote} remote`);
});

test('names over NAME_CHARS are reported cut, with every other event unchanged', () => {
  const long = (c: string) => c.repeat(NAME_CHARS + 70_000);
  const cut = (name: string) => name.slice(0, NAME_CHARS);
  const r = rng(5);
  for (const html of [`<p>a</p><${long('x')} id=1>b</${long('y')}><img src="https://e.test/i.png">`, `<img ${long('A')}="v" src=//e.test/i>c`,
    `<div ${long('d')}>d</div><${long('Z')}/><source srcset="https://e.test/s 1x">`]) {
    const chunks = pieces(r, html, 70_000);
    assert.deepEqual(events(chunkedParser, chunks), events(stockParser, [html], cut));
  }
});

test('the chunked parser holds no long section its readers do not read', () => {
  const chunk = (c: string) => c.repeat(64 * 1024);
  const buffered = (parser: unknown) => (parser as { buffers: string[] }).buffers.reduce((size, buffer) => size + buffer.length, 0);
  const shapes: Array<[string, string, string, string?]> = [
    ['a comment', '<!--', '-->'],
    ['an image data URL', '<img src="data:image/png;base64,', '"><p>after</p>'],
    ['an image srcset data URL', '<img srcset="data:image/png;base64,', ' 1x"><p>after</p>'],
    ['a srcset on a div', '<div srcset="data:image/png;base64,', '"><p>after</p>'],
    ['a DOCTYPE', '<!DOCTYPE html ', '><p>after</p>'],
    ['a CDATA section', '<![CDATA[', ']]><p>after</p>'],
    ['whitespace inside a tag', '<img', ' src="https://e.test/i.png"><p>after</p>', ' '],
    ['whitespace after an attribute name', '<img alt', '= src="https://e.test/i.png"><p>after</p>', '\n'],
    ['a tag name', '<p>x</p><x', '>after', 'y'],
    ['a closing tag name', '<p>x</p></x', '>after', 'y'],
    ['an attribute name', '<img a', '=1 src=x>after', 'b'],
    ['a processing instruction', '<?xml ', '?><p>after</p>'],
    ['a decimal reference in text', '<p>text &#', '65;after', '0'],
    ['a hexadecimal reference in a src', '<img src="&#x', '41">after', '0'],
    ['a decimal reference in a srcset', '<img srcset="a.png 1x, &#', '47;/e.test/x">after', '0'],
    ['CDATA in foreign content, read as text', '<svg><![CDATA[', ']]></svg><p>after</p>'],
  ];
  for (const [name, open, close, unit = 'x'] of shapes) {
    let text = 0;
    const parser = new ChunkedHtmlParser({ ontext: data => { text += data.length; } }, imageAttributes, 64 * 1024);
    parser.write(`<p>before</p>${open}`);
    for (let i = 0; i < 64; i++) {
      parser.write(chunk(unit));
      assert.ok(buffered(parser) <= 2 * 64 * 1024 + open.length + 16, `${name}: ${buffered(parser)} characters held`);
    }
    assert.ok((parser as unknown as { attribvalue: string }).attribvalue.length <= 16, name);
    parser.write(close);
    parser.end();
    // Of foreign CDATA, the text a reader of 64 Ki characters reads.
    if (name.startsWith('CDATA')) assert.equal(text, 'before'.length + 64 * 1024 + 'after'.length, name);
  }
});

test('index text of HTML read in pieces is the index text of the whole, with long foreign CDATA', () => {
  const r = rng(23);
  const long = (unit: string) => unit.repeat(Math.ceil(100_000 / unit.length));
  for (const html of [`<svg><![CDATA[${long('cdata text ')}]]></svg><p>after</p>`, `<math><![CDATA[${long(' \u00a0\n')}${long('é')}]]></math>`,
    `<p>lead</p><svg><![CDATA[${long('\t')}x]]></svg>`, `<svg><![CDATA[${long('😀')}]]>`, `<svg><![CDATA[${long('a')}`, `<svg><title><![CDATA[${long('h')}]]></title></svg>t`,
    `<svg><![CDATA[${'x'.repeat(65_535)}😀😀]]></svg>`, `<svg><![CDATA[ ]]]]]>${long('y')}`]) {
    assert.equal(bodyFromChunks(undefined, pieces(r, html, 9000)), bodyForIndex(undefined, html));
  }
});
