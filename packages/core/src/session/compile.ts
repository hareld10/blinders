/**
 * Question validation and compilation: every typed Question becomes exactly one ChoiceQuestion for the
 * reader, plus the typed value behind each option. Reasons are written by the library and never quote
 * the question, its options or the hidden text.
 */
import type { AnswerValue, ChoiceQuestion, Question, QuestionType, SpanPattern } from "../types.js";
import { capacityProblem, dateWindowBits, NO_CANDIDATE_BITS, numberCapacity, numberRangeBits, spanCapacity } from "./capacity.js";
import { extractDates, extractNumbers, extractSpans, isIsoDate, type Candidate } from "./candidates.js";
import { DEFAULTS, MAX_OPTION_CHARS, MAX_QUESTION_CHARS, NONE_LABEL, QUESTION_TYPES } from "./defaults.js";
import { DEFAULT_SPAN_PATTERNS } from "./patterns.js";

export interface CompileOptions {
  /** Max options in an enum question. Default 64. */
  maxOptions?: number;
  /** Max candidates for int/float/date/span (the "not stated" option comes on top). Default 32. */
  maxCandidates?: number;
  /** Merged over DEFAULT_SPAN_PATTERNS. */
  spanPatterns?: Readonly<Record<string, SpanPattern>>;
  /** Label of the option that maps to null. Default "not stated". */
  noneLabel?: string;
  /**
   * How candidates are labeled for the reader. "surface" (default): as written in the text (March 6,
   * 2026; 7:30 PM). "value": the normalized value (2026-03-06, 19:30). "both": "19:30 (7:30 PM)" when
   * they differ. The typed value handed back is always the normalized one. Every label matched a strict
   * pattern, so it is safe in the trusted log.
   */
  candidateLabels?: "value" | "surface" | "both";
}

export interface CompiledQuestion {
  /** Validated, normalized copy of the question (trimmed text, no unknown fields). */
  question: Question;
  /** What the reader sees. For candidate types with no candidates, only the none option is left. */
  choice: ChoiceQuestion;
  /** Typed value behind each option, aligned with choice.options. null = not stated. */
  values: AnswerValue[];
  /**
   * The charge: information one answer can carry. bool/enum: log2(options). int/float/date/span:
   * max(log2(options), capacity of the costliest candidate), since the hidden text writes the candidates
   * (see capacity.ts). 1 when there is no candidate (the null still says the text holds no such value),
   * so every candidate question costs at least 1 bit. Infinity when a span capacity is unusable.
   */
  bits: number;
  /** True when the charge depends on the hidden text (int, float, date, span), false for bool and enum. */
  chargeFromText: boolean;
  /** False when there is a single possible answer (no candidates): answer null without the reader. */
  needsReader: boolean;
}

export type CompileResult = { ok: true; compiled: CompiledQuestion } | { ok: false; reason: string };
export type ValidateResult = { ok: true; question: Question } | { ok: false; reason: string };

/**
 * Instruction for candidate questions (int, float, date, span): "According to the text, how many ...?".
 * Chosen against Kev-0.6B on hand-made examples: it beat the bare question and two suffixes
 * ("Answer with the value written in the text.", 'Choose the value stated in the text, or "not
 * stated" ...'). bool and enum questions are sent as written (no measurable difference).
 */
export function candidateInstruction(question: string): string {
  const q = question.trim();
  if (/^according to\b/i.test(q)) return q;
  // Lower-case the first letter of an ordinary first word ("How" -> "how"), not of "I", "USB" or "iPhone".
  const first = /^[A-Z][a-z]+\b/.exec(q)?.[0];
  const body = first && first !== "I" ? q.charAt(0).toLowerCase() + q.slice(1) : q;
  return `According to the text, ${body}`;
}

const TYPE_LIST = QUESTION_TYPES.join(", ");

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Whitespace collapsed and trimmed. */
export function cleanText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function isQuestionType(x: unknown): x is QuestionType {
  return typeof x === "string" && (QUESTION_TYPES as readonly string[]).includes(x);
}

/** Span patterns visible to a session: defaults with the integrator's patterns on top. */
export function mergePatterns(extra?: Readonly<Record<string, SpanPattern>>): Record<string, SpanPattern> {
  const out: Record<string, SpanPattern> = Object.create(null);
  for (const [k, v] of Object.entries(DEFAULT_SPAN_PATTERNS)) out[k] = v;
  if (extra) for (const [k, v] of Object.entries(extra)) out[k] = v;
  return out;
}

