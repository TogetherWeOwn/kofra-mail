// The Rust content module (crates/riaklo-mail-content, docs/rust-port-plan.md slice 4), used only
// while MAIL_RUST_CONTENT is 'on'. Off, or when the module cannot be used, `withRust` returns
// undefined and the caller runs the TypeScript it has always run, so behaviour is byte-identical
// to a build without this file. The module never receives a signing key: cryptography stays here.

export type Exports = {
  memory: WebAssembly.Memory;
  rmc_abi_version(): number;
  rmc_alloc(units: number): number;
  rmc_free(ptr: number, units: number): void;
  rmc_result_ptr(): number;
  rmc_result_len(): number;
  rmc_release(): void;
  // Module exports, by name (see each rust-*.ts wrapper for the signatures it uses).
  [name: string]: unknown;
};

// The ABI this file is written for (crates/riaklo-mail-content/src/lib.rs, ABI_VERSION).
const ABI_VERSION = 1;
// Wasm memory never shrinks, so an input larger than this stays on the TypeScript path. The
// sanitiser's worst case (an input that escapes to six times its size, copied a few times over)
// peaks at about 50 bytes of module memory per input unit, so this keeps the module near 13 MiB
// (test-rust/memory.test.ts holds it to RUST_MAX_MEMORY_BYTES at the cap).
export const RUST_MAX_UNITS = 1 << 18;
// What the module's memory may grow to at the caps in rust-content.ts and rust-sanitise.ts.
export const RUST_MAX_MEMORY_BYTES = 24 * 1024 * 1024;
const CHUNK = 8192;

// Calls answered by the Rust module, for the tests that prove the flag reaches it.
// `failure` is a fixed code when the module could not be used.
export const rustStats: { calls: number; failure?: 'no-module' | 'abi' | 'instantiate' | 'trap' } = { calls: 0 };

let compiled: WebAssembly.Module | undefined;
let instance: Exports | null | undefined;
let enabled = false;
// Counts every change of the module instance: installRustContent and each retirement after a trap.
// A caller that keeps state in the module (the MIME budget) compares it before each call, because a
// new instance starts empty and the state it held is gone.
let generation = 0;

export function rustGeneration(): number { return generation; }

// Called once from the Worker entry with the compiled module (undefined where there is none).
export function installRustContent(module: WebAssembly.Module | undefined): void {
  compiled = module;
  instance = undefined;
  generation++;
}

// Called from each request or RPC handler with its environment: only the exact value 'on' enables it.
export function enableRustContent(flag: string | undefined): void {
  enabled = flag === 'on';
}

export function rustContentEnabled(): boolean { return enabled; }

function load(): Exports | null {
  if (instance !== undefined) return instance;
  instance = null;
  if (!compiled) { rustStats.failure = 'no-module'; return null; }
  try {
    const exports = new WebAssembly.Instance(compiled, {}).exports as unknown as Exports;
    if (exports.rmc_abi_version() === ABI_VERSION) instance = exports;
    else rustStats.failure = 'abi';
  } catch {
    // The TypeScript path stays in use.
    rustStats.failure = 'instantiate';
  }
  return instance;
}

/**
 * Runs `fn` against the module, or returns undefined (so the caller runs the TypeScript) when the flag is
 * off, the module is missing or unusable, or the call traps. A trap (panic = abort, or memory that cannot
 * grow) leaves the module's state undefined, so the instance is retired and the next call starts a new one.
 * `fn` must not keep a reference to the module's memory after it returns.
 */
export function withRust<T>(fn: (rust: Exports) => T): T | undefined {
  if (!enabled) return undefined;
  const rust = load();
  if (!rust) return undefined;
  try {
    const value = fn(rust);
    rustStats.calls++;
    return value;
  } catch {
    instance = undefined;
    generation++;
    rustStats.failure = 'trap';
    return undefined;
  }
}

/** Copies a JS string into module memory as UTF-16 code units; the caller frees it with `free`. */
export function putUnits(rust: Exports, text: string): { ptr: number; units: number } {
  const units = text.length;
  const ptr = rust.rmc_alloc(units);
  const view = new Uint16Array(rust.memory.buffer, ptr, units);
  for (let i = 0; i < units; i++) view[i] = text.charCodeAt(i);
  return { ptr, units };
}

/** Frames strings into one buffer: per field, a length (low half, high half) then its code units. */
export function packFields(fields: readonly string[]): string {
  let out = '';
  for (const field of fields) out += String.fromCharCode(field.length & 0xffff, field.length >>> 16) + field;
  return out;
}

/** Splits a result framed by `abi::pack` into its fields; undefined if it is truncated. */
export function unpackFields(framed: string): string[] | undefined {
  const fields: string[] = [];
  let at = 0;
  while (at < framed.length) {
    if (at + 2 > framed.length) return undefined;
    const length = framed.charCodeAt(at) | (framed.charCodeAt(at + 1) << 16);
    at += 2;
    if (at + length > framed.length) return undefined;
    fields.push(framed.slice(at, at + length));
    at += length;
  }
  return fields;
}

/** Calls `name(ptr, units)` on `input`, which publishes a result, and returns the result as a string. */
export function callText(rust: Exports, name: string, input: string): string {
  const { ptr, units } = putUnits(rust, input);
  try {
    (rust[name] as (ptr: number, units: number) => void)(ptr, units);
  } finally {
    rust.rmc_free(ptr, units);
  }
  return takeResult(rust);
}

/** Reads the published result as a string of the same code units, then drops it. */
export function takeResult(rust: Exports): string {
  const out = new Uint16Array(rust.memory.buffer, rust.rmc_result_ptr(), rust.rmc_result_len());
  let text = '';
  for (let i = 0; i < out.length; i += CHUNK) text += String.fromCharCode(...out.subarray(i, i + CHUNK));
  rust.rmc_release();
  return text;
}
