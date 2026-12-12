/**
 * Pass 2: serialize the marked tree.
 *
 *   view.text   trusted text with headings ("## "), list items ("- "), table rows ("a | b"), control
 *               tokens ("[button e12 "Add to cart"]") and one placeholder per region
 *               ("[untrusted#7 review, 412 chars]")
 *   hidden      region text (plain, same whitespace rules), with trusted context, and a shared
 *               budgetKey for regions cut from one piece of content (one budget unit, see mark.ts)
 *
 * Invariant: text reaches view.text, refs or a RegionSummary only from elements whose status is
 * TRUSTED. Names that point elsewhere (aria-labelledby, <label for>) are followed only to TRUSTED
 * elements, and walks stop at REGION and DROPPED elements.
 */
import type { ElementRef, HiddenRegion, RegionSummary } from "../types.js";
import {
  BLOCK_TAGS,
  INLINE_TAGS,
  collapse,
  composedChildNodes,
  headingLevel,
  isElement,
  isText,
  tagName,
  type ShadowOf,
} from "./dom.js";
import {
  inputValue,
  isChecked,
  isDisabled,
  isLabelable,
  isLeafControl,
  isSelected,
  rangeValue,
  roleOf,
  selectValue,
} from "./controls.js";
import { IN_REGION, REGION, TRUSTED, type Counters, type Marks } from "./mark.js";
import { Writer } from "./writer.js";

/** RegionSummary.neighbors lists at most this many regions on each side. */
export const MAX_NEIGHBORS_PER_SIDE = 8;

const MAX_NAME = 150;
/** Values of trusted controls are clipped: a field can hold text the page copied from elsewhere. */
export const MAX_VALUE = 64;
const MAX_HREF = 150;

export interface FrameText {
  text: string;
  controls: number;
}

export interface SerializeOptions {
  /** Trusted document title for HiddenRegion.context ("" when the title is untrusted or unknown). */
  title: string;
  minChars: number;
  dropped: Counters;
  /** Text of a same-origin frame's document ("" when unreadable). */
  frameText: (frame: Element) => FrameText;
  shadowOf: ShadowOf;
}

export interface SerializeOutput {
  text: string;
  regions: RegionSummary[];
  hidden: Record<string, HiddenRegion>;
  refs: ElementRef[];
  elements: Map<string, Element>;
  regionElements: Map<string, Element>;
}

