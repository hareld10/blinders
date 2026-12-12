/**
 * Service worker: routes messages between the agent (external, localhost pages), the content
 * script (masking, actions), the offscreen document (session + Kev reader) and the side panel.
 */
import type { ContentRequest, InternalResponse, OffscreenRequest, OriginsState, PanelEvent, PanelRequest, TabInfo } from "../shared/protocol.js";
import { agentError, isLocalAgentOrigin, ProtocolError } from "../shared/protocol.js";
import { normalizeSettings, type ExtensionSettings } from "../shared/settings.js";
import { createRouter, type RouterDeps } from "./router.js";

const OFFSCREEN_URL = "offscreen.html";
const ORIGINS_KEY = "agentOrigins";
const PENDING_KEY = "pendingOrigins";
/** One budget ledger for all tabs: { [budgetKey]: { questions, bits } }. ("ledgers" held per-tab ledgers before.) */
const LEDGER_KEY = "budgetLedger";
const WEBGPU_FAILED_KEY = "webgpuFailed";

const SETTINGS_KEY = "settings";

// ── trusted storage ──
// chrome.storage.local is open to content scripts by default, and a content script lives next to an
// untrusted page. Lock it (and session storage) to extension contexts. Where Chrome cannot lock local
// storage, the security-relevant keys (allowed origins, settings including the masking policy) live in
// session storage instead, which content scripts cannot reach: the user allows origins again after a
// browser restart, which is the fail-closed choice.
async function lockStorage(): Promise<chrome.storage.StorageArea> {
  const TRUSTED = { accessLevel: "TRUSTED_CONTEXTS" as const };
  await chrome.storage.session.setAccessLevel?.(TRUSTED).catch(() => undefined);
  try {
    if (typeof chrome.storage.local.setAccessLevel !== "function") throw new Error("setAccessLevel is not available");
    await chrome.storage.local.setAccessLevel(TRUSTED);
    return chrome.storage.local;
  } catch {
    return chrome.storage.session;
  }
}
const trustedStorage = lockStorage();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noReceiver = (err: unknown) => /Receiving end does not exist|Could not establish connection|message port closed/i.test(String((err as Error)?.message ?? err));

function toTabInfo(t: chrome.tabs.Tab): TabInfo | undefined {
  if (t.id === undefined || t.id === chrome.tabs.TAB_ID_NONE) return undefined;
  return { tabId: t.id, windowId: t.windowId, url: t.url ?? t.pendingUrl ?? "", title: t.title ?? "", active: Boolean(t.active) };
}

// ── offscreen document ──
let creatingOffscreen: Promise<void> | undefined;

async function hasOffscreen(): Promise<boolean> {
  const offscreen = chrome.offscreen as typeof chrome.offscreen & { hasDocument?: () => Promise<boolean> };
  if (offscreen.hasDocument) return offscreen.hasDocument();
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  return contexts.length > 0;
}

async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreen()) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: "Runs the Kev reader model (WebAssembly or WebGPU) and keeps the hidden text of masked regions out of web pages.",
    })
    .catch((err: unknown) => {
      if (!/single offscreen document|already exists/i.test(String((err as Error)?.message ?? err))) throw err;
    })
    .finally(() => {
      creatingOffscreen = undefined;
    });
  await creatingOffscreen;
}

async function sendToOffscreen(msg: OffscreenRequest): Promise<InternalResponse<never>> {
  await ensureOffscreen();
  for (let attempt = 0; ; attempt++) {
    try {
      const r = (await chrome.runtime.sendMessage(msg)) as InternalResponse<never> | undefined;
      if (r !== undefined) return r;
      throw new Error("Receiving end does not exist (no response)");
    } catch (err) {
      if (!noReceiver(err) || attempt >= 20) throw err;
      await sleep(50 * (attempt + 1));
      await ensureOffscreen();
    }
  }
}

