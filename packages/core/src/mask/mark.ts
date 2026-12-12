/**
 * Pass 1: walk the composed tree once, decide for every element whether it renders, and find the
 * untrusted regions. The result is a status map that pass 2 (serialize.ts) follows.
 *
 * Outermost match wins and regions never nest. A structural match that the page names as a list
 * ("comment-list", "reviews", #comments) is split when its children show list evidence: each item
 * becomes its own region, and only direct children of that container that are its heading or chrome
 * (short, text only in native controls) stay trusted. Without list evidence it is one region.
 *
 * Fail closed: nothing written inside a matched element can make anything trusted. Below the
 * container's direct children, every element is either an item (a region) or a plain wrapper whose
 * own children are all items or plain wrappers. data-trusted, trustedSelectors, headings, forms,
 * links and landmarks inside a candidate never reduce masking.
 *
 * Budgets: regions cut from one piece of content (the sub-regions of one item; a slotted region and
 * the region that owns its host) share a budget unit; the serializer turns a unit with several regions
 * into one HiddenRegion.budgetKey.
 */
import type { RegionKind } from "../types.js";
import {
  assignedNodes,
  composedChildElements,
  composedChildNodes,
  collapse,
  hasDirectText,
  isElement,
  isText,
  safeMatches,
  tagName,
  type ShadowOf,
} from "./dom.js";
import {
  hasTrustedAttr,
  isPlainElement,
  looksLikeChrome,
  matchAdAttributes,
  matchAria,
  matchLabel,
  matchMicrodata,
  matchTokens,
  MAX_CHROME_CHARS,
  MAX_HEADING_CHARS,
  shownChars,
  userWrittenId,
  type RuleMatch,
} from "./rules.js";
import { matchApp, matchSite, type SiteMatcher } from "./sites.js";
import { checkElement, ROOT_VIS, shadowHasStyles, type StyleEnv, type VisState } from "./visibility.js";

/** Rendered, outside every region. */
export const TRUSTED = 1;
/** Rendered, inside a region. */
export const IN_REGION = 2;
/** Rendered, the root element of a region. */
export const REGION = 3;
/** Not rendered (root of a dropped subtree; its descendants are not in the map). */
export const DROPPED = 4;

export interface Counters {
  hiddenChars: number;
  hiddenElements: number;
}

export interface RegionDraft {
  el: Element;
  match: RuleMatch;
  /** The container whose regions are neighbors of each other. */
  container: Element | null;
  /**
   * Budget unit: regions with the same unit were cut from one piece of content and share one budget.
   * null = the region is its own unit.
   */
  unit: Element | null;
}

export interface Marks {
  /** Elements not in the map were never reached (not rendered, outside the root, unslotted). */
  status: Map<Element, number>;
  /** Rendered elements whose own text nodes are not (visibility hidden, unreadably small font). */
  textHidden: Set<Element>;
  /** Elements under visibility: hidden. They take up space but cannot be seen or clicked. */
  invisible: Set<Element>;
  regions: Map<Element, RegionDraft>;
  /** <option>s of trusted selects whose label must not be shown (marked untrusted, or hidden). */
  maskedOptions: Set<Element>;
}

export interface MarkConfig {
  /** "inside": the whole root is region text (a frame's document). */
  mode: "auto" | "labeled" | "all" | "inside";
  extra: string[] | null;
  extraCombined: string | null;
  trusted: string | null;
  site: SiteMatcher | null;
  dropped: Counters;
  shadowOf: ShadowOf;
}

type PlanEntry =
  | { type: "item"; match: RuleMatch; container: Element; unit: Element | null }
  | { type: "wrapper"; inner: Map<Element, PlanEntry> };

interface Plan {
  plan: Map<Element, PlanEntry>;
  /** The level holds separate items: list evidence (see planLevel). */
  evidence: boolean;
}

interface WalkState {
  vis: VisState;
  inRegion: boolean;
  trustedZone: boolean;
  /** The region being walked (null outside regions and in "inside" mode). */
  region: RegionDraft | null;
}

