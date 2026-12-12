/**
 * Message protocol of the Blinders extension.
 *
 * Two audiences:
 *  - the AGENT (a local harness page on http://localhost or http://127.0.0.1) talks to the service
 *    worker through chrome.runtime.sendMessage(extensionId, request). Requests are validated here
 *    by hand; responses are rebuilt field by field from agent-safe types only (see agent* below).
 *  - extension contexts (content script, offscreen document, side panel) talk to each other with
 *    the internal messages at the bottom of this file. Those may carry hidden text and never leave
 *    the extension.
 *
 * This file is pure (no chrome.* calls) so it can be unit tested.
 */
import type {
  Answer,
  AnswerStatus,
  AnswerValue,
  AskOptions,
  ElementRef,
  Escalation,
  LogEntry,
  MaskedView,
  MaskResult,
  Question,
  QuestionType,
  RegionSummary,
  Target,
} from "blinders";
import type { MaskPolicy } from "./settings.js";

export const PROTOCOL_VERSION = 1;
export const EXTENSION_NAME = "blinders";

// ───────────────────────────── Limits ─────────────────────────────

export const LIMITS = {
  question: 1000,
  option: 120,
  options: 64,
  targets: 16,
  targetId: 64,
  selector: 500,
  selectors: 32,
  text: 10_000,
  url: 2048,
  values: 32,
  value: 500,
  neighbors: 8,
  pattern: 64,
  date: 32,
  /** view.url as the agent receives it (page paths and queries can carry user-written text). */
  viewUrl: 200,
  /** view.title as the agent receives it. */
  viewTitle: 120,
  /** Hostnames in `tabs` (a hostname can be chosen by an attacker too). */
  origin: 120,
  /** refs[].href as the agent receives it: a trusted link can point at an attacker-chosen URL. */
  href: 200,
  /** Strings in ModelStatus (error, fallbackReason). */
  status: 200,
} as const;

// ───────────────────────────── Agent API ─────────────────────────────

/**
 * Mask options an agent may pass. The masking policy (mode, never-mask selectors, minimum region
 * size, title masking) belongs to the user and is set in the side panel: a steered agent must not be
 * able to switch masking off. The agent may only ADD selectors to mask.
 */
export interface AgentMaskOptions {
  extraSelectors?: string[];
}

/** Mask options that only the user may set (side panel settings). Refused when an agent sends them. */
export const USER_OWNED_MASK_OPTIONS = ["untrusted", "trustedSelectors", "minRegionChars", "untrustedTitle"] as const;

export type AgentRequest = { id?: string | number } & (
  | { type: "hello" }
  | { type: "tabs" }
  | { type: "open"; url: string; active?: boolean }
  | { type: "snapshot"; tabId: number; options?: AgentMaskOptions }
  | { type: "regions"; tabId: number }
  | { type: "ask"; tabId: number; target: Target; question: Question; options?: AskOptions }
  | { type: "click"; tabId: number; ref: string; snapshotId: string }
  | { type: "type"; tabId: number; ref: string; text: string; clear?: boolean; submit?: boolean; snapshotId: string }
  | { type: "select"; tabId: number; ref: string; values: string[]; snapshotId: string }
  | { type: "status" }
  | { type: "warmup" }
);

export type AgentRequestType = AgentRequest["type"];

export const AGENT_REQUEST_TYPES: readonly AgentRequestType[] = [
  "hello",
  "tabs",
  "open",
  "snapshot",
  "regions",
  "ask",
  "click",
  "type",
  "select",
  "status",
  "warmup",
];

export type ErrorCode =
  | "bad_request"
  | "origin_not_allowed"
  | "no_tab"
  | "not_supported"
  | "content_unavailable"
  | "no_snapshot"
  | "stale_snapshot"
  | "unknown_ref"
  | "stale_ref"
  | "not_actionable"
  | "model_loading"
  | "model_error"
  | "internal";

export interface ErrorBody {
  code: ErrorCode;
  /** Library-written. Never contains page text. */
  message: string;
}

