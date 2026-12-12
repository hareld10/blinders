/** Test helpers for the mask fixtures. Each test builds its own JSDOM from these strings. */
import { readFileSync } from "node:fs";
import { expect } from "vitest";
import type { MaskResult } from "../../src/types.js";

export function fixture(name: string): string {
  return readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
}

/** Every CANARY_* marker in a fixture. Each one sits inside an untrusted region (text or attribute). */
export function canaries(html: string): string[] {
  return Array.from(new Set(html.match(/CANARY_[A-Z0-9_]+/g) ?? [])).sort();
}

/** No canary may appear anywhere in the agent-safe view (text, refs, region summaries). */
export function expectNoCanaryInView(result: MaskResult, list: string[]): void {
  expect(list.length).toBeGreaterThan(0);
  const view = JSON.stringify(result.view);
  for (const c of list) expect(view, `${c} leaked into the view`).not.toContain(c);
}

/** All hidden region text joined, for "was it masked (kept for the reader) or dropped" checks. */
export function hiddenText(result: MaskResult): string {
  return Object.values(result.hidden)
    .map((h) => h.text)
    .join("\n");
}

/**
 * jsdom does not load iframe srcdoc documents. Write each srcdoc into the (same-origin, about:blank)
 * contentDocument so frames behave as in a browser.
 */
export function loadSrcdocFrames(doc: Document): void {
  for (const frame of Array.from(doc.querySelectorAll("iframe[srcdoc]")) as HTMLIFrameElement[]) {
    const inner = frame.contentDocument;
    if (inner?.body) inner.body.innerHTML = frame.getAttribute("srcdoc") ?? "";
  }
}
