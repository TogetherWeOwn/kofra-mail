import assert from 'node:assert/strict';
import test from 'node:test';

import { enableRustContent, RUST_MAX_MEMORY_BYTES, RUST_MAX_UNITS, withRust } from '../src/rust-content.ts';
import { rustFillRefs, rustSanitise, rustSanitisePlainText, sanitiseLimits } from '../src/rust-sanitise.ts';
import { installBuiltModule } from './rust-module.ts';

// Wasm memory never shrinks, so one sender's worst-case message sets the module's size for the life of the
// isolate, on top of the 45 MiB MIME working set. These run the inputs that grow it most, at the production
// caps, each on a fresh instance, and hold the module to RUST_MAX_MEMORY_BYTES.

const MiB = 1024 * 1024;
const peak = () => withRust(rust => rust.memory.buffer.byteLength)!;

async function measure(name: string, run: () => unknown): Promise<number> {
  await installBuiltModule();
  enableRustContent('on');
  try {
    assert.notEqual(run(), undefined, `${name}: the module must answer at the cap, not decline`);
    const bytes = peak();
    console.log(`${name}: ${(bytes / MiB).toFixed(1)} MiB`);
    assert.ok(bytes <= RUST_MAX_MEMORY_BYTES, `${name}: ${bytes} bytes of module memory`);
    return bytes;
  } finally { enableRustContent(undefined); }
}

const fit = (head: string, unit: string, tail: string, units: number) => head + unit.repeat(Math.floor((units - head.length - tail.length) / unit.length)) + tail;

test('the production caps are the ones the memory budget was sized for', () => {
  assert.equal(RUST_MAX_UNITS, 1 << 18);
  assert.equal(sanitiseLimits.maxUnits, RUST_MAX_UNITS);
  assert.equal(sanitiseLimits.maxFillUnits, 3 * MiB);
});

test('an input that escapes to six times its size, at the input cap', async () => {
  const html = fit(`<p title='`, '"', `'>x</p>`, RUST_MAX_UNITS);
  assert.equal(html.length, RUST_MAX_UNITS);
  await measure('escaping attribute', () => rustSanitise(html, false, undefined));
});

test('markup-dense inputs at the input cap', async () => {
  await measure('anchors', () => rustSanitise(fit('', '<a>', '', RUST_MAX_UNITS), false, undefined));
  await measure('remote images', () => rustSanitise(fit('', '<img src="https://s.example/i">', '', RUST_MAX_UNITS), true, undefined));
  await measure('ampersands', () => rustSanitise(fit('<p>', '&amp;', '</p>', RUST_MAX_UNITS), false, undefined));
  await measure('plain text', () => rustSanitisePlainText(fit('', '<&', '', RUST_MAX_UNITS)));
});

test('fillRefs on what the sanitiser makes of a page that is all references', async () => {
  // Each `cid:` image is a marker that fills to the whole minted URL, so a page at the input cap grows to many
  // times its size. The module declines a page past the fill cap (the TypeScript fills it) and otherwise answers.
  const page = fit('', '<img src="cid:a">', '', RUST_MAX_UNITS);
  const remote = Array.from({ length: 100 }, (_, i) => `<img src="https://s.example/${i}">`).join('');
  for (const [name, html, ri, length, answers] of [
    ['cids, 100-unit URLs', page, false, 100, true],
    ['cids, 3,000-unit URLs', page, false, 3000, false],
    ['remote images and cids, 1,500-unit URLs', remote + fit('', '<img src="cid:a">', '', RUST_MAX_UNITS - remote.length), true, 1500, false],
  ] as const) {
    await installBuiltModule();
    enableRustContent('on');
    try {
      const out = rustSanitise(html, ri, undefined);
      assert.ok(out && !out.unsafe, name);
      const urls = out.refs.map((_, i) => `https://c.example/${i}/${'x'.repeat(length)}`);
      for (const bound of [undefined, 8 * MiB]) {
        const filled = rustFillRefs(out.html, urls, bound);
        assert.equal(filled !== undefined, answers, `${name}: ${bound === undefined ? 'unbounded' : 'bounded'}`);
      }
      const bytes = peak();
      console.log(`fill ${name}: ${(bytes / MiB).toFixed(1)} MiB`);
      assert.ok(bytes <= RUST_MAX_MEMORY_BYTES, `fill ${name}: ${bytes} bytes of module memory`);
    } finally { enableRustContent(undefined); }
  }
});

test('fillRefs at its cap with no markers, so the page is copied through', async () => {
  const urls = Array.from({ length: 64 }, (_, i) => `https://c.example/${i}/${'x'.repeat(2048)}`);
  const page = 'y'.repeat(sanitiseLimits.maxFillUnits - 64 * 2100);
  await measure('fill, text', () => rustFillRefs(page, urls, undefined));
  await measure('fill, bounded', () => rustFillRefs(page, urls, 64 * MiB));
});

test('inputs one unit over the caps stay on the TypeScript path', async () => {
  await installBuiltModule();
  enableRustContent('on');
  try {
    assert.equal(rustSanitise('a'.repeat(RUST_MAX_UNITS + 1), false, undefined), undefined);
    assert.equal(rustSanitisePlainText('a'.repeat(RUST_MAX_UNITS + 1)), undefined);
    assert.equal(rustFillRefs('a'.repeat(sanitiseLimits.maxFillUnits + 1), [], undefined), undefined);
  } finally { enableRustContent(undefined); }
});
