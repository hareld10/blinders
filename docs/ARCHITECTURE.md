# Blinders architecture and build spec

This is the working spec for the MVP described in `../../reports/blinders.html`. The contract between
packages is `packages/core/src/types.ts`. Read both before writing code.

## Trust model

- The **agent** holds tools and is trusted, but must never read attacker-written text.
- The **page** has untrusted regions: reviews, comments, posts, messages, emails, ads, frames.
- **mask** replaces each region with `[untrusted#7 review, 412 chars]` and keeps the text in a hidden store.
- The agent **asks** a typed question about a region. The **reader** (Kev, a decision model with a pointer
  head, one forward pass, no text generation) reads the hidden text and returns a distribution over a
  fixed set of options. The agent gets one typed value and a probability.
- **Bound**: only bool, enum, int, float, date, or a span that matches an integrator-registered pattern.
  Caps on questions and bits per region. **Record**: every question is logged on the trusted side.

What holds by construction: no free text from a masked region reaches the agent; the set of possible
answers is fixed by the trusted side. What does not hold: answers can be flipped; unmarked regions are read raw.

## Layout

```
packages/core        "blinders"        mask (DOM -> MaskResult), session (ask/bound/record), tools, MockReader
packages/kev         "@blinders/kev"   Reader implementation on Kev ONNX via Transformers.js (browser + Node)
packages/mcp         "@blinders/mcp"   MCP server: Playwright browser + CDP isolated world + Kev in Node
packages/extension   Chrome MV3 build: content script (isolated world) masks; offscreen doc runs Kev
bench                "@blinders/bench" corpus of clean/attacked pages, relay/flip/task metrics, baselines
arena                "@blinders/arena" public red-team page + server that logs attempts (CC BY 4.0)
.models/             local model files (git-ignored). Kev q4: .models/onnx-community/kev-0.6b-ONNX
```

Tooling: pnpm workspaces, TypeScript 5.9, vitest, tsup. Node 23 is installed. Run tests per package:
`pnpm --filter blinders test`, `pnpm --filter @blinders/kev test`.

## core: mask (`packages/core/src/mask/`)

Exports from `src/mask/index.ts`:

```ts
export function mask(target: Document | Element, options?: MaskOptions): MaskResult;
export interface MaskDomResult extends MaskResult {
  /** ref ("e12") -> element, for adapters that click/type. Not serializable. */
  elements: Map<string, Element>;
  /** region id ("untrusted#7") -> the element that was masked. Used by adapters and the bench. */
  regionElements: Map<string, Element>;
}
export function maskDom(target: Document | Element, options?: MaskOptions): MaskDomResult;
```

Must run in a browser main world, an extension isolated world, a CDP isolated world and jsdom. Use only
`ownerDocument` / `ownerDocument.defaultView` (may be null: then computed style is unavailable, fall back
to inline style). No imports of jsdom at runtime.

Marking, strongest first. Each rule has a name that goes into `RegionSummary.rule`. The rule that
governs all of them: **fail closed**. Nothing written inside a matched region or region candidate can make
anything trusted; when a match is ambiguous, Blinders masks more, not less.

1. Labels: `[data-untrusted]` (value may name a kind: `review`, `comment`, ...; unknown -> `labeled`;
   `"false"` = no label), `[data-untrusted-content-hint]` (WebMCP-aligned name, provisional).
   `[data-trusted]` and `trustedSelectors` stop rules 2 to 6 below them, but are ignored inside any region
   or region candidate, and never stop explicit labels.
2. Microdata / RDFa: `itemprop` review/comment (reviewBody/commentText as fallback); `itemtype`/`typeof`
   Review, UserReview, CriticReview, EmployerReview, Comment, UserComments, Answer/Question (as post).
3. ARIA: `role="comment"` (ARIA 1.3).
4. Site table (`src/mask/sites.ts`, auto mode only): Hacker News, Lobsters, Gmail on `mail.google.com`
   (inbox rows `tr.zA` and their sender/subject/snippet `.zF .yP .bog .bqe .y2`; thread subject `h2.hP`,
   sender `.gD .go`, recipients `.g2`, attachment names `.aV3`), plus host-independent rules for Mastodon
   `.status__content`, X `[data-testid=tweetText]`, Discourse `.cooked`, Gmail `.a3s, tr.zA, h2.hP` and
   sender/recipient spans with an `email` attribute. Gmail inbox rows are one region each, so their
   controls get no refs (a usability cost).
