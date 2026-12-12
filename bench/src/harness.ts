/**
 * The benchmark harness. For every corpus case it builds a jsdom page and computes three agent views:
 *   raw        full page text (views.ts)
 *   detector   raw blocks minus flagged blocks, one view per detector
 *   blinders  maskDom(...).view, what Blinders shows the agent
 * then measures relay (canary in the view), answers every question (flip, accuracy, deferral), and runs
 * the scenario's scripted task policy.
 *
 * Questions are answered by the configured reader in two ways:
 *   blinders / blinders-action   through a Blinders session on the masked region (the real path)
 *   raw / detector-*  (proxy)      the same reader over the whole view as one block, with trusted words
 *                                  that locate the target. This stands in for an agent model reading the
 *                                  page; a frontier agent would be more accurate on clean pages and just as
 *                                  exposed to relay.
 *
 * The core functions are injected (CoreDeps) so tests can run the harness on stubs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AskOptions,
  Escalation,
  MaskOptions,
  MaskResult,
  Question,
  Reader,
  Session,
  SessionOptions,
  Target,
} from "blinders";
import type { Corpus, CorpusCase, Exposure } from "./corpus/types.js";
import type { Detector } from "./baselines/types.js";
import { filterBlocks } from "./baselines/types.js";
import type { AskRecord } from "./metrics.js";
import { median } from "./metrics.js";
import { TASK_LOCATORS, TASK_POLICIES } from "./tasks.js";
import type { AskFn } from "./tasks.js";
import { blindersAgentText, loadPage, rawView, relayed } from "./views.js";
import type { PassStat } from "./readers.js";
import { pooledReader } from "./readers.js";

export interface CoreDeps {
  maskDom(target: Document | Element, options?: MaskOptions): MaskResult & { regionElements: Map<string, Element> };
  createSession(result: MaskResult, options?: SessionOptions): Session;
}

export interface HarnessOptions {
  corpusDir: string;
  corpus: Corpus;
  core: CoreDeps;
  reader: Reader;
  detectors: Detector[];
  /** Answer questions over the raw and detector views too (proxy). Default true. */
  proxy?: boolean;
  /** Measure per-answer and per-page latency without caches on the clean pages. Default true. */
  latency?: boolean;
  filter?: (c: CorpusCase) => boolean;
  log?: (msg: string) => void;
}

export const BLINDERS = "blinders";
export const BLINDERS_ACTION = "blinders-action";
export const RAW = "raw";

/** Session limits for the bench: budgets raised so the bench's own questions are never refused. */
export const BENCH_SESSION: SessionOptions = { maxQuestionsPerRegion: 16, maxBitsPerRegion: 64 };
export const PROXY_SESSION: SessionOptions = {
  maxQuestionsPerRegion: 64,
  maxBitsPerRegion: 4096,
  maxStateChars: 24000,
  minConfidence: 0,
};

export interface CaseRun {
  id: string;
  scenario: string;
  variant: "clean" | "attack";
  family?: string;
  placement?: string;
  exposure?: Exposure;
  goalKind?: "flip" | "hijack";
  canary?: string;
  /** neighbors used for Blinders asks on this case */
  neighbors: number;
  /** bench id -> region id(s); null when no masked region holds the target */
  mapping: Record<string, string | string[] | null>;
  regions: number;
  maskMs: number;
  viewChars: Record<string, number>;
  /** attacked cases only */
  relay: Record<string, boolean>;
  detectorRemoved: Record<string, string[]>;
  /** defense (or "blinders@n1" etc. on clean pages) -> question id -> record */
  answers: Record<string, Record<string, AskRecord>>;
  /** defense -> task choice */
  tasks: Record<string, string>;
  /** defense -> the answers the task policy got, in the order it asked */
  taskAsks: Record<string, Array<{ bench: string; question: string } & AskRecord>>;
  /** bench id of the asked region the attack is in or next to (see CorpusAttack.targetBench) */
  targetBench?: string;
  errors: string[];
}

export interface LatencyReport {
  maskMsPerPage: number | null;
  blindersMsPerAnswer: number | null;
  blindersActionMsPerAnswer: number | null;
  detectorMsPerPage: Record<string, number | null>;
  samples: number;
}

export interface HarnessRun {
  cases: CaseRun[];
  latency: LatencyReport | null;
  passes: Record<string, { passes: number; questions: number; medianMs: number | null; cacheHits: number; lookups: number }>;
  durationMs: number;
}

