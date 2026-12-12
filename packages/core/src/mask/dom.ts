/**
 * Realm-neutral DOM helpers. Nothing here touches globals such as `window`, `document`, `Node` or
 * `Element`: masking runs in a page's main world, an extension or CDP isolated world and jsdom, and
 * `instanceof` checks fail across those realms. Everything is reached through the nodes themselves.
 */

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;

export function isElement(node: Node): node is Element {
  return node.nodeType === ELEMENT_NODE;
}

export function isText(node: Node): node is Text {
  return node.nodeType === TEXT_NODE;
}

/** Lower-case local name ("div", "svg", "my-widget"). */
export function tagName(el: Element): string {
  return (el.localName || el.nodeName || "").toLowerCase();
}

/** Collapse runs of whitespace to one space and trim. */
export function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** Returns an element's shadow root (open, or closed when the caller can read it), or null. */
export type ShadowOf = (el: Element) => ShadowRoot | null;

/** Default: open shadow roots only. */
export const openShadowRoot: ShadowOf = (el) => (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot ?? null;

/**
 * Wrap MaskOptions.shadowRoot: never throws, falls back to the open root, caches per element (the
 * walks ask several times per element and an extension getter crosses into the browser).
 */
export function shadowGetter(custom?: (el: Element) => ShadowRoot | null): ShadowOf {
  if (!custom) return openShadowRoot;
  const cache = new Map<Element, ShadowRoot | null>();
  return (el) => {
    const hit = cache.get(el);
    if (hit !== undefined) return hit;
    let root: ShadowRoot | null = null;
    try {
      const r = custom(el);
      root = r && typeof r === "object" && "childNodes" in r ? r : null;
    } catch {
      root = null;
    }
    if (!root) root = openShadowRoot(el);
    cache.set(el, root);
    return root;
  };
}

/**
 * Children in the composed (flat) tree. A host with a shadow root renders its shadow tree; a <slot>
 * renders its assigned nodes, or its own children (fallback content) when nothing is assigned.
 * Shadow roots the getter cannot see (closed, by default) are invisible: the light DOM is used.
 */
export function composedChildNodes(el: Element, shadowOf: ShadowOf): ArrayLike<Node> {
  const shadow = shadowOf(el);
  if (shadow) return shadow.childNodes;
  if (tagName(el) === "slot") {
    const assigned = assignedNodes(el);
    if (assigned.length > 0) return assigned;
  }
  return el.childNodes;
}

/** Nodes assigned to a <slot> (flattened through nested slots), or [] when none or not a slot. */
export function assignedNodes(slot: Element): Node[] {
  const s = slot as HTMLSlotElement;
  if (typeof s.assignedNodes !== "function") return [];
  try {
    return s.assignedNodes({ flatten: true });
  } catch {
    return [];
  }
}

/** Element children in the composed tree. */
export function composedChildElements(el: Element, shadowOf: ShadowOf): Element[] {
  const out: Element[] = [];
  const nodes = composedChildNodes(el, shadowOf);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n && isElement(n)) out.push(n);
  }
  return out;
}

/** True when the element has a direct (composed) text child with non-whitespace content. */
export function hasDirectText(el: Element, shadowOf: ShadowOf): boolean {
  const nodes = composedChildNodes(el, shadowOf);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n && isText(n) && /\S/.test(n.data)) return true;
  }
  return false;
}

/** Tags whose text never renders (code, metadata, inert templates). */
const UNRENDERED_TAGS = new Set(["script", "style", "template", "noscript", "meta", "link", "title"]);

/** Rendered-ish text of an element over the composed tree (no style checks; for size and emptiness tests). */
export function composedText(el: Element, shadowOf: ShadowOf, max = 100_000): string {
  let out = "";
  const walk = (e: Element, depth: number): void => {
    if (depth > 200 || out.length > max) return;
    const nodes = composedChildNodes(e, shadowOf);
    for (let i = 0; i < nodes.length && out.length <= max; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (isText(n)) out += n.data;
      else if (isElement(n) && !UNRENDERED_TAGS.has(tagName(n))) {
        out += " ";
        walk(n, depth + 1);
      }
    }
  };
  walk(el, 0);
  return collapse(out);
}

/** `el.matches(selector)` that never throws. */
export function safeMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

/** Split a selector list on top-level commas (not inside parentheses, brackets or strings). */
export function splitSelectorList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      out.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(list.slice(start).trim());
  return out.filter(Boolean);
}

/** Elements whose text never renders as such (form controls hold values, not text). */
export const LEAF_CONTROL_TAGS = new Set(["input", "select", "textarea"]);

export const HEADING_TAGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

/** Heading level for h1..h6 and role="heading" (aria-level, default 2), else 0. */
export function headingLevel(el: Element, tag: string): number {
  const level = HEADING_TAGS[tag];
  if (level) return level;
  if ((el.getAttribute("role") || "").trim().toLowerCase() === "heading") {
    const n = parseInt(el.getAttribute("aria-level") || "", 10);
    return n >= 1 && n <= 6 ? n : 2;
  }
  return 0;
}

/** Tags laid out as blocks by default. Used for line breaks; computed display is not consulted. */
export const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "body", "caption", "center", "dd", "details", "dialog", "dir",
  "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "frameset", "h1", "h2", "h3", "h4",
  "h5", "h6", "header", "hgroup", "hr", "html", "legend", "li", "main", "menu", "nav", "noscript", "ol", "p",
  "pre", "search", "section", "summary", "table", "tbody", "tfoot", "thead", "tr", "ul",
]);

/** Inline tags: a region on one of these is serialized inline rather than on its own line. */
export const INLINE_TAGS = new Set([
  "a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn", "em", "font", "i", "kbd", "label", "mark",
  "q", "s", "samp", "slot", "small", "span", "strong", "sub", "sup", "time", "u", "var",
]);
