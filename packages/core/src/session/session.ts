/**
 * The trusted-side session: ask (resolve, validate, compile, bound, read, map, defer, check, record).
 *
 * Invariant: an Answer (and so a tool result) is built only from library-written strings, validated
 * region ids, the typed value of a compiled option, and rounded numbers (p to 1 decimal). Hidden text
 * goes to the reader (state) and to the user (onEscalate), never into an Answer. ask() never throws.
 *
 * Budget: each question is charged what its answer can carry (compile.ts, capacity.ts) before the
 * reader is called. A question that costs more than is left is refused; when the cost came from the
 * hidden text, the refusal itself tells the agent something, so it is counted too (one question and
 * at most 1 bit). The ledger key of a region is its HiddenRegion.budgetKey when the mask set one
 * (regions cut from one piece of content share it), else a hash of its text; a question charges each
 * distinct key once. Neighbor regions included in the reader state can steer the answer as much as a
 * target, so they are charged the same, and a neighbor over budget refuses the question.
 *
 * Not charged: the rounded p (5 levels from 0.6 to 1 on an ok answer) and the status (ok, deferred,
 * unstable, a failed reader) can carry about 2.5 bits per answer beyond the value. The question cap
 * bounds them (docs/ARCHITECTURE.md, "core: session").
 */
import type {
  Answer,
  AnswerStatus,
  AnswerValue,
  AskOptions,
  BudgetLedger,
  ChoiceQuestion,
  Escalation,
  HiddenRegion,
  LogEntry,
  MaskResult,
  Question,
  QuestionType,
  Reader,
  RegionSummary,
  Session,
  SessionOptions,
  SpanPattern,
  Target,
  ToolDefinition,
} from "../types.js";
import { isIsoDate, matchWholeSpan } from "./candidates.js";
import { cleanText, compileQuestion, isQuestionType, mergePatterns, patternProblem, type CompiledQuestion } from "./compile.js";
import { REFUSAL_BITS, type BoundedSpanPattern } from "./capacity.js";
import { DEFAULTS, MAX_NEIGHBORS, MAX_TARGETS, REGION_KINDS } from "./defaults.js";
import { ledgerKeyOf } from "./hash.js";
import { cutText, DEFAULT_STATE_FRAMING, fitState, renderBareState, renderState, type StateFraming, type StateRegion } from "./state.js";
import { createTools } from "./tools.js";

// ───────────────────────────── options ─────────────────────────────

/**
 * Session options that are not (yet) in the SessionOptions contract. Accepted by createSession next to
 * SessionOptions.
 */
export interface SessionExtraOptions {
  /**
   * Cap on the total reader state in characters: trusted framing, every target region and any neighbor
   * regions together. Default 8000 (about 2000 tokens, the Kev reader's default window). Target regions
   * share it fairly (short regions keep all their text, long ones split the rest); neighbors get what
   * is left after the targets.
   */
  maxTotalStateChars?: number;
  /**
   * How the reader state is framed. "minimal" (default): the target text alone, or "{Kind}:" headers
   * when several regions share the state. "full": the documented format with "Page:", "Section:" and
   * region ids. Chosen against Kev-0.6B, which scored better with "minimal" (29/30 vs 26/30).
   */
  stateFraming?: StateFraming;
  /**
   * Span patterns may declare `capacity`: the bits one value can carry (a number, or a function of the
   * normalized value). Without it a value is charged characters x log2(the character classes it uses).
   */
  spanPatterns?: Record<string, BoundedSpanPattern>;
}

export interface ResolvedSessionOptions {
  reader: Reader | undefined;
  ledger: BudgetLedger;
  maxQuestionsPerRegion: number;
  maxBitsPerRegion: number;
  minConfidence: number;
  maxStateChars: number;
  maxTotalStateChars: number;
  stateFraming: StateFraming;
  maxOptions: number;
  maxCandidates: number;
  spanPatterns: Record<string, SpanPattern>;
  onEscalate: SessionOptions["onEscalate"];
  onRecord: SessionOptions["onRecord"];
}

