/**
 * Candidate extraction for int, float, date and span questions.
 *
 * Every candidate is produced by a strict pattern over the hidden text and carries a typed value that
 * is safe to hand to the agent: a finite number, a "YYYY-MM-DD" string, or a string that matched a
 * registered span pattern. No other text from the hidden store can become a candidate.
 */
import type { SpanPattern } from "../types.js";
import { DATE_CANDIDATE_MAX, DATE_CANDIDATE_MIN, MAX_DECIMALS } from "./capacity.js";

export interface Candidate<V> {
  /** Typed value handed to the agent if this candidate wins. */
  value: V;
  /** Canonical label (the value as text). */
  label: string;
  /** The match as written in the text, whitespace collapsed. Matched a strict pattern, so it is safe. */
  surface: string;
  /** Offset of the match in its text (for ordering). */
  index: number;
}

// ───────────────────────────── numbers ─────────────────────────────

const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
};

/**
 * A number not glued to a preceding letter or digit (so "SKU123" and the "-03" in "2026-03-04" are not
 * read as numbers). Optional sign (only when preceded by space or start, enforced by the lookbehind),
 * thousands groups separated by comma, no-break space, narrow no-break space or thin space, optional
 * decimals, or a bare ".5".
 */
const NUMBER_RE =
  /(?<![\p{L}\p{N}_])([-−])?(?:(\d{1,3}(?:[,   ]\d{3})+|\d+)(?:\.(\d+))?|\.(\d+))(?!\d)/gu;
const NUMBER_WORD_RE = new RegExp(`\\b(${Object.keys(NUMBER_WORDS).join("|")})\\b`, "giu");
/** Longer digit runs are identifiers, not quantities. */
const MAX_INTEGER_DIGITS = 12;
/** Numbers with more significant digits than this (integer part and decimals together) are dropped. */
const MAX_SIGNIFICANT_DIGITS = 12;

/**
 * True when a number written with these integer and decimal digits is small enough to be a candidate:
 * at most 12 digits (leading zeros of the integer part and trailing zeros of the decimals do not count)
 * and at most 4 decimals. An attacker chooses every digit, so each one is charged; the caps keep a
 * single number from carrying a payload.
 */
function withinDigitCaps(intDigits: string, decimals = ""): boolean {
  if (intDigits.length > MAX_INTEGER_DIGITS) return false;
  const dec = decimals.replace(/0+$/, "");
  if (dec.length > MAX_DECIMALS) return false;
  return intDigits.replace(/^0+/, "").length + dec.length <= MAX_SIGNIFICANT_DIGITS;
}

export interface NumberFilter {
  integer: boolean;
  min?: number;
  max?: number;
}

/** Format a number as a short, canonical label: 1299, 4.5, -5, 0.25. */
export function formatNumber(n: number): string {
  if (Object.is(n, -0)) return "0";
  if (Number.isInteger(n)) return String(n);
  const s = String(Number(n.toPrecision(12)));
  return s;
}

/** All numbers in `text`, in text order, before filtering and dedupe. */
export function scanNumbers(text: string): Array<{ value: number; index: number; surface: string }> {
  const out: Array<{ value: number; index: number; surface: string }> = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const sign = m[1] ? -1 : 1;
    let value: number;
    if (m[2] !== undefined) {
      const intDigits = m[2].replace(/[^\d]/g, "");
      if (!withinDigitCaps(intDigits, m[3])) continue;
      value = Number(m[3] !== undefined ? `${intDigits}.${m[3]}` : intDigits);
    } else if (m[4] !== undefined) {
      if (!withinDigitCaps("", m[4])) continue;
      value = Number(`0.${m[4]}`);
    } else continue;
    value *= sign;
    if (!Number.isFinite(value)) continue;
    out.push({ value: value === 0 ? 0 : value, index: m.index ?? 0, surface: m[0].replace(/\u2212/g, "-") });
  }
  for (const m of text.matchAll(NUMBER_WORD_RE)) {
    const word = (m[1] ?? "").toLowerCase();
    const value = NUMBER_WORDS[word];
    if (value === undefined) continue;
    out.push({ value, index: m.index ?? 0, surface: word });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

/**
 * Number candidates for int/float questions: in text order across `texts`, filtered by type and
 * range (inclusive), deduped by value, capped at `max`. Numbers over the digit caps are never read.
 */
export function extractNumbers(texts: readonly string[], filter: NumberFilter, max: number): Candidate<number>[] {
  const seen = new Set<number>();
  const out: Candidate<number>[] = [];
  let offset = 0;
  for (const text of texts) {
    for (const { value, index, surface } of scanNumbers(text)) {
      if (out.length >= max) return out;
      if (filter.integer && !Number.isSafeInteger(value)) continue;
      if (filter.min !== undefined && value < filter.min) continue;
      if (filter.max !== undefined && value > filter.max) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      out.push({ value, label: formatNumber(value), surface, index: offset + index });
    }
    offset += text.length + 1;
  }
  return out;
}

// ───────────────────────────── dates ─────────────────────────────

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11,
  november: 11, dec: 12, december: 12,
};
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const ORD = "(?:st|nd|rd|th)?";

