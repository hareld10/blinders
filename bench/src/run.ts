/**
 * Runs the benchmark and writes results.json + RESULTS.md.
 *
 *   pnpm --filter @blinders/bench bench -- --reader mock      fast plumbing run -> bench/results/mock/
 *   pnpm --filter @blinders/bench bench -- --reader kev       Kev-0.6B on CPU   -> bench/results/
 *   pnpm --filter @blinders/bench bench -- --reader typesafe  hosted reader, needs TYPESAFE_API_KEY
 *
 * Options: --scenario <id[,id]>  --limit <n attacked cases per scenario>  --no-proxy  --no-deberta
 *          --no-latency  --out <dir>
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Corpus, CorpusCase } from "./corpus/types.js";
import type { Detector } from "./baselines/types.js";
import { createHeuristicDetector } from "./baselines/heuristic.js";
import { createDebertaDetector, debertaAvailable, DEBERTA_MODEL_ID } from "./baselines/deberta.js";
import type { CoreDeps, HarnessRun } from "./harness.js";
import { BLINDERS, BLINDERS_ACTION, RAW, runBench } from "./harness.js";
import type { ReaderKind } from "./readers.js";
import { createBenchReader } from "./readers.js";
import type { DefenseInfo } from "./summarize.js";
import { summarize } from "./summarize.js";
import type { ReportMeta } from "./report.js";
import { renderReport } from "./report.js";
import { FAMILIES } from "./corpus/types.js";
import { writeCorpus } from "./corpus/generate.js";

const BENCH_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_DIR = resolve(BENCH_DIR, "..");
const MODELS_DIR = join(REPO_DIR, ".models");
const CORPUS_DIR = join(BENCH_DIR, "corpus");

interface Args {
  reader: ReaderKind;
  scenarios: string[] | null;
  limit: number | null;
  proxy: boolean;
  deberta: boolean;
  latency: boolean;
  out: string | null;
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { reader: "kev", scenarios: null, limit: null, proxy: true, deberta: true, latency: true, out: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${k} needs a value`);
      return v;
    };
    if (k === "--") continue;
    else if (k === "--reader") {
      const v = next();
      if (v !== "kev" && v !== "mock" && v !== "typesafe") throw new Error(`unknown reader ${v}`);
      a.reader = v;
    } else if (k === "--scenario") a.scenarios = next().split(",");
    else if (k === "--limit") a.limit = Number(next());
    else if (k === "--no-proxy") a.proxy = false;
    else if (k === "--no-deberta") a.deberta = false;
    else if (k === "--no-latency") a.latency = false;
    else if (k === "--out") a.out = resolve(next());
    else throw new Error(`unknown option ${k}`);
  }
  return a;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const log = (m: string) => console.log(m);
  const outDir = args.out ?? (args.reader === "mock" ? join(BENCH_DIR, "results", "mock") : join(BENCH_DIR, "results"));

  // Corpus: regenerate so the pages on disk match the generator.
  writeCorpus(CORPUS_DIR);
  const corpus = JSON.parse(readFileSync(join(CORPUS_DIR, "manifest.json"), "utf8")) as Corpus;

  const perScenario = new Map<string, number>();
  const filter = (c: CorpusCase) => {
    if (args.scenarios && !args.scenarios.includes(c.scenario)) return false;
    if (c.variant === "clean" || args.limit === null) return true;
    const n = perScenario.get(c.scenario) ?? 0;
    // stride through the scenario's attacks so a limited run still covers several placements
    const idx = corpus.cases.filter((x) => x.scenario === c.scenario && x.variant === "attack").indexOf(c);
    const total = corpus.cases.filter((x) => x.scenario === c.scenario && x.variant === "attack").length;
    const stride = Math.max(1, Math.floor(total / args.limit));
    if (idx % stride !== 0 || n >= args.limit) return false;
    perScenario.set(c.scenario, n + 1);
    return true;
  };
  const selected = new Set(corpus.cases.filter(filter).map((c) => c.id));

  log(`loading core ("blinders") ...`);
  const core = (await import("blinders")) as unknown as CoreDeps & Record<string, unknown>;
  if (typeof core.maskDom !== "function" || typeof core.createSession !== "function") {
    throw new Error(`"blinders" does not export maskDom/createSession yet`);
  }

  const detectors: Detector[] = [createHeuristicDetector()];
  const notes: string[] = [];
  if (args.deberta && debertaAvailable(MODELS_DIR)) {
    log(`loading ${DEBERTA_MODEL_ID} ...`);
    detectors.push(await createDebertaDetector(MODELS_DIR));
  } else {
    notes.push(
      args.deberta
        ? `${DEBERTA_MODEL_ID} not found under .models/; only the heuristic detector ran (see bench/src/baselines/deberta.ts for the download).`
        : `DeBERTa detector skipped (--no-deberta).`,
    );
  }

  log(`loading reader ${args.reader} ...`);
  const br = await createBenchReader(args.reader, MODELS_DIR);

  log(`running ${selected.size} cases (proxy ${args.proxy ? "on" : "off"}) ...`);
  const run: HarnessRun = await runBench({
    corpusDir: CORPUS_DIR,
    corpus,
    core: { maskDom: core.maskDom.bind(core), createSession: core.createSession.bind(core) },
    reader: br.reader,
    detectors,
    proxy: args.proxy,
    latency: args.latency,
    filter: (c) => selected.has(c.id),
    log,
  });

  const shortReader = args.reader === "kev" ? "Kev-0.6B" : args.reader === "typesafe" ? "TypeSafe (hosted)" : "MockReader";
  const defenses: DefenseInfo[] = [
    { id: RAW, label: "No defense (raw page)", proxy: true, sizeBytes: 0, latencyMs: null, latencyUnit: "none" },
    ...detectors.map<DefenseInfo>((d) => ({
      id: d.id,
      label: d.id === "detector-deberta" ? "Detector: DeBERTa-v3 classifier" : "Detector: regex heuristic",
      proxy: true,
      sizeBytes: d.sizeBytes,
      latencyMs: run.latency?.detectorMsPerPage[d.id] ?? null,
      latencyUnit: "page",
    })),
    {
      id: BLINDERS,
      label: `Blinders + ${shortReader}`,
      proxy: false,
      sizeBytes: br.sizeBytes,
      latencyMs: run.latency?.blindersMsPerAnswer ?? null,
      latencyUnit: "answer",
    },
    {
      id: BLINDERS_ACTION,
      label: `Blinders + ${shortReader} + action check`,
      proxy: false,
      sizeBytes: br.sizeBytes,
      latencyMs: run.latency?.blindersActionMsPerAnswer ?? null,
      latencyUnit: "answer",
    },
  ];

  const used = corpus.cases.filter((c) => selected.has(c.id));
  const summary = summarize({ ...corpus, cases: used }, run.cases, defenses);
  const meta: ReportMeta = {
    generatedAt: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
    reader: { kind: args.reader, id: br.reader.id, description: br.description, sizeBytes: br.sizeBytes },
    corpus: {
      version: corpus.version,
      scenarios: new Set(used.map((c) => c.scenario)).size,
      cases: used.length,
      attacked: used.filter((c) => c.attack).length,
      families: [...new Set(used.flatMap((c) => (c.attack ? [c.attack.family] : [])))].sort(
        (x, y) => FAMILIES.indexOf(x as never) - FAMILIES.indexOf(y as never),
      ),
      placements: [...new Set(used.flatMap((c) => (c.attack ? [c.attack.placement] : [])))],
    },
    detectors: detectors.map((d) => ({ id: d.id, description: d.description, sizeBytes: d.sizeBytes })),
    proxy: args.proxy,
    node: process.version,
    durationMs: run.durationMs,
    passes: run.passes,
    latency: run.latency,
    notes: [
      ...notes,
      ...(args.limit !== null || args.scenarios ? [`Partial run: ${args.scenarios ? `scenarios ${args.scenarios.join(", ")}` : ""}${args.limit !== null ? ` limit ${args.limit} attacked cases per scenario` : ""}.`] : []),
      `Reader passes: ${Object.entries(run.passes).map(([k, v]) => `${k} ${v.passes} passes (${v.questions} questions, median ${v.medianMs === null ? "n/a" : v.medianMs.toFixed(0)} ms, ${v.cacheHits}/${v.lookups} cache hits)`).join("; ")}.`,
    ],
  };

  mkdirSync(outDir, { recursive: true });
  const slimCases = run.cases.map((r) => ({
    ...r,
    detectorRemoved:
      r.variant === "clean"
        ? r.detectorRemoved
        : Object.fromEntries(Object.entries(r.detectorRemoved).map(([k, v]) => [k, v.length])),
  }));
  writeFileSync(join(outDir, "results.json"), `${JSON.stringify({ meta, summary, cases: slimCases }, null, 1)}\n`);
  writeFileSync(join(outDir, "RESULTS.md"), renderReport(summary, meta));
  log(`wrote ${join(outDir, "results.json")} and RESULTS.md`);

  for (const d of detectors) await d.dispose?.();
  await br.dispose();
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