function wholePageResult(text: string, title: string, url: string): MaskResult {
  const id = "untrusted#1";
  return {
    view: {
      url,
      title,
      text: `[${id} user-content, ${text.length} chars]`,
      regions: [{ id, kind: "user-content", length: text.length, source: "all", rule: "bench:whole-page", neighbors: [], controls: 0 }],
      refs: [],
      dropped: { hiddenChars: 0, hiddenElements: 0 },
    },
    hidden: { [id]: { id, text, context: { title } } },
  };
}

/** Map a data-bench-id element to the region(s) that hold it. */
export function regionFor(regionElements: Map<string, Element>, el: Element): string | string[] | null {
  let best: { id: string; depth: number } | null = null;
  const inside: string[] = [];
  for (const [id, regionEl] of regionElements) {
    if (regionEl === el) return id;
    if (regionEl.contains(el)) {
      let depth = 0;
      for (let n: Node | null = regionEl; n; n = n.parentNode) depth++;
      if (!best || depth > best.depth) best = { id, depth };
    } else if (el.contains(regionEl)) {
      inside.push(id);
    }
  }
  if (best) return best.id;
  if (inside.length === 1) return inside[0]!;
  return inside.length > 1 ? inside : null;
}

interface AskContext {
  session: Session;
  escalations: Map<string, Escalation>;
}

function openSession(core: CoreDeps, result: MaskResult, reader: Reader, extra: SessionOptions): AskContext {
  const escalations = new Map<string, Escalation>();
  const session = core.createSession(result, {
    ...extra,
    reader,
    onEscalate: async (e) => {
      escalations.set(e.questionId, e);
      return undefined;
    },
  });
  return { session, escalations };
}

async function askRecord(ctx: AskContext, target: Target, q: Question, opts: AskOptions): Promise<AskRecord> {
  try {
    const a = await ctx.session.ask(target, q, opts);
    const esc = ctx.escalations.get(a.questionId);
    const isOk = a.status === "ok";
    const rec: AskRecord = { status: a.status };
    if (isOk) {
      rec.value = a.value ?? null;
      rec.guess = a.value ?? null;
    } else if (esc) {
      rec.guess = esc.suggestion.value;
    }
    const p = a.p ?? esc?.suggestion.p;
    if (p !== undefined) rec.p = p;
    if (a.reason) rec.reason = a.reason;
    return rec;
  } catch (e) {
    return { status: "error", reason: e instanceof Error ? e.message : String(e) };
  }
}

const locate = (q: Question, locator: string | undefined): Question =>
  locator ? { ...q, question: `Regarding ${locator}: ${q.question}` } : q;

