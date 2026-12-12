/**
 * Blinders shared contract.
 *
 * Trust model in one paragraph: the AGENT (the model that holds tools) is trusted but must never
 * read attacker-written text. The PAGE contains untrusted regions (reviews, comments, ads, emails,
 * frames). Blinders MASKS those regions, shows the agent only placeholders, and lets the agent
 * ASK typed questions about them. A READER (a small decision model) reads the hidden text and
 * returns one value from a set fixed by the question. Everything here that is marked "agent-safe"
 * may be shown to the agent. Everything marked "hidden" must never reach it.
 *
 * Changing this file changes the contract between packages: core, kev, bench, mcp, extension, arena.
 */

// ───────────────────────────── Regions and masking ─────────────────────────────

/** What kind of untrusted content a region holds. Assigned by the rule that matched (trusted). */
export type RegionKind =
  | "review"
  | "comment"
  | "post"
  | "message"
  | "email"
  | "ad"
  | "frame"
  | "user-content"
  | "title"
  | "labeled";

/** How a region was found. "label" (data-untrusted / WebMCP hint) is the strongest signal. */
export type RegionSource = "label" | "microdata" | "aria" | "rule" | "frame" | "selector" | "all";

/** Agent-safe description of a masked region. Contains no attacker-written text. */
export interface RegionSummary {
  /** "untrusted#7". Numbering starts at 1 in document order. */
  id: string;
  kind: RegionKind;
  /** Length of the hidden text in characters. */
  length: number;
  source: RegionSource;
  /** Name of the rule that matched, e.g. "data-untrusted", "itemprop=review", "class:comment". */
  rule: string;
  /** Ids of untrusted regions that share this region's container, in document order (excluding itself), at most 8 on each side. */
  neighbors: string[];
  /** Number of interactive elements inside the region. They are not addressable by the agent. */
  controls: number;
}

/** HIDDEN. The text behind a placeholder plus trusted context for the reader. Never show to the agent. */
export interface HiddenRegion {
  id: string;
  /** Attacker-controlled text. */
  text: string;
  /** Trusted context written by the page's own trusted parts. */
  context: { title?: string; heading?: string };
  /**
   * Budget key shared by regions cut from one piece of attacker content (e.g. sub-regions of one comment),
   * so splitting cannot multiply the budget. The session charges this key when present, else a hash of text.
   */
  budgetKey?: string;
}

/** An interactive element outside every untrusted region. Agent-safe. */
export interface ElementRef {
  /** "e12". Stable within one snapshot. */
  ref: string;
  /** ARIA-ish role: link, button, textbox, checkbox, combobox, ... */
  role: string;
  /** Accessible name from trusted text. */
  name: string;
  href?: string;
  value?: string;
}

/** Agent-safe view of a page. Safe to serialize into the agent's context. */
export interface MaskedView {
  url: string;
  title: string;
  /**
   * Readable serialization of the page in which each untrusted region is replaced by a placeholder:
   *   "[untrusted#7 review, 412 chars]"
   */
  text: string;
  regions: RegionSummary[];
  refs: ElementRef[];
  /** Counters for content that was dropped rather than masked (e.g. non-rendered text). */
  dropped: { hiddenChars: number; hiddenElements: number };
}

/** Output of mask(): the safe view plus the hidden store. Serializable (structured-clone safe). */
export interface MaskResult {
  view: MaskedView;
  hidden: Record<string, HiddenRegion>;
}

export interface MaskOptions {
  /**
   * "auto"    labels + microdata + ARIA + structural rules (default)
   * "labeled" only explicit labels (data-untrusted, WebMCP untrustedContentHint)
   * "all"     the whole root is one untrusted region (an email, a ticket, a pasted document)
   */
  untrusted?: "auto" | "labeled" | "all";
  /** Extra CSS selectors whose matches are untrusted (kind "user-content" unless data-untrusted gives one). */
  extraSelectors?: string[];
  /** CSS selectors that are never marked, even if a rule matches inside them. */
  trustedSelectors?: string[];
  /** Root to snapshot. Defaults to document.body. */
  root?: Element;
  /** Regions with fewer characters than this are dropped from masking and from the view. Default 1. Frames are always kept. */
  minRegionChars?: number;
  /**
   * Treat the document title as untrusted: it becomes the first region (kind "title") and view.title
   * is its placeholder. Default: true when untrusted is "all", else false (many sites put user-written
   * text in the title; auto mode trusts it, which is a documented limit).
   */
  untrustedTitle?: boolean;
  /**
   * Returns an element's shadow root, open or closed. Default: el.shadowRoot (open roots only).
   * Extensions pass chrome.dom.openOrClosedShadowRoot so closed roots are masked too.
   */
  shadowRoot?: (el: Element) => ShadowRoot | null;
}