/** Wrappers a container plan may descend through to find the repeated items. */
const WRAPPER_TAGS = new Set(["div", "section", "ul", "ol", "li", "dl", "table", "tbody", "thead", "tfoot", "aside", "form", "article"]);
const NO_CHILDREN_TAGS = new Set(["iframe", "frame", "object", "embed", "video", "audio", "canvas", "select", "textarea"]);
/** Tags of list items: repeated siblings with these tags are list evidence even without classes. */
const LIST_ITEM_TAGS = new Set(["li", "tr", "article", "dt", "dd"]);
/**
 * List items Markdown lets a commenter write (lists, tables, definition lists; GFM task lists add a
 * class). Below a page-named level, repeated siblings with these tags are not list evidence: they may
 * be one comment's list.
 */
const MARKDOWN_ITEM_TAGS = new Set(["li", "tr", "dt", "dd"]);
/** Row groups of a page-named table are part of that table's own structure. */
const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"]);
const MAX_PLAN_DEPTH = 40;
/** Never items of a container: not rendered, or no text. */
const NON_ITEM_TAGS = new Set(["script", "style", "template", "link", "meta", "noscript", "br", "hr"]);
/** Class tokens that describe state, not identity; ignored in item signatures. */
const STATE_CLASSES = new Set([
  "odd", "even", "first", "last", "active", "selected", "open", "closed", "collapsed", "expanded", "hidden",
  "visible", "new", "highlighted", "focus", "focused", "hover", "current", "unread", "read", "clearfix",
]);

export function markTree(root: Element, config: MarkConfig, env: StyleEnv): Marks {
  const marker = new Marker(config, env);
  marker.start(root);
  return marker.marks;
}

class Marker {
  readonly marks: Marks = {
    status: new Map(),
    textHidden: new Set(),
    invisible: new Set(),
    regions: new Map(),
    maskedOptions: new Set(),
  };
  private readonly matchCache = new Map<Element, RuleMatch | null>();
  private readonly zoneMatchCache = new Map<Element, RuleMatch | null>();
  private readonly shadowOf: ShadowOf;
  /** Shadow hosts whose light DOM is user content (see noteSlot), with the region that made them so. */
  private readonly regionHosts = new Map<Element, RegionDraft>();
  /** <slot>s outside regions that render assigned (light DOM) nodes. */
  private readonly trustedSlots: Element[] = [];

  constructor(
    private readonly config: MarkConfig,
    private readonly env: StyleEnv,
  ) {
    this.shadowOf = config.shadowOf;
  }

  start(root: Element): void {
    const scope = typeof root.getRootNode === "function" ? root.getRootNode() : null;
    const vis: VisState = { ...ROOT_VIS, scope };
    const st: WalkState = { vis, inRegion: this.config.mode === "inside", trustedZone: false, region: null };
    if (this.config.mode === "all") {
      const label = matchLabel(root);
      const kind: RegionKind = label ? label.kind : "email";
      const match: RuleMatch = { kind, source: "all", rule: "all", level: "item" };
      this.visit(root, root.parentElement, st, { type: "item", match, container: root, unit: null });
    } else {
      this.visit(root, root.parentElement, st, undefined);
    }
    this.maskSlottedText();
  }

