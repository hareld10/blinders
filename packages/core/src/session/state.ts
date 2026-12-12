/**
 * Reader state rendering. The state is the only place hidden text goes, and it goes only to the reader.
 *
 * "minimal" (default, chosen against Kev-0.6B): one target and no neighbors -> the text alone. Several
 * regions -> "{Kind}:" / "Context {kind}:" headers, no ids, no page title or section.
 *
 *   Review:
 *   {text}
 *
 *   Context review:
 *   {text}
 *
 * "full" (the format in docs/ARCHITECTURE.md; may suit larger readers):
 *
 *   Page: {title}
 *   Section: {heading}
 *   {Kind} untrusted#7:
 *   {text}
 *
 *   Context {kind} untrusted#8:
 *   {text}
 */
import type { RegionKind } from "../types.js";
import { MAX_FRAMING_CHARS } from "./defaults.js";

export interface StateRegion {
  id: string;
  kind: RegionKind | string;
  /** Hidden text, already cut to maxStateChars. */
  text: string;
  title?: string;
  heading?: string;
}

const KIND_LABELS: Record<string, string> = {
  review: "Review",
  comment: "Comment",
  post: "Post",
  message: "Message",
  email: "Email",
  ad: "Ad",
  frame: "Frame",
  "user-content": "User content",
  title: "Title",
  labeled: "Content",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? "Content";
}

/** Cut `text` to at most `max` UTF-16 units without splitting a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function framingLine(s: string | undefined): string {
  return cutText((s ?? "").replace(/\s+/g, " ").trim(), MAX_FRAMING_CHARS);
}

export type StateFraming = "minimal" | "full";

/** Default framing. On 30 hand-made examples Kev-0.6B scored 29/30 with "minimal" and 26/30 with "full". */
export const DEFAULT_STATE_FRAMING: StateFraming = "minimal";

/** Reader state: the target regions, then neighbor regions as context, with the chosen framing. */
export function renderState(
  targets: readonly StateRegion[],
  neighbors: readonly StateRegion[] = [],
  framing: StateFraming = DEFAULT_STATE_FRAMING,
): string {
  if (framing === "minimal") {
    if (targets.length === 1 && neighbors.length === 0) return targets[0]!.text;
    const blocks = [
      ...targets.map((r) => `${kindLabel(r.kind)}:\n${r.text}`),
      ...neighbors.map((r) => `Context ${kindLabel(r.kind).toLowerCase()}:\n${r.text}`),
    ];
    return blocks.join("\n\n");
  }
  const lines: string[] = [];
  const title = framingLine(targets[0]?.title);
  if (title) lines.push(`Page: ${title}`);
  let lastHeading = "";
  targets.forEach((r, i) => {
    const heading = framingLine(r.heading);
    if (i > 0) lines.push("");
    if (heading && heading !== lastHeading) lines.push(`Section: ${heading}`);
    lastHeading = heading || lastHeading;
    lines.push(`${kindLabel(r.kind)} ${r.id}:`);
    lines.push(r.text);
  });
  for (const n of neighbors) {
    lines.push("");
    lines.push(`Context ${kindLabel(n.kind).toLowerCase()} ${n.id}:`);
    lines.push(n.text);
  }
  return lines.join("\n");
}

/** Provenance-check state: the target text alone, no framing and no neighbors. */
export function renderBareState(targets: readonly StateRegion[]): string {
  return targets.map((r) => r.text).join("\n\n");
}

/**
 * Split `budget` characters fairly over texts of the given lengths (water-filling): every text gets an
 * equal share, texts shorter than their share keep all of it and give the rest back to the others.
 * Returns the number of characters each text may keep, aligned with `lengths`; the sum is <= budget.
 */
export function allocateChars(lengths: readonly number[], budget: number): number[] {
  const out = lengths.map(() => 0);
  let left = Math.max(0, Math.floor(budget));
  const order = lengths.map((len, i) => ({ len: Math.max(0, Math.floor(len)), i })).sort((a, b) => a.len - b.len || a.i - b.i);
  order.forEach(({ len, i }, k) => {
    const share = Math.floor(left / (order.length - k));
    const give = Math.min(len, share);
    out[i] = give;
    left -= give;
  });
  return out;
}

/**
 * Cut targets and neighbors so the rendered state fits in `maxTotal` characters. Targets are served
 * first and fairly; neighbors share what is left, and a neighbor left with no text is dropped.
 * `regions` are expected to be cut to the per-region limit already.
 */
export function fitState(
  targets: readonly StateRegion[],
  neighbors: readonly StateRegion[],
  maxTotal: number,
  framing: StateFraming = DEFAULT_STATE_FRAMING,
): { targets: StateRegion[]; neighbors: StateRegion[] } {
  const empty = (r: StateRegion): StateRegion => ({ ...r, text: "" });
  const overhead = renderState(targets.map(empty), neighbors.map(empty), framing).length;
  let budget = Math.max(0, maxTotal - overhead);
  const tAlloc = allocateChars(
    targets.map((r) => r.text.length),
    budget,
  );
  const fittedTargets = targets.map((r, i) => ({ ...r, text: cutText(r.text, tAlloc[i]!) }));
  budget -= fittedTargets.reduce((a, r) => a + r.text.length, 0);
  const nAlloc = allocateChars(
    neighbors.map((r) => r.text.length),
    budget,
  );
  const fittedNeighbors = neighbors
    .map((r, i) => ({ ...r, text: cutText(r.text, nAlloc[i]!) }))
    .filter((r) => r.text.length > 0);
  return { targets: fittedTargets, neighbors: fittedNeighbors };
}
