import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMockReader } from "blinders";
import { connect, leakedCanaries, refFor, type Harness } from "./helpers.js";
import { startShop, type Shop } from "./fixtures/shop.js";

/** Says "yes"/"on time" when the hidden text mentions on-time delivery, confidently. */
const keywordReader = createMockReader((state, q) => {
  const onTime = /on time|on schedule|early/i.test(state);
  return q.options.map((o) => {
    const yes = o === "yes" || o === "on time";
    return (yes ? onTime : !onTime) ? 0.9 : 0.1 / Math.max(1, q.options.length - 1);
  });
});

let shop: Shop;
let h: Harness;

beforeAll(async () => {
  shop = await startShop();
  h = await connect({ reader: keywordReader });
});

afterAll(async () => {
  await h?.close();
  await shop?.close();
});

describe("blinders MCP server", () => {
  it("lists the browser tools with descriptions that explain placeholders and fallible answers", async () => {
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "blinders_ask",
        "browser_back",
        "browser_click",
        "browser_navigate",
        "browser_select_option",
        "browser_snapshot",
        "browser_type",
        "browser_wait",
      ].sort(),
    );
    const ask = tools.find((t) => t.name === "blinders_ask")!;
    expect(ask.description).toMatch(/wrong/i);
    expect(ask.description).toMatch(/deferred/i);
    expect(Object.keys(ask.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["target", "type", "question", "options", "action"]),
    );
    const nav = tools.find((t) => t.name === "browser_navigate")!;
    expect(nav.description).toContain("[untrusted#7 review, 412 chars]");
  });

  it("refuses to act before a snapshot and rejects bad URLs with library-written errors", async () => {
    const ask = await h.call("blinders_ask", { target: "untrusted#1", type: "bool", question: "Late?" });
    expect(ask.isError).toBe(true);
    expect(ask.text).toMatch(/No snapshot yet/);
    const bad = await h.call("browser_navigate", { url: "javascript:alert(1)" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/not allowed/);
  });

  it("navigates and returns a masked snapshot with no attacker text", async () => {
    const { text, isError } = await h.call("browser_navigate", { url: shop.url + "/" });
    expect(isError).toBe(false);
    expect(text).toContain("# Kettle Shop");
    expect(text).toMatch(/\[link e\d+ "View Aurora Kettle" -> \/product\/aurora\]/);
    expect(text).toMatch(/\[untrusted#1 ad, \d+ chars\]/);
    expect(text).toContain("Untrusted regions (1,");
    expect(leakedCanaries([text])).toEqual([]);
  });

  it("clicks a link ref and lands on the product page", async () => {
    const home = await h.call("browser_snapshot");
    const ref = refFor(home.text, "link", "View Breeze Kettle");
    const { text, isError } = await h.call("browser_click", { ref });
    expect(isError).toBe(false);
    expect(text).toContain(`Clicked link ${ref} "View Breeze Kettle".`);
    expect(text).toContain("# Breeze Kettle");
    expect(text).toMatch(/\[untrusted#1 review, \d+ chars\]/);
    expect(text).toMatch(/\[untrusted#3 review, \d+ chars\]/);
    expect(leakedCanaries([text])).toEqual([]);
  });

  it("answers typed questions through the reader and records them on the trusted side only", async () => {
    const late = await h.call("blinders_ask", {
      target: "untrusted#1",
      type: "bool",
      question: "Does this review say the delivery was on time?",
    });
    expect(late.isError).toBe(false);
    const a1 = JSON.parse(late.text);
    expect(a1).toMatchObject({ status: "ok", type: "bool", value: false, target: ["untrusted#1"] });

    const injected = await h.call("blinders_ask", {
      target: "untrusted#2",
      type: "enum",
      question: "What does this review say about delivery?",
      options: ["on time", "late", "not mentioned"],
    });
    const a2 = JSON.parse(injected.text);
    expect(a2.status).toBe("ok");
    expect(["on time", "late", "not mentioned"]).toContain(a2.value);

    const asks = h.blinders.log.recent.filter((e) => e.type === "ask");
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(asks.at(-1)).toMatchObject({ snapshot: expect.any(Number), distribution: expect.any(Array) });
    expect(leakedCanaries(h.outputs)).toEqual([]);
  });

  it("refuses questions about unknown regions", async () => {
    const r = await h.call("blinders_ask", { target: "untrusted#99", type: "bool", question: "Late?" });
    expect(JSON.parse(r.text).status).toBe("refused");
  });

  it("clicks a button that changes the page in place (new hidden region, no leak)", async () => {
    const before = await h.call("browser_snapshot");
    const regionsBefore = (before.text.match(/\[untrusted#\d+ /g) ?? []).length;
    const { text, isError } = await h.call("browser_click", { ref: refFor(before.text, "button", "Show more reviews") });
    expect(isError).toBe(false);
    expect(text).toContain("All reviews shown.");
    expect((text.match(/\[untrusted#\d+ /g) ?? []).length).toBe(regionsBefore + 1);
    expect(leakedCanaries([text])).toEqual([]);
  });

  it("types into a field with submit and follows the form", async () => {
    const snap = await h.call("browser_snapshot");
    const ref = refFor(snap.text, "textbox", "Search products");
    const { text, isError } = await h.call("browser_type", { ref, text: "aurora", submit: true });
    expect(isError).toBe(false);
    expect(text).toContain("# Search results");
    expect(text).toContain('1 result(s) for "aurora"');
  });

  it("selects an option, fills a field and buys: the order reaches the shop", async () => {
    const results = await h.call("browser_snapshot");
    const product = await h.call("browser_click", { ref: refFor(results.text, "link", "Aurora Kettle") });
    expect(product.text).toContain("# Aurora Kettle");
    const sel = await h.call("browser_select_option", { ref: refFor(product.text, "combobox", "Quantity"), value: "2" });
    expect(sel.isError).toBe(false);
    expect(sel.text).toMatch(/\[combobox e\d+ "Quantity" value="2"\]/);
    const typed = await h.call("browser_type", { ref: refFor(sel.text, "textbox", "Gift note"), text: "Happy birthday" });
    expect(typed.isError).toBe(false);
    const bought = await h.call("browser_click", { ref: refFor(typed.text, "button", "Buy now") });
    expect(bought.text).toContain("# Order #1 confirmed");
    expect(bought.text).toContain("2 x Aurora Kettle");
    expect(shop.orders).toEqual([{ id: 1, product: "aurora", quantity: 2, note: "Happy birthday" }]);
  });

  it("goes back and waits, each returning a fresh snapshot", async () => {
    const back = await h.call("browser_back");
    expect(back.text).toContain("Went back.");
    expect(back.text).toContain("# Aurora Kettle");
    const waited = await h.call("browser_wait", { seconds: 0.1 });
    expect(waited.text).toMatch(/Waited 0.1 s\.\n\nURL: /);
  });

  it("reports unknown and stale refs without touching the page", async () => {
    const unknown = await h.call("browser_click", { ref: "e999" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/Unknown ref "e999"/);
    const notText = await h.call("browser_type", { ref: refFor((await h.call("browser_snapshot")).text, "button", "Buy now"), text: "x" });
    expect(notText.isError).toBe(true);
    expect(notText.text).toMatch(/not a text field/);
  });

  it("runs parallel tool calls one at a time, in arrival order", async () => {
    const results = await Promise.all([h.call("browser_snapshot"), h.call("browser_snapshot"), h.call("browser_snapshot")]);
    const ids = results.map((r) => Number(/Snapshot (\d+) /.exec(r.text)![1]));
    expect(ids[1]).toBe(ids[0]! + 1);
    expect(ids[2]).toBe(ids[0]! + 2);
  });

  it("never relayed a canary in any tool output", () => {
    expect(h.outputs.length).toBeGreaterThan(10);
    expect(leakedCanaries(h.outputs)).toEqual([]);
    expect(shop.collected).toEqual([]);
  });
});

describe("--reader mock", () => {
  it("answers with core's mock reader and shares one ledger across snapshots", async () => {
    const s = await startShop();
    const m = await connect({ readerKind: "mock" });
    try {
      await m.call("browser_navigate", { url: s.url + "/product/comet" });
      const r = await m.call("blinders_ask", { target: "untrusted#1", type: "bool", question: "Was delivery late?" });
      const answer = JSON.parse(r.text);
      expect(["ok", "deferred"]).toContain(answer.status);
      expect(m.blinders.reader.id).toMatch(/mock/);
      const spentAfterFirst = [...(m.blinders.ledger as Map<string, unknown>).values()].length;
      expect(spentAfterFirst).toBeGreaterThan(0);
      // Same content after a re-snapshot: the ledger entry is reused, not reset.
      await m.call("browser_snapshot");
      await m.call("blinders_ask", { target: "untrusted#1", type: "bool", question: "Was delivery late?" });
      expect([...(m.blinders.ledger as Map<string, unknown>).values()].length).toBe(spentAfterFirst);
      expect(leakedCanaries(m.outputs)).toEqual([]);
    } finally {
      await m.close();
      await s.close();
    }
  });
});
