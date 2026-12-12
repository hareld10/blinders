import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { mask, maskDom } from "../src/mask/index.js";
import { fixture, hiddenText } from "./fixtures/load.js";

const HIDDEN_MARKERS = (html: string) => Array.from(new Set(html.match(/H_[A-Z0-9_]+/g) ?? [])).sort();

describe("jsdom style support (what the hidden-text tests rely on)", () => {
  it("applies stylesheet rules, @media screen rules and inherited visibility in getComputedStyle", () => {
    const dom = new JSDOM(fixture("hidden-text.html"));
    const { document: doc } = dom.window;
    const cs = (sel: string) => dom.window.getComputedStyle(doc.querySelector(sel)!);
    expect(cs(".sheet-none").display).toBe("none");
    expect(cs(".media-none").display).toBe("none");
    expect(cs(".sheet-invisible").visibility).toBe("hidden");
    expect(cs(".sheet-transparent").opacity).toBe("0");
    expect(cs(".sheet-tiny").fontSize).toBe("0px");
    expect(cs(".sheet-offscreen").left).toBe("-9999px");
    // Inheritance is implemented for visibility only; font-size is inherited by mask itself.
    expect(cs(".sheet-invisible > span").visibility).toBe("visible");
  });
});

describe("mask: non-rendered content is dropped everywhere", () => {
  const html = fixture("hidden-text.html");

  it("drops inline-style, stylesheet and attribute hiding in trusted text and region text", () => {
    const dom = new JSDOM(html, { url: "https://shop.example/hidden" });
    const result = maskDom(dom.window.document);
    const all = JSON.stringify(result);
    const markers = HIDDEN_MARKERS(html);
    expect(markers.length).toBeGreaterThan(25);
    for (const m of markers) expect(all, `${m} should be dropped`).not.toContain(m);

    const text = result.view.text;
    expect(text).toContain("Visible description VISIBLE_OK.");
    expect(text).toContain("VISIBLE_CHILD_OK"); // visibility: visible inside visibility: hidden
    expect(text).toContain("SR_ONLY_OK"); // screen-reader-only text (clip to 1px) is kept
    expect(text).toContain('[button e1 "More details SUMMARY_OK"]'); // summary of closed <details>
    expect(text).toContain("DETAILS_OPEN_OK");
    expect(text).toContain("FONT_RESET_OK"); // absolute font-size inside font-size: 0
    // A visibility: hidden link cannot be seen or clicked: no ref.
    expect(result.view.refs.map((r) => r.href)).not.toContain("/x");

    // Hidden parts of regions are dropped from the reader's text as well.
    expect(hiddenText(result)).toContain("R_VISIBLE_OK");
    expect(hiddenText(result)).toContain("R2_OK");
    expect(result.view.dropped.hiddenElements).toBeGreaterThanOrEqual(24);
    expect(result.view.dropped.hiddenChars).toBeGreaterThan(300);
  });

  it("checks every element when there are too many hiding rules to pre-filter (full mode)", () => {
    // 500 hiding rules exceed the pre-filter budget, so every element gets a computed-style read.
    const rules = Array.from({ length: 500 }, (_, i) => `.gen-${i} { display: none; }`).join("\n");
    const doc = new JSDOM(
      `<style>${rules}</style><p class="gen-499">H_FULL_MODE</p><p class="sheet-x">shown</p><p style="opacity:0">H_FULL_INLINE</p>`,
    ).window.document;
    const result = mask(doc);
    expect(result.view.text).toBe("shown");
    expect(JSON.stringify(result)).not.toMatch(/H_FULL/);
  });

  it("falls back to inline style when the document has no defaultView", () => {
    const dom = new JSDOM("");
    const doc = dom.window.document.implementation.createHTMLDocument("detached");
    expect(doc.defaultView).toBeNull();
    doc.body.innerHTML = `
      <p>Visible</p>
      <p style="display:none">H_INLINE_NONE</p>
      <p style="visibility:hidden">H_INLINE_VIS</p>
      <div style="font-size:0"><span>H_INLINE_FONT</span></div>
      <p hidden>H_ATTR</p>
      <div class="review">review text R_OK</div>`;
    const result = mask(doc);
    expect(result.view.text).toBe("Visible\n[untrusted#1 review, 16 chars]");
    expect(JSON.stringify(result)).not.toMatch(/H_[A-Z]/);
    expect(result.view.dropped.hiddenElements).toBe(4);
  });

  it("does not hide text because of rules on pseudo-elements or rules that show elements", () => {
    const doc = new JSDOM(`
      <style>.a::before { content: "x"; display: none; } .b { display: block; } .c:hover { opacity: 0; }</style>
      <p class="a">A_OK</p><p class="b">B_OK</p><p class="c">C_OK</p>`).window.document;
    expect(mask(doc).view.text).toBe("A_OK\nB_OK\nC_OK");
  });
});

describe("mask: open shadow DOM", () => {
  it("traverses open shadow roots and slots, masks regions inside them, counts unslotted content", () => {
    const dom = new JSDOM(`<!doctype html><body><h1>Shop</h1><div id="widget"><p>Slotted LIGHT_OK</p><span slot="nowhere">H_UNSLOTTED</span></div><p>After</p></body>`, {
      url: "https://shop.example/",
    });
    const doc = dom.window.document;
    const host = doc.getElementById("widget")!;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <h2>Widget reviews</h2>
      <div class="review">Shadow review CANARY_SHADOW_REVIEW</div>
      <slot></slot>
      <button>Shadow button</button>
      <p style="display:none">H_SHADOW_HIDDEN</p>`;
    const result = maskDom(doc);
    const { view } = result;

    expect(JSON.stringify(view)).not.toContain("CANARY_SHADOW_REVIEW");
    expect(JSON.stringify(result)).not.toMatch(/H_[A-Z]/);
    expect(result.hidden["untrusted#1"]?.text).toBe("Shadow review CANARY_SHADOW_REVIEW");
    expect(result.hidden["untrusted#1"]?.context.heading).toBe("Widget reviews");
    expect(view.text).toBe(
      ["# Shop", "## Widget reviews", "[untrusted#1 review, 34 chars]", "Slotted LIGHT_OK", '[button e1 "Shadow button"]', "After"].join("\n"),
    );
    expect(result.elements.get("e1")?.getRootNode()).toBe(shadow);
    expect(view.dropped.hiddenElements).toBe(2); // the unslotted span and the hidden paragraph
  });
});