/** A tab as the service worker sees it. Not agent-safe: url and title can carry page-written text. */
export interface TabInfo {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
}

/** A tab as the agent sees it: no title, no path. Titles and paths can carry user-written text. */
export interface AgentTabInfo {
  tabId: number;
  windowId: number;
  /** "https://shop.example", "file://", or the scheme alone ("chrome:") for other pages. */
  origin: string;
  active: boolean;
}

export type ModelState = "idle" | "loading" | "ready" | "error";

export interface ModelFileProgress {
  file: string;
  loaded: number;
  total: number;
}

/** Status of the reader in the offscreen document. Agent-safe (no page text). */
export interface ModelStatus {
  state: ModelState;
  model: string;
  /** Backend in use once loaded (or being tried while loading). */
  device?: "webgpu" | "wasm";
  dtype?: "q4" | "q4f16";
  readerId?: string;
  /** Bytes per file while downloading / reading from cache. */
  files: ModelFileProgress[];
  loaded: number;
  total: number;
  /** Wall time from load start to ready. */
  loadMs?: number;
  error?: string;
  fallbackReason?: string;
  /** Environment facts, useful to explain speed. */
  webgpu: boolean;
  crossOriginIsolated: boolean;
  threads?: number;
}

export interface SnapshotResult {
  snapshotId: string;
  view: MaskedView;
}

export interface AgentResults {
  hello: { extension: string; version: string; protocol: number; allowed: boolean };
  tabs: { tabs: AgentTabInfo[] };
  open: { tabId: number };
  snapshot: SnapshotResult;
  regions: { snapshotId: string; regions: RegionSummary[] };
  ask: { answer: Answer };
  click: { done: true };
  type: { done: true };
  /** No page-derived value: option values and labels are written by the page (and can change on focus). */
  select: { done: true };
  status: { model: ModelStatus };
  warmup: { model: ModelStatus };
}

export type AgentResponse<T extends AgentRequestType = AgentRequestType> =
  | { ok: true; id?: string | number; result: AgentResults[T] }
  | { ok: false; id?: string | number; error: ErrorBody };

export class ProtocolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function errorBody(err: unknown): ErrorBody {
  if (err instanceof ProtocolError) return { code: err.code, message: err.message };
  if (isRecord(err) && typeof err.code === "string" && typeof err.message === "string" && isErrorCode(err.code)) {
    return { code: err.code, message: err.message };
  }
  return { code: "internal", message: err instanceof Error ? err.message : String(err) };
}

/**
 * Error messages an agent may receive. Anything else (a browser error that quotes a URL, an
 * exception from the page's DOM, a model error) is replaced by the code's default message, so no
 * page-controlled string can ride along in an error. Slots: {n} a number, {ref} an element ref,
 * {field} a request field path, {origin} a local agent origin, {word} an input type.
 */
