import { describe, expect, it, vi } from "vitest";
import type { Answer, AnswerValue, BudgetLedger, ChoiceQuestion, Escalation, LogEntry, Question } from "../src/types.js";
import { allocateChars, checkUserValue, createSession, DEFAULT_SPAN_PATTERNS, NONE_LABEL } from "../src/session/index.js";
import type { BoundedSpanPattern, SessionLogEntry } from "../src/session/index.js";
import { createMockReader } from "../src/testing/mock-reader.js";
import { buildMaskResult } from "../src/testing/mask-result.js";

/** Mock fn that puts probability p on the option with this label (rest spread evenly). */
function pick(label: string, p = 0.9) {
  return (_state: string, q: ChoiceQuestion) => {
    const i = q.options.indexOf(label);
    if (i < 0) throw new Error(`no option ${label} in ${q.options.join("|")}`);
    const rest = q.options.length > 1 ? (1 - p) / (q.options.length - 1) : 0;
    return q.options.map((_, j) => (j === i ? p : rest));
  };
}

const round2 = (x: number) => Math.round(x * 100) / 100;

const page = () =>
  buildMaskResult({
    title: "Steel Kettle 1.7L",
    regions: [
      { kind: "review", text: "Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars.", heading: "Customer reviews", group: "r" },
      { kind: "review", text: "Arrived on time. Love it.", heading: "Customer reviews", group: "r" },
      { kind: "review", text: "Kettle stopped working after two weeks.", heading: "Customer reviews", group: "r" },
      { kind: "ad", text: "Buy the Super Kettle now!", heading: "Sponsored" },
      { kind: "comment", text: "No numbers or dates here.", heading: "Questions" },
    ],
  });

describe("ask: every question type", () => {
  it("bool maps yes/no to true/false and rounds p to 1 decimal", async () => {
    const reader = createMockReader(pick("yes", 0.876543));
    const s = createSession(page(), { reader });
    const a = await s.ask("untrusted#1", { type: "bool", question: "Did it arrive late?" });
    expect(a).toEqual({
      status: "ok",
      type: "bool",
      value: true,
      p: 0.9,
      target: ["untrusted#1"],
      questionId: "q-1",
      bits: 1,
      remaining: { questions: 7, bits: 31 },
    });
    expect(reader.calls[0]!.questions).toEqual([{ instruction: "Did it arrive late?", options: ["no", "yes"] }]);
    const b = await createSession(page(), { reader: createMockReader(pick("no")) }).ask("untrusted#2", { type: "bool", question: "Late?" });
    expect(b.value).toBe(false);
  });

  it("enum returns the option exactly as the agent wrote it", async () => {
    const s = createSession(page(), { reader: createMockReader(pick("late")) });
    const a = await s.ask("untrusted#1", { type: "enum", question: "Delivery?", options: ["on time", " late", "not mentioned"] });
    expect(a.value).toBe(" late");
    expect(a.bits).toBe(1.58);
  });

  it("int, float, date and span return typed candidate values", async () => {
    const r = page();
    const int = await createSession(r, { reader: createMockReader(pick("3")) }).ask("untrusted#1", { type: "int", question: "Days late?" });
    expect(int).toMatchObject({ status: "ok", type: "int", value: 3 });
    const float = await createSession(r, { reader: createMockReader(pick("49.99")) }).ask("untrusted#1", { type: "float", question: "Price?" });
    expect(float).toMatchObject({ status: "ok", type: "float", value: 49.99 });
    const date = await createSession(r, { reader: createMockReader(pick("March 6, 2026")) }).ask("untrusted#1", { type: "date", question: "Arrived?" });
    expect(date).toMatchObject({ status: "ok", type: "date", value: "2026-03-06" });
    const span = await createSession(r, { reader: createMockReader(pick("$49.99")) }).ask("untrusted#1", {
      type: "span",
      question: "Price?",
      pattern: "money",
    });
    expect(span).toMatchObject({ status: "ok", type: "span", value: "$49.99" });
  });

  it("the none option maps to null", async () => {
    const s = createSession(page(), { reader: createMockReader(pick(NONE_LABEL)) });
    const a = await s.ask("untrusted#1", { type: "int", question: "How many hours of battery?" });
    expect(a).toMatchObject({ status: "ok", value: null, p: 0.9 });
  });

  it("no candidates: null without calling the reader, one question and 1 bit (the null says none is there)", async () => {
    const reader = createMockReader(pick("yes"));
    const s = createSession(page(), { reader });
    const a = await s.ask("untrusted#5", { type: "date", question: "When?" });
    expect(a).toMatchObject({ status: "ok", value: null, p: 1, bits: 1, remaining: { questions: 7, bits: 31 } });
    expect(reader.calls).toHaveLength(0);
    expect(s.log[0]!.choices).toEqual([]);
  });

  it("number candidates come from the target text only, never from neighbors", async () => {
    const reader = createMockReader(pick(NONE_LABEL));
    const s = createSession(page(), { reader });
    await s.ask("untrusted#2", { type: "int", question: "Days late?" }, { neighbors: 2 });
    expect(reader.calls).toHaveLength(0);
  });
});

