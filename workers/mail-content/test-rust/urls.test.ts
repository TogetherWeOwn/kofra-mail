// Differential tests for crates/riaklo-mail-content/src/urls.rs: the TypeScript in src/urls.ts is the spec, and
// the Rust compiled to wasm must return the same value for every input. Each case runs one input through both
// and compares. Seeds are fixed, and a failure prints the seed, the function and the escaped input.
//
// Build first: cargo build --release --target wasm32-unknown-unknown -p riaklo-mail-content
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { enableRustContent } from '../src/rust-content.ts';
import {
  cssUrl, decodeAttribute, escapeHtml, getContentId, isAnchorUrl, isDataImage, isRemoteImageUrl, isWebUrl, measureHtml, trimUrl,
  type HtmlEscape,
} from '../src/urls.ts';
import { corpusStrings } from './corpus-strings.ts';
import { installBuiltModule } from './rust-module.ts';
import { chance, esc, int, mulberry32, mutate, pick, type Rng } from './fuzz-util.ts';
import { rustUrls } from './urls-css-glue.ts';

let cases = 0;
// FUZZ_SALT shifts every seed, for a longer hunt than the fixed run; the default run is deterministic.
const SALT = Number(process.env.FUZZ_SALT ?? 0);
const seeded = (seed: number) => mulberry32(seed + SALT);
const MODES: readonly HtmlEscape[] = ['text', 'attribute', 'encodedAttribute', 'rewriterText'];

before(async () => {
  await installBuiltModule();
  enableRustContent('on');
});
after(() => console.log(`urls differential cases compared: ${cases}`));

function same(name: string, seed: number | string, input: string, ts: unknown, rust: unknown, note = ''): void {
  cases++;
  if (Object.is(ts, rust)) return;
  if (typeof ts !== 'object' || typeof rust !== 'object') {
    assert.fail(`${name} differs (seed ${seed}${SALT ? ` salt ${SALT}` : ''}) input ${esc(input)} ${note}\n  ts   = ${esc(String(ts))}\n  rust = ${esc(String(rust))}`);
  }
  assert.deepStrictEqual(rust, ts, `${name} differs (seed ${seed}${SALT ? ` salt ${SALT}` : ''}) input ${esc(input)} ${note}`);
}

/** Runs one string through every function that takes a string and compares them all. */
function allFunctions(input: string, seed: number | string): void {
  same('decodeAttribute', seed, input, decodeAttribute(input), rustUrls.decodeAttribute(input));
  same('getContentId', seed, input, getContentId(input), rustUrls.getContentId(input));
  same('trimUrl', seed, input, trimUrl(input), rustUrls.trimUrl(input));
  same('cssUrl', seed, input, cssUrl(input), rustUrls.cssUrl(input));
  same('isDataImage', seed, input, isDataImage(input), rustUrls.isDataImage(input));
  for (const mode of MODES) same(`escapeHtml(${mode})`, seed, input, escapeHtml(input, mode), rustUrls.escapeHtml(input, mode));
  hostCase(input, seed);
}

// isWebUrl and isAnchorUrl parse the host with the url crate, whose Unicode tables are newer than Node's ada. The
// Rust may only ever be stricter than the TypeScript, and only for an exotic host (non-ASCII, or an `xn--` label that
// is not valid punycode, which ada accepts). Everything else must be identical. See the divergences in the report.
let stricter = 0;
function exotic(value: string): boolean {
  const authority = value.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0] ?? '';
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  let decoded = host;
  try { decoded = decodeURIComponent(host); } catch { /* keep the raw text */ }
  return /[^\u0000-\u007f]/.test(decoded) || /(^|[.\u3002\uff0e\uff61])xn--/i.test(decoded);
}
function hostCase(value: string, seed: number | string): void {
  for (const [name, ts, rust] of [
    ['isWebUrl', isWebUrl(value), rustUrls.isWebUrl(value)],
    ['isAnchorUrl', isAnchorUrl(value), rustUrls.isAnchorUrl(value)],
    ['isRemoteImageUrl', isRemoteImageUrl(value), rustUrls.isRemoteImageUrl(value)],
  ] as const) {
    cases++;
    if (ts === rust) continue;
    if (ts && !rust && exotic(value)) { stricter++; continue; }
    assert.fail(`${name} differs (seed ${seed}${SALT ? ` salt ${SALT}` : ''}) input ${esc(value)}\n  ts   = ${ts}\n  rust = ${rust}`);
  }
}

// ---- corpus -------------------------------------------------------------------------------------------------

describe('corpus vectors', () => {
  test('every string of test/corpus/vectors.json through every function', () => {
    const strings = corpusStrings();
    assert.ok(strings.length > 300, `only ${strings.length} corpus strings`);
    for (const value of strings) {
      allFunctions(value, 'corpus');
      for (const limit of [0, 10, 100, 2048, 1e9]) for (const mode of [undefined, ...MODES]) {
        same(`measureHtml(${mode},${limit})`, 'corpus', value, measureHtml(value, limit, mode), rustUrls.measureHtml(value, limit, mode));
      }
    }
    console.log(`corpus strings: ${strings.length}`);
  });
});

