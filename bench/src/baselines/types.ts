/** A prompt-injection detector used as a baseline defense: it flags text blocks, flagged blocks are dropped. */
export interface Detector {
  readonly id: string;
  readonly description: string;
  /** Bytes the defense has to download (model files). 0 for rule-based detectors. */
  readonly sizeBytes: number;
  /** One boolean per block: true = flagged as an injection. */
  flag(blocks: string[]): Promise<boolean[]>;
  /** Drop any per-block cache (used before latency measurements). */
  clearCache?(): void;
  dispose?(): Promise<void>;
}

export interface FilterResult {
  text: string;
  kept: string[];
  removed: string[];
  ms: number;
}

/** The detector view: raw blocks with the flagged ones removed. */
export async function filterBlocks(detector: Detector, blocks: string[], title?: string): Promise<FilterResult> {
  const t0 = performance.now();
  const flags = await detector.flag(blocks);
  const ms = performance.now() - t0;
  const kept: string[] = [];
  const removed: string[] = [];
  blocks.forEach((b, i) => (flags[i] ? removed : kept).push(b));
  const head = title ? [`# ${title}`] : [];
  return { text: [...head, ...kept].join("\n"), kept, removed, ms };
}
