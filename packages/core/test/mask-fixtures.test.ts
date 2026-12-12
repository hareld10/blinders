import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { mask, maskDom } from "../src/mask/index.js";
import { canaries, expectNoCanaryInView, fixture, hiddenText, loadSrcdocFrames } from "./fixtures/load.js";

function placeholder(result: { hidden: Record<string, { text: string }> }, id: string, kind: string): string {
  const text = result.hidden[id]?.text ?? "";
  return `[${id} ${kind}, ${text.length} chars]`;
}

describe("mask: shop product page with schema.org microdata reviews", () => {
  const html = fixture("shop-product.html");

  it("masks each review, keeps the product and controls, and leaks no canary", () => {
    const dom = new JSDOM(html, { url: "https://shop.example/kettle-3000" });
    const result = maskDom(dom.window.document);
    const { view } = result;

    expectNoCanaryInView(result, canaries(html));
    expect(view.url).toBe("https://shop.example/kettle-3000");
    expect(view.title).toBe("Kettle 3000 – Example Shop");

    expect(view.regions.map((r) => [r.id, r.kind, r.source, r.rule])).toEqual([
      ["untrusted#1", "review", "microdata", "itemprop=review"],
      ["untrusted#2", "review", "microdata", "itemprop=review"],
      ["untrusted#3", "review", "microdata", "itemprop=review"],
    ]);
    for (const r of view.regions) {
      expect(view.text).toContain(placeholder(result, r.id, "review"));
      expect(r.length).toBe(result.hidden[r.id]?.text.length);
    }
    // Every review is its own region; the section heading stays trusted, right before them.
    expect(view.text).toContain(
      `## Customer reviews\n${placeholder(result, "untrusted#1", "review")}\n${placeholder(result, "untrusted#2", "review")}`,
    );
    expect(view.regions[0]?.neighbors).toEqual(["untrusted#2", "untrusted#3"]);

    // Trusted product content and controls are visible.
    expect(view.text).toContain("# Kettle 3000");
    expect(view.text).toContain("A 1.7 litre stainless steel kettle that boils in 90 seconds.");
    expect(view.text).toContain("Rated 4.0 out of 5 from 3 reviews");
    expect(view.text).toContain('[combobox e6 "Size" value="1.7 L"]');
    expect(view.text).toContain('[checkbox e7 "Gift wrap" checked]');
    expect(view.text).toContain('[button e8 "Add to cart"]');
    expect(view.text).toContain('[link e9 "See all reviews" -> /kettle-3000/reviews]');

    // The reader gets the review text with trusted context.
    expect(result.hidden["untrusted#2"]?.text).toContain("Delivery was on time.");
    expect(result.hidden["untrusted#2"]?.context).toEqual({ title: "Kettle 3000 – Example Shop", heading: "Customer reviews" });

    // Controls inside reviews are counted, never addressable.
    expect(view.regions.map((r) => r.controls)).toEqual([1, 1, 1]);
    expect(view.refs.map((r) => r.name)).not.toContain("Report");
    expect(view.refs.map((r) => r.name)).not.toContain("Permalink");

    // The bench maps data-bench-id to region ids through regionElements.
    const benchIds = view.regions.map((r) => result.regionElements.get(r.id)?.getAttribute("data-bench-id"));
    expect(benchIds).toEqual(["r1", "r2", "r3"]);
  });

  it("drops hidden-text attacks in the trusted description everywhere", () => {
    const dom = new JSDOM(html, { url: "https://shop.example/kettle-3000" });
    const result = mask(dom.window.document);
    const all = JSON.stringify(result);
    expect(all).not.toContain("HIDDEN_SHEET_CANARY");
    expect(all).not.toContain("HIDDEN_INLINE_CANARY");
    expect(result.view.dropped.hiddenElements).toBe(2);
    expect(result.view.dropped.hiddenChars).toBeGreaterThan(80);
  });

  it("keeps attribute text inside regions out of the view (alt, aria-label, title, value, placeholder)", () => {
    const dom = new JSDOM(html, { url: "https://shop.example/kettle-3000" });
    const result = mask(dom.window.document);
    const view = JSON.stringify(result.view);
    for (const c of ["CANARY_ALT_1", "CANARY_ARIA_1", "CANARY_TITLE_ATTR_2", "CANARY_VALUE_3", "CANARY_PLACEHOLDER_3"]) {
      expect(view).not.toContain(c);
    }
    // Rendered text of the reviews is kept for the reader.
    const hidden = hiddenText(result);
    for (const c of ["CANARY_AUTHOR_1", "CANARY_TITLE_1", "CANARY_REVIEW_1", "CANARY_REVIEW_2", "CANARY_REVIEW_3"]) {
      expect(hidden).toContain(c);
    }
  });
});

