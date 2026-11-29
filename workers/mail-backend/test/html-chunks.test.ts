import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Parser } from 'htmlparser2';
import { ChunkedHtmlParser, STACK_DEPTH, TAG_CHARS } from '../src/html-chunks.ts';
import { bodyForIndex, bodyFromChunks } from '../src/mail-text.ts';
import { imageAttributes, remoteSrcset, srcsetReader } from '../src/parse-mail.ts';
import { rng, type Rng } from './fixtures/mail-corpus.ts';

// The chunked parser reports what the stock parser reports for the whole
// string: tag names, closing tags, text, and what hasRemoteImages reads of an
// image's attributes (src from its first non-whitespace character, whether
// remoteSrcset holds for srcset). It keeps no other attribute.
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
      out.push(`open:${cut(name)}:${JSON.stringify(image)}`);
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

test('names over TAG_CHARS are reported by their start and hash, with every other event unchanged', () => {
  const long = (c: string) => c.repeat(64 * 1024 + 70_000);
  // The stock name's start, as the chunked parser reports it; the hash is compared by matching closes below.
  const cut = (name: string) => name.length <= TAG_CHARS ? name : name.slice(0, TAG_CHARS - 17);
  const short = (name: string) => /^.{47}#[0-9a-f]{16}$/s.test(name) ? name.slice(0, TAG_CHARS - 17) : name;
  const r = rng(5);
  for (const html of [`<p>a</p><${long('x')} id=1>b</${long('y')}><img src="https://e.test/i.png">`, `<img ${long('A')}="v" src=//e.test/i>c`,
    `<div ${long('d')}>d</div><${long('Z')}/><source srcset="https://e.test/s 1x">`, `<${'q'.repeat(200)}><template>x</${'q'.repeat(100)}>y</Q${'q'.repeat(199)}>z`, `<${'Ab'.repeat(40_000)}><b>x</${'aB'.repeat(40_000)}>y`]) {
    const chunks = pieces(r, html, 70_000);
    assert.deepEqual(events(chunkedParser, chunks, short), events(stockParser, [html], cut));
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

test('the open-element stack keeps the STACK_DEPTH innermost elements, in linear time', () => {
  // Within the depth, every event is the stock parser's.
  const nested = `<div>${'<b><svg><title>'.repeat(Math.floor(STACK_DEPTH / 3) - 1)}text<img src="//e.test/i"></b></div>after`;
  assert.deepEqual(events(chunkedParser, pieces(rng(3), nested, 500)), events(stockParser, [nested]));
  // Below it, outer elements are dropped: the stack stays bounded and no
  // foreign context outlives its element.
  const parser = new ChunkedHtmlParser({}, imageAttributes);
  const started = process.cpuUsage();
  // 960,000 open tags, about 940 times STACK_DEPTH: an unbounded stack takes minutes.
  for (let i = 0; i < 16; i++) parser.write('<b><svg><i>'.repeat(20_000));
  const { user, system } = process.cpuUsage(started);
  const self = parser as unknown as { stack: string[]; foreignContext: unknown[]; attribs: unknown };
  assert.equal(self.stack.length, STACK_DEPTH);
  assert.ok(self.foreignContext.length <= STACK_DEPTH / 3 + 2, `${self.foreignContext.length} foreign contexts`);
  assert.ok(user + system < 10_000_000, `${(user + system) / 1000} ms for 960,000 open tags`);
  parser.write(`${'</svg>'.repeat(STACK_DEPTH)}<p>`);
  assert.equal(self.foreignContext.length, 1);
  parser.end();
});

test('only the attributes a reader uses are kept', () => {
  let seen: Record<string, string> = {};
  const parser = new ChunkedHtmlParser({ onopentag(_name, attrs) { seen = attrs; } }, imageAttributes);
  parser.write(`<img ${Array.from({ length: 10_000 }, (_, i) => `a${i}="v"`).join(' ')} src=" https://e.test/a-long-image-url" srcset="x 1x">`);
  parser.end();
  assert.deepEqual(seen, { src: 'https://e.test/a', srcset: '' });
});

// The index text as the stock parser gives it, from the whole string.
const stockBody = (html: string) => bodyFromChunks(undefined, [html], cbs => new Parser(cbs, { decodeEntities: true }));

test('a tracked element dropped below STACK_DEPTH still closes on its end tag, and a stray </p> drops nothing', () => {
  const r = rng(11);
  for (const html of [
    `<p>before</p><template>${'<b>'.repeat(STACK_DEPTH)}x</template><p>Visible paragraph after the template.</p>`,
    `<p>before</p><template>${'<b>'.repeat(STACK_DEPTH - 1)}x</template><p>Visible paragraph after the template.</p>`,
    `<template>${'<span>'.repeat(STACK_DEPTH - 1)}x</p>${'</span>'.repeat(STACK_DEPTH - 1)}</template>after`,
    `<div>${'<noscript><b>'.repeat(STACK_DEPTH)}hidden${'</b></noscript>'.repeat(STACK_DEPTH)}</div>shown`,
    // Review round 5: a dropped element inside the closed one, and the close of an untracked dropped element.
    `<p>before</p><template><noscript>${'<b>'.repeat(STACK_DEPTH)}x</template><p>Visible after.</p>`,
    `<p>before</p><b><template>${'<i>'.repeat(STACK_DEPTH - 1)}x</b><p>Visible after.</p>`,
    // Final check: an end tag after the first forced close, of an element dropped before it.
    `<p>before</p><template>${'<b>'.repeat(STACK_DEPTH)}x</q><noscript>y</template><p>Visible after.</p>`,
    `<p>before</p><template>${'<b>'.repeat(STACK_DEPTH)}x</p><noscript>y</template><p>Visible after.</p>`,
    // Scoped check: stray end tags after a drop still separate the words around them.
    `<div>${'<b>'.repeat(STACK_DEPTH)}one</p>two</p>three`,
  ]) {
    // The same words: a forced close can add a separator, never join or hide words.
    const words = (text: string) => text.split(/\s+/).filter(Boolean).join(' ');
    const expected = words(stockBody(html));
    assert.equal(words(bodyForIndex(undefined, html)), expected);
    assert.equal(words(bodyFromChunks(undefined, pieces(r, html, 3000))), expected);
  }
});

test('stray end tags after a forced close stay linear with every separating element open', () => {
  // The scoped check's shape: every non-void BREAK name and <template> open, <b> nested past STACK_DEPTH, then 8 MiB of stray </q>.
  const breaks = ['p', 'div', 'pre', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'tr', 'td', 'th', 'blockquote', 'section', 'article',
    'header', 'footer', 'main', 'aside', 'nav', 'figure', 'figcaption', 'address', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
  const shape = (open: string[]) => `${open.map(name => `<${name}>`).join('')}<template>${'<b>'.repeat(STACK_DEPTH + 1)}${'</q>'.repeat(2 * 1024 * 1024)}`;
  const cpu = (html: string) => {
    const started = process.cpuUsage();
    bodyForIndex(undefined, html);
    const { user, system } = process.cpuUsage(started);
    return (user + system) / 1000;
  };
  // Against the same input with no separating element open, measured in the
  // same process: a close per open separating name per stray end tag (the
  // ghost set) took 10 times as long; one ghost costs the same.
  const control = cpu(shape([]));
  const ghosts = cpu(shape(breaks));
  assert.ok(ghosts < 3 * control + 200, `${ghosts} ms with every separating element open, ${control} ms without`);
  assert.ok(ghosts < 10_000, `${ghosts} ms of CPU for 8 MiB`);
});

test('a long non-ASCII name is reported the same wherever a write splits it', () => {
  for (const name of [`aİ${'a'.repeat(70)}`, `${'a'.repeat(60)}Σab${'b'.repeat(10)}`, `Aİ${'Bc'.repeat(40)}`]) {
    const html = `<${name}><template>x</${name}>y<img src=x>`;
    const expected = stockBody(html);
    assert.equal(expected.trim(), 'y');
    for (let at = 1; at < html.length; at++) assert.equal(bodyFromChunks(undefined, [html.slice(0, at), html.slice(at)]), expected, `${name}: split at ${at}`);
  }
});