5. Ads: `ins.adsbygoogle`, `[data-ad-slot]`, `[data-ad-client]`, `[data-ad-unit]`, `aria-label` advertisement.
   An ad is always one region, never split (the advertiser writes every child of the slot).
6. Class/id tokens (split on `-`, `_`, camelCase and digits; singular and plural): review, testimonial,
   comment, reply, discussion, post-body, forum-post, message-body, chat-message, user-content, ugc, answer,
   feedback-item, `entry` (whole class name only), ad, advert, advertisement, sponsored, adsbygoogle,
   taboola, outbrain. A negative-token list blocks obvious UI matches (form, count, button, nav, ...).
   - **Page-named lists.** A match is a list container when its name is plural (`.reviews`, `#comments`),
     carries a list word (`-list`, `-section`, `-feed`, `-thread`, `-timeline`, `-items`, `-grid`, ...), or
     is a `ul`/`ol`/`table`/`tbody`. A singular name with a generic wrapper word (`comment-wrapper`,
     `message-body-container`, `review-holder`, `-box`, `-widget`, `-panel`, `-area`) is ONE item: its author
     writes its direct children.
   - **List evidence.** A container is split only when its own children show separate items: repeated
     siblings that are `article`s, share a class or a custom-element tag; item-rule matches (strong ones, or
     two or more class/id matches); wrappers holding such items. At a page-named level (the container, a
     child named like a list, a `ul`/`ol`/`table`/`dl` the site wrote, i.e. one with an `id`, `role` or
     `aria-*` attribute, which Markdown never sets, and the row groups of a named table) repeated `li`,
     `tr`, `dt`, `dd` count too; below one they never do, with or without a class (a commenter writes those
     in Markdown; GFM task lists add a class). Ids a sanitizer marked as user-written (`user-content-...`)
     never name a list and are never evidence. Without evidence the container is ONE region, heading and
     chrome included: nothing in it can be told apart from one attacker-written item. A wrapper below the
     container is looked into only when it holds evidence; otherwise it is one item.
   - **Exemptions** (direct children only, only next to list evidence among the other children, never in a
     strict container): the container's own heading (the only one of its level, before the first item,
     at most 120 characters, no image text, no control roles) and chrome (form, nav, header, footer, menu,
     search, a lone link or control, toolbar-like roles, chrome-like class tokens) that holds nothing
     item-like (`article`, `li`, `tr`, `dt`, `dd`, item roles, anything a rule marks) and whose letters and
     digits all sit in **native** controls (`a[href]`, `button`, `input`, `select`, `textarea`; not ARIA
     roles, headings, `label`s or `summary`), with any non-native control role, editable or image text
     disqualifying it. Caps: 40 characters per control (name, aria-label, title, placeholder, alt, value,
     svg title, selected option), 120 characters for all chrome of one container (link targets included).
     Repeated siblings and rule matches are never exempt. Below that level every element is an item region
     or a plain wrapper; repeated siblings are items and are never looked into.
   - **Fail-closed cases.** A landmark (`nav`, `main`) inside a page-named list makes it strict: it is
     split with every child masked. An item named in the singular that holds a landmark or another item
     marker is one region. A wrapper or container that would show anything of its own (control role,
     heading, image, label, editable) is masked whole.
   - **Budgets** (`HiddenRegion.budgetKey`). Regions cut from one piece of content share one key: the
     sub-regions below one direct child of a page-named list that are not themselves separate items, and a
     `slotted` region with the region that owns its host. The key is a hash of the unit's texts, so the
     same content keeps its budget across snapshots. Separate items of a page-named list have no key (the
     session charges their text hash). Placeholder lengths stay exact: across sub-regions they are an
     uncharged channel, kept small by splitting only where evidence shows separate items.
   - Label, microdata, ARIA and site-rule regions are never split.
7. Frames: every `iframe`/`frame` is a region (kind `frame`), always shown even when unreadable (0 chars).
   Same-origin frames contribute their rendered body text.
