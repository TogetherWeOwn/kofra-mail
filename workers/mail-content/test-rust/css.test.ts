// Differential tests for crates/riaklo-mail-content/src/css.rs: sanitiseCss in src/css.ts is the spec, and the
// Rust compiled to wasm must return the same parts for every input, inline and as a stylesheet. Seeds are fixed;
// a failure prints the seed, the mode and the escaped input.
//
// Build first: cargo build --release --target wasm32-unknown-unknown -p riaklo-mail-content
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { enableRustContent } from '../src/rust-content.ts';
import { sanitiseCss } from '../src/css.ts';
import { corpusStrings } from './corpus-strings.ts';
import { installBuiltModule } from './rust-module.ts';
import { chance, esc, int, mulberry32, mutate, pick, type Rng } from './fuzz-util.ts';
import { rustSanitiseCss } from './urls-css-glue.ts';

let cases = 0;
// FUZZ_SALT shifts every seed, for a longer hunt than the fixed run; the default run is deterministic.
const SALT = Number(process.env.FUZZ_SALT ?? 0);
const seeded = (seed: number) => mulberry32(seed + SALT);

before(async () => {
  await installBuiltModule();
  enableRustContent('on');
});
after(() => console.log(`css differential cases compared: ${cases}`));

/** Runs the input in both modes through both implementations and compares the parts. */
function both(input: string, seed: number | string): void {
  for (const inline of [true, false]) {
    cases++;
    const ts = sanitiseCss(input, inline);
    const rust = rustSanitiseCss(input, inline);
    if (JSON.stringify(ts) === JSON.stringify(rust)) continue;
    assert.deepStrictEqual(rust, ts, `sanitiseCss(inline=${inline}) differs (seed ${seed}${SALT ? ` salt ${SALT}` : ''}) input ${esc(input)}`);
  }
}

describe('corpus vectors', () => {
  test('every style attribute, <style> text and url argument of the corpus, inline and as a stylesheet', () => {
    const strings = corpusStrings();
    for (const value of strings) {
      both(value, 'corpus');
      for (const wrapped of [`color: red; background: url("${value}")`, `a { background-image: url('${value}') }`, `background: url(${value})`, `@media screen { a { background: url("${value}") } }`]) both(wrapped, 'corpus');
    }
    console.log(`corpus strings: ${strings.length}`);
  });
});

