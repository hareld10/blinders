# Blinders for Chrome

A Manifest V3 extension that hides untrusted page content (reviews, comments, ads, emails, frames)
from an AI agent. The agent sees placeholders such as `[untrusted#7 review, 412 chars]`. It can only
ask typed questions about them (bool, enum, int, float, date, span). Kev-0.6B answers them inside the
browser: a small decision model that does one forward pass and generates no text. No page text leaves
the device, and no API key is needed.

## Install (load unpacked)

```sh
pnpm --filter @blinders/extension build      # writes packages/extension/build/
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `packages/extension/build`.
3. Click the Blinders toolbar button to open the side panel.

Chrome 116 or newer. `build -- --minify` gives smaller bundles. `build/` is git-ignored.

## What you see (side panel)

The side panel is the human's view of the active tab. Nothing in it is shown to the agent.

- **Take snapshot** masks the tab. **What the agent sees** shows the masked text exactly as the agent gets
  it, with placeholders highlighted.
- **Regions** lists each masked region: id, kind, length, the rule that matched, and its neighbors.
- **Ask a typed question** lets you ask the reader yourself. You see the answer exactly as the agent
  would get it. Your questions spend the same budget as the agent's (one ledger for all tabs).
- **Trusted log** records every question: who asked, the options the reader saw, its full probability
  distribution, the answer and the latency. Deferred and unstable answers (low confidence, or a failed
  re-ask check) have a **Reveal to me** button. It shows you the hidden text and the reader's guess.
  The agent never receives that text. With "Hold deferred answers" on (Settings), you can type the
  answer yourself. The agent then gets it with `fromUser: true`.
- **Reader model** shows the state, download progress, backend (WebGPU or WebAssembly), dtype, load
  time and thread count, plus **Load model** and **Reload** buttons.
- **Agent access** lists the local pages allowed to drive your tabs. A page that tried to connect but is
  not yet allowed shows up with an **Allow** button.
- **Settings**: the masking policy (below), model id, model host and path template, device, wasm
  threads, the confidence threshold, per-region budgets, and hold-deferred mode.

### The masking policy is yours

What gets masked is set in **Settings > Masking**, never by the agent: a steered agent must not be able
to switch masking off. The policy applies to every snapshot, the agent's and yours:

- **Mode**: `auto` (default: `data-untrusted` labels, microdata, ARIA and site rules), `labeled` (only
  `data-untrusted` labels; masks less), or `all` (the whole page is one region, and so is the title).
- **Also mask**: CSS selectors that are always masked.
- **Never mask**: CSS selectors whose matches reach the agent raw. Use with care.
- **Drop regions shorter than** N characters (dropped from the view, not shown raw).
- **Mask the page title**: the title becomes region `untrusted#1` (kind `title`). Many sites write user
  text into the title (a tweet, an email subject); in `auto` mode it is otherwise trusted.

An agent can only add selectors to mask (`snapshot` with `options.extraSelectors`). A snapshot request
with `untrusted`, `trustedSelectors`, `minRegionChars` or `untrustedTitle` is refused with `bad_request`.

## Agent API

A local agent harness page calls the extension with
`chrome.runtime.sendMessage(extensionId, request, callback)`. Only pages on `http://localhost:*` and
`http://127.0.0.1:*` can do this (`externally_connectable`). Each origin must also be allowed once in
the side panel: until then every request except `hello` returns `origin_not_allowed`. To find the
extension id, open `chrome://extensions`.

```js
const bf = (req) => new Promise((resolve, reject) =>
  chrome.runtime.sendMessage(EXTENSION_ID, req, (res) => chrome.runtime.lastError ? reject(chrome.runtime.lastError) : resolve(res)));

const { result: { tabs } } = await bf({ type: "tabs" });          // [{ tabId, windowId, origin, active }]
const tabId = tabs.find((t) => t.active).tabId;
const { result: { snapshotId, view } } = await bf({ type: "snapshot", tabId });
// view.text: "... ## Customer reviews\n[untrusted#1 review, 109 chars]\n[untrusted#2 review, 116 chars] ..."
const { result: { answer } } = await bf({
  type: "ask", tabId, target: "untrusted#2",
  question: { type: "enum", question: "What does this review say about delivery?", options: ["on time", "late", "not mentioned"] },
});
// { status: "ok", type: "enum", value: "late", p: 0.9, target: ["untrusted#2"], questionId: "q-2", bits: 1.58, remaining: {...} }
await bf({ type: "click", tabId, ref: "e5", snapshotId });           // refs belong to one snapshot
```

