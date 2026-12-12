/**
 * Service-worker routing, written against injected dependencies so it can be unit tested without
 * Chrome. background/index.ts wires the real chrome.* calls.
 *
 * Invariants enforced here:
 *  - only origins on http://localhost or http://127.0.0.1 that the user allowed may use the agent API;
 *  - every agent request is validated by parseAgentRequest (unknown fields dropped);
 *  - the masking policy is the user's (settings); an agent can only add selectors to mask;
 *  - every agent response is rebuilt from agent-safe fields (agentView / agentAnswer / agentTab / ...),
 *    and every agent error message comes from an allowlist (agentError);
 *  - the MaskResult from the content script goes to the offscreen document only; the service
 *    worker keeps no copy of hidden text.
 */
import type { MaskResult } from "blinders";
import {
  agentAnswer,
  agentError,
  agentModelStatus,
  agentRegion,
  agentTab,
  agentView,
  errorBody,
  EXTENSION_NAME,
  isLocalAgentOrigin,
  isRecord,
  parseAgentRequest,
  parseAskOptions,
  parseQuestion,
  parseTarget,
  ProtocolError,
  PROTOCOL_VERSION,
  type AgentMaskOptions,
  type AgentRequest,
  type AgentResponse,
  type AgentResults,
  type ContentRequest,
  type ContentResults,
  type InternalResponse,
  type OffscreenRequest,
  type OffscreenResults,
  type OriginsState,
  type PanelEvent,
  type PanelRequest,
  type TabInfo,
} from "../shared/protocol.js";
import { normalizeSettings, type ExtensionSettings } from "../shared/settings.js";

export interface RouterDeps {
  version: string;
  tabs: {
    list(): Promise<TabInfo[]>;
    get(tabId: number): Promise<TabInfo | undefined>;
    /** Open a tab and resolve when it finished loading. */
    open(url: string, active: boolean): Promise<number>;
  };
  /** Send to the content script in the tab's top frame, injecting it first if needed. */
  sendToContent<T extends ContentRequest["type"]>(
    tabId: number,
    msg: Extract<ContentRequest, { type: T }>,
  ): Promise<InternalResponse<ContentResults[T]>>;
  /** Send to the offscreen document, creating it first if needed. */
  sendToOffscreen<T extends OffscreenRequest["type"]>(
    msg: Extract<OffscreenRequest, { type: T }>,
  ): Promise<InternalResponse<OffscreenResults[T]>>;
  origins: {
    get(): Promise<OriginsState>;
    allow(origin: string, allow: boolean): Promise<OriginsState>;
    /** Record a refused origin so the side panel can offer to allow it. */
    notePending(origin: string): Promise<void>;
  };
  /** Normalized settings from trusted storage (content scripts cannot write it). */
  getSettings(): Promise<ExtensionSettings>;
  /** Store settings (already normalized). Only the side panel asks for this. */
  setSettings(settings: ExtensionSettings): Promise<void>;
  /** Remembers a WebGPU failure for this browser session (cleared by an explicit model reload). */
  backend: {
    get(): Promise<{ forceWasm?: string }>;
    set(forceWasm: string | undefined): Promise<void>;
  };
  /**
   * One budget ledger for every tab, keyed by the session's budget key (a region's budgetKey, else a
   * hash of its text), persisted across offscreen-document restarts for the browser session.
   */
  ledgers: {
    load(): Promise<Record<string, { questions: number; bits: number }>>;
    put(key: string, value: { questions: number; bits: number }): Promise<void>;
  };
  newSnapshotId(): string;
  broadcast(event: PanelEvent): void;
}

export interface ExternalSender {
  origin?: string;
  url?: string;
}

/** Pages content scripts can run on. */
export function isScriptableUrl(url: string): boolean {
  return /^(https?|file):/i.test(url);
}

function unwrap<T>(r: InternalResponse<T> | undefined, what: string): T {
  if (!r || typeof r !== "object") throw new ProtocolError("internal", `no response from ${what}`);
  if (r.ok) return r.result;
  throw new ProtocolError(r.error.code, r.error.message);
}

function isMaskResult(x: unknown): x is MaskResult {
  return isRecord(x) && isRecord(x.view) && typeof x.view.text === "string" && Array.isArray(x.view.regions) && isRecord(x.hidden);
}