describe('named regressions', () => {
  const URL_OK = 'https://sender.example/a.png';
  const PNG = 'data:image/png;base64,QUJD';
  const named: Array<[string, string]> = [
    ['plain declarations', 'color: red; background: blue'],
    ['important', 'color: red !important'],
    ['important spelled loosely', 'color: red ! important; margin: 0 !IMPORTANT; padding: 0!important; top: 0 !\u00a0important; left: 0\u00a0!important'],
    ['important twice', 'color: red !important !important'],
    ['important alone', 'color: !important'],
    ['important with a tab and a newline', 'color: red\t!\n\timportant'],
    ['important with unicode whitespace', 'color: red \u2003!\u3000important'],
    ['important with a form feed before it', 'color: red\f!important'],
    ['Kelvin sign in a property name', `bac\u212Aground: url(${URL_OK})`],
    ['Kelvin sign in background-image', `bac\u212Aground-image: url("${URL_OK}")`],
    ['Kelvin sign in a keyword', 'position: stic\u212Ay'],
    ['Kelvin sign in a position keyword via escape', 'position: \\73 tic\u212Ay'],
    ['Kelvin sign in a function name', 'color: rgb(1,2,3); width: calc(1px); x: c\u212Aalc(1)'],
    ['uppercase everything', 'COLOR: RGB(1,2,3); BACKGROUND: URL("' + URL_OK + '")'],
    ['property with a dotless i', 'pos\u0131t\u0131on: absolute'],
    ['position fixed becomes static', 'position: fixed'],
    ['position sticky becomes static', 'position: sticky; color: red'],
    ['position escaped hex', 'position: \\66 ixed'],
    ['position escaped hex no space', 'position: \\66ixed'],
    ['position escaped letter', 'position: \\a\\b\\s\\o\\l\\u\\t\\e'],
    ['position escaped with crlf', 'position: \\66\r\nixed'],
    ['position escaped with tab', 'position: \\66\tixed'],
    ['position escaped six digits', 'position: \\000066 ixed'],
    ['position escaped seven digits', 'position: \\0000066 ixed'],
    ['position escape past U+10FFFF', 'position: \\110000'],
    ['position escape of a surrogate', 'position: \\d800 absolute'],
    ['position escape of NUL', 'position: \\0 absolute'],
    ['position escape at the end', 'position: absolute\\'],
    ['position escape of a newline', 'position: \\\nabsolute'],
    ['position escape of a lone surrogate', 'position: \\\ud800'],
    ['position escape of an astral', 'position: \\\ud83d\ude00'],
    ['position keywords', 'position: absolute; position: relative; position: static; position: initial; position: inherit; position: unset; position: revert; position: revert-layer; position: Revert-Layer'],
    ['position junk', 'position: absolute relative; position: ; position: 1; position: Fixed !important; position: "fixed"'],
    ['url quote styles', `background: url("${URL_OK}"); background: url('${URL_OK}'); background: url(${URL_OK})`],
    ['url with spaces around', `background: url(  "${URL_OK}"  ); background: url(\n'${URL_OK}'\t); background: url( ${URL_OK} )`],
    ['url with unicode whitespace around', `background: url(\u00a0"${URL_OK}"\u3000); background: url(\u2003${URL_OK}\ufeff)`],
    ['url with a space before the paren', `background: url ("${URL_OK}")`],
    ['url upper and mixed case', `background: URL("${URL_OK}"); background: uRl("${URL_OK}")`],
    ['url unterminated', `background: url("${URL_OK}`],
    ['url with a stray quote', `background: url(a'b); background: url("a"b); background: url(a"b)`],
    ['url empty', 'background: url(); background: url(""); background: url(\'\'); background: url( )'],
    ['url with a space in the bare form', `background: url(${URL_OK} x)`],
    ['url in a property that does not take one', `color: url("${URL_OK}"); border-image: url("${URL_OK}"); list-style: url(${URL_OK})`],
    ['url in background shorthand with other values', `background: #fff url("${URL_OK}") no-repeat center / cover`],
    ['url with a data image', `background: url("${PNG}"); color: url(${PNG}); list-style: url('${PNG}')`],
    ['url with a data image and a comma', 'background: url(data:image/png,%41)'],
    ['url with a data svg', 'background: url(data:image/svg+xml,%3Csvg%3E)'],
    ['url with a quote and escapes', 'background: url("https://x/a\\"b")'],
    ['url with a long remote url', `background: url("https://x/${'a'.repeat(2040)}"); background: url("https://x/${'a'.repeat(2039)}")`],
    ['url twice', `background: url("${URL_OK}"), url("${URL_OK}b")`],
    ['url nested in a function', `background: calc(url("${URL_OK}"))`],
    ['url closing paren inside a string', `background: url("a)b")`],
    ['function names: allowed and not', 'a: rgb(1) hsl(2) expression(3) url(x) var(--a) attr(x) env(x) image-set(x) paint(x) src(x) -webkit-gradient(x) CALC(1) Calc(1)'],
    ['function with a hyphen start', 'a: -x(1); b: _x(1); c: 1x(1); d: --x(1)'],
    ['unbalanced parens', 'a: rgb(1; b: 2)'],
    ['extra close paren', 'a: 1)'],
    ['deep parens', `a: ${'calc('.repeat(200)}1${')'.repeat(200)}`],
    ['deep parens unclosed', `a: ${'calc('.repeat(200)}1`],
    ['deep parens at statement level', `${'('.repeat(100)}${')'.repeat(100)}`],
    ['strings in values', `font-family: "A B", 'C D'; content: "a\\"b"; x: "unterminated`],
    ['string with a newline', 'a: "x\ny"; b: \'x\ry\'; c: "x\fy"'],
    ['string with line separators', 'a: "x\u2028y"; b: \'x\u2029y\''],
    ['strings holding delimiters', 'a: "x;y{z}"; b: \'}\''],
    ['comments', 'color: /* c */ red; /* x */ background: blue /* y */'],
    ['comment unterminated', 'color: red; /* x'],
    ['comment with stars', 'color: red /***/ ; /*/ x */ top: 0 /**/'],
    ['comment inside a string', 'a: "/* x */"; b: red'],
    ['comment inside a function', 'a: rgb(/* x */1)'],
    ['comment splits a token', 'col/**/or: red; a: re/**/d'],
    ['backslash at the very end', 'color: red\\'],
    ['backslash escapes', 'col\\6fr: red; a: \\72 ed; b: \\;; c: x\\{y'],
    ['backslash before a newline', 'a: x\\\ny'],
    ['backslash before a lone surrogate', 'a: x\\\ud800y'],
    ['angle brackets and controls', 'a: <b>; c: x\u0001y; d: x\u0008y; e: x\u000by; f: x\u000ey; g: x\u001fy; h: x\u007fy; i: x\u0000y; j: x\ty; k: x\fy; l: x\ry; m: x\ny'],
    ['non-ASCII in values', 'a: caf\u00e9; b: \u2028; c: \ud83d\ude00; d: \ud800; e: \u00a0red'],
    ['value token shapes', 'a: #fff .5em 10% +1 -1 * / , 1_0 a-b_c 0x1; b: 1e3; c: 1.5.5; d: a=b; e: a:b; f: ~; g: @x; h: $x; i: &; j: ?; k: |; l: !; m: [x]; n: ^x'],
    ['values that cut the token regex', 'a: ; b: ;; c:'],
    ['only whitespace tokens', 'a:  \t\r\n\f  '],
    ['non-ASCII whitespace as a token separator', 'a: 1\u00a02; b: 1\u30002; c: 1\u20282'],
    ['colon edge cases', ':; a:; :a; ::; a::b; a:b:c; a : b'],
    ['property name shapes', '-a: 1; --a: 1; -: 1; a-: 1; a1: 1; 1a: 1; _a: 1; a_b: 1; -1a: 1; a b: 1; a\u00a0: 1; \u00a0a: 1; A: 1; Z9-z: 1'],
    ['behavior and moz-binding', 'behavior: url(x); -moz-binding: url(x); BEHAVIOR: red; Behavior : x; -MOZ-BINDING: x'],
    ['property trimming', ' \u00a0color\u3000 : red; \ufeffbackground\u2028: blue'],
    ['statement trimming', '\ufeff color: red \ufeff; \u00a0\u2029 top: 0'],
    ['a stylesheet', 'a { color: red } b > c { top: 0; left: 1px } .d, #e { x: y }'],
    ['rule without a closing brace', 'a { color: red'],
    ['rule without a selector', '{ color: red } a { top: 0 }'],
    ['selector characters', 'a[b=c] { x: y } a:hover { x: y } * { x: y } a ~ b + c > d { x: y } a|b { x: y } a\\b { x: y } a"b { x: y } a<b { x: y } a;b { x: y }'],
    ['selector with unicode', '\u00e9 { x: y } a\u00a0b { x: y } \u212A { x: y } \ud800 { x: y }'],
    ['selector with nesting', 'a { b { x: y } }'],
    ['selector with close brace first', '} a { x: y }'],
    ['selector with a stray close', 'a { x: y } } b { x: y }'],
    ['selector with two blocks', 'a { x: y } { b: c } b { d: e }'],
    ['media simple', '@media screen { a { x: y } }'],
    ['media with a query', '@media (min-width: 100px) and (max-width: 200px) { a { x: y } }'],
    ['media with comma and percent', '@media screen, print and (a: 1%) { a { x: y } }'],
    ['media with a slash', '@media (aspect-ratio: 16/9) { a { x: y } }'],
    ['media upper case', '@MEDIA SCREEN { a { x: y } }'],
    ['media without a space', '@mediascreen { a { x: y } }'],
    ['media with no query', '@media { a { x: y } }'],
    ['media with only spaces', '@media   { a { x: y } }'],
    ['media with unicode spaces', '@media\u00a0\u00a0screen { a { x: y } }'],
    ['media with newline spaces', '@media\n\r\f\tscreen { a { x: y } }'],
    ['media with a bad character', '@media screen; { a { x: y } }'],
    ['media with a quote', '@media "screen" { a { x: y } }'],
    ['media with an at sign', '@media @screen { a { x: y } }'],
    ['media with a Kelvin sign', '@media screen \u212A { a { x: y } }'],
    ['media Kelvin in the name', '@\u212Aedia screen { a { x: y } }'],
    ['media with a trailing semicolon item', '@media screen { a { x: y }; }'],
    ['media nested level 1', '@media screen { a { x: y } }'],
    ['media nested level 2', `${'@media a { '.repeat(2)}b { x: y }${' }'.repeat(2)}`],
    ['media nested level 3', `${'@media a { '.repeat(3)}b { x: y }${' }'.repeat(3)}`],
    ['media nested level 4', `${'@media a { '.repeat(4)}b { x: y }${' }'.repeat(4)}`],
    ['media nested level 5', `${'@media a { '.repeat(5)}b { x: y }${' }'.repeat(5)}`],
    ['media nested level 6', `${'@media a { '.repeat(6)}b { x: y }${' }'.repeat(6)}`],
    ['media nested level 5 with siblings', `${'@media a { b { x: y } '.repeat(5)}c { x: y }${' }'.repeat(5)}`],
    ['media with an empty body', '@media screen { }'],
    ['media with an empty rule', '@media screen { a { } }'],
    ['media with declarations directly', '@media screen { x: y }'],
    ['media with an unterminated block', '@media screen { a { x: y }'],
    ['media next to rules', 'a { x: y } @media screen { b { x: y } } c { x: y }'],
    ['media with a declaration after the rule', '@media screen { a { x: y } z: w }'],
    ['media with two rules and a nested at-rule', '@media screen { a { x: y } @font-face { src: url(x) } b { x: y } }'],
    ['at-rules that are not media', '@import url(x); @font-face { src: url(x) } @keyframes a { from { x: y } } @page { x: y } @supports (a: b) { c { x: y } }'],
    ['charset', '@charset "utf-8"; a { x: y }'],
    ['delimiters inside parens stay in the statement', 'a: calc(1;2); b: rgb(1{2}3)'],
    ['block delimiters inside parens', 'a { b: rgb(}) }'],
    ['inline with a brace', 'color: red }'],
    ['inline with an open brace', 'a { color: red'],
    ['empty and blank', ''],
    ['just a semicolon', ';'],
    ['just semicolons', ';;;;'],
    ['just braces', '{}'],
    ['braces everywhere', '{{{{}}}} }}}} {;} ;{ ;} {a:b} }{'],
    ['value with a stray quote', 'a: "'],
    ['value with a stray apostrophe', "a: '"],
    ['selector with a stray quote', 'a" { x: y }'],
    ['carriage returns', 'a: b\r\nc: d\rc: e'],
    ['NUL input', '\u0000'],
    ['NUL between declarations', 'a: b;\u0000c: d'],
    ['declaration whose value ends with a slash', 'a: b/'],
    ['value starting with a slash', 'a: /b'],
    ['lone slash star', 'a: /*'],
    ['lone slash', 'a: /; b: c'],
  ];
  test('each named case, inline and as a stylesheet', () => {
    for (const [name, input] of named) both(input, name);
  });

  test('all 57 allowed function names, and near misses of each', () => {
    const source = readFileSync(fileURLToPath(new NodeURL('../src/css.ts', import.meta.url)), 'utf8');
    const list = /const functions = new Set\(`([^`]*)`/.exec(source)?.[1].split(/\s+/).filter(Boolean) ?? [];
    assert.equal(list.length, 57, 'the allowed function list changed; port the change to FUNCTIONS in css.rs');
    for (const name of list) {
      for (const spelling of [name, name.toUpperCase(), name[0].toUpperCase() + name.slice(1), `${name}x`, name.slice(0, -1), `-${name}`, `_${name}`, `${name}1`, `${name}\u212A`, name.replace(/k/g, '\u212A')]) {
        both(`a: ${spelling}(1)`, spelling);
        both(`${spelling}(1)`, spelling);
        both(`a { b: ${spelling}( 1 , ${spelling}(2) ) }`, spelling);
      }
    }
    for (const name of ['url', 'var', 'attr', 'env', 'expression', 'image', 'image-set', 'element', 'paint', 'src', 'format', 'local', 'counter', 'counters', 'toggle', 'inherit', 'initial', 'abs', 'sign', 'round', 'mod', 'rem', 'sin', 'cos', 'tan', 'pow', 'sqrt', 'hypot', 'log', 'exp', 'light-dark', 'rgb-', 'rgba1', '']) both(`a: ${name}(1)`, name);
  });
});

// ---- fuzzers ------------------------------------------------------------------------------------------------

const UNICODE_WS = ['\u00a0', '\u1680', '\u2000', '\u2003', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff', '\u0085', '\u180e', '\u200b', '\t', '\u000b', '\f', '\r', '\n', ' '];
const LONE = ['\ud800', '\udbff', '\udc00', '\udfff'];
const URLS = [
  'https://sender.example/a.png', 'http://sender.example/a', 'HTTPS://X/a', 'https://x/a b', 'https://x/a)b', 'https://x/a(b', 'https://x/a"b', "https://x/a'b", 'https://x/\u00e9', 'https://x/\\', 'ftp://x/a', '//x/a', '/a', 'a.png', '',
  'data:image/png;base64,QUJD', 'data:image/gif;base64,R0lGODlh', 'data:image/jpeg,%41', 'data:image/svg+xml,%3C', 'data:image/png;base64,QU', 'DATA:IMAGE/PNG;BASE64,QUJD', 'data:text/html,x', 'javascript:alert(1)', 'https://x/' + 'a'.repeat(2040), 'https://x/' + 'a'.repeat(2060),
];
const PROPS = ['color', 'background', 'background-image', 'BACKGROUND', 'Background-Image', 'bac\u212Aground', 'background-color', 'position', 'POSITION', 'posit\u0131on', 'behavior', '-moz-binding', 'width', 'margin', 'font-family', '-webkit-x', '--x', 'x-', '1x', 'x y', 'x\u00a0', '\u00a0x', 'border-image', 'list-style', 'content', 'a\\b', '', 'a_b', 'z9'];
const FUNCS = ['rgb', 'rgba', 'hsl', 'calc', 'min', 'max', 'clamp', 'linear-gradient', 'repeating-conic-gradient', 'translate3d', 'drop-shadow', 'cubic-bezier', 'steps', 'RGB', 'Calc', 'url', 'URL', 'uRl', 'var', 'attr', 'expression', 'image-set', 'x', '-x', 'c\u212Aalc', 'rg\u0062', 'translatex', 'fit-content', 'color-mix', 'oklch', 'matrix3d'];
const POSITIONS = ['absolute', 'relative', 'static', 'fixed', 'sticky', 'initial', 'inherit', 'unset', 'revert', 'revert-layer', 'FIXED', 'Sticky', 'stic\u212Ay', '\\66 ixed', '\\66ixed', '\\000066 ixed', '\\0000066 ixed', 'f\\ixed', '\\f\\i\\x\\e\\d', '\\110000', '\\d800', '\\0', '\\73 ticky', '\\73\ticky', '\\73\r\nticky', '\\73\nticky', '\\73\fticky', '\\73\rticky', '\\\n', '\\', 'fixed ', ' fixed', 'fixed fixed', '"fixed"', 'abs\\6f lute', 'absolute\\', '\\61 bsolute', '\\\ud800', '\\\ud83d\ude00', '\\ffffff', '\\10ffff ', '\\1F600 ', 'REVERT-LAYER', 'unset\u00a0', '\u00a0unset'];
const SELECTORS = ['a', '.b', '#c', 'a b', 'a > b', 'a + b', 'a ~ b', '*', 'a, b', 'a:hover', 'a::before', 'a[b]', 'a[b=c]', 'a[b="c"]', 'a:not(.b)', 'a:nth-child(2n+1)', 'a|b', '@media screen', '@media (min-width: 100px)', '@media screen and (max-width: 10px), print', '@MEDIA SCREEN', '@mediascreen', '@media', '@media ', '@media\u00a0screen', '@media\nscreen', '@media screen;', '@media "x"', '@font-face', '@import', '@keyframes x', 'a\\b', 'a"b', 'a<b', '\u00e9', 'a\u00a0b', '\u212A', '', ' ', '.\u0000', 'a:b:c', 'a.b#c[d]', 'a,,b', ',', '.', '#', '[', ']', '()', '(a)', 'a(b', 'a)b', 'html body', '-x', '_x', '*|*'];
const IMPORTANT = ['', '', '', ' !important', '!important', ' ! important', ' !IMPORTANT', ' !Important', ' !\u00a0important', '\u00a0!important', ' !important !important', ' !important;', ' !impor', ' ! ', ' !', '!', ' important', ' !importan\u0074', ' !\u2003important', ' !\timportant', '!\nimportant', ' !i\u0307mportant', ' !\u212Amportant'];
const VALUE_ATOMS = ['red', '#fff', '#FFF', '0', '10px', '1.5em', '50%', '-1', '+1', 'auto', 'none', 'inherit', ',', ' ', '  ', '\t', '\n', '\r\n', '\f', '/', '*', '+', '.', '#', '%', 'a-b', 'a_b', 'x1', '1x', '--v', '"s"', "'s'", '"a b"', "'a;b'", '"{"', "'}'", '"("', "')'", '"', "'", '"\n"', "'\r'", '"\u2028"', '/* c */', '/**/', '/*', '*/', '\\', '\\;', '\\ ', '\\\n', '\\66 ', '<', '>', '<b>', ';', '{', '}', '(', ')', '()', '!', '!important', '!', '@', '$', '=', ':', '[', ']', '|', '~', '^', '?', '&', '`', '\u0000', '\u0001', '\u0008', '\u000b', '\u000e', '\u001f', '\u007f', '\u0085', '\u00e9', '\u00a0', '\u2028', '\ufeff', '\u212A', '\ud83d\ude00', ...LONE, ...UNICODE_WS, ...POSITIONS.slice(0, 12)];

function url(rng: Rng): string {
  const target = pick(rng, URLS);
  const open = pick(rng, ['url(', 'url(', 'url(', 'URL(', 'uRl(', 'url (', 'url(\n', 'url(\u00a0', 'url(\u2003', 'url(\ufeff']);
  const gap = (): string => (chance(rng, 0.7) ? '' : pick(rng, [' ', '  ', '\t', '\n', '\r\n', '\f', '\u00a0', '\u3000', '\u2028', '\ufeff', '\u200b', '\u180e']));
  switch (int(rng, 9)) {
    case 0: return `${open}${gap()}"${target}"${gap()})`;
    case 1: return `${open}${gap()}'${target}'${gap()})`;
    case 2: return `${open}${gap()}${target}${gap()})`;
    case 3: return `${open}${gap()}"${target}${gap()})`;
    case 4: return `${open}${gap()}"${target}"x${gap()})`;
    case 5: return `${open}${gap()}"${target}")${chance(rng, 0.5) ? ')' : ''}`;
    case 6: return `${open}${gap()}"${target}"`;
    case 7: return `${open}${gap()}${pick(rng, ['"', "'", '', '\\'])}${pick(rng, [' ', '\n', '"', "'", '(', ')', '\\', '\u0000'])}${target}${pick(rng, ['"', "'", ''])}${gap()})`;
    default: return `${open}${gap()}"${target}"${gap()}${chance(rng, 0.5) ? ')' : ''}`;
  }
}

function value(rng: Rng, depth: number): string {
  let out = '';
  for (let n = 1 + int(rng, 6); n > 0; n--) {
    const roll = rng();
    if (roll < 0.15) out += url(rng);
    else if (roll < 0.35 && depth < 5) out += `${pick(rng, FUNCS)}(${value(rng, depth + 1)}${chance(rng, 0.92) ? ')' : ''}`;
    else if (roll < 0.42) out += pick(rng, POSITIONS);
    else out += pick(rng, VALUE_ATOMS);
  }
  return out;
}

function declaration(rng: Rng): string {
  const prop = pick(rng, PROPS);
  const sep = pick(rng, [':', ':', ':', ': ', ' : ', ' :', '::', '', ';', ': :']);
  const body = prop.toLowerCase().includes('position') && chance(rng, 0.7) ? pick(rng, POSITIONS) : value(rng, 0);
  return `${prop}${sep}${body}${pick(rng, IMPORTANT)}`;
}

function declarations(rng: Rng, max: number): string {
  let out = '';
  for (let n = int(rng, max); n >= 0; n--) out += `${declaration(rng)}${pick(rng, [';', ';', ';', '; ', ';\n', ';;', '', ' ;', '\u00a0;'])}`;
  return out;
}

function sheet(rng: Rng, depth: number): string {
  let out = '';
  for (let n = int(rng, 4); n >= 0; n--) {
    const selector = pick(rng, SELECTORS);
    const inner = selector.startsWith('@media') && depth < 6 && chance(rng, 0.6) ? sheet(rng, depth + 1) : declarations(rng, 3);
    out += `${selector}${pick(rng, [' ', '', '\n', ' \u00a0'])}{${inner}${chance(rng, 0.93) ? '}' : ''}${pick(rng, ['', ' ', '\n', ';', ' }'])}`;
  }
  return out;
}

const PIECES = [...VALUE_ATOMS, ...SELECTORS, ...PROPS, ...FUNCS.map(name => `${name}(`), ...IMPORTANT, 'url(', 'url("', ')', '{', '}', ';', ':', '@media ', ...POSITIONS];

describe('fuzz', () => {
  test('inline declaration lists', () => {
    for (const seed of [101, 102, 103, 104]) {
      const rng = seeded(seed);
      for (let i = 0; i < 9_000; i++) both(declarations(rng, 5), seed);
    }
  });
  test('style sheets with rules and media queries', () => {
    for (const seed of [111, 112, 113, 114]) {
      const rng = seeded(seed);
      for (let i = 0; i < 9_000; i++) both(sheet(rng, 0), seed);
    }
  });
  test('values with urls in every quote style', () => {
    for (const seed of [121, 122]) {
      const rng = seeded(seed);
      for (let i = 0; i < 9_000; i++) both(`${pick(rng, PROPS.slice(0, 8))}: ${value(rng, 0)}${pick(rng, IMPORTANT)}`, seed);
    }
  });
  test('position values with every escape shape', () => {
    const rng = seeded(131);
    for (let i = 0; i < 8_000; i++) {
      let word = '';
      for (let n = 1 + int(rng, 3); n > 0; n--) word += chance(rng, 0.5) ? pick(rng, POSITIONS) : pick(rng, ['\\', '6', 'f', ' ', '\t', '\n', '\r', '\f', '0', 'a', 'x', 'g', '1', '10ffff', '110000', 'fffff', '\u212A', '\u00a0', 'D800', 'dfff', 'i', 't', 'c', 'k', 'y', '-', '\\73 ', '\\20 ', ...LONE, '\ud83d\ude00']);
      both(`${pick(rng, ['position', 'POSITION', 'Position', ' position ', 'posit\u0131on'])}: ${word}${pick(rng, IMPORTANT)}`, 131);
    }
  });
  test('mutations of generated input', () => {
    for (const seed of [141, 142, 143]) {
      const rng = seeded(seed);
      for (let i = 0; i < 8_000; i++) {
        let input = chance(rng, 0.5) ? declarations(rng, 3) : sheet(rng, 0);
        for (let n = 1 + int(rng, 3); n > 0; n--) input = mutate(rng, input, PIECES);
        both(input, seed);
      }
    }
  });
  test('raw piece soup: braces, comments, parens and quotes everywhere', () => {
    for (const seed of [151, 152]) {
      const rng = seeded(seed);
      for (let i = 0; i < 10_000; i++) {
        let input = '';
        for (let n = int(rng, 16); n >= 0; n--) input += pick(rng, PIECES);
        both(input, seed);
      }
    }
  });
  test('structural strings of delimiters only', () => {
    const rng = seeded(161);
    const atoms = ['{', '}', ';', '(', ')', '"', "'", '\\', '/*', '*/', '/', '*', ':', 'a', ' ', '@media ', 'url(', '!important', '\n'];
    for (let i = 0; i < 12_000; i++) {
      let input = '';
      for (let n = int(rng, 20); n >= 0; n--) input += pick(rng, atoms);
      both(input, 161);
    }
  });
  test('long inputs stay linear and equal', () => {
    const rng = seeded(171);
    for (let i = 0; i < 40; i++) {
      let input = '';
      while (input.length < 20_000) input += chance(rng, 0.5) ? declaration(rng) + ';' : `${pick(rng, SELECTORS)}{${declarations(rng, 2)}}`;
      both(input, 171);
    }
    both(`a: ${'('.repeat(30_000)}`, 'deep');
    both(`a: ${'calc('.repeat(10_000)}1${')'.repeat(10_000)}`, 'deep');
    both(`${'@media a { '.repeat(10_000)}b { x: y }${' }'.repeat(10_000)}`, 'deep');
    both(`${'{'.repeat(20_000)}${'}'.repeat(20_000)}`, 'deep');
    both(`a { ${'b: c; '.repeat(20_000)} }`, 'long');
    both(`a: ${'"'.repeat(30_001)}`, 'long');
    both(`a: ${'/*'.repeat(20_000)}`, 'long');
    both(`a: ${'\\'.repeat(30_001)}`, 'long');
  });
});
