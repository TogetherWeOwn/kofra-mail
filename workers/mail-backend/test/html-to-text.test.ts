import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../src/html-to-text.ts';
import { rng } from './fixtures/mail-corpus.ts';

// PostalMime's own htmlToText (not exported), from the installed package.
const textFormat = await import(new URL('./text-format.js', import.meta.resolve('postal-mime')).href) as { htmlToText(html: string): string };
const stock = textFormat.htmlToText;

// Every expression of PostalMime's htmlToText, in small documents where its
// backtracking stays cheap: the linear steps must give its result exactly.
test('htmlToText gives PostalMime\'s result on fuzzed HTML', () => {
  const atoms = ['<', '>', '<!--', '-->', '--', '-', '!', '<br', '<BR', '<br/>', '<bR >', '<brx', '<p', '</p', '<P>', '<pre>', '<div', '</DIV>', '<table', '<tr',
    '<td', '<th', '<thead', '<script', '<SCRIPT>', '<scripts', '</script', '</script>', '</SCRIPT >', '<body', '<BODY>', '</body', '</body>', '</BODY>', '<head>',
    '</head', '</head>', '<!doctype', '<!DOCTYPE html>', '</html', '</html>', '<a', '<A ', '<abbr', '<a>', ' href', 'HREF', 'hReF', '=', ' = ', '"', "'", 'x',
    'http://e.test/a', ' ', '  ', '\t', '\n', '\r', '\r\n', '\u00a0', '\u2028', '\u2029', '\ufeff', '\u0001', '\v', '<span', '</span>', '<em>', '<i', '</i>', '<strong',
    '<b>', '<u', '</a>', '<li', '<LI>', '<li >', '<hr', '<HR>', '<hr/>', '&amp;', '&#65;', '&lt', '&#x41;', '&nbsp;', '&', '&AElig', '&zwnj;', '&#57344;', '&#xD800;', '&#1114112;', '&#x1F600;', '&aaa;', ';', '#',
    'é', '_', '0', '/', 'text'];
  const r = rng(77);
  const int = (n: number) => Math.floor(r() * n);
  let changed = 0;
  for (let n = 0; n < 300_000; n++) {
    let html = '';
    for (let i = 0, length = 1 + int(n % 10 === 0 ? 160 : 30); i < length; i++) html += atoms[int(atoms.length)];
    const expected = stock(html);
    if (expected !== html) changed++;
    assert.equal(htmlToText(html), expected, JSON.stringify(html));
  }
  assert.ok(changed > 250_000, `${changed} documents changed by the conversion`);
});

test('htmlToText gives PostalMime\'s result on documents dense with one expression\'s tokens', () => {
  const r = rng(78);
  for (const atoms of [['<a', '<A', ' ', 'href', '=', '"', "'", '>', 'x', '<', '\n', '\t'], ['<!--', '-->', '-', '>', '\r', 'x', '<'],
    ['<script', '>', '</script', 'x', '\r', '\n', ' ', '<'], ['<body', '</body', '</html', '<!doctype', '</head', '>', '\r', '\n', 'x', ' ', '<'],
    ['<li', '<hr', '<HR', '<br', '>', ' ', '\n', '\u0001', '\u00a0', 'x', '<', '/']]) {
    for (let n = 0; n < 60_000; n++) {
      let html = '';
      for (let i = 0, length = 1 + Math.floor(r() * 30); i < length; i++) html += atoms[Math.floor(r() * atoms.length)];
      assert.equal(htmlToText(html), stock(html), JSON.stringify(html));
    }
  }
});

test('htmlToText gives PostalMime\'s result on real-shaped HTML', () => {
  const page = '<!DOCTYPE html>\r\n<html><head><title>T</title><style>p{}</style></head><body>\r\n<!-- a comment -->\r\n' +
    '<div class="x"><p>Hello <b>there</b> &amp; <a href="https://e.test/a?b=c">a link</a>.</p><br/>\r\n<ul><li> one</li>\r\n<li>two</li></ul>' +
    '<table><tr><td>cell</td><th>head</th></tr></table><hr><script type="x">var a = "<p>";</script><span>end</span></div></body></html>\r\n';
  for (const html of [page, page.repeat(50), page.replaceAll('\r\n', '\n'), `<p>${'news &amp; more '.repeat(5000)}</p>`]) assert.equal(htmlToText(html), stock(html));
});

test('htmlToText takes linear time where PostalMime backtracks', t => {
  const times: string[] = [];
  for (const [name, unit] of [['<', '<'], ['<!--', '<!--'], ['<script>', '<script>'], ['<a href=x ', '<a href=x '], ['<br', '<br'], ['</body>\r', '</body>'],
    ['<a href=', '<a href=xxxxxxxx'], ['<li', '<li'], ['<a', '<a<a href=']] as const) {
    const html = unit.repeat(Math.ceil(2 * 1024 * 1024 / unit.length)) + (name.endsWith('\r') ? '\rx' : '');
    const started = process.cpuUsage();
    htmlToText(html);
    const { user, system } = process.cpuUsage(started);
    times.push(`${name.trim()} ${Math.round((user + system) / 1000)} ms`);
    // PostalMime's expressions take minutes to hours on these; linear steps, about a second.
    assert.ok(user + system < 10_000_000, `${name}: ${(user + system) / 1000} ms for 2 MiB`);
  }
  t.diagnostic(times.join(', '));
});

test('the copied entity map decodes every PostalMime entity as PostalMime does', async () => {
  const { htmlEntities } = await import(new URL('./html-entities.js', import.meta.resolve('postal-mime')).href) as { htmlEntities: Record<string, string> };
  const names = Object.keys(htmlEntities);
  assert.ok(names.length > 2000);
  for (const name of names) assert.equal(htmlToText(`x${name}x`), stock(`x${name}x`), name);
});
