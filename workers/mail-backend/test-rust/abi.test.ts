import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRust } from './rust-module.ts';

test('the wasm module reports the ABI version this worker is built for and keeps its memory bounded', async () => {
  const rust = await loadRust();
  assert.equal(rust.rmp_abi_version(), 1);
  assert.equal(rust.rmp_result_len(), 0);
  // Allocating and freeing a large buffer repeatedly does not grow memory.
  const before = rust.memory.buffer.byteLength;
  for (let i = 0; i < 50; i++) rust.rmp_free(rust.rmp_alloc(1 << 20), 1 << 20);
  assert.ok(rust.memory.buffer.byteLength <= before + (4 << 20), 'memory grew');
});
