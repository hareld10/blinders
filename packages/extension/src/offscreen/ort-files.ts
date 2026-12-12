/**
 * onnxruntime-web runtimes copied into build/ort/ by build.ts (Manifest V3: no remote code).
 *
 *  - webgpu: the asyncify build that Transformers.js' "onnxruntime-web/webgpu" bundle is made for.
 *    It has the WebGPU execution provider, but its CPU kernel set lacks GatherBlockQuantized,
 *    which Kev's q4 embedding uses.
 *  - wasm: the plain SIMD + threads build. Its CPU kernels include GatherBlockQuantized (with int32
 *    indices; see patch-model.ts).
 *
 * onnxruntime initializes one runtime per document, so the offscreen document picks one before
 * the first session and reloads itself to switch (WebGPU failure -> WebAssembly).
 */
export const ORT_RUNTIMES = {
  webgpu: { mjs: "ort/ort-wasm-simd-threaded.asyncify.mjs", wasm: "ort/ort-wasm-simd-threaded.asyncify.wasm" },
  wasm: { mjs: "ort/ort-wasm-simd-threaded.mjs", wasm: "ort/ort-wasm-simd-threaded.wasm" },
} as const;

export const ORT_FILES: string[] = [...new Set(Object.values(ORT_RUNTIMES).flatMap((r) => [r.mjs, r.wasm]))];
