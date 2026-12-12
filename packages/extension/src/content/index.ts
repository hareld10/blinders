/**
 * Content script entry. Runs in the extension's isolated world: its JS globals and DOM prototypes
 * are separate from the page's, so the page cannot tamper with masking. It answers only messages
 * from this extension (chrome.tabs.sendMessage from the service worker).
 */
import { maskDom } from "blinders";
import type { ContentRequest } from "../shared/protocol.js";
import { createContentAgent, type MaskDomFn } from "./agent.js";

const FLAG = "__blindersContentAgent";
const g = globalThis as typeof globalThis & { [FLAG]?: boolean };

/**
 * chrome.dom.openOrClosedShadowRoot (Chrome 88+) lets masking see closed shadow roots, which
 * el.shadowRoot hides. Without it, core falls back to open roots only.
 */
function shadowRootReader(): ((el: Element) => ShadowRoot | null) | undefined {
  const dom = typeof chrome !== "undefined" ? chrome.dom : undefined;
  if (!dom || typeof dom.openOrClosedShadowRoot !== "function") return undefined;
  return (el: Element) => {
    try {
      return el instanceof HTMLElement ? dom.openOrClosedShadowRoot(el) : (el.shadowRoot ?? null);
    } catch {
      return el.shadowRoot ?? null;
    }
  };
}

// Declared in the manifest and also injected on demand: register once per document.
if (!g[FLAG]) {
  g[FLAG] = true;
  const shadowRoot = shadowRootReader();
  const agent = createContentAgent({ maskDom: maskDom as unknown as MaskDomFn, document, ...(shadowRoot ? { shadowRoot } : {}) });
  chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || typeof msg !== "object" || msg === null || (msg as { to?: unknown }).to !== "content") return false;
    sendResponse(agent.handle(msg as ContentRequest));
    return false;
  });
}
