/**
 * Pure packing logic for Kev: escaping, validation, sequence layout and pass splitting.
 * No model, no tokenizer, no platform APIs: everything here is unit-testable with a fake encoder.
 *
 * Layout of one pass (model card recipe):
 *
 *   <state> s1 s2 ... sN
 *   <question> i1 ... iK  <opt> o1 ... </opt>  <opt> ... </opt>  <decide>     (question A)
 *   <question> ...                                                <decide>     (question B)
 *
 * The graph derives segments, positions and the block-causal mask from the delimiter ids, so every
 * question sees the state and itself only. The score of an option is the logit at its `</opt>`.
 *
 * Alignment: with the quantized kernels (q4 MatMulNBits with int8 activations), a branch's scores
 * depend on its start offset modulo the kernels' tile width (measured on cpu: mod 4, up to 0.066 in
 * probability). So each branch after the first is preceded by pad tokens (attention_mask 0) that put
 * its start at the same offset modulo `branchAlign` as when the question is asked alone. With that,
 * packed and single-question answers are bit-identical on cpu.
 */
import type { ChoiceQuestion } from "blinders";

/** Token ids of the five Kev delimiters (config.json `kev.delimiter_ids`). */
export interface KevDelimiterIds {
  /** `<|fim_prefix|>`: starts the state. */
  state: number;
  /** `<|fim_middle|>`: starts a question branch. */
  question: number;
  /** `<|box_start|>`: opens an option. */
  option_start: number;
  /** `<|box_end|>`: closes an option; its logit is the option's score. */
  option_end: number;
  /** `<|fim_suffix|>`: closes a question branch. */
  decide: number;
}

/** Documented ids for kev-0.6b (Qwen3 vocabulary). Used when the model config does not carry them. */
export const DEFAULT_KEV_DELIMITER_IDS: Readonly<KevDelimiterIds> = Object.freeze({
  state: 151659,
  question: 151660,
  option_start: 151648,
  option_end: 151649,
  decide: 151661,
});

/** Limits from the model card. */
export const KEV_LIMITS = Object.freeze({
  /** Hard limit for the state, and for state + any one branch, and (here) for one packed pass. */
  maxSequenceTokens: 8192,
  /** Default cut for the state. Kev was trained at 384 state tokens; longer inputs run but are untested. */
  defaultMaxStateTokens: 2048,
  /** Choice questions take 1 to 255 options. */
  maxOptions: 255,
  /** Branch starts are aligned to this many tokens (see the note at the top of pack.ts). */
  defaultBranchAlign: 32,
  /** `<|endoftext|>`, config.json pad_token_id. */
  padTokenId: 151643,
});

const SPECIAL_TOKEN = /<\|([A-Za-z0-9_]+)\|>/g;

/**
 * Make caller text unable to produce a special token: `<|name|>` -> `<¦name¦>` (U+00A6).
 * Applied to the state, every instruction and every option before tokenizing.
 * Repeated until stable, so the output never contains `<|name|>`.
 */
export function escapeKevText(text: string): string {
  let out = text;
  for (;;) {
    const next = out.replace(SPECIAL_TOKEN, "<¦$1¦>");
    if (next === out) return out;
    out = next;
  }
}

/** Throws a TypeError / RangeError naming the offending field. */
export function validateKevInput(
  state: unknown,
  questions: unknown,
  maxOptions: number = KEV_LIMITS.maxOptions,
  label = "Kev",
): asserts questions is ChoiceQuestion[] {
  if (typeof state !== "string") throw new TypeError(`${label}: state must be a string`);
  if (!Array.isArray(questions)) throw new TypeError(`${label}: questions must be an array of { instruction, options }`);
  questions.forEach((q: unknown, i) => {
    if (typeof q !== "object" || q === null) throw new TypeError(`${label}: questions[${i}] must be an object`);
    const { instruction, options } = q as Partial<ChoiceQuestion>;
    if (typeof instruction !== "string" || instruction.trim() === "") {
      throw new TypeError(`${label}: questions[${i}].instruction must be a non-empty string`);
    }
    if (!Array.isArray(options)) throw new TypeError(`${label}: questions[${i}].options must be an array of strings`);
    if (options.length < 1) throw new RangeError(`${label}: questions[${i}] needs at least 1 option`);
    if (options.length > maxOptions) {
      throw new RangeError(`${label}: questions[${i}] has ${options.length} options; the model takes at most ${maxOptions}`);
    }
    options.forEach((o: unknown, j) => {
      if (typeof o !== "string" || o.trim() === "") {
        throw new TypeError(`${label}: questions[${i}].options[${j}] must be a non-empty string`);
      }
    });
  });
}

/** Tokenizes text without adding special tokens. */
export type KevEncode = (text: string) => ArrayLike<number>;

export interface KevPackOptions {
  delimiters?: KevDelimiterIds;
  /** State tokens kept (from the start). Default 2048. */
  maxStateTokens?: number;
  /** Max tokens in one packed pass, delimiters included. Default 8192. */
  maxSequenceTokens?: number;
  /** Default 255. */
  maxOptions?: number;
  /** Pad between branches so each starts at the offset (mod this) it has when asked alone. 1 disables. Default 32. */
  branchAlign?: number;
  /** Token used for alignment padding (masked out). Default 151643. */
  padTokenId?: number;
}

export interface KevPass {
  /** The packed sequence for one forward pass. */
  inputIds: number[];
  /** 1 for real tokens, 0 for alignment padding. Same length as inputIds. */
  attentionMask: number[];
  /** Indices (into the caller's questions array) of the questions in this pass, in order. */
  questionIndices: number[];
  /** For each question in this pass, the absolute position of each option's `</opt>` token. */
  optionEnds: number[][];
  /** State tokens included in this pass (after every cut). */
  stateTokens: number;
}