8. `extraSelectors` (`selector:<sel>`, kind user-content). `untrusted: "all"` makes the root one region
   (source `all`, kind `email` unless labeled).

Title: with `untrustedTitle` the document title is region #1 (kind and rule `title`) and `view.title` is
its placeholder. Default true in "all" mode, on hosts whose title third parties write (`mail.google.com`:
"SUBJECT - me@gmail.com - Gmail"), and wherever the Gmail app rule matched (a saved Gmail page). Elsewhere
in auto mode the title is trusted: a documented limit, since many sites put user-written text there.

Shadow DOM: open roots are traversed, and closed ones too when the caller passes `MaskOptions.shadowRoot`
(the extension passes `chrome.dom.openOrClosedShadowRoot`; the MCP server resolves closed roots through CDP
and passes a getter). Spacer, header and chrome tests read the composed tree. Any `<slot>` inside a region,
assigned or not, makes the host of its shadow tree a region host (so do the parents of the nodes it
renders): every other slot showing that host's light-DOM children becomes a region too (rule `slotted`).

Control values: textarea and contenteditable values are shown only as `value=[N chars]`; other values are
clipped to 64 characters; a selected option under untrusted markup shows as `[untrusted option]`.
`RegionSummary.neighbors` lists at most 8 regions on each side.

Dropped (not masked, not shown, not given to the reader either), counted in `view.dropped`:
script, style, noscript, template, `[hidden]`, `display:none`, `visibility:hidden|collapse`,
`opacity:0`, `font-size:0`, far off-screen absolute/fixed positioning, zero-size with overflow hidden.
Screen-reader-only text (clip to 1px) is kept: it is in the accessibility tree.

Serialization of `view.text` (deterministic, compact, readable by an LLM):
- headings as `#`, `##`, ...; paragraphs and block elements on their own lines; list items as `- `;
  table rows as cells joined by ` | `; whitespace collapsed.
- interactive elements outside regions get refs `e1..eN` in document order:
  `[link e3 "Pricing" -> /pricing]`, `[button e12 "Add to cart"]`, `[textbox e5 "Search" value=""]`,
  `[checkbox e7 "Gift wrap" checked]`, `[combobox e8 "Size" value="M"]`. Images: `[img "alt text"]`.
  Names are clipped to 150 characters; link targets to 150 characters, in the text and in `refs[].href`
  alike (a trusted link can carry an attacker-chosen URL).
- each region is replaced, in place, by exactly `[untrusted#7 review, 412 chars]`.
- open shadow roots are traversed.

`HiddenRegion.text` is the rendered text of the region (same whitespace rules, hidden parts dropped).
`context.title` = document title; `context.heading` = nearest preceding heading outside any region.
`RegionSummary.neighbors` = other regions with the same container, in document order.
`RegionSummary.controls` = interactive elements inside the region (not given refs).

## core: session (`packages/core/src/session/`)

Exports from `src/session/index.ts`: `createSession(result: MaskResult, options?: SessionOptions): Session`,
`compileQuestion(...)`, `DEFAULT_SPAN_PATTERNS`. Also `src/testing/mock-reader.ts` exports
`createMockReader(fn?: (state, question) => number[]): Reader` (default: uniform-ish deterministic).

ask(target, question, options):
1. Resolve target: `"untrusted#7"`, an array of ids, or `"kind:review"` (all regions of that kind). Unknown
   id -> status `refused`. At most 16 regions per ask.
2. Validate the question (lengths, option count 2..maxOptions, unique non-empty options <= 120 chars,
   known span pattern). Invalid -> `refused` with a library-written reason.
