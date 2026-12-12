/**
 * Session: ask, bound, record. See docs/ARCHITECTURE.md, "core: session".
 */
export { createSession, resolveSessionOptions, resolveTarget, checkUserValue, normalizeDistribution } from "./session.js";
export type { ResolvedSessionOptions, SessionRegion, SessionExtraOptions, SessionLogEntry } from "./session.js";
export {
  compileQuestion,
  validateQuestion,
  mergePatterns,
  candidateInstruction,
  DEFAULT_CANDIDATE_LABELS,
} from "./compile.js";
export type { CompileOptions, CompiledQuestion, CompileResult, ValidateResult } from "./compile.js";
export { DEFAULT_SPAN_PATTERNS } from "./patterns.js";
export {
  numberCapacity,
  numberRangeBits,
  dateWindowBits,
  spanCapacity,
  genericSpanCapacity,
  DIGIT_BITS,
  REFUSAL_BITS,
  NO_CANDIDATE_BITS,
  DATE_CANDIDATE_MIN,
  DATE_CANDIDATE_MAX,
} from "./capacity.js";
export type { BoundedSpanPattern, SpanCapacity } from "./capacity.js";
export { extractNumbers, extractDates, extractSpans, scanNumbers, scanDates, isIsoDate, formatNumber } from "./candidates.js";
export type { Candidate } from "./candidates.js";
export { renderState, renderBareState, cutText, allocateChars, fitState, DEFAULT_STATE_FRAMING } from "./state.js";
export type { StateRegion, StateFraming } from "./state.js";
export { hashText, regionKey, budgetLedgerKey, ledgerKeyOf } from "./hash.js";
export { createTools, parseAskInput } from "./tools.js";
export type { ToolRefusal } from "./tools.js";
export { DEFAULTS, NONE_LABEL, MAX_TARGETS, MAX_QUESTION_CHARS, MAX_OPTION_CHARS, QUESTION_TYPES, REGION_KINDS } from "./defaults.js";