export interface KevPackResult {
  passes: KevPass[];
  /** State length in tokens after escaping, before any cut. */
  stateTokensTotal: number;
  /** True when some pass got fewer state tokens than stateTokensTotal. */
  truncated: boolean;
}

/**
 * Pack a state and its questions into one or more sequences.
 *
 * - All caller text is escaped; any delimiter id the encoder still returns for caller text is dropped,
 *   so delimiters appear only where this function puts them.
 * - The state is cut to `maxStateTokens`. A question whose branch is too long to fit next to that
 *   state gets a shorter state (the most it can have within `maxSequenceTokens`); a branch that cannot
 *   fit even with an empty state throws.
 * - Questions are packed greedily in order; a new pass starts when the next branch (plus its alignment
 *   padding) would push the pass over `maxSequenceTokens`. A question sees exactly the tokens, positions
 *   and alignment it would get if asked alone.
 */
export function packKevSequence(
  encode: KevEncode,
  state: string,
  questions: ChoiceQuestion[],
  options: KevPackOptions = {},
): KevPackResult {
  const d = options.delimiters ?? DEFAULT_KEV_DELIMITER_IDS;
  const maxSeq = positiveInt(options.maxSequenceTokens ?? KEV_LIMITS.maxSequenceTokens, "maxSequenceTokens");
  const maxState = positiveInt(options.maxStateTokens ?? KEV_LIMITS.defaultMaxStateTokens, "maxStateTokens");
  const align = positiveInt(options.branchAlign ?? KEV_LIMITS.defaultBranchAlign, "branchAlign");
  const padId = options.padTokenId ?? KEV_LIMITS.padTokenId;
  validateKevInput(state, questions, options.maxOptions ?? KEV_LIMITS.maxOptions);

  const delimiterIds = new Set([d.state, d.question, d.option_start, d.option_end, d.decide]);
  const enc = (text: string): number[] => {
    const ids = encode(escapeKevText(text));
    const out: number[] = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i] as number;
      if (!delimiterIds.has(id)) out.push(id);
    }
    return out;
  };

  const stateIds = enc(state);
  const stateCut = Math.min(stateIds.length, maxState);

  const branches = questions.map((q, index) => {
    const tokens: number[] = [d.question, ...enc(q.instruction)];
    const ends: number[] = [];
    for (const option of q.options) {
      tokens.push(d.option_start, ...enc(option), d.option_end);
      ends.push(tokens.length - 1);
    }
    tokens.push(d.decide);
    const room = maxSeq - 1 - tokens.length;
    if (room < 0) {
      throw new RangeError(
        `Kev: questions[${index}] is ${tokens.length} tokens (instruction + options + delimiters); ` +
          `with the state delimiter it must fit in ${maxSeq}`,
      );
    }
    return { index, tokens, ends, stateLen: Math.min(stateCut, room) };
  });

  const passes: KevPass[] = [];
  const openByStateLen = new Map<number, KevPass>();
  for (const b of branches) {
    let pass = openByStateLen.get(b.stateLen);
    const used = pass ? pass.inputIds.length - 1 - b.stateLen : 0;
    const pad = (align - (used % align)) % align;
    if (!pass || pass.inputIds.length + pad + b.tokens.length > maxSeq) {
      const inputIds = [d.state, ...stateIds.slice(0, b.stateLen)];
      pass = { inputIds, attentionMask: inputIds.map(() => 1), questionIndices: [], optionEnds: [], stateTokens: b.stateLen };
      passes.push(pass);
      openByStateLen.set(b.stateLen, pass);
    } else {
      for (let i = 0; i < pad; i++) {
        pass.inputIds.push(padId);
        pass.attentionMask.push(0);
      }
    }
    const base = pass.inputIds.length;
    pass.inputIds.push(...b.tokens);
    for (let i = 0; i < b.tokens.length; i++) pass.attentionMask.push(1);
    pass.questionIndices.push(b.index);
    pass.optionEnds.push(b.ends.map((e) => base + e));
  }

  return {
    passes,
    stateTokensTotal: stateIds.length,
    truncated: passes.some((p) => p.stateTokens < stateIds.length),
  };
}

/** Numerically stable softmax in float64. */
export function softmax(xs: ArrayLike<number>): number[] {
  let max = -Infinity;
  for (let i = 0; i < xs.length; i++) max = Math.max(max, xs[i] as number);
  const exps: number[] = [];
  let sum = 0;
  for (let i = 0; i < xs.length; i++) {
    const e = Math.exp((xs[i] as number) - max);
    exps.push(e);
    sum += e;
  }
  return exps.map((e) => e / sum);
}

/** Turn one pass's per-token logits into one distribution per question (aligned with pass.questionIndices). */
export function readKevDistributions(pass: KevPass, logits: ArrayLike<number>): number[][] {
  if (logits.length !== pass.inputIds.length) {
    throw new Error(`Kev: model returned ${logits.length} scores for a ${pass.inputIds.length}-token sequence`);
  }
  return pass.optionEnds.map((ends, k) => {
    const p = softmax(ends.map((i) => logits[i] as number));
    if (!p.every(Number.isFinite)) {
      throw new Error(`Kev: non-finite scores for questions[${pass.questionIndices[k]}]`);
    }
    return p;
  });
}

function positiveInt(n: number, name: string): number {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`Kev: ${name} must be a positive integer, got ${n}`);
  return n;
}
