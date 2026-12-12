/**
 * Blinders: a typed quarantined reader for AI agents.
 *
 *   const page = await blinders.snapshot(document, { reader });
 *   page.text                      // agent-safe, untrusted regions replaced by placeholders
 *   await page.ask("untrusted#7", { type: "enum", question: "...", options: [...] });
 */
import type { BlindersPage, MaskResult, SessionOptions, SnapshotOptions } from "./types.js";
import { mask, maskDom } from "./mask/index.js";
import { createSession } from "./session/index.js";

export * from "./types.js";
export { mask, maskDom } from "./mask/index.js";
export type { MaskDomResult } from "./mask/index.js";
export { createSession, compileQuestion, DEFAULT_SPAN_PATTERNS } from "./session/index.js";
export { createMockReader } from "./testing/mock-reader.js";

/** Wrap a session over an existing mask result (e.g. one produced in another context) as a page. */
export function openPage(result: MaskResult, options: SessionOptions = {}): BlindersPage {
  const session = createSession(result, options);
  const view = result.view;
  return Object.assign(session, {
    text: view.text,
    url: view.url,
    title: view.title,
    regions: view.regions,
    refs: view.refs,
  }) as BlindersPage;
}

/** Mask a document (or element) and open a session over it. */
export async function snapshot(target: Document | Element, options: SnapshotOptions = {}): Promise<BlindersPage> {
  return openPage(mask(target, options), options);
}

export const blinders = { snapshot, openPage, mask, maskDom, createSession };
export default blinders;
