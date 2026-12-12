/**
 * Is an element rendered? Non-rendered content is dropped everywhere (trusted parts and region text
 * alike), because hidden text is the classic way to smuggle instructions to an agent.
 *
 * Computed style comes from `ownerDocument.defaultView.getComputedStyle`. When there is no view (a
 * DOMParser document, a detached document), only inline style is consulted.
 *
 * getComputedStyle is cheap in browsers but costs ~50 µs per element in jsdom. So when every style
 * sheet is readable and there are few rules that could hide anything, we pre-filter: an element can
 * only be hidden by author CSS if it matches a rule that declares a hiding value, has a relevant
 * inline style, or inherits a hidden state (visibility, tiny font) from its parent. Only those
 * elements get a getComputedStyle call; the computed value (with the real cascade) decides.
 * Otherwise ("full" mode) every element gets one.
 */
import { safeMatches, splitSelectorList } from "./dom.js";

/** Inherited rendering state passed from parent to child. */
export interface VisState {
  /** visibility: hidden|collapse in effect (a descendant may turn it back on). */
  visHidden: boolean;
  /** font-size below legibility in effect (a descendant may set an absolute size). */
  fontZero: boolean;
  /** Always read computed style below this point (styled shadow trees). */
  forceStyle: boolean;
  /** Tree being walked: the Document, a ShadowRoot, or the top of a detached subtree. */
  scope: Node | null;
}

export const ROOT_VIS: VisState = { visHidden: false, fontZero: false, forceStyle: false, scope: null };

export interface StyleEnv {
  getStyle: ((el: Element) => CSSStyleDeclaration) | null;
  mode: "full" | "filtered" | "inline";
  /** Combined selector of rules that may hide something (filtered mode), or null for none. */
  suspicious: string | null;
  /** Elements matching `suspicious`, per tree (one querySelectorAll instead of matches() per element). */
  suspiciousSets: Map<Node, Set<Element>>;
}

export interface VisResult {
  /** Do not render this element or anything inside it. */
  drop: boolean;
  /** When dropped: whether it counts toward view.dropped (script/style and friends do not). */
  count: boolean;
  /** The element's own text nodes are not rendered (visibility hidden or tiny font). */
  textHidden: boolean;
  child: VisState;
}

/** Never rendered as content and not counted as dropped content: code and document metadata. */
const SILENT_TAGS = new Set([
  "script", "style", "head", "meta", "link", "base", "title", "param", "source", "track", "datalist", "noembed",
  "noframes", "colgroup", "col",
]);
/** Never rendered, counted as dropped content. */
const COUNTED_TAGS = new Set(["noscript", "template"]);

const MAX_SUSPICIOUS_SELECTORS = 400;

const INLINE_RELEVANT =
  /display|visibility|opacity|font|position|left|top|right|bottom|inset|indent|margin|width|height|overflow|transform|translate|scale|content-visibility/i;

const HIDE_PROPS = [
  "display", "visibility", "opacity", "content-visibility", "font-size", "font", "left", "top", "right", "bottom",
  "inset", "margin", "margin-left", "margin-top", "text-indent", "transform", "translate", "scale", "width",
  "height", "max-width", "max-height",
];

export function createStyleEnv(doc: Document): StyleEnv {
  const view = doc.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") {
    return { getStyle: null, mode: "inline", suspicious: null, suspiciousSets: new Map() };
  }
  const getStyle = (el: Element) => view.getComputedStyle(el);
  const selectors = collectSuspiciousSelectors(doc);
  if (selectors === null) return { getStyle, mode: "full", suspicious: null, suspiciousSets: new Map() };
  return { getStyle, mode: "filtered", suspicious: combineValid(doc, selectors), suspiciousSets: new Map() };
}

/** Style environment for a shadow tree that carries its own styles: always read computed style. */
export function shadowHasStyles(shadow: ShadowRoot): boolean {
  const s = shadow as ShadowRoot & { styleSheets?: StyleSheetList; adoptedStyleSheets?: ArrayLike<unknown> };
  if (s.styleSheets && s.styleSheets.length > 0) return true;
  if (s.adoptedStyleSheets && s.adoptedStyleSheets.length > 0) return true;
  try {
    return shadow.querySelector('style, link[rel~="stylesheet"]') !== null;
  } catch {
    return false;
  }
}