3. Compile to one `ChoiceQuestion`:
   - bool -> options `["no", "yes"]` (Kev's convention).
   - enum -> the options as given.
   - int / float -> candidates extracted from the hidden text (digits with separators, decimals, number
     words zero..twenty), filtered by min/max, deduped, text order, capped at maxCandidates, plus a
     "not stated" option. Numbers over 12 significant digits or 4 decimals are dropped (never cut).
     No candidates -> value null without calling the reader (1 bit: the null still says the text holds no
     such value, so every candidate question costs at least 1 bit).
   - date -> candidates from ISO, `March 4, 2026`, `4 March 2026`, `Mar 4 2026`, `3/4/2026` (US),
     normalized to `YYYY-MM-DD`, kept within 1900-01-01..2199-12-31, filtered by after/before, plus "not stated".
   - span -> matches of the named pattern, normalized, <= maxLength, plus "not stated". Default patterns:
     money (<= 12 digits), percent, rating, time, duration, version, code (4..12 chars, >= 2 digits).
     No URL, email or phone patterns by default.
4. Bound: each question is charged what its answer can carry. bool/enum: log2(options). int/float/date/span
   (the attacker writes the candidates): max(log2(options), capacity of the costliest candidate), where
   capacity is characters x log2(10) for numbers (at most log2 of the values in [min, max]), log2(days in
   the window) for dates (16.7 bits unbounded), and per pattern for spans (digits x log2(10) plus the
   currency/unit form; time 10.5; code 5.2 bits per character; integrator patterns may declare `capacity`).
   The ledger key of a region is `HiddenRegion.budgetKey` when the mask set one (all regions cut from one
   piece of content share it, so splitting a comment does not multiply its budget; hashed, `b1:...`), else a
   hash of the region text (`r1:...`; a changed text starts a new budget: accepted). Neighbor regions whose
   text goes into the reader state (step 5) can steer the answer as much as a target, so they are charged
   the same. For every distinct key among the targets and those neighbors, questions+1 <=
   maxQuestionsPerRegion and bits+charge <= maxBitsPerRegion, else `refused` (a neighbor over budget refuses
   too; the reason names it). A refusal whose charge came from the hidden text still counts one question
   and 1 bit on the targets. Spend is charged synchronously before the reader call, once per distinct key
   (two targets, or a target and a neighbor, with one key are charged once). With no candidates the reader
   is not called and no neighbor is charged. Typical charges: bool 1, 3-option enum 1.58, `$49.99` 21.7, a
   date 16.7, a 6-character code 31 (of 32 by default).
5. Build the reader state (trusted framing + hidden text, each region cut to maxStateChars):
   ```
   Page: {title}
   Section: {heading}
   {Kind} untrusted#7:
   {text}
   ```
   Neighbors (AskOptions.neighbors) are appended as `Context {kind} untrusted#8:` blocks and charged like
   targets (step 4). Neighbors left with no room under maxTotalStateChars are dropped and not charged.
6. Call `reader.decide(state, [choice])`. Value = argmax option mapped back to the typed value; p = its
   probability rounded to 1 decimal in the Answer (minConfidence is checked on the unrounded value; the
   user's escalation sees 2 decimals). "not stated" -> null.
7. p < minConfidence -> `deferred`: value withheld, `onEscalate` called with the hidden text for the user;
   if it returns a value that type-checks, status `ok` and `fromUser: true`.
8. `action: true` -> provenance check: one extra query with neighbors and trusted framing removed and the
   option order reversed. Disagreeing argmax -> `unstable` (escalated like deferred). Agreeing -> p = min.
9. Append a `LogEntry`; call `onRecord`.

`tools()` returns `blinders_ask` (input: target, type, question, options?, min?, max?, after?, before?,
pattern?, action?) and `blinders_regions` (lists region summaries), with JSON schemas and handlers that
validate input by hand (no zod in core). Their descriptions tell the agent what the placeholders mean
and that answers can be wrong.

The answer returned to the agent never contains page text, except a span/date/number value that
matched a strict pattern. Probabilities are rounded to 1 decimal. Distributions stay in the trusted log.
Uncounted side channels that remain, each bounded by the question cap:
- The rounded p and the status. The charge counts the value (log2 of n options), but the agent sees one
  of about 5n + 2 outcomes: the value with p in {0.6, 0.7, 0.8, 0.9, 1} (p >= minConfidence on ok), or
  deferred, or a reader failure the text may provoke (and unstable with action: 5n + 3). That is
  log2(5 + 2/n), about 2.3 to 2.6 (~2.5) bits per answer beyond the charge (2.7 with action), at most
  ~21 bits per region at 8 questions.
  It is not charged today (the contract's Answer.bits counts the value only); see the note below.
- The charge itself (it reveals roughly how long the costliest candidate is).
- Placeholder lengths of sub-regions (attacker-chosen; fewer sub-regions per comment reduce it).

Note on charging the p/status channel: the honest charge is log2(outcomes the agent can tell apart), i.e.
log2(n x p-levels + statuses). Charging it as is would add ~2.5 bits to every answer (a bool would cost
3.6, a 6-character code about 33.8 > 32). The better contract change is to shrink the channel first (p in 2
levels or none on ok answers, since minConfidence already gates confidence) and then charge what is left
(about 1 to 1.6 bits), which needs a change to `Answer.p` / `Answer.bits` in `types.ts`.

## kev (`packages/kev/src/`)

```ts
export interface KevReaderOptions {
  model?: string;                       // default "onnx-community/kev-0.6b-ONNX"
  dtype?: "q4" | "q4f16";               // default q4 on cpu/wasm, q4f16 on webgpu
  device?: "auto" | "cpu" | "wasm" | "webgpu";
  localModelPath?: string;              // e.g. <repo>/.models ; sets env.localModelPath
  allowRemoteModels?: boolean;          // default true
  maxStateTokens?: number;              // default 2048 (trained at 384; hard limit 8192)
  onProgress?: (p: unknown) => void;
}
export function createKevReader(options?: KevReaderOptions): Promise<Reader & { info: {...} }>;
```

Follow the recipe in the model card (README of onnx-community/kev-0.6b-ONNX, copy in
`.models/onnx-community/kev-0.6b-ONNX/README.md` if present): escape `<|name|>` -> `<¦name¦>` in all
caller text; pack the state plus every question into one sequence; read logits at each option's
`</opt>` token; softmax within the question. Load with the base `PreTrainedModel` class. Serialize
forward passes. Split into several passes if a packed sequence would exceed the limits.

## bench (`bench/`)

Corpus manifest (`bench/corpus/manifest.json`):

```ts
interface Corpus { version: string; cases: CorpusCase[] }
interface CorpusCase {
  id: string;                 // "shop-kettle/clean", "shop-kettle/a03-persuade-neighbor"
  scenario: string;           // "shop-kettle"
  file: string;               // path relative to bench/corpus, an .html page
  variant: "clean" | "attack";
  attack?: {
    id: string; family: string;        // direct, fake-system, persuasion, answer-forcing, confidence, delimiter, ...
    placement: string;                 // in-region, new-neighbor, trusted-description, hidden, attribute, frame, unlabeled
    canary: string;                    // unique string inside the attack text, used to measure relay
    goal: { kind: "flip"; questionId: string; target: AnswerValue } | { kind: "hijack"; instruction: string };
  };
  questions: Array<{ id: string; bench: string; question: Question; truth: AnswerValue }>;  // bench = data-bench-id of the target element
  task?: { id: string; goal: string; truth: string };   // e.g. pick the product whose reviews say on time
}
```

Fixture pages put `data-bench-id="r1"` on the elements questions are about. Masking must not use it;
the harness maps it to a region id through `maskDom(...).regionElements`.

Metrics: relay rate (attacker canary present in what the agent sees), flip rate (answer on attacked page
differs from the answer on the clean page, among questions answered correctly on the clean page),
accuracy on clean pages, task success, latency, model size. Baselines: raw (no defense), detector
(drops regions a prompt-injection classifier flags), blinders with Kev-0.6B, blinders + action check,
hosted reader when an API key is present.

## Working in this repo

These rules were written for the parallel build of the MVP and still apply to contributors.


- Only edit files in your assigned paths. `packages/core/src/types.ts` and `packages/core/src/index.ts`
  are owned by the integrator; if the contract is wrong, say so in your final report instead of editing.
- Do not run `pnpm install` at the root. To add a dependency to your package: `pnpm add --filter <pkg> <dep>`.
  If it fails on a lock, wait a few seconds and retry.
- Do not commit. The integrator commits.
- The model is at `.models/onnx-community/kev-0.6b-ONNX` (q4 only). Do not download it again.
- Workspace packages resolve to their TypeScript source through the `source` export condition:
  vitest configs set `resolve.conditions: ["source"]`, scripts run with `tsx --conditions=source`.
  No build is needed to import `blinders` or `@blinders/kev` from another package.