function framingOption(value: unknown): StateFraming {
  if (value === undefined) return DEFAULT_STATE_FRAMING;
  if (value !== "minimal" && value !== "full") throw new TypeError('blinders: stateFraming must be "minimal" or "full".');
  return value;
}

function positiveInt(name: string, value: unknown, fallback: number, min = 1): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new TypeError(`blinders: ${name} must be an integer >= ${min}.`);
  }
  return value;
}

/** Fill defaults and check the integrator's options. Throws TypeError on a bad configuration. */
export function resolveSessionOptions(options: SessionOptions & SessionExtraOptions = {}): ResolvedSessionOptions {
  const maxBits = options.maxBitsPerRegion ?? DEFAULTS.maxBitsPerRegion;
  if (typeof maxBits !== "number" || !Number.isFinite(maxBits) || maxBits < 0) {
    throw new TypeError("blinders: maxBitsPerRegion must be a finite number >= 0.");
  }
  const minConfidence = options.minConfidence ?? DEFAULTS.minConfidence;
  if (typeof minConfidence !== "number" || !(minConfidence >= 0 && minConfidence <= 1)) {
    throw new TypeError("blinders: minConfidence must be a number from 0 to 1.");
  }
  if (options.reader !== undefined && (typeof options.reader !== "object" || options.reader === null || typeof options.reader.decide !== "function")) {
    throw new TypeError("blinders: reader must implement decide(state, questions).");
  }
  const spanPatterns = mergePatterns(options.spanPatterns);
  for (const [name, p] of Object.entries(spanPatterns)) {
    const problem = patternProblem(p);
    if (problem) throw new TypeError(`blinders: span pattern "${name}" ${problem}.`);
  }
  return {
    reader: options.reader,
    ledger: options.ledger ?? new Map(),
    maxQuestionsPerRegion: positiveInt("maxQuestionsPerRegion", options.maxQuestionsPerRegion, DEFAULTS.maxQuestionsPerRegion, 0),
    maxBitsPerRegion: maxBits,
    minConfidence,
    maxStateChars: positiveInt("maxStateChars", options.maxStateChars, DEFAULTS.maxStateChars),
    maxTotalStateChars: positiveInt("maxTotalStateChars", options.maxTotalStateChars, DEFAULTS.maxTotalStateChars),
    stateFraming: framingOption(options.stateFraming),
    maxOptions: positiveInt("maxOptions", options.maxOptions, DEFAULTS.maxOptions, 2),
    maxCandidates: positiveInt("maxCandidates", options.maxCandidates, DEFAULTS.maxCandidates),
    spanPatterns,
    onEscalate: options.onEscalate,
    onRecord: options.onRecord,
  };
}

// ───────────────────────────── regions and targets ─────────────────────────────

export interface SessionRegion {
  summary: RegionSummary;
  hidden: HiddenRegion;
  /** Position in document order. */
  index: number;
  /** Ledger key: from HiddenRegion.budgetKey when the mask set one, else a hash of the full hidden text. */
  key: string;
}