/** Decide whether `el` renders, given the parent's inherited state. */
export function checkElement(el: Element, tag: string, parent: VisState, env: StyleEnv): VisResult {
  if (SILENT_TAGS.has(tag)) return dropped(false, parent);
  if (COUNTED_TAGS.has(tag)) return dropped(true, parent);
  if (el.hasAttribute("hidden")) return dropped(true, parent);
  if (tag === "input" && (el.getAttribute("type") || "").trim().toLowerCase() === "hidden") return dropped(false, parent);
  if (tag === "dialog" && !el.hasAttribute("open")) return dropped(true, parent);

  const inline = el.getAttribute("style");
  const needsStyle =
    env.mode === "full" ||
    parent.visHidden ||
    parent.fontZero ||
    parent.forceStyle ||
    (inline !== null && INLINE_RELEVANT.test(inline)) ||
    matchesSuspicious(el, parent.scope, env);
  if (!needsStyle) return { drop: false, count: false, textHidden: false, child: parent };

  let style: CSSStyleDeclaration | null = null;
  if (env.getStyle) {
    try {
      style = env.getStyle(el);
    } catch {
      style = null;
    }
  }
  if (!style) style = (el as HTMLElement).style ?? null;
  const get = (prop: string): string => {
    if (!style) return "";
    try {
      return (style.getPropertyValue(prop) || "").trim().toLowerCase();
    } catch {
      return "";
    }
  };

  if (hidesSubtree(get)) return dropped(true, parent);

  const visibility = get("visibility");
  let visHidden = parent.visHidden;
  if (visibility === "hidden" || visibility === "collapse") visHidden = true;
  else if (visibility === "visible") visHidden = false;

  let fontSize = get("font-size");
  if (!fontSize) fontSize = fontSizeFromShorthand(get("font"));
  const fontZero = nextFontZero(fontSize, parent.fontZero);

  const child: VisState = { visHidden, fontZero, forceStyle: parent.forceStyle, scope: parent.scope };
  return { drop: false, count: false, textHidden: visHidden || fontZero, child };
}

/**
 * Does `el` match a possibly-hiding rule? Evaluated once per tree with querySelectorAll: per-element
 * matches() is slow in jsdom for selectors such as `body:has(.x) #topbar`.
 */
function matchesSuspicious(el: Element, scope: Node | null, env: StyleEnv): boolean {
  const selector = env.suspicious;
  if (selector === null) return false;
  if (!scope || scope === el) return safeMatches(el, selector);
  let set = env.suspiciousSets.get(scope);
  if (!set) {
    set = new Set();
    try {
      const found = (scope as Node & ParentNode).querySelectorAll(selector);
      for (let i = 0; i < found.length; i++) {
        const f = found[i];
        if (f) set.add(f);
      }
    } catch {
      return safeMatches(el, selector);
    }
    env.suspiciousSets.set(scope, set);
  }
  return set.has(el);
}

function dropped(count: boolean, parent: VisState): VisResult {
  return { drop: true, count, textHidden: true, child: parent };
}

function hidesSubtree(get: (prop: string) => string): boolean {
  if (get("display") === "none") return true;
  if (get("content-visibility") === "hidden") return true;
  const opacity = get("opacity");
  if (opacity && numeric(opacity) < 0.05) return true;

  const position = get("position");
  if (position === "absolute" || position === "fixed") {
    for (const side of ["left", "top", "right", "bottom"]) {
      const px = pxValue(get(side));
      if (px !== null && (px <= -1000 || px >= 10000)) return true;
    }
  }
  for (const prop of ["margin-left", "margin-top", "text-indent"]) {
    const px = pxValue(get(prop));
    if (px !== null && px <= -1000) return true;
  }
  const transform = get("transform");
  if (transform && transform !== "none" && transformHides(transform)) return true;
  const scale = get("scale");
  if (scale && /^0(\.0+)?(\s|$)/.test(scale)) return true;
  const translate = get("translate");
  if (translate && bigOffset(translate)) return true;

  const overflow = `${get("overflow")} ${get("overflow-x")} ${get("overflow-y")}`;
  if (/hidden|clip/.test(overflow)) {
    for (const prop of ["width", "height", "max-width", "max-height"]) {
      if (isZeroLength(get(prop))) return true;
    }
  }
  return false;
}