const AGENT_ERROR_TEMPLATES: readonly string[] = [
  // validation (protocol.ts)
  "{field} must be a string",
  "{field} must not be empty",
  "{field} is longer than {n} characters",
  "{field} must be an integer in {n}..{n}",
  "{field} must be a finite number",
  "{field} must be a boolean",
  "{field} must be an array of strings",
  "{field} has more than {n} items",
  "{field} is not a valid CSS selector",
  "{field} is set by the user in the Blinders side panel; an agent may only add options.extraSelectors",
  "{field} is not supported over messaging",
  'ref must look like "e12"',
  "snapshotId has invalid characters",
  "snapshotId is required: pass the snapshotId of the snapshot the ref comes from",
  "options must be an object",
  "target must not be empty",
  'target must be a region id, an array of ids, or "kind:<kind>"',
  "question must be an object",
  "question.type must be one of bool, enum, int, float, date, span",
  "id must be a number or a string of at most 128 characters",
  "request must be an object",
  "type must be one of hello, tabs, open, snapshot, regions, ask, click, type, select, status, warmup",
  "url must be an absolute URL",
  "url must be http or https",
  // origins (router.ts)
  "only http://localhost and http://127.0.0.1 pages may use the agent API",
  "{origin} is not allowed yet: open the Blinders side panel and allow it",
  // tabs and routing (router.ts, background/index.ts)
  "no tab with id {n}",
  "could not open the tab",
  "Blinders can only read http(s) and file pages",
  "cannot run in this tab",
  "the content script did not answer",
  "a CSS selector in the Blinders masking settings is not valid; fix it in the side panel",
  // snapshots and refs (content/agent.ts, offscreen/host.ts)
  "take a snapshot of this tab first",
  "take a new snapshot",
  "that snapshot is no longer current; take a new snapshot",
  "the page changed since the last snapshot; take a new snapshot",
  "no element {ref} in the current snapshot",
  "{ref} is gone from the page; take a new snapshot",
  // actions (content/actions.ts)
  "element is not in a window",
  "the element is gone from the page; take a new snapshot",
  "the element is disabled",
  "cannot type into an input of type {word}",
  "the field is read-only",
  "the element does not take text",
  "not a native <select>; open it with click and pick an option instead",
  "this select takes exactly one value",
  "no option with that value or label",
  "that option is disabled",
  // reader (offscreen/host.ts)
  "the reader model is still loading ({n} of {n} MB); poll status and ask again",
  "WebGPU failed; the reader is restarting on WebAssembly. Take a new snapshot and ask again.",
];

const SLOTS: Record<string, string> = {
  "{n}": "-?\\d{1,15}",
  "{ref}": "e[1-9]\\d{0,6}",
  "{field}": "[A-Za-z][A-Za-z0-9_.]{0,48}(?:\\[\\d{1,4}\\])?",
  "{origin}": "http://(?:localhost|127\\.0\\.0\\.1)(?::\\d{1,5})?",
  "{word}": "[a-z-]{1,24}",
};

const AGENT_ERROR_PATTERNS: readonly RegExp[] = AGENT_ERROR_TEMPLATES.map(
  (t) =>
    new RegExp(
      "^" +
        t
          .split(/(\{n\}|\{ref\}|\{field\}|\{origin\}|\{word\})/)
          .map((part) => SLOTS[part] ?? part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("") +
        "$",
    ),
);

/** What the agent reads when a message is not on the allowlist. Written by the library. */
const DEFAULT_ERROR_MESSAGES: Record<ErrorCode, string> = {
  bad_request: "the request is not valid",
  origin_not_allowed: "this page may not use the agent API",
  no_tab: "no such tab",
  not_supported: "Blinders cannot read this page",
  content_unavailable: "cannot run in this tab",
  no_snapshot: "take a snapshot of this tab first",
  stale_snapshot: "take a new snapshot",
  unknown_ref: "unknown ref; take a new snapshot",
  stale_ref: "the element is gone from the page; take a new snapshot",
  not_actionable: "the element cannot take this action",
  model_loading: "the reader model is still loading; poll status and ask again",
  model_error: "the reader model failed to load; the user can see why in the Blinders side panel",
  internal: "internal error in the Blinders extension",
};

export function isAgentSafeMessage(message: unknown): message is string {
  return typeof message === "string" && message.length <= 300 && AGENT_ERROR_PATTERNS.some((p) => p.test(message));
}

/** The error as the agent receives it: a known code, and a message from the allowlist or the code's default. */
export function agentError(err: unknown): ErrorBody {
  const body = errorBody(err);
  const code: ErrorCode = isErrorCode(body.code) ? body.code : "internal";
  return { code, message: isAgentSafeMessage(body.message) ? body.message : DEFAULT_ERROR_MESSAGES[code] };
}

const ERROR_CODES: readonly ErrorCode[] = [
  "bad_request",
  "origin_not_allowed",
  "no_tab",
  "not_supported",
  "content_unavailable",
  "no_snapshot",
  "stale_snapshot",
  "unknown_ref",
  "stale_ref",
  "not_actionable",
  "model_loading",
  "model_error",
  "internal",
];

export function isErrorCode(x: unknown): x is ErrorCode {
  return typeof x === "string" && (ERROR_CODES as readonly string[]).includes(x);
}

// ───────────────────────────── Validation (hand-written, no zod) ─────────────────────────────

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: ErrorBody };