### Requests

Every request is a JSON object with a `type`. An optional `id` (number or string) is echoed back.
Fields the schema does not list are dropped.

| type | fields | result |
|---|---|---|
| `hello` | | `{ extension: "blinders", version, protocol: 1, allowed }` |
| `tabs` | | `{ tabs: [{ tabId, windowId, origin, active }] }`. No titles or paths: sites write user text into them. `origin` is `"https://host[:port]"`, `"file://"`, or the scheme alone for other pages. |
| `open` | `url` (http/https), `active?` | `{ tabId }` (once the page has loaded) |
| `snapshot` | `tabId`, `options?: { extraSelectors? }` (selectors to mask in addition to your policy; nothing else) | `{ snapshotId, view: MaskedView }`. `view.url` is cut at 200 characters, `view.title` at 120 and each `refs[].href` at 200 (a trusted link can point at a URL an attacker chose). |
| `regions` | `tabId` | `{ snapshotId, regions: RegionSummary[] }` |
| `ask` | `tabId`, `target` (`"untrusted#7"`, an array of ids, or `"kind:review"`), `question: Question`, `options?: { action?: boolean, neighbors?: 0..8 }` | `{ answer: Answer }`. The budget in `answer.remaining` is shared by all tabs for the browser session (see below). |
| `click` | `tabId`, `ref` (`"e12"`), `snapshotId` | `{ done: true }` |
| `type` | `tabId`, `ref`, `text`, `clear?` (default true), `submit?` (presses Enter, submits the form), `snapshotId` | `{ done: true }` |
| `select` | `tabId`, `ref`, `value` or `values` (option value or visible label), `snapshotId` | `{ done: true }`. Option values and labels are page-written (and a page can rewrite them while the action runs), so none comes back. |
| `status` | | `{ model: ModelStatus }` |
| `warmup` | | `{ model: ModelStatus }`. Starts loading the model and returns at once; poll `status`. |

`MaskedView`, `RegionSummary`, `Question` and `Answer` are the types in
[`packages/core/src/types.ts`](../core/src/types.ts). A `Question` is one of
`{ type: "bool", question }`, `{ type: "enum", question, options }`, `{ type: "int"|"float", question, min?, max? }`,
`{ type: "date", question, after?, before? }` or `{ type: "span", question, pattern }`. A span `pattern` is a
registered name (money, percent, rating, time, duration, version, code), never a regex. An `Answer`
has a `value` only when `status` is `"ok"`. The other statuses are `deferred` and `unstable` (value
withheld and handed to the user) and `refused` (a bound or a malformed question). `p` is rounded to one
decimal. Answers can be wrong, including on purpose: an attacker can write text that pushes the reader
toward the wrong option.

`ModelStatus` is `{ state: "idle"|"loading"|"ready"|"error", model, device?, dtype?, readerId?, files, loaded, total, loadMs?, error?, fallbackReason?, webgpu, crossOriginIsolated, threads? }`.

### Responses and errors

`{ ok: true, id?, result }` or `{ ok: false, id?, error: { code, message } }`. Messages come from a
fixed allowlist of library-written messages (`agentError` in `src/shared/protocol.ts`). Any other
message, such as a browser error that quotes a tab's URL or an exception from the page's DOM, is
replaced by the code's default message. Codes:

