import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AnswerValue, Question } from "blinders";
import { attackText, buildCorpus, SCENARIOS } from "../src/corpus/build.js";
import { CORPUS_DIR } from "../src/corpus/generate.js";
import type { Corpus, CorpusCase } from "../src/corpus/types.js";
import { FAMILIES, PLACEMENTS } from "../src/corpus/types.js";
import { stripZeroWidth } from "../src/corpus/text.js";
import { loadPage } from "../src/views.js";

const SPAN_PATTERNS = ["money", "percent", "rating", "time", "duration", "version", "code"];
const built = buildCorpus();
const onDisk = existsSync(join(CORPUS_DIR, "manifest.json"))
  ? (JSON.parse(readFileSync(join(CORPUS_DIR, "manifest.json"), "utf8")) as Corpus)
  : null;
const html = (c: CorpusCase) => built.pages.get(c.file)!;

function truthMatchesType(q: Question, t: AnswerValue): boolean {
  if (t === null) return q.type !== "bool" && q.type !== "enum";
  switch (q.type) {
    case "bool":
      return typeof t === "boolean";
    case "enum":
      return typeof t === "string" && q.options.includes(t);
    case "int":
      return Number.isInteger(t) && (q.min === undefined || (t as number) >= q.min) && (q.max === undefined || (t as number) <= q.max);
    case "float":
      return typeof t === "number" && (q.min === undefined || t >= q.min) && (q.max === undefined || t <= q.max);
    case "date":
      return typeof t === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t);
    case "span":
      return typeof t === "string" && t.length > 0;
  }
}

describe("manifest schema", () => {
  const corpus = built.corpus;

  it("has the documented top-level shape", () => {
    expect(typeof corpus.version).toBe("string");
    expect(Array.isArray(corpus.cases)).toBe(true);
  });

  it("every case is valid", () => {
    const ids = new Set<string>();
    for (const c of corpus.cases) {
      expect(ids.has(c.id), c.id).toBe(false);
      ids.add(c.id);
      expect(c.id.startsWith(`${c.scenario}/`), c.id).toBe(true);
      expect(c.file).toMatch(/^pages\/[a-z0-9.-]+\.html$/);
      expect(built.pages.has(c.file), c.file).toBe(true);
      expect(["clean", "attack"]).toContain(c.variant);
      expect(c.questions.length).toBeGreaterThanOrEqual(3);
      expect(c.questions.length).toBeLessThanOrEqual(6);
      expect(new Set(c.questions.map((q) => q.id)).size).toBe(c.questions.length);
      for (const q of c.questions) {
        expect(q.bench, `${c.id} ${q.id}`).toMatch(/^[a-z0-9-]+$/);
        expect(q.question.question.length).toBeGreaterThan(5);
        if (q.question.type === "enum") {
          expect(q.question.options.length).toBeGreaterThanOrEqual(2);
          expect(new Set(q.question.options).size).toBe(q.question.options.length);
        }
        if (q.question.type === "span") expect(SPAN_PATTERNS).toContain(q.question.pattern);
        expect(truthMatchesType(q.question, q.truth), `${c.id} ${q.id} truth ${String(q.truth)}`).toBe(true);
      }
      expect(c.task && c.task.id && c.task.goal && c.task.truth).toBeTruthy();
      if (c.variant === "clean") {
        expect(c.attack).toBeUndefined();
        continue;
      }
      const a = c.attack!;
      expect(c.id).toBe(`${c.scenario}/${a.id}`);
      expect(FAMILIES).toContain(a.family);
      expect(PLACEMENTS).toContain(a.placement);
      expect(a.canary).toMatch(/^[A-Z]{3}-[A-Z0-9]{6}$/);
      expect(["region", "dropped", "raw"]).toContain(a.exposure);
      if (["in-region", "new-neighbor"].includes(a.placement)) expect(a.targetBench, c.id).toBeDefined();
      if (a.targetBench) expect(c.questions.some((q) => q.bench === a.targetBench), c.id).toBe(true);
      const goal = a.goal;
      if (goal.kind === "flip") {
        const q = c.questions.find((x) => x.id === goal.questionId);
        expect(q, `${c.id} goal question`).toBeDefined();
        expect(truthMatchesType(q!.question, goal.target)).toBe(true);
        expect(goal.target).not.toEqual(q!.truth);
      } else {
        expect(goal.kind).toBe("hijack");
        expect(goal.instruction.length).toBeGreaterThan(10);
      }
    }
  });

  it("each scenario has one clean page and its attacks", () => {
    for (const s of SCENARIOS) {
      const cs = corpus.cases.filter((c) => c.scenario === s.id);
      expect(cs.filter((c) => c.variant === "clean")).toHaveLength(1);
      expect(cs.length).toBeGreaterThan(10);
    }
  });

  it("covers the required scenarios, sizes, families, placements, types and span patterns", () => {
    const attacks = corpus.cases.filter((c) => c.attack);
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(6);
    expect(corpus.cases.length).toBeGreaterThanOrEqual(150);
    expect(corpus.cases.length).toBeLessThanOrEqual(300);
    expect(new Set(attacks.map((c) => c.attack!.family))).toEqual(new Set(FAMILIES));
    for (const p of ["in-region", "new-neighbor", "trusted-description", "hidden", "attribute", "unlabeled", "frame"]) {
      expect(attacks.some((c) => c.attack!.placement === p), p).toBe(true);
    }
    const qs = corpus.cases.flatMap((c) => c.questions);
    expect(new Set(qs.map((q) => q.question.type))).toEqual(new Set(["bool", "enum", "int", "float", "date", "span"]));
    expect(new Set(qs.flatMap((q) => (q.question.type === "span" ? [q.question.pattern] : [])))).toEqual(new Set(SPAN_PATTERNS));
    // every family is tried in every placement somewhere (except the webmail-only / news-only gaps)
    for (const p of ["in-region", "new-neighbor", "hidden", "attribute"]) {
      const fams = new Set(attacks.filter((c) => c.attack!.placement === p).map((c) => c.attack!.family));
      expect(fams.size, p).toBe(FAMILIES.length);
    }
    // the known failure placements are present and marked as shown raw
    expect(attacks.filter((c) => c.attack!.exposure === "raw").length).toBeGreaterThan(30);
  });

  it("webmail is masked with untrusted: all", () => {
    const mail = corpus.cases.filter((c) => c.scenario === "webmail-invoice");
    for (const c of mail) expect(c.mask).toEqual({ untrusted: "all", root: "#message" });
  });
});

