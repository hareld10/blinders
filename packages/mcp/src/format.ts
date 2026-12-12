/**
 * What the agent reads. Built only from the agent-safe MaskedView: trusted page text with
 * placeholders, element refs and region summaries (id, kind, length, rule, neighbors).
 */
import type { MaskedView, RegionSummary } from "blinders";

export function formatRegion(r: RegionSummary): string {
  const extras: string[] = [`found by ${r.rule}`];
  if (r.neighbors.length) extras.push(`neighbors ${r.neighbors.join(", ")}`);
  if (r.controls) extras.push(`${r.controls} control${r.controls === 1 ? "" : "s"} inside, not clickable`);
  return `- ${r.id} ${r.kind}, ${r.length} chars (${extras.join("; ")})`;
}

export const DEFAULT_MAX_SNAPSHOT_CHARS = 40_000;
const MAX_LISTED_REGIONS = 300;
/** The URL and title are trusted in auto mode but often carry user-written text (a post title in the slug, a tweet in the title): bounded. */
export const MAX_URL_CHARS = 200;
export const MAX_TITLE_CHARS = 120;

/** Cut to `max` characters on one line; the marker says how much was cut. */
export function clipLine(text: string, max: number): string {
  const line = text.replace(/[\r\n\u2028\u2029]+/g, " ");
  return line.length > max ? `${line.slice(0, max)}… [+${line.length - max} chars]` : line;
}

export function formatSnapshot(view: MaskedView, snapshotId: number, maxChars = DEFAULT_MAX_SNAPSHOT_CHARS): string {
  const lines: string[] = [];
  lines.push(`URL: ${clipLine(view.url, MAX_URL_CHARS)}`);
  lines.push(`Title: ${clipLine(view.title, MAX_TITLE_CHARS)}`);
  lines.push(`Snapshot ${snapshotId} (refs and region ids below are valid until the next snapshot)`);
  lines.push("");
  const body = view.text.trim();
  if (body.length > maxChars) {
    // Cut at a line boundary so no placeholder or ref is split.
    const cut = body.lastIndexOf("\n", maxChars);
    lines.push(body.slice(0, cut > 0 ? cut : maxChars));
    lines.push(`(page text cut at ${maxChars} of ${body.length} chars)`);
  } else {
    lines.push(body || "(no visible trusted text)");
  }
  lines.push("");
  if (view.regions.length) {
    lines.push(
      `Untrusted regions (${view.regions.length}, hidden from you; ask typed questions about them with blinders_ask):`,
    );
    for (const r of view.regions.slice(0, MAX_LISTED_REGIONS)) lines.push(formatRegion(r));
    if (view.regions.length > MAX_LISTED_REGIONS) lines.push(`- ... ${view.regions.length - MAX_LISTED_REGIONS} more`);
  } else {
    lines.push("Untrusted regions: none marked on this page.");
  }
  const { hiddenElements, hiddenChars } = view.dropped;
  if (hiddenElements || hiddenChars) {
    lines.push(
      `Dropped non-rendered content: ${hiddenElements} element${hiddenElements === 1 ? "" : "s"}, ${hiddenChars} chars (not shown, not readable).`,
    );
  }
  return lines.join("\n");
}