/** "0.5" -> 0.5, "40%" -> 0.4, otherwise NaN. */
function numeric(v: string): number {
  const n = parseFloat(v);
  if (Number.isNaN(n)) return NaN;
  return v.endsWith("%") ? n / 100 : n;
}

/** Pixel value of a length ("-9999px", "0"), null when not a plain pixel length. */
function pxValue(v: string): number | null {
  if (!v) return null;
  const m = /^(-?\d*\.?\d+)(px)?$/.exec(v);
  if (!m || !m[1]) return null;
  return parseFloat(m[1]);
}

function isZeroLength(v: string): boolean {
  return /^-?0*\.?0+([a-z%]+)?$/.test(v);
}

/** Large offsets in any common unit, in any value (also inside calc()). */
function bigOffset(v: string): boolean {
  const re = /(-?\d*\.?\d+)(px|pt|%|vw|vh|em|rem)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(v))) {
    const n = parseFloat(m[1] ?? "");
    const unit = m[2];
    if (unit === "px" || unit === "pt") {
      if (n <= -999 || n >= 9999) return true;
    } else if (unit === "em" || unit === "rem") {
      if (n <= -60 || n >= 600) return true;
    } else if (n <= -99) return true;
  }
  return false;
}

function transformHides(v: string): boolean {
  const matrix = /^matrix(3d)?\(([^)]*)\)/.exec(v);
  if (matrix) {
    const nums = (matrix[2] ?? "").split(",").map((s) => parseFloat(s));
    if (matrix[1]) {
      // matrix3d: scale on 0 and 5, translation on 12 and 13
      if (nums[0] === 0 && nums[5] === 0) return true;
      return (nums[12] ?? 0) <= -999 || (nums[13] ?? 0) <= -999;
    }
    if (nums[0] === 0 && nums[1] === 0 && nums[2] === 0 && nums[3] === 0) return true;
    return (nums[4] ?? 0) <= -999 || (nums[5] ?? 0) <= -999;
  }
  if (/scale[xyz3d]*\(\s*0+(\.0+)?\s*[,)]/.test(v)) return true;
  return bigOffset(v);
}

const FONT_KEYWORDS = new Set([
  "xx-small", "x-small", "small", "medium", "large", "x-large", "xx-large", "xxx-large", "larger", "math",
]);

/** Whether text is unreadably small after applying `v` on top of the parent's state. */
function nextFontZero(v: string, parentZero: boolean): boolean {
  if (!v || v === "inherit" || v === "unset" || v === "revert" || v === "revert-layer") return parentZero;
  if (v === "initial") return false;
  if (v === "smaller") return parentZero;
  if (FONT_KEYWORDS.has(v)) return false;
  const m = /^(-?\d*\.?\d+)([a-z%]*)$/.exec(v);
  if (!m) return parentZero;
  const n = parseFloat(m[1] ?? "");
  const unit = m[2] ?? "";
  if (n <= 0) return true;
  switch (unit) {
    case "em":
    case "ex":
    case "ch":
      return parentZero || n < 0.15;
    case "%":
      return parentZero || n < 15;
    case "rem":
      return n < 0.15;
    case "pt":
      return n < 1.5;
    case "vw":
    case "vh":
    case "vmin":
    case "vmax":
      return n < 0.2;
    case "px":
    case "":
      return n < 2;
    default:
      return false;
  }
}

/** The size in a `font` shorthand ("bold 12px/1.4 Arial" -> "12px", "0/0 a" -> "0"). */
function fontSizeFromShorthand(font: string): string {
  if (!font) return "";
  const m = /(?:^|\s)(\d*\.?\d+(?:px|pt|em|rem|%|ex|ch|vw|vh)?)(?=\s*\/|\s|$)/.exec(font);
  if (!m || !m[1]) return "";
  // Unitless numbers other than 0 are font weights, not sizes.
  if (/^\d*\.?\d+$/.test(m[1]) && parseFloat(m[1]) !== 0) return "";
  return m[1];
}

// ───────────────────────────── style sheet pre-filter ─────────────────────────────