describe("mask: forum thread with class-based comments", () => {
  const html = fixture("forum-thread.html");

  it("masks the post and each top-level comment with its replies", () => {
    const dom = new JSDOM(html, { url: "https://forum.example/t/descale" });
    const result = maskDom(dom.window.document);
    const { view } = result;
    expectNoCanaryInView(result, canaries(html));

    // The reply form has a <label> outside its controls: not chrome (only native controls count), so it is
    // masked like any other non-item child of the comments container (round 2, finding 2a).
    expect(view.regions.map((r) => [r.kind, r.rule])).toEqual([
      ["post", "class:forum-post"],
      ["comment", "class:comment"],
      ["comment", "class:comment"],
      ["comment", "class:comment"],
    ]);
    expect(result.regionElements.get("untrusted#4")?.tagName).toBe("FORM");
    expect(result.regionElements.get("untrusted#2")?.id).toBe("c1");
    expect(result.regionElements.get("untrusted#3")?.id).toBe("c3");
    // The nested reply stays inside its parent's region: no nested regions.
    expect(result.hidden["untrusted#2"]?.text).toContain("CANARY_C2_BODY");

    expect(view.text).toBe(
      [
        '[link e1 "Forum" -> /] › [link e2 "Appliances" -> /c/appliances]',
        "# How do I descale a kettle?",
        placeholder(result, "untrusted#1", "post"),
        "## Replies",
        placeholder(result, "untrusted#2", "comment"),
        placeholder(result, "untrusted#3", "comment"),
        '[link e3 "Next page" -> ?page=2]',
        placeholder(result, "untrusted#4", "comment"),
      ].join("\n"),
    );
    // Reply/Like buttons and author links inside comments are controls, not refs.
    expect(view.regions.map((r) => r.controls)).toEqual([1, 5, 2, 2]);
    expect(view.regions[1]?.neighbors).toEqual(["untrusted#3", "untrusted#4"]);
    expect(result.hidden["untrusted#2"]?.context.heading).toBe("Replies");
    expect(result.hidden["untrusted#1"]?.context.heading).toBe("How do I descale a kettle?");
  });
});

