/**
 * Capacity: how many bits one answer can carry, charged to the region's budget before the reader runs.
 *
 * For bool and enum the agent writes the options, so an answer carries log2(number of options). For
 * int, float, date and span the ATTACKER writes the candidates: a 15-digit number or a 20-character
 * code is one option but carries far more than one bit. So a candidate question costs
 * max(log2(number of options), capacity of the costliest candidate), where capacity counts what the
 * writer of the text could choose:
 *
 *   int / float   characters of the value x log2(10) (a sign or a decimal point counts as a character),
 *                 at most log2(number of values in [min, max]) when both bounds are given
 *   date          log2(number of days in the candidate window [after, before] within 1900..2199)
 *   span          per pattern (see patterns.ts); integrator patterns may declare `capacity`, else a
 *                 conservative estimate from the characters of the value
 */
import type { SpanPattern } from "../types.js";

/** Bits per decimal digit. */
export const DIGIT_BITS = Math.log2(10);

/** Charged (one question, at most this many bits) when a question is refused because a value in the hidden text is too costly. */
export const REFUSAL_BITS = 1;

/**
 * Charge of a candidate question whose text holds no candidate: the answer is null without the reader,
 * but that null still tells the agent the text has no value of this type (in the range), one bit.
 * Every candidate question so costs at least 1 bit, so a refusal for a budget under 1 bit says nothing.
 */
export const NO_CANDIDATE_BITS = 1;

/** Date candidates are kept only inside this window (YYYY-MM-DD, inclusive), which bounds what a date can carry. */
export const DATE_CANDIDATE_MIN = "1900-01-01";
export const DATE_CANDIDATE_MAX = "2199-12-31";

/** Float candidates are on a grid of this many decimals at most (candidates.ts drops finer ones). */
export const MAX_DECIMALS = 4;

/**
 * Bits one value of a span pattern can carry: a fixed number for every value, or a function of the
 * normalized value. Not part of the SpanPattern contract: an optional extension read by the session.
 */
export type SpanCapacity = number | ((value: string) => number);

/** A span pattern that declares its capacity. Every default pattern does. */
export interface BoundedSpanPattern extends SpanPattern {
  capacity?: SpanCapacity;
}

/** Bits of an int/float candidate from its canonical label ("1299", "-5", "49.99"). */
export function numberCapacity(label: string): number {
  return label.length * DIGIT_BITS;
}

/**
 * Bits of any value an int/float question with both bounds can return: log2 of the number of integers
 * (int) or of 4-decimal values (float) in [min, max]. Infinity when a bound is missing.
 */
export function numberRangeBits(integer: boolean, min: number | undefined, max: number | undefined): number {
  if (min === undefined || max === undefined) return Infinity;
  const scale = integer ? 1 : 10 ** MAX_DECIMALS;
  const count = Math.floor(max * scale + 1e-6) - Math.ceil(min * scale - 1e-6) + 1;
  return count >= 1 ? Math.log2(count) : 0;
}

function dayNumber(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y!, m! - 1, d!) / 86_400_000;
}

/** Bits of a date candidate: log2(days in [after, before] intersected with the candidate window). */
export function dateWindowBits(after?: string, before?: string): number {
  const lo = after !== undefined && after > DATE_CANDIDATE_MIN ? after : DATE_CANDIDATE_MIN;
  const hi = before !== undefined && before < DATE_CANDIDATE_MAX ? before : DATE_CANDIDATE_MAX;
  if (lo > hi) return 0;
  return Math.log2(dayNumber(hi) - dayNumber(lo) + 1);
}

/** Bits per code point outside ASCII (any Unicode scalar). */
const UNICODE_BITS = Math.log2(0x110000);

/**
 * Fallback for patterns that declare no capacity: characters x log2(alphabet), the alphabet being the
 * character classes present (digits 10, upper 26, lower 26, other ASCII 66; anything outside ASCII
 * counts as a full Unicode code point).
 */
export function genericSpanCapacity(value: string): number {
  const chars = [...value];
  if (chars.some((c) => c.codePointAt(0)! > 0x7f)) return chars.length * UNICODE_BITS;
  let size = 0;
  if (/\d/.test(value)) size += 10;
  if (/[A-Z]/.test(value)) size += 26;
  if (/[a-z]/.test(value)) size += 26;
  if (/[^A-Za-z0-9]/.test(value)) size += 66;
  return chars.length * Math.log2(Math.max(2, size));
}

/** Bits of a span value under `pattern`. Infinity (so the question is refused) if a declared capacity is unusable. */
export function spanCapacity(pattern: SpanPattern, value: string): number {
  const declared = (pattern as BoundedSpanPattern).capacity;
  let bits: unknown;
  try {
    bits = typeof declared === "function" ? declared(value) : declared === undefined ? genericSpanCapacity(value) : declared;
  } catch {
    return Infinity;
  }
  return typeof bits === "number" && bits >= 0 ? bits : Infinity;
}

/** Null if `capacity` (from an integrator pattern) is usable, else a library-written problem description. */
export function capacityProblem(capacity: unknown): string | null {
  if (capacity === undefined || typeof capacity === "function") return null;
  if (typeof capacity === "number" && Number.isFinite(capacity) && capacity >= 0) return null;
  return "has a capacity that is neither a number of bits >= 0 nor a function";
}
