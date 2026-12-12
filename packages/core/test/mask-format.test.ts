import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { mask, maskDom } from "../src/mask/index.js";
import { canaries, expectNoCanaryInView, fixture } from "./fixtures/load.js";

describe("mask: serialization format and refs", () => {
  const html = `<!doctype html><title>Format</title><body>
    <h1>Title</h1>
    <h2>Sub <a href="/sub">section</a></h2>
    <p>Para one   with
       spaces and <b>bold</b><i>italic</i> words.</p>
    <ul><li>A</li><li>B<ul><li>B1</li></ul></li></ul>
    <ol><li><p>Step one</p></li></ol>
    <table><tr><th>Name</th><th>Price</th></tr><tr><td>Kettle</td><td>$49</td></tr></table>
    <p><a href="/pricing">Pricing</a> <a href="/x" aria-label="Close dialog"><svg></svg></a> <a>no href</a></p>
    <p><button>Add to cart</button> <button disabled>Sold out</button> <input type="submit" value="Buy"> <input type="submit"></p>
    <p><label for="s">Search</label> <input id="s" value="kettle"> <input type="email" placeholder="Email"> <input type="password" value="hunter2"></p>
    <p><label><input type="checkbox" checked> Gift wrap</label> <label><input type="radio" name="r"> Express</label></p>
    <p><label for="sz">Size</label> <select id="sz"><option>S</option><option selected>M</option></select></p>
    <p><textarea aria-label="Note">hello</textarea> <span id="lbl">Quantity</span> <input type="number" aria-labelledby="lbl" value="2"> <input type="range" aria-label="Volume" value="30"></p>
    <p><img src="a.png" alt="Kettle photo"> <img src="b.png" alt=""> <img src="c.png"></p>
    <div role="button" tabindex="0">Custom</div><div role="checkbox" aria-checked="true">Custom check</div>
    <div role="tablist"><div role="tab" aria-selected="true">Specs</div><div role="tab">Reviews</div></div>
    <div contenteditable="true">Draft text</div>
    <pre>line 1
  line 2</pre>
    <p>a<br>b</p>
  </body>`;

  it("writes headings, paragraphs, lists, tables, controls and images in the documented format", () => {
    const dom = new JSDOM(html, { url: "https://example.test/" });
    const result = maskDom(dom.window.document);
    expect(result.view.text).toBe(
      [
        "# Title",
        '## Sub [link e1 "section" -> /sub]',
        "Para one with spaces and bolditalic words.",
        "- A",
        "- B",
        "  - B1",
        "- Step one",
        "Name | Price",
        "Kettle | $49",
        '[link e2 "Pricing" -> /pricing] [link e3 "Close dialog" -> /x] no href',
        '[button e4 "Add to cart"] [button e5 "Sold out" disabled] [button e6 "Buy"] [button e7 "Submit"]',
        '[textbox e8 "Search" value="kettle"] [textbox e9 "Email" value=""] [textbox e10 "" value="*******"]',
        '[checkbox e11 "Gift wrap" checked] [radio e12 "Express"]',
        '[combobox e13 "Size" value="M"]',
        // Multi-line fields show only their length (they often hold quoted mail or drafts).
        '[textbox e14 "Note" value=[5 chars]] Quantity [textbox e15 "Quantity" value="2"] [slider e16 "Volume" value="30"]',
        '[img "Kettle photo"]',
        '[button e17 "Custom"] [checkbox e18 "Custom check" checked]',
        '[tab e19 "Specs" selected] [tab e20 "Reviews"]',
        '[textbox e21 "" value=[10 chars]]',
        "line 1",
        "  line 2",
        "a",
        "b",
      ].join("\n"),
    );
  });

  it("returns refs in document order with an element map for adapters", () => {
    const dom = new JSDOM(html, { url: "https://example.test/" });
    const doc = dom.window.document;
    const result = maskDom(doc);
    const refs = result.view.refs;
    expect(refs.map((r) => r.ref)).toEqual(Array.from({ length: 21 }, (_, i) => `e${i + 1}`));
    expect(refs[1]).toEqual({ ref: "e2", role: "link", name: "Pricing", href: "/pricing" });
    expect(refs[7]).toEqual({ ref: "e8", role: "textbox", name: "Search", value: "kettle" });
    expect(refs[12]).toEqual({ ref: "e13", role: "combobox", name: "Size", value: "M" });
    expect(result.elements.get("e8")).toBe(doc.getElementById("s"));
    expect(result.elements.get("e13")).toBe(doc.getElementById("sz"));
    expect(result.elements.size).toBe(21);
  });

  it("never names a trusted control with text from a region (labels, aria-labelledby, link content)", () => {
    const doc = new JSDOM(`<body>
      <div class="review" id="r">Great! <span id="evil">CANARY_LABELLEDBY</span> <label for="q">CANARY_LABEL_FOR</label></div>
      <button aria-labelledby="evil">Buy</button>
      <input id="q">
      <a href="/r/1"><span>Card</span><div class="review">CANARY_IN_LINK</div></a>
    </body>`).window.document;
    const result = maskDom(doc);
    expectNoCanaryInView(result, ["CANARY_LABELLEDBY", "CANARY_LABEL_FOR", "CANARY_IN_LINK"]);
    expect(result.view.text).toBe(
      ['[untrusted#1 review, 41 chars]', '[button e1 "Buy"] [textbox e2 "" value=""] [link e3 "Card" -> /r/1]', "[untrusted#2 review, 14 chars]"].join("\n"),
    );
    expect(result.hidden["untrusted#2"]?.text).toBe("CANARY_IN_LINK");
  });

  it("serializes each region in place as exactly [untrusted#N kind, L chars]", () => {
    const doc = new JSDOM(`<p>Before <span data-untrusted="comment">inline words</span> after.</p><div data-untrusted="review">block</div>`).window
      .document;
    const result = mask(doc);
    expect(result.view.text).toBe("Before [untrusted#1 comment, 12 chars] after.\n[untrusted#2 review, 5 chars]");
    expect(result.view.text).toMatch(/^Before \[untrusted#\d+ [a-z-]+, \d+ chars\] after\./);
  });
});

describe("mask: containers of repeated items", () => {
  it("splits a reviews section into one region per review; the heading and links stay trusted", () => {
    const html = `<body><section id="reviews">
      <h2>Customer reviews</h2>
      <div class="review">One CANARY_SPLIT_1</div>
      <div class="review">Two CANARY_SPLIT_2</div>
      <div class="review">Three CANARY_SPLIT_3</div>
      <a href="/all">See all 213 reviews</a>
    </section></body>`;
    const result = maskDom(new JSDOM(html).window.document);
    expectNoCanaryInView(result, canaries(html));
    expect(result.view.text).toBe(
      [
        "## Customer reviews",
        "[untrusted#1 review, 18 chars]",
        "[untrusted#2 review, 18 chars]",
        "[untrusted#3 review, 20 chars]",
        '[link e1 "See all 213 reviews" -> /all]',
      ].join("\n"),
    );
    expect(result.view.regions.map((r) => r.neighbors)).toEqual([
      ["untrusted#2", "untrusted#3"],
      ["untrusted#1", "untrusted#3"],
      ["untrusted#1", "untrusted#2"],
    ]);
  });

  it("splits plain list items and looks through wrappers to the repeated items", () => {
    const html = `<body>
      <ul class="comments"><li>First CANARY_LI_1</li><li>Second CANARY_LI_2</li></ul>
      <div class="reviews-section"><h3>Reviews</h3><div class="inner"><article>A CANARY_ART_1</article><article>B CANARY_ART_2</article></div></div>
    </body>`;
    const result = maskDom(new JSDOM(html).window.document);
    expectNoCanaryInView(result, canaries(html));
    expect(result.view.regions.map((r) => result.regionElements.get(r.id)?.tagName)).toEqual(["LI", "LI", "ARTICLE", "ARTICLE"]);
    expect(result.view.text).toContain("### Reviews\n[untrusted#3 review");
    expect(result.view.regions[2]?.neighbors).toEqual(["untrusted#4"]);
  });

  it("finds list items through unnamed wrappers (GitHub-style timeline); only direct chrome stays trusted", () => {
    const html = `<body><div class="commentsContainer__x1">
      <div>
        <h2 class="sr-only">Activity</h2>
        <div class="crawlerPagination"><a href="?page=2">Next</a></div>
        <ol role="list"><li><div><b>user1</b> commented: CANARY_GH_1</div></li><li><div><b>user2</b> commented: CANARY_GH_2</div></li></ol>
      </div>
    </div>
    <section class="comments"><h2>Comments</h2><form class="comment-form"><textarea aria-label="Comment"></textarea><button>Post</button></form></section>
    </body>`;
    const result = maskDom(new JSDOM(html).window.document);
    expectNoCanaryInView(result, canaries(html));
    // The heading and pagination sit one level below the container, where attacker markup could sit
    // too: they are masked. The <ol role="list"> is a list the site wrote (Markdown never sets a role),
    // so its rows are items. The comments section below has no items at all: no list evidence, one
    // region (round 2, finding 2b).
    expect(result.view.text).toBe(
      [
        "[untrusted#1 comment, 8 chars]",
        "[untrusted#2 comment, 4 chars]",
        "[untrusted#3 comment, 28 chars]",
        "[untrusted#4 comment, 28 chars]",
        "[untrusted#5 comment, 13 chars]",
      ].join("\n"),
    );
    expect(result.view.regions.map((r) => result.regionElements.get(r.id)?.tagName)).toEqual(["H2", "DIV", "LI", "LI", "SECTION"]);
    // The heading and pagination are one unit (the wrapper); the rows are separate items.
    const key = (id: string) => result.hidden[id]?.budgetKey;
    expect(key("untrusted#1")).toBeTruthy();
    expect(key("untrusted#1")).toBe(key("untrusted#2"));
    expect(key("untrusted#3")).toBeUndefined();
    // Without the role the list could be one comment's Markdown: the whole timeline is one region.
    const plain = maskDom(new JSDOM(html.replace(' role="list"', "")).window.document);
    expect(plain.view.regions.map((r) => plain.regionElements.get(r.id)?.className)).toEqual(["commentsContainer__x1", "comments"]);
  });

  it("keeps a container whole when it has loose text or no list structure", () => {
    const html = `<body>
      <div class="comments">3 comments so far CANARY_LOOSE <div class="comment">x CANARY_LOOSE_ITEM</div></div>
      <div class="comments"><div><div class="meta"><a href="/u/a">alice CANARY_AUTHOR_LINK</a></div><p>para 1 CANARY_P1</p><p>para 2</p></div></div>
    </body>`;
    const result = maskDom(new JSDOM(html).window.document);
    expectNoCanaryInView(result, canaries(html));
    expect(result.view.regions).toHaveLength(2);
    expect(result.view.refs).toEqual([]);
  });

  it("treats repeated headings in a flat list as item text, and never trusts text inside a matching item", () => {
    const html = `<body>
      <div class="reviews"><h3>Title CANARY_FLAT_1</h3><p>Body one</p><h3>Title CANARY_FLAT_2</h3><p>Body two</p></div>
      <ol class="comments">
        <li class="comments-subtree"><div class="comment"><a href="/u/x">x</a><div role="heading">CANARY_ROLE_HEADING</div></div>
          <ol class="comments"><li class="comments-subtree"><div class="comment"><a href="/u/y">y</a> CANARY_NESTED</div></li></ol></li>
        <li class="comments-subtree"><div class="comment"><a href="/u/z">z</a> CANARY_SECOND</div></li>
      </ol>
    </body>`;
    const result = maskDom(new JSDOM(html).window.document);
    expectNoCanaryInView(result, canaries(html));
    // Each comment of the nested tree is its own region.
    const comments = result.view.regions.filter((r) => r.kind === "comment");
    expect(comments).toHaveLength(3);
    // Repeated classless headings and paragraphs are no list evidence (they may be spliced comment
    // bodies, round 2 finding 2a): the reviews container is one region.
    expect(result.view.regions.filter((r) => r.kind === "review")).toHaveLength(1);
  });
});

describe("mask: neighbors and context", () => {
  it("groups neighbors by container and takes the nearest preceding trusted heading", () => {
    const html = `<!doctype html><title>Compare kettles</title><body>
      <h2>Reviews of A</h2>
      <div class="reviews"><div class="review">a1</div><div class="review"><h3>Inner heading</h3>a2</div></div>
      <h2>Reviews of B</h2>
      <div class="reviews"><div class="review">b1</div></div>
      <p>Text</p>
      <div class="comment">c1</div>
    </body>`;
    const result = mask(new JSDOM(html).window.document);
    // B's list has one review: no list evidence, so div.reviews is one region in <body>, next to c1.
    expect(result.view.regions.map((r) => r.neighbors)).toEqual([["untrusted#2"], ["untrusted#1"], ["untrusted#4"], ["untrusted#3"]]);
    expect(Object.values(result.hidden).map((h) => h.context)).toEqual([
      { title: "Compare kettles", heading: "Reviews of A" },
      { title: "Compare kettles", heading: "Reviews of A" },
      { title: "Compare kettles", heading: "Reviews of B" },
      { title: "Compare kettles", heading: "Reviews of B" },
    ]);
    expect(result.hidden["untrusted#2"]?.text).toBe("Inner heading\na2");
  });

  it("uses site-specific rules keyed by the document hostname", () => {
    const html = `<body><table class="comment-tree">
      <tr class="athing comtr"><td><span class="comhead"><a href="user?id=a" class="hnuser">a CANARY_HN_USER</a></span>
        <div class="commtext c00">Comment text CANARY_HN_TEXT</div></td></tr>
      <tr class="athing comtr"><td><div class="commtext c00">Second</div></td></tr>
    </table></body>`;
    const onHn = mask(new JSDOM(html, { url: "https://news.ycombinator.com/item?id=1" }).window.document);
    expectNoCanaryInView(onHn, canaries(html));
    expect(onHn.view.regions.map((r) => r.rule)).toEqual(["site:news.ycombinator.com", "site:news.ycombinator.com"]);
    // Elsewhere the same markup is not matched by the HN rule.
    const elsewhere = mask(new JSDOM(html, { url: "https://example.test/" }).window.document);
    expect(elsewhere.view.regions.every((r) => !r.rule.startsWith("site:"))).toBe(true);
  });
});

describe("mask: determinism and performance", () => {
  it("returns identical output for identical input", () => {
    const html = fixture("shop-product.html");
    const a = new JSDOM(html, { url: "https://shop.example/k" }).window.document;
    const b = new JSDOM(html, { url: "https://shop.example/k" }).window.document;
    const first = JSON.stringify(mask(a));
    expect(JSON.stringify(mask(a))).toBe(first);
    expect(JSON.stringify(mask(b))).toBe(first);
    // Structured-clone safe.
    expect(JSON.stringify(structuredClone(mask(a)))).toBe(first);
  });

  it("masks a synthetic 5,000-element page well under 200 ms", () => {
    const parts: string[] = [
      `<style>.promo-hidden{display:none}.offscreen{position:absolute;left:-9999px}.card .price{color:#333}</style>`,
      `<header><nav><a href="/">Home</a> <a href="/deals">Deals</a></nav><input aria-label="Search"></header><main><h1>Kettles</h1>`,
    ];
    for (let i = 0; i < 250; i++) {
      parts.push(
        `<div class="card"><h3>Kettle ${i}</h3><p>Fast kettle <b>${i}</b> litres.</p><span class="price">$${i}</span>` +
          `<a href="/p/${i}">View</a><button>Add</button><img src="/i/${i}.png" alt="Kettle ${i}"><ul><li>Steel</li><li>Glass</li></ul>` +
          `<p class="promo-hidden">hidden ${i}</p></div>`,
      );
    }
    parts.push(`<section id="reviews"><h2>Reviews</h2>`);
    for (let i = 0; i < 250; i++) {
      parts.push(`<div class="review"><span>user${i}</span><p>Review ${i} text</p><button>Helpful</button></div>`);
    }
    parts.push(`</section><table>`);
    for (let i = 0; i < 250; i++) parts.push(`<tr><td>Spec ${i}</td><td>Value</td><td><a href="#${i}">more</a></td></tr>`);
    parts.push(`</table></main>`);
    const dom = new JSDOM(`<!doctype html><title>Perf</title><body>${parts.join("")}</body>`, { url: "https://perf.example/" });
    const doc = dom.window.document;
    expect(doc.body.querySelectorAll("*").length).toBeGreaterThanOrEqual(5000);

    mask(doc); // warm up the JIT
    const times: number[] = [];
    let result = mask(doc);
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      result = mask(doc);
      times.push(performance.now() - t0);
    }
    const best = Math.min(...times);
    expect(result.view.regions).toHaveLength(250);
    expect(result.view.text).not.toContain("hidden 1");
    // Shared CI runners are several times slower than a laptop; there the check only catches gross regressions.
    expect(best).toBeLessThan(process.env.CI ? 1000 : 200);
  });
});
