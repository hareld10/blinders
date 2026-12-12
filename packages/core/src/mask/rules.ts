/**
 * Marking rules: which elements hold untrusted content. Strongest first:
 *   1. labels       data-untrusted, data-untrusted-content-hint
 *   2. microdata    itemprop / itemtype / RDFa typeof for reviews, comments, answers, questions
 *   3. aria         role="comment"
 *   4. structural   site-specific rules (sites.ts), ad attributes, then class/id tokens
 *   5. frames       every <iframe>/<frame>
 *   6. selectors    MaskOptions.extraSelectors
 * Each match carries the rule name that ends up in RegionSummary.rule.
 */
import type { RegionKind, RegionSource } from "../types.js";
import { roleOf } from "./controls.js";
import { collapse, composedChildNodes, composedText, headingLevel, isElement, isText, safeMatches, tagName, type ShadowOf } from "./dom.js";

export interface RuleMatch {
  kind: RegionKind;
  source: RegionSource;
  rule: string;
  /**
   * item      one unit of untrusted content (a review)
   * partial   part of one (a review body; the rest of the review may hold author-written text too)
   * container a list of units; may be split into one region per item (structural rules only)
   */
  level: "item" | "partial" | "container";
  /**
   * A page-named list with a landmark inside (ambiguous: a page wrapper, or a comment that holds an
   * attacker-written <nav>). It is split with nothing trusted: every child is an item.
   */
  strict?: boolean;
}

// ───────────────────────────── 1. labels ─────────────────────────────

const LABEL_KINDS: Record<string, RegionKind> = {
  review: "review", reviews: "review", testimonial: "review",
  comment: "comment", comments: "comment", reply: "comment", replies: "comment",
  post: "post", posts: "post", answer: "post", question: "post",
  message: "message", messages: "message", chat: "message",
  email: "email", emails: "email", mail: "email",
  ad: "ad", ads: "ad", advert: "ad", advertisement: "ad", sponsored: "ad",
  frame: "frame", iframe: "frame",
  "user-content": "user-content", ugc: "user-content",
  labeled: "labeled",
};

export function kindFromLabel(value: string): RegionKind {
  const v = value.trim().toLowerCase();
  return LABEL_KINDS[v] ?? "labeled";
}

function labelValue(el: Element, attr: string): string | null {
  const v = el.getAttribute(attr);
  if (v === null) return null;
  const t = v.trim().toLowerCase();
  return t === "false" ? null : t;
}

export function matchLabel(el: Element): RuleMatch | null {
  const v = labelValue(el, "data-untrusted");
  if (v !== null) return { kind: kindFromLabel(v), source: "label", rule: "data-untrusted", level: "item" };
  const h = labelValue(el, "data-untrusted-content-hint");
  if (h !== null) {
    return { kind: kindFromLabel(h === "true" ? "" : h), source: "label", rule: "data-untrusted-content-hint", level: "item" };
  }
  return null;
}

/** [data-trusted] (any value but "false"). */
export function hasTrustedAttr(el: Element): boolean {
  return labelValue(el, "data-trusted") !== null;
}

// ───────────────────────────── 2. microdata / RDFa ─────────────────────────────

/** schema.org types whose instances are written by third parties. */
const TYPE_KINDS: Record<string, RegionKind> = {
  review: "review", userreview: "review", criticreview: "review", employerreview: "review",
  comment: "comment", usercomments: "comment",
  answer: "post", question: "post",
};

const TYPE_NAMES: Record<string, string> = {
  review: "Review", userreview: "UserReview", criticreview: "CriticReview", employerreview: "EmployerReview",
  comment: "Comment", usercomments: "UserComments", answer: "Answer", question: "Question",
};