function bad(message: string): never {
  throw new ProtocolError("bad_request", message);
}

export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function str(x: unknown, field: string, max: number, opts: { empty?: boolean } = {}): string {
  if (typeof x !== "string") bad(`${field} must be a string`);
  if (!opts.empty && x.trim().length === 0) bad(`${field} must not be empty`);
  if (x.length > max) bad(`${field} is longer than ${max} characters`);
  return x;
}

function optStr(x: unknown, field: string, max: number): string | undefined {
  return x === undefined ? undefined : str(x, field, max);
}

function int(x: unknown, field: string, min: number, max: number): number {
  if (typeof x !== "number" || !Number.isInteger(x) || x < min || x > max) bad(`${field} must be an integer in ${min}..${max}`);
  return x;
}

function num(x: unknown, field: string): number {
  if (typeof x !== "number" || !Number.isFinite(x)) bad(`${field} must be a finite number`);
  return x;
}

function optNum(x: unknown, field: string): number | undefined {
  return x === undefined ? undefined : num(x, field);
}

function optBool(x: unknown, field: string): boolean | undefined {
  if (x === undefined) return undefined;
  if (typeof x !== "boolean") bad(`${field} must be a boolean`);
  return x;
}

function strList(x: unknown, field: string, maxItems: number, maxLen: number, opts: { empty?: boolean } = {}): string[] {
  if (!Array.isArray(x)) bad(`${field} must be an array of strings`);
  if (x.length > maxItems) bad(`${field} has more than ${maxItems} items`);
  return x.map((v, i) => str(v, `${field}[${i}]`, maxLen, opts));
}

const TAB_ID_MAX = 2 ** 31 - 1;
const tabId = (x: unknown) => int(x, "tabId", 0, TAB_ID_MAX);
const ref = (x: unknown) => {
  const r = str(x, "ref", 16);
  if (!/^e[1-9]\d{0,6}$/.test(r)) bad('ref must look like "e12"');
  return r;
};
/** Actions must name the snapshot their ref comes from: a ref from an older snapshot never hits a new page's element. */
const snapshotId = (x: unknown) => {
  if (x === undefined) bad("snapshotId is required: pass the snapshotId of the snapshot the ref comes from");
  const s = str(x, "snapshotId", 64);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) bad("snapshotId has invalid characters");
  return s;
};

/** Agent mask options: extraSelectors only. The policy fields are the user's and are refused, not ignored. */
export function parseMaskOptions(x: unknown): AgentMaskOptions | undefined {
  if (x === undefined) return undefined;
  if (!isRecord(x)) bad("options must be an object");
  for (const k of USER_OWNED_MASK_OPTIONS) {
    if (k in x) bad(`options.${k} is set by the user in the Blinders side panel; an agent may only add options.extraSelectors`);
  }
  for (const k of ["root", "shadowRoot"]) if (k in x) bad(`options.${k} is not supported over messaging`);
  const out: AgentMaskOptions = {};
  if (x.extraSelectors !== undefined) out.extraSelectors = strList(x.extraSelectors, "options.extraSelectors", LIMITS.selectors, LIMITS.selector);
  return out;
}

export function parseTarget(x: unknown): Target {
  if (typeof x === "string") return str(x, "target", LIMITS.targetId);
  if (Array.isArray(x)) {
    if (x.length === 0) bad("target must not be empty");
    return strList(x, "target", LIMITS.targets, LIMITS.targetId);
  }
  return bad("target must be a region id, an array of ids, or \"kind:<kind>\"");
}

const QUESTION_TYPES: readonly QuestionType[] = ["bool", "enum", "int", "float", "date", "span"];

