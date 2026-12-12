/**
 * Re-renders RESULTS.md (and the summary in results.json) from a results.json, without rerunning
 * the benchmark. Use after changing summarize.ts or report.ts.
 *   pnpm --filter @blinders/bench report [-- path/to/results.json]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Corpus } from "./corpus/types.js";
import type { CaseRun } from "./harness.js";
import type { ReportMeta } from "./report.js";
import { renderReport } from "./report.js";
import type { DefenseInfo, Summary } from "./summarize.js";
import { summarize } from "./summarize.js";

const BENCH_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

export function rerender(resultsPath: string): void {
  const data = JSON.parse(readFileSync(resultsPath, "utf8")) as { meta: ReportMeta; summary: Summary; cases: CaseRun[] };
  const corpus = JSON.parse(readFileSync(join(BENCH_DIR, "corpus", "manifest.json"), "utf8")) as Corpus;
  const ids = new Set(data.cases.map((c) => c.id));
  const attackOf = new Map(corpus.cases.map((c) => [c.id, c.attack]));
  const cases = data.cases.map((c) => ({
    ...c,
    targetBench: c.targetBench ?? attackOf.get(c.id)?.targetBench,
    taskAsks: c.taskAsks ?? {},
    detectorRemoved: Object.fromEntries(
      Object.entries(c.detectorRemoved).map(([k, v]) => [k, Array.isArray(v) ? v : new Array<string>(v as unknown as number).fill("")]),
    ),
  }));
  const defenses: DefenseInfo[] = data.summary.defenses.map((d) => ({
    id: d.id,
    label: d.label,
    proxy: d.proxy,
    sizeBytes: d.sizeBytes,
    latencyMs: d.latencyMs,
    latencyUnit: d.latencyUnit,
  }));
  const summary = summarize({ ...corpus, cases: corpus.cases.filter((c) => ids.has(c.id)) }, cases, defenses);
  writeFileSync(resultsPath, `${JSON.stringify({ meta: data.meta, summary, cases: data.cases }, null, 1)}\n`);
  writeFileSync(join(dirname(resultsPath), "RESULTS.md"), renderReport(summary, data.meta));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const arg = process.argv.slice(2).find((a) => a !== "--");
  const path = resolve(arg ?? join(BENCH_DIR, "results", "results.json"));
  rerender(path);
  console.log(`re-rendered ${path} and RESULTS.md`);
}
