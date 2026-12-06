// Seeded generators for the sanitiser differential tests. Everything here is deterministic in the seed,
// is synthetic (no real mail, address, name or secret), and runs both in Node and in the workerd fixture.

export type Rand = () => number;

/** mulberry32: a small seeded PRNG. */
export function mulberry32(seed: number): Rand {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The generator for case `index` of a stream: each case has its own seed so a failure replays alone. */
export function caseRand(seed: number, index: number): Rand {
  return mulberry32((Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) + Math.imul(index + 1, 0xc2b2ae35)) >>> 0);
}

const int = (rand: Rand, n: number): number => Math.floor(rand() * n);
export const pick = <T>(rand: Rand, items: readonly T[]): T => items[int(rand, items.length)];
const chance = (rand: Rand, p: number): boolean => rand() < p;

const keptTags = 'a abbr b blockquote br caption center code col colgroup dd del div dl dt em font h1 h2 h3 h4 h5 h6 hr i img ins li ol p pre q s small span strike strong style sub sup table tbody td tfoot th thead tr tt u ul wbr'.split(' ');
const removedTags = 'script noscript template iframe frame frameset object embed applet form input button select textarea option svg math link meta base title audio video source track canvas xmp noembed noframes plaintext listing'.split(' ');
const otherTags = ['section', 'article', 'body', 'html', 'head', 'main', 'nav', 'x-widget', 'center', 'font', 'label', 'details', 'summary', 'picture', 'dialog', 'foreignobject', 'desc', 'mi', 'mo', 'path', 'g', 'rect', 'annotation-xml', 'mglyph', 'malignmark', 'image', 'svg:svg', 'a:b'];
const voidTags = ['br', 'hr', 'img', 'col', 'wbr', 'input', 'meta', 'link', 'source', 'track', 'embed', 'base', 'area', 'param'];

const cssPool = [
  'color: red', 'color:#fff;background:#000', 'font-size: 12px !important', 'margin:0 auto', 'width:100%;height:10px',
  'background: url(https://images.example/a.png)', 'background-image:url("https://images.example/b.png?x=1&y=2")',
  "background:url('https://images.example/c.png') no-repeat", 'background:url( https://images.example/d.png )',
  'background:url(cid:logo)', 'background: url(data:image/png;base64,AAAA)', 'background:url(javascript:alert(1))',
  'background:URL(HTTP://IMAGES.EXAMPLE/E.PNG)', 'list-style:url(https://images.example/f.png)', 'cursor:url(https://images.example/g.cur),auto',
  'behavior:url(x.htc)', 'width:expression(alert(1))', '-moz-binding:url(x)', '@import url(https://images.example/h.css)',
  '@import "x.css";p{color:red}', '/* comment */ color:red', 'color:red /* open', 'content:"</style><script>x</script>"',
  'content:"\\3c /style\\3e"', 'color:\\72 ed', 'col\\6fr:red', 'position:fixed;top:0;left:0;z-index:99999', 'position:absolute',
  'background:url(https://images.example/i.png);background:url(https://images.example/j.png)', 'x:url(', 'x:url("', 'x:url(a b)',
  'font-family:"A B", serif', "font-family:'A'", 'a{b:c}', 'p{color:red}h1{background:url(https://images.example/k.png)}',
  '@media print{p{color:red}}', '@font-face{src:url(https://fonts.example/f.woff)}', '@charset "utf-8";p{}', 'p{color:red', '}}{{', ';;;',
  'color:red;;;background:blue', '!important', 'url(https://images.example/l.png)', 'image-set("https://images.example/m.png" 1x)',
  'filter:progid:DXImageTransform.Microsoft.Alpha(opacity=50)', 'background:url(https://images.example/é.png)',
  'background:url(https://images.example/a\\)b.png)', 'background:u\\72l(https://images.example/n.png)', 'color: red\n\t ', 'COLOR:RED',
  'content:"\\0"', 'content:"\u0000"', 'color:red\u0000', 'width:calc(1px + 2px)', 'margin:-1px', 'transform:rotate(45deg)',
];