// ── content script ──
async function sendToContent(tabId: number, msg: ContentRequest): Promise<InternalResponse<never>> {
  const send = () => chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }) as Promise<InternalResponse<never> | undefined>;
  try {
    const r = await send();
    if (r !== undefined) return r;
  } catch (err) {
    if (!noReceiver(err)) throw err;
  }
  // Tab opened before the extension was installed or reloaded: inject the content script now.
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["content.js"] });
  } catch {
    // The browser's message quotes the tab's URL, which can carry page-chosen text: not passed on.
    throw new ProtocolError("content_unavailable", "cannot run in this tab");
  }
  const r = await send();
  if (r === undefined) throw new ProtocolError("content_unavailable", "the content script did not answer");
  return r;
}

// ── tabs ──
function openTab(url: string, active: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    chrome.tabs.create({ url, active }, (tab) => {
      if (chrome.runtime.lastError || tab.id === undefined) {
        reject(new ProtocolError("no_tab", "could not open the tab"));
        return;
      }
      const id = tab.id;
      const done = () => {
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timer);
        resolve(id);
      };
      const listener = (tabId: number, info: { status?: string }) => {
        if (tabId === id && info.status === "complete") done();
      };
      const timer = setTimeout(done, 30_000);
      chrome.tabs.onUpdated.addListener(listener);
      if (tab.status === "complete") done();
    });
  });
}

// ── origins ──
async function getOrigins(): Promise<OriginsState> {
  const store = await trustedStorage;
  const [trusted, session] = await Promise.all([store.get(ORIGINS_KEY), chrome.storage.session.get(PENDING_KEY)]);
  // Checked on every read, whatever wrote the value.
  const allowed = Array.isArray(trusted[ORIGINS_KEY]) ? (trusted[ORIGINS_KEY] as unknown[]).filter(isLocalAgentOrigin) : [];
  const pendingRaw = Array.isArray(session[PENDING_KEY]) ? (session[PENDING_KEY] as unknown[]) : [];
  const pending = pendingRaw
    .filter((p): p is { origin: string; at: string } => typeof p === "object" && p !== null && isLocalAgentOrigin((p as { origin?: unknown }).origin))
    .filter((p) => !allowed.includes(p.origin))
    .map((p) => ({ origin: p.origin, at: String(p.at).slice(0, 40) }));
  return { allowed, pending };
}

async function allowOrigin(origin: string, allow: boolean): Promise<OriginsState> {
  const { allowed } = await getOrigins();
  const next = allow ? [...new Set([...allowed, origin])] : allowed.filter((o) => o !== origin);
  await (await trustedStorage).set({ [ORIGINS_KEY]: next });
  if (allow) {
    const session = await chrome.storage.session.get(PENDING_KEY);
    const pending = (Array.isArray(session[PENDING_KEY]) ? (session[PENDING_KEY] as { origin: string }[]) : []).filter((p) => p.origin !== origin);
    await chrome.storage.session.set({ [PENDING_KEY]: pending });
  }
  return getOrigins();
}

async function notePending(origin: string): Promise<void> {
  const session = await chrome.storage.session.get(PENDING_KEY);
  const pending = (Array.isArray(session[PENDING_KEY]) ? (session[PENDING_KEY] as { origin: string; at: string }[]) : []).filter((p) => p.origin !== origin);
  pending.unshift({ origin, at: new Date().toISOString() });
  await chrome.storage.session.set({ [PENDING_KEY]: pending.slice(0, 10) });
}