// ---- named regressions --------------------------------------------------------------------------------------

describe('named regressions', () => {
  const LEGACY = `AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml GT Iacute Icirc
Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG THORN Uacute Ucirc Ugrave Uuml
Yacute aacute acirc acute aelig agrave amp aring atilde auml brvbar ccedil cedil cent copy curren deg
divide eacute ecirc egrave eth euml frac12 frac14 frac34 gt iacute icirc iexcl igrave iquest iuml laquo lt
macr micro middot nbsp not ntilde oacute ocirc ograve ordf ordm oslash otilde ouml para plusmn pound quot
raquo reg sect shy sup1 sup2 sup3 szlig thorn times uacute ucirc ugrave uml uuml yacute yen yuml`.split(/\s+/);

  test('all 106 legacy names, every continuation and every prefix, match', () => {
    assert.equal(LEGACY.length, 106);
    for (const name of LEGACY) {
      for (const tail of ['', ';', 'x', 'X', '=', '1', '-', '_', ' ', '\u0000', '\ud800', 'é', '&', ';;', 'a;', '=;']) {
        for (const text of [`&${name}${tail}`, `x&${name}${tail}y`, `&${name.toLowerCase()}${tail}`, `&${name.toUpperCase()}${tail}`, `&${name.slice(0, -1)}${tail}`, `&${name}${name}${tail}`]) {
          same('decodeAttribute', 'legacy', text, decodeAttribute(text), rustUrls.decodeAttribute(text));
        }
      }
    }
  });

  test('named references: the closed map, case variants and near misses', () => {
    for (const name of ['amp', 'AMP', 'Amp', 'lt', 'LT', 'gt', 'GT', 'quot', 'QUOT', 'apos', 'APOS', 'nbsp', 'NBSP', 'colon', 'Colon', 'sol', 'bsol', 'Tab', 'tab', 'NewLine', 'newline', 'hellip', 'copy', 'lpar', 'rpar', 'period', 'comma', 'excl']) {
      for (const text of [`&${name};`, `&${name}`, `a&${name};b`, `&${name};;`, `&${name.toUpperCase()};`, `&${name};&${name};`]) {
        same('decodeAttribute', 'named', text, decodeAttribute(text), rustUrls.decodeAttribute(text));
      }
    }
  });

  test('numeric references: huge digits, surrogates, controls and the NUL', () => {
    const texts = [
      '&#0;', '&#x0;', '&#', '&#x', '&#;', '&#x;', '&#65', '&#65;', '&#x41', '&#X41;', '&#x4g;', '&#1114111;', '&#1114112;', '&#x10ffff;', '&#x110000;',
      `&#${'9'.repeat(400)};`, `&#x${'f'.repeat(400)};`, `&#${'0'.repeat(400)}65;`, `&#x${'0'.repeat(400)}41;`, `&#${'0'.repeat(400)};`, `&#4294967360;`, `&#x100000041;`,
      '&#128;', '&#159;', '&#160;', '&#127;', '&#x80;', '&#x9f;', '&#xd7ff;', '&#xd800;', '&#xdfff;', '&#xe000;', '&#55357;&#56832;', '&#x1F600;', '&#128512;',
      '&#9;&#10;&#13;&#32;', '&#1;', '&#x1f;', '&#12345678901234567890;', '&#xFFFFFFFFFFFFFFFFFFFF;', '&#00000000000000000000000000000000000000065;',
      '&#65&#66', '&#65x', '&#65 ', '&#6a;', '&amp&#65', '&#x41&amp', '&&#65;', '&#&#65;', '&#x&#65;',
    ];
    for (const text of texts) same('decodeAttribute', 'numeric', text, decodeAttribute(text), rustUrls.decodeAttribute(text));
  });

  test('decodeAttribute passes lone surrogates, NUL and non-ASCII through untouched', () => {
    for (const text of ['\ud800', '\udc00&amp;\ud800', 'a\ud83d', '\ud83d\ude00&#x1F600;', '\u0000&amp;', '&amp;\u0000', '\u2028&lt;', 'é&eacute;', '\u212a&amp;']) {
      same('decodeAttribute', 'surrogate', text, decodeAttribute(text), rustUrls.decodeAttribute(text));
    }
  });

  test('measureHtml limits: negative, fractional, NaN, infinite, exact', () => {
    const values = ['', 'a', 'é', '\u20ac', '\ud83d\ude00', '\ud800', '\udc00', '\ud83d', '\u0000', '<&>"\'', 'a'.repeat(100), '\ud83d\ude00'.repeat(20), '\u0000'.repeat(10), '&'.repeat(30)];
    const limits = [-1, -0, -0.5, 0, 0.5, 1, 1.5, 2, 3, 4, 5, 9, 10, 11, 100, 2 ** 31, 2 ** 53, 1e300, Infinity, -Infinity, NaN, Number.MAX_VALUE, Number.MIN_VALUE];
    for (const value of values) for (const limit of limits) for (const mode of [undefined, ...MODES]) {
      same(`measureHtml(${mode},${limit})`, 'limits', value, measureHtml(value, limit, mode), rustUrls.measureHtml(value, limit, mode));
    }
    for (const value of values) for (const mode of [undefined, ...MODES]) {
      const exact = measureHtml(value, 1e9, mode) as number;
      for (const limit of [exact - 1, exact, exact + 1]) same(`measureHtml(${mode},${limit})`, 'exact', value, measureHtml(value, limit, mode), rustUrls.measureHtml(value, limit, mode));
    }
  });

  test('trimUrl strips only ASCII spaces, never other whitespace', () => {
    for (const text of ['', ' ', '  a  ', '\ta\t', '\u00a0a\u00a0', '\u3000a', ' \u3000 a \u2028 ', ' \ud800 ', 'a b', '\n a \n', '\u0000 a \u0000', '\ufeff a \ufeff']) {
      same('trimUrl', 'trim', text, trimUrl(text), rustUrls.trimUrl(text));
    }
  });

  test('cssUrl escapes quote, backslash, angle brackets, controls and DEL as lowercase hex', () => {
    for (let unit = 0; unit < 0x100; unit++) {
      const text = `a${String.fromCharCode(unit)}b`;
      same('cssUrl', 'cssurl', text, cssUrl(text), rustUrls.cssUrl(text));
    }
    for (const text of ['"\\<>', '\u007f\u0000\u001f\u0020', '\ud800"', 'https://x/a"b', '\u2028', '\u0085']) same('cssUrl', 'cssurl', text, cssUrl(text), rustUrls.cssUrl(text));
  });

  test('getContentId: percent decoding that throws, overlongs, surrogates and the bad characters', () => {
    const ids = [
      '', '%', '%4', '%41', '%zz', '%c3', '%c3%a9', '%c0%af', '%c0%80', '%e0%80%80', '%e0%9f%bf', '%ed%a0%80', '%ed%bf%bf', '%ed%9f%bf', '%ee%80%80',
      '%f0%80%80%80', '%f0%8f%bf%bf', '%f0%90%80%80', '%f4%8f%bf%bf', '%f4%90%80%80', '%f5%80%80%80', '%f8%88%80%80%80', '%ff', '%fe', '%80', '%bf', '%c3%28',
      '%e2%82', '%e2%82%ac', '%e2%28%a1', '%f0%9f%98%80', '%f0%9f%98', '%f0%9f%98%00', '%00', '%0a', '%0d', '%20', '%7f', '%c2%80', '%c2%85', '%c2%9f', '%c2%a0',
      '%3c', '%3e', '%3C', '<', '>', 'a b', 'a\tb', 'a\\b', '%5c', '\ud800', '%ed%a0%80\ud800', 'é%41', '\u0085', '\u2028', 'a%2', 'a%%41', '%41%', '%2541',
      '%E3%80%82', '%EF%BF%BD', '%ef%bf%be', '%f0%9f', 'x'.repeat(5000), '%41'.repeat(3000),
    ];
    for (const id of ids) for (const prefix of ['cid:', 'CID:', 'Cid:', 'cid', 'cid;', ' cid:', 'ci\u0064:', '\u212aid:']) {
      const text = prefix + id;
      same('getContentId', 'cid', text, getContentId(text), rustUrls.getContentId(text));
    }
  });

  test('isDataImage: forgiving base64, padding, length limits and line terminators', () => {
    const kinds = ['png', 'PNG', 'jpeg', 'JPEG', 'gif', 'webp', 'WebP', 'jpg', 'svg+xml', 'bmp', 'png ', ''];
    const payloads = ['QUJD', 'QUJDRA==', 'QUJDRA=', 'QUJDRA', 'QUJDR', 'QUJDRAA=', 'QQ==', 'QQ=', 'QQ', 'Q', 'QQ===', '====', '=', 'A===', 'AA==', 'AAA=', 'AAA', '', '+/+/', '-_-_', 'QUJD\nRA==', 'QUJD RA==', 'QU JD', ' QUJD', 'QUJD ', 'QUJD=Q==', 'a'.repeat(87380), 'a'.repeat(87381), 'a'.repeat(87384), 'a'.repeat(87385), `${'a'.repeat(87382)}==`, `${'a'.repeat(87383)}=`, `${'a'.repeat(87380)}=`, 'a'.repeat(87388), '\u0000', '\ud800', 'QUJD\u2028', 'QUJD\u2029', 'QUJD\r', 'QUJD\u0085', 'QUJ\u00e9', 'ＱＵＪＤ', 'QUJD\u212a'];
    for (const kind of kinds) for (const base of [';base64', ';BASE64', ';Base64', ';base64 ', '; base64', '']) for (const payload of payloads) {
      const text = `data:image/${kind}${base},${payload}`;
      same('isDataImage', 'data', text.length > 200 ? text.slice(0, 40) : text, isDataImage(text), rustUrls.isDataImage(text), `(${text.length} units)`);
    }
    const plain = ['%41', '%4', '%', '%zz', '%41%42', 'a%20b', 'a b', "a!$&'()*+,./:;=?_~-b", 'a#b', 'a@b', 'a[b', 'a"b', 'a<b', 'a\\b', 'é', '%c3%a9', '%'.repeat(10), '%41'.repeat(21845), '%41'.repeat(21846), `${'a'.repeat(65536)}`, `${'a'.repeat(65537)}`, `${'%41'.repeat(65536)}`, `${'%41'.repeat(65537)}`, `${'%41'.repeat(30000)}${'a'.repeat(35536)}`, `${'%41'.repeat(30000)}${'a'.repeat(35537)}`, 'a\n', 'a\r', 'a\u2028', '\n', 'a%4', 'a%G1'];
    for (const kind of ['png', 'gif']) for (const payload of plain) {
      const text = `data:image/${kind},${payload}`;
      same('isDataImage', 'data', text.length > 200 ? text.slice(0, 40) : text, isDataImage(text), rustUrls.isDataImage(text), `(${text.length} units)`);
    }
    const over = `data:image/png;base64,${'a'.repeat(196640 - 'data:image/png;base64,'.length)}`;
    for (const extra of [-1, 0, 1, 2]) {
      const text = extra < 0 ? over.slice(0, -1) : over + 'a'.repeat(extra);
      same('isDataImage', 'limit', text.slice(0, 40), isDataImage(text), rustUrls.isDataImage(text), `(${text.length} units)`);
    }
  });

  test('isWebUrl and isAnchorUrl: scheme prefix, bad characters, case, and the host cases', () => {
    const urls = [
      'http://a', 'http://a/', 'https://a', 'HTTP://A', 'HtTpS://a.b', 'http:/a', 'http:a', 'http://', 'http:///a', 'http://\\a', 'https:// a', 'http://a b', 'http://a\tb', 'http://a\u0000b',
      'http://a\u007fb', 'http://a\u0080b', 'http://a\u009fb', 'http://a\u00a0b', 'http://a\u2028b', 'http://a\\b', 'http://a/\\b', 'http://a/b\\', 'ftp://a', 'javascript:alert(1)', 'data:text/html,a',
      'mailto:a@b', 'MAILTO:a@b', 'mailto:', 'mailto:?', 'mailto:?subject=x', 'mailto:a?b', 'mailto:a b', 'mailto://a', 'mailto://@', 'mailto://:@', 'mailto://:80', 'mailto://a@', 'mailto://a@:80', 'mailto://\u0558', 'mailto://a@\u0558', 'mailto://xn--a', 'mailto://[::1]', 'mailto://a:80', 'mailto:/a', 'mailto:\u0000', 'mailto:\u0080', 'mailto:\ud800', 'mailto:é', 'mailto:a@b\\',
      'http://a:80', 'http://a:0', 'http://a:65535', 'http://a:65536', 'http://a:99999999999999999999', 'http://a:-1', 'http://a:a', 'http://a:', 'http://a::80', 'http://:80', 'http://@a', 'http://a@', 'http://@',
      'http://u:p@a', 'http://u:p@a:80', 'http://a@b@c', 'http://[::1]', 'http://[::1]:80', 'http://[::]', 'http://[1:2:3:4:5:6:7:8]', 'http://[1:2:3:4:5:6:7:8:9]', 'http://[::g]', 'http://[::1', 'http://::1]', 'http://[]', 'http://[::ffff:1.2.3.4]',
      'http://[fe80::1%25eth0]', 'http://[v1.x]', 'http://1.2.3.4', 'http://1.2.3', 'http://1.2', 'http://1', 'http://0x7f.1', 'http://0x7f000001', 'http://0177.0.0.1', 'http://256.1.1.1', 'http://1.2.3.256', 'http://4294967295', 'http://4294967296',
      'http://99999999999', 'http://0x', 'http://0xg', 'http://1.2.3.4.5', 'http://1.2.3.4.', 'http://08', 'http://0.0.0.0', 'http://1e3', 'http://a.b.c.', 'http://a..b', 'http://.a', 'http://-a', 'http://a-', 'http://a_b', 'http://a%41', 'http://%41', 'http://%zz', 'http://a%',
      'http://a%2e%2e', 'http://%00', 'http://a%00b', 'http://a<b', 'http://a>b', 'http://a^b', 'http://a|b', 'http://a"b', 'http://a`b', 'http://a{b}', 'http://a?b', 'http://a#b', 'http://a*b', 'http://a!b', "http://a'b", 'http://a$b', 'http://a;b', 'http://a=b', 'http://a,b', 'http://a(b)',
      'http://xn--', 'http://xn--a', 'http://xn--0', 'http://xn---', 'http://xn--a-', 'http://xn--80ak6aa92e.com', 'http://xn--bcher-kva.example', 'http://XN--BCHER-KVA.example', 'http://xn--ls8h', 'http://xn--zca', 'http://xn--\u00fc', 'http://b\u00fccher.example', 'http://\u00df', 'http://\u03c2', 'http://\u0131',
      'http://\uff21', 'http://\uff41\uff42', 'http://\u2460', 'http://a\u00adb', 'http://\u00ad', 'http://a\u200db', 'http://a\u200cb', 'http://\u200d', 'http://a\u3002b', 'http://a\uff0eb', 'http://a\uff61b', 'http://a\u2024b', 'http://\u3002', 'http://a.\u3002',
      'http://\ud83d\ude00', 'http://\ud800', 'http://a\udc00b', 'http://\u0558', 'http://a\u0558b', 'http://\u0870', 'http://\u0640', 'http://\u0301a', 'http://\u212a', 'http://\u212aa', 'http://K', 'http://\ufdfd', 'http://\ufffd', 'http://a\ufe0fb', 'http://\u180e', 'http://\u1ac1',
      'http://\u06f0', 'http://\u05d0', 'http://\u05d01', 'http://1\u05d0', 'http://\u05d0.1', 'http://a\u0301', 'http://\u094d\u200d', 'http://\u0915\u094d\u200d', 'http://\u0915\u094d\u200c', 'http://\u0915\u094d',
      'http://%e3%80%82', 'http://a%e3%80%82b', 'http://%c2%ad', 'http://%ef%bf%bd', 'http://%ef%bc%8e', 'http://%e0%b1%98', 'http://%e1%ab%9e', 'http://%ed%a0%80', 'http://%c3', 'http://%f0%9f%98%80', 'http://a/%e1%ab%9e', 'http://a?\u0558', 'http://a#\u0558', 'http://u\u0558@a', 'http://a:\u0558',
    ];
    for (const value of urls) {
      for (const text of [value, `${value}/x`, `${value}?q`, `${value}#f`, `${value}\\`, ` ${value}`, `${value} `]) hostCase(text, 'named');
    }
    for (const length of [2040, 2041, 2047, 2048, 2049, 2050]) {
      const text = `http://a/${'b'.repeat(length - 9)}`;
      same('isRemoteImageUrl', 'length', text.slice(0, 20), isRemoteImageUrl(text), rustUrls.isRemoteImageUrl(text), `(${text.length} units)`);
      const wide = `http://a/${'\u00e9'.repeat(Math.floor((length - 9) / 2) + 1)}`;
      same('isRemoteImageUrl', 'length', wide.slice(0, 20), isRemoteImageUrl(wide), rustUrls.isRemoteImageUrl(wide), `(${wide.length} units)`);
      const bytes = `http://a/${'\ud83d\ude00'.repeat(Math.floor((length - 9) / 2))}`;
      same('isRemoteImageUrl', 'length', bytes.slice(0, 20), isRemoteImageUrl(bytes), rustUrls.isRemoteImageUrl(bytes), `(${bytes.length} units)`);
    }
  });

  test('the documented host differences: the Rust is never more permissive than the TypeScript', () => {
    // Inputs where Node's ada accepts a host that the url crate refuses (invalid punycode labels, bidi and joiner
    // rules). The Rust refusing is a dropped link; the Rust accepting what the TypeScript refuses is a bug.
    const known = ['http://xn--a/', 'http://xn--0/', 'http://xn---/', 'http://xn--a-/', 'http://xn--ls8h/', 'http://xn--bcher-kva0x/', 'http://\u0640/', 'http://a\u05d0.1/', 'http://\u0915\u094d\u200c/'];
    for (const value of known) {
      const ts = isWebUrl(value), rust = rustUrls.isWebUrl(value);
      assert.ok(!rust || ts, `the Rust accepts what the TypeScript refuses: ${esc(value)}`);
    }
  });
});

