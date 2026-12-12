/**
 * The content script's logic, independent of chrome.* so it can run under jsdom in tests.
 * Holds the ref -> element map of the latest snapshot. The MaskResult it returns (including the
 * hidden store) goes to the extension; nothing is ever written back into the page.
 */
import type { MaskOptions, MaskResult } from "blinders";
import { errorBody, isRecord, ProtocolError, type ContentRequest, type InternalResponse } from "../shared/protocol.js";
import { normalizeMaskPolicy } from "../shared/settings.js";
import { clickElement, selectOptions, typeInto } from "./actions.js";

/** The subset of core's MaskDomResult this needs. */
export interface MaskDomLike extends MaskResult {
  elements: Map<string, Element>;
}

export type MaskDomFn = (target: Document | Element, options?: MaskOptions) => MaskDomLike;

export interface ContentAgentDeps {
  maskDom: MaskDomFn;
  document: Document;
  /** Reads open and closed shadow roots (chrome.dom.openOrClosedShadowRoot), so closed roots are masked too. */
  shadowRoot?: (el: Element) => ShadowRoot | null;
}

function validSelector(doc: Document, selector: string): boolean {
  try {
    doc.createDocumentFragment().querySelector(selector);
    return true;
  } catch {
    return false;
  }
}

/**
 * MaskOptions from the user's policy plus the agent's extra selectors (which can only add masking).
 * The policy is normalized again here: this script trusts no field it did not check.
 */
export function maskOptionsFor(doc: Document, msg: Extract<ContentRequest, { type: "mask" }>, shadowRoot?: ContentAgentDeps["shadowRoot"]): MaskOptions {
  const policy = normalizeMaskPolicy(msg.policy);
  const agentExtra = Array.isArray(msg.extraSelectors) ? msg.extraSelectors.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
  agentExtra.forEach((sel, i) => {
    if (!validSelector(doc, sel)) throw new ProtocolError("bad_request", `options.extraSelectors[${i}] is not a valid CSS selector`);
  });
  // An invalid user selector fails the snapshot rather than being skipped: a skipped mask selector would under-mask.
  if ([...policy.extraSelectors, ...policy.trustedSelectors].some((sel) => !validSelector(doc, sel))) {
    throw new ProtocolError("bad_request", "a CSS selector in the Blinders masking settings is not valid; fix it in the side panel");
  }
  const extra = [...policy.extraSelectors, ...agentExtra];
  return {
    untrusted: policy.untrusted,
    minRegionChars: policy.minRegionChars,
    ...(extra.length ? { extraSelectors: extra } : {}),
    ...(policy.trustedSelectors.length ? { trustedSelectors: policy.trustedSelectors } : {}),
    // Only ever switched on here; core masks the title by default in "all" mode.
    ...(policy.untrustedTitle ? { untrustedTitle: true } : {}),
    ...(shadowRoot ? { shadowRoot } : {}),
  };
}

/** Copy only the serializable MaskResult (the element maps stay here). */
export function toMaskResult(r: MaskResult): MaskResult {
  return { view: r.view, hidden: r.hidden };
}

export function createContentAgent(deps: ContentAgentDeps) {
  let current: { snapshotId: string; elements: Map<string, Element> } | undefined;

  function element(ref: string, snapshotId: unknown): Element {
    if (!current) throw new ProtocolError("no_snapshot", "take a snapshot of this tab first");
    if (typeof snapshotId !== "string") throw new ProtocolError("bad_request", "snapshotId is required: pass the snapshotId of the snapshot the ref comes from");
    if (snapshotId !== current.snapshotId) {
      throw new ProtocolError("stale_snapshot", "that snapshot is no longer current; take a new snapshot");
    }
    const el = current.elements.get(ref);
    if (!el) throw new ProtocolError("unknown_ref", `no element ${ref} in the current snapshot`);
    if (!el.isConnected) throw new ProtocolError("stale_ref", `${ref} is gone from the page; take a new snapshot`);
    return el;
  }

  function handle(msg: ContentRequest): InternalResponse<unknown> {
    try {
      if (!isRecord(msg)) throw new ProtocolError("bad_request", "bad message");
      switch (msg.type) {
        case "ping":
          return { ok: true, result: { ready: true, ...(current ? { snapshotId: current.snapshotId } : {}) } };
        case "mask": {
          const r = deps.maskDom(deps.document, maskOptionsFor(deps.document, msg, deps.shadowRoot));
          current = { snapshotId: msg.snapshotId, elements: r.elements };
          return { ok: true, result: { snapshotId: msg.snapshotId, result: toMaskResult(r) } };
        }
        case "act": {
          const a = msg.action;
          const el = element(a.ref, msg.snapshotId);
          if (a.kind === "click") {
            clickElement(el);
            return { ok: true, result: { done: true } };
          }
          if (a.kind === "type") {
            typeInto(el, a.text, { ...(a.clear !== undefined ? { clear: a.clear } : {}), ...(a.submit !== undefined ? { submit: a.submit } : {}) });
            return { ok: true, result: { done: true } };
          }
          if (a.kind === "select") {
            // No option value or label goes back: the page writes them (and can rewrite them on focus).
            selectOptions(el, a.values);
            return { ok: true, result: { done: true } };
          }
          throw new ProtocolError("bad_request", "unknown action");
        }
        default:
          throw new ProtocolError("bad_request", "unknown content message");
      }
    } catch (err) {
      return { ok: false, error: errorBody(err) };
    }
  }

  return {
    handle,
    get snapshotId() {
      return current?.snapshotId;
    },
  };
}