const hrefPool = [
  'https://links.example/a', 'http://links.example/b?x=1&y=2', 'mailto:person@example.test', 'tel:+15550100', '#frag', '#', '//links.example/c',
  'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java&#x73;cript:alert(1)', 'java&Tab;script:alert(1)', 'data:text/html,<p>x</p>', 'vbscript:x',
  ' https://links.example/d ', '  #x', 'https://links.example/e f', 'https://links.example/\u0000', 'HTTPS://LINKS.EXAMPLE/F', 'ftp://links.example/g',
  '/relative', 'relative', 'https:&colon;//links.example/h', 'https&colon;//links.example/i', 'https://links.example/&amp;j', 'https://links.example/&ampj',
  'https://links.example/&amp', 'https://links.example/&notit;', 'https://links.example/&copy=1', 'https://links.example/&copyx', 'https://links.example/&unknown;',
  'https://links.example/&#0;', 'https://links.example/&#x110000;', 'https://links.example/&#128;', 'https://links.example/&#xD800;', 'https://links.example/&#65',
  'https://links.example/&#x41;', 'https://links.example/\\', 'https://user:pw@links.example/', 'https://[::1]/', 'https://links.example:99999/', 'https://',
  'http://', '', ' ', 'mailto:', '#&lt;', 'https://links.example/%zz', 'https://links.example/é', 'https://éxample.test/', 'https://links.example/ ',
];

const srcPool = [
  'cid:logo', 'cid:a%20b', 'cid:%zz', 'CID:Upper', 'cid:', 'cid:  x ', 'cid:<id@example.test>', 'cid:logo&amp;1', 'cid:é', 'cid:a/b', 'Cid:%41',
  'data:image/png;base64,AAAA', 'data:image/gif;base64,R0lGOD', 'data:image/svg+xml,<svg/>', 'data:image/png,x', 'data:text/html,x', 'DATA:IMAGE/PNG;BASE64,AA',
  'https://images.example/a.png', 'http://images.example/b.jpg?x=1&amp;y=2', 'https://images.example/c', 'https://images.example/d.png ', ' https://images.example/e.png',
  'HTTPS://IMAGES.EXAMPLE/F.PNG', 'https://user:pw@images.example/g.png', 'https://[::1]/h.png', 'https://127.0.0.1/i.png', 'https://localhost/j.png', 'https://images.example/\\k',
  'https://images.example/l m', 'https://images.example/\u0001', 'javascript:x', '//images.example/m.png', 'images/n.png', '', 'https://images.example/o.png#f',
  'https://images.example/&#x70;.png', 'https://images.example/&bogus;', 'https://images.example/a.png?q="x"', "https://images.example/a.png?q='x'",
];

const textPool = [
  'Hello', 'world', ' ', '  ', '\n', '\t', 'café', 'éè', '中文', '😀', '\ud83d', '\ude00', '\ud83dx', 'x\ude00', 'ſ', 'K', 'İ', 'ı', '﻿', ' ',
  ' ', ' ', '​', '᠎', '　', '\u0085', '\u0000', 'a\u0000b', 'a & b', '&', '&&', '&amp;', '&amp', '&am', '&#', '&#x', '&#x4', '&#65;', '&#65', '&lt;', '&lt', '&gt;', '&quot;', '&apos;',
  '&nbsp;', '&copy', '&NotAnEntity;', '&#0;', '&#x110000;', '&#128;', 'a&b', '&a1', '&1a', '#', ';', ';x', '#x', '1', 'a1', '<', '< ', '<3', '<a', '< a>', '</', '</ >', '<!', '<?php x ?>', '>', '"', "'", '`',
  'x=1', 'a;b', 'a#b', '\r\n', '\r', 'S', 's', 'K', 'k', 'ß', 'ẞ', 'ﬀ', 'ͅ', 'ς', 'Σ', 'Å', 'Ω',
];

const nonAsciiWords = ['İstanbul', 'maße', 'ΣΑΣ', 'KK', 'ſſ', 'ẞ', 'ﬁ'];

function value(rand: Rand, pool: readonly string[]): string {
  return pick(rand, pool);
}

function quote(rand: Rand, text: string): string {
  switch (int(rand, 6)) {
    case 0: return `'${text.replaceAll("'", '&#39;')}'`;
    case 1: return text.includes(' ') || text.includes('>') ? `"${text.replaceAll('"', '&quot;')}"` : text;
    case 2: return `"${text}"`;
    default: return `"${text.replaceAll('"', '&quot;')}"`;
  }
}

function attrName(rand: Rand, tag: string): string {
  const names = ['style', 'href', 'src', 'alt', 'class', 'title', 'width', 'height', 'align', 'valign', 'bgcolor', 'color', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'dir', 'lang',
    'onclick', 'onerror', 'id', 'name', 'data-x', 'xlink:href', 'target', 'rel', 'face', 'size', 'srcset', 'background', 'STYLE', 'HREF', 'Src', 'ALT', 'Class', 'aſ', 'styKe'];
  if (tag === 'a' && chance(rand, 0.5)) return pick(rand, ['href', 'href', 'HREF', 'target', 'rel', 'style', 'title']);
  if (tag === 'img' && chance(rand, 0.6)) return pick(rand, ['src', 'src', 'SRC', 'alt', 'width', 'height', 'style', 'title', 'srcset']);
  return pick(rand, names);
}

