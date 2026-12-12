/** Session defaults and fixed limits. */

export const DEFAULTS = {
  maxQuestionsPerRegion: 8,
  maxBitsPerRegion: 32,
  minConfidence: 0.6,
  maxStateChars: 4000,
  /** Cap on the whole reader state (framing + targets + neighbors), about 2000 tokens. */
  maxTotalStateChars: 8000,
  maxOptions: 64,
  maxCandidates: 32,
} as const;

/** At most this many regions per ask. */
export const MAX_TARGETS = 16;
/** Longest question text accepted. */
export const MAX_QUESTION_CHARS = 500;
/** Longest enum option accepted. */
export const MAX_OPTION_CHARS = 120;
/** Neighbor regions per side, at most. */
export const MAX_NEIGHBORS = 8;
/** Page title and section heading are cut to this many characters in the reader state. */
export const MAX_FRAMING_CHARS = 200;

/**
 * Label of the option that maps to null ("the text does not say") in int, float, date and span questions.
 * Chosen against Kev-0.6B (see the session tuning notes in the integration report).
 */
export const NONE_LABEL = "not stated";

/** Every question type, in the order they are documented. */
export const QUESTION_TYPES = ["bool", "enum", "int", "float", "date", "span"] as const;

/** Every region kind the mask can produce. */
export const REGION_KINDS = [
  "review",
  "comment",
  "post",
  "message",
  "email",
  "ad",
  "frame",
  "user-content",
  "title",
  "labeled",
] as const;