/** Selectors of author rules that may hide an element, or null when the pre-filter cannot be trusted. */
function collectSuspiciousSelectors(doc: Document): string[] | null {
  const sheets: CSSStyleSheet[] = [];
  const list = doc.styleSheets;
  if (list) for (let i = 0; i < list.length; i++) sheets.push(list[i] as CSSStyleSheet);
  const adopted = (doc as Document & { adoptedStyleSheets?: ArrayLike<CSSStyleSheet> }).adoptedStyleSheets;
  if (adopted) for (let i = 0; i < adopted.length; i++) sheets.push(adopted[i] as CSSStyleSheet);

  const out: string[] = [];
  for (const sheet of sheets) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules; // throws for cross-origin sheets in browsers
    } catch {
      return null;
    }
    if (!rules) continue;
    if (!walkRules(rules, out, 0)) return null;
    if (out.length > MAX_SUSPICIOUS_SELECTORS) return null;
  }
  return out;
}

interface RuleLike {
  selectorText?: string;
  style?: CSSStyleDeclaration;
  cssRules?: CSSRuleList;
  styleSheet?: CSSStyleSheet | null;
}

function walkRules(rules: CSSRuleList, out: string[], depth: number): boolean {
  if (depth > 8) return false;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i] as unknown as RuleLike;
    if (!r) continue;
    if (r.styleSheet) {
      // @import
      let inner: CSSRuleList | undefined;
      try {
        inner = r.styleSheet.cssRules;
      } catch {
        return false;
      }
      if (inner && !walkRules(inner, out, depth + 1)) return false;
      continue;
    }
    if (typeof r.selectorText === "string" && r.style) {
      // CSS nesting: nested selectors are relative to this one; do not try to resolve them.
      if (r.cssRules && r.cssRules.length > 0) return false;
      if (declarationMayHide(r.style)) {
        for (const sel of splitSelectorList(r.selectorText)) {
          if (!PSEUDO_ELEMENT.test(sel)) out.push(sel);
        }
      }
      continue;
    }
    // @media, @supports, @layer, @container, @scope ... (conditions ignored: a superset is safe)
    if (r.cssRules && !walkRules(r.cssRules, out, depth + 1)) return false;
  }
  return true;
}

const PSEUDO_ELEMENT = /::|:(before|after|first-line|first-letter|placeholder|selection|marker|backdrop)\b/i;

function declarationMayHide(style: CSSStyleDeclaration): boolean {
  for (const prop of HIDE_PROPS) {
    let v = "";
    try {
      v = (style.getPropertyValue(prop) || "").trim().toLowerCase();
    } catch {
      v = "";
    }
    if (v && valueMayHide(prop, v)) return true;
  }
  return false;
}

function valueMayHide(prop: string, v: string): boolean {
  if (v.includes("var(") || v.includes("env(") || v.includes("attr(")) return true;
  switch (prop) {
    case "display":
      return /\bnone\b/.test(v);
    case "visibility":
      return v.includes("hidden") || v.includes("collapse");
    case "opacity":
      return numeric(v) < 0.05;
    case "content-visibility":
      return v.includes("hidden");
    case "font-size":
      // Relative sizes only matter under a tiny parent, and that state forces a style read anyway.
      return nextFontZero(v, false);
    case "font": {
      const size = fontSizeFromShorthand(v);
      return size !== "" && nextFontZero(size, false);
    }
    case "width":
    case "height":
    case "max-width":
    case "max-height":
      return isZeroLength(v);
    case "transform":
    case "translate":
      return v !== "none" && transformHides(v);
    case "scale":
      return /^0(\.0+)?(\s|$)/.test(v);
    default:
      return bigOffset(v);
  }
}

/** Join selectors into one list, dropping any the engine cannot parse. */
function combineValid(doc: Document, selectors: string[]): string | null {
  if (selectors.length === 0) return null;
  const probe = doc.documentElement;
  if (!probe) return null;
  const unique = Array.from(new Set(selectors));
  const combined = unique.join(", ");
  try {
    probe.matches(combined);
    return combined;
  } catch {
    const valid = unique.filter((sel) => {
      try {
        probe.matches(sel);
        return true;
      } catch {
        return false;
      }
    });
    return valid.length ? valid.join(", ") : null;
  }
}