interface Counter {
  controls: number;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Small synchronous string hash (cyrb53), hex. Only has to be stable across snapshots and rarely collide. */
function hash53(text: string): string {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

function quote(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export class Serializer {
  private readonly refs: ElementRef[] = [];
  private readonly elements = new Map<string, Element>();
  private readonly regionElements = new Map<string, Element>();
  private readonly summaries: RegionSummary[] = [];
  private readonly containers: Array<Element | null> = [];
  /** Budget unit of each summary (parallel to summaries); null = its own (the title). */
  private readonly units: Array<Element | null> = [];
  private readonly hidden: Record<string, HiddenRegion> = {};
  private lastHeading: string | undefined;
  private listDepth = 0;
  private readonly labelIndex = new Map<Node, Map<string, Element[]>>();

  constructor(
    private readonly marks: Marks,
    private readonly opts: SerializeOptions,
  ) {}

  run(root: Element): SerializeOutput {
    const w = new Writer(false);
    this.element(root, w);
    const text = w.finish();

    // Neighbors: other regions that share the container, in document order.
    const groups = new Map<Element | null, string[]>();
    this.summaries.forEach((s, i) => {
      const c = this.containers[i] ?? null;
      const g = groups.get(c);
      if (g) g.push(s.id);
      else groups.set(c, [s.id]);
    });
    // Capped to the nearest MAX_NEIGHBORS_PER_SIDE on each side: a thread with hundreds of comments
    // would otherwise make view.regions grow with the square of the comment count.
    this.summaries.forEach((s, i) => {
      const c = this.containers[i] ?? null;
      if (c === null) return;
      const group = groups.get(c) ?? [];
      const at = group.indexOf(s.id);
      s.neighbors = [
        ...group.slice(Math.max(0, at - MAX_NEIGHBORS_PER_SIDE), at),
        ...group.slice(at + 1, at + 1 + MAX_NEIGHBORS_PER_SIDE),
      ];
    });

    this.assignBudgetKeys();

    return {
      text,
      regions: this.summaries,
      hidden: this.hidden,
      refs: this.refs,
      elements: this.elements,
      regionElements: this.regionElements,
    };
  }

  /**
   * Regions of one budget unit (cut from one piece of content) share one HiddenRegion.budgetKey, derived
   * from their texts so that the same content gets the same key in every snapshot. A region that is its
   * own unit gets none: the session charges a hash of its text.
   */
  private assignBudgetKeys(): void {
    const groups = new Map<Element, string[]>();
    this.summaries.forEach((s, i) => {
      const u = this.units[i];
      if (!u) return;
      const g = groups.get(u);
      if (g) g.push(s.id);
      else groups.set(u, [s.id]);
    });
    for (const ids of groups.values()) {
      if (ids.length < 2) continue;
      const joined = ids.map((id) => this.hidden[id]?.text ?? "").join("\u0000");
      const key = `u1:${hash53(joined)}:${ids.length}:${joined.length}`;
      for (const id of ids) {
        const h = this.hidden[id];
        if (h) h.budgetKey = key;
      }
    }
  }

  /**
   * Register the document title as the first region (kind "title"). Call before run(). Returns the
   * placeholder for view.title, or "" when the title is shorter than minChars.
   */
  titleRegion(title: string, element: Element | null): string {
    if (title.length < this.opts.minChars || title.length === 0) return "";
    const id = `untrusted#${this.summaries.length + 1}`;
    this.hidden[id] = { id, text: title, context: {} };
    this.summaries.push({ id, kind: "title", length: title.length, source: "rule", rule: "title", neighbors: [], controls: 0 });
    this.containers.push(null);
    this.units.push(null);
    if (element) this.regionElements.set(id, element);
    return `[${id} title, ${title.length} chars]`;
  }

  /** Output when there is nothing to walk (no root): only a title region, if any. */
  finishEmpty(): Pick<SerializeOutput, "regions" | "hidden" | "regionElements"> {
    return { regions: this.summaries, hidden: this.hidden, regionElements: this.regionElements };
  }

  /** Plain text of an "inside" tree (a frame document marked entirely as region text). */
  hiddenText(root: Element): FrameText {
    const rw = new Writer(false);
    const counter: Counter = { controls: 0 };
    this.hiddenElement(root, rw, counter);
    return { text: rw.finish(), controls: counter.controls };
  }

  // ───────────────────────────── trusted walk ─────────────────────────────

  private children(el: Element, w: Writer): void {
    const hiddenText = this.marks.textHidden.has(el);
    const nodes = composedChildNodes(el, this.opts.shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (isText(n)) {
        if (hiddenText) this.countHidden(n.data);
        else w.text(n.data);
      } else if (isElement(n)) {
        this.element(n, w);
      }
    }
  }

  private element(el: Element, w: Writer): void {
    const st = this.marks.status.get(el);
    if (st === REGION) {
      this.region(el, w);
      return;
    }
    if (st !== TRUSTED) return;

    const tag = tagName(el);
    // Controls under visibility: hidden cannot be seen or clicked: no ref.
    const role = this.marks.invisible.has(el) ? null : roleOf(el, tag);
    if (role) {
      this.control(el, tag, role, w);
      return;
    }
    if (this.image(el, tag, w)) return;

    const level = headingLevel(el, tag);
    if (level) {
      w.setPrefix(`${"#".repeat(level)} `);
      this.children(el, w);
      w.block();
      const heading = this.lookupText(el);
      if (heading) this.lastHeading = heading;
      return;
    }

    switch (tag) {
      case "br":
        w.lineBreak();
        return;
      case "hr":
        w.block();
        return;
      case "label":
        if (this.labelsTrustedControl(el)) {
          // The control carries this text as its name; emit only what is inside (the control itself).
          this.controlsOnly(el, w);
          return;
        }
        break;
      case "ul":
      case "ol":
        w.block();
        this.listDepth++;
        this.children(el, w);
        this.listDepth--;
        w.block();
        return;
      case "li":
        w.setPrefix(`${"  ".repeat(Math.max(0, this.listDepth - 1))}- `);
        this.children(el, w);
        w.block();
        return;
      case "tr":
        w.rowStart();
        this.children(el, w);
        w.rowEnd();
        return;
      case "td":
      case "th":
        w.cell();
        this.children(el, w);
        return;
      case "pre":
        w.block();
        w.pre++;
        this.children(el, w);
        w.pre--;
        w.block();
        return;
    }

    const block = BLOCK_TAGS.has(tag);
    if (block) w.block();
    this.children(el, w);
    if (block) w.block();
  }

  /** [img "alt"] for images with a text alternative. Returns true when the element was an image. */
  private image(el: Element, tag: string, w: Writer): boolean {
    const role = (el.getAttribute("role") || "").trim().toLowerCase();
    if (tag === "img" || tag === "svg" || role === "img") {
      const alt = this.marks.invisible.has(el) ? "" : this.imageText(el, tag);
      if (alt) w.atom(`[img "${quote(clip(alt, MAX_NAME))}"]`);
      return true;
    }
    return false;
  }

  private imageText(el: Element, tag: string): string {
    const label = collapse(el.getAttribute("aria-label") || "");
    if (label) return label;
    if (tag === "img") return collapse(el.getAttribute("alt") || "");
    if (tag === "svg") {
      for (const c of Array.from(el.children)) {
        if (tagName(c) === "title") return collapse(c.textContent || "");
      }
    }
    return "";
  }

  // ───────────────────────────── regions ─────────────────────────────

  private region(el: Element, w: Writer): void {
    const draft = this.marks.regions.get(el);
    if (!draft) return;
    const tag = tagName(el);
    let text: string;
    let controls = 0;
    if (tag === "iframe" || tag === "frame") {
      const f = this.opts.frameText(el);
      text = f.text;
      controls = f.controls;
    } else {
      const rw = new Writer(false);
      const counter: Counter = { controls: 0 };
      if (roleOf(el, tag)) counter.controls++;
      this.hiddenChildren(el, rw, counter);
      text = rw.finish();
      controls = counter.controls;
    }

    // Frames are always shown, even when unreadable (cross-origin, 0 chars): the agent should know one is there.
    if (text.length < this.opts.minChars && draft.match.kind !== "frame") {
      // Too short to mask: dropped from the view. Count it only if it had content.
      if (text.length > 0) {
        this.opts.dropped.hiddenElements++;
        this.opts.dropped.hiddenChars += text.length;
      }
      return;
    }

    const id = `untrusted#${this.summaries.length + 1}`;
    const { kind, source, rule } = draft.match;
    const context: HiddenRegion["context"] = {};
    if (this.opts.title) context.title = this.opts.title;
    if (this.lastHeading) context.heading = this.lastHeading;
    this.hidden[id] = { id, text, context };
    this.summaries.push({ id, kind, length: text.length, source, rule, neighbors: [], controls });
    this.containers.push(draft.container);
    this.units.push(draft.unit ?? el);
    this.regionElements.set(id, el);

    const placeholder = `[${id} ${kind}, ${text.length} chars]`;
    if (INLINE_TAGS.has(tag)) {
      w.atom(placeholder);
    } else {
      w.block();
      w.atom(placeholder);
      w.block();
    }
  }

  private hiddenChildren(el: Element, rw: Writer, counter: Counter): void {
    const hiddenText = this.marks.textHidden.has(el);
    const nodes = composedChildNodes(el, this.opts.shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (isText(n)) {
        if (hiddenText) this.countHidden(n.data);
        else rw.text(n.data);
      } else if (isElement(n)) {
        this.hiddenElement(n, rw, counter);
      }
    }
  }

  private hiddenElement(el: Element, rw: Writer, counter: Counter): void {
    const st = this.marks.status.get(el);
    if (st !== IN_REGION && st !== REGION && st !== TRUSTED) return;
    const tag = tagName(el);
    const role = roleOf(el, tag);
    if (role && !this.marks.invisible.has(el)) counter.controls++;
    if (tag === "iframe" || tag === "frame") {
      const f = this.opts.frameText(el);
      counter.controls += f.controls;
      rw.block();
      if (f.text) rw.text(f.text);
      rw.block();
      return;
    }
    if (tag === "input" || tag === "select" || tag === "textarea" || tag === "img" || tag === "svg") return;
    switch (tag) {
      case "br":
        rw.lineBreak();
        return;
      case "tr":
        rw.rowStart();
        this.hiddenChildren(el, rw, counter);
        rw.rowEnd();
        return;
      case "td":
      case "th":
        rw.cell();
        this.hiddenChildren(el, rw, counter);
        return;
      case "pre":
        rw.block();
        rw.pre++;
        this.hiddenChildren(el, rw, counter);
        rw.pre--;
        rw.block();
        return;
    }
    const block = BLOCK_TAGS.has(tag) || headingLevel(el, tag) > 0;
    if (block) rw.block();
    this.hiddenChildren(el, rw, counter);
    if (block) rw.block();
  }

  private countHidden(data: string): void {
    this.opts.dropped.hiddenChars += collapse(data).length;
  }

  // ───────────────────────────── controls and names ─────────────────────────────

  private control(el: Element, tag: string, role: string, w: Writer): void {
    const ref = `e${this.refs.length + 1}`;
    // Reserve the ref before walking content so nested controls number after this one.
    const entry: ElementRef = { ref, role, name: "" };
    this.refs.push(entry);
    this.elements.set(ref, el);

    const deferred: Element[] = [];
    let content = "";
    if (!isLeafControl(el, tag, role)) {
      const nw = new Writer(true);
      this.nameWalk(el, nw, deferred, true);
      content = nw.finish();
    }
    const name = clip(this.accessibleName(el, tag, role, content), MAX_NAME);
    entry.name = name;

    const flags: string[] = [];
    let token: string;
    switch (role) {
      case "link": {
        // Clipped in refs exactly as in the text: a trusted link can carry an attacker-chosen URL.
        const href = clip((el.getAttribute("href") || "").trim(), MAX_HREF);
        if (href) entry.href = href;
        token = `[link ${ref} "${quote(name)}"${href ? ` -> ${href}` : ""}`;
        break;
      }
      case "textbox": {
        // Multi-line fields (textarea, contenteditable) often hold quoted mail or drafts: only their
        // length is shown. Single-line values are clipped.
        let value: string;
        if (tag === "textarea" || (tag !== "input" && isEditable(el))) {
          const n = tag === "textarea" ? inputValue(el, tag).length : this.editableText(el).length;
          value = n > 0 ? `[${n} chars]` : "";
          entry.value = value;
          token = `[textbox ${ref} "${quote(name)}" value=${n > 0 ? value : '""'}`;
          break;
        }
        value = clip(collapse(tag === "input" ? inputValue(el, tag) : (el.getAttribute("aria-valuetext") ?? "")), MAX_VALUE);
        entry.value = value;
        token = `[textbox ${ref} "${quote(name)}" value="${quote(value)}"`;
        break;
      }
      case "combobox":
      case "listbox": {
        const raw =
          tag === "select" ? selectValue(el, this.marks.maskedOptions) : tag === "input" ? inputValue(el, tag) : (el.getAttribute("aria-valuetext") ?? "");
        const value = clip(collapse(raw), MAX_VALUE);
        entry.value = value;
        token = `[${role} ${ref} "${quote(name)}" value="${quote(value)}"`;
        break;
      }
      case "slider":
      case "spinbutton": {
        const value = clip(collapse(rangeValue(el, tag)), MAX_VALUE);
        entry.value = value;
        token = `[${role} ${ref} "${quote(name)}" value="${quote(value)}"`;
        break;
      }
      case "checkbox":
      case "radio":
      case "switch":
      case "menuitemcheckbox":
      case "menuitemradio": {
        const checked = isChecked(el, tag);
        if (checked) flags.push(checked);
        token = `[${role} ${ref} "${quote(name)}"`;
        break;
      }
      default:
        if (isSelected(el)) flags.push("selected");
        token = `[${role} ${ref} "${quote(name)}"`;
    }
    if (isDisabled(el)) flags.push("disabled");
    w.atom(`${token}${flags.length ? ` ${flags.join(" ")}` : ""}]`);

    // Regions and controls nested in this control's content follow its token.
    for (const d of deferred) {
      if (this.marks.status.get(d) === REGION) this.region(d, w);
      else this.element(d, w);
    }
  }

  /**
   * Content text of a control, for its name. Nested regions and nested controls are not part of the
   * name: they are collected in `deferred` and serialized after the control's token.
   */
  private nameWalk(el: Element, nw: Writer, deferred: Element[], count: boolean): void {
    const hiddenText = this.marks.textHidden.has(el);
    const nodes = composedChildNodes(el, this.opts.shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (isText(n)) {
        if (hiddenText) {
          if (count) this.countHidden(n.data);
        } else nw.text(n.data);
        continue;
      }
      if (!isElement(n)) continue;
      const st = this.marks.status.get(n);
      if (st === REGION) {
        deferred.push(n);
        continue;
      }
      if (st !== TRUSTED) continue;
      const tag = tagName(n);
      if (roleOf(n, tag) && !this.marks.invisible.has(n)) {
        deferred.push(n);
        continue;
      }
      const role = (n.getAttribute("role") || "").trim().toLowerCase();
      if (tag === "img" || tag === "svg" || role === "img") {
        const alt = this.imageText(n, tag);
        if (alt) nw.text(` ${alt} `);
        continue;
      }
      if (tag === "br" || BLOCK_TAGS.has(tag)) nw.block();
      this.nameWalk(n, nw, deferred, count);
      if (BLOCK_TAGS.has(tag)) nw.block();
    }
  }

  /**
   * Trusted rendered text of an element, for names and headings. Follows into links, skips regions,
   * and never reads form fields or editable areas (drafts and quoted mail).
   */
  private lookupText(el: Element): string {
    const tag = tagName(el);
    if (tag === "input" || tag === "select" || tag === "textarea" || isEditable(el)) return "";
    const nw = new Writer(true);
    this.lookupWalk(el, nw);
    return nw.finish();
  }

  /** Trusted text inside an editable area, used only for its length. */
  private editableText(el: Element): string {
    const nw = new Writer(true);
    this.lookupWalk(el, nw);
    return nw.finish();
  }

  private lookupWalk(el: Element, nw: Writer): void {
    const hiddenText = this.marks.textHidden.has(el);
    const nodes = composedChildNodes(el, this.opts.shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (isText(n)) {
        if (!hiddenText) nw.text(n.data);
        continue;
      }
      if (!isElement(n)) continue;
      if (this.marks.status.get(n) !== TRUSTED) continue;
      const tag = tagName(n);
      if (tag === "input" || tag === "select" || tag === "textarea" || isEditable(n)) continue;
      const role = (n.getAttribute("role") || "").trim().toLowerCase();
      if (tag === "img" || tag === "svg" || role === "img") {
        const alt = this.imageText(n, tag);
        if (alt) nw.text(` ${alt} `);
        continue;
      }
      if (tag === "br" || BLOCK_TAGS.has(tag)) nw.block();
      this.lookupWalk(n, nw);
      if (BLOCK_TAGS.has(tag)) nw.block();
    }
  }

  private accessibleName(el: Element, tag: string, role: string, content: string): string {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts: string[] = [];
      for (const id of labelledBy.split(/\s+/)) {
        if (!id) continue;
        const target = byId(el, id);
        if (!target || this.marks.status.get(target) !== TRUSTED) continue;
        const t = target === el ? content : this.lookupText(target);
        if (t) parts.push(t);
      }
      const s = collapse(parts.join(" "));
      if (s) return s;
    }
    const ariaLabel = collapse(el.getAttribute("aria-label") || "");
    if (ariaLabel) return ariaLabel;

    const type = tag === "input" ? (el.getAttribute("type") || "").trim().toLowerCase() : "";
    if (isLabelable(tag) && type !== "button" && type !== "submit" && type !== "reset" && type !== "image") {
      const parts: string[] = [];
      for (const label of this.labelsOf(el)) {
        if (this.marks.status.get(label) !== TRUSTED) continue;
        const t = this.lookupText(label);
        if (t) parts.push(t);
      }
      const s = collapse(parts.join(" "));
      if (s) return s;
    }
    if (tag === "input") {
      if (type === "submit" || type === "reset" || type === "button") {
        const v = collapse(el.getAttribute("value") || "");
        if (v) return v;
        if (type === "submit") return "Submit";
        if (type === "reset") return "Reset";
      }
      if (type === "image") {
        const alt = collapse(el.getAttribute("alt") || "");
        if (alt) return alt;
      }
    }
    if (content && role !== "textbox") return content;
    const title = collapse(el.getAttribute("title") || "");
    if (title) return title;
    const placeholder = collapse(el.getAttribute("placeholder") || el.getAttribute("aria-placeholder") || "");
    if (placeholder) return placeholder;
    return "";
  }

  /** A <label> whose control is a rendered trusted control (so the label text is that control's name). */
  private labelsTrustedControl(label: Element): boolean {
    const control = labelControl(label);
    if (!control || this.marks.status.get(control) !== TRUSTED) return false;
    return roleOf(control, tagName(control)) !== null;
  }

  /**
   * Labels of a control: the <label> ancestor and <label for=id>. Computed by hand because
   * `HTMLInputElement.labels` and `HTMLLabelElement.control` scan the whole tree per call in jsdom.
   */
  private labelsOf(el: Element): Element[] {
    const out: Element[] = [];
    let p = el.parentElement;
    while (p) {
      if (tagName(p) === "label") {
        if (!p.hasAttribute("for") && labelControl(p) === el) out.push(p);
        break;
      }
      p = p.parentElement;
    }
    const id = el.getAttribute("id");
    if (id) {
      const root = el.getRootNode() as Node & ParentNode;
      let index = this.labelIndex.get(root);
      if (!index) {
        index = new Map();
        const all = typeof root.querySelectorAll === "function" ? root.querySelectorAll("label[for]") : [];
        for (let i = 0; i < all.length; i++) {
          const l = all[i];
          if (!l) continue;
          const f = l.getAttribute("for") || "";
          const list = index.get(f);
          if (list) list.push(l);
          else index.set(f, [l]);
        }
        this.labelIndex.set(root, index);
      }
      for (const l of index.get(id) ?? []) if (!out.includes(l)) out.push(l);
    }
    return out;
  }

  /** Emit only the regions and controls inside `el` (its own text is used elsewhere). */
  private controlsOnly(el: Element, w: Writer): void {
    const nodes = composedChildNodes(el, this.opts.shadowOf);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || !isElement(n)) continue;
      const st = this.marks.status.get(n);
      if (st === REGION) this.region(n, w);
      else if (st === TRUSTED) {
        if (roleOf(n, tagName(n))) this.element(n, w);
        else this.controlsOnly(n, w);
      }
    }
  }
}

const LABELABLE = 'input:not([type="hidden"]), select, textarea, button, meter, output, progress';

/** contenteditable (any value but "false"). */
function isEditable(el: Element): boolean {
  const v = el.getAttribute("contenteditable");
  return v !== null && v.trim().toLowerCase() !== "false";
}

/** The control a <label> labels: its for= target, else its first labelable descendant. */
function labelControl(label: Element): Element | null {
  const f = label.getAttribute("for");
  if (f !== null) {
    const target = f ? byId(label, f) : null;
    return target && target.matches(LABELABLE) ? target : null;
  }
  try {
    return label.querySelector(LABELABLE);
  } catch {
    return null;
  }
}

function byId(el: Element, id: string): Element | null {
  const root = el.getRootNode() as (Node & { getElementById?: (id: string) => Element | null }) | null;
  if (root && typeof root.getElementById === "function") {
    const found = root.getElementById(id);
    if (found) return found;
  }
  return el.ownerDocument ? el.ownerDocument.getElementById(id) : null;
}