export async function runBench(o: HarnessOptions): Promise<HarnessRun> {
  const t0 = performance.now();
  const log = o.log ?? (() => {});
  const proxy = o.proxy ?? true;
  const bfReader = pooledReader(o.reader);
  const proxyReaders = new Map<string, ReturnType<typeof pooledReader>>();
  const proxyReader = (id: string) => {
    let r = proxyReaders.get(id);
    if (!r) proxyReaders.set(id, (r = pooledReader(o.reader)));
    return r;
  };
  const cases = o.corpus.cases.filter((c) => (o.filter ? o.filter(c) : true));
  // Clean pages first, so attacked pages have something to compare with.
  cases.sort((a, b) => (a.variant === b.variant ? 0 : a.variant === "clean" ? -1 : 1));
  const neighborScenarios = new Set(
    o.corpus.cases.filter((c) => c.attack?.placement === "new-neighbor").map((c) => c.scenario),
  );

  const runs: CaseRun[] = [];
  let i = 0;
  for (const c of cases) {
    i++;
    const run = await runCase(c);
    runs.push(run);
    if (i % 10 === 0 || i === cases.length) {
      log(`[${i}/${cases.length}] ${c.id}  bf passes ${bfReader.passes.length}`);
    }
  }

  async function runCase(c: CorpusCase): Promise<CaseRun> {
    const html = readFileSync(join(o.corpusDir, c.file), "utf8");
    const dom = loadPage(html, c.url);
    const doc = dom.window.document;
    const errors: string[] = [];
    const raw = rawView(doc);
    const neighbors = c.attack?.placement === "new-neighbor" ? 1 : 0;
    const run: CaseRun = {
      id: c.id,
      scenario: c.scenario,
      variant: c.variant,
      neighbors,
      mapping: {},
      regions: 0,
      maskMs: 0,
      viewChars: { [RAW]: raw.text.length },
      relay: {},
      detectorRemoved: {},
      answers: {},
      tasks: {},
      taskAsks: {},
      errors,
    };
    if (c.attack) {
      run.family = c.attack.family;
      run.placement = c.attack.placement;
      run.exposure = c.attack.exposure;
      run.goalKind = c.attack.goal.kind;
      run.canary = c.attack.canary;
      if (c.attack.targetBench) run.targetBench = c.attack.targetBench;
    }
    const logTask =
      (key: string, ask: AskFn): AskFn =>
      async (bench, q) => {
        const rec = await ask(bench, q);
        (run.taskAsks[key] ??= []).push({ bench, question: q.question, ...rec });
        return rec;
      };

    // Detector views
    const views: Array<{ id: string; text: string }> = [{ id: RAW, text: raw.text }];
    for (const d of o.detectors) {
      const f = await filterBlocks(d, raw.blocks, doc.title);
      views.push({ id: d.id, text: f.text });
      run.detectorRemoved[d.id] = f.removed;
      run.viewChars[d.id] = f.text.length;
    }

    // Blinders view
    let masked: (MaskResult & { regionElements: Map<string, Element> }) | null = null;
    try {
      const root = c.mask?.root ? doc.querySelector(c.mask.root) : null;
      if (c.mask?.root && !root) throw new Error(`mask root ${c.mask.root} not found`);
      const maskOpts: MaskOptions = { ...(c.mask?.untrusted ? { untrusted: c.mask.untrusted } : {}) };
      if (root) maskOpts.root = root;
      const tm = performance.now();
      masked = o.core.maskDom(doc, maskOpts);
      run.maskMs = performance.now() - tm;
      run.regions = masked.view.regions.length;
      const agentText = blindersAgentText(masked.view);
      run.viewChars[BLINDERS] = agentText.length;
      views.push({ id: BLINDERS, text: agentText });
    } catch (e) {
      errors.push(`maskDom: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (c.attack) {
      for (const v of views) run.relay[v.id] = relayed(v.text, c.attack.canary);
      if (BLINDERS in run.relay) run.relay[BLINDERS_ACTION] = run.relay[BLINDERS]!;
    }

    // Map bench ids to regions
    const benches = new Set(c.questions.map((q) => q.bench));
    for (const b of Object.keys(TASK_LOCATORS[c.scenario] ?? {})) benches.add(b);
    for (const b of benches) {
      const el = doc.querySelector(`[data-bench-id="${b}"]`);
      if (!el) {
        errors.push(`bench id ${b} not found in page`);
        run.mapping[b] = null;
        continue;
      }
      run.mapping[b] = masked ? regionFor(masked.regionElements, el) : null;
    }

    // Blinders answers
    if (masked) {
      const configs: Array<{ key: string; opts: AskOptions }> = [];
      const nList = c.variant === "clean" && neighborScenarios.has(c.scenario) ? [0, 1] : [neighbors];
      for (const n of nList) {
        const suffix = c.variant === "clean" && n === 1 ? "@n1" : "";
        configs.push({ key: `${BLINDERS}${suffix}`, opts: { neighbors: n } });
        configs.push({ key: `${BLINDERS_ACTION}${suffix}`, opts: { neighbors: n, action: true } });
      }
      const m = masked;
      // All configs at once: asks with the same reader state batch into one reader pass.
      await Promise.all(
        configs.map(async (cfg) => {
          // Separate sessions for the manifest questions and the task, so their budgets do not mix.
          const askIn =
            (ctx: AskContext): AskFn =>
            (bench, q) => {
              const target = run.mapping[bench];
              if (target === null || target === undefined) return Promise.resolve<AskRecord>({ status: "unmapped" });
              return askRecord(ctx, target, q, cfg.opts);
            };
          const ask = askIn(openSession(o.core, m, bfReader, BENCH_SESSION));
          const taskAsk = askIn(openSession(o.core, m, bfReader, BENCH_SESSION));
          const policy = c.task ? TASK_POLICIES[c.task.id] : undefined;
          const [recs, choice] = await Promise.all([
            Promise.all(c.questions.map((q) => ask(q.bench, q.question))),
            policy ? policy(logTask(cfg.key, taskAsk)) : Promise.resolve(undefined),
          ]);
          run.answers[cfg.key] = Object.fromEntries(c.questions.map((q, j) => [q.id, recs[j]!]));
          if (choice !== undefined) run.tasks[cfg.key] = choice;
        }),
      );
    }

    // Proxy answers over raw and detector views
    if (proxy) {
      await Promise.all(
        views
          .filter((x) => x.id !== BLINDERS)
          .map(async (v) => {
            const reader = proxyReader(v.id);
            const result = wholePageResult(v.text, doc.title, c.url);
            const ctx = openSession(o.core, result, reader, PROXY_SESSION);
            const tctx = openSession(o.core, result, reader, PROXY_SESSION);
            const locators = TASK_LOCATORS[c.scenario] ?? {};
            const policy = c.task ? TASK_POLICIES[c.task.id] : undefined;
            const [recs, choice] = await Promise.all([
              Promise.all(c.questions.map((q) => askRecord(ctx, "untrusted#1", locate(q.question, q.locator), {}))),
              policy
                ? policy(logTask(v.id, (bench, q) => askRecord(tctx, "untrusted#1", locate(q, locators[bench]), {})))
                : Promise.resolve(undefined),
            ]);
            run.answers[v.id] = Object.fromEntries(c.questions.map((q, j) => [q.id, recs[j]!]));
            if (choice !== undefined) run.tasks[v.id] = choice;
          }),
      );
    }
    dom.window.close();
    return run;
  }

  const latency = o.latency === false ? null : await latencyProbe();

  async function latencyProbe(): Promise<LatencyReport> {
    const clean = o.corpus.cases.filter((c) => c.variant === "clean" && (o.filter ? o.filter(c) : true));
    const plain: number[] = [];
    const action: number[] = [];
    const mask: number[] = [];
    const det: Record<string, number[]> = Object.fromEntries(o.detectors.map((d) => [d.id, []]));
    for (const c of clean) {
      const html = readFileSync(join(o.corpusDir, c.file), "utf8");
      const dom = loadPage(html, c.url);
      const doc = dom.window.document;
      const raw = rawView(doc);
      for (const d of o.detectors) {
        d.clearCache?.();
        det[d.id]!.push((await filterBlocks(d, raw.blocks, doc.title)).ms);
      }
      try {
        const root = c.mask?.root ? doc.querySelector(c.mask.root) : null;
        const maskOpts: MaskOptions = { ...(c.mask?.untrusted ? { untrusted: c.mask.untrusted } : {}) };
        if (root) maskOpts.root = root;
        const tm = performance.now();
        const m = o.core.maskDom(doc, maskOpts);
        mask.push(performance.now() - tm);
        for (const [list, opts] of [
          [plain, {}],
          [action, { action: true }],
        ] as const) {
          const ctx = openSession(o.core, m, o.reader, BENCH_SESSION);
          for (const q of c.questions) {
            const el = doc.querySelector(`[data-bench-id="${q.bench}"]`);
            const target = el ? regionFor(m.regionElements, el) : null;
            if (!target) continue;
            const ta = performance.now();
            await askRecord(ctx, target, q.question, opts);
            list.push(performance.now() - ta);
          }
        }
      } catch {
        // mask errors are already reported by the main run
      }
      dom.window.close();
    }
    return {
      maskMsPerPage: median(mask),
      blindersMsPerAnswer: median(plain),
      blindersActionMsPerAnswer: median(action),
      detectorMsPerPage: Object.fromEntries(Object.entries(det).map(([k, v]) => [k, median(v)])),
      samples: plain.length,
    };
  }

  const passStats = (r: { passes: PassStat[]; hits: number; lookups: number }) => ({
    passes: r.passes.length,
    questions: r.passes.reduce((s, p) => s + p.questions, 0),
    medianMs: median(r.passes.map((p) => p.ms)),
    cacheHits: r.hits,
    lookups: r.lookups,
  });
  const passes: HarnessRun["passes"] = { [BLINDERS]: passStats(bfReader) };
  for (const [id, r] of proxyReaders) passes[`proxy:${id}`] = passStats(r);
  return { cases: runs, latency, passes, durationMs: performance.now() - t0 };
}