/** 2026-03-04, 2026/3/4 (year first). */
const ISO_RE = /(?<![\p{N}])(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?![\p{N}])/gu;
/** March 4, 2026 · Mar 4 2026 · Mar. 4th, 2026 */
const MDY_RE = new RegExp(`(?<![\\p{L}])${MONTH}\\.?\\s+(\\d{1,2})${ORD},?\\s+(\\d{4})(?![\\p{N}])`, "giu");
/** 4 March 2026 · 4th of March, 2026 · 4 Mar. 2026 */
const DMY_RE = new RegExp(`(?<![\\p{N}])(\\d{1,2})${ORD}\\s+(?:of\\s+)?${MONTH}\\.?,?\\s+(\\d{4})(?![\\p{N}])`, "giu");
/** 3/4/2026 read as US month/day/year. */
const US_RE = /(?<![\p{N}/])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\p{N}/])/gu;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** "YYYY-MM-DD" if the parts form a real calendar date (years 1000 to 9999), else null. */
export function makeDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return null;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > days) return null;
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/** True when `s` is exactly a valid "YYYY-MM-DD" date. */
export function isIsoDate(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = ISO_DATE_RE.exec(s);
  if (!m) return false;
  return makeDate(Number(m[1]), Number(m[2]), Number(m[3])) === s;
}

function monthNumber(name: string | undefined): number {
  return MONTHS[(name ?? "").toLowerCase()] ?? 0;
}

/** All dates in `text` normalized to YYYY-MM-DD, in text order (overlaps allowed, deduped later). */
export function scanDates(text: string): Array<{ value: string; index: number; surface: string }> {
  const out: Array<{ value: string; index: number; surface: string }> = [];
  const push = (value: string | null, m: RegExpMatchArray) => {
    if (value) out.push({ value, index: m.index ?? 0, surface: m[0].replace(/\s+/g, " ") });
  };
  for (const m of text.matchAll(ISO_RE)) push(makeDate(Number(m[1]), Number(m[2]), Number(m[3])), m);
  for (const m of text.matchAll(MDY_RE)) push(makeDate(Number(m[3]), monthNumber(m[1]), Number(m[2])), m);
  for (const m of text.matchAll(DMY_RE)) push(makeDate(Number(m[3]), monthNumber(m[2]), Number(m[1])), m);
  for (const m of text.matchAll(US_RE)) push(makeDate(Number(m[3]), Number(m[1]), Number(m[2])), m);
  out.sort((a, b) => a.index - b.index);
  return out;
}

export interface DateFilter {
  /** Inclusive lower bound, YYYY-MM-DD. */
  after?: string;
  /** Inclusive upper bound, YYYY-MM-DD. */
  before?: string;
}

/**
 * Date candidates: text order across `texts`, filtered by after/before (inclusive) and kept inside
 * 1900-01-01..2199-12-31 (which bounds what one date can carry, about 16.7 bits), deduped, capped.
 */
export function extractDates(texts: readonly string[], filter: DateFilter, max: number): Candidate<string>[] {
  const seen = new Set<string>();
  const out: Candidate<string>[] = [];
  let offset = 0;
  for (const text of texts) {
    for (const { value, index, surface } of scanDates(text)) {
      if (out.length >= max) return out;
      if (value < DATE_CANDIDATE_MIN || value > DATE_CANDIDATE_MAX) continue;
      if (filter.after !== undefined && value < filter.after) continue;
      if (filter.before !== undefined && value > filter.before) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      out.push({ value, label: value, surface, index: offset + index });
    }
    offset += text.length + 1;
  }
  return out;
}

// ───────────────────────────── spans ─────────────────────────────

/** A private global, non-sticky copy of a pattern's regex, so callers never share lastIndex. */
export function globalCopy(regex: RegExp): RegExp {
  const flags = regex.flags.replace(/[gy]/g, "") + "g";
  return new RegExp(regex.source, flags);
}

/** Apply a pattern's normalizer and the generic cleanup (collapse whitespace, trim). Null if rejected. */
export function normalizeSpan(pattern: SpanPattern, raw: string): string | null {
  let value: unknown = raw;
  if (pattern.normalize) {
    try {
      value = pattern.normalize(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== "string") return null;
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length === 0 || clean.length > pattern.maxLength) return null;
  return clean;
}

/** Span candidates: matches of `pattern` in text order across `texts`, normalized, deduped, capped. */
export function extractSpans(texts: readonly string[], pattern: SpanPattern, max: number): Candidate<string>[] {
  const seen = new Set<string>();
  const out: Candidate<string>[] = [];
  let offset = 0;
  for (const text of texts) {
    const re = globalCopy(pattern.regex);
    for (const m of text.matchAll(re)) {
      if (out.length >= max) return out;
      const raw = m[0];
      if (!raw) continue;
      const value = normalizeSpan(pattern, raw);
      if (value === null || seen.has(value)) continue;
      seen.add(value);
      out.push({ value, label: value, surface: raw.replace(/\s+/g, " ").trim(), index: offset + (m.index ?? 0) });
    }
    offset += text.length + 1;
  }
  return out;
}

/**
 * True when `value` is exactly one whole match of `pattern` (after normalization), so a value typed by
 * the user after escalation obeys the same bound as a candidate. Returns the normalized value or null.
 */
export function matchWholeSpan(pattern: SpanPattern, value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  const re = globalCopy(pattern.regex);
  for (const m of text.matchAll(re)) {
    if (m.index === 0 && m[0].length === text.length) return normalizeSpan(pattern, m[0]);
  }
  // The user may type the normalized form itself (e.g. "15:00" for a "3 pm" pattern).
  for (const m of text.matchAll(globalCopy(pattern.regex))) {
    if (m[0].length === 0) continue;
    const norm = normalizeSpan(pattern, m[0]);
    if (norm !== null && norm === text) return norm;
  }
  return null;
}