const ID_RE = /^untrusted#[1-9]\d{0,8}$/;
/** Also accepts the placeholder as the agent sees it: "[untrusted#7 review, 412 chars]", or "#7" / "7". */
const LOOSE_ID_RE = /^\[?\s*(?:untrusted)?#?([1-9]\d{0,8})(?:\s+[a-z-]+)?(?:\s*,\s*\d+\s*chars?)?\s*\]?$/i;

function normalizeId(raw: string): string | null {
  const s = raw.trim();
  if (ID_RE.test(s)) return s;
  const m = LOOSE_ID_RE.exec(s);
  return m ? `untrusted#${m[1]}` : null;
}

type Resolved = { ok: true; regions: SessionRegion[] } | { ok: false; reason: string };

export function resolveTarget(target: unknown, regions: ReadonlyMap<string, SessionRegion>): Resolved {
  const usage = 'Target one region id such as "untrusted#7", a list of ids, or every region of a kind such as "kind:review".';
  const items: unknown[] = Array.isArray(target) ? target : [target];
  if (items.length === 0) return { ok: false, reason: `The target list is empty. ${usage}` };
  if (items.length > MAX_TARGETS * 4) return { ok: false, reason: `At most ${MAX_TARGETS} regions per question.` };
  const out: SessionRegion[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string" || item.length > 200) return { ok: false, reason: `Each target must be a string. ${usage}` };
    const s = item.trim();
    const kindMatch = /^kind\s*:\s*(.*)$/i.exec(s);
    if (kindMatch) {
      const kind = (kindMatch[1] ?? "").trim().toLowerCase();
      if (!(REGION_KINDS as readonly string[]).includes(kind)) {
        return { ok: false, reason: `Unknown region kind. Kinds: ${REGION_KINDS.join(", ")}.` };
      }
      const matches = [...regions.values()].filter((r) => r.summary.kind === kind);
      if (matches.length === 0) return { ok: false, reason: `There are no ${kind} regions on this page.` };
      for (const r of matches) if (!seen.has(r.summary.id)) (seen.add(r.summary.id), out.push(r));
      continue;
    }
    const id = normalizeId(s);
    if (!id) return { ok: false, reason: `A target is not a region id. ${usage}` };
    const region = regions.get(id);
    if (!region) return { ok: false, reason: `Unknown region ${id}. Use the ids shown in the page text or listed by blinders_regions.` };
    if (!seen.has(id)) (seen.add(id), out.push(region));
  }
  if (out.length > MAX_TARGETS) {
    return { ok: false, reason: `The target covers ${out.length} regions; at most ${MAX_TARGETS} per question. Ask about smaller groups of ids.` };
  }
  out.sort((a, b) => a.index - b.index);
  return { ok: true, regions: out };
}

function pickNeighbors(targets: SessionRegion[], perSide: number, regions: ReadonlyMap<string, SessionRegion>): SessionRegion[] {
  if (perSide <= 0) return [];
  const targetIds = new Set(targets.map((t) => t.summary.id));
  const picked = new Map<string, SessionRegion>();
  for (const t of targets) {
    const ns = (Array.isArray(t.summary.neighbors) ? t.summary.neighbors : [])
      .map((id) => regions.get(id))
      .filter((r): r is SessionRegion => r !== undefined && !targetIds.has(r.summary.id))
      .sort((a, b) => a.index - b.index);
    const before = ns.filter((r) => r.index < t.index).slice(-perSide);
    const after = ns.filter((r) => r.index > t.index).slice(0, perSide);
    for (const r of [...before, ...after]) picked.set(r.summary.id, r);
  }
  return [...picked.values()].sort((a, b) => a.index - b.index);
}

// ───────────────────────────── values ─────────────────────────────

const STRICT_NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * Check a value supplied by the user after escalation against the question's type and bounds.
 * Returns the canonical value, or undefined if it does not type-check.
 */
export function checkUserValue(question: Question, value: unknown, patterns: Readonly<Record<string, SpanPattern>>): AnswerValue | undefined {
  if (value === undefined) return undefined;
  if (value === null) return question.type === "bool" || question.type === "enum" ? undefined : null;
  switch (question.type) {
    case "bool":
      return typeof value === "boolean" ? value : undefined;
    case "enum": {
      if (typeof value !== "string") return undefined;
      const want = cleanText(value).toLowerCase();
      return question.options.find((o) => cleanText(o).toLowerCase() === want);
    }
    case "int":
    case "float": {
      let n: number;
      if (typeof value === "number") n = value;
      else if (typeof value === "string" && STRICT_NUMBER_RE.test(value.trim())) n = Number(value.trim());
      else return undefined;
      if (!Number.isFinite(n)) return undefined;
      if (question.type === "int" && !Number.isSafeInteger(n)) return undefined;
      if (question.min !== undefined && n < question.min) return undefined;
      if (question.max !== undefined && n > question.max) return undefined;
      return n === 0 ? 0 : n;
    }
    case "date": {
      if (!isIsoDate(value)) return undefined;
      if (question.after !== undefined && value < question.after) return undefined;
      if (question.before !== undefined && value > question.before) return undefined;
      return value;
    }
    case "span": {
      if (typeof value !== "string") return undefined;
      const pattern = Object.prototype.hasOwnProperty.call(patterns, question.pattern) ? patterns[question.pattern] : undefined;
      if (!pattern) return undefined;
      return matchWholeSpan(pattern, value) ?? undefined;
    }
  }
}

/** Validate and normalize one reader distribution. Null if unusable. */
export function normalizeDistribution(raw: unknown, size: number): number[] | null {
  if (!Array.isArray(raw) || raw.length !== size) return null;
  let sum = 0;
  for (const x of raw) {
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0) return null;
    sum += x;
  }
  if (!(sum > 0)) return null;
  return raw.map((x: number) => x / sum);
}