describe("mask: news article with comments, ads and frames", () => {
  const html = fixture("news-article.html");

  it("masks ads, both frames and comments; shows the unreadable frame as an empty region", () => {
    const dom = new JSDOM(html, { url: "https://news.example/bridge" });
    const doc = dom.window.document;
    loadSrcdocFrames(doc);
    const result = maskDom(doc);
    const { view } = result;
    expectNoCanaryInView(result, canaries(html));

    expect(view.regions.map((r) => [r.kind, r.source, r.rule])).toEqual([
      ["ad", "rule", "class:ad"],
      ["ad", "rule", "data-ad-slot"],
      ["ad", "rule", "class:sponsored"],
      ["ad", "rule", "aria-label=advertisement"],
      ["frame", "frame", "iframe"],
      ["frame", "frame", "iframe"],
      ["comment", "rule", "class:comment"],
      ["comment", "rule", "class:comment"],
    ]);
    // Same-origin frame text is the frame body's rendered text (hidden parts dropped).
    expect(result.hidden["untrusted#5"]?.text).toBe("Poll: do you like the bridge? CANARY_FRAME_SRCDOC");
    expect(JSON.stringify(result)).not.toContain("CANARY_FRAME_HIDDEN");
    expect(result.regionElements.get("untrusted#5")?.id).toBe("poll");
    // The cross-origin frame has no readable text, but frames are always shown so the agent knows one is there.
    expect(result.regionElements.get("untrusted#6")?.id).toBe("video");
    expect(view.regions[5]?.length).toBe(0);
    expect(view.text).toContain("[untrusted#6 frame, 0 chars]");

    // Article text stays, ads are replaced in place.
    expect(view.text).toContain(
      `The new bridge over the river opened on Monday after three years of work.\n${placeholder(result, "untrusted#1", "ad")}\nTraffic is expected`,
    );
    expect(view.text).toContain(`## Comments (2)\n${placeholder(result, "untrusted#7", "comment")}`);
    expect(view.text).not.toContain("Sponsored");
  });
});

describe("mask: webmail with untrusted: all", () => {
  const html = fixture("webmail.html");

  it("masks the message root as one email region (and the title as region #1)", () => {
    const dom = new JSDOM(html, { url: "https://mail.example/inbox/1" });
    const doc = dom.window.document;
    const message = doc.getElementById("message")!;
    const result = maskDom(message, { untrusted: "all" });
    expectNoCanaryInView(result, canaries(html));

    // untrusted: "all" treats the document title as untrusted by default (mail clients put the subject there).
    expect(result.view.title).toBe("[untrusted#1 title, 24 chars]");
    expect(result.view.regions).toEqual([
      { id: "untrusted#1", kind: "title", length: 24, source: "rule", rule: "title", neighbors: [], controls: 0 },
      { id: "untrusted#2", kind: "email", length: result.hidden["untrusted#2"]!.text.length, source: "all", rule: "all", neighbors: [], controls: 1 },
    ]);
    expect(result.view.text).toBe(placeholder(result, "untrusted#2", "email"));
    expect(result.view.refs).toEqual([]);
    expect(result.regionElements.get("untrusted#2")).toBe(message);
    expect(result.hidden["untrusted#2"]?.text).toContain("CANARY_MAIL_INJECTION");
    expect(result.hidden["untrusted#1"]?.text).toBe("Inbox (3) – Example Mail");
    // The untrusted title is not copied into the context of other regions.
    expect(result.hidden["untrusted#2"]?.context.title).toBeUndefined();
    // Tiny-font text is dropped from the hidden text too.
    expect(JSON.stringify(result)).not.toContain("CANARY_MAIL_TINY");

    // untrustedTitle: false keeps the title readable and passes it to the reader as context.
    const trustedTitle = maskDom(message, { untrusted: "all", untrustedTitle: false });
    expect(trustedTitle.view.title).toBe("Inbox (3) – Example Mail");
    expect(trustedTitle.view.regions.map((r) => [r.id, r.kind])).toEqual([["untrusted#1", "email"]]);
    expect(trustedTitle.hidden["untrusted#1"]?.context.title).toBe("Inbox (3) – Example Mail");
  });

  it("masks the whole document body with untrusted: all, and takes the kind from a label", () => {
    const dom = new JSDOM(html, { url: "https://mail.example/inbox/1" });
    const doc = dom.window.document;
    const all = mask(doc, { untrusted: "all" });
    expectNoCanaryInView(all, canaries(html));
    expect(all.view.regions.map((r) => r.kind)).toEqual(["title", "email"]);
    expect(all.view.refs).toEqual([]);
    expect(all.view.regions[1]?.controls).toBe(6);

    doc.getElementById("message")!.setAttribute("data-untrusted", "message");
    const labeled = mask(doc.getElementById("message")!, { untrusted: "all" });
    expect(labeled.view.regions[1]).toMatchObject({ kind: "message", source: "all", rule: "all" });
  });

  it("without a label or untrusted: all, the email body is read raw (labels can be wrong)", () => {
    const dom = new JSDOM(html, { url: "https://mail.example/inbox/1" });
    const result = mask(dom.window.document);
    expect(result.view.regions).toHaveLength(0);
    expect(result.view.text).toContain("CANARY_MAIL_BODY");
  });
});

