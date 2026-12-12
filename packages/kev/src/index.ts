/**
 * @blinders/kev: Blinders Reader implementations.
 *
 *   const reader = await createKevReader({ localModelPath: "/path/to/.models/", allowRemoteModels: false });
 *   const [p] = await reader.decide(state, [{ instruction: "Is the customer asking for a refund?", options: ["no", "yes"] }]);
 */
export {
  createKevReader,
  resolveKevDevice,
  kevReaderId,
  DEFAULT_KEV_MODEL,
  type KevReader,
  type KevReaderInfo,
  type KevReaderOptions,
  type KevDevice,
  type KevDtype,
} from "./reader.js";
export {
  escapeKevText,
  packKevSequence,
  readKevDistributions,
  validateKevInput,
  softmax,
  DEFAULT_KEV_DELIMITER_IDS,
  KEV_LIMITS,
  type KevDelimiterIds,
  type KevEncode,
  type KevPackOptions,
  type KevPackResult,
  type KevPass,
} from "./pack.js";
export { createTypeSafeReader, TypeSafeError, type TypeSafeReaderOptions } from "./hosted.js";
export {
  patchGatherBlockQuantized,
  applyXor,
  isOnnxGraphUrl,
  patchingFetch,
  type XorRange,
  type PatchResult,
  type PatchOptions,
} from "./wasm-patch.js";
