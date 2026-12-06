// Preloaded with `node --import` (or NODE_OPTIONS, so the memory test's child gets it too) so the
// unchanged outbound MIME tests in test/ run through the Rust module: the same tests are the
// specification for both implementations. `npm run test:rust` runs them this way.
import { enableRustSendMime, installRustMime, rustStats } from '../src/rust-mime.ts';
import { rustSendMimeEnabled } from '../src/rust-send-mime.ts';
import { loadModule } from './rust-module.ts';

installRustMime(await loadModule());
enableRustSendMime('on');
// An unusable module would send every call to the TypeScript and pass for the wrong reason.
if (!rustSendMimeEnabled()) throw new Error('the Rust module cannot be used (build it first: tools/rust-mime/build-wasm.sh)');

// So would a test file that never reaches the module. The memory test runs its builder in a child
// process, which has no NODE_TEST_CONTEXT of its own and so is not checked.
const entry = process.argv[1] ?? '';
if (process.env.NODE_TEST_CONTEXT && !entry.endsWith('send-mime-memory.test.ts')) {
  process.on('exit', () => {
    if (rustStats.mimeCalls === 0) { console.error(`the Rust module answered no outbound MIME call for ${entry}`); process.exitCode = 1; }
  });
}