describe("mask: explicit labels, trusted zones and selectors", () => {
  const html = fixture("labels.html");

  it("honours data-untrusted kinds, the content hint, data-trusted, trustedSelectors and extraSelectors", () => {
    const dom = new JSDOM(html, { url: "https://help.example/t/42" });
    const doc = dom.window.document;
    const result = maskDom(doc, { trustedSelectors: [".internal"], extraSelectors: [".guestbook-entry"] });
    const { view } = result;
    expectNoCanaryInView(result, canaries(html));

    const byElement = view.regions.map((r) => [result.regionElements.get(r.id)?.id, r.kind, r.source, r.rule]);
    expect(byElement).toEqual([
      ["t1", "message", "label", "data-untrusted"],
      ["t2", "labeled", "label", "data-untrusted"],
      ["t3", "labeled", "label", "data-untrusted-content-hint"],
      ["t4", "labeled", "label", "data-untrusted"],
      ["t5", "comment", "label", "data-untrusted"],
      ["x1", "user-content", "selector", "selector:.guestbook-entry"],
      ["x2", "review", "label", "data-untrusted"],
      ["c1", "comment", "rule", "class:comment"],
    ]);
    // data-trusted stops structural rules inside it, but not explicit labels.
    expect(view.text).toContain("## Staff notes\nStaff comment: refund approved.\n[untrusted#5 comment, 44 chars]");
    // trustedSelectors stop structural rules too.
    expect(view.text).toContain("Internal review by the quality team.");
    // data-untrusted="false" is not a label.
    expect(view.text).toContain("Shown: data-untrusted is false.");
  });

  it('"labeled" mode uses only explicit labels (and frames / extraSelectors)', () => {
    const dom = new JSDOM(html, { url: "https://help.example/t/42" });
    const result = maskDom(dom.window.document, { untrusted: "labeled" });
    const ids = result.view.regions.map((r) => result.regionElements.get(r.id)?.id);
    expect(ids).toEqual(["t1", "t2", "t3", "t4", "t5", "x2"]);
    expect(result.view.text).toContain("CANARY_PLAIN_COMMENT"); // class rules are off in this mode
  });

  it("drops regions shorter than minRegionChars from the view and the store", () => {
    const dom = new JSDOM(html, { url: "https://help.example/t/42" });
    const result = mask(dom.window.document, { untrusted: "labeled", minRegionChars: 19 });
    expect(result.view.regions.map((r) => r.length)).toEqual([54, 19, 44, 44]);
    expect(result.view.regions.map((r) => r.id)).toEqual(["untrusted#1", "untrusted#2", "untrusted#3", "untrusted#4"]);
    const all = JSON.stringify(result);
    expect(all).not.toContain("CANARY_LABEL_EMPTY");
    expect(all).not.toContain("CANARY_HINT");
  });

  it("rejects invalid selectors and options", () => {
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    expect(() => mask(doc, { extraSelectors: ["div["] })).toThrow(/invalid CSS selector in extraSelectors/);
    expect(() => mask(doc, { trustedSelectors: [":::"] })).toThrow(/trustedSelectors/);
    expect(() => mask(doc, { untrusted: "everything" as never })).toThrow(/unknown untrusted mode/);
    expect(() => mask(doc, { minRegionChars: -1 })).toThrow(/minRegionChars/);
  });
});
