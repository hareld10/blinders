/**
 * The graph patch that makes Kev's q4 ONNX graph loadable by onnxruntime-web's WebAssembly backend
 * now lives in @blinders/kev (src/wasm-patch.ts), so every browser user of the reader gets it.
 */
export {
  patchGatherBlockQuantized,
  applyXor,
  isOnnxGraphUrl,
  patchingFetch,
  type XorRange,
  type PatchResult,
  type PatchOptions,
} from "@blinders/kev";