export function createRouter(deps: RouterDeps) {
  async function requireTab(tabId: number): Promise<TabInfo> {
    const tab = await deps.tabs.get(tabId);
    if (!tab) throw new ProtocolError("no_tab", `no tab with id ${tabId}`);
    if (!isScriptableUrl(tab.url)) throw new ProtocolError("not_supported", "Blinders can only read http(s) and file pages");
    return tab;
  }

  /** Mask a tab with the user's policy; `options` (the agent's) can only add selectors to mask. */
  async function snapshot(tabId: number, options: AgentMaskOptions | undefined): Promise<AgentResults["snapshot"]> {
    await requireTab(tabId);
    const { mask: policy } = await deps.getSettings();
    const snapshotId = deps.newSnapshotId();
    const extraSelectors = options?.extraSelectors?.length ? { extraSelectors: options.extraSelectors } : {};
    const masked = unwrap(
      await deps.sendToContent(tabId, { to: "content", type: "mask", snapshotId, policy, ...extraSelectors }),
      "content script",
    );
    if (!isMaskResult(masked.result)) throw new ProtocolError("internal", "content script returned a malformed mask result");
    unwrap(
      await deps.sendToOffscreen({ to: "offscreen", type: "session.open", tabId, snapshotId, result: masked.result }),
      "offscreen document",
    );
    deps.broadcast({ kind: "snapshot", tabId, snapshotId });
    return { snapshotId, view: agentView(masked.result.view) };
  }

  async function dispatch(req: AgentRequest): Promise<AgentResults[AgentRequest["type"]]> {
    switch (req.type) {
      case "hello":
        return { extension: EXTENSION_NAME, version: deps.version, protocol: PROTOCOL_VERSION, allowed: true };
      case "tabs": {
        // Origin only: titles and paths are often written from user content (a tweet, a subject line).
        const tabs = await deps.tabs.list();
        return { tabs: tabs.map(agentTab) };
      }
      case "open":
        return { tabId: await deps.tabs.open(req.url, req.active ?? true) };
      case "snapshot":
        return snapshot(req.tabId, req.options);
      case "regions": {
        await requireTab(req.tabId);
        // Region summaries only: the panel state (trusted log with candidates taken from hidden text) never comes here.
        const state = unwrap(await deps.sendToOffscreen({ to: "offscreen", type: "session.regions", tabId: req.tabId }), "offscreen document");
        if (!state.regions || !state.snapshotId) throw new ProtocolError("no_snapshot", "take a snapshot of this tab first");
        if (state.stale) throw new ProtocolError("stale_snapshot", state.stale);
        return { snapshotId: String(state.snapshotId), regions: state.regions.map(agentRegion) };
      }
      case "ask": {
        await requireTab(req.tabId);
        const r = unwrap(
          await deps.sendToOffscreen({
            to: "offscreen",
            type: "ask",
            tabId: req.tabId,
            target: req.target,
            question: req.question,
            ...(req.options ? { options: req.options } : {}),
            asker: "agent",
          }),
          "offscreen document",
        );
        return { answer: agentAnswer(r.answer) };
      }
      case "click":
      case "type":
      case "select": {
        await requireTab(req.tabId);
        const action =
          req.type === "click"
            ? { kind: "click" as const, ref: req.ref }
            : req.type === "type"
              ? {
                  kind: "type" as const,
                  ref: req.ref,
                  text: req.text,
                  ...(req.clear !== undefined ? { clear: req.clear } : {}),
                  ...(req.submit !== undefined ? { submit: req.submit } : {}),
                }
              : { kind: "select" as const, ref: req.ref, values: req.values };
        unwrap(await deps.sendToContent(req.tabId, { to: "content", type: "act", action, snapshotId: req.snapshotId }), "content script");
        // Nothing page-written comes back from an action (not even the option a select picked).
        return { done: true };
      }
      case "status": {
        const r = unwrap(await deps.sendToOffscreen({ to: "offscreen", type: "model.status" }), "offscreen document");
        return { model: agentModelStatus(r.model) };
      }
      case "warmup": {
        const r = unwrap(await deps.sendToOffscreen({ to: "offscreen", type: "model.load", wait: false }), "offscreen document");
        return { model: agentModelStatus(r.model) };
      }
    }
  }

  /** chrome.runtime.onMessageExternal. Always resolves (errors become { ok: false }). */
  async function handleExternal(raw: unknown, sender: ExternalSender): Promise<AgentResponse> {
    const id = isRecord(raw) && (typeof raw.id === "string" || typeof raw.id === "number") ? raw.id : undefined;
    const withId = <T extends object>(r: T) => (id === undefined ? r : { ...r, id });
    const origin = sender.origin ?? (sender.url ? safeOrigin(sender.url) : undefined);
    if (!isLocalAgentOrigin(origin)) {
      return withId({ ok: false as const, error: { code: "origin_not_allowed" as const, message: "only http://localhost and http://127.0.0.1 pages may use the agent API" } });
    }
    const parsed = parseAgentRequest(raw);
    if (!parsed.ok) return withId({ ok: false as const, error: agentError(parsed.error) });
    const req = parsed.value;
    const allowed = (await deps.origins.get()).allowed.includes(origin);
    if (!allowed) {
      await deps.origins.notePending(origin);
      deps.broadcast({ kind: "origins", origins: await deps.origins.get() });
      if (req.type === "hello") {
        return withId({ ok: true as const, result: { extension: EXTENSION_NAME, version: deps.version, protocol: PROTOCOL_VERSION, allowed: false } });
      }
      return withId({
        ok: false as const,
        error: { code: "origin_not_allowed" as const, message: `${origin} is not allowed yet: open the Blinders side panel and allow it` },
      });
    }
    try {
      const result = await dispatch(req);
      return withId({ ok: true as const, result }) as AgentResponse;
    } catch (err) {
      // Errors can come from the browser (quoting a URL), the page's DOM or the model: allowlisted messages only.
      return withId({ ok: false as const, error: agentError(err) });
    }
  }

  /** chrome.runtime.onMessage with to: "background" (from the side panel). */
  async function handlePanel(msg: PanelRequest): Promise<InternalResponse<unknown>> {
    try {
      switch (msg.type) {
        case "panel.snapshot":
          return { ok: true, result: await snapshot(msg.tabId, undefined) };
        case "panel.ask": {
          const question = parseQuestion(msg.question);
          const target = parseTarget(msg.target);
          const options = parseAskOptions(msg.options);
          return deps.sendToOffscreen({
            to: "offscreen",
            type: "ask",
            tabId: msg.tabId,
            target,
            question,
            ...(options ? { options } : {}),
            asker: "user",
          });
        }
        case "panel.state":
          return deps.sendToOffscreen({ to: "offscreen", type: "panel.state", tabId: msg.tabId });
        case "panel.reveal":
          return deps.sendToOffscreen({ to: "offscreen", type: "reveal", tabId: msg.tabId, key: String(msg.key) });
        case "panel.reply":
          return deps.sendToOffscreen({ to: "offscreen", type: "escalation.reply", tabId: msg.tabId, key: String(msg.key), value: msg.value });
        case "panel.modelLoad":
          if (msg.force) await deps.backend.set(undefined);
          return deps.sendToOffscreen({ to: "offscreen", type: "model.load", wait: false, ...(msg.force ? { force: true } : {}) });
        case "backend.get":
          return { ok: true, result: await deps.backend.get() };
        case "backend.failed":
          await deps.backend.set(String(msg.reason).slice(0, 500));
          return { ok: true, result: { stored: true } };
        case "panel.origins":
          return { ok: true, result: await deps.origins.get() };
        case "settings.get":
          return { ok: true, result: await deps.getSettings() };
        case "settings.set": {
          const settings = normalizeSettings(msg.settings);
          await deps.setSettings(settings);
          return { ok: true, result: settings };
        }
        case "ledger.load":
          return { ok: true, result: await deps.ledgers.load() };
        case "ledger.put": {
          const v = msg.value;
          if (typeof msg.key !== "string" || !isRecord(v) || !Number.isFinite(v.questions) || !Number.isFinite(v.bits)) {
            throw new ProtocolError("bad_request", "bad ledger entry");
          }
          await deps.ledgers.put(msg.key, { questions: Number(v.questions), bits: Number(v.bits) });
          return { ok: true, result: { stored: true } };
        }
        case "panel.allowOrigin": {
          if (!isLocalAgentOrigin(msg.origin)) throw new ProtocolError("bad_request", "only http://localhost and http://127.0.0.1 origins can be allowed");
          const origins = await deps.origins.allow(msg.origin, msg.allow);
          deps.broadcast({ kind: "origins", origins });
          return { ok: true, result: origins };
        }
        default:
          throw new ProtocolError("bad_request", "unknown panel message");
      }
    } catch (err) {
      return { ok: false, error: errorBody(err) };
    }
  }

  return { handleExternal, handlePanel, snapshot };
}

export function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export type Router = ReturnType<typeof createRouter>;
