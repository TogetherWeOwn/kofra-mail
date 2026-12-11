import { enableRustSendMime, installRustMime, rustStats } from '../src/rust-mime.ts';
import { rustSendMimeEnabled } from '../src/rust-send-mime.ts';
import { loadModule } from './rust-module.ts';

installRustMime(await loadModule());
enableRustSendMime('on');
if (!rustSendMimeEnabled()) throw new Error('the Rust module cannot be used (build it first: tools/rust-mime/build-wasm.sh)');

const entry = process.argv[1] ?? '';
if (process.env.NODE_TEST_CONTEXT && !entry.endsWith('send-mime-memory.test.ts')) {
  process.on('exit', () => {
    if (rustStats.mimeCalls === 0) { console.error(`the Rust module answered no outbound MIME call for ${entry}`); process.exitCode = 1; }
  });
}