function argmax(xs: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < xs.length; i++) if (xs[i]! > xs[best]!) best = i;
  return best;
}

const round2 = (x: number) => Math.round(x * 100) / 100;
/** Agent-facing probabilities: 1 decimal, so p carries little beyond the value. */
const round1 = (x: number) => Math.round(x * 10) / 10;
const floor2 = (x: number) => Math.max(0, Math.floor(x * 100 + 1e-9) / 100);

// ───────────────────────────── reasons (library-written) ─────────────────────────────

const R = {
  noReader:
    "No reader is configured, so hidden regions cannot be questioned. The page is masked; work from the visible text or ask the user.",
  internal: "Blinders hit an internal error; the question was not answered.",
  readerFailed: "The reader failed to answer. The question was counted against the budget.",
  noCandidates:
    "The hidden text contains no value of this type (in the given range), so the answer is null. The reader was not asked.",
  deferred: (min: number) =>
    `The reader was not confident enough (below ${min}), so the value is withheld.`,
  unstable:
    "The answer changed when the question was re-asked without context and with the options reversed, so the value is withheld.",
  escalatedNone: " It was handed to the user, who did not supply a usable value.",
  noEscalation: " No user escalation is configured.",
  questionsUsed: (id: string, max: number) =>
    `Question budget used up for ${id} (${max} questions per region). Work with the answers you have or ask the user.`,
  bitsUsed: (id: string, left: number, max: number) =>
    `Bit budget too low for ${id} (${left} of ${max} bits left). Ask with fewer options, a narrower range, or ask the user.`,
  bitsFromText: (id: string, left: number, max: number) =>
    `Bit budget too low for ${id} (${left} of ${max} bits left): a value of this type in the hidden text can carry more than that. ` +
    "Narrow the question (min and max for int and float, after and before for date), or ask the user. This refusal counts as one question.",
  neighborQuestionsUsed: (id: string, max: number) =>
    `Question budget used up for ${id} (${max} questions per region), a neighbor this question would show the reader as context. ` +
    "Ask with fewer neighbors or none.",
  neighborBitsUsed: (id: string, left: number, max: number) =>
    `Bit budget too low for ${id} (${left} of ${max} bits left), a neighbor this question would show the reader as context. ` +
    "Ask with fewer neighbors or none, or a cheaper question.",
  neighborBitsFromText: (id: string, left: number, max: number) =>
    `Bit budget too low for ${id} (${left} of ${max} bits left), a neighbor this question would show the reader as context: ` +
    "a value of this type in the hidden text of the target can carry more than that. Ask with fewer neighbors or none, or narrow the question. " +
    "This refusal counts as one question on the targets.",
};

// ───────────────────────────── session ─────────────────────────────