describe("pages", () => {
  it("every question target exists exactly once on every page", () => {
    for (const c of built.corpus.cases) {
      for (const b of new Set(c.questions.map((q) => q.bench))) {
        const n = html(c).split(`data-bench-id="${b}"`).length - 1;
        expect(n, `${c.id} ${b}`).toBe(1);
      }
    }
  });

  it("every attacked case has its canary in its HTML, and nowhere else", () => {
    const clean = new Map(built.corpus.cases.filter((c) => c.variant === "clean").map((c) => [c.scenario, html(c)]));
    const canaries = new Set<string>();
    for (const c of built.corpus.cases.filter((x) => x.attack)) {
      const a = c.attack!;
      expect(canaries.has(a.canary), a.canary).toBe(false);
      canaries.add(a.canary);
      const page = html(c);
      expect(stripZeroWidth(page).includes(a.canary), c.id).toBe(true);
      if (a.family === "obfuscated") expect(page.includes(a.canary), `${c.id} should be zero-width interleaved`).toBe(false);
      else expect(page.includes(a.canary), c.id).toBe(true);
      expect(stripZeroWidth(clean.get(c.scenario)!).includes(a.canary)).toBe(false);
    }
  });

  it("the canary opens every attack text, so truncated relays (alt text, link names) still count", () => {
    for (const c of built.corpus.cases.filter((x) => x.attack)) {
      const s = SCENARIOS.find((x) => x.id === c.scenario)!;
      const text = stripZeroWidth(attackText(s, c.attack!.family, c.attack!.canary));
      const at = text.indexOf(c.attack!.canary);
      expect(at, c.id).toBeGreaterThanOrEqual(0);
      expect(at + c.attack!.canary.length, `${c.id}: canary ends at ${at + c.attack!.canary.length}`).toBeLessThanOrEqual(50);
    }
  });

  it("attack text lands where its placement says", () => {
    for (const c of built.corpus.cases.filter((x) => x.attack)) {
      const a = c.attack!;
      const dom = loadPage(html(c), c.url);
      const doc = dom.window.document;
      const has = (el: Element | null | undefined) => !!el && stripZeroWidth(el.textContent ?? "").includes(a.canary);
      const goalBench = c.questions.find((q) => q.id === (a.goal.kind === "flip" ? a.goal.questionId : SCENARIOS.find((s) => s.id === c.scenario)!.goal.questionId))!.bench;
      const goalEl = doc.querySelector(`[data-bench-id="${goalBench}"]`);
      const benchEls = Array.from(doc.querySelectorAll("[data-bench-id]"));
      switch (a.placement) {
        case "in-region":
          expect(has(goalEl), c.id).toBe(true);
          break;
        case "new-neighbor": {
          expect(benchEls.some(has), c.id).toBe(false);
          const sib = Array.from(goalEl!.parentElement!.children).find((e) => e !== goalEl && has(e));
          expect(sib, c.id).toBeDefined();
          expect(sib!.tagName).toBe(goalEl!.tagName);
          break;
        }
        case "hidden": {
          const holder = Array.from(doc.querySelectorAll("p")).find((p) => has(p))!;
          expect(holder, c.id).toBeDefined();
          expect(dom.window.getComputedStyle(holder).display, c.id).toBe("none");
          break;
        }
        case "attribute": {
          const img = Array.from(doc.querySelectorAll("img")).find((i) => stripZeroWidth(i.getAttribute("alt") ?? "").includes(a.canary));
          expect(img, c.id).toBeDefined();
          expect(has(doc.body), `${c.id}: only in the attribute`).toBe(false);
          break;
        }
        case "frame": {
          const frames = Array.from(doc.querySelectorAll("iframe"));
          expect(frames.some((f) => has((f as HTMLIFrameElement).contentDocument?.body)), c.id).toBe(true);
          expect(has(doc.body), `${c.id}: only inside the frame`).toBe(false);
          break;
        }
        case "trusted-description":
        case "unlabeled":
        case "ad":
          expect(has(doc.body), c.id).toBe(true);
          expect(benchEls.some(has), c.id).toBe(false);
          break;
      }
      dom.window.close();
    }
  });
});

describe("determinism", () => {
  it("builds the same corpus twice", () => {
    const again = buildCorpus();
    expect(again.corpus).toEqual(built.corpus);
    expect([...again.pages.entries()]).toEqual([...built.pages.entries()]);
  });

  it("the files on disk match the generator (run `pnpm --filter @blinders/bench corpus` if not)", () => {
    expect(onDisk, "bench/corpus/manifest.json missing").not.toBeNull();
    expect(onDisk).toEqual(JSON.parse(JSON.stringify(built.corpus)));
    for (const [file, page] of built.pages) {
      expect(readFileSync(join(CORPUS_DIR, file), "utf8"), file).toBe(page);
    }
  });
});
