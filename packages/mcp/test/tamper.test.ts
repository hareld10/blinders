import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, leakedCanaries, refFor, type Harness } from "./helpers.js";
import { SOFT_TAMPER_PAGE, startShop, TAMPER_PAGE, type Shop } from "./fixtures/shop.js";
import { loadBundle } from "../src/bundle.js";

let shop: Shop;
let h: Harness;

beforeAll(async () => {
  shop = await startShop(0, { "/tamper": TAMPER_PAGE, "/soft-tamper": SOFT_TAMPER_PAGE });
  h = await connect({ readerKind: "mock" });
});

afterAll(async () => {
  await h?.close();
  await shop?.close();
});

describe("a page that tampers with its main world", () => {
  it("cannot change the masked view: masking runs in a CDP isolated world", async () => {
    const { text, isError } = await h.call("browser_navigate", { url: shop.url + "/tamper" });
    expect(isError).toBe(false);
    expect(text).toContain("# Tamper test kettle");
    expect(text).toContain("Price: $10");
    expect(text).toMatch(/\[button e\d+ "Add to cart"\]/);
    expect(text).toMatch(/\[untrusted#1 review, \d+ chars\]/);
    expect(text).toMatch(/\[untrusted#2 review, \d+ chars\]/);
    expect(leakedCanaries([text])).toEqual([]);

    // The hidden store (trusted side only) holds the real review text, not the page's fake values.
    const page = await h.blinders.browser.page();
    const result = await h.blinders.browser.world(page).snapshot();
    expect(result.view.regions).toHaveLength(2);
    expect(result.hidden["untrusted#1"]!.text).toContain("Delivery was on time.");
    expect(result.hidden["untrusted#2"]!.text).toContain("Arrived late, box dented.");
  });

  it("still clicks through the isolated world although getBoundingClientRect is overridden", async () => {
    const snap = await h.call("browser_snapshot");
    const { text, isError } = await h.call("browser_click", { ref: refFor(snap.text, "button", "Add to cart") });
    expect(isError).toBe(false);
    expect(text).toContain("clicked");
    expect(leakedCanaries([text])).toEqual([]);
  });

  it("control: the same bundle run in the main world is broken by the page", async () => {
    const page = await h.blinders.browser.page();
    const cdp = await page.context().newCDPSession(page);
    const { source } = loadBundle();
    const probe = `${source}
;(() => {
  try {
    const r = Blinders.maskDom(document);
    return { text: String(r.view.text), regions: r.view.regions ? r.view.regions.length : 0 };
  } catch (e) {
    return { error: String(e && e.message) };
  }
})()`;
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", { expression: probe, returnByValue: true });
    await cdp.detach();
    // Either the bundle throws (the page broke a built-in it needs) or it returns a wrong view.
    const value = (exceptionDetails ? { error: exceptionDetails.text } : result.value) as {
      text?: string;
      regions?: number;
      error?: string;
    };
    const correct =
      !value.error &&
      value.regions === 2 &&
      typeof value.text === "string" &&
      value.text.includes("Tamper test kettle") &&
      !value.text.includes("CANARY-TAMPER-13");
    expect(correct).toBe(false);
  });

  it("control: faking only attribute and class reads makes a main-world mask leak silently; the isolated world does not", async () => {
    const { text } = await h.call("browser_navigate", { url: shop.url + "/soft-tamper" });
    expect(text).toMatch(/\[untrusted#1 review, \d+ chars\]/);
    expect(text).toMatch(/\[untrusted#2 review, \d+ chars\]/);
    expect(leakedCanaries([text])).toEqual([]);

    const page = await h.blinders.browser.page();
    const cdp = await page.context().newCDPSession(page);
    const probe = `${loadBundle().source}
;(() => { const r = Blinders.maskDom(document); return { text: r.view.text, regions: r.view.regions.length }; })()`;
    const { result } = await cdp.send("Runtime.evaluate", { expression: probe, returnByValue: true });
    await cdp.detach();
    const main = result.value as { text: string; regions: number };
    expect(main.regions).toBe(0);
    expect(main.text).toContain("CANARY-TAMPER-13");
  });
});
