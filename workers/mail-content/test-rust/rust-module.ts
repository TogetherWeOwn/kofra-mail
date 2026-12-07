import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { installRustContent } from '../src/rust-content.ts';

// The release wasm of crates/riaklo-mail-content, built by the Rust CI job (or
// `cargo build --release --target wasm32-unknown-unknown -p riaklo-mail-content`).
export const WASM = fileURLToPath(new NodeURL('../../../target/wasm32-unknown-unknown/release/riaklo_mail_content.wasm', import.meta.url));

export async function loadModule(): Promise<WebAssembly.Module> {
  // workers-types declares WebAssembly.Module abstract; Node's is constructible.
  const Module = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module;
  return new Module(await readFile(WASM));
}

/** Installs the freshly built module for `withRust` (the tests turn the flag on with `enableRustContent('on')`). */
export async function installBuiltModule(): Promise<void> {
  installRustContent(await loadModule());
}