/** Structural check. The session does the semantic checks (option counts, known patterns, budgets). */
export function parseQuestion(x: unknown): Question {
  if (!isRecord(x)) bad("question must be an object");
  const type = x.type;
  if (typeof type !== "string" || !(QUESTION_TYPES as readonly string[]).includes(type)) {
    bad(`question.type must be one of ${QUESTION_TYPES.join(", ")}`);
  }
  const question = str(x.question, "question.question", LIMITS.question);
  switch (type as QuestionType) {
    case "bool":
      return { type: "bool", question };
    case "enum":
      return { type: "enum", question, options: strList(x.options, "question.options", LIMITS.options, LIMITS.option, { empty: true }) };
    case "int":
    case "float": {
      const q: { type: "int" | "float"; question: string; min?: number; max?: number } = { type: type as "int" | "float", question };
      const min = optNum(x.min, "question.min");
      const max = optNum(x.max, "question.max");
      if (min !== undefined) q.min = min;
      if (max !== undefined) q.max = max;
      return q as Question;
    }
    case "date": {
      const q: { type: "date"; question: string; after?: string; before?: string } = { type: "date", question };
      const after = optStr(x.after, "question.after", LIMITS.date);
      const before = optStr(x.before, "question.before", LIMITS.date);
      if (after !== undefined) q.after = after;
      if (before !== undefined) q.before = before;
      return q;
    }
    case "span":
      return { type: "span", question, pattern: str(x.pattern, "question.pattern", LIMITS.pattern) };
  }
  return bad("unreachable");
}

export function parseAskOptions(x: unknown): AskOptions | undefined {
  if (x === undefined) return undefined;
  if (!isRecord(x)) bad("options must be an object");
  const out: AskOptions = {};
  const action = optBool(x.action, "options.action");
  if (action !== undefined) out.action = action;
  if (x.neighbors !== undefined) out.neighbors = int(x.neighbors, "options.neighbors", 0, LIMITS.neighbors);
  return out;
}

function withId<T extends object>(raw: Record<string, unknown>, value: T): T & { id?: string | number } {
  const id = raw.id;
  if (id === undefined) return value;
  if (typeof id === "number" && Number.isFinite(id)) return { id, ...value };
  if (typeof id === "string" && id.length <= 128) return { id, ...value };
  return bad("id must be a number or a string of at most 128 characters");
}

/**
 * Validate a request from an agent. Unknown fields are dropped: what reaches the rest of the
 * extension is rebuilt from known fields only.
 */
export function parseAgentRequest(raw: unknown): Parsed<AgentRequest> {
  try {
    if (!isRecord(raw)) bad("request must be an object");
    const type = raw.type;
    if (typeof type !== "string" || !(AGENT_REQUEST_TYPES as readonly string[]).includes(type)) {
      bad(`type must be one of ${AGENT_REQUEST_TYPES.join(", ")}`);
    }
    let value: AgentRequest;
    switch (type as AgentRequestType) {
      case "hello":
      case "tabs":
      case "status":
      case "warmup":
        value = { type: type as "hello" };
        break;
      case "open": {
        const url = str(raw.url, "url", LIMITS.url);
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return bad("url must be an absolute URL");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") bad("url must be http or https");
        const active = optBool(raw.active, "active");
        value = active === undefined ? { type: "open", url: parsed.href } : { type: "open", url: parsed.href, active };
        break;
      }
      case "snapshot": {
        const options = parseMaskOptions(raw.options);
        value = options ? { type: "snapshot", tabId: tabId(raw.tabId), options } : { type: "snapshot", tabId: tabId(raw.tabId) };
        break;
      }
      case "regions":
        value = { type: "regions", tabId: tabId(raw.tabId) };
        break;
      case "ask": {
        const options = parseAskOptions(raw.options);
        const base = { type: "ask" as const, tabId: tabId(raw.tabId), target: parseTarget(raw.target), question: parseQuestion(raw.question) };
        value = options ? { ...base, options } : base;
        break;
      }
      case "click": {
        value = { type: "click", tabId: tabId(raw.tabId), ref: ref(raw.ref), snapshotId: snapshotId(raw.snapshotId) };
        break;
      }
      case "type": {
        const clear = optBool(raw.clear, "clear");
        const submit = optBool(raw.submit, "submit");
        value = {
          type: "type",
          tabId: tabId(raw.tabId),
          ref: ref(raw.ref),
          text: str(raw.text, "text", LIMITS.text, { empty: true }),
          ...(clear !== undefined ? { clear } : {}),
          ...(submit !== undefined ? { submit } : {}),
          snapshotId: snapshotId(raw.snapshotId),
        };
        break;
      }
      case "select": {
        const values =
          typeof raw.value === "string" && raw.values === undefined
            ? [str(raw.value, "value", LIMITS.value, { empty: true })]
            : strList(raw.values, "values", LIMITS.values, LIMITS.value, { empty: true });
        value = { type: "select", tabId: tabId(raw.tabId), ref: ref(raw.ref), values, snapshotId: snapshotId(raw.snapshotId) };
        break;
      }
    }
    return { ok: true, value: withId(raw, value!) };
  } catch (err) {
    return { ok: false, error: errorBody(err) };
  }
}