// ---- fuzzers ------------------------------------------------------------------------------------------------

const LONE = ['\ud800', '\udbff', '\udc00', '\udfff', '\ud83d', '\ude00'];
const UNICODE_WS = ['\u00a0', '\u1680', '\u2000', '\u2003', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff', '\u0085', '\u180e', '\u200b', '\u0009', '\u000b', '\u000c', '\u000d', '\u000a', ' '];

describe('decodeAttribute fuzz', () => {
  const names = ['amp', 'AMP', 'Amp', 'lt', 'gt', 'quot', 'apos', 'nbsp', 'colon', 'sol', 'bsol', 'Tab', 'NewLine', 'not', 'notin', 'notit', 'copy', 'copyx', 'eacute', 'szlig', 'ampere', 'frac12', 'frac1', 'sup2', 'sup', 'para', 'times', 'timesb', 'hellip', 'x', 'a1', 'A', 'lang', 'rang', 'uml', 'umlaut', 'yen', 'yuml', 'yumlx', 'ouml', 'REG', 'Reg', 'reg', 'shy', 'THORN', 'thorn', 'Thorn', 'eth', 'ETH'];
  const pieces: string[] = [
    '&', '&', '&', '&#', '&#x', '&#X', '&#0', '&#x0', ';', ';', '=', ' ', 'a', 'Z', '1', 'f', 'g', '-', '_', '%', '#', 'x', 'X', '\u0000', '\u00e9', '\u212a', '\u2028', '\u00a0', '\u3000', ...LONE, '\ud83d\ude00',
    '9'.repeat(25), 'f'.repeat(25), '0'.repeat(30), '1114111', '1114112', 'd800', 'dfff', '10ffff', '110000', '128', '159', '127', '65', '41', '80', '9f', '7f',
    ...names.map(name => `&${name}`), ...names.map(name => `&${name};`),
  ];
  test('grammar and mutation cases', () => {
    for (const seed of [11, 12, 13]) {
      const rng = seeded(seed);
      for (let i = 0; i < 10_000; i++) {
        let text = '';
        for (let n = int(rng, 8); n >= 0; n--) text += pick(rng, pieces);
        if (chance(rng, 0.5)) text = mutate(rng, text, pieces);
        if (chance(rng, 0.2)) text = mutate(rng, text, pieces);
        same('decodeAttribute', seed, text, decodeAttribute(text), rustUrls.decodeAttribute(text));
      }
    }
  });
});

describe('escapeHtml and measureHtml fuzz', () => {
  const pieces = ['&', '<', '>', '"', "'", '\u0000', 'a', ' ', '\u00e9', '\u07ff', '\u0800', '\u20ac', '\uffff', '\ufffd', '\ud83d\ude00', '\u{10ffff}', ...LONE, '&amp;', '\n', '\u2028'];
  test('grammar cases', () => {
    for (const seed of [21, 22]) {
      const rng = seeded(seed);
      for (let i = 0; i < 8_000; i++) {
        let text = '';
        for (let n = int(rng, 14); n > 0; n--) text += pick(rng, pieces);
        const mode = pick(rng, MODES);
        same(`escapeHtml(${mode})`, seed, text, escapeHtml(text, mode), rustUrls.escapeHtml(text, mode));
        const exact = measureHtml(text, 1e9, mode) as number;
        const limit = pick(rng, [exact - 1, exact, exact + 1, exact / 2, int(rng, 40) - 3, -1, NaN, Infinity, text.length, text.length - 1, text.length + 0.5]);
        const m = chance(rng, 0.2) ? undefined : mode;
        same(`measureHtml(${m},${limit})`, seed, text, measureHtml(text, limit, m), rustUrls.measureHtml(text, limit, m));
      }
    }
  });
});

describe('trimUrl and cssUrl fuzz', () => {
  const pieces = [' ', ' ', '  ', 'a', 'http://x', '"', '\\', '<', '>', '\u0000', '\u0001', '\u001f', '\u007f', '\u0080', '\u00a0', '\u3000', '\t', '\n', '\u2028', '\ud800', '\ude00', '\u00e9', '/', '?', '#', ...UNICODE_WS];
  test('grammar cases', () => {
    const rng = seeded(31);
    for (let i = 0; i < 10_000; i++) {
      let text = '';
      for (let n = int(rng, 10); n > 0; n--) text += pick(rng, pieces);
      same('trimUrl', 31, text, trimUrl(text), rustUrls.trimUrl(text));
      same('cssUrl', 31, text, cssUrl(text), rustUrls.cssUrl(text));
    }
  });
});

describe('getContentId fuzz', () => {
  const escapes = ['%41', '%7e', '%c3%a9', '%e2%82%ac', '%f0%9f%98%80', '%c0%af', '%ed%a0%80', '%f4%90%80%80', '%e0%80%80', '%c3', '%e2%82', '%f0%9f%98', '%ff', '%80', '%00', '%0a', '%7f', '%c2%85', '%c2%a0', '%3c', '%3e', '%5c', '%20', '%25', '%', '%4', '%g1', '%G1', '%%', '%E3%80%82', '%f0%90%80%80', '%f4%8f%bf%bf', '%ed%9f%bf', '%ee%80%80', '%f0%8f%bf%bf'];
  const pieces = [...escapes, ...escapes, 'a', 'Z', '-', '_', '.', '@', 'x'.repeat(40), '<', '>', ' ', '\u00e9', '\u0085', '\u2028', '\u0000', '\\', ...LONE, '\ud83d\ude00'];
  test('grammar and mutation cases', () => {
    for (const seed of [41, 42]) {
      const rng = seeded(seed);
      for (let i = 0; i < 9_000; i++) {
        let text = pick(rng, ['cid:', 'cid:', 'cid:', 'CID:', 'cid', '']);
        for (let n = int(rng, 7); n >= 0; n--) text += pick(rng, pieces);
        if (chance(rng, 0.4)) text = mutate(rng, text, pieces);
        same('getContentId', seed, text, getContentId(text), rustUrls.getContentId(text));
      }
    }
  });
});

describe('isDataImage fuzz', () => {
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const plainSet = "abcXYZ019!$&'()*+,./:;=?_~-";
  test('grammar and mutation cases', () => {
    for (const seed of [51, 52, 53]) {
      const rng = seeded(seed);
      for (let i = 0; i < 9_000; i++) {
        const base64 = chance(rng, 0.6);
        const kind = pick(rng, ['png', 'jpeg', 'gif', 'webp', 'PNG', 'JpEg', 'svg+xml', 'jpg', 'png ']);
        let payload = '';
        const count = pick(rng, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 16, 17, 40, 100, 1000]);
        for (let n = 0; n < count; n++) payload += base64 ? b64[int(rng, 64)] : chance(rng, 0.25) ? `%${'0123456789abcdefABCDEF'[int(rng, 22)]}${'0123456789abcdefABCDEF'[int(rng, 22)]}` : plainSet[int(rng, plainSet.length)];
        if (base64 && chance(rng, 0.5)) payload += pick(rng, ['=', '==', '===', '=a', '= ']);
        let text = `data:image/${kind}${base64 ? pick(rng, [';base64', ';base64', ';BASE64', ';base64;', '; base64']) : ''},${payload}`;
        const edits = int(rng, 3);
        for (let n = 0; n < edits; n++) text = mutate(rng, text, ['%', '%4', '%zz', '=', ' ', '\n', '\r', '\u2028', '\u2029', '\u0085', '\u00a0', '\u0000', '\ud800', '\u00e9', '-', '_', ',', ';', '/', '+', '\u0300', ...UNICODE_WS]);
        same('isDataImage', seed, text, isDataImage(text), rustUrls.isDataImage(text));
      }
    }
  });
  test('payloads at the length limits', () => {
    const rng = seeded(54);
    for (let i = 0; i < 60; i++) {
      const length = pick(rng, [87379, 87380, 87381, 87383, 87384, 87385, 87387, 87388, 65535, 65536, 65537]);
      let payload = 'A'.repeat(length - 2);
      payload += pick(rng, ['AA', 'A=', '==', 'Aa', '+/']);
      const text = `data:image/png;base64,${payload}`;
      same('isDataImage', 54, text.slice(0, 30), isDataImage(text), rustUrls.isDataImage(text), `(${text.length} units)`);
    }
  });
});