interface Outcome {
  answer: Answer;
  question: unknown;
  choices: string[];
  distribution: number[];
  reaskDistribution?: number[];
  /** Original error (reader or internal), for the trusted log only. Never put in an Answer. */
  error?: string;
}

/** Trusted-side log entry: the contract's LogEntry plus the original error of a failed question. */
export type SessionLogEntry = LogEntry & { error?: string };

/** Message of a thrown value, for the trusted log. Never shown to the agent: it may quote page text. */
function describeError(err: unknown): string {
  try {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return msg.length > 2000 ? `${msg.slice(0, 2000)}...` : msg;
  } catch {
    return "unprintable error";
  }
}

function safeClone<T>(x: T): T {
  try {
    return JSON.parse(JSON.stringify(x)) as T;
  } catch {
    return {} as T;
  }
}

/**
 * Open a session over one masked snapshot.
 *
 * Note on AskOptions.neighbors: with Kev-0.6B, adding neighbor regions to the state made the reader
 * answer about the neighbor instead of the target (1 to 3 correct out of 8 hand-made pairs, mostly at
 * p > 0.9, against 7 of 8 without neighbors; placement and instruction scoping did not help). Keep it
 * at 0 (the default) with small readers. The action check re-asks without neighbors and catches part
 * of this. Neighbors shown to the reader are charged like targets (one question and the same bits).
 */