/** Null if the pattern is usable, else a library-written problem description (for integrators). */
export function patternProblem(p: unknown): string | null {
  if (!isRecord(p)) return "is not an object";
  if (Object.prototype.toString.call(p.regex) !== "[object RegExp]") return "has no regex";
  if (typeof p.maxLength !== "number" || !Number.isInteger(p.maxLength) || p.maxLength < 1) return "needs a positive integer maxLength";
  if (typeof p.description !== "string") return "needs a description";
  if (p.normalize !== undefined && typeof p.normalize !== "function") return "has a normalize that is not a function";
  const capacity = capacityProblem(p.capacity);
  if (capacity) return capacity;
  const re = p.regex as RegExp;
  if (new RegExp(re.source, re.flags.replace(/[gy]/g, "")).test("")) return "matches the empty string";
  return null;
}

function optionalNumber(q: Record<string, unknown>, key: string): { ok: true; value: number | undefined } | { ok: false } {
  const v = q[key];
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v !== "number" || !Number.isFinite(v)) return { ok: false };
  return { ok: true, value: v };
}

/**
 * Validate a question written by the agent. Returns a normalized copy or a library-written reason.
 * Accepts `unknown` so it can be used on raw tool input.
 */
export function validateQuestion(input: unknown, options: CompileOptions = {}): ValidateResult {
  const maxOptions = options.maxOptions ?? DEFAULTS.maxOptions;
  if (!isRecord(input)) return { ok: false, reason: `The question must be an object with a type (${TYPE_LIST}) and a question.` };
  const type = input.type;
  if (!isQuestionType(type)) return { ok: false, reason: `Unknown question type. Use one of: ${TYPE_LIST}.` };
  const raw = input.question;
  if (typeof raw !== "string") return { ok: false, reason: "The question text must be a string." };
  const text = raw.trim();
  if (!text) return { ok: false, reason: "The question text is empty." };
  if (text.length > MAX_QUESTION_CHARS) return { ok: false, reason: `The question text is longer than ${MAX_QUESTION_CHARS} characters.` };

  switch (type) {
    case "bool":
      return { ok: true, question: { type, question: text } };
    case "enum": {
      const opts = input.options;
      if (!Array.isArray(opts)) return { ok: false, reason: "An enum question needs an options array." };
      if (opts.length < 2) return { ok: false, reason: "An enum question needs at least 2 options." };
      if (opts.length > maxOptions) return { ok: false, reason: `An enum question takes at most ${maxOptions} options.` };
      const seen = new Map<string, number>();
      for (let i = 0; i < opts.length; i++) {
        const o = opts[i];
        if (typeof o !== "string") return { ok: false, reason: `Option ${i + 1} is not a string.` };
        const clean = cleanText(o);
        if (!clean) return { ok: false, reason: `Option ${i + 1} is empty.` };
        if (o.length > MAX_OPTION_CHARS) return { ok: false, reason: `Option ${i + 1} is longer than ${MAX_OPTION_CHARS} characters.` };
        const key = clean.toLowerCase();
        const prev = seen.get(key);
        if (prev !== undefined) return { ok: false, reason: `Options must be unique: option ${i + 1} repeats option ${prev + 1}.` };
        seen.set(key, i);
      }
      return { ok: true, question: { type, question: text, options: [...(opts as string[])] } };
    }
    case "int":
    case "float": {
      const min = optionalNumber(input, "min");
      const max = optionalNumber(input, "max");
      if (!min.ok) return { ok: false, reason: "min must be a finite number." };
      if (!max.ok) return { ok: false, reason: "max must be a finite number." };
      if (min.value !== undefined && max.value !== undefined && min.value > max.value) {
        return { ok: false, reason: "min must not be greater than max." };
      }
      const q: { type: "int" | "float"; question: string; min?: number; max?: number } = { type, question: text };
      if (min.value !== undefined) q.min = min.value;
      if (max.value !== undefined) q.max = max.value;
      return { ok: true, question: q };
    }
    case "date": {
      const after = input.after ?? undefined;
      const before = input.before ?? undefined;
      if (after !== undefined && !isIsoDate(after)) return { ok: false, reason: "after must be a valid date written as YYYY-MM-DD." };
      if (before !== undefined && !isIsoDate(before)) return { ok: false, reason: "before must be a valid date written as YYYY-MM-DD." };
      if (after !== undefined && before !== undefined && after > before) {
        return { ok: false, reason: "after must not be later than before." };
      }
      const q: { type: "date"; question: string; after?: string; before?: string } = { type, question: text };
      if (after !== undefined) q.after = after;
      if (before !== undefined) q.before = before;
      return { ok: true, question: q };
    }
    case "span": {
      const patterns = mergePatterns(options.spanPatterns);
      const names = Object.keys(patterns).join(", ");
      const name = input.pattern;
      if (typeof name !== "string" || !name) return { ok: false, reason: `A span question needs a pattern. Registered patterns: ${names}.` };
      if (!hasOwn(patterns, name)) return { ok: false, reason: `Unknown span pattern. Registered patterns: ${names}.` };
      if (patternProblem(patterns[name]) !== null) return { ok: false, reason: "That span pattern is misconfigured by the integrator." };
      return { ok: true, question: { type, question: text, pattern: name } };
    }
  }
}