function attrValue(rand: Rand, name: string): string {
  const lower = name.toLowerCase();
  if (lower === 'style') {
    const parts = Array.from({ length: 1 + int(rand, 3) }, () => value(rand, cssPool));
    let css = parts.join(pick(rand, [';', '; ', ';\n', ';;']));
    if (chance(rand, 0.15)) css = css.replaceAll(':', '&#58;').replaceAll('(', '&#40;');
    if (chance(rand, 0.1)) css = css.replaceAll('"', '&quot;');
    if (chance(rand, 0.05)) css = css.replaceAll('"', '&#34;');
    if (chance(rand, 0.03)) css += 'x'.repeat(1 + int(rand, 5000));
    return css;
  }
  if (lower === 'href') return value(rand, hrefPool);
  if (lower === 'src' || lower === 'background' || lower === 'srcset') return value(rand, srcPool);
  if (chance(rand, 0.15)) return value(rand, textPool);
  if (chance(rand, 0.08)) return '"\'<>&\u0000' + value(rand, textPool);
  return pick(rand, ['x', 'left', 'top', '100%', '12', 'two words', 'a&amp;b', 'a&b', '&#', '&lt;b&gt;', 'c1 c2', 'https://images.example/z.png', '', 'é', '\u0000', 'rtl', 'en-US']);
}

function startTag(rand: Rand, tag: string): string {
  let out = `<${tag}`;
  const count = chance(rand, 0.35) ? 0 : 1 + int(rand, 4);
  for (let i = 0; i < count; i++) {
    const name = attrName(rand, tag);
    if (chance(rand, 0.06)) { out += ` ${name}`; continue; }
    const raw = attrValue(rand, name);
    out += `${pick(rand, [' ', ' ', ' ', '\n', '\t', '  ', '/'])}${name}=${quote(rand, raw)}`;
  }
  if (chance(rand, 0.06)) out += '/';
  if (chance(rand, 0.03)) return out; // an unterminated tag
  return `${out}${pick(rand, ['>', '>', '>', ' >', '\n>'])}`;
}

function tagName(rand: Rand): string {
  const roll = rand();
  if (roll < 0.62) return pick(rand, keptTags);
  if (roll < 0.76) return pick(rand, removedTags);
  if (roll < 0.9) return pick(rand, otherTags);
  const name = pick(rand, keptTags);
  return chance(rand, 0.5) ? name.toUpperCase() : name[0].toUpperCase() + name.slice(1);
}

function textRun(rand: Rand): string {
  const count = 1 + int(rand, 4);
  let out = '';
  for (let i = 0; i < count; i++) out += chance(rand, 0.08) ? pick(rand, nonAsciiWords) : value(rand, textPool);
  return out;
}

function comment(rand: Rand): string {
  return pick(rand, ['<!---->', '<!-- c -->', '<!--x', '<!-->', '<!--->', '<!-- <p> -->', '<!--[if IE]><p>x</p><![endif]-->', '<![CDATA[x]]>', '<![CDATA[<p>x</p>]]>', '<!DOCTYPE html>', '<!doctype x>', '<?xml version="1.0"?>', '<!x>',
    '<!-- a --!>', '<!--\u0000-->', '<!-- --><p>', '<!--<!-- x -->-->']);
}