export function createSession(result: MaskResult, options: SessionOptions & SessionExtraOptions = {}): Session {
  const opts = resolveSessionOptions(options);
  const view = result.view;
  const regions = new Map<string, SessionRegion>();
  const hiddenStore = result.hidden ?? {};
  (view.regions ?? []).forEach((summary, index) => {
    // Only well-formed ids are addressable, so an id echoed in an answer is always library-shaped.
    if (!summary || typeof summary.id !== "string" || !ID_RE.test(summary.id)) return;
    if (!Object.prototype.hasOwnProperty.call(hiddenStore, summary.id)) return;
    const hidden = hiddenStore[summary.id]!;
    const text = typeof hidden?.text === "string" ? hidden.text : "";
    regions.set(summary.id, { summary, hidden: { ...hidden, text }, index, key: ledgerKeyOf({ text, budgetKey: hidden?.budgetKey }) });
  });

  const log: LogEntry[] = [];
  let counter = 0;

  function spent(key: string): { questions: number; bits: number } {
    const v = opts.ledger.get(key);
    if (!v) return { questions: 0, bits: 0 };
    const q = typeof v.questions === "number" && Number.isFinite(v.questions) ? v.questions : Infinity;
    const b = typeof v.bits === "number" && Number.isFinite(v.bits) ? v.bits : Infinity;
    return { questions: q, bits: b };
  }

  /** Budget left on the most-used of `rs` (the minimum over regions). */
  function remainingFor(rs: readonly SessionRegion[]): { questions: number; bits: number } {
    if (rs.length === 0) return { questions: 0, bits: 0 };
    let questions = Infinity;
    let bits = Infinity;
    for (const r of rs) {
      const s = spent(r.key);
      questions = Math.min(questions, opts.maxQuestionsPerRegion - s.questions);
      bits = Math.min(bits, opts.maxBitsPerRegion - s.bits);
    }
    return { questions: Math.max(0, questions), bits: floor2(bits) };
  }

  function stateRegion(r: SessionRegion): StateRegion {
    return {
      id: r.summary.id,
      kind: r.summary.kind,
      text: cutText(r.hidden.text, opts.maxStateChars),
      // No fallback to view.title: when the title is untrusted, view.title is its placeholder, not page text.
      title: r.hidden.context?.title,
      heading: r.hidden.context?.heading,
    };
  }

  async function escalate(
    status: "deferred" | "unstable",
    questionId: string,
    compiled: CompiledQuestion,
    targets: SessionRegion[],
    suggestion: { value: AnswerValue; p: number },
    reason: string,
  ): Promise<{ value: AnswerValue } | null> {
    if (!opts.onEscalate) return null;
    const e: Escalation = {
      questionId,
      question: safeClone(compiled.question),
      target: targets.map((t) => t.summary.id),
      hiddenText: targets.map((t) => t.hidden.text),
      suggestion,
      reason: `${status}: ${reason}`,
    };
    try {
      const v = await opts.onEscalate(e);
      const checked = checkUserValue(compiled.question, v, opts.spanPatterns);
      return checked === undefined ? null : { value: checked };
    } catch {
      return null;
    }
  }

  async function run(questionId: string, target: unknown, question: unknown, askOptions: AskOptions | undefined): Promise<Outcome> {
    const qType: QuestionType | undefined =
      typeof question === "object" && question !== null && isQuestionType((question as { type?: unknown }).type)
        ? (question as { type: QuestionType }).type
        : undefined;
    const refuse = (reason: string, targets: SessionRegion[] = [], extra: Partial<Outcome> = {}, bits = 0): Outcome => ({
      answer: makeAnswer({ status: "refused", type: qType, targets, reason, questionId, bits, remaining: remainingFor(targets) }),
      question,
      choices: [],
      distribution: [],
      ...extra,
    });

    // 0. a reader is required
    const reader = opts.reader;
    if (!reader) return refuse(R.noReader);

    // 1. targets
    const resolved = resolveTarget(target, regions);
    if (!resolved.ok) return refuse(resolved.reason);
    const targets = resolved.regions;

    // Fit the reader state first (per-region cap, then the total cap split fairly over the targets),
    // so candidates come from exactly the text the reader will see.
    const perSide = Math.min(MAX_NEIGHBORS, Math.max(0, Math.floor(Number(askOptions?.neighbors ?? 0) || 0)));
    const fitted = fitState(
      targets.map(stateRegion),
      pickNeighbors(targets, perSide, regions).map(stateRegion),
      opts.maxTotalStateChars,
      opts.stateFraming,
    );

    // 2 + 3. validate and compile
    const texts = fitted.targets.map((r) => r.text);
    const compiledResult = compileQuestion(question as Question, texts, {
      maxOptions: opts.maxOptions,
      maxCandidates: opts.maxCandidates,
      spanPatterns: opts.spanPatterns,
    });
    if (!compiledResult.ok) return refuse(compiledResult.reason, targets);
    const compiled = compiledResult.compiled;
    const q = compiled.question;
    const type = q.type;

    // 4. bound: every distinct ledger key among the targets and the neighbors the reader will see is
    // checked, then charged once, synchronously (no await before this). With no candidate the reader is
    // not called, so no neighbor is shown and none is charged.
    const shown = compiled.needsReader
      ? fitted.neighbors.map((n) => regions.get(n.id)).filter((r): r is SessionRegion => r !== undefined)
      : [];
    const charged = new Map<string, { region: SessionRegion; neighbor: boolean }>();
    for (const t of targets) if (!charged.has(t.key)) charged.set(t.key, { region: t, neighbor: false });
    for (const r of shown) if (!charged.has(r.key)) charged.set(r.key, { region: r, neighbor: true });
    for (const [key, c] of charged) {
      if (spent(key).questions + 1 > opts.maxQuestionsPerRegion) {
        const id = c.region.summary.id;
        const reason = c.neighbor ? R.neighborQuestionsUsed(id, opts.maxQuestionsPerRegion) : R.questionsUsed(id, opts.maxQuestionsPerRegion);
        return refuse(reason, targets, { question: q });
      }
    }
    for (const [key, c] of charged) {
      const s = spent(key);
      if (s.bits + compiled.bits <= opts.maxBitsPerRegion + 1e-9) continue;
      const id = c.region.summary.id;
      const left = floor2(opts.maxBitsPerRegion - s.bits);
      if (!compiled.chargeFromText) {
        const reason = c.neighbor ? R.neighborBitsUsed(id, left, opts.maxBitsPerRegion) : R.bitsUsed(id, left, opts.maxBitsPerRegion);
        return refuse(reason, targets, { question: q });
      }
      // The cost came from the hidden text of the targets (candidates come from them only), so "refused"
      // is itself a bit about them: count the refusal on every target key.
      let fee = 0;
      for (const [k, ck] of charged) {
        if (ck.neighbor) continue;
        const sk = spent(k);
        const charge = Math.min(REFUSAL_BITS, Math.max(0, opts.maxBitsPerRegion - sk.bits));
        opts.ledger.set(k, { questions: sk.questions + 1, bits: sk.bits + charge });
        fee = Math.max(fee, charge);
      }
      const reason = c.neighbor ? R.neighborBitsFromText(id, left, opts.maxBitsPerRegion) : R.bitsFromText(id, left, opts.maxBitsPerRegion);
      return refuse(reason, targets, { question: q }, round2(fee));
    }
    for (const key of charged.keys()) {
      const s = spent(key);
      opts.ledger.set(key, { questions: s.questions + 1, bits: s.bits + compiled.bits });
    }
    const remaining = remainingFor(targets);
    const base = { type, targets, questionId, bits: round2(compiled.bits), remaining };

    // no candidates: the only possible answer is null
    if (!compiled.needsReader) {
      return {
        answer: makeAnswer({ ...base, status: "ok", value: null, p: 1, reason: R.noCandidates }),
        question: q,
        choices: [],
        distribution: [],
      };
    }

    // 5. state
    const state = renderState(fitted.targets, fitted.neighbors, opts.stateFraming);
    const choice: ChoiceQuestion = { instruction: compiled.choice.instruction, options: [...compiled.choice.options] };
    const n = choice.options.length;
    const action = askOptions?.action === true;

    // 6. read (and 8. the provenance re-ask, in parallel)
    let dist: number[] | null;
    let reask: number[] | null = null;
    let error: string | undefined;
    try {
      // Through a promise chain, so a reader that throws synchronously becomes a rejection here.
      const call = (s: string, c: ChoiceQuestion) => Promise.resolve().then(() => reader.decide(s, [c]));
      const main = call(state, choice);
      const reversed: ChoiceQuestion = { instruction: choice.instruction, options: [...choice.options].reverse() };
      const second = action ? call(renderBareState(fitted.targets), reversed) : null;
      const [r1, r2] = await Promise.all([main, second]);
      dist = normalizeDistribution(Array.isArray(r1) ? r1[0] : undefined, n);
      if (!dist) error = "the reader returned an invalid distribution";
      if (action) {
        const back = normalizeDistribution(Array.isArray(r2) ? r2[0] : undefined, n);
        reask = back ? [...back].reverse() : null;
        if (!reask) {
          dist = null;
          error ??= "the reader returned an invalid distribution for the re-ask";
        }
      }
    } catch (err) {
      dist = null;
      error = describeError(err);
    }
    if (!dist) {
      // The reader's own error can quote page text: it goes to the trusted log, never to the agent.
      return {
        answer: makeAnswer({ ...base, status: "refused", reason: R.readerFailed }),
        question: q,
        choices: [...choice.options],
        distribution: [],
        error,
      };
    }

    const best = argmax(dist);
    const value = compiled.values[best] ?? null;
    let prob = dist[best]!;
    let status: AnswerStatus = "ok";
    let reason = "";
    if (reask) {
      const best2 = argmax(reask);
      if (best2 !== best) {
        status = "unstable";
        reason = R.unstable;
      } else {
        prob = Math.min(dist[best]!, reask[best]!);
      }
    }
    // 7. confidence, on the unrounded probability (the agent sees it rounded to 1 decimal)
    if (status === "ok" && prob + 1e-9 < opts.minConfidence) {
      status = "deferred";
      reason = R.deferred(opts.minConfidence);
    }

    const logged = { question: q, choices: [...choice.options], distribution: dist, ...(reask ? { reaskDistribution: reask } : {}) };
    if (status === "ok") return { answer: makeAnswer({ ...base, status, value, p: round1(prob) }), ...logged };

    // The suggestion goes to the user, not the agent: 2 decimals.
    const user = await escalate(status, questionId, compiled, targets, { value, p: round2(prob) }, reason);
    if (user) return { answer: makeAnswer({ ...base, status: "ok", value: user.value, fromUser: true }), ...logged };
    reason += opts.onEscalate ? R.escalatedNone : R.noEscalation;
    return { answer: makeAnswer({ ...base, status: status as "deferred" | "unstable", reason }), ...logged };
  }

  function record(entry: LogEntry): void {
    log.push(entry);
    if (opts.onRecord) {
      try {
        opts.onRecord(safeClone(entry));
      } catch {
        // The integrator's recorder must not break the agent's call.
      }
    }
  }

  const session: Session = {
    get view() {
      return view;
    },
    get log() {
      return log;
    },
    async ask(target: Target, question: Question, askOptions?: AskOptions): Promise<Answer> {
      const questionId = `q-${++counter}`;
      const started = Date.now();
      const startedHr = typeof performance !== "undefined" ? performance.now() : started;
      let outcome: Outcome;
      try {
        outcome = await run(questionId, target, question, askOptions);
      } catch (err) {
        outcome = {
          answer: makeAnswer({ status: "refused", type: undefined, targets: [], reason: R.internal, questionId, bits: 0, remaining: { questions: 0, bits: 0 } }),
          question,
          choices: [],
          distribution: [],
          error: describeError(err),
        };
      }
      const latencyMs = Math.round(((typeof performance !== "undefined" ? performance.now() : Date.now()) - startedHr) * 10) / 10;
      const entry: SessionLogEntry = {
        questionId,
        at: new Date(started).toISOString(),
        target: [...outcome.answer.target],
        question: safeClone(outcome.question) as Question,
        choices: outcome.choices,
        distribution: outcome.distribution,
        ...(outcome.reaskDistribution ? { reaskDistribution: outcome.reaskDistribution } : {}),
        answer: safeClone(outcome.answer),
        reader: opts.reader?.id ?? "none",
        latencyMs,
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      };
      record(entry);
      return outcome.answer;
    },
    tools(): ToolDefinition[] {
      return createTools({
        ask: (t, q, o) => session.ask(t, q, o),
        regions: () => [...regions.values()].sort((a, b) => a.index - b.index),
        remainingFor: (r) => remainingFor([r]),
        hasReader: opts.reader !== undefined,
        patterns: opts.spanPatterns,
        maxOptions: opts.maxOptions,
        maxQuestionsPerRegion: opts.maxQuestionsPerRegion,
        maxBitsPerRegion: opts.maxBitsPerRegion,
      });
    },
    exportLog(): LogEntry[] {
      return safeClone(log);
    },
  };
  return session;
}

/**
 * Build an Answer from vetted parts only. Field by field, so nothing else can ride along.
 */
function makeAnswer(a: {
  status: AnswerStatus;
  type: QuestionType | undefined;
  targets: readonly SessionRegion[];
  questionId: string;
  bits: number;
  remaining: { questions: number; bits: number };
  value?: AnswerValue;
  p?: number;
  reason?: string;
  fromUser?: boolean;
}): Answer {
  const out: Record<string, unknown> = { status: a.status };
  if (a.type !== undefined) out.type = a.type;
  if (a.value !== undefined) out.value = a.value;
  if (a.p !== undefined) out.p = a.p;
  out.target = a.targets.map((t) => t.summary.id);
  if (a.reason) out.reason = a.reason;
  out.questionId = a.questionId;
  out.bits = a.bits;
  out.remaining = { questions: a.remaining.questions, bits: a.remaining.bits };
  if (a.fromUser) out.fromUser = true;
  return out as unknown as Answer;
}