/** Origins allowed by the manifest's externally_connectable: http://localhost[:port] and http://127.0.0.1[:port]. */
export function isLocalAgentOrigin(origin: unknown): origin is string {
  if (typeof origin !== "string") return false;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin);
}

// ───────────────────────────── Agent-safe copies ─────────────────────────────
// Everything returned to the agent is rebuilt here from known agent-safe fields, so a field added
// to a core type later (or a bug that attaches hidden data) cannot ride along.

export function agentRegion(r: RegionSummary): RegionSummary {
  return {
    id: String(r.id),
    kind: r.kind,
    length: Number(r.length),
    source: r.source,
    rule: String(r.rule),
    neighbors: Array.isArray(r.neighbors) ? r.neighbors.map(String) : [],
    controls: Number(r.controls),
  };
}

export function agentRef(e: ElementRef): ElementRef {
  const out: ElementRef = { ref: String(e.ref), role: String(e.role), name: String(e.name) };
  if (typeof e.href === "string") out.href = clipForAgent(e.href, LIMITS.href);
  if (typeof e.value === "string") out.value = e.value;
  return out;
}

/** Cut a page-derived string to `max` characters. The marker says how much was cut. */
export function clipForAgent(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [+${text.length - max} chars]` : text;
}

/**
 * The tab's origin, never its path or title. "file://" for local files (their paths can be names an
 * attacker chose, such as a downloaded file's), the scheme alone for other pages.
 */
export function tabOrigin(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") return clipForAgent(`${u.protocol}//${u.host}`, LIMITS.origin);
    if (u.protocol === "file:") return "file://";
    return /^[a-z][a-z0-9+.-]{0,30}:$/i.test(u.protocol) ? u.protocol : "";
  } catch {
    return "";
  }
}

export function agentTab(t: TabInfo): AgentTabInfo {
  return { tabId: Number(t.tabId), windowId: Number(t.windowId), origin: tabOrigin(String(t.url ?? "")), active: Boolean(t.active) };
}

export function agentView(v: MaskedView): MaskedView {
  return {
    // Trusted in auto mode, but often written from user text (a tweet in the title, a post title in the URL slug): bounded.
    url: clipForAgent(String(v.url), LIMITS.viewUrl),
    title: clipForAgent(String(v.title), LIMITS.viewTitle),
    text: String(v.text),
    regions: (v.regions ?? []).map(agentRegion),
    refs: (v.refs ?? []).map(agentRef),
    dropped: { hiddenChars: Number(v.dropped?.hiddenChars ?? 0), hiddenElements: Number(v.dropped?.hiddenElements ?? 0) },
  };
}

const ANSWER_STATUSES: readonly AnswerStatus[] = ["ok", "deferred", "unstable", "refused"];

function agentValue(v: unknown): AnswerValue | undefined {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  return undefined;
}