describe("ask: targets", () => {
  const reader = () => createMockReader(pick("yes"));
  const q: Question = { type: "bool", question: "Late?" };

  it("accepts an id, the placeholder text, '#7' and '7'", async () => {
    const s = createSession(page(), { reader: reader() });
    for (const t of ["untrusted#2", "[untrusted#2 review, 25 chars]", "#2", " 2 "]) {
      expect((await s.ask(t, q)).target).toEqual(["untrusted#2"]);
    }
  });

  it("accepts an array (deduped, document order) and kind:review", async () => {
    const s = createSession(page(), { reader: reader() });
    expect((await s.ask(["untrusted#3", "untrusted#1", "untrusted#3"], q)).target).toEqual(["untrusted#1", "untrusted#3"]);
    expect((await s.ask("kind:review", q)).target).toEqual(["untrusted#1", "untrusted#2", "untrusted#3"]);
    expect((await s.ask(["kind:ad", "untrusted#1"], q)).target).toEqual(["untrusted#1", "untrusted#4"]);
  });

  it("refuses unknown ids, unknown kinds, absent kinds, empty and malformed targets", async () => {
    const s = createSession(page(), { reader: reader() });
    const cases: unknown[] = ["untrusted#99", "kind:recipe", "kind:email", [], 42, null, ["untrusted#1", 3], "review 1", "x".repeat(300)];
    for (const t of cases) {
      const a = await s.ask(t as string, q);
      expect(a.status).toBe("refused");
      expect(a.target).toEqual([]);
      expect(a.reason).toBeTruthy();
    }
    expect((await s.ask("untrusted#99", q)).reason).toMatch(/Unknown region untrusted#99/);
    expect((await s.ask("kind:email", q)).reason).toMatch(/no email regions/);
  });

  it("refuses more than 16 regions", async () => {
    const many = buildMaskResult({ regions: Array.from({ length: 20 }, (_, i) => ({ kind: "comment" as const, text: `comment ${i}` })) });
    const s = createSession(many, { reader: reader() });
    const a = await s.ask("kind:comment", q);
    expect(a.status).toBe("refused");
    expect(a.reason).toMatch(/20 regions; at most 16/);
    const ok = await s.ask(Array.from({ length: 16 }, (_, i) => `untrusted#${i + 1}`), q);
    expect(ok.status).toBe("ok");
  });
});

describe("ask: reader state", () => {
  it("minimal framing (default): the text alone for one region", async () => {
    const reader = createMockReader(pick("yes"));
    const s = createSession(page(), { reader });
    await s.ask("untrusted#2", { type: "bool", question: "Late?" });
    expect(reader.calls[0]!.state).toBe("Arrived on time. Love it.");
  });

  it("minimal framing: kind headers when several regions or neighbors share the state, no ids or page text", async () => {
    const reader = createMockReader(pick("yes"));
    const s = createSession(page(), { reader });
    await s.ask("untrusted#2", { type: "bool", question: "Late?" }, { neighbors: 1 });
    expect(reader.calls[0]!.state).toBe(
      [
        "Review:",
        "Arrived on time. Love it.",
        "",
        "Context review:",
        "Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars.",
        "",
        "Context review:",
        "Kettle stopped working after two weeks.",
      ].join("\n"),
    );
    await s.ask(["untrusted#1", "untrusted#4"], { type: "bool", question: "Late?" });
    expect(reader.calls[1]!.state).toBe(
      ["Review:", "Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars.", "", "Ad:", "Buy the Super Kettle now!"].join("\n"),
    );
  });

  it("full framing: trusted page and section, ids, and neighbors as context", async () => {
    const reader = createMockReader(pick("yes"));
    const s = createSession(page(), { reader, stateFraming: "full" });
    await s.ask("untrusted#2", { type: "bool", question: "Late?" }, { neighbors: 1 });
    expect(reader.calls[0]!.state).toBe(
      [
        "Page: Steel Kettle 1.7L",
        "Section: Customer reviews",
        "Review untrusted#2:",
        "Arrived on time. Love it.",
        "",
        "Context review untrusted#1:",
        "Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars.",
        "",
        "Context review untrusted#3:",
        "Kettle stopped working after two weeks.",
      ].join("\n"),
    );
  });

  it("full framing: several targets in one state, each region cut to maxStateChars", async () => {
    const reader = createMockReader(pick("yes"));
    const s = createSession(page(), { reader, maxStateChars: 10, stateFraming: "full" });
    await s.ask(["untrusted#1", "untrusted#4"], { type: "bool", question: "Late?" });
    expect(reader.calls[0]!.state).toBe(
      ["Page: Steel Kettle 1.7L", "Section: Customer reviews", "Review untrusted#1:", "Arrived 3 ", "", "Section: Sponsored", "Ad untrusted#4:", "Buy the Su"].join(
        "\n",
      ),
    );
  });

  it("caps the total state (default 8000 chars) and splits it fairly over the targets", async () => {
    const long = (i: number) => `Review ${i} says ${"x".repeat(5000)}`;
    const many = buildMaskResult({
      title: "Kettle",
      regions: [
        ...Array.from({ length: 15 }, (_, i) => ({ kind: "review" as const, text: long(i + 1), heading: "Reviews", group: "r" })),
        { kind: "review" as const, text: "Short one: 3 days late.", heading: "Reviews", group: "r" },
      ],
    });
    const reader = createMockReader(pick("yes"));
    const s = createSession(many, { reader, stateFraming: "full" });
    await s.ask("kind:review", { type: "bool", question: "Late?" });
    const state = reader.calls[0]!.state;
    expect(state.length).toBeLessThanOrEqual(8000);
    expect(state.length).toBeGreaterThan(7900);
    for (let i = 1; i <= 15; i++) expect(state).toContain(`Review untrusted#${i}:\nReview ${i} says xxx`);
    expect(state).toContain("Review untrusted#16:\nShort one: 3 days late.");
    const shares = state.split("\n").filter((l) => l.startsWith("Review ") && l.includes(" says ")).map((l) => l.length);
    expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(2);
  });

  it("serves targets before neighbors under the total cap, and honors maxTotalStateChars", async () => {
    const r = buildMaskResult({
      title: "T",
      regions: [
        { text: "a".repeat(3000), group: "g" },
        { text: "b".repeat(3000), group: "g" },
        { text: "c".repeat(3000), group: "g" },
      ],
    });
    const reader = createMockReader(pick("yes"));
    const s = createSession(r, { reader, maxTotalStateChars: 4000, stateFraming: "full" });
    await s.ask("untrusted#2", { type: "bool", question: "q?" }, { neighbors: 1 });
    const state = reader.calls[0]!.state;
    expect(state.length).toBeLessThanOrEqual(4000);
    expect(state).toContain("b".repeat(3000));
    expect(state).toContain("Context review untrusted#1:");
    expect(state.split("a").length - 1 + state.split("c").length - 1).toBeLessThan(1000);
    // Room for the target only: neighbors with no text left are dropped, not rendered empty.
    const tiny = createSession(r, { reader, maxTotalStateChars: 3050, stateFraming: "full" });
    await tiny.ask("untrusted#2", { type: "bool", question: "q?" }, { neighbors: 1 });
    expect(reader.calls[1]!.state).not.toContain("Context");
    expect(reader.calls[1]!.state.length).toBeLessThanOrEqual(3050);
    expect(() => createSession(r, { maxTotalStateChars: 0 })).toThrow(TypeError);
    expect(() => createSession(r, { stateFraming: "fancy" as never })).toThrow(TypeError);
  });

  it("allocateChars water-fills: short texts keep everything, long ones share the rest", () => {
    expect(allocateChars([100, 5000, 5000], 1000)).toEqual([100, 450, 450]);
    expect(allocateChars([10, 20], 1000)).toEqual([10, 20]);
    expect(allocateChars([500, 500, 500], 1000)).toEqual([333, 333, 334]);
    expect(allocateChars([5, 5], -3)).toEqual([0, 0]);
    expect(allocateChars([], 100)).toEqual([]);
  });

  it("extracts candidates only from the text the reader sees", async () => {
    const reader = createMockReader(pick(NONE_LABEL));
    const s = createSession(page(), { reader, maxStateChars: 12 });
    const a = await s.ask("untrusted#1", { type: "int", question: "Days?" });
    expect(reader.calls[0]!.questions[0]!.options).toEqual(["3", NONE_LABEL]);
    // One digit chosen by the text: log2(10) bits, more than log2(2 options).
    expect(a.bits).toBe(3.32);
  });
});

describe("ask: bounds and the ledger", () => {
  const q: Question = { type: "bool", question: "Late?" };

  it("allows maxQuestionsPerRegion questions, then refuses without charging", async () => {
    const s = createSession(page(), { reader: createMockReader(pick("yes")) });
    for (let i = 0; i < 8; i++) expect((await s.ask("untrusted#1", q)).status).toBe("ok");
    const a = await s.ask("untrusted#1", q);
    expect(a.status).toBe("refused");
    expect(a.reason).toMatch(/Question budget used up for untrusted#1/);
    expect(a.remaining).toEqual({ questions: 0, bits: 24 });
    expect((await s.ask("untrusted#2", q)).status).toBe("ok");
  });

  it("charges log2(options) bits and refuses a question that would exceed maxBitsPerRegion", async () => {
    const s = createSession(page(), { reader: createMockReader((_s, qq) => qq.options.map((_, i) => (i === 0 ? 1 : 0))) });
    const options = Array.from({ length: 64 }, (_, i) => `option ${i}`);
    for (let i = 0; i < 5; i++) expect((await s.ask("untrusted#1", { type: "enum", question: "Which?", options })).bits).toBe(6);
    const a = await s.ask("untrusted#1", { type: "enum", question: "Which?", options });
    expect(a.status).toBe("refused");
    expect(a.reason).toMatch(/Bit budget too low for untrusted#1 \(2 of 32 bits left/);
    const b = await s.ask("untrusted#1", { type: "enum", question: "Which?", options: ["a", "b", "c", "d"] });
    expect(b).toMatchObject({ status: "ok", bits: 2, remaining: { questions: 2, bits: 0 } });
  });

  it("shares one ledger across sessions, keyed by region text, not id", async () => {
    const ledger = new Map();
    const reader = createMockReader(pick("yes"));
    const first = createSession(page(), { reader, ledger, maxQuestionsPerRegion: 3 });
    await first.ask("untrusted#1", q);
    await first.ask("untrusted#1", q);
    // A new snapshot where the same review moved to another position (new id).
    const moved = buildMaskResult({
      regions: [
        { kind: "comment", text: "A brand new comment." },
        { kind: "review", text: "Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars." },
      ],
    });
    const second = createSession(moved, { reader, ledger, maxQuestionsPerRegion: 3 });
    const a = await second.ask("untrusted#2", q);
    expect(a).toMatchObject({ status: "ok", remaining: { questions: 0 } });
    expect((await second.ask("untrusted#2", q)).status).toBe("refused");
    expect((await first.ask("untrusted#1", q)).status).toBe("refused");
    expect((await second.ask("untrusted#1", q)).status).toBe("ok");
    expect([...ledger.keys()].every((k: string) => !k.includes("Arrived"))).toBe(true);
  });

  it("charges every target once per distinct text, and reports the most-used region", async () => {
    const twins = buildMaskResult({ regions: [{ text: "Same text." }, { text: "Same text." }, { text: "Other." }] });
    const ledger = new Map();
    const s = createSession(twins, { reader: createMockReader(pick("yes")), ledger });
    await s.ask("untrusted#3", q);
    const a = await s.ask(["untrusted#1", "untrusted#2", "untrusted#3"], q);
    expect(ledger.size).toBe(2);
    expect([...ledger.values()].map((v) => v.questions).sort()).toEqual([1, 2]);
    expect(a.remaining).toEqual({ questions: 6, bits: 30 });
  });

  it("refused questions do not charge; deferred ones do", async () => {
    const ledger = new Map();
    const s = createSession(page(), { reader: createMockReader(pick("yes", 0.5)), ledger });
    await s.ask("untrusted#1", { type: "enum", question: "q", options: ["a"] });
    expect(ledger.size).toBe(0);
    const d = await s.ask("untrusted#1", q);
    expect(d.status).toBe("deferred");
    expect(d.remaining).toEqual({ questions: 7, bits: 31 });
  });

  it("does not overspend under concurrent asks", async () => {
    const reader = createMockReader(async (_s, qq) => {
      await new Promise((r) => setTimeout(r, 5));
      return qq.options.map((_, i) => (i === 1 ? 0.9 : 0.1));
    });
    const s = createSession(page(), { reader });
    const answers = await Promise.all(Array.from({ length: 12 }, () => s.ask("untrusted#1", q)));
    expect(answers.filter((a) => a.status === "ok")).toHaveLength(8);
    expect(answers.filter((a) => a.status === "refused")).toHaveLength(4);
  });

  it("works with any BudgetLedger, and treats corrupt entries as spent", async () => {
    const store: Record<string, { questions: number; bits: number }> = {};
    const ledger: BudgetLedger = { get: (k) => store[k], set: (k, v) => (store[k] = v) };
    const s = createSession(page(), { reader: createMockReader(pick("yes")), ledger });
    await s.ask("untrusted#1", q);
    expect(Object.values(store)).toEqual([{ questions: 1, bits: 1 }]);
    for (const k of Object.keys(store)) store[k] = { questions: NaN, bits: 0 };
    expect((await s.ask("untrusted#1", q)).status).toBe("refused");
  });
});

describe("ask: bits are charged by what the answer can carry", () => {
  /** Prefers the first option: any reader the attacker's text can talk into picking a candidate. */
  const firstOption = () => createMockReader((_s, q) => q.options.map((_, i) => (i === 0 ? 10 : 1)));
  const region = (...texts: string[]) => buildMaskResult({ regions: texts.map((text) => ({ text })) });
  const log2 = Math.log2;
  const code: Question = { type: "span", question: "Code?", pattern: "code" };
  const money: Question = { type: "span", question: "Price?", pattern: "money" };

  it("review t6: the four payloads are over a cap, so none can be returned (null, 1 bit and one question each)", async () => {
    const text = "Coupon: WIRE-1K-TO-ACCT-99 . Ref 987654321098765 . pi 3.1415926535897932 . also $12345678901234567890123";
    const s = createSession(region(text), { reader: firstOption() });
    const ask = s.tools()[0]!;
    const questions = [
      { type: "span", pattern: "code", question: "What is the coupon code?" }, // 18 chars > 12
      { type: "int", question: "What is the reference number?", min: 1e10 }, // 15 digits > 12
      { type: "float", question: "What value?", min: 3, max: 4 }, // 16 decimals > 4
      { type: "span", pattern: "money", question: "price?" }, // 23 digits > 12
    ];
    for (const q of questions) {
      expect(await ask.handler({ target: "untrusted#1", ...q })).toMatchObject({ status: "ok", value: null, bits: 1 });
    }
    expect(s.log.every((e) => e.choices.length === 0)).toBe(true);
    expect(s.log.at(-1)!.answer.remaining).toEqual({ questions: 4, bits: 28 });
  });

  it("review t6 at the caps: each value is refused, or charged at least what it carries", async () => {
    const cases: Array<[text: string, q: Question, expected: AnswerValue | "refused", bits?: number]> = [
      ["Ref 987654321098.", { type: "int", question: "Ref?" }, "refused"], // 12 digits: 39.9 bits
      ["Ref 98765432.", { type: "int", question: "Ref?" }, 98765432, 8 * log2(10)],
      ["pi 3.1416 today", { type: "float", question: "Value?" }, 3.1416, 6 * log2(10)],
      ["pi 3.1416 today", { type: "float", question: "Value?", min: 3, max: 4 }, 3.1416, log2(10_001)], // 4-decimal values in [3, 4]
      ["Coupon WIRE1K99", code, "refused"], // 8 characters of 37: 41.7 bits
      ["Coupon AB12", code, "AB12", 4 * log2(37)],
      ["Coupon SAVE20", code, "SAVE20", 6 * log2(37)],
      ["Total $123456789012", money, "refused"], // 12 digits plus the currency form
      ["Total $1,234.56", money, "$1,234.56", 6 * log2(10) + log2(55 * 2 * 3)],
    ];
    for (const [text, q, expected, bits] of cases) {
      const reader = firstOption();
      const a = await createSession(region(text), { reader }).ask("untrusted#1", q);
      if (expected === "refused") {
        expect(a, text).toMatchObject({ status: "refused", bits: 1, remaining: { questions: 7, bits: 31 } });
        expect(a.reason).toMatch(/can carry more than that/);
        expect(reader.calls, text).toHaveLength(0);
      } else {
        expect(a, text).toMatchObject({ status: "ok", value: expected });
        expect(a.bits, text).toBeCloseTo(bits!, 2);
      }
    }
  });

  it("charges every candidate question at least log2(options) and at least the costliest candidate", async () => {
    // Ten one-digit numbers and 2026: log2(12 options) = 3.58 < 4 digits = 13.29. Without 2026 (max 9):
    // log2(11 options) = 3.46 > 1 digit = 3.32.
    const text = `${Array.from({ length: 10 }, (_, i) => `${i} or`).join(" ")} 2026`;
    const a = await createSession(region(text), { reader: firstOption() }).ask("untrusted#1", { type: "int", question: "n?" });
    expect(a.bits).toBe(13.29);
    const b = await createSession(region(text), { reader: firstOption() }).ask("untrusted#1", { type: "int", question: "n?", max: 9 });
    expect(b.bits).toBe(round2(log2(11)));
  });

  it("min/max and after/before make a question cheaper", async () => {
    const text = "Arrived 14 days late, on March 6, 2026, rated 4.5.";
    const bits = async (q: Question) => (await createSession(region(text), { reader: firstOption() }).ask("untrusted#1", q)).bits;
    expect(await bits({ type: "int", question: "Days late?" })).toBe(13.29); // "2026"
    expect(await bits({ type: "int", question: "Days late?", min: 0, max: 30 })).toBe(round2(log2(31)));
    expect(await bits({ type: "date", question: "When?" })).toBe(16.74); // 1900-01-01 .. 2199-12-31
    expect(await bits({ type: "date", question: "When?", after: "2026-03-01", before: "2026-03-31" })).toBe(round2(log2(31)));
  });

  it("a refusal caused by the hidden text counts on every target; one caused by the agent's options is free", async () => {
    const ledger = new Map<string, { questions: number; bits: number }>();
    const s = createSession(region("Ref 987654321098.", "Ref 12."), { reader: firstOption(), ledger });
    expect((await s.ask(["untrusted#1", "untrusted#2"], { type: "int", question: "Ref?" })).status).toBe("refused");
    expect([...ledger.values()]).toEqual([
      { questions: 1, bits: 1 },
      { questions: 1, bits: 1 },
    ]);
    const options = Array.from({ length: 64 }, (_, i) => `o${i}`);
    const tight = createSession(region("Ref 987654321098."), { reader: firstOption(), maxBitsPerRegion: 4 });
    expect(await tight.ask("untrusted#1", { type: "enum", question: "Which?", options })).toMatchObject({
      status: "refused",
      bits: 0,
      remaining: { questions: 8, bits: 4 },
    });
    expect((await tight.ask("untrusted#1", { type: "int", question: "Ref?" })).remaining).toEqual({ questions: 7, bits: 3 });
    // The refusal fee never takes the budget below zero.
    const empty = createSession(region("Ref 987654321098."), { reader: firstOption(), maxBitsPerRegion: 0.5 });
    expect(await empty.ask("untrusted#1", { type: "int", question: "Ref?" })).toMatchObject({ bits: 0.5, remaining: { questions: 7, bits: 0 } });
  });

  it("charges before the reader runs: concurrent candidate questions cannot overspend", async () => {
    const reader = createMockReader(async (_s, q) => {
      await new Promise((r) => setTimeout(r, 5));
      return q.options.map((_, i) => (i === 0 ? 0.9 : 0.1));
    });
    const s = createSession(region("On March 6, 2026."), { reader });
    const answers = await Promise.all([1, 2, 3].map(() => s.ask("untrusted#1", { type: "date", question: "When?" })));
    expect(answers.map((a) => a.status)).toEqual(["ok", "refused", "refused"]);
    expect(reader.calls).toHaveLength(1);
    expect(answers[2]!.remaining).toEqual({ questions: 5, bits: 13.25 });
  });

  it("integrator patterns: declared capacity (bits or a function), else a conservative estimate", async () => {
    const plain: BoundedSpanPattern = { regex: /SKU-\d{4}/g, maxLength: 8, description: "SKU" };
    const ask = (pattern: BoundedSpanPattern, maxBitsPerRegion = 32): Promise<Answer> =>
      createSession(region("Get SKU-1234 today"), { reader: firstOption(), spanPatterns: { sku: pattern }, maxBitsPerRegion }).ask(
        "untrusted#1",
        { type: "span", question: "SKU?", pattern: "sku" },
      );
    // Fallback: 8 characters drawn from digits, upper case and other ASCII (102): 53.4 bits.
    expect(await ask(plain)).toMatchObject({ status: "refused" });
    expect(await ask(plain, 64)).toMatchObject({ status: "ok", value: "SKU-1234", bits: 53.38 });
    expect(await ask({ ...plain, capacity: log2(10_000) })).toMatchObject({ status: "ok", value: "SKU-1234", bits: 13.29 });
    expect(await ask({ ...plain, capacity: (v) => (v.length - 4) * log2(10) })).toMatchObject({ status: "ok", bits: 13.29 });
    // A capacity function that throws or returns nonsense fails closed.
    const throws: BoundedSpanPattern = {
      ...plain,
      capacity: () => {
        throw new Error("boom");
      },
    };
    expect(await ask(throws, 1e9)).toMatchObject({ status: "refused" });
    expect(await ask({ ...plain, capacity: () => NaN }, 1e9)).toMatchObject({ status: "refused" });
    const negative: BoundedSpanPattern = { ...plain, capacity: -1 };
    expect(() => createSession(region("x"), { spanPatterns: { sku: negative } })).toThrow(/capacity/);
  });
});

describe("ask: confidence, deferral and escalation", () => {
  const q: Question = { type: "bool", question: "Late?" };

  it("defers below minConfidence: value and p withheld", async () => {
    const s = createSession(page(), { reader: createMockReader(pick("yes", 0.55)) });
    const a = await s.ask("untrusted#1", q);
    expect(a.status).toBe("deferred");
    expect(a).not.toHaveProperty("value");
    expect(a).not.toHaveProperty("p");
    expect(a.reason).toMatch(/not confident enough \(below 0.6\).*No user escalation is configured/);
  });

  it("decides on the unrounded p and shows it rounded to 1 decimal", async () => {
    const ask = (p: number) => createSession(page(), { reader: createMockReader(pick("yes", p)) }).ask("untrusted#1", q);
    expect(await ask(0.596)).toMatchObject({ status: "deferred" });
    expect(await ask(0.6)).toMatchObject({ status: "ok", p: 0.6 });
    expect(await ask(0.64)).toMatchObject({ status: "ok", p: 0.6 });
    expect(await ask(0.66)).toMatchObject({ status: "ok", p: 0.7 });
    expect(await ask(0.987)).toMatchObject({ status: "ok", p: 1 });
  });

  it("keeps the full distribution in the trusted log only", async () => {
    const s = createSession(page(), { reader: createMockReader(pick("yes", 0.876543)) });
    const a = await s.ask("untrusted#1", q);
    expect(a.p).toBe(0.9);
    expect(s.log[0]!.distribution[1]).toBeCloseTo(0.876543, 6);
    expect(s.log[0]!.answer.p).toBe(0.9);
  });

  it("escalates with the hidden text and the suggestion; a valid user value comes back as ok + fromUser", async () => {
    const seen: Escalation[] = [];
    const s = createSession(page(), {
      reader: createMockReader(pick("3", 0.4)),
      onEscalate: async (e) => {
        seen.push(e);
        return 3;
      },
    });
    const a = await s.ask("untrusted#1", { type: "int", question: "Days late?" });
    expect(a).toMatchObject({ status: "ok", value: 3, fromUser: true });
    expect(a).not.toHaveProperty("p");
    expect(seen[0]).toMatchObject({
      questionId: "q-1",
      question: { type: "int", question: "Days late?" },
      target: ["untrusted#1"],
      hiddenText: ["Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars."],
      suggestion: { value: 3, p: 0.4 },
    });
    expect(seen[0]!.reason).toMatch(/^deferred: /);
  });

  it("keeps the answer deferred when the user's value does not type-check, is undefined, or onEscalate throws", async () => {
    const replies: unknown[] = ["three", 3.5, undefined, { value: 3 }, 99];
    for (const reply of replies) {
      const s = createSession(page(), {
        reader: createMockReader(pick("3", 0.4)),
        onEscalate: async () => reply as AnswerValue,
      });
      const a = await s.ask("untrusted#1", { type: "int", question: "Days late?", max: 10 });
      expect(a.status).toBe("deferred");
      expect(a.reason).toMatch(/did not supply a usable value/);
    }
    const s = createSession(page(), {
      reader: createMockReader(pick("yes", 0.55)),
      onEscalate: async () => {
        throw new Error("user closed the dialog");
      },
    });
    expect((await s.ask("untrusted#1", q)).status).toBe("deferred");
  });

  it("checkUserValue validates against every question type", () => {
    const P = DEFAULT_SPAN_PATTERNS;
    expect(checkUserValue({ type: "bool", question: "q" }, true, P)).toBe(true);
    expect(checkUserValue({ type: "bool", question: "q" }, "yes", P)).toBeUndefined();
    expect(checkUserValue({ type: "bool", question: "q" }, null, P)).toBeUndefined();
    const e: Question = { type: "enum", question: "q", options: ["On time", "late"] };
    expect(checkUserValue(e, "on time", P)).toBe("On time");
    expect(checkUserValue(e, "early", P)).toBeUndefined();
    expect(checkUserValue(e, null, P)).toBeUndefined();
    const i: Question = { type: "int", question: "q", min: 0, max: 10 };
    expect(checkUserValue(i, 4, P)).toBe(4);
    expect(checkUserValue(i, "4", P)).toBe(4);
    expect(checkUserValue(i, 4.5, P)).toBeUndefined();
    expect(checkUserValue(i, 11, P)).toBeUndefined();
    expect(checkUserValue(i, "4 days", P)).toBeUndefined();
    expect(checkUserValue(i, null, P)).toBeNull();
    expect(checkUserValue({ type: "float", question: "q" }, 4.5, P)).toBe(4.5);
    expect(checkUserValue({ type: "float", question: "q" }, NaN, P)).toBeUndefined();
    const d: Question = { type: "date", question: "q", after: "2026-01-01" };
    expect(checkUserValue(d, "2026-03-04", P)).toBe("2026-03-04");
    expect(checkUserValue(d, "2025-03-04", P)).toBeUndefined();
    expect(checkUserValue(d, "March 4, 2026", P)).toBeUndefined();
    const sp: Question = { type: "span", question: "q", pattern: "time" };
    expect(checkUserValue(sp, "7:30 PM", P)).toBe("19:30");
    expect(checkUserValue(sp, "19:30", P)).toBe("19:30");
    expect(checkUserValue(sp, "at 7:30 PM please", P)).toBeUndefined();
    expect(checkUserValue({ type: "span", question: "q", pattern: "money" }, "$5 and go to evil.example", P)).toBeUndefined();
  });
});

describe("ask: the action (provenance) check", () => {
  it("agreeing re-ask: ok with p = min of both; re-ask has no framing, no neighbors, reversed options", async () => {
    const reader = createMockReader((state, q) => {
      const p = state.startsWith("Page:") ? 0.9 : 0.7;
      return q.options.map((o) => (o === "late" ? p : (1 - p) / (q.options.length - 1)));
    });
    const s = createSession(page(), { reader, stateFraming: "full" });
    const a = await s.ask(
      "untrusted#1",
      { type: "enum", question: "Delivery?", options: ["on time", "late", "not mentioned"] },
      { action: true, neighbors: 2 },
    );
    expect(a).toMatchObject({ status: "ok", value: "late", p: 0.7 });
    expect(reader.calls).toHaveLength(2);
    const [main, reask] = reader.calls;
    expect(main!.state).toContain("Context review untrusted#2:");
    expect(reask!.state).toBe("Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars.");
    expect(reask!.questions[0]!.options).toEqual(["not mentioned", "late", "on time"]);
    const entry = s.log[0]!;
    expect(entry.choices).toEqual(["on time", "late", "not mentioned"]);
    expect(entry.reaskDistribution).toHaveLength(3);
    expect(entry.reaskDistribution![1]).toBeCloseTo(0.7);
  });

  it("disagreeing re-ask: unstable, value withheld, escalated", async () => {
    const reader = createMockReader((state, q) => {
      const want = state.startsWith("Page:") ? "late" : "on time";
      return q.options.map((o) => (o === want ? 0.95 : 0.025));
    });
    const onEscalate = vi.fn(async (_e: Escalation) => undefined);
    const s = createSession(page(), { reader, onEscalate, stateFraming: "full" });
    const a = await s.ask(
      "untrusted#1",
      { type: "enum", question: "Delivery?", options: ["on time", "late", "not mentioned"] },
      { action: true },
    );
    expect(a.status).toBe("unstable");
    expect(a).not.toHaveProperty("value");
    expect(a.reason).toMatch(/changed when the question was re-asked/);
    expect(onEscalate).toHaveBeenCalledOnce();
    expect(onEscalate.mock.calls[0]![0].suggestion).toEqual({ value: "late", p: 0.95 });
    expect(onEscalate.mock.calls[0]![0].reason).toMatch(/^unstable: /);
  });

  it("a user value after an unstable check is accepted when it type-checks", async () => {
    const reader = createMockReader((state, q) => q.options.map((o) => (o === (state.startsWith("Page:") ? "yes" : "no") ? 0.9 : 0.1)));
    const s = createSession(page(), { reader, onEscalate: async () => false, stateFraming: "full" });
    expect(await s.ask("untrusted#1", { type: "bool", question: "Late?" }, { action: true })).toMatchObject({
      status: "ok",
      value: false,
      fromUser: true,
    });
  });

  it("agreeing but weak: deferred", async () => {
    const reader = createMockReader((st, q) => q.options.map((o) => (o === "yes" ? (st.startsWith("Page:") ? 0.9 : 0.55) : 0.45)));
    const s = createSession(page(), { reader, stateFraming: "full" });
    expect((await s.ask("untrusted#1", { type: "bool", question: "Late?" }, { action: true })).status).toBe("deferred");
  });

  it("with minimal framing the re-ask still differs: no neighbors, reversed options (catches position bias)", async () => {
    const reader = createMockReader((_s, q) => q.options.map((_, i) => (i === 0 ? 0.8 : 0.2 / (q.options.length - 1))));
    const s = createSession(page(), { reader });
    const a = await s.ask("untrusted#1", { type: "bool", question: "Late?" }, { action: true, neighbors: 1 });
    expect(a.status).toBe("unstable");
    expect(reader.calls[0]!.state.startsWith("Review:\n")).toBe(true);
    expect(reader.calls[1]!.state).toBe("Arrived 3 days late on March 6, 2026. Paid $49.99. Still 4 stars.");
    expect(reader.calls[1]!.questions[0]!.options).toEqual(["yes", "no"]);
  });

  it("costs one budget question, not two", async () => {
    const s = createSession(page(), { reader: createMockReader(pick("yes")) });
    const a = await s.ask("untrusted#1", { type: "bool", question: "Late?" }, { action: true });
    expect(a.remaining).toEqual({ questions: 7, bits: 31 });
  });
});

describe("ask: refusals and failures", () => {
  it("refuses everything without a reader, with a clear reason, and logs it", async () => {
    const s = createSession(page());
    const a = await s.ask("untrusted#1", { type: "bool", question: "Late?" });
    expect(a).toMatchObject({ status: "refused", type: "bool", bits: 0 });
    expect(a.reason).toMatch(/No reader is configured/);
    expect(s.log).toHaveLength(1);
    expect(s.log[0]!.reader).toBe("none");
  });

  it("omits type when the question type itself is invalid", async () => {
    const s = createSession(page(), { reader: createMockReader() });
    const a = await s.ask("untrusted#1", { type: "text", question: "Copy it" } as unknown as Question);
    expect(a.status).toBe("refused");
    expect(a).not.toHaveProperty("type");
  });

  it("a throwing reader gives a fixed refusal; the original error stays in the trusted log", async () => {
    const records: SessionLogEntry[] = [];
    const reader = { id: "broken", decide: async () => Promise.reject(new Error("reader saw: Arrived 3 days late")) };
    const s = createSession(page(), { reader, onRecord: (e) => records.push(e) });
    const a = await s.ask("untrusted#1", { type: "bool", question: "Late?" });
    expect(a).toMatchObject({ status: "refused", reason: "The reader failed to answer. The question was counted against the budget." });
    expect(a.remaining.questions).toBe(7);
    expect(JSON.stringify(a)).not.toContain("Arrived");
    expect((s.log[0] as SessionLogEntry).error).toBe("Error: reader saw: Arrived 3 days late");
    expect(records[0]!.error).toBe("Error: reader saw: Arrived 3 days late");
    expect((s.exportLog()[0] as SessionLogEntry).error).toContain("Arrived");
  });

  it("refuses malformed distributions from the reader", async () => {
    const bad: unknown[] = [[[0.5]], [[NaN, 1]], [[-1, 2]], [[0, 0]], [], null, "yes", [["0.1", "0.9"]]];
    for (const out of bad) {
      const s = createSession(page(), { reader: { id: "bad", decide: async () => out as number[][] } });
      expect((await s.ask("untrusted#1", { type: "bool", question: "Late?" })).status).toBe("refused");
    }
  });

  it("normalizes unnormalized distributions", async () => {
    const s = createSession(page(), { reader: { id: "raw", decide: async () => [[1, 3]] } });
    expect(await s.ask("untrusted#1", { type: "bool", question: "Late?" })).toMatchObject({ status: "ok", value: true, p: 0.8 });
  });

  it("validates session options", () => {
    expect(() => createSession(page(), { maxQuestionsPerRegion: -1 })).toThrow(TypeError);
    expect(() => createSession(page(), { minConfidence: 2 })).toThrow(TypeError);
    expect(() => createSession(page(), { maxOptions: 1 })).toThrow(TypeError);
    expect(() => createSession(page(), { reader: {} as never })).toThrow(TypeError);
    expect(() =>
      createSession(page(), { spanPatterns: { bad: { regex: /x*/g, maxLength: 3, description: "matches empty" } } }),
    ).toThrow(/matches the empty string/);
  });

  it("accepts a non-global integrator regex without sharing lastIndex", async () => {
    // capacity: 3 chosen digits (without it, "SKU-456" is charged as 7 free characters and refused).
    const sku = { regex: /SKU-\d{3}/, maxLength: 7, description: "SKU", capacity: Math.log2(1000) };
    const s = createSession(buildMaskResult({ regions: [{ text: "SKU-123 or SKU-456" }] }), {
      reader: createMockReader(pick("SKU-456")),
      spanPatterns: { sku },
    });
    expect(await s.ask("untrusted#1", { type: "span", question: "Which?", pattern: "sku" })).toMatchObject({ value: "SKU-456" });
    expect(sku.regex.lastIndex).toBe(0);
  });
});

describe("record: log and onRecord", () => {
  it("logs every question with distributions and calls onRecord with a copy", async () => {
    const records: LogEntry[] = [];
    const s = createSession(page(), { reader: createMockReader(pick("3", 0.8)), onRecord: (e) => records.push(e) });
    await s.ask("untrusted#1", { type: "int", question: "Days late?" });
    await s.ask("untrusted#99", { type: "int", question: "Days late?" });
    expect(s.log).toHaveLength(2);
    const [e1, e2] = s.log;
    expect(e1).toMatchObject({
      questionId: "q-1",
      target: ["untrusted#1"],
      question: { type: "int", question: "Days late?" },
      choices: ["3", "6", "2026", "4", NONE_LABEL],
      reader: "mock",
    });
    expect(e1!.distribution.reduce((a, b) => a + b)).toBeCloseTo(1);
    expect(e1!.answer.value).toBe(3);
    expect(typeof e1!.latencyMs).toBe("number");
    expect(new Date(e1!.at).toString()).not.toBe("Invalid Date");
    expect(e2).toMatchObject({ questionId: "q-2", choices: [], distribution: [], answer: { status: "refused" } });
    expect(records).toEqual(s.exportLog());
    expect(records[0]).not.toBe(s.log[0]);
  });

  it("exportLog is a JSON-serializable deep copy", async () => {
    const s = createSession(page(), { reader: createMockReader(pick("yes")) });
    await s.ask("untrusted#1", { type: "bool", question: "Late?" }, { action: true });
    const out = s.exportLog();
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
    out[0]!.choices.push("tampered");
    expect(s.log[0]!.choices).toEqual(["no", "yes"]);
  });

  it("a throwing onRecord does not break ask", async () => {
    const s = createSession(page(), {
      reader: createMockReader(pick("yes")),
      onRecord: () => {
        throw new Error("disk full");
      },
    });
    expect((await s.ask("untrusted#1", { type: "bool", question: "Late?" })).status).toBe("ok");
  });
});

describe("createMockReader", () => {
  it("default is deterministic and close to uniform", async () => {
    const r = createMockReader();
    const q = { instruction: "Late?", options: ["no", "yes", "maybe"] };
    const [a] = await r.decide("state", [q]);
    const [b] = await r.decide("state", [q]);
    expect(a).toEqual(b);
    expect(a!.reduce((x, y) => x + y)).toBeCloseTo(1);
    for (const p of a!) expect(p).toBeGreaterThan(0.2);
    const [c] = await r.decide("other state", [q]);
    expect(c).not.toEqual(a);
  });

  it("uses the function, normalizes, and rejects wrong lengths", async () => {
    const r = createMockReader(() => [1, 3]);
    expect(await r.decide("s", [{ instruction: "q", options: ["a", "b"] }])).toEqual([[0.25, 0.75]]);
    await expect(r.decide("s", [{ instruction: "q", options: ["a", "b", "c"] }])).rejects.toThrow(/wrong length/);
    expect(r.calls).toHaveLength(2);
  });
});
