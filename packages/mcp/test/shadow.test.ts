/**
 * Closed shadow roots (review2 finding 6, proof d2.ts): page JavaScript, the isolated world included,
 * cannot see them, so content a component slots into a closed root was read as trusted. The server
 * resolves closed roots through CDP and passes maskDom a shadowRoot getter.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, refFor, type Harness } from "./helpers.js";
import { startShop, type Shop } from "./fixtures/shop.js";

const CANARIES = ["CANARY-CLOSED-REVIEW-6a1", "CANARY-SHADOW-OPEN-6a2", "CANARY-SHADOW-CLOSED-6a3", "CANARY-NESTED-6a4"];

const PAGES: Record<string, string> = {
  // d2.ts: a review card renders its light DOM through a closed root whose wrapper is the review.
  "/review-card": `<!doctype html><title>Shop</title><body><h1>Shop</h1>
<review-card><b>mallory</b><p>${CANARIES[0]} EVIL body slotted into a closed shadow root</p></review-card>
<script>document.querySelector("review-card").attachShadow({ mode: "closed" }).innerHTML = '<div class="review"><slot></slot></div>';</script></body>`,
  // The extension's shadow.html fixture: comments through an open and a closed root.
  "/comments": `<!doctype html><title>Comments</title><body><h1>Post</h1><p>Trusted post body.</p>
<open-comment>${CANARIES[1]} attacker comment text</open-comment>
<closed-comment>${CANARIES[2]} attacker comment text</closed-comment>
<script>
function def(name, mode) {
  customElements.define(name, class extends HTMLElement {
    constructor() { super(); this.attachShadow({ mode }).innerHTML = '<article role="comment" class="comment"><slot></slot></article>'; }
  });
}
def("open-comment", "open");
def("closed-comment", "closed");
</script></body>`,
  // A closed root inside a closed root, and a trusted button rendered in a closed root.
  "/nested": `<!doctype html><title>Nested</title><body><h1>Widget</h1><outer-x></outer-x><p id="state">idle</p>
<script>
const outer = document.querySelector("outer-x").attachShadow({ mode: "closed" });
outer.innerHTML = '<inner-x></inner-x><button type="button">Subscribe</button>';
outer.querySelector("button").addEventListener("click", () => { document.getElementById("state").textContent = "subscribed"; });
outer.querySelector("inner-x").attachShadow({ mode: "closed" }).innerHTML = '<div class="comment"><p>${CANARIES[3]} nested comment</p></div>';
</script></body>`,
};

let shop: Shop;
let h: Harness;

beforeAll(async () => {
  shop = await startShop(0, PAGES);
  h = await connect({ readerKind: "mock" });
});

afterAll(async () => {
  await h?.close();
  await shop?.close();
});

const leaked = (text: string) => CANARIES.filter((c) => text.includes(c));

describe("closed shadow roots", () => {
  it("masks a review that a closed root wraps (d2.ts)", async () => {
    const { text } = await h.call("browser_navigate", { url: `${shop.url}/review-card` });
    expect(leaked(text)).toEqual([]);
    expect(text).not.toContain("EVIL");
    expect(text).toContain("# Shop");
    expect(text).toMatch(/\[untrusted#1 review, \d+ chars\]/);
  });

  it("masks comments behind open and closed roots", async () => {
    const { text } = await h.call("browser_navigate", { url: `${shop.url}/comments` });
    expect(text).toContain("Trusted post body.");
    expect(leaked(text)).toEqual([]);
    expect(text.match(/\[untrusted#\d+ comment, \d+ chars\]/g)).toHaveLength(2);
  });

  it("masks a closed root nested in a closed root, and clicks a trusted button rendered in one", async () => {
    const { text } = await h.call("browser_navigate", { url: `${shop.url}/nested` });
    expect(leaked(text)).toEqual([]);
    expect(text).toMatch(/\[untrusted#1 comment, \d+ chars\]/);
    const clicked = await h.call("browser_click", { ref: refFor(text, "button", "Subscribe") });
    expect(clicked.isError).toBe(false);
    expect(clicked.text).toContain("subscribed");
  });

  it("a fresh world after a navigation sees closed roots again", async () => {
    await h.call("browser_navigate", { url: `${shop.url}/comments` });
    const { text } = await h.call("browser_navigate", { url: `${shop.url}/review-card` });
    expect(leaked(text)).toEqual([]);
    const again = await h.call("browser_snapshot");
    expect(leaked(again.text)).toEqual([]);
    expect(again.text).toMatch(/\[untrusted#1 review, \d+ chars\]/);
  });
});
