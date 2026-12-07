import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { vectors } from '../test/corpus.ts';
import { startPool, type Pool } from './sanitise-harness.ts';

// The Rust sanitiser against the TypeScript one, in workerd (HTMLRewriter exists only there): the checked-in
// corpus, the limits, plain text and fillRefs. The random cases are in sanitise-fuzz.test.ts.

const SIZE = 12;
let pool: Pool;
before(async () => { pool = await startPool(SIZE); });
after(async () => { await pool?.dispose(); });

test('every corpus vector, with and without remote images and a phishing verdict, sanitises identically', async () => {
  const cases = vectors.length * 4;
  const result = await pool.differential('vectors', 0, cases);
  console.log(`corpus: ${vectors.length} vectors, ${cases} cases`);
  assert.equal(result.mismatched, 0);
});

test('the corpus vectors, mutated, sanitise identically', async () => {
  await pool.differential('sanitise', 0x5a17, 12_000);
});

test('plain text and boundedPlainText agree at, below and above the byte limit', async () => {
  await pool.differential('plain', 0x91a1, 12_000);
});

test('boundedPlainText over pieces stops at the same piece, and propagates the same errors', async () => {
  await pool.differential('pieces', 0x91ec, 12_000);
});

test('fillRefs agrees for every marker shape, with and without a byte ceiling', async () => {
  await pool.differential('fill', 0xf111, 12_000);
});

const shapes: Array<[string, Record<string, unknown>]> = [
  ['anchors', { shape: 'anchors', n: 10 }],
  ['anchors near the output limit', { shape: 'anchors', n: 170_000 }],
  ['anchors past the output limit', { shape: 'anchors', n: 349_525 }],
  ['anchors with a link each', { shape: 'anchorsText', n: 12_000 }],
  ['a title of quotes, over the output limit', { shape: 'quotes', n: 175, q: 5_000, maxUnits: 2_000_000 }],
  ['a title of quotes, under the output limit', { shape: 'quotes', n: 20, q: 5_000 }],
  ['a dropped oversize style', { shape: 'styleDrop', n: 1_000_000, maxUnits: 9_000_000 }],
  ['a kept large style', { shape: 'styleKept', n: 20_000 }],
  ['a kept style over its byte limit', { shape: 'styleKept', n: 100_000, maxUnits: 2_000_000 }],
  ['more remote images than allowed', { shape: 'images', n: 150, ri: true }],
  ['exactly the remote image limit', { shape: 'images', n: 100, ri: true }],
  ['remote images off', { shape: 'images', n: 150 }],
  ['repeated content ids', { shape: 'cids', n: 3_000 }],
  ['deep unclosed nesting', { shape: 'deep', n: 20_000 }],
  ['deep closed nesting', { shape: 'deepClosed', n: 20_000 }],
  ['nesting at the open element limit', { shape: 'repeat', unit: '<div>', n: 16384, tail: 'x' }],
  ['nesting one past the open element limit', { shape: 'repeat', unit: '<div>', n: 16385, tail: 'x' }],
  ['kept elements one past the limit', { shape: 'repeat', unit: '<span>', n: 16385, tail: 'x' }],
  ['unwrapped elements one past the limit', { shape: 'repeat', unit: '<section>', n: 16385, tail: 'x' }],
  ['removed elements one past the limit', { shape: 'repeat', unit: '<svg>', n: 16385, tail: 'x' }],
  ['removed elements at the limit', { shape: 'repeat', unit: '<template>', n: 16384, tail: 'x' }],
  ['void elements never count', { shape: 'repeat', unit: '<br>', n: 40_000 }],
  ['self-closing foreign elements never count', { shape: 'repeat', unit: '<svg/>', n: 40_000 }],
  ['closed siblings never count', { shape: 'repeat', unit: '<b>x</b>', n: 40_000 }],
  ['closed removed siblings never count', { shape: 'repeat', unit: '<script>x</script>', n: 30_000 }],
  ['closed foreign siblings never count', { shape: 'repeat', unit: '<svg></svg>', n: 30_000 }],
  ['a closing tag drops what is above it', { shape: 'repeat', unit: '<div><span>', n: 9_000, tail: '</div>'.repeat(3) + '<i>'.repeat(9_000) + 'x' }],
  ['reopened nesting after a full close', { shape: 'repeat', unit: '<div>', n: 16384, head: '', tail: '</div>'.repeat(16384) + '<div>'.repeat(16384) }],
  ['reopened nesting one past the limit after a full close', { shape: 'repeat', unit: '<div>', n: 16384, head: '', tail: '</div>'.repeat(16384) + '<div>'.repeat(16385) }],
  ['stray closing tags are ignored', { shape: 'repeat', unit: '</div><div>', n: 20_000 }],
  ['an end tag that matches an element deep in the stack', { shape: 'repeat', unit: '<p><div>', n: 8_192, tail: '</p>' + '<div>'.repeat(16_300) }],
  ['ampersands', { shape: 'ampText', n: 100_000 }],
  ['entities in a paragraph', { shape: 'ampLongText', n: 100_000 }],
  ['an unterminated tag', { shape: 'unterminatedTag', n: 100_000 }],
  ['an unterminated comment', { shape: 'unterminatedComment', n: 100_000 }],
  ['a big comment', { shape: 'bigComment', n: 500_000 }],
  ['a big attribute', { shape: 'bigAttr', n: 500_000 }],
  ['a big link', { shape: 'bigAttrLong', n: 500_000 }],
  ['big text', { shape: 'bigText', n: 100_000 }],
  ['big text with NUL', { shape: 'bigTextNul', n: 100_000 }],
  ['a big removed script', { shape: 'removedBig', n: 900_000 }],
  ['a big svg', { shape: 'svgBig', n: 100_000 }],
  ['many attributes', { shape: 'attrsMany', n: 100_000 }],
  ['lone surrogates', { shape: 'surrogates', n: 100_000 }],
  ['plain text', { shape: 'plain', n: 100_000 }],
  ['plain text over its byte limit', { shape: 'plain', n: 100_000, bound: 200_000 }],
  ['plain text at the cap', { shape: 'plain', n: 349_000 }],
];
// The limits these shapes reach (output size, depth, dropped styles) need inputs larger than the production
// input caps, which keep the module's memory small (memory.test.ts), so the cases raise the caps. Production
// caps are exercised by the oversize and memory tests below and in memory.test.ts.
const RAISED = { maxUnits: 9_000_000, maxFillUnits: 40_000_000 };
for (const [name, options] of shapes) {
  test(`limits: ${name}`, async () => {
    await pool.differential('shape', 1, 1, { ...RAISED, ...options });
  });
}

test('the output limit is reachable through the Rust module and is reported as the TypeScript reports it', async () => {
  const response = await pool.request('/run', { method: 'POST', body: JSON.stringify({ kind: 'shape', seed: 1, from: 0, count: 1, options: { ...RAISED, shape: 'anchors', n: 349_525 } }) });
  const result = await response.json() as { calls: number; mismatched: number };
  assert.equal(result.mismatched, 0);
  assert.ok(result.calls > 0);
});
