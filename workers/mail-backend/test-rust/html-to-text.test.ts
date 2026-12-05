import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../src/html-to-text.ts';
import { decodeHTMLEntities } from '../src/postal-mime-entities.ts';
import { rng } from '../test/fixtures/mail-corpus.ts';
import { callText, loadRust } from './rust-module.ts';

// The Rust htmlToText and decodeHTMLEntities (slice 1a) must give what PostalMime 2.7.6 gives,
// which the TypeScript linear port already matches (test/html-to-text.test.ts). Each case runs
// through PostalMime's own function, the TypeScript port and the Rust module, and all three must agree.

const rust = await loadRust();
const rustHtmlToText = (html: string) => callText(rust, 'rmp_html_to_text', html);
const rustDecode = (text: string) => callText(rust, 'rmp_decode_html_entities', text);

// PostalMime's own functions (not exported), from the installed package.
const textFormat = await import(new URL('./text-format.js', import.meta.resolve('postal-mime')).href) as {
  htmlToText(html: string): string; decodeHTMLEntities(text: string): string;
};
const tally = { cases: 0, changed: 0 };

function same(html: string, label = JSON.stringify(html)) {
  const expected = textFormat.htmlToText(html);
  tally.cases++;
  if (expected !== html) tally.changed++;
  assert.equal(rustHtmlToText(html), expected, `rust vs PostalMime: ${label}`);
  assert.equal(htmlToText(html), expected, `typescript vs PostalMime: ${label}`);
}

test('rust htmlToText gives PostalMime\'s result on fuzzed HTML', () => {
  const atoms = ['<', '>', '<!--', '-->', '--', '-', '!', '<br', '<BR', '<br/>', '<bR >', '<brx', '<p', '</p', '<P>', '<pre>', '<div', '</DIV>', '<table', '<tr',
    '<td', '<th', '<thead', '<script', '<SCRIPT>', '<scripts', '</script', '</script>', '</SCRIPT >', '<body', '<BODY>', '</body', '</body>', '</BODY>', '<head>',
    '</head', '</head>', '<!doctype', '<!DOCTYPE html>', '</html', '</html>', '<a', '<A ', '<abbr', '<a>', ' href', 'HREF', 'hReF', '=', ' = ', '"', "'", 'x',
    'http://e.test/a', ' ', '  ', '\t', '\n', '\r', '\r\n', ' ', ' ', ' ', '﻿', '\u0001', '\v', '\f', '\u1680', '\u2003', '\u200a', '\u202f', '\u205f', '\u3000', '\u2028', '\u2029', '\u00a0', '<span', '</span>', '<em>', '<i', '</i>', '<strong',
    '<b>', '<u', '</a>', '<li', '<LI>', '<li >', '<hr', '<HR>', '<hr/>', '&amp;', '&#65;', '&lt', '&#x41;', '&nbsp;', '&', '&AElig', '&zwnj;', '&#57344;', '&#xD800;', '&#1114112;', '&#x1F600;', '&aaa;', ';', '#',
    'é', '_', '0', '/', 'text', '😀', '\ud83d', '\ude00', '&#X41;', '&#x;', '&#99999999999999999999;'];
  const r = rng(77);
  const int = (n: number) => Math.floor(r() * n);
  for (let n = 0; n < 300_000; n++) {
    let html = '';
    for (let i = 0, length = 1 + int(n % 10 === 0 ? 160 : 30); i < length; i++) html += atoms[int(atoms.length)];
    same(html);
  }
});

test('rust htmlToText gives PostalMime\'s result on documents dense with one expression\'s tokens', () => {
  const r = rng(78);
  for (const atoms of [['<a', '<A', ' ', 'href', '=', '"', "'", '>', 'x', '<', '\n', '\t'], ['<!--', '-->', '-', '>', '\r', 'x', '<'],
    ['<script', '>', '</script', 'x', '\r', '\n', ' ', '<'], ['<body', '</body', '</html', '<!doctype', '</head', '>', '\r', '\n', 'x', ' ', '<'],
    ['<li', '<hr', '<HR', '<br', '>', ' ', '\n', '\u0001', ' ', 'x', '<', '/']]) {
    for (let n = 0; n < 60_000; n++) {
      let html = '';
      for (let i = 0, length = 1 + Math.floor(r() * 30); i < length; i++) html += atoms[Math.floor(r() * atoms.length)];
      same(html);
    }
  }
});