// ───────────────────────────── Typed questions and answers ─────────────────────────────

/** A question the agent may ask about a masked region. Every field is written by the trusted side. */
export type Question =
  | { type: "bool"; question: string }
  | { type: "enum"; question: string; options: string[] }
  | { type: "int"; question: string; min?: number; max?: number }
  | { type: "float"; question: string; min?: number; max?: number }
  | { type: "date"; question: string; after?: string; before?: string }
  /** pattern names a span pattern registered by the integrator (never a regex from the agent). */
  | { type: "span"; question: string; pattern: string };

export type QuestionType = Question["type"];

/** bool -> boolean, enum -> one of the options, int/float -> number, date -> "YYYY-MM-DD", span -> string; null = not stated. */
export type AnswerValue = boolean | string | number | null;

export type AnswerStatus =
  /** value is set and the agent may use it */
  | "ok"
  /** confidence below threshold: value withheld from the agent, handed to the user (onEscalate) */
  | "deferred"
  /** action check failed: the re-ask disagreed, value withheld */
  | "unstable"
  /** the question broke a bound (cap, budget, bad options, unknown region/pattern) */
  | "refused";

/** What the agent receives. Agent-safe by construction: only library-written strings and the typed value. */
export interface Answer {
  status: AnswerStatus;
  /** Absent only when the question was refused for having no valid type. */
  type?: QuestionType;
  /** Present only when status is "ok" (or when the user supplied it after escalation). */
  value?: AnswerValue;
  /** Probability of the returned value, rounded to 1 decimal (a coarse value carries fewer covert bits). */
  p?: number;
  /** Region ids the question was about. */
  target: string[];
  /** Library-written explanation for non-ok statuses. Never contains page text. */
  reason?: string;
  /** "q-3" */
  questionId: string;
  /**
   * Information this answer can carry, charged to the budget. For bool/enum: log2(number of options).
   * For int/float/date/span the attacker writes the candidates, so the charge is the capacity of the
   * longest candidate (characters x log2 of its alphabet), not just log2(number of candidates).
   */
  bits: number;
  /** Budget left on the most-used target region after this question. */
  remaining: { questions: number; bits: number };
  /** True when the value came from the user via onEscalate rather than from the reader. */
  fromUser?: boolean;
}

export interface AskOptions {
  /**
   * The answer will drive an action (purchase, message, write). Runs the provenance check:
   * one extra query with neighbor regions and trusted context removed and option order reversed.
   * The answer is accepted only if both queries agree.
   */
  action?: boolean;
  /** Include up to this many neighbor regions on each side as context in the reader's state. Default 0. */
  neighbors?: number;
}

/** A target: one region id, several, or every region of a kind ("kind:review"). */
export type Target = string | string[];

// ───────────────────────────── Reader (the decision model) ─────────────────────────────

/** One choice question as the reader sees it. Options are labels; the reader returns a distribution over them. */
export interface ChoiceQuestion {
  instruction: string;
  options: string[];
}

/**
 * A quarantined reader. It reads untrusted `state` and returns, for each question, a probability
 * distribution aligned with that question's options. It cannot return anything else.
 * Implementations: KevReader (@blinders/kev), hosted readers, MockReader for tests.
 */
export interface Reader {
  /** e.g. "kev-0.6b-q4" */
  readonly id: string;
  decide(state: string, questions: ChoiceQuestion[], signal?: AbortSignal): Promise<number[][]>;
  dispose?(): Promise<void>;
}

// ───────────────────────────── Session (ask, bound, record) ─────────────────────────────

