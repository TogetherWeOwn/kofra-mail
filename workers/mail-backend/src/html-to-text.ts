// @ts-expect-error -- postal-mime does not export or type this module; its entity decoding is linear and reused as is.
import { decodeHTMLEntities as decodeEntities } from '../node_modules/postal-mime/src/text-format.js';
const decodeHTMLEntities = decodeEntities as (str: string) => string;

// PostalMime 2.7.6's htmlToText (src/text-format.js, pinned) in linear time.
// Its regular expressions backtrack: an HTML part dense with '<', '<!--',
// '<script' or '<a ... href=' takes time quadratic or cubic in its length (a
// 32 KiB one, over 30 s), because each failed match is retried at the next
// position. Each step below gives the same result as the expression it names,
// scanning forward only; the steps that cannot backtrack are the expressions
// themselves. The equivalence test fuzzes every step against PostalMime.

const WORD = /[A-Za-z0-9_]/;
// A character `.` does not match.
const TERMINATOR = /[\n\r\u2028\u2029]/g;
// JavaScript's \s, by UTF-16 code unit.
const isSpace = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;

// Whether `word` (lower-case ASCII) is at `at`, ASCII case-insensitively (as
// /i folds without the u flag) or exactly, and is followed by \b (it ends with
// a word character, so: no word character next).
function startsWith(s: string, at: number, word: string, fold = true): boolean {
  if (at + word.length > s.length) return false;
  for (let i = 0; i < word.length; i++) {
    let c = s.charCodeAt(at + i);
    if (fold && c >= 0x41 && c <= 0x5a) c += 0x20;
    if (c !== word.charCodeAt(i)) return false;
  }
  return true;
}
const boundaryAt = (s: string, at: number) => at >= s.length || !WORD.test(s[at]);
const tag = (s: string, at: number, word: string, fold = true) => startsWith(s, at, word, fold) && boundaryAt(s, at + word.length);

// First index of `find` at or after `from`, for calls whose `from` never
// decreases: the search resumes where the last one stopped.
function forward(s: string, find: (from: number) => number) {
  let searched = -1;
  let found = -1;
  return (from: number): number => {
    if (searched >= 0 && from >= searched && (found < 0 || from <= found)) return found;
    searched = from;
    found = find(from);
    return found;
  };
}
const indexer = (s: string, needle: string) => forward(s, from => s.indexOf(needle, from));
function terminators(s: string) {
  return forward(s, from => {
    TERMINATOR.lastIndex = from;
    return TERMINATOR.exec(s)?.index ?? -1;
  });
}

// /<prefix\b[^>]*>/g: `test(s, x)` says whether a match can start at the '<' at
// x; the match ends at the next '>'. `after` extends a match past it.
function tags(s: string, test: (s: string, x: number) => boolean, replacement: string, after?: (s: string, end: number) => number): string {
  const nextGt = indexer(s, '>');
  let out = '';
  let at = 0;
  for (let x = s.indexOf('<'); x >= 0; x = s.indexOf('<', x + 1)) {
    if (!test(s, x)) continue;
    const gt = nextGt(x + 1);
    // No '>' after this '<', so none after any later one.
    if (gt < 0) break;
    const end = after ? after(s, gt + 1) : gt + 1;
    out += s.slice(at, x) + replacement;
    at = end;
    x = end - 1;
  }
  return at ? out + s.slice(at) : s;
}

// /<\!\-\-.*?\-\->/gi → ' '
function comments(s: string): string {
  const close = indexer(s, '-->');
  const terminator = terminators(s);
  let out = '';
  let at = 0;
  for (let x = s.indexOf('<!--'); x >= 0; x = s.indexOf('<!--', x + 1)) {
    const end = close(x + 4);
    if (end < 0) break;
    const line = terminator(x + 4);
    if (line >= 0 && line < end) continue;
    out += s.slice(at, x) + ' ';
    at = end + 3;
    x = end + 2;
  }
  return at ? out + s.slice(at) : s;
}

// /<script\b[^>]*>.*?<\/script\b[^>]*>/gi → ' '
function scripts(s: string): string {
  const nextGt = indexer(s, '>');
  const terminator = terminators(s);
  // The first '</script' with \b at or after `from`.
  const closing = forward(s, from => {
    for (let q = s.indexOf('<', from); q >= 0; q = s.indexOf('<', q + 1)) if (tag(s, q, '</script')) return q;
    return -1;
  });
  let out = '';
  let at = 0;
  for (let x = s.indexOf('<'); x >= 0; x = s.indexOf('<', x + 1)) {
    if (!tag(s, x, '<script')) continue;
    const open = nextGt(x + 7);
    if (open < 0) break;
    const q = closing(open + 1);
    if (q < 0) break;
    const line = terminator(open + 1);
    if (line >= 0 && line < q) continue;
    const end = nextGt(q + 8);
    if (end < 0) break;
    out += s.slice(at, x) + ' ';
    at = end + 1;
    x = end;
  }
  return at ? out + s.slice(at) : s;
}