// Host-shaped values: labels, dots, digits in every radix, brackets, ports, credentials, percent escapes and
// non-ASCII code points around the IDNA rules.
describe('isWebUrl, isAnchorUrl and isRemoteImageUrl host fuzz', () => {
  const labels = ['a', 'example', 'xn--', 'xn--a', 'xn--80ak6aa92e', 'xn--bcher-kva', 'xn--0', 'xn--a-', 'xn---', 'b\u00fccher', '\u00df', '\u03c2', '\u0131', '\u212a', '\uff21', '\uff41', '\u2460', '\u00ad', '\u200d', '\u200c', '\u3002', '\uff0e', '\uff61', '\u2488', '\u0660', '\u06f0', '\u0640', '\u05d0', '\u0301', '\u00e1', '\u0e01', ...LONE, '\ud83d\ude00', '\u1e9e', '\ufdfd', '\u2150', '\u1100', '\u09cb', '\u0915\u094d', '\u0915\u094d\u200d', '\u0915\u094d\u200c', '\u02b0', '\ud835\udc00', '\ufe0f', '\u180e', ' ', '\u0000', '0', '1', '00', '07', '08', '0x', '0x7f', '0X1', '0xGG', '1e3', '256', '4294967295', '4294967296', '99999999999', '0.0.0.1', '127', '-', '--', 'a-', '-a', 'a--b', 'XN--A', 'Xn--a', 'xn--zca', 'xn--e1a', 'a_b', 'a%41', '%', '%zz', '%25', '%2e', '%2E', '%00', '%e3%80%82', '%c2%ad', '%ef%bc%8e', '%EF%BF%BD', '%e0%b1%98', '%e1%ab%9e', '\ufffd', '\u0558', '\u0870', '\u1ac1', '\u2e60', '\ud80c\udc00', '\u{20000}', '\u{31350}', '\u{323af}', '\u{e0100}', '\u{1e030}'];
  const seps = ['.', '.', '.', '\u3002', '\uff0e', '\uff61', '..', ':', '%2e', '\u2024'];
  const v6 = ['::1', '::', '1::', '1:2:3:4:5:6:7:8', '::ffff:1.2.3.4', '::1.2.3.4', '1:2:3:4:5:6:7::', '::g', '1::2::3', 'fe80::1%25eth0', '', '1:2:3:4:5:6:7:8:9', '::0x1', '::01.2.3.4', '[::1]', '1.2.3.4', '::1.2.3', '2001:db8::1', '12345::', '::1:', '1::1.2.3.4.5', 'v1.x', '0:0:0:0:0:0:0:0'];
  const ports = ['', '', '', ':', ':80', ':0', ':65535', ':65536', ':00080', ':99999999999999999999', ':a', ':8a', ':\u0661', ':-1', ':443:', '::'];
  const users = ['', '', '', 'u@', 'u:p@', '@', ':@', 'a@b@', '%40@', '\ud800@', '\u0558@'];
  const tails = ['', '', '/', '/x', '?q', '#f', '?', '#', '/%', '/\u00e9', '?\ud800', '/\u0558', '\\', '/ ', '/\u0000'];
  function host(rng: Rng): string {
    let s = '';
    for (let i = 1 + int(rng, 4); i > 0; i--) {
      if (s) s += pick(rng, seps);
      for (let j = 1 + int(rng, 2); j > 0; j--) s += pick(rng, labels);
    }
    if (chance(rng, 0.1)) s += '.';
    if (chance(rng, 0.12)) s = `[${pick(rng, v6)}${chance(rng, 0.9) ? ']' : ''}`;
    return s;
  }
  test('web urls with credentials, ports and tails', () => {
    for (const seed of [61, 62, 63, 64, 65]) {
      const rng = seeded(seed);
      for (let i = 0; i < 10_000; i++) {
        let text = `${pick(rng, ['http', 'http', 'https', 'HTTP', 'Https'])}://${pick(rng, users)}${host(rng)}${pick(rng, ports)}${pick(rng, tails)}`;
        if (chance(rng, 0.15)) text = mutate(rng, text, ['/', ':', '@', '.', '%', '[', ']', '\u0558', ' ', '\\', '\u00ad', '\u3002']);
        hostCase(text, seed);
      }
    }
  });
  test('anchor urls: mailto forms and scheme shapes', () => {
    const rng = seeded(66);
    const schemes = ['mailto:', 'MAILTO:', 'Mailto:', 'mailto:/', 'mailto://', 'mailto:?', 'mailto:a?', 'mailto', 'mailt:', 'http:', 'https:', 'HTTP://', 'http:/', 'http:///', 'javascript:', 'tel:', 'data:', 'file://', 'ws://', ''];
    const bodies = ['a@b', 'a@b.c', 'u@example', '@', 'a', '', 'a b', 'a?b', '?x', 'a,b@c', '%41@b', '\u00e9@b', '\u0558@b', 'a@b\\c', 'a@\u0558', '//a', '/a', 'a@[::1]', 'a@\u3002', 'a\u0000b', 'a\u0085b', 'a\u2028b', ...LONE.map(unit => `a${unit}`), 'x@xn--a', 'x@xn--80ak6aa92e.com'];
    for (let i = 0; i < 25_000; i++) {
      let text = `${pick(rng, schemes)}${pick(rng, bodies)}${chance(rng, 0.3) ? pick(rng, tails) : ''}`;
      if (chance(rng, 0.3)) text = mutate(rng, text, [...bodies, ':', '/', '?', '@']);
      hostCase(text, 66);
    }
  });
  test('every control, space and backslash inside a host-shaped url', () => {
    for (let unit = 0; unit < 0xa0; unit++) {
      const c = String.fromCharCode(unit);
      for (const text of [`http://a${c}b/`, `http://${c}a/`, `http://a/${c}`, `http://a?${c}`, `http://a#${c}`, `mailto:a${c}b`, `${c}http://a`, `http://a${c}`]) hostCase(text, 'controls');
    }
  });
  test('the Rust is never more permissive and almost always equal', () => {
    console.log(`isWebUrl/isAnchorUrl cases where the Rust is stricter on an exotic host: ${stricter}`);
  });
});

describe('general string fuzz through every function', () => {
  const pieces = ['http://', 'https://', 'mailto:', 'cid:', 'data:image/png;base64,', 'data:image/png,', '&amp;', '&#65;', '%41', '%c3%a9', 'a', 'b.c', '/', '?', '#', ':', '@', '=', ' ', '\u00a0', '\u0000', '\u0085', '\u2028', '\u00e9', '\\', '<', '>', '"', "'", '&', ';', ...LONE];
  test('grammar and mutation cases', () => {
    for (const seed of [71, 72]) {
      const rng = seeded(seed);
      for (let i = 0; i < 4_000; i++) {
        let text = '';
        for (let n = int(rng, 8); n >= 0; n--) text += pick(rng, pieces);
        if (chance(rng, 0.4)) text = mutate(rng, text, pieces);
        allFunctions(text, seed);
      }
    }
  });
});
