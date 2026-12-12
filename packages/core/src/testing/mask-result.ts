/**
 * Build a MaskResult by hand, without a DOM. For tests of the session, readers and adapters.
 *
 *   const result = buildMaskResult({
 *     title: "Kettle", regions: [{ kind: "review", text: "Arrived 3 days late.", group: "reviews" }],
 *   });
 */
import type { MaskResult, RegionKind, RegionSource, RegionSummary } from "../types.js";

export interface RegionSpec {
  kind?: RegionKind;
  text: string;
  /** Trusted heading before the region. */
  heading?: string;
  /** Regions with the same group are each other's neighbors. */
  group?: string;
  source?: RegionSource;
  rule?: string;
  controls?: number;
  /** HiddenRegion.budgetKey: regions with the same key share one budget (as when the mask splits one comment). */
  budgetKey?: string;
}

export interface MaskResultSpec {
  url?: string;
  title?: string;
  regions: RegionSpec[];
}

export function placeholder(summary: Pick<RegionSummary, "id" | "kind" | "length">): string {
  return `[${summary.id} ${summary.kind}, ${summary.length} chars]`;
}

export function buildMaskResult(spec: MaskResultSpec): MaskResult {
  const title = spec.title ?? "Test page";
  const summaries: RegionSummary[] = spec.regions.map((r, i) => ({
    id: `untrusted#${i + 1}`,
    kind: r.kind ?? "review",
    length: r.text.length,
    source: r.source ?? "label",
    rule: r.rule ?? "data-untrusted",
    neighbors: [],
    controls: r.controls ?? 0,
  }));
  spec.regions.forEach((r, i) => {
    if (r.group === undefined) return;
    summaries[i]!.neighbors = spec.regions
      .map((o, j) => (j !== i && o.group === r.group ? summaries[j]!.id : null))
      .filter((x): x is string => x !== null);
  });
  const lines: string[] = [`# ${title}`];
  let lastHeading: string | undefined;
  const hidden: MaskResult["hidden"] = {};
  spec.regions.forEach((r, i) => {
    const s = summaries[i]!;
    if (r.heading && r.heading !== lastHeading) lines.push(`## ${r.heading}`);
    lastHeading = r.heading ?? lastHeading;
    lines.push(placeholder(s));
    hidden[s.id] = {
      id: s.id,
      text: r.text,
      context: { title, ...(r.heading ? { heading: r.heading } : {}) },
      ...(r.budgetKey !== undefined ? { budgetKey: r.budgetKey } : {}),
    };
  });
  return {
    view: {
      url: spec.url ?? "https://shop.example/item",
      title,
      text: lines.join("\n"),
      regions: summaries,
      refs: [],
      dropped: { hiddenChars: 0, hiddenElements: 0 },
    },
    hidden,
  };
}