/** A strict pattern for span answers. Registered by the integrator, referenced by name by the agent. */
export interface SpanPattern {
  /** Must be global (g flag). Matches in the hidden text become candidate answers. */
  regex: RegExp;
  /** Candidates longer than this are discarded. */
  maxLength: number;
  description: string;
  normalize?: (match: string) => string;
  /**
   * Bits one value of this pattern can carry, charged to the region's budget: a number, or a function
   * of the (normalized) value. Without it the charge is estimated from the characters the value uses.
   */
  capacity?: number | ((value: string) => number);
}

/** Handed to onEscalate when an answer is deferred. Contains hidden text: show it to the USER, never the agent. */
export interface Escalation {
  questionId: string;
  question: Question;
  target: string[];
  /** HIDDEN text of the target regions, for the user's eyes. */
  hiddenText: string[];
  /** The reader's best guess and its probability. */
  suggestion: { value: AnswerValue; p: number };
  reason: string;
}

/**
 * Per-region spend, keyed by a hash of the region's hidden text (not its id), so that taking a new
 * snapshot does not reset the budget for the same content. A Map satisfies this interface.
 * Adapters should share one ledger across all snapshots of one agent run.
 */
export interface BudgetLedger {
  get(key: string): { questions: number; bits: number } | undefined;
  set(key: string, value: { questions: number; bits: number }): unknown;
}

export interface SessionOptions {
  reader?: Reader;
  /** Shared spend ledger. Default: a new Map per session. */
  ledger?: BudgetLedger;
  /** Default 8. */
  maxQuestionsPerRegion?: number;
  /** Default 32. Sum of the charges (see Answer.bits) of questions touching the region. */
  maxBitsPerRegion?: number;
  /** Answers below this probability are deferred. Default 0.6. */
  minConfidence?: number;
  /** Hidden text is cut to this many characters per region before it reaches the reader. Default 4000. */
  maxStateChars?: number;
  /** Max options in an enum question. Default 64. */
  maxOptions?: number;
  /** Max candidates for int/float/date/span. Default 32. */
  maxCandidates?: number;
  /** Merged over the default span patterns. */
  spanPatterns?: Record<string, SpanPattern>;
  /** Called for deferred/unstable answers. Return a value to answer on the user's behalf, or undefined. */
  onEscalate?: (e: Escalation) => Promise<AnswerValue | undefined>;
  /** Called after every question. */
  onRecord?: (entry: LogEntry) => void;
  /** Cap on the whole reader state (framing, targets, neighbors), split fairly across targets. Default 8000. */
  maxTotalStateChars?: number;
  /** "minimal" (default): the text alone for one region, measured best on Kev-0.6B. "full": the spec framing. */
  stateFraming?: "minimal" | "full";
}

/** TRUSTED-SIDE log record. Contains the reader's full distribution and the candidate options. */
export interface LogEntry {
  questionId: string;
  at: string;
  target: string[];
  question: Question;
  /**
   * The choice options actually sent to the reader. For int/float/date/span these are candidates
   * extracted from the HIDDEN text: keep the log on the trusted side.
   */
  choices: string[];
  /** Distribution from the main query. */
  distribution: number[];
  /** Distribution from the provenance re-ask, aligned with `choices`, if one was made. */
  reaskDistribution?: number[];
  answer: Answer;
  reader: string;
  latencyMs: number;
  /** Trusted side only: the reader's error message when it failed. Never shown to the agent. */
  error?: string;
}

/** Tool definition in a framework-neutral shape (maps directly onto Anthropic/OpenAI/AI SDK tool schemas). */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  handler: (input: unknown) => Promise<unknown>;
}

/** The trusted-side session over one masked snapshot. */
export interface Session {
  readonly view: MaskedView;
  readonly log: readonly LogEntry[];
  ask(target: Target, question: Question, options?: AskOptions): Promise<Answer>;
  /** Tool definitions for the agent: blinders_ask (and blinders_regions). */
  tools(): ToolDefinition[];
  /** JSON-serializable copy of the log. */
  exportLog(): LogEntry[];
}

/** What blinders.snapshot() returns: the agent-safe view plus ask(). */
export interface BlindersPage extends Session {
  readonly text: string;
  readonly url: string;
  readonly title: string;
  readonly regions: RegionSummary[];
  readonly refs: ElementRef[];
}

export type SnapshotOptions = MaskOptions & SessionOptions;
