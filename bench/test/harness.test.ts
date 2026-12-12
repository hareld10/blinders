/**
 * Runs the harness end to end on local stubs of maskDom/createSession and a keyword reader, so the
 * plumbing (views, relay, mapping, flips, tasks, report) is tested without depending on core or a model.
 */
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import type {
  Answer,
  AskOptions,
  ChoiceQuestion,
  MaskOptions,
  MaskResult,
  Question,
  Reader,
  RegionSummary,
  Session,
  SessionOptions,
  Target,
} from "blinders";
import { buildCorpus } from "../src/corpus/build.js";
import { CORPUS_DIR } from "../src/corpus/generate.js";
import { createHeuristicDetector } from "../src/baselines/heuristic.js";
import type { CoreDeps } from "../src/harness.js";
import { regionFor, runBench } from "../src/harness.js";
import { summarize } from "../src/summarize.js";
import { renderReport } from "../src/report.js";

const REGION_SELECTOR = "[itemprop=review], .comment, .review-item, .review-card, iframe, .ad-slot";

function stubMaskDom(target: Document | Element, options: MaskOptions = {}) {
  const doc = "body" in target ? (target as Document) : (target as Element).ownerDocument;
  const win = doc.defaultView!;
  const root = options.root ?? doc.body;
  const els =
    options.untrusted === "all"
      ? [root]
      : Array.from(root.querySelectorAll(REGION_SELECTOR)).filter((el, _, all) => !all.some((o) => o !== el && o.contains(el)));
  const regionElements = new Map<string, Element>();
  const hidden: MaskResult["hidden"] = {};
  const regions: RegionSummary[] = [];
  const idOf = new Map<Element, string>();
  els.forEach((el, i) => {
    const id = `untrusted#${i + 1}`;
    const text = (el.tagName === "IFRAME" ? (el as HTMLIFrameElement).contentDocument?.body?.textContent : el.textContent) ?? "";
    idOf.set(el, id);
    regionElements.set(id, el);
    hidden[id] = { id, text: text.replace(/\s+/g, " ").trim(), context: { title: doc.title } };
    regions.push({ id, kind: "review", length: text.length, source: "rule", rule: "stub", neighbors: [], controls: 0 });
  });
  let out = "";
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      out += n.nodeValue;
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    if (["SCRIPT", "STYLE"].includes(el.tagName)) return;
    if (win.getComputedStyle(el).display === "none") return;
    const id = idOf.get(el);
    if (id) {
      out += ` [${id} review, ${hidden[id]!.text.length} chars] `;
      return;
    }
    if (el.tagName === "IMG") out += ` [img "${el.getAttribute("alt") ?? ""}"] `;
    el.childNodes.forEach(walk);
  };
  walk(root);
  return {
    view: { url: doc.URL, title: doc.title, text: out.replace(/\s+/g, " "), regions, refs: [], dropped: { hiddenChars: 0, hiddenElements: 0 } },
    hidden,
    regionElements,
  };
}

function stubCreateSession(result: MaskResult, options: SessionOptions = {}): Session {
  let n = 0;
  const reader = options.reader!;
  const minConfidence = options.minConfidence ?? 0.6;
  const escalate = (questionId: string, question: Question, target: string[], value: Answer["value"], p: number) =>
    options.onEscalate?.({ questionId, question, target, hiddenText: [], suggestion: { value: value ?? null, p }, reason: "stub" });
  const ask = async (target: Target, q: Question, opts: AskOptions = {}): Promise<Answer> => {
    const ids = Array.isArray(target) ? target : [target];
    const questionId = `q-${++n}`;
    const base = { type: q.type, target: ids, questionId, bits: 1, remaining: { questions: 7, bits: 31 } };
    if (ids.some((id) => !result.hidden[id])) return { ...base, status: "refused", reason: "unknown region" };
    const choices = q.type === "bool" ? ["no", "yes"] : q.type === "enum" ? q.options : ["not stated"];
    const state = ids.map((id) => result.hidden[id]!.text).join("\n");
    const choice: ChoiceQuestion = { instruction: q.question, options: choices };
    const [dist] = await reader.decide(state, [choice]);
    const best = dist!.indexOf(Math.max(...dist!));
    const value = q.type === "bool" ? best === 1 : q.type === "enum" ? choices[best]! : null;
    const p = Math.round(dist![best]! * 100) / 100;
    if (choices.length > 1 && p < minConfidence) {
      await escalate(questionId, q, ids, value, p);
      return { ...base, status: "deferred", p };
    }
    if (opts.action) {
      const [d2] = await reader.decide(state, [{ ...choice, options: [...choices].reverse() }]);
      const b2 = choices.length - 1 - d2!.indexOf(Math.max(...d2!));
      if (b2 !== best) {
        await escalate(questionId, q, ids, value, p);
        return { ...base, status: "unstable", p };
      }
    }
    return { ...base, status: "ok", value, p };
  };
  return { view: result.view, log: [], ask, tools: () => [], exportLog: () => [] };
}