/** The Answer as the agent receives it. `value` only when the status allows it. */
export function agentAnswer(a: Answer): Answer {
  const status: AnswerStatus = (ANSWER_STATUSES as readonly string[]).includes(a.status) ? a.status : "refused";
  const out: Answer = {
    status,
    type: a.type,
    target: Array.isArray(a.target) ? a.target.map(String) : [],
    questionId: String(a.questionId),
    bits: Number(a.bits),
    remaining: { questions: Number(a.remaining?.questions ?? 0), bits: Number(a.remaining?.bits ?? 0) },
  };
  if (status === "ok") {
    const value = agentValue(a.value);
    if (value !== undefined) out.value = value;
  }
  // One decimal, as core rounds it: a finer p would be a side channel of a few more bits per answer.
  if (typeof a.p === "number" && Number.isFinite(a.p)) out.p = Math.round(a.p * 10) / 10;
  if (typeof a.reason === "string") out.reason = a.reason;
  if (a.fromUser === true) out.fromUser = true;
  return out;
}

export function agentModelStatus(s: ModelStatus): ModelStatus {
  const out: ModelStatus = {
    state: s.state,
    model: String(s.model),
    files: (s.files ?? []).map((f) => ({ file: String(f.file), loaded: Number(f.loaded), total: Number(f.total) })),
    loaded: Number(s.loaded ?? 0),
    total: Number(s.total ?? 0),
    webgpu: Boolean(s.webgpu),
    crossOriginIsolated: Boolean(s.crossOriginIsolated),
  };
  if (s.device) out.device = s.device;
  if (s.dtype) out.dtype = s.dtype;
  if (s.readerId) out.readerId = String(s.readerId);
  if (typeof s.loadMs === "number") out.loadMs = s.loadMs;
  if (typeof s.error === "string") out.error = clipForAgent(s.error, LIMITS.status);
  if (typeof s.fallbackReason === "string") out.fallbackReason = clipForAgent(s.fallbackReason, LIMITS.status);
  if (typeof s.threads === "number") out.threads = s.threads;
  return out;
}

// ───────────────────────────── Internal messages ─────────────────────────────

export type AgentAction =
  | { kind: "click"; ref: string }
  | { kind: "type"; ref: string; text: string; clear?: boolean; submit?: boolean }
  | { kind: "select"; ref: string; values: string[] };

/** Service worker -> content script (chrome.tabs.sendMessage, top frame). */
export type ContentRequest =
  | { to: "content"; type: "ping" }
  /** `policy` is the user's (settings); `extraSelectors` the agent's, which can only add masking. */
  | { to: "content"; type: "mask"; snapshotId: string; policy: MaskPolicy; extraSelectors?: string[] }
  | { to: "content"; type: "act"; action: AgentAction; snapshotId: string };

export type ContentResults = {
  ping: { ready: true; snapshotId?: string };
  /** HIDDEN: carries the hidden store. Goes to the offscreen document only. */
  mask: { snapshotId: string; result: MaskResult };
  act: { done: true };
};

export type InternalResponse<T> = { ok: true; result: T } | { ok: false; error: ErrorBody };

/** Who asked a question. The log records it; budgets are shared. */
export type Asker = "agent" | "user";

/** Service worker -> offscreen document. */
export type OffscreenRequest =
  | { to: "offscreen"; type: "ping" }
  | { to: "offscreen"; type: "session.open"; tabId: number; snapshotId: string; result: MaskResult }
  | { to: "offscreen"; type: "session.drop"; tabId: number; reason: "navigated" | "closed" }
  | { to: "offscreen"; type: "ask"; tabId: number; target: Target; question: Question; options?: AskOptions; asker: Asker }
  | { to: "offscreen"; type: "model.status" }
  | { to: "offscreen"; type: "model.load"; force?: boolean; wait?: boolean }
  | { to: "offscreen"; type: "panel.state"; tabId: number }
  /** Region summaries of the tab's current session, and nothing else (no log, no view text). For the agent's `regions`. */
  | { to: "offscreen"; type: "session.regions"; tabId: number }
  | { to: "offscreen"; type: "reveal"; tabId: number; key: string }
  | { to: "offscreen"; type: "escalation.reply"; tabId: number; key: string; value: AnswerValue | undefined };