  private visit(el: Element, parent: Element | null, st: WalkState, plan: PlanEntry | undefined): void {
    const tag = tagName(el);
    const shadow = this.shadowOf(el);
    let parentVis = st.vis;
    if (shadow && !parentVis.forceStyle && shadowHasStyles(shadow)) parentVis = { ...parentVis, forceStyle: true };
    const v = checkElement(el, tag, parentVis, this.env);
    if (v.drop) {
      this.marks.status.set(el, DROPPED);
      if (v.count) this.countDropped(el, tag);
      return;
    }
    if (v.child.visHidden) this.marks.invisible.add(el);
    if (v.textHidden) {
      this.marks.textHidden.add(el);
      if (!st.vis.visHidden && !st.vis.fontZero) this.config.dropped.hiddenElements++;
    }
    const childVis: VisState = shadow ? { ...v.child, scope: shadow } : v.child;

    if (st.inRegion) {
      if (tag === "slot" && st.region) this.noteSlot(el, st.region);
      this.marks.status.set(el, IN_REGION);
      this.children(el, tag, { vis: childVis, inRegion: true, trustedZone: st.trustedZone, region: st.region }, undefined);
      return;
    }

    const zone = st.trustedZone || this.isTrustedZone(el);
    const next: WalkState = { vis: childVis, inRegion: false, trustedZone: zone, region: null };

    if (plan && plan.type === "wrapper") {
      this.marks.status.set(el, TRUSTED);
      this.children(el, tag, next, plan.inner);
      return;
    }
    // A trusted slot may render light-DOM nodes of a host found later to hold user content.
    if (tag === "slot" && assignedNodes(el).length > 0) this.trustedSlots.push(el);

    let match = this.match(el, tag, zone);
    let container = parent;
    let unit: Element | null = null;
    if (plan && plan.type === "item") {
      // An item's own rule names it, except under untrusted: "all", where the root is source "all".
      match = plan.match.source === "all" ? plan.match : (match ?? plan.match);
      container = plan.container;
      unit = plan.unit;
    }

    if (match) {
      // Only structural (class/id) containers are split, and only when the container itself shows
      // nothing of its own when trusted and its children show list evidence. Labels, microdata, ARIA,
      // site and app rules are never split.
      if (!plan && match.level === "container" && match.source === "rule" && isPlainElement(el, tag)) {
        // A strict container keeps nothing trusted at depth 0.
        const items = this.planLevel(el, el, match, 0, true, null, match.strict !== true);
        if (items && items.evidence) {
          this.marks.status.set(el, TRUSTED);
          this.children(el, tag, next, items.plan);
          return;
        }
      }
      const draft: RegionDraft = { el, match, container, unit };
      this.marks.status.set(el, REGION);
      this.marks.regions.set(el, draft);
      if (tag === "slot") this.noteSlot(el, draft);
      this.children(el, tag, { ...next, inRegion: true, region: draft }, undefined);
      return;
    }

    this.marks.status.set(el, TRUSTED);
    if (tag === "select") this.noteOptions(el);
    this.children(el, tag, next, undefined);
  }

  private children(el: Element, tag: string, st: WalkState, plan: Map<Element, PlanEntry> | undefined): void {
    // Frame content is read from contentDocument at serialization; fallback content of frames and
    // embedded media never renders; form controls render values, not their child nodes.
    if (NO_CHILDREN_TAGS.has(tag)) return;

    const shadow = this.shadowOf(el);
    if (shadow) this.countUnslotted(el, shadow);

    const closedDetails = tag === "details" && !el.hasAttribute("open");
    let summarySeen = false;
    const nodes = composedChildNodes(el, this.shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (closedDetails) {
        // Only the first <summary> of a closed <details> renders.
        if (isElement(n) && !summarySeen && tagName(n) === "summary") {
          summarySeen = true;
        } else {
          if (isElement(n)) {
            this.marks.status.set(n, DROPPED);
            this.countDropped(n, tagName(n));
          } else if (isText(n)) {
            this.config.dropped.hiddenChars += collapse(n.data).length;
          }
          continue;
        }
      }
      if (isElement(n)) this.visit(n, el, st, plan?.get(n));
    }
  }

  private countDropped(el: Element, tag: string): void {
    const counters = this.config.dropped;
    let text = "";
    if (tag === "template") {
      const content = (el as HTMLTemplateElement).content;
      text = content ? content.textContent || "" : "";
    } else {
      text = el.textContent || "";
    }
    counters.hiddenElements++;
    counters.hiddenChars += collapse(text).length;
  }

