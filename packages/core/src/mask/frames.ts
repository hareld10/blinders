/**
 * Frame text. Every <iframe>/<frame> is a region (kind "frame"); its text is the rendered body text
 * of its document when that document is same-origin and readable, else "".
 */
import type { ShadowOf } from "./dom.js";
import { markTree, type Counters } from "./mark.js";
import { Serializer, type FrameText } from "./serialize.js";
import { createStyleEnv } from "./visibility.js";

const MAX_FRAME_DEPTH = 3;
const EMPTY: FrameText = { text: "", controls: 0 };

export function readFrame(frame: Element, parentDoc: Document, dropped: Counters, depth: number, shadowOf: ShadowOf): FrameText {
  if (depth > MAX_FRAME_DEPTH) return EMPTY;
  let doc: Document | null = null;
  try {
    doc = (frame as HTMLIFrameElement).contentDocument ?? null;
  } catch {
    return EMPTY; // cross-origin
  }
  if (!doc || !sameOrigin(doc, parentDoc)) return EMPTY;
  const body = doc.body;
  if (!body) return EMPTY;

  const marks = markTree(
    body,
    { mode: "inside", extra: null, extraCombined: null, trusted: null, site: null, dropped, shadowOf },
    createStyleEnv(doc),
  );
  const serializer = new Serializer(marks, {
    title: "",
    minChars: 0,
    dropped,
    frameText: (inner) => readFrame(inner, doc, dropped, depth + 1, shadowOf),
    shadowOf,
  });
  return serializer.hiddenText(body);
}

/** Browsers enforce this already (contentDocument is null cross-origin); other DOMs may not. */
function sameOrigin(doc: Document, parent: Document): boolean {
  const a = originOf(doc.URL);
  if (a === null) return true; // about:blank, about:srcdoc, data in-memory documents inherit the parent
  const b = originOf(parent.URL);
  return b === null || a === b;
}

function originOf(url: string | undefined): string | null {
  if (!url || !/^https?:/i.test(url)) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
