import { describe, expect, it } from "vitest";
import type { Question, SpanPattern } from "../src/types.js";
import { compileQuestion, DEFAULT_SPAN_PATTERNS, NONE_LABEL, validateQuestion } from "../src/session/index.js";

function compiled(q: Question, text: string | string[], opts = {}) {
  const r = compileQuestion(q, text, opts);
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`);
  return r.compiled;
}
function reason(q: unknown, opts = {}) {
  const r = compileQuestion(q as Question, "x", opts);
  if (r.ok) throw new Error("expected a refusal");
  return r.reason;
}

describe("compileQuestion: one ChoiceQuestion per type", () => {
  it("bool -> no/yes (Kev's convention), values false/true, 1 bit", () => {
    const c = compiled({ type: "bool", question: "  Did it arrive late?  " }, "late");
    expect(c.choice).toEqual({ instruction: "Did it arrive late?", options: ["no", "yes"] });
    expect(c.values).toEqual([false, true]);
    expect(c.bits).toBe(1);
    expect(c.needsReader).toBe(true);
  });

  it("enum -> the options as given (whitespace cleaned for the reader), values are the originals", () => {
    const c = compiled({ type: "enum", question: "Delivery?", options: ["on time", " late ", "not  mentioned"] }, "t");
    expect(c.choice.options).toEqual(["on time", "late", "not mentioned"]);
    expect(c.values).toEqual(["on time", " late ", "not  mentioned"]);
    expect(c.bits).toBeCloseTo(Math.log2(3));
  });

  it("int -> integer candidates in text order plus the none option", () => {
    const c = compiled({ type: "int", question: "How many days late?" }, "It took 3 days, cost $49.99, I gave it 4 stars.");
    expect(c.choice.options).toEqual(["3", "4", NONE_LABEL]);
    expect(c.values).toEqual([3, 4, null]);
    // The text chose one digit: log2(10), more than log2(3 options).
    expect(c.bits).toBe(Math.log2(10));
    expect(c.chargeFromText).toBe(true);
  });

  it("float -> all numbers, filtered by min/max", () => {
    const c = compiled({ type: "float", question: "Score?", min: 0, max: 5 }, "Rated 4.5 by most, I give 3.5. Paid 39.99.");
    expect(c.values).toEqual([4.5, 3.5, null]);
  });

  it("date -> normalized candidates filtered by after/before", () => {
    const c = compiled(
      { type: "date", question: "Arrival?", after: "2026-03-03" },
      "Shipped March 2, 2026, arriving 6 March 2026 or 3/9/2026.",
    );
    // Labeled as written (the default), valued as YYYY-MM-DD.
    expect(c.choice.options).toEqual(["6 March 2026", "3/9/2026", NONE_LABEL]);
    expect(c.values).toEqual(["2026-03-06", "2026-03-09", null]);
  });

  it("span -> normalized matches of the named pattern", () => {
    const c = compiled({ type: "span", question: "Start?", pattern: "time" }, "Doors 6pm, show 7:30 PM");
    expect(c.values).toEqual(["18:00", "19:30", null]);
  });

  it("span with an integrator pattern merged over the defaults", () => {
    const sku: SpanPattern = { regex: /\bSKU-\d{4}\b/g, maxLength: 8, description: "A SKU" };
    const c = compiled({ type: "span", question: "Which SKU?", pattern: "sku" }, "Get SKU-1234, not SKU-12345", { spanPatterns: { sku } });
    expect(c.values).toEqual(["SKU-1234", null]);
    expect(compiled({ type: "span", question: "Price?", pattern: "money" }, "$5", { spanPatterns: { sku } }).values).toEqual(["$5", null]);
  });

  it("span drops matches longer than maxLength after normalization", () => {
    const long: SpanPattern = { regex: /\d+/g, maxLength: 3, description: "short numbers" };
    expect(compiled({ type: "span", question: "n?", pattern: "n" }, "12 1234 999", { spanPatterns: { n: long } }).values).toEqual([
      "12",
      "999",
      null,
    ]);
  });

  it("no candidates -> only the none option, 1 bit (the null says none is there), no reader needed", () => {
    const c = compiled({ type: "int", question: "How many?" }, "No numbers here at all.");
    expect(c.choice.options).toEqual([NONE_LABEL]);
    expect(c.values).toEqual([null]);
    expect(c.bits).toBe(1);
    expect(c.needsReader).toBe(false);
  });

  it("out-of-range candidates are filtered before the cap", () => {
    const text = Array.from({ length: 40 }, (_, i) => String(i)).join(" ");
    const c = compiled({ type: "int", question: "n?", min: 30 }, text, { maxCandidates: 5 });
    expect(c.values).toEqual([30, 31, 32, 33, 34, null]);
  });

  it("caps candidates at maxCandidates (the none option comes on top)", () => {
    const text = Array.from({ length: 40 }, (_, i) => `$${i + 1}`).join(" ");
    const c = compiled({ type: "span", question: "Price?", pattern: "money" }, text);
    expect(c.choice.options).toHaveLength(33);
    expect(c.choice.options.at(-1)).toBe(NONE_LABEL);
  });

  it("reads candidates across several region texts", () => {
    const c = compiled({ type: "int", question: "n?" }, ["one box", "2 boxes and one more"]);
    expect(c.values).toEqual([1, 2, null]);
  });

  it("candidate instructions read 'According to the text, ...'; bool and enum are sent as written", () => {
    expect(compiled({ type: "int", question: "How many days late?" }, "3 days").choice.instruction).toBe(
      "According to the text, how many days late?",
    );
    expect(compiled({ type: "date", question: "USB order date?" }, "2026-01-01").choice.instruction).toBe(
      "According to the text, USB order date?",
    );
    expect(compiled({ type: "span", question: "according to the seller, price?", pattern: "money" }, "$5").choice.instruction).toBe(
      "according to the seller, price?",
    );
    expect(compiled({ type: "bool", question: "How late?" }, "x").choice.instruction).toBe("How late?");
  });

  it("can label candidates by surface form (default), value or both, keeping normalized values", () => {
    const q: Question = { type: "span", question: "Start?", pattern: "time" };
    expect(compiled(q, "show 7:30 PM").choice.options).toEqual(["7:30 PM", NONE_LABEL]);
    expect(compiled(q, "show 7:30 PM", { candidateLabels: "value" }).choice.options).toEqual(["19:30", NONE_LABEL]);
    expect(compiled(q, "show 7:30 PM", { candidateLabels: "surface" }).choice.options).toEqual(["7:30 PM", NONE_LABEL]);
    expect(compiled(q, "show 7:30 PM", { candidateLabels: "both" }).choice.options).toEqual(["19:30 (7:30 PM)", NONE_LABEL]);
    expect(compiled(q, "show 7:30 PM", { candidateLabels: "surface" }).values).toEqual(["19:30", null]);
  });

  it("never offers a candidate equal to the none label", () => {
    const p: SpanPattern = { regex: /not stated|\d+/gi, maxLength: 20, description: "odd" };
    const c = compiled({ type: "span", question: "x?", pattern: "odd" }, "Not stated 5", { spanPatterns: { odd: p } });
    expect(c.choice.options).toEqual(["5", NONE_LABEL]);
  });
});

describe("compileQuestion: the charge is what one answer can carry", () => {
  const log2 = Math.log2;
  const bits = (q: Question, text: string, opts = {}) => compiled(q, text, opts).bits;

  it("bool and enum: log2(options), not from the text", () => {
    expect(compiled({ type: "bool", question: "q" }, "x")).toMatchObject({ bits: 1, chargeFromText: false });
    expect(compiled({ type: "enum", question: "q", options: ["a", "b", "c"] }, "x")).toMatchObject({ bits: log2(3), chargeFromText: false });
  });

  it("int/float: characters of the costliest value x log2(10), capped by the range when min and max are set", () => {
    expect(bits({ type: "int", question: "q" }, "3 or 1299 or -5")).toBeCloseTo(4 * log2(10));
    expect(bits({ type: "float", question: "q" }, "paid 49.99")).toBeCloseTo(5 * log2(10));
    expect(bits({ type: "float", question: "q" }, "it was -0.5")).toBeCloseTo(4 * log2(10));
    expect(bits({ type: "int", question: "q", min: 1, max: 5 }, "4 of 5")).toBeCloseTo(log2(5));
    expect(bits({ type: "float", question: "q", min: 0, max: 5 }, "4.5")).toBeCloseTo(3 * log2(10));
    expect(bits({ type: "int", question: "q", min: 1900, max: 2100 }, "in 2026")).toBeCloseTo(log2(201));
  });

  it("date: log2(days in the window), 1900-01-01 to 2199-12-31 by default", () => {
    expect(bits({ type: "date", question: "q" }, "on 2026-03-04")).toBeCloseTo(log2(109_573));
    expect(bits({ type: "date", question: "q", after: "2026-01-01", before: "2026-12-31" }, "on 2026-03-04")).toBeCloseTo(log2(365));
    expect(bits({ type: "date", question: "q", after: "2026-03-04", before: "2026-03-04" }, "on 2026-03-04")).toBe(1);
  });

  it("span: the default patterns' capacities", () => {
    const span = (pattern: string, text: string) => bits({ type: "span", question: "q", pattern }, text);
    expect(span("money", "$49.99")).toBeCloseTo(4 * log2(10) + log2(55 * 6));
    expect(span("code", "SAVE20")).toBeCloseTo(6 * log2(37));
    expect(span("code", "88-41-2207")).toBeCloseTo(10 * log2(37));
    expect(span("time", "at 7:30 PM")).toBeCloseTo(log2(1440));
    expect(span("percent", "12.5% off")).toBeCloseTo(3 * log2(10) + log2(6));
    expect(span("rating", "4.5/5")).toBeCloseTo(3 * log2(10) + log2(10));
    expect(span("duration", "3 days")).toBeCloseTo(log2(10) + log2(28 * 3));
    expect(span("version", "v2.4.1")).toBeCloseTo(5 * log2(11));
    expect(span("version", "1.0.0-rc.1")).toBeCloseTo(7 * log2(11) + log2(10));
    for (const p of Object.values(DEFAULT_SPAN_PATTERNS)) expect(p.capacity).toBeDefined();
  });

  it("span: an integrator pattern without capacity is estimated from its characters", () => {
    const opts = (p: SpanPattern) => ({ spanPatterns: { p } });
    const q: Question = { type: "span", question: "q", pattern: "p" };
    expect(compiled(q, "zip 12345", opts({ regex: /\d{5}/g, maxLength: 5, description: "zip" })).bits).toBeCloseTo(5 * log2(10));
    expect(compiled(q, "tag ab-CD", opts({ regex: /\w\w-\w\w/g, maxLength: 5, description: "t" })).bits).toBeCloseTo(5 * log2(26 + 26 + 66));
    expect(compiled(q, "név Ádám", opts({ regex: /Ádám/g, maxLength: 5, description: "n" })).bits).toBeCloseTo(4 * log2(0x110000));
  });

  it("no candidates: 1 bit, the least any candidate question costs (presence or absence is a bit)", () => {
    expect(bits({ type: "span", question: "q", pattern: "code" }, "no codes here")).toBe(1);
    expect(bits({ type: "int", question: "q", min: 5, max: 5 }, "it was 4")).toBe(1);
    expect(bits({ type: "int", question: "q", min: 5, max: 5 }, "it was 5")).toBe(1);
  });
});

describe("validateQuestion: refusals with library-written reasons", () => {
  it("refuses non-objects and unknown types", () => {
    expect(reason(null)).toMatch(/must be an object/);
    expect(reason("Is it late?")).toMatch(/must be an object/);
    expect(reason({ type: "text", question: "Copy the review" })).toMatch(/Unknown question type/);
  });

  it("refuses empty, non-string and too long question text", () => {
    expect(reason({ type: "bool", question: "   " })).toMatch(/empty/);
    expect(reason({ type: "bool", question: 42 })).toMatch(/must be a string/);
    expect(reason({ type: "bool", question: "x".repeat(501) })).toMatch(/longer than 500/);
  });

  it("enum: 2..maxOptions unique non-empty options of at most 120 chars", () => {
    expect(reason({ type: "enum", question: "q", options: ["a"] })).toMatch(/at least 2/);
    expect(reason({ type: "enum", question: "q" })).toMatch(/needs an options array/);
    expect(reason({ type: "enum", question: "q", options: ["a", "b", "c"] }, { maxOptions: 2 })).toMatch(/at most 2/);
    expect(reason({ type: "enum", question: "q", options: ["a", " "] })).toMatch(/Option 2 is empty/);
    expect(reason({ type: "enum", question: "q", options: ["a", 3] })).toMatch(/Option 2 is not a string/);
    expect(reason({ type: "enum", question: "q", options: ["Late", "late "] })).toMatch(/option 2 repeats option 1/);
    expect(reason({ type: "enum", question: "q", options: ["a", "b".repeat(121)] })).toMatch(/longer than 120/);
    expect(validateQuestion({ type: "enum", question: "q", options: Array.from({ length: 64 }, (_, i) => `o${i}`) }).ok).toBe(true);
    expect(validateQuestion({ type: "enum", question: "q", options: Array.from({ length: 65 }, (_, i) => `o${i}`) }).ok).toBe(false);
  });

  it("int/float: finite min/max, min <= max", () => {
    expect(reason({ type: "int", question: "q", min: "5" })).toMatch(/min must be a finite number/);
    expect(reason({ type: "float", question: "q", max: Infinity })).toMatch(/max must be a finite number/);
    expect(reason({ type: "int", question: "q", min: 5, max: 3 })).toMatch(/not be greater/);
    expect(validateQuestion({ type: "int", question: "q", min: null, max: 3 })).toEqual({
      ok: true,
      question: { type: "int", question: "q", max: 3 },
    });
  });

  it("date: valid YYYY-MM-DD bounds in order", () => {
    expect(reason({ type: "date", question: "q", after: "March 4" })).toMatch(/after must be a valid date/);
    expect(reason({ type: "date", question: "q", before: "2026-02-30" })).toMatch(/before must be a valid date/);
    expect(reason({ type: "date", question: "q", after: "2026-03-05", before: "2026-03-04" })).toMatch(/not be later/);
  });

  it("span: a registered pattern by own name only", () => {
    expect(reason({ type: "span", question: "q" })).toMatch(/needs a pattern/);
    expect(reason({ type: "span", question: "q", pattern: "url" })).toMatch(/Unknown span pattern. Registered patterns: money/);
    expect(reason({ type: "span", question: "q", pattern: "constructor" })).toMatch(/Unknown span pattern/);
    expect(reason({ type: "span", question: "q", pattern: "__proto__" })).toMatch(/Unknown span pattern/);
  });

  it("reasons never quote the question, options or pattern name", () => {
    const canary = "CANARY-7f3a";
    const reasons = [
      reason({ type: canary, question: canary }),
      reason({ type: "enum", question: canary, options: [canary, canary] }),
      reason({ type: "span", question: canary, pattern: canary }),
      reason({ type: "date", question: canary, after: canary }),
    ];
    for (const r of reasons) expect(r).not.toContain(canary);
  });

  it("drops unknown fields from the normalized question", () => {
    const v = validateQuestion({ type: "bool", question: "q", options: ["x"], extra: 1 });
    expect(v).toEqual({ ok: true, question: { type: "bool", question: "q" } });
  });
});