test('rust htmlToText gives PostalMime\'s result on real-shaped HTML', () => {
  const page = '<!DOCTYPE html>\r\n<html><head><title>T</title><style>p{}</style></head><body>\r\n<!-- a comment -->\r\n' +
    '<div class="x"><p>Hello <b>there</b> &amp; <a href="https://e.test/a?b=c">a link</a>.</p><br/>\r\n<ul><li> one</li>\r\n<li>two</li></ul>' +
    '<table><tr><td>cell</td><th>head</th></tr></table><hr><script type="x">var a = "<p>";</script><span>end</span></div></body></html>\r\n';
  for (const html of [page, page.repeat(50), page.replaceAll('\r\n', '\n'), `<p>${'news &amp; more '.repeat(5000)}</p>`, '', ' ', '\n\n\n', '\r\n \r\n']) same(html);
});

test('rust decodeHTMLEntities decodes every PostalMime entity, and fuzzed references, as PostalMime does', async () => {
  const { htmlEntities } = await import(new URL('./html-entities.js', import.meta.resolve('postal-mime')).href) as { htmlEntities: Record<string, string> };
  const names = Object.keys(htmlEntities);
  assert.ok(names.length > 2000);
  for (const name of names) {
    for (const text of [name, `x${name}x`, name.toUpperCase(), `${name}1`]) {
      tally.cases++;
      assert.equal(rustDecode(text), textFormat.decodeHTMLEntities(text), JSON.stringify(text));
      assert.equal(decodeHTMLEntities(text), textFormat.decodeHTMLEntities(text), JSON.stringify(text));
    }
  }
  const r = rng(79);
  const atoms = ['&', '&#', '&#x', '&#X', '#', 'x', 'X', ';', '0', '1', '9', 'a', 'f', 'g', 'A', 'F', 'z', 'amp', 'lt', 'nbsp', 'AMP', 'Aacute', 'frac12', 'sup2', 'there4', ' ',
    '\ud83d', '\ude00', 'é', '55296', '57343', '1114111', '1114112', '4294967296', '99999999999999999999999999'];
  for (let n = 0; n < 200_000; n++) {
    let text = '';
    for (let i = 0, length = 1 + Math.floor(r() * 12); i < length; i++) text += atoms[Math.floor(r() * atoms.length)];
    tally.cases++;
    assert.equal(rustDecode(text), textFormat.decodeHTMLEntities(text), JSON.stringify(text));
  }
});

test('rust htmlToText takes linear time where PostalMime backtracks', t => {
  const times: string[] = [];
  for (const [name, unit] of [['<', '<'], ['<!--', '<!--'], ['<script>', '<script>'], ['<a href=x ', '<a href=x '], ['<br', '<br'], ['</body>\r', '</body>'],
    ['<a href=', '<a href=xxxxxxxx'], ['<li', '<li'], ['<a', '<a<a href=']] as const) {
    const html = unit.repeat(Math.ceil(2 * 1024 * 1024 / unit.length)) + (name.endsWith('\r') ? '\rx' : '');
    const started = process.cpuUsage();
    const rustResult = rustHtmlToText(html);
    const { user, system } = process.cpuUsage(started);
    times.push(`${name.trim()} ${Math.round((user + system) / 1000)} ms`);
    assert.ok(user + system < 10_000_000, `${name}: ${(user + system) / 1000} ms for 2 MiB`);
    assert.equal(rustResult, htmlToText(html), `${name}: same as the TypeScript port at 2 MiB`);
  }
  t.diagnostic(times.join(', '));
});

test('the differential run covered the fuzz corpus', t => {
  t.diagnostic(`${tally.cases} cases, ${tally.changed} changed by the conversion`);
  assert.ok(tally.cases > 800_000, `${tally.cases} cases`);
  assert.ok(tally.changed > 500_000, `${tally.changed} documents changed`);
});