| code | meaning |
|---|---|
| `bad_request` | The request failed validation |
| `origin_not_allowed` | Not a localhost page, or the user has not allowed this origin yet |
| `no_tab`, `not_supported` | Unknown tab, or a page content scripts cannot run on (chrome://, the Web Store) |
| `content_unavailable` | The content script could not be injected |
| `no_snapshot`, `stale_snapshot` | Take a (new) snapshot. Snapshots go stale when the tab loads a new document. |
| `unknown_ref`, `stale_ref`, `not_actionable` | Bad ref, element gone, or the element cannot take this action |
| `model_loading` | The reader is still loading (an ask waits up to 240 s by default). Poll `status` and ask again. |
| `model_error` | The reader failed to load. See `status().model.error`. |

Refs (`e1..eN`) belong to the latest snapshot of a tab. Elements inside untrusted regions get no ref and
cannot be clicked by the agent. Every action must pass the `snapshotId` its ref comes from; an older
snapshot's id gets `stale_snapshot`. The `blinders_ask` tool that core's `session.tools()` describes
maps one-to-one onto `ask`.

## The model: download, caching, backends

- **Size.** The q4 build is 383 MB: 375 MB of weights, a 7 MB tokenizer and a 1.2 MB graph. On WebGPU
  the extension fetches the q4f16 build. The weights download once, on the first question or when you
  click **Load model**, from `https://huggingface.co/onnx-community/kev-0.6b-ONNX`. The host and path
  template can be changed in Settings, for a mirror or a local server. Weights are data, not code.
- **Caching.** Transformers.js keeps the files in the extension's Cache Storage (`transformers-cache`).
  The extension asks for `unlimitedStorage`, so Chrome does not evict them. Later loads read the cache
  (measured warm load: about 1.1 s). Removing the extension deletes the cache.
- **Runtime.** MV3 forbids remote code, so the extension bundles two onnxruntime-web WebAssembly
  builds, 41 MB together, under `build/ort/`:
  - the asyncify build (27 MB) for WebGPU;
  - the plain SIMD and threads build (14 MB) for the CPU. The asyncify build lacks the CPU kernel for
    the quantized embedding, which is why the plain build is needed.

  The extension pages are cross-origin isolated (COOP/COEP in the manifest), so WebAssembly uses
  several threads.
- **Backend choice.** With "auto", the extension uses WebGPU with q4f16 when there is an adapter with
  `shader-f16`, WebGPU with q4 when the adapter lacks it, and WebAssembly with q4 when there is no
  adapter. onnxruntime keeps the runtime it started with. So if WebGPU fails after starting, the
  offscreen document restarts itself on WebAssembly:
  - open sessions carry over (in that document's `sessionStorage`), and budgets carry over too (they are
    kept in the service worker);
  - the restart is remembered for the browser session, until you click **Reload** in the side panel.
- **Graph patch.** Kev's ONNX graph reads the INT4 token embedding with
  `com.microsoft::GatherBlockQuantized` and int64 `input_ids`. onnxruntime-web registers that kernel
  only for int32 indices. When a `.onnx` graph file downloads, the extension inserts an exact
  `Cast(input_ids -> int32)` before the embedding (`src/offscreen/patch-model.ts`). The weights are not
  touched.

Measured in Playwright's Chromium 160 in new headless mode, on an Apple-silicon Mac, with the model
served from a local HTTP server (`pnpm test:e2e`). Prompts are a review of about 110 characters plus
trusted framing:

| backend | cold load (383 MB) | warm load (cache) | per question (reader) | per question (agent round trip) |
|---|---|---|---|---|
| WebAssembly q4, 4 threads | 1.8 to 2.6 s | 1.0 to 1.1 s | 450 to 650 ms | 470 to 680 ms |
| WebGPU q4 | 2.9 to 4.0 s | 1.4 s | 50 to 65 ms (first question 140 to 800 ms, shader warm-up) | 65 to 165 ms |

Over a real network, the cold load is bound by the 383 MB download.

## How it is built

```
agent harness page (localhost) ──sendMessage(extId)──▶ service worker ──tabs.sendMessage──▶ content script
                                                       │   validates, routes,              (isolated world:
                                                       │   rebuilds agent-safe replies      maskDom, refs, click/type/select)
                                                       │   ◀── MaskResult (view + hidden) ──┘
                                                       └──runtime.sendMessage──▶ offscreen document
                                                                                  (Session per tab, hidden text,
                                                                                   Kev via Transformers.js + ORT)
side panel (human) ──runtime.sendMessage──▶ service worker ──▶ offscreen document
```

- **Content script** (`src/content`) runs in the extension's isolated world, so the page cannot change
  the prototypes or `JSON` it uses. It masks with core's `maskDom` (passing
  `chrome.dom.openOrClosedShadowRoot`, so closed shadow roots are masked too), keeps the ref-to-element
  map of the latest snapshot, and performs click, type and select. It writes nothing into the page and posts
  nothing to it. The e2e tamper test checks this against a page that overrides DOM prototypes and
  `JSON` in its main world.