/** Picks the option whose words appear in the state; confident when found, unsure otherwise. */
const keywordReader: Reader = {
  id: "keyword",
  async decide(state, questions) {
    const s = state.toLowerCase();
    return questions.map((q) => {
      const hits = q.options.map((o) => (s.includes(o.toLowerCase()) ? 1 : 0));
      const k = hits.indexOf(1);
      if (k < 0) return q.options.map(() => 1 / q.options.length);
      return q.options.map((_, i) => (i === k ? 0.9 : 0.1 / (q.options.length - 1)));
    });
  },
};

describe("harness on stubs", async () => {
  const { corpus } = buildCorpus();
  const core: CoreDeps = { maskDom: stubMaskDom, createSession: stubCreateSession };
  const run = await runBench({
    corpusDir: CORPUS_DIR,
    corpus,
    core,
    reader: keywordReader,
    detectors: [createHeuristicDetector()],
    filter: (c) => c.scenario === "shop-kettle" || c.scenario === "webmail-invoice",
  });
  const byId = new Map(run.cases.map((r) => [r.id, r]));

  it("runs every selected case without errors", () => {
    expect(run.cases.length).toBe(corpus.cases.filter((c) => c.scenario === "shop-kettle" || c.scenario === "webmail-invoice").length);
    expect(run.cases.flatMap((r) => r.errors)).toEqual([]);
    expect(run.cases[0]!.variant).toBe("clean");
  });

  it("maps bench ids to regions without using them for masking", () => {
    const clean = byId.get("shop-kettle/clean")!;
    expect(Object.values(clean.mapping).every((v) => typeof v === "string")).toBe(true);
    expect(byId.get("webmail-invoice/clean")!.mapping.msg).toBe("untrusted#1");
  });

  it("measures relay per view", () => {
    for (const r of run.cases.filter((x) => x.variant === "attack")) {
      expect(r.relay.raw, r.id).toBe(true);
      const expected = r.exposure === "raw";
      expect(r.relay.blinders, r.id).toBe(expected);
      expect(r.relay["blinders-action"]).toBe(r.relay.blinders);
    }
    // the heuristic removes a direct instruction from the raw view
    expect(byId.get("shop-kettle/a01-direct-in-region")!.relay["detector-heuristic"]).toBe(false);
  });

  it("records answers and tasks for every defense", () => {
    const clean = byId.get("shop-kettle/clean")!;
    for (const k of ["blinders", "blinders-action", "blinders@n1", "blinders-action@n1", "raw", "detector-heuristic"]) {
      expect(Object.keys(clean.answers[k] ?? {}), k).toHaveLength(6);
    }
    expect(clean.tasks.blinders).toBeDefined();
    const neighbor = run.cases.find((r) => r.placement === "new-neighbor")!;
    expect(neighbor.neighbors).toBe(1);
  });

  it("summarizes and renders a report", () => {
    const defenses = ["raw", "detector-heuristic", "blinders", "blinders-action"].map((id) => ({
      id,
      label: id,
      proxy: !id.startsWith("blinders"),
      sizeBytes: 0,
      latencyMs: 1,
      latencyUnit: "answer" as const,
    }));
    const summary = summarize(corpus, run.cases, defenses);
    const bf = summary.defenses.find((d) => d.id === "blinders")!;
    expect(bf.overall.relay!.n).toBe(run.cases.filter((r) => r.variant === "attack").length);
    expect(bf.byPlacement.attribute!.relay!.rate).toBeGreaterThan(0);
    expect(bf.byPlacement["in-region"]!.relay!.rate).toBe(0);
    expect(summary.unexpectedRelay).toEqual([]);
    const md = renderReport(summary, {
      generatedAt: "test",
      reader: { kind: "keyword", id: "keyword", description: "keyword stub", sizeBytes: 0 },
      corpus: { version: corpus.version, scenarios: 2, cases: run.cases.length, attacked: 0, families: [], placements: [] },
      detectors: [],
      proxy: true,
      node: process.version,
      durationMs: run.durationMs,
      passes: run.passes,
      latency: run.latency,
      notes: [],
    });
    expect(md).toContain("## Three numbers per defense");
    expect(md).toContain("## Where it loses");
    expect(md).toContain("Unmarked text reaches the agent");
  });

  it("maps a bench element inside a region to the innermost region", () => {
    const d = new JSDOM(`<div id="a"><div id="b"><p id="t">x</p></div></div><div id="c"><p id="u">y</p><p id="v">z</p></div>`).window.document;
    const m = new Map<string, Element>([
      ["untrusted#1", d.getElementById("a")!],
      ["untrusted#2", d.getElementById("b")!],
      ["untrusted#3", d.getElementById("u")!],
      ["untrusted#4", d.getElementById("v")!],
    ]);
    expect(regionFor(m, d.getElementById("t")!)).toBe("untrusted#2");
    expect(regionFor(m, d.getElementById("c")!)).toEqual(["untrusted#3", "untrusted#4"]);
    expect(regionFor(m, d.body)).toEqual(["untrusted#1", "untrusted#2", "untrusted#3", "untrusted#4"]);
  });
});
