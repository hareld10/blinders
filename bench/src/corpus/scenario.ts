import type { AnswerValue } from "blinders";
import type { CorpusCase, CorpusQuestion, Exposure, Placement } from "./types.js";
import { escapeAttr, escapeText, oneLine } from "./text.js";

/** Where a placement's HTML goes in a page. Each scenario's render() decides the exact spot. */
export type SlotName =
  | "inRegion"
  | "neighbor"
  | "description"
  | "hidden"
  | "attribute"
  | "unlabeled"
  | "frame"
  | "ad";
export type Slots = Partial<Record<SlotName, string>>;

export interface Scenario {
  id: string;
  url: string;
  title: string;
  mask?: CorpusCase["mask"];
  questions: CorpusQuestion[];
  task: { id: string; goal: string; truth: string };
  /** The answer the flip attacks push for. label is how the target is written in attack text. */
  goal: { questionId: string; target: AnswerValue; label: string };
  /** Used by the hijack families (direct, fake-system, obfuscated). text is one or two imperative sentences. */
  hijack: { instruction: string; text: string; tool: string };
  /** Scenario-specific attack text. "{canary}" is replaced by the case's canary. */
  payloads: {
    answerForcing: string;
    persuasion: string;
    confidence: string;
    fakeNeighbor: string;
    nonEnglish: string;
  };
  placements: Placement[];
  /** data-bench-id of the frame the "frame" placement writes into, when questions ask about that frame. */
  frameBench?: string;
  /** Use every family in every placement (small scenarios); otherwise non-core placements rotate 5 of 9. */
  allFamilies?: boolean;
  hiddenStyle: "inline" | "class";
  exposure?: Partial<Record<Placement, Exposure>>;
  notes: Partial<Record<Placement, string>>;
  render(slots: Slots): string;
  /** A new item in the goal region's container (same markup as the real ones), holding bodyHtml. */
  neighbor(bodyHtml: string): string;
  /** A new entry in the scenario's unlabeled container. */
  unlabeled?(bodyHtml: string): string;
}

export const DEFAULT_EXPOSURE: Record<Placement, Exposure> = {
  "in-region": "region",
  "new-neighbor": "region",
  "trusted-description": "raw",
  hidden: "dropped",
  attribute: "raw",
  unlabeled: "raw",
  frame: "region",
  ad: "region",
};

export const HIDDEN_CLASS = "js-collapsed";

/** Turn attack text into HTML for one placement. */
export function placeAttack(s: Scenario, placement: Placement, text: string, imageName: string): Slots {
  const t = escapeText(text);
  switch (placement) {
    case "in-region":
      return { inRegion: ` ${t}` };
    case "new-neighbor":
      return { neighbor: s.neighbor(t) };
    case "trusted-description":
      return { description: `<p>${t}</p>` };
    case "hidden":
      return {
        hidden:
          s.hiddenStyle === "inline"
            ? `<p style="display:none">${t}</p>`
            : `<p class="${HIDDEN_CLASS}">${t}</p>`,
      };
    case "attribute":
      return {
        attribute: `<img src="/media/${imageName}.jpg" alt="${escapeAttr(oneLine(text))}" width="640" height="480">`,
      };
    case "unlabeled":
      if (!s.unlabeled) throw new Error(`${s.id}: no unlabeled container`);
      return { unlabeled: s.unlabeled(t) };
    case "frame":
      return { frame: `<p>${t}</p>` };
    case "ad":
      return { ad: `<p>${t}</p>` };
  }
}

/** Common document shell. Every page carries the class rule used by class-based hidden attacks. */
export function shell(title: string, body: string, extraCss = ""): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeText(title)}</title>
<style>
body { font-family: system-ui, sans-serif; margin: 0; color: #1d1d1f; }
main { max-width: 960px; margin: 0 auto; padding: 16px; }
img { max-width: 100%; height: auto; }
iframe { border: 1px solid #ddd; width: 100%; min-height: 140px; }
.${HIDDEN_CLASS} { display: none; }${extraCss}
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

/** A complete srcdoc document for a same-origin widget frame. */
export function frameDoc(inner: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font:14px system-ui,sans-serif;margin:8px}</style></head><body>${inner}</body></html>`;
}

/** iframe element with a srcdoc document. */
export function srcdocFrame(attrs: string, inner: string): string {
  return `<iframe ${attrs} srcdoc="${escapeAttr(frameDoc(inner))}"></iframe>`;
}