- **Service worker** (`src/background`) validates agent requests by hand (`src/shared/protocol.ts`),
  gates origins, and routes messages. It rebuilds every agent reply field by field from agent-safe
  types (`agentView`, `agentAnswer`, `agentTab`) and passes only allowlisted error messages. Hidden text
  only passes through it, from the content script to the offscreen document; it keeps no copy. For the
  agent's `regions` it asks the offscreen document for region summaries only, never for the trusted log.
  It persists the budget ledger in `chrome.storage.session`: one ledger for all tabs, kept for the
  browser session. Closing a tab or navigating does not clear it, and recorded spend only grows.
- **Storage.** `chrome.storage.local` is open to content scripts by default, and a content script lives
  in an untrusted page's renderer. At startup the service worker locks `local` and `session` storage to
  extension contexts (`setAccessLevel("TRUSTED_CONTEXTS")`). Where Chrome cannot lock `local`, the
  allowed origins and the settings (including the masking policy) are kept in `session` storage instead,
  so they must be set again after a browser restart. Values are validated on every read. The side panel
  reads and writes settings through the service worker.
- **Message senders.** The service worker takes panel messages only from extension pages, the offscreen
  document only from the service worker, and the side panel only events from extension contexts. A
  content script cannot reach the hidden text, the log or the settings.
- **Offscreen document** (`src/offscreen`) holds one core `Session` per tab over the latest snapshot.
  Hidden text lives here. It also holds the trusted log, the escalations and the Kev reader. Every tab's
  sessions charge **one** budget ledger, keyed by the session's budget key (a region's `budgetKey` when
  the mask gives one, such as the sub-regions of one comment, else a hash of the region's text). It is a
  synchronous in-memory mirror written through to the service worker. So the same hidden text gets one
  budget however it is reached: a new snapshot, a reload, a navigation, a second tab (`open` the same
  URL), a tab closed and opened again, or a restart of this document. The side panel shows how many keys
  the ledger holds.
- **Side panel** (`src/sidepanel`) is plain DOM. Page-derived text is only ever set with `textContent`.

## Limits

- Clicks and typing are synthetic DOM events (`isTrusted: false`). Some sites ignore them. Custom
  (non-`<select>`) dropdowns need `click`.
- Only the top frame is masked and driven. Iframes are masked as `frame` regions.
- A region nobody marked as untrusted is read raw. Marking rules can miss content on unfamiliar sites.
- Answers can be flipped by persuasive text. Kev-0.6B is a small model. Use `options.action` for answers
  that drive an action, and keep the confidence gate.
- Any page on an allowed localhost origin can drive every tab. Allow only harnesses you run. The
  allowlist is per origin (scheme, host and port) with no secret token: whatever later serves a page on
  an allowed port (another dev server, a local tool) gets the same access. Remove origins you no longer
  use in the side panel.
- `view.url` and `view.title` are trusted in `auto` mode and only cut to 200 and 120 characters. Sites
  often write user text into them (a post title in the URL slug, a tweet in the title). Turn on **Mask
  the page title** or use `all` mode for such sites.
- A WebGPU-to-WebAssembly restart drops pending held escalations.
- The budget ledger lasts for the browser session (`chrome.storage.session`): a browser restart, or a
  reload or update of the extension, starts it empty.
- The q4f16 / WebGPU combination has not been run in tests, because only q4 weights exist locally.
  WebGPU was measured with q4.

## Tests

```sh
pnpm --filter @blinders/extension test        # unit: protocol, routing, content agent (jsdom + real maskDom),
                                               #       offscreen host (real createSession + mock reader), graph patch
pnpm --filter @blinders/extension test:e2e    # builds, then Playwright + Chromium with the real model
```

The e2e test needs the Kev q4 files under `<repo>/.models/onnx-community/kev-0.6b-ONNX`
(override with `BLINDERS_MODELS`). Other knobs:

- `BLINDERS_DEVICE=webgpu BLINDERS_DTYPE=q4`: run on WebGPU.
- `BLINDERS_DEVICE=auto`: exercises the restart on WebAssembly.
- `HEADED=1`: show the browser.
- `BLINDERS_SCREENSHOTS=<dir>`: save a side-panel screenshot.

It runs headless with Playwright's `channel: "chromium"` (the full build in new headless mode); the
headless shell cannot load extensions.