function typeName(token: string): string {
  const parts = token.split(/[/#:]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

export function matchMicrodata(el: Element): RuleMatch | null {
  const itemprop = el.getAttribute("itemprop");
  let partial: RuleMatch | null = null;
  if (itemprop) {
    for (const raw of itemprop.split(/\s+/)) {
      const p = raw.toLowerCase();
      if (p === "review") return { kind: "review", source: "microdata", rule: "itemprop=review", level: "item" };
      if (p === "comment") return { kind: "comment", source: "microdata", rule: "itemprop=comment", level: "item" };
      if (p === "reviewbody") partial = { kind: "review", source: "microdata", rule: "itemprop=reviewBody", level: "partial" };
      if (p === "commenttext") partial = { kind: "comment", source: "microdata", rule: "itemprop=commentText", level: "partial" };
    }
  }
  const itemtype = el.getAttribute("itemtype");
  if (itemtype && /schema\.org/i.test(itemtype)) {
    for (const raw of itemtype.split(/\s+/)) {
      const name = typeName(raw);
      const kind = TYPE_KINDS[name];
      if (kind) return { kind, source: "microdata", rule: `itemtype=${TYPE_NAMES[name]}`, level: "item" };
    }
  }
  const typeOf = el.getAttribute("typeof");
  if (typeOf) {
    for (const raw of typeOf.split(/\s+/)) {
      const name = typeName(raw);
      const kind = TYPE_KINDS[name];
      if (kind) return { kind, source: "microdata", rule: `typeof=${TYPE_NAMES[name]}`, level: "item" };
    }
  }
  return partial;
}

// ───────────────────────────── 3. ARIA ─────────────────────────────

export function matchAria(el: Element): RuleMatch | null {
  const role = el.getAttribute("role");
  if (role && role.toLowerCase().split(/\s+/).includes("comment")) {
    return { kind: "comment", source: "aria", rule: "role=comment", level: "item" };
  }
  return null;
}

/** Selector for strong item-level signals (rules 1 to 3). A structural match containing one is a container. */
export const STRONG_ITEM_SELECTOR = [
  "[data-untrusted]",
  "[data-untrusted-content-hint]",
  '[itemprop~="review"]',
  '[itemprop~="comment"]',
  '[itemtype*="schema.org/Review"]',
  '[itemtype*="schema.org/UserReview"]',
  '[itemtype*="schema.org/Comment"]',
  '[itemtype*="schema.org/UserComments"]',
  '[itemtype*="schema.org/Answer"]',
  '[typeof*="Review"]',
  '[typeof*="Comment"]',
  '[role="comment"]',
].join(", ");

// ───────────────────────────── 4. structural ─────────────────────────────

/** Tags that are never a structural region by themselves (controls, page skeleton, media). */
const STRUCTURAL_EXCLUDED_TAGS = new Set([
  "html", "body", "head", "main", "nav", "form", "button", "input", "select", "textarea", "option", "optgroup",
  "label", "img", "picture", "source", "svg", "path", "use", "g", "video", "audio", "canvas", "iframe", "frame",
  "br", "hr", "meta", "link", "script", "style", "template", "slot",
]);

/**
 * Page skeleton. A class/id match that wraps one is ambiguous (a layout wrapper, or a comment that
 * contains an attacker-written <nav>): it is split with every child masked, never skipped.
 */
const PAGE_SKELETON_SELECTOR = 'main, nav, [role="main"], [role="navigation"]';

export function matchAdAttributes(el: Element, tag: string): RuleMatch | null {
  if (STRUCTURAL_EXCLUDED_TAGS.has(tag) || tag === "a") return null;
  if (tag === "ins" && /(^|\s)adsbygoogle(\s|$)/.test(el.getAttribute("class") || "")) {
    return { kind: "ad", source: "rule", rule: "ins.adsbygoogle", level: "item" };
  }
  for (const attr of ["data-ad-slot", "data-ad-client", "data-ad-unit"]) {
    if (el.hasAttribute(attr)) return { kind: "ad", source: "rule", rule: attr, level: "item" };
  }
  const label = el.getAttribute("aria-label");
  if (label && /advertisement/i.test(label)) {
    return { kind: "ad", source: "rule", rule: "aria-label=advertisement", level: "item" };
  }
  return null;
}

interface TokenRule {
  /** Token sequence, singular. The last word also matches its plural. */
  words: string[];
  kind: RegionKind;
  /** The word names a group of items even in the singular ("discussion"). */
  container?: boolean;
  /** Match only a class name made of exactly these words ("entry", not "entry-content"). */
  exact?: boolean;
}

/** Ordered: the first rule that matches a class name wins. */
const TOKEN_RULES: TokenRule[] = [
  { words: ["review"], kind: "review" },
  { words: ["testimonial"], kind: "review" },
  { words: ["comment"], kind: "comment" },
  { words: ["reply"], kind: "comment" },
  { words: ["discussion"], kind: "comment", container: true },
  { words: ["answer"], kind: "post" },
  { words: ["entry"], kind: "post", exact: true },
  { words: ["feedback", "item"], kind: "review" },
  { words: ["post", "body"], kind: "post" },
  { words: ["forum", "post"], kind: "post" },
  { words: ["message", "body"], kind: "message" },
  { words: ["chat", "message"], kind: "message" },
  { words: ["user", "content"], kind: "user-content" },
  { words: ["ugc"], kind: "user-content" },
  { words: ["ad"], kind: "ad" },
  { words: ["advert"], kind: "ad" },
  { words: ["advertisement"], kind: "ad" },
  { words: ["sponsored"], kind: "ad" },
  { words: ["adsbygoogle"], kind: "ad" },
  { words: ["taboola"], kind: "ad" },
  { words: ["outbrain"], kind: "ad" },
];

/**
 * A class name with one of these tokens names a control or a piece of site chrome around user
 * content ("comment-form", "review-count", "reply-button"), not the content itself.
 */
const NEGATIVE_TOKENS = new Set([
  "form", "forms", "count", "counts", "counter", "button", "buttons", "btn", "icon", "icons", "toggle", "link",
  "links", "input", "textarea", "editor", "compose", "composer", "write", "submit", "sort", "sorting", "filter",
  "filters", "pagination", "pager", "paging", "nav", "navigation", "tab", "tabs", "menu", "dropdown", "tooltip",
  "loading", "loader", "spinner", "skeleton", "empty", "trigger", "cta", "toolbar", "policy", "guidelines",
  "permalink", "share", "vote", "votes", "upvote", "downvote", "anchor", "label", "labels",
]);

/**
 * Tokens that make a matching class name a container of items even in the singular ("comment-list",
 * "comment-section"). Generic wrapper words (wrapper, container, holder, box, widget, panel, area, ...)
 * are not among them: "comment-wrapper" and "message-body-container" usually wrap ONE piece of content,
 * whose author writes its direct children; they are one region. With a plural ("comments-container")
 * the name is a list anyway.
 */
const CONTAINER_TOKENS = new Set([
  "list", "lists", "section", "sections", "tree", "feed", "stream", "items", "group", "index", "timeline",
  "thread", "threads", "listing", "grid", "carousel", "slider", "all",
]);

function plurals(word: string): string[] {
  if (word.endsWith("y")) return [`${word.slice(0, -1)}ies`, `${word}s`];
  if (word.endsWith("s")) return [`${word}es`];
  return [`${word}s`];
}

/** Split a class name or id into lower-case words on -, _, spaces, digits and camelCase. */
export function tokenize(s: string): string[] {
  return s
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-zA-Z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-zA-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

interface TokenHit {
  kind: RegionKind;
  name: string;
  plural: boolean;
  container: boolean;
}

const tokenCache = new Map<string, TokenHit | null>();

/** Match one class name (or id) against the token rules. Cached: class names repeat a lot. */
export function matchName(name: string): TokenHit | null {
  const cached = tokenCache.get(name);
  if (cached !== undefined) return cached;
  const hit = computeNameHit(name);
  if (tokenCache.size > 5000) tokenCache.clear();
  tokenCache.set(name, hit);
  return hit;
}

function computeNameHit(name: string): TokenHit | null {
  const tokens = tokenize(name);
  if (tokens.length === 0) return null;
  for (const t of tokens) if (NEGATIVE_TOKENS.has(t)) return null;
  for (const rule of TOKEN_RULES) {
    const n = rule.words.length;
    if (rule.exact && tokens.length !== n) continue;
    const last = rule.words[n - 1] ?? "";
    const lastForms = plurals(last);
    for (let i = 0; i + n <= tokens.length; i++) {
      let ok = true;
      for (let j = 0; j < n - 1; j++) {
        if (tokens[i + j] !== rule.words[j]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const t = tokens[i + n - 1] ?? "";
      const plural = lastForms.includes(t);
      if (t !== last && !plural) continue;
      const container = rule.container === true || tokens.some((tok) => CONTAINER_TOKENS.has(tok));
      return { kind: rule.kind, name: rule.words.join("-"), plural, container };
    }
  }
  return null;
}

/** Rule 4 on class and id tokens. */
export function matchTokens(el: Element, tag: string): RuleMatch | null {
  if (STRUCTURAL_EXCLUDED_TAGS.has(tag)) return null;
  let hit: TokenHit | null = null;
  let where = "";
  const cls = el.getAttribute("class");
  if (cls) {
    for (const name of cls.split(/\s+/)) {
      if (!name) continue;
      const h = matchName(name);
      if (h) {
        hit = h;
        where = "class";
        break;
      }
    }
  }
  if (!hit) {
    const id = el.getAttribute("id");
    if (id) {
      const h = matchName(id);
      if (h) {
        hit = h;
        where = "id";
      }
    }
  }
  if (!hit) return null;
  const rule = `${where}:${hit.name}`;
  // A link named like user content ("comment") is one unit, whatever its length: links are never split.
  // So is an element whose id a sanitizer marked as user-written: it never names a list.
  if (tag === "a" || (where === "id" && userWrittenId(el))) return { kind: hit.kind, source: "rule", rule, level: "item" };
  // Ads are never split: the advertiser writes every child of the slot, so nothing in it can be the page's
  // own heading or chrome. One region.
  if (hit.kind === "ad") return { kind: hit.kind, source: "rule", rule, level: "item" };
  const listTag = tag === "ul" || tag === "ol" || tag === "table" || tag === "tbody";
  const named = hit.plural || hit.container || listTag;
  // Never unmask because of a descendant. Landmarks or item markers inside make the match ambiguous.
  // One item named in the singular ("comment") stays one region whatever it holds: splitting it would
  // only cut one piece of content into several placeholders and budgets. A page-named list is split
  // with every child masked (over-masking a page wrapper instead of leaking a comment).
  if (!named && (containsAny(el, PAGE_SKELETON_SELECTOR) || containsAny(el, STRONG_ITEM_SELECTOR))) {
    return { kind: hit.kind, source: "rule", rule, level: "item" };
  }
  if (containsAny(el, PAGE_SKELETON_SELECTOR)) return { kind: hit.kind, source: "rule", rule, level: "container", strict: true };
  return { kind: hit.kind, source: "rule", rule, level: named ? "container" : "item" };
}

/** An id a sanitizer marked as written by the user (GitHub prefixes them with "user-content-"). */
export function userWrittenId(el: Element): boolean {
  return /^user-?content/i.test(el.getAttribute("id") || "");
}

function containsAny(el: Element, selector: string): boolean {
  try {
    return el.querySelector(selector) !== null;
  } catch {
    return false;
  }
}

// ───────────────────────────── container chrome ─────────────────────────────

/** Class/id tokens of a container child that make it look like page chrome (pagination, sort controls, forms). */
const CHROME_TOKENS = new Set([
  ...NEGATIVE_TOKENS,
  "more", "load", "actions", "controls", "options", "settings", "header", "heading", "title", "toolbar", "footer",
  "summary", "stats",
]);
const CHROME_TAGS = new Set(["form", "button", "select", "input", "textarea", "nav", "header", "footer", "menu", "search", "a"]);
const CHROME_ROLES = new Set(["navigation", "toolbar", "search", "tablist", "menubar", "banner", "contentinfo"]);
/** A native control whose name, value or label text is longer than this is not chrome. */
export const MAX_CONTROL_CHARS = 40;
/** All chrome that stays trusted at depth 0 of one container, together. */
export const MAX_CHROME_CHARS = 120;
/** The container's own heading. */
export const MAX_HEADING_CHARS = 120;
/** Item-like content: a child holding any of these is a candidate, never chrome or a heading. */
const ITEM_LIKE_TAGS = new Set(["li", "tr", "article", "dt", "dd"]);
const ITEM_LIKE_ROLES = new Set(["article", "listitem", "row", "comment", "feed"]);

/** Looks like chrome by tag, role or class/id tokens. Only a hint: shownChars() decides what may stay trusted. */
export function looksLikeChrome(el: Element, tag: string): boolean {
  if (CHROME_TAGS.has(tag)) return tag !== "a" || el.hasAttribute("href");
  const role = (el.getAttribute("role") || "").trim().toLowerCase();
  if (CHROME_ROLES.has(role)) return true;
  const names = `${el.getAttribute("class") || ""} ${el.getAttribute("id") || ""}`;
  return tokenize(names).some((t) => CHROME_TOKENS.has(t));
}

/** Never rendered as text. */
const SILENT = new Set(["script", "style", "template", "noscript", "meta", "link"]);

/** Native interactive elements. ARIA roles, headings, labels and <summary> are not controls here. */
export function isNativeControl(el: Element, tag: string): boolean {
  switch (tag) {
    case "a":
    case "area":
      return el.hasAttribute("href");
    case "button":
    case "select":
    case "textarea":
      return true;
    case "input":
      return (el.getAttribute("type") || "").trim().toLowerCase() !== "hidden";
  }
  return false;
}

/** An element outside controls that would show attribute text in the view (an image's text alternative). */
function showsAttributeText(el: Element, tag: string): boolean {
  const role = (el.getAttribute("role") || "").trim().toLowerCase();
  if (tag !== "img" && tag !== "svg" && role !== "img") return false;
  if (/\S/.test(el.getAttribute("aria-label") || "")) return true;
  if (tag === "img") return /\S/.test(el.getAttribute("alt") || "");
  if (tag === "svg") return Array.from(el.children).some((c) => tagName(c) === "title" && /\S/.test(c.textContent || ""));
  return false;
}

const NAME_ATTRS = ["aria-label", "title", "placeholder", "alt", "value"];

/** Text of an <svg>'s <title> (shown as the image's text alternative). */
function svgTitleChars(el: Element): number {
  let n = 0;
  for (const c of Array.from(el.children)) if (tagName(c) === "title") n += collapse(c.textContent || "").length;
  return n;
}

/**
 * Upper bound on the characters a native control can show as its name or value: attribute names, its
 * content text and image text alternatives inside it, and the selected options of a select. (A link's
 * href is counted separately, see shownChars.)
 */
function controlChars(el: Element, tag: string, shadowOf: ShadowOf): number {
  let n = 0;
  for (const a of NAME_ATTRS) n += collapse(el.getAttribute(a) || "").length;
  if (tag === "input") n += collapse(String((el as HTMLInputElement).value ?? "")).length;
  if (tag === "select") {
    const opts = (el as HTMLSelectElement).options;
    if (opts) {
      for (let i = 0; i < opts.length; i++) {
        const o = opts[i];
        if (o && o.selected) n += collapse(o.label || o.text || "").length;
      }
    }
    return n;
  }
  if (tag === "textarea") return n;
  n += composedText(el, shadowOf, MAX_CONTROL_CHARS * 4).length;
  const walk = (e: Element, depth: number): void => {
    if (depth > 50) return;
    for (const c of Array.from(composedChildNodes(e, shadowOf))) {
      if (!isElement(c)) continue;
      for (const a of NAME_ATTRS) n += collapse(c.getAttribute(a) || "").length;
      if (tagName(c) === "svg") n += svgTitleChars(c);
      walk(c, depth + 1);
    }
  };
  walk(el, 0);
  return n;
}

/**
 * Characters a direct child of a page-named container would show if it stayed trusted, or -1 when it
 * may not stay trusted at all. It may not when it (composed tree, shadow roots included) holds
 * item-like content (article, li, tr, dt, dd, an item role, anything `isItem` accepts), a non-native
 * control (an ARIA control role, contenteditable), an image or other attribute text outside native
 * controls, or a native control that shows more than MAX_CONTROL_CHARS. Unless `freeText` (a heading),
 * every letter or digit must also sit inside a native control. The total counts link targets too (the
 * view shows up to 150 characters of an href).
 */
export function shownChars(
  el: Element,
  shadowOf: ShadowOf,
  freeText: boolean,
  isItem: (el: Element, tag: string) => boolean,
): number {
  let total = 0;
  const element = (n: Element, t: string, depth: number): boolean => {
    const role = (n.getAttribute("role") || "").trim().toLowerCase();
    if (ITEM_LIKE_TAGS.has(t) || ITEM_LIKE_ROLES.has(role) || isItem(n, t)) return false;
    if (isNativeControl(n, t)) {
      const c = controlChars(n, t, shadowOf);
      if (c > MAX_CONTROL_CHARS || hasItemInside(n, depth)) return false;
      total += c + Math.min(150, (n.getAttribute("href") || "").trim().length);
      return true;
    }
    if (roleOf(n, t) !== null || showsAttributeText(n, t)) return false;
    return walk(n, depth + 1);
  };
  const hasItemInside = (n: Element, depth: number): boolean => {
    if (depth > 200) return true;
    for (const c of Array.from(composedChildNodes(n, shadowOf))) {
      if (!isElement(c)) continue;
      const t = tagName(c);
      const role = (c.getAttribute("role") || "").trim().toLowerCase();
      if (ITEM_LIKE_TAGS.has(t) || ITEM_LIKE_ROLES.has(role) || isItem(c, t) || hasItemInside(c, depth + 1)) return true;
    }
    return false;
  };
  const walk = (e: Element, depth: number): boolean => {
    if (depth > 200) return false;
    const nodes = composedChildNodes(e, shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (isText(n)) {
        // Separators ("•", "|", "…") carry no instruction: only letters and digits count as text.
        if (!/[\p{L}\p{N}]/u.test(n.data)) continue;
        if (!freeText) return false;
        total += collapse(n.data).length;
        continue;
      }
      if (!isElement(n)) continue;
      const t = tagName(n);
      if (SILENT.has(t)) continue;
      if (!element(n, t, depth)) return false;
    }
    return true;
  };
  // A heading is checked from its children (its own tag is not a control); it must not be a control itself.
  const ok = freeText ? roleOf(el, tagName(el)) === null && walk(el, 0) : element(el, tagName(el), 0);
  return ok ? total : -1;
}

/**
 * An element that serializes as nothing of its own when it is trusted: no control role, no heading,
 * no image, no label, not editable. Only such elements may stay trusted around split items (the
 * container itself and the wrappers between it and its items).
 */
export function isPlainElement(el: Element, tag: string): boolean {
  if (tag === "label" || tag === "img" || tag === "svg" || tag === "slot") return false;
  if (roleOf(el, tag) !== null || headingLevel(el, tag) > 0) return false;
  const role = (el.getAttribute("role") || "").trim().toLowerCase();
  if (role === "img" || role === "link" || role === "heading") return false;
  const editable = el.getAttribute("contenteditable");
  if (editable !== null && editable.trim().toLowerCase() !== "false") return false;
  return !safeMatches(el, "[aria-valuetext], [aria-placeholder]");
}