// /^.*<word\b[^>]*>/i → '': the last such tag on the first line with a '>' after it.
function cutBefore(s: string, word: string): string {
  TERMINATOR.lastIndex = 0;
  const line = TERMINATOR.exec(s)?.index ?? s.length;
  const last = s.lastIndexOf('>');
  for (let p = s.lastIndexOf('<', Math.min(line, last) - 1); p >= 0; p = p ? s.lastIndexOf('<', p - 1) : -1) {
    if (tag(s, p, word)) return s.slice(s.indexOf('>', p + word.length) + 1);
  }
  return s;
}

// /<\/word\b[^>]*>.*$/i → '': the first such tag whose '>' has no line terminator after it.
function cutFrom(s: string, word: string): string {
  let last = -1;
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s.charCodeAt(i);
    if (c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029) { last = i; break; }
  }
  const nextGt = indexer(s, '>');
  for (let x = s.indexOf('<'); x >= 0; x = s.indexOf('<', x + 1)) {
    if (!tag(s, x, word)) continue;
    const gt = nextGt(x + word.length);
    if (gt < 0) break;
    if (last <= gt) return s.slice(0, x);
  }
  return s;
}

// /<a\b[^>]*href\s*=\s*["']?([^\s"']+)[^>]*>/gi → ' ($1) '
const isValue = (c: number) => !isSpace(c) && c !== 0x22 && c !== 0x27;
function links(s: string): string {
  const nextGt = indexer(s, '>');
  let out = '';
  let at = 0;
  for (let x = s.indexOf('<'); x >= 0; x = s.indexOf('<', x + 1)) {
    if (!tag(s, x, '<a')) continue;
    const gt = nextGt(x + 2);
    if (gt < 0) break;
    // [^>]* is greedy: the last 'href' before the '>' that completes a match wins.
    let match: { end: number; value: string } | null = null;
    for (let h = gt - 4; h >= x + 2 && !match; h--) {
      if (!startsWith(s, h, 'href')) continue;
      let j = h + 4;
      while (j < s.length && isSpace(s.charCodeAt(j))) j++;
      if (s.charCodeAt(j) !== 0x3d) continue;
      j++;
      while (j < s.length && isSpace(s.charCodeAt(j))) j++;
      const quoted = s.charCodeAt(j) === 0x22 || s.charCodeAt(j) === 0x27;
      const v = quoted ? j + 1 : j;
      let r = v;
      while (r < s.length && isValue(s.charCodeAt(r))) r++;
      if (r === v) continue;
      // The capture is as long as a '>' still follows it, at least one character.
      const after = s.indexOf('>', r);
      if (after >= 0) match = { end: after + 1, value: s.slice(v, r) };
      else {
        const inside = s.lastIndexOf('>', r - 1);
        if (inside > v) match = { end: inside + 1, value: s.slice(v, inside) };
      }
    }
    if (!match) {
      // Every candidate before this '>' tries the same 'href's.
      x = gt;
      continue;
    }
    out += `${s.slice(at, x)} (${match.value}) `;
    at = match.end;
    x = match.end - 1;
  }
  return at ? out + s.slice(at) : s;
}

const optionalSlash = (s: string, at: number) => s.charCodeAt(at) === 0x2f ? at + 1 : at;
const anyTag = (words: readonly string[]) => (s: string, x: number) => {
  const at = optionalSlash(s, x + 1);
  return words.some(word => tag(s, at, word));
};
const blocks = anyTag(['p', 'div', 'table', 'tr', 'td', 'th']);
const inline = anyTag(['span', 'em', 'i', 'strong', 'b', 'u', 'a']);

export function htmlToText(input: string): string {
  let str = input.replace(/\r?\n/g, '\u0001');
  str = comments(str);
  str = tags(str, (s, x) => tag(s, x + 1, 'br'), '\n');
  str = tags(str, blocks, '\n\n');
  str = scripts(str);
  str = cutBefore(str, '<body');
  str = cutBefore(str, '</head');
  str = cutBefore(str, '<!doctype');
  str = cutFrom(str, '</body');
  str = cutFrom(str, '</html');
  str = links(str);
  str = tags(str, inline, '');
  // [\n\u0001\s]* after the '>'.
  str = tags(str, (s, x) => tag(s, x + 1, 'li'), '* ', (s, end) => {
    while (end < s.length && (isSpace(s.charCodeAt(end)) || s.charCodeAt(end) === 1)) end++;
    return end;
  });
  str = tags(str, (s, x) => tag(s, x + 1, 'hr', false), '\n-------------\n');
  str = tags(str, () => true, ' ');
  str = str
    .replace(/\u0001/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/^\s+$/gm, '')
    .replace(/\n\n+/g, '\n\n')
    .replace(/^\n+/, '\n')
    .replace(/\n+$/, '\n');
  return decodeHTMLEntities(str);
}