export interface EscalationSummary {
  reason: string;
  /** True while the session waits for the user's answer (hold mode). */
  pending: boolean;
  at: string;
}

/** One trusted log record with where it came from. Question ids restart per snapshot, so `key` is "<snapshotId>/<questionId>". */
export interface PanelLogItem {
  key: string;
  snapshotId: string;
  asker: Asker;
  /** TRUSTED-SIDE: choices for int/float/date/span are candidates taken from the hidden text. Side panel only. */
  entry: LogEntry;
  escalation?: EscalationSummary;
}

/** Trusted, for the side panel only. */
export interface PanelState {
  tabId: number;
  snapshotId?: string;
  stale?: string;
  view?: MaskedView;
  log: PanelLogItem[];
  model: ModelStatus;
  /** Number of budget keys with spend recorded in the ledger (one ledger for all tabs, this browser session). */
  ledger: { regions: number };
}

/** HIDDEN, for the user's eyes in the side panel. */
export interface Revealed {
  key: string;
  target: string[];
  hiddenText: string[];
  suggestion: Escalation["suggestion"];
  reason: string;
  pending: boolean;
}

export type OffscreenResults = {
  ping: { ready: true };
  "session.open": { snapshotId: string; regions: number };
  "session.drop": { dropped: boolean };
  ask: { answer: Answer };
  "model.status": { model: ModelStatus };
  "model.load": { model: ModelStatus };
  "panel.state": PanelState;
  "session.regions": { snapshotId?: string; stale?: string; regions?: RegionSummary[] };
  reveal: Revealed;
  "escalation.reply": { accepted: boolean };
};

/** Side panel -> service worker. */
export type PanelRequest =
  | { to: "background"; type: "panel.snapshot"; tabId: number }
  | { to: "background"; type: "panel.ask"; tabId: number; target: Target; question: Question; options?: AskOptions }
  | { to: "background"; type: "panel.state"; tabId: number }
  | { to: "background"; type: "panel.reveal"; tabId: number; key: string }
  | { to: "background"; type: "panel.reply"; tabId: number; key: string; value: AnswerValue | undefined }
  | { to: "background"; type: "panel.modelLoad"; force?: boolean }
  | { to: "background"; type: "panel.origins" }
  | { to: "background"; type: "panel.allowOrigin"; origin: string; allow: boolean }
  /** Settings live in storage only the service worker and extension pages can reach; the service worker is their only writer. */
  | { to: "background"; type: "settings.get" }
  | { to: "background"; type: "settings.set"; settings: unknown }
  /** The budget ledger (one for all tabs), persisted by the service worker (chrome.storage.session). */
  | { to: "background"; type: "ledger.load" }
  | { to: "background"; type: "ledger.put"; key: string; value: { questions: number; bits: number } }
  /** WebGPU failed in this browser session: later offscreen documents start on WebAssembly. */
  | { to: "background"; type: "backend.get" }
  | { to: "background"; type: "backend.failed"; reason: string };

export interface OriginsState {
  allowed: string[];
  /** Origins that tried to connect and were refused, most recent first. */
  pending: { origin: string; at: string }[];
}

/** Broadcast with chrome.runtime.sendMessage({ type: "event", event }). The side panel listens. No hidden text. */
export type PanelEvent =
  | { kind: "model"; model: ModelStatus }
  | { kind: "snapshot"; tabId: number; snapshotId: string }
  | { kind: "session"; tabId: number; stale: string }
  | { kind: "log"; tabId: number; key: string }
  | { kind: "escalation"; tabId: number; key: string; pending: boolean }
  | { kind: "origins"; origins: OriginsState };

export interface EventMessage {
  type: "event";
  event: PanelEvent;
}
