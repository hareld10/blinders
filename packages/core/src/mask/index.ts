/**
 * mask: DOM -> MaskResult. Finds untrusted regions (reviews, comments, posts, ads, frames, ...),
 * replaces each in the agent-safe view with a placeholder "[untrusted#7 review, 412 chars]" and
 * keeps its text in the hidden store for the reader.
 *
 * Runs anywhere a DOM does (page main world, extension / CDP isolated world, jsdom): the DOM is
 * reached only through the target's ownerDocument and ownerDocument.defaultView.
 *
 *   pass 1 (mark.ts)       rendering + region marking over the composed tree
 *   pass 2 (serialize.ts)  view.text, refs, region text and summaries
 */
import type { MaskOptions, MaskResult, MaskedView } from "../types.js";
import { collapse, shadowGetter } from "./dom.js";
import { readFrame } from "./frames.js";
import { markTree, type Counters } from "./mark.js";
import { Serializer } from "./serialize.js";
import { siteMatcherFor, titleUntrustedFor } from "./sites.js";
import { createStyleEnv } from "./visibility.js";

export interface MaskDomResult extends MaskResult {
  /** ref ("e12") -> element, for adapters that click/type. Not serializable. */
  elements: Map<string, Element>;
  /** region id ("untrusted#7") -> the element that was masked. Used by adapters and the bench. */
  regionElements: Map<string, Element>;
}

export { SITE_RULES, type SiteRule } from "./sites.js";

const MODES = new Set(["auto", "labeled", "all"]);

/** Mask a document or element. The result is serializable (structured-clone and JSON safe). */
export function mask(target: Document | Element, options: MaskOptions = {}): MaskResult {
  const { view, hidden } = maskDom(target, options);
  return { view, hidden };
}

/** Like mask(), plus maps from refs and region ids back to live elements. */
export function maskDom(target: Document | Element, options: MaskOptions = {}): MaskDomResult {
  if (!target || (target.nodeType !== 9 && target.nodeType !== 1)) {
    throw new TypeError("blinders.mask: target must be a Document or an Element");
  }
  const doc = target.nodeType === 9 ? (target as Document) : (target as Element).ownerDocument;
  const mode = options.untrusted ?? "auto";
  if (!MODES.has(mode)) throw new TypeError(`blinders.mask: unknown untrusted mode "${String(mode)}"`);
  const minChars = options.minRegionChars ?? 1;
  if (typeof minChars !== "number" || !Number.isFinite(minChars) || minChars < 0) {
    throw new TypeError("blinders.mask: minRegionChars must be a non-negative number");
  }
  if (options.untrustedTitle !== undefined && typeof options.untrustedTitle !== "boolean") {
    throw new TypeError("blinders.mask: untrustedTitle must be a boolean");
  }
  if (options.shadowRoot !== undefined && typeof options.shadowRoot !== "function") {
    throw new TypeError("blinders.mask: shadowRoot must be a function (el) => ShadowRoot | null");
  }
  const shadowOf = shadowGetter(options.shadowRoot);

  const root =
    options.root ?? (target.nodeType === 9 ? ((target as Document).body ?? (target as Document).documentElement) : (target as Element));
  const url = documentUrl(doc);
  const docTitle = collapse(doc.title || "");
  const dropped: Counters = { hiddenChars: 0, hiddenElements: 0 };

  const extra = root ? compileSelectors(options.extraSelectors, root, "extraSelectors") : { list: null, combined: null };
  const trusted = root ? compileSelectors(options.trustedSelectors, root, "trustedSelectors") : { list: null, combined: null };
  const marks = root
    ? markTree(
        root,
        {
          mode,
          extra: extra.list,
          extraCombined: extra.combined,
          trusted: trusted.combined,
          site: mode === "auto" ? siteMatcherFor(url) : null,
          dropped,
          shadowOf,
        },
        createStyleEnv(root.ownerDocument ?? doc),
      )
    : null;
  // Default: untrusted in "all" mode, on hosts whose title third parties write (Gmail), and wherever the
  // Gmail app rule matched (a saved or embedded Gmail page).
  const untrustedTitle =
    options.untrustedTitle ??
    (mode === "all" || titleUntrustedFor(url) || (marks !== null && Array.from(marks.regions.values()).some((d) => d.match.rule === "app:gmail")));
  // An untrusted title is region #1; it is then not copied into the other regions' context either.
  const contextTitle = untrustedTitle ? "" : docTitle;
  const serializer = new Serializer(
    marks ?? { status: new Map(), textHidden: new Set(), invisible: new Set(), regions: new Map(), maskedOptions: new Set() },
    {
      title: contextTitle,
      minChars,
      dropped,
      frameText: (frame) => readFrame(frame, doc, dropped, 1, shadowOf),
      shadowOf,
    },
  );
  const title = untrustedTitle ? serializer.titleRegion(docTitle, titleElement(doc)) : docTitle;
  if (!root) {
    const out = serializer.finishEmpty();
    const view: MaskedView = { url, title, text: "", regions: out.regions, refs: [], dropped };
    return { view, hidden: out.hidden, elements: new Map(), regionElements: out.regionElements };
  }
  const out = serializer.run(root);
  const view: MaskedView = { url, title, text: out.text, regions: out.regions, refs: out.refs, dropped };
  return { view, hidden: out.hidden, elements: out.elements, regionElements: out.regionElements };
}

function titleElement(doc: Document): Element | null {
  try {
    return doc.querySelector("title");
  } catch {
    return null;
  }
}

function documentUrl(doc: Document): string {
  try {
    return doc.URL || doc.location?.href || "";
  } catch {
    return "";
  }
}

function compileSelectors(
  list: string[] | undefined,
  probe: Element,
  name: string,
): { list: string[] | null; combined: string | null } {
  if (!list || list.length === 0) return { list: null, combined: null };
  if (!Array.isArray(list)) throw new TypeError(`blinders.mask: ${name} must be an array of CSS selectors`);
  const valid: string[] = [];
  for (const sel of list) {
    if (typeof sel !== "string" || !sel.trim()) continue;
    try {
      probe.matches(sel);
    } catch {
      throw new TypeError(`blinders.mask: invalid CSS selector in ${name}: ${sel}`);
    }
    valid.push(sel.trim());
  }
  if (valid.length === 0) return { list: null, combined: null };
  return { list: valid, combined: valid.join(", ") };
}
