/**
 * Offscreen document entry. Holds the sessions (hidden text) and the Kev reader.
 * Accepts messages only from this extension's service worker (never from a content script, which
 * lives next to an untrusted page, nor from another extension page).
 */
import { createSession } from "blinders";
import type { InternalResponse, OffscreenRequest, PanelEvent, PanelRequest } from "../shared/protocol.js";
import { normalizeSettings } from "../shared/settings.js";
import { createOffscreenHost, type SavedTabs } from "./host.js";
import { loadKevInOffscreen } from "./model.js";

// onnxruntime may start worker threads from its own .mjs file; this module only runs in the document.
if (typeof document !== "undefined" && typeof chrome !== "undefined" && chrome.runtime?.id) {
  const serviceWorkerUrl = chrome.runtime.getURL("background.js");
  const broadcast = (event: PanelEvent) => {
    chrome.runtime.sendMessage({ type: "event", event }).catch(() => undefined);
  };
  const toBackground = async <T>(msg: PanelRequest): Promise<T> => {
    const r = (await chrome.runtime.sendMessage(msg)) as InternalResponse<T> | undefined;
    if (!r?.ok) throw new Error(r ? r.error.message : "no response from the service worker");
    return r.result;
  };

  const getSettings = async () => normalizeSettings(await toBackground<unknown>({ to: "background", type: "settings.get" }));

  // Set when WebGPU failed in an earlier life of this document (see restartWithWasm).
  const FORCE_WASM = "blinders.forceWasm";
  const SAVED_TABS = "blinders.savedTabs";
  const forceWasm = sessionStorage.getItem(FORCE_WASM) ?? undefined;

  const host = createOffscreenHost({
    createSession,
    loadReader: async (settings, onProgress) => {
      const remembered = forceWasm ?? (await toBackground<{ forceWasm?: string }>({ to: "background", type: "backend.get" }).catch(() => ({ forceWasm: undefined }))).forceWasm;
      return loadKevInOffscreen(settings, onProgress, (p) => chrome.runtime.getURL(p), settings.device === "auto" ? remembered : undefined);
    },
    getSettings,
    broadcast,
    env: { webgpu: "gpu" in navigator, crossOriginIsolated: Boolean(globalThis.crossOriginIsolated) },
    ledgers: {
      load: () => toBackground({ to: "background", type: "ledger.load" }),
      put: (key, value) => void toBackground({ to: "background", type: "ledger.put", key, value }).catch(() => undefined),
    },
    // onnxruntime keeps the runtime it started with; switching to the WebAssembly build needs a fresh
    // document. Open sessions ride along in this document's sessionStorage (extension origin, memory
    // only); budgets persist in the service worker.
    restartWithWasm: (reason) => {
      sessionStorage.setItem(FORCE_WASM, reason);
      void toBackground({ to: "background", type: "backend.failed", reason }).catch(() => undefined);
      try {
        sessionStorage.setItem(SAVED_TABS, JSON.stringify(host.saveTabs()));
      } catch {
        // Too large for sessionStorage: the agent takes a new snapshot.
      }
      setTimeout(() => location.reload(), 50);
    },
    restore: () => {
      const raw = sessionStorage.getItem(SAVED_TABS);
      sessionStorage.removeItem(SAVED_TABS);
      try {
        return raw ? (JSON.parse(raw) as SavedTabs) : undefined;
      } catch {
        return undefined;
      }
    },
  });
  // After a restart for WebAssembly, load right away.
  if (forceWasm) void host.handle({ to: "offscreen", type: "model.load" });

  chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
    if (typeof msg !== "object" || msg === null || (msg as { to?: unknown }).to !== "offscreen") return false;
    if (sender.id !== chrome.runtime.id || sender.tab !== undefined || sender.url !== serviceWorkerUrl) return false;
    host.handle(msg as OffscreenRequest).then(sendResponse);
    return true;
  });
}
