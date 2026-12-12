/**
 * Code that runs inside the CDP isolated world, next to the core IIFE bundle (globalThis.Blinders).
 *
 * It is a plain JavaScript string on purpose: a function's toString() would carry whatever helpers
 * the TypeScript transform injected (tsx adds __name() calls), and those do not exist in the world.
 *
 * The isolated world shares the page's DOM but has its own JavaScript globals and prototypes, so a
 * page that overrides Element.prototype, JSON, Map or Array in its main world cannot change what
 * this code or the mask sees. The ref -> element map stays here; only coordinates, a focus result
 * or an error code go back to Node. Nothing in this file returns page text except the mask result.
 *
 * Closed shadow roots: world.ts resolves them through CDP before each snapshot and registers them
 * here (resetClosedRoots, addClosedRoots); maskDom and hit-testing read roots through rootOf().
 */
export const WORLD_RUNTIME = String.raw`(() => {
  "use strict";
  if (globalThis.__blindersAgent) return "ready";
  const B = globalThis.Blinders;
  if (!B || typeof B.maskDom !== "function") return "missing-bundle";

  let state = null;
  let closedRoots = new WeakMap();

  /** An element's shadow root, open or closed (closed ones as registered for this snapshot). */
  function rootOf(el) {
    return el.shadowRoot || closedRoots.get(el) || null;
  }

  /** contains() across shadow boundaries: up through parents and shadow hosts. */
  function composedContains(outer, node) {
    for (let n = node; n; n = n.parentNode || (n instanceof ShadowRoot ? n.host : null)) {
      if (n === outer) return true;
    }
    return false;
  }

  function lookup(ref) {
    if (!state) return { error: "no-snapshot" };
    if (typeof ref !== "string") return { error: "unknown-ref" };
    const el = state.elements.get(ref);
    if (!el) return { error: "unknown-ref" };
    if (!el.isConnected || el.ownerDocument !== document) return { error: "stale" };
    return { el };
  }

  function inRegion(node) {
    if (!state || !node) return null;
    for (const [id, regionEl] of state.regionElements) {
      if (regionEl === node || composedContains(regionEl, node)) return id;
    }
    return null;
  }

  function hits(el, hit) {
    if (!hit) return false;
    if (hit === el || el.contains(hit)) return true;
    // A label that controls the element (styled checkboxes, radio buttons).
    const label = hit.closest ? hit.closest("label") : null;
    if (label && label.control === el) return true;
    return false;
  }

  function topAt(el, x, y) {
    const root = el.getRootNode();
    const scope = root && typeof root.elementFromPoint === "function" ? root : document;
    let hit = scope.elementFromPoint(x, y);
    // Descend through shadow roots (open, and closed ones registered for this snapshot) on the way.
    let shadow;
    while (hit && (shadow = rootOf(hit)) && shadow !== scope) {
      const inner = shadow.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  const api = {
    snapshot(options) {
      const r = B.maskDom(document, Object.assign({}, options || {}, { shadowRoot: rootOf }));
      state = { elements: r.elements, regionElements: r.regionElements };
      return { view: r.view, hidden: r.hidden };
    },

    resetClosedRoots() {
      closedRoots = new WeakMap();
      return 0;
    },

    /** Arguments: host, root, host, root, ... (resolved by CDP). Returns how many were registered. */
    addClosedRoots() {
      let n = 0;
      for (let i = 0; i + 1 < arguments.length; i += 2) {
        const host = arguments[i], root = arguments[i + 1];
        if (host instanceof Element && root instanceof ShadowRoot && root.host === host) {
          closedRoots.set(host, root);
          n++;
        }
      }
      return n;
    },

    /** Viewport coordinates of a point on the element that is not covered by something else. */
    box(ref) {
      const found = lookup(ref);
      if (found.error) return found;
      const el = found.el;
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rects = el.getClientRects();
      let rect = el.getBoundingClientRect();
      if ((rect.width === 0 || rect.height === 0) && rects.length > 0) rect = rects[0];
      if (rect.width === 0 && rect.height === 0) return { error: "not-visible" };
      const vw = window.innerWidth, vh = window.innerHeight;
      const left = Math.max(rect.left, 0), right = Math.min(rect.right, vw);
      const top = Math.max(rect.top, 0), bottom = Math.min(rect.bottom, vh);
      if (right <= left || bottom <= top) return { error: "outside-viewport" };
      const points = [
        [(left + right) / 2, (top + bottom) / 2],
        [left + (right - left) * 0.25, (top + bottom) / 2],
        [left + (right - left) * 0.75, (top + bottom) / 2],
        [(left + right) / 2, top + (bottom - top) * 0.25],
        [(left + right) / 2, top + (bottom - top) * 0.75],
      ];
      let coveredBy = null;
      for (const [x, y] of points) {
        const hit = topAt(el, x, y);
        if (hits(el, hit)) return { x, y };
        coveredBy = coveredBy || inRegion(hit) || "element";
      }
      return { error: "covered", coveredBy };
    },

    /** Focus an editable element and select its current contents, so typing replaces them. */
    focus(ref) {
      const found = lookup(ref);
      if (found.error) return found;
      const el = found.el;
      const tag = el.tagName;
      const textInput = tag === "INPUT" &&
        !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(el.type || "text");
      const editable = textInput || tag === "TEXTAREA" || el.isContentEditable;
      if (!editable) return { error: "not-editable" };
      if (el.disabled || el.readOnly) return { error: "disabled" };
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      el.focus();
      const active = el.getRootNode().activeElement || document.activeElement;
      if (active !== el && !el.contains(active)) return { error: "not-focusable" };
      if (textInput || tag === "TEXTAREA") {
        try { el.select(); } catch (e) { /* some input types do not support selection */ }
      } else {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return { ok: true };
    },

    /**
     * Choose an option of a <select> by value or by visible label. A failure returns only an error
     * code: option labels are page-written (some sit in untrusted optgroups or are hidden), so they
     * are never listed. value and label of the chosen option go to the trusted log only.
     */
    select(ref, value) {
      const found = lookup(ref);
      if (found.error) return found;
      const el = found.el;
      if (el.tagName !== "SELECT") return { error: "not-select" };
      if (el.disabled) return { error: "disabled" };
      const options = Array.from(el.options);
      const want = String(value);
      const norm = (s) => String(s).replace(/\s+/g, " ").trim();
      const opt = options.find((o) => o.value === want) ||
        options.find((o) => norm(o.label || o.text) === norm(want)) ||
        options.find((o) => norm(o.label || o.text).toLowerCase() === norm(want).toLowerCase());
      if (!opt) return { error: "no-option" };
      if (opt.disabled) return { error: "disabled" };
      el.value = opt.value;
      opt.selected = true;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, value: opt.value, label: norm(opt.label || opt.text) };
    },
  };

  Object.defineProperty(globalThis, "__blindersAgent", { value: Object.freeze(api) });
  return "ready";
})()`;