function rawText(rand: Rand): string {
  const tag = pick(rand, ['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'iframe', 'noembed', 'noframes', 'plaintext', 'listing', 'template', 'select', 'option', 'object']);
  const inner = pick(rand, ['', 'x', '<p>x</p>', '</p>', `</${pick(rand, keptTags)}>`, '<img src="cid:hidden">', '&amp;', '<!--', '-->', '<svg>', '</svg>', '<![CDATA[', ']]>', 'a { b: url(https://images.example/q.png) }', '</sty', '</style x>', '</script >', '\u0000', '<\u0000', '</']);
  const close = chance(rand, 0.75) ? `</${chance(rand, 0.1) ? tag.toUpperCase() : tag}${pick(rand, ['>', ' >', '/>', ''])}` : '';
  return `${startTag(rand, tag)}${inner}${close}`;
}

function foreign(rand: Rand): string {
  const inner = pick(rand, ['<style>p{}</style>', '<p>x</p>', '<a href="https://links.example/s">t</a>', '<foreignObject><p>x</p></foreignObject>', '<title><p></title>', '<![CDATA[x]]>', '<mi>x</mi>', 'x', '<desc><b>y</b></desc>', '<mglyph><style></style></mglyph>',
    '<annotation-xml encoding="text/html"><p>x</p></annotation-xml>', '<img src="https://images.example/t.png">', '<script>x</script>', '<br>', '</p>', '</br>', '<table><tr><td>x</td></tr></table>']);
  const tag = pick(rand, ['svg', 'math', 'svg', 'math', 'SVG']);
  const close = chance(rand, 0.8) ? `</${tag}>` : '';
  return `<${tag}${chance(rand, 0.3) ? ' xmlns="http://www.w3.org/2000/svg"' : ''}>${inner}${close}`;
}

function piece(rand: Rand, depth: number): string {
  const roll = rand();
  if (roll < 0.3) return textRun(rand);
  if (roll < 0.56) {
    const tag = tagName(rand);
    if (voidTags.includes(tag.toLowerCase()) || chance(rand, 0.05)) return startTag(rand, tag);
    const inner = depth < 4 && chance(rand, 0.55) ? piece(rand, depth + 1) + (chance(rand, 0.5) ? piece(rand, depth + 1) : '') : textRun(rand);
    return `${startTag(rand, tag)}${inner}${chance(rand, 0.85) ? `</${pick(rand, [tag, tag, tag, pick(rand, keptTags)])}>` : ''}`;
  }
  if (roll < 0.64) return `</${tagName(rand)}${pick(rand, ['>', ' >', '/>', ' x=1>', ''])}`;
  if (roll < 0.74) return startTag(rand, pick(rand, ['img', 'img', 'img', 'a', 'a', 'style', 'p', 'span', 'div', 'table', 'td', 'font', 'br', 'col']));
  if (roll < 0.82) return comment(rand);
  if (roll < 0.9) return rawText(rand);
  if (roll < 0.95) return foreign(rand);
  return pick(rand, ['<', '>', '&', '\u0000', '<\u0000', '</\u0000', '<a\u0000b>', '\ud83d', '\ude00', '<p\ud83d>', '<img src="x', '<a href=', '<a href=">', "<a href='>", '<!', '<!-', '</', '<p/', '<br/>', '<br />', '</br>', '</p>']);
}

function mutate(rand: Rand, html: string): string {
  const count = 1 + int(rand, 3);
  for (let i = 0; i < count && html.length; i++) {
    const at = int(rand, html.length + 1);
    switch (int(rand, 7)) {
      case 0: html = html.slice(0, at) + html.slice(at + 1 + int(rand, 6)); break;
      case 1: html = html.slice(0, at) + html.slice(Math.max(0, at - 1 - int(rand, 12)), at) + html.slice(at); break;
      case 2: html = html.slice(0, at) + pick(rand, ['<', '>', '"', "'", '&', '\u0000', '\ud83d', '\ude00', '/', '=', '-', '!', 'K', 'ſ', ' ', '﻿', ' ', ';', '#', '\\', '(', ')']) + html.slice(at); break;
      case 3: html = html.slice(0, at) + value(rand, textPool) + html.slice(at); break;
      case 4: html = html.slice(0, at) + piece(rand, 2) + html.slice(at); break;
      case 5: html = html.slice(0, at); break;
      default: html = html.slice(at); break;
    }
  }
  return html;
}

export interface HtmlCase { html: string; ri: boolean; verdict: string | undefined }

/** One sanitiser input. `corpus` is a pool of known inputs to mutate (the checked-in vectors). */
export function genHtmlCase(rand: Rand, corpus: readonly string[]): HtmlCase {
  let html: string;
  if (corpus.length > 0 && chance(rand, 0.2)) {
    html = mutate(rand, pick(rand, corpus));
  } else {
    const count = chance(rand, 0.05) ? 0 : chance(rand, 0.9) ? 1 + int(rand, 14) : 15 + int(rand, 160);
    html = '';
    for (let i = 0; i < count; i++) html += piece(rand, 0);
    if (chance(rand, 0.3)) html = mutate(rand, html);
    if (chance(rand, 0.01)) html = html.repeat(2 + int(rand, 40));
  }
  const ri = chance(rand, 0.4);
  const verdict = chance(rand, 0.2) ? pick(rand, ['phishing', 'phishing', 'Phishing', 'clean', '', 'phishing ']) : undefined;
  return { html, ri, verdict };
}

// Plain text.

const plainChars = ['a', 'b', ' ', '\n', '&', '<', '>', '"', "'", '\u0000', 'é', '߿', 'ࠀ', '￿', '😀', '\ud83d', '\ude00', '�', ' ', '﻿', 'x', 'Z', '0', '\t', '\r'];

export function genPlainText(rand: Rand): string {
  const length = chance(rand, 0.03) ? int(rand, 4000) : int(rand, 40);
  let out = '';
  for (let i = 0; i < length; i++) out += chance(rand, 0.6) ? pick(rand, plainChars.slice(0, 5)) : pick(rand, plainChars);
  return out;
}

/** Splits a text into pieces; sometimes at a surrogate pair (the text then has lone surrogates in its pieces). */
export function genPieces(rand: Rand, text: string): string[] {
  const pieces: string[] = [];
  let at = 0;
  while (at < text.length) {
    let size = 1 + int(rand, chance(rand, 0.2) ? 40 : 6);
    const high = text.charCodeAt(at + size - 1);
    if (!chance(rand, 0.05) && high >= 0xd800 && high < 0xdc00) size++;
    pieces.push(text.slice(at, at + size));
    at += size;
  }
  if (chance(rand, 0.15)) pieces.splice(int(rand, pieces.length + 1), 0, '');
  return pieces;
}

// fillRefs.

const markerPool = ['\0h0\0', '\0h1\0', '\0h2\0', '\0a0\0', '\0a1\0', '\0s0\0', '\0s2\0', '\0h00\0', '\0h000000000000000000001\0', '\0h99999999999999999999999\0', '\0h4294967296\0', '\0h9007199254740993\0',
  '\0x1\0', '\0H1\0', '\0h\0', '\0h1', 'h1\0', '\0h1\0h2\0', '\0\0h1\0', '\0h1\0\0', '\0h١\0', '\0h-1\0', '\0h1.5\0', '\0h 1\0', '\0\0', '\0', '\0a\0', '\0s1x\0', '\0h12\0', '\0h3\0'];
const literalPool = ['<p>', '</p>', 'text', ' ', '"', "'", '&', '<img', '>', 'x', 'é', '😀', '\ud83d', 'background:', ' style="', 'café ', '\n'];
const urlPool = ['https://media.example/a', 'http://media.example/b?x=1&y=2', "https://media.example/c'\"<>&", 'https://media.example/d e', 'https://media.example/\\', 'https://media.example/\u0000', 'https://media.example/é😀',
  'javascript:alert(1)', 'ftp://media.example/e', 'https://media.example/f)g', 'https://media.example/h(i', 'https://media.example/j"k', "https://media.example/l'm", 'https://media.example/</style>', 'https://media.example/%zz', 'https://media.example/\ud83d',
  'HTTPS://MEDIA.EXAMPLE/N', 'https://', 'not a url', '', null, null, 'https://media.example/' + 'z'.repeat(300), 'https://media.example/ ', 'https://[::1]/o', 'https://media.example:70000/p', 'https://u:p@media.example/q'] as const;

export interface FillCase { html: string; urls: (string | null)[]; boundKind: number }

export function genFillCase(rand: Rand): FillCase {
  const length = int(rand, chance(rand, 0.1) ? 60 : 12);
  let html = '';
  for (let i = 0; i < length; i++) html += chance(rand, 0.45) ? pick(rand, markerPool) : pick(rand, literalPool);
  if (chance(rand, 0.03)) html = html.repeat(1 + int(rand, 30));
  const urls = Array.from({ length: int(rand, 6) }, () => pick(rand, urlPool) as string | null);
  return { html, urls, boundKind: int(rand, 12) };
}

/** Candidate `maxBytes` for a filled page of `bytes` UTF-8 bytes (undefined means the unbounded overload). */
export function pickBound(kind: number, bytes: number): number | undefined {
  switch (kind) {
    case 0: return undefined;
    case 1: return bytes;
    case 2: return bytes - 1;
    case 3: return bytes + 1;
    case 4: return Math.floor(bytes / 2);
    case 5: return bytes + 0.5;
    case 6: return bytes - 0.5;
    case 7: return 0;
    case 8: return Number.NaN;
    case 9: return Number.POSITIVE_INFINITY;
    case 10: return -1;
    default: return bytes * 2 + 10;
  }
}

/** UTF-8 byte length of a JavaScript string, with a lone surrogate as U+FFFD (as TextEncoder does). */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}
