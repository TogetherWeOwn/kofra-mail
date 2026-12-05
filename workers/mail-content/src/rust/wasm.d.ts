// A `.wasm` import is a compiled module in Workers (wrangler's default CompiledWasm rule).
declare module '*.wasm' {
  const compiled: WebAssembly.Module;
  export default compiled;
}