  /** Light DOM children of a shadow host that no slot renders. */
  private countUnslotted(host: Element, shadow: ShadowRoot): void {
    // Assigned nodes are collected from the slots themselves: assignedSlot is null for closed roots.
    const slotted = new Set<Node>();
    try {
      const slots = shadow.querySelectorAll("slot");
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i] as HTMLSlotElement | undefined;
        if (!s || typeof s.assignedNodes !== "function") continue;
        for (const n of s.assignedNodes()) slotted.add(n);
      }
    } catch {
      return;
    }
    const kids = host.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (!k || slotted.has(k)) continue;
      if (isElement(k)) {
        const t = tagName(k);
        if (t === "script" || t === "style" || t === "template") continue;
        this.countDropped(k, t);
      } else if (isText(k) && /\S/.test(k.data)) {
        this.config.dropped.hiddenChars += collapse(k.data).length;
      }
    }
  }

  // ───────────────────────────── slots ─────────────────────────────

  /**
   * A <slot> inside a region makes hosts region hosts: the host whose shadow tree holds the slot
   * (whether or not anything is assigned to it: an empty default slot still means the host's light DOM
   * is user content), and the parents of the nodes it renders (slot forwarding). User content may carry
   * slot="..." to render in another slot of the same host.
   */
  private noteSlot(slot: Element, draft: RegionDraft): void {
    let root: Node | null = null;
    try {
      root = typeof slot.getRootNode === "function" ? slot.getRootNode() : null;
    } catch {
      root = null;
    }
    const host = root && root.nodeType === 11 ? (root as ShadowRoot).host : null;
    if (host && !this.regionHosts.has(host)) this.regionHosts.set(host, draft);
    for (const n of assignedNodes(slot)) {
      const p = n.parentNode;
      if (p && isElement(p) && !this.regionHosts.has(p)) this.regionHosts.set(p, draft);
    }
  }

  /** Every trusted slot that renders light-DOM nodes of a region host becomes a region (until nothing changes). */
  private maskSlottedText(): void {
    let changed = this.regionHosts.size > 0;
    while (changed) {
      changed = false;
      for (const slot of this.trustedSlots) {
        if (this.marks.status.get(slot) !== TRUSTED) continue;
        let host: Element | null = null;
        for (const n of assignedNodes(slot)) {
          const p = n.parentNode;
          if (p && isElement(p) && this.regionHosts.has(p)) {
            host = p;
            break;
          }
        }
        if (!host) continue;
        const owner = this.regionHosts.get(host)!;
        const m = owner.match;
        // Cut from the same light DOM as the owning region: one budget.
        const draft: RegionDraft = {
          el: slot,
          match: { kind: m.kind, source: m.source, rule: "slotted", level: "item" },
          container: host,
          unit: owner.unit ?? owner.el,
        };
        this.marks.status.set(slot, REGION);
        this.marks.regions.set(slot, draft);
        this.absorb(slot, draft, 0);
        changed = true;
      }
    }
  }

  /** Re-mark the rendered subtree of a new region as region text (no nested regions). */
  private absorb(el: Element, draft: RegionDraft, depth: number): void {
    if (depth > 500) return;
    const nodes = composedChildNodes(el, this.shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || !isElement(n)) continue;
      const st = this.marks.status.get(n);
      if (st === undefined || st === DROPPED) continue;
      this.marks.status.set(n, IN_REGION);
      this.marks.regions.delete(n);
      if (tagName(n) === "slot") this.noteSlot(n, draft);
      this.absorb(n, draft, depth + 1);
    }
  }

  // ───────────────────────────── matching ─────────────────────────────

  /** Options of a trusted <select> that are marked untrusted (or sit in a marked optgroup), or hidden. */
  private noteOptions(select: Element): void {
    let opts: ArrayLike<Element>;
    try {
      opts = select.querySelectorAll("option");
    } catch {
      return;
    }
    for (let i = 0; i < opts.length; i++) {
      const o = opts[i];
      if (!o) continue;
      for (let p: Element | null = o; p && p !== select; p = p.parentElement) {
        if (p.hasAttribute("hidden") || this.match(p, tagName(p), false) !== null) {
          this.marks.maskedOptions.add(o);
          break;
        }
      }
    }
  }

  private isTrustedZone(el: Element): boolean {
    if (hasTrustedAttr(el)) return true;
    return this.config.trusted !== null && safeMatches(el, this.config.trusted);
  }

  /** The strongest rule that marks `el`, or null. Cached: container planning asks repeatedly. */
  private match(el: Element, tag: string, zone: boolean): RuleMatch | null {
    const cache = zone ? this.zoneMatchCache : this.matchCache;
    const hit = cache.get(el);
    if (hit !== undefined) return hit;
    const m = this.computeMatch(el, tag, zone);
    cache.set(el, m);
    return m;
  }

  private computeMatch(el: Element, tag: string, zone: boolean): RuleMatch | null {
    const label = matchLabel(el);
    if (label) return label;
    if (this.config.mode === "auto" && !zone) {
      const m =
        matchMicrodata(el) ??
        matchAria(el) ??
        (this.config.site ? matchSite(el, this.config.site) : null) ??
        matchApp(el) ??
        matchAdAttributes(el, tag) ??
        matchTokens(el, tag);
      if (m) return m;
    }
    if (tag === "iframe" || tag === "frame") return { kind: "frame", source: "frame", rule: tag, level: "item" };
    const extra = this.config.extra;
    if (extra && this.config.extraCombined && safeMatches(el, this.config.extraCombined)) {
      for (const sel of extra) {
        if (safeMatches(el, sel)) {
          return { kind: "user-content", source: "selector", rule: `selector:${sel}`, level: "item" };
        }
      }
    }
    return null;
  }

  // ───────────────────────────── container plans ─────────────────────────────

  /**
   * Plan a container split at `level`. Every child element becomes an item (a region) or a plain
   * wrapper that is planned the same way. Returns null when the level cannot be split (loose text
   * directly inside it).
   *
   * List evidence: children that are separate items. Repeated siblings that are articles, share a
   * class or a custom-element tag; item-rule matches (strong ones, or two or more class/id matches);
   * wrappers holding such items. At a page-named level (the container, a child container named like a
   * list, a list the site wrote (isSiteList), the row groups of a named table) repeated li, tr, dt and
   * dd count too; below one they never do: a commenter writes those in Markdown. A wrapper is looked
   * into only when it holds list evidence; otherwise it is one item. A container whose own level shows
   * no evidence is not split at all (one region): nothing in it can be told apart from one
   * attacker-written item.
   *
   * Exemptions, only at depth 0 of a page-named, not strict container that shows list evidence: its
   * only heading of a level before the first item, and chrome (looksLikeChrome) whose text all sits in
   * native controls, holds nothing item-like, and fits the caps (MAX_CONTROL_CHARS per control,
   * MAX_CHROME_CHARS for all chrome of the container). Evidence never comes from an exempt child.
   *
   * Budget units: at a page-named level each child is its own unit, and a wrapper child is the unit of
   * every region below it that is not itself a separate item (`unit`).
   *
   * `exempt` (depth 0 of a page-named container that is not strict): the heading and chrome above may
   * stay trusted.
   */
  private planLevel(
    level: Element,
    container: Element,
    match: RuleMatch,
    depth: number,
    named: boolean,
    unit: Element | null,
    exempt: boolean,
  ): Plan | null {
    if (hasDirectText(level, this.shadowOf)) return null;
    const kids = composedChildElements(level, this.shadowOf).filter((k) => !NON_ITEM_TAGS.has(tagName(k)));
    const levelTag = tagName(level);
    const listLevel = levelTag === "ul" || levelTag === "ol";

    const sigCount = new Map<string, number>();
    const headingCount = new Map<string, number>();
    for (const k of kids) {
      const sig = signature(k);
      sigCount.set(sig, (sigCount.get(sig) ?? 0) + 1);
      const kt = tagName(k);
      if (HEADING_TAG.test(kt)) headingCount.set(kt, (headingCount.get(kt) ?? 0) + 1);
    }

    interface Entry {
      el: Element;
      tag: string;
      own: RuleMatch | null;
      repeated: boolean;
      /** A separate item: list evidence. */
      item: boolean;
    }
    const entries: Entry[] = [];
    let tokenItems = 0;
    for (const k of kids) {
      const kt = tagName(k);
      // Trusted zones are not honored here: a data-trusted child of a candidate is still a candidate.
      const own = this.match(k, kt, false);
      const sig = signature(k);
      const repeated = (sigCount.get(sig) ?? 0) >= 2 || (listLevel && kt === "li");
      let item = false;
      if (repeated) {
        // Below a page-named level, li/tr/dt/dd are never evidence, with or without a class (GFM task
        // lists carry one). Other repeated siblings are when they share a class or a custom-element tag.
        if (MARKDOWN_ITEM_TAGS.has(kt)) item = named;
        else item = LIST_ITEM_TAGS.has(kt) || !sig.endsWith("|") || kt.includes("-");
      }
      if (own && own.level !== "container") {
        // Item-rule matches are evidence when strong (label, microdata, ARIA, site/app rule) or when
        // two or more children match. Ids a sanitizer prefixed as user-written ("user-content-fn-1",
        // GitHub-style footnotes and anchors) are masked but are never evidence.
        if (own.source !== "rule" || own.rule.startsWith("site:") || own.rule.startsWith("app:")) item = true;
        else if (!userWrittenId(k)) tokenItems++;
      }
      entries.push({ el: k, tag: kt, own, repeated, item });
    }
    if (tokenItems >= 2) {
      for (const e of entries) if (e.own && e.own.level !== "container" && e.own.source === "rule" && !userWrittenId(e.el)) e.item = true;
    }

    const plan = new Map<Element, PlanEntry>();
    for (const e of entries) {
      const { el: c, tag: ct, own } = e;
      if (!(own && own.level !== "container") && depth < MAX_PLAN_DEPTH && isPlainElement(c, ct)) {
        const namedChild =
          (own !== null && own.level === "container") || (named && levelTag === "table" && TABLE_SECTIONS.has(ct)) || isSiteList(c, ct);
        if (namedChild || (!e.repeated && !own && WRAPPER_TAGS.has(ct))) {
          const childUnit = namedChild ? null : named ? c : unit;
          const inner = this.planLevel(c, container, match, depth + 1, namedChild, childUnit, false);
          if (inner && inner.plan.size > 0 && inner.evidence) {
            plan.set(c, { type: "wrapper", inner: inner.plan });
            e.item = true;
            continue;
          }
        }
      }
      // A separate item (or any child of a page-named level) is its own unit; anything else is part of
      // the piece of content the enclosing unit stands for.
      const itemUnit = named || e.item ? null : unit;
      plan.set(c, { type: "item", match, container, unit: itemUnit });
    }
    const evidence = entries.some((e) => e.item);

    if (exempt && evidence) {
      let beforeItems = true;
      let chromeBudget = MAX_CHROME_CHARS;
      for (const e of entries) {
        if (!e.own && !e.repeated && !e.item) {
          if (HEADING_TAG.test(e.tag)) {
            if (beforeItems && (headingCount.get(e.tag) ?? 0) === 1) {
              const n = shownChars(e.el, this.shadowOf, true, this.isItem);
              if (n >= 0 && n <= MAX_HEADING_CHARS) {
                plan.delete(e.el);
                continue;
              }
            }
          } else if (looksLikeChrome(e.el, e.tag)) {
            const n = shownChars(e.el, this.shadowOf, false, this.isItem);
            if (n >= 0 && n <= chromeBudget) {
              chromeBudget -= n;
              plan.delete(e.el);
              continue;
            }
          }
        }
        beforeItems = false;
      }
    }
    return { plan, evidence };
  }

  /** Any rule marks it (chrome holding one is a candidate). */
  private readonly isItem = (el: Element, tag: string): boolean => this.match(el, tag, false) !== null;
}

const HEADING_TAG = /^h[1-6]$/;

/**
 * A list or table the site itself wrote: it carries an id, a role or an ARIA attribute, which Markdown
 * never puts on a list (GitHub's issue timeline is <ol id=... role="list">). Planned as a page-named
 * level: its rows are separate items.
 */
function isSiteList(el: Element, tag: string): boolean {
  if (tag !== "ul" && tag !== "ol" && tag !== "table" && tag !== "dl") return false;
  if (el.hasAttribute("role") || (el.hasAttribute("id") && !userWrittenId(el))) return true;
  const attrs = el.attributes;
  for (let i = 0; i < attrs.length; i++) if (attrs[i]?.name.startsWith("aria-")) return true;
  return false;
}

/** Tag plus identity classes: repeated siblings with the same signature are items of one list. */
function signature(el: Element): string {
  const cls = (el.getAttribute("class") || "")
    .split(/\s+/)
    .filter((c) => c && !/\d/.test(c) && !STATE_CLASSES.has(c.toLowerCase()) && !/^(is|has)-/.test(c))
    .sort();
  return `${tagName(el)}|${cls.join(".")}`;
}