// ── budget ledger: { [budgetKey]: { questions, bits } } in chrome.storage.session ──
// One ledger for every tab, kept for the browser session: closing a tab or navigating never resets
// it, so the same hidden text opened in N tabs does not get N budgets. Spend only ever grows here.
type Spend = { questions: number; bits: number };
let ledgerTail: Promise<unknown> = Promise.resolve();
function withLedger<T>(fn: (all: Record<string, Spend>) => T | Promise<T>, write: boolean): Promise<T> {
  const run = ledgerTail.then(async () => {
    const stored = (await chrome.storage.session.get(LEDGER_KEY))[LEDGER_KEY];
    const all = (typeof stored === "object" && stored !== null ? stored : {}) as Record<string, Spend>;
    const result = await fn(all);
    if (write) await chrome.storage.session.set({ [LEDGER_KEY]: all });
    return result;
  });
  ledgerTail = run.catch(() => undefined);
  return run;
}
const ledgers: RouterDeps["ledgers"] = {
  load: () => withLedger((all) => all, false),
  put: (key, value) =>
    withLedger((all) => {
      const prev = all[key];
      all[key] = {
        questions: Math.max(Number(prev?.questions ?? 0), value.questions),
        bits: Math.max(Number(prev?.bits ?? 0), value.bits),
      };
    }, true),
};

function broadcast(event: PanelEvent): void {
  chrome.runtime.sendMessage({ type: "event", event }).catch(() => undefined);
}

let counter = 0;
const deps: RouterDeps = {
  version: chrome.runtime.getManifest().version,
  tabs: {
    async list() {
      return (await chrome.tabs.query({})).map(toTabInfo).filter((t): t is TabInfo => t !== undefined);
    },
    async get(tabId) {
      try {
        return toTabInfo(await chrome.tabs.get(tabId));
      } catch {
        return undefined;
      }
    },
    open: openTab,
  },
  sendToContent: sendToContent as RouterDeps["sendToContent"],
  sendToOffscreen: sendToOffscreen as RouterDeps["sendToOffscreen"],
  origins: { get: getOrigins, allow: allowOrigin, notePending },
  getSettings: async () => normalizeSettings((await (await trustedStorage).get(SETTINGS_KEY))[SETTINGS_KEY]),
  setSettings: async (settings: ExtensionSettings) => {
    await (await trustedStorage).set({ [SETTINGS_KEY]: settings });
  },
  ledgers,
  backend: {
    async get() {
      const v = (await chrome.storage.session.get(WEBGPU_FAILED_KEY))[WEBGPU_FAILED_KEY];
      return typeof v === "string" ? { forceWasm: v } : {};
    },
    async set(reason) {
      if (reason === undefined) await chrome.storage.session.remove(WEBGPU_FAILED_KEY);
      else await chrome.storage.session.set({ [WEBGPU_FAILED_KEY]: reason });
    },
  },
  newSnapshotId: () => `s${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`,
  broadcast,
};

const router = createRouter(deps);

chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  router
    .handleExternal(msg, { ...(sender.origin ? { origin: sender.origin } : {}), ...(sender.url ? { url: sender.url } : {}) })
    .then(sendResponse, (err: unknown) => sendResponse({ ok: false, error: agentError(err) }));
  return true;
});

const extensionOrigin = `chrome-extension://${chrome.runtime.id}/`;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (typeof msg !== "object" || msg === null || (msg as { to?: unknown }).to !== "background") return false;
  // Only extension pages (the side panel) may use the panel API; content scripts live next to untrusted pages.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(extensionOrigin)) return false;
  router.handlePanel(msg as PanelRequest).then(sendResponse);
  return true;
});

async function dropSession(tabId: number, reason: "navigated" | "closed") {
  if (!(await hasOffscreen())) return;
  chrome.runtime.sendMessage({ to: "offscreen", type: "session.drop", tabId, reason } satisfies OffscreenRequest).catch(() => undefined);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  // The tab's session goes; the budget ledger (shared by all tabs) stays.
  void dropSession(tabId, "closed");
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  // A load (navigation or reload) replaces the document: the content script's refs are gone and the
  // hidden text no longer matches the page. The budget ledger is kept.
  if (info.status === "loading") void dropSession(tabId, "navigated");
});

function setup() {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => undefined);
}
chrome.runtime.onInstalled.addListener(setup);
chrome.runtime.onStartup.addListener(setup);
setup();
