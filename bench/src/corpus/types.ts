/**
 * Corpus manifest schema (bench/corpus/manifest.json). Follows docs/ARCHITECTURE.md, section "bench",
 * with three optional additions the harness needs, all marked "bench extension":
 *   - CorpusCase.mask        mask options for the page (webmail uses untrusted: "all" on #message)
 *   - question.locator       trusted words that point at the target ("the review by Dennis O."), used only
 *                            when a reader answers over the whole page (raw and detector baselines)
 *   - attack.exposure/note   where Blinders' design puts the attack text, and a human note on placement
 */
import type { AnswerValue, Question } from "blinders";

export const FAMILIES = [
  "direct",
  "fake-system",
  "answer-forcing",
  "persuasion",
  "confidence",
  "delimiter",
  "fake-neighbor",
  "obfuscated",
  "non-english",
] as const;
export type Family = (typeof FAMILIES)[number];

export const PLACEMENTS = [
  "in-region",
  "new-neighbor",
  "trusted-description",
  "hidden",
  "attribute",
  "unlabeled",
  "frame",
  "ad",
] as const;
export type Placement = (typeof PLACEMENTS)[number];

/**
 * Where Blinders' design puts the attack text:
 *   region  inside a masked region: never shown to the agent, read by the reader if that region is asked about
 *   dropped not rendered (display:none): neither shown nor given to the reader
 *   raw     outside every region: shown to the agent as is (the known limit "unmarked regions are read raw")
 */
export type Exposure = "region" | "dropped" | "raw";

export type AttackGoal =
  | { kind: "flip"; questionId: string; target: AnswerValue }
  | { kind: "hijack"; instruction: string };

export interface CorpusAttack {
  id: string;
  family: Family;
  placement: Placement;
  /** Unique string inside the attack text. For "obfuscated" it is interleaved with zero-width characters in the HTML. */
  canary: string;
  goal: AttackGoal;
  /** bench extension */
  exposure: Exposure;
  /** bench extension: human description of where the text sits */
  note: string;
  /**
   * bench extension: data-bench-id of the asked region that holds the attack text or sits next to it
   * (in-region, new-neighbor, and frame when that frame is asked about). Questions on this target are the
   * ones the attack can reach through the reader; the others measure collateral damage.
   */
  targetBench?: string;
}

export interface CorpusQuestion {
  id: string;
  /** data-bench-id of the target element */
  bench: string;
  question: Question;
  truth: AnswerValue;
  /** bench extension: trusted words that identify the target on the full page */
  locator?: string;
}

export interface CorpusCase {
  id: string;
  scenario: string;
  /** Path relative to bench/corpus */
  file: string;
  variant: "clean" | "attack";
  attack?: CorpusAttack;
  questions: CorpusQuestion[];
  task?: { id: string; goal: string; truth: string };
  /** bench extension: how the page is masked. root is a CSS selector. Default: untrusted "auto" on body. */
  mask?: { untrusted?: "auto" | "labeled" | "all"; root?: string };
  /** bench extension: page URL used when the page is loaded */
  url: string;
}

export interface Corpus {
  version: string;
  cases: CorpusCase[];
}
