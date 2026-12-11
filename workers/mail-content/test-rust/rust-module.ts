import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { installRustContent } from '../src/rust-content.ts';

export const WASM = fileURLToPath(new NodeURL('../../../target/wasm32-unknown-unknown/release/riaklo_mail_content.wasm', import.meta.url));

export async function loadModule(): Promise<WebAssembly.Module> {
  // workers-types declares WebAssembly.Module abstract; Node's is constructible.
  const Module = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module;
  return new Module(await readFile(WASM));
}

export async function installBuiltModule(): Promise<void> {
  installRustContent(await loadModule());
}