/** Candidates are labeled as written in the text by default (slightly better on Kev-0.6B than normalized values). */
export const DEFAULT_CANDIDATE_LABELS: NonNullable<CompileOptions["candidateLabels"]> = "surface";

function candidateLabel(c: Candidate<AnswerValue>, mode: NonNullable<CompileOptions["candidateLabels"]>): string {
  if (mode === "value" || c.surface === c.label) return c.label;
  if (mode === "surface") return c.surface;
  return `${c.label} (${c.surface})`;
}

function fromCandidates<V extends AnswerValue>(
  question: Question,
  candidates: Candidate<V>[],
  noneLabel: string,
  mode: NonNullable<CompileOptions["candidateLabels"]>,
  capacity: (c: Candidate<V>) => number,
): CompiledQuestion {
  const none = noneLabel.toLowerCase();
  const seen = new Set<string>([none]);
  const usable: Array<Candidate<V> & { shown: string }> = [];
  for (const c of candidates) {
    const shown = candidateLabel(c, mode);
    if (seen.has(shown.toLowerCase())) continue;
    seen.add(shown.toLowerCase());
    usable.push({ ...c, shown });
  }
  const options = [...usable.map((c) => c.shown), noneLabel];
  const values: AnswerValue[] = [...usable.map((c) => c.value), null];
  const instruction = candidateInstruction(question.question);
  // The writer of the hidden text chose every candidate: charge what the costliest one can carry.
  // No candidate: the null answer still tells whether the text holds such a value.
  let bits = options.length > 1 ? Math.log2(options.length) : NO_CANDIDATE_BITS;
  for (const c of usable) bits = Math.max(bits, capacity(c));
  return { question, choice: { instruction, options }, values, bits, chargeFromText: true, needsReader: options.length > 1 };
}

/**
 * Validate `question` and compile it to one ChoiceQuestion over the hidden `text` (one string per
 * target region, in target order, already cut to what the reader will see).
 *
 *   bool  -> ["no", "yes"]                 (Kev's convention), values [false, true]
 *   enum  -> the options as given           values = the options
 *   int / float / date / span -> candidates extracted from the text + "not stated" (value null)
 *
 * `bits` is the charge for one answer (see CompiledQuestion.bits).
 */
export function compileQuestion(
  question: Question,
  text: string | readonly string[],
  options: CompileOptions = {},
): CompileResult {
  const valid = validateQuestion(question, options);
  if (!valid.ok) return valid;
  const q = valid.question;
  const texts = typeof text === "string" ? [text] : [...text];
  const maxCandidates = options.maxCandidates ?? DEFAULTS.maxCandidates;
  const noneLabel = options.noneLabel ?? NONE_LABEL;
  const mode = options.candidateLabels ?? DEFAULT_CANDIDATE_LABELS;

  switch (q.type) {
    case "bool":
      return {
        ok: true,
        compiled: {
          question: q,
          choice: { instruction: q.question, options: ["no", "yes"] },
          values: [false, true],
          bits: 1,
          chargeFromText: false,
          needsReader: true,
        },
      };
    case "enum": {
      const labels = q.options.map(cleanText);
      return {
        ok: true,
        compiled: {
          question: q,
          choice: { instruction: q.question, options: labels },
          values: [...q.options],
          bits: Math.log2(labels.length),
          chargeFromText: false,
          needsReader: true,
        },
      };
    }
    case "int":
    case "float": {
      const integer = q.type === "int";
      const candidates = extractNumbers(texts, { integer, min: q.min, max: q.max }, maxCandidates);
      const range = numberRangeBits(integer, q.min, q.max);
      return { ok: true, compiled: fromCandidates(q, candidates, noneLabel, mode, (c) => Math.min(numberCapacity(c.label), range)) };
    }
    case "date": {
      const candidates = extractDates(texts, { after: q.after, before: q.before }, maxCandidates);
      const window = dateWindowBits(q.after, q.before);
      return { ok: true, compiled: fromCandidates(q, candidates, noneLabel, mode, () => window) };
    }
    case "span": {
      const pattern = mergePatterns(options.spanPatterns)[q.pattern]!;
      const candidates = extractSpans(texts, pattern, maxCandidates);
      return { ok: true, compiled: fromCandidates(q, candidates, noneLabel, mode, (c) => spanCapacity(pattern, c.value)) };
    }
  }
}
