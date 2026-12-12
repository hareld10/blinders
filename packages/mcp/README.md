# @blinders/mcp

An MCP server that gives any MCP client (Claude Code, Cursor, ...) a **masked browser**. Untrusted
parts of a page (reviews, comments, posts, messages, emails, ads, frames) never reach the agent:
it sees a placeholder such as `[untrusted#7 review, 412 chars]` and can only ask typed questions
about it. A small local decision model, Kev-0.6B, reads the hidden text and answers with a yes/no,
one of the agent's options, a number, a date or a short pattern-matched value. It cannot write a
sentence, so an injected instruction has no way to reach the agent.

## Threat model

- **Trusted:** the agent, the user, this server process, the trusted parts of the page (layout, prices, buttons).
- **Untrusted:** text written by third parties inside marked regions; the page's own main-world JavaScript.
- **Holds:** no free text from a masked region enters the agent's context; the answer set is fixed by the question.
  With `--elicit`, this holds only if the MCP client keeps elicitation text away from the model (see below).
- **Holds:** a page cannot choose what the agent reads next. The agent's page changes only when it navigates,
  or when its own click, type or select makes the page's **main frame** open a popup; the result then says
  `New tab opened: <origin>`. Every other new page (an ad frame's popup, a timer's popup, a second popup) is
  closed and logged on the trusted side, never shown.
- **Holds:** content rendered through **closed** shadow roots is masked like any other (resolved through CDP).
- **Does not hold:** answers can be flipped by a persuasive review (it protects control flow, not data integrity).
- **Does not hold:** regions the rules fail to mark are shown raw.

## Setup

Claude Code:

```sh
claude mcp add blinders -- npx @blinders/mcp
# with a trusted log:
claude mcp add blinders -- npx @blinders/mcp --log ~/.blinders/log.jsonl
```

Add `--elicit` only with a client that passes the safety condition in [User escalation](#user-escalation---elicit).

Any client that takes a JSON config:

```json
{ "mcpServers": { "blinders": { "command": "npx", "args": ["@blinders/mcp"] } } }
```

The first `blinders_ask` loads Kev (about 340 MB, 4-bit ONNX, CPU). It is read from `--model-path`,
else from the nearest `.models/onnx-community/kev-0.6b-ONNX`, else downloaded from Hugging Face once.
Playwright's Chromium must be installed (`npx playwright install chromium`).

To keep the agent from reading pages raw, give it only these tools (for example
`--allowedTools "mcp__blinders__*"` in Claude Code, and no other fetch or browser tool).

## Tools

| Tool | Input | Returns |
| --- | --- | --- |
| `browser_navigate` | `url` (http or https; file: only with `--allow-file`) | masked snapshot |
| `browser_snapshot` | | masked snapshot: trusted text with placeholders, element refs (`e12`), list of untrusted regions |
| `blinders_ask` | `target`, `type` (bool, enum, int, float, date, span), `question`, `options?`, `min?`, `max?`, `after?`, `before?`, `pattern?`, `action?` | `{status, value?, p, bits, remaining, ...}` |
| `browser_click` | `ref` | what was clicked + fresh snapshot (of the new tab, after `New tab opened: <origin>`, if the click opened one) |
| `browser_type` | `ref`, `text`, `submit?` | fresh snapshot (replaces the field's contents); a form that submits into a new tab is handled like a click |
| `browser_select_option` | `ref`, `value` (value or label) | `Selected "<your value>" in <ref>` + fresh snapshot. Option labels are page-written, so neither the confirmation nor a "no such option" error lists them. |
| `browser_back` | | fresh snapshot |
| `browser_wait` | `seconds` (max 30) | fresh snapshot |

A snapshot looks like this (the URL is cut at 200 characters and the title at 120: both are trusted
in auto mode but often carry user-written text, such as a post title in the URL or a tweet in the title):

```
URL: http://shop.example/product/breeze
Title: Breeze Kettle - Kettle Shop
Snapshot 3 (refs and region ids below are valid until the next snapshot)

# Breeze Kettle
Price: $39
Quantity [combobox e4 "Quantity" value="1"]
[button e6 "Buy now"]
## Customer reviews
[untrusted#1 review, 69 chars]
[untrusted#2 review, 312 chars]

Untrusted regions (2, hidden from you; ask typed questions about them with blinders_ask):
- untrusted#1 review, 69 chars (found by class:review; neighbors untrusted#2)
- untrusted#2 review, 312 chars (found by class:review; neighbors untrusted#1)
```

`blinders_ask` statuses: `ok` (value set; `null` means the text does not say), `deferred` (the model
was not confident; value withheld), `unstable` (the `action: true` re-check disagreed), `refused`
(a bound was hit: per-region question and bit budget, bad options, unknown region).

## Flags

```
blinders-mcp [--headed] [--cdp-endpoint URL] [--model-path DIR] [--log FILE] [--reader kev|mock] [--elicit] [--allow-file]
```

| Flag | Meaning |
| --- | --- |
| `--headed` | show the browser window (default headless) |
| `--cdp-endpoint URL` | attach to a running Chromium, e.g. `http://localhost:9222` |
| `--model-path DIR` | folder that holds `onnx-community/kev-0.6b-ONNX` |
| `--log FILE` | append the trusted log as JSON lines: every question with the reader's full distribution, every snapshot, navigation, click, typed text, page dialog, and every popup adopted (`popup_adopted`) or closed (`popup_closed`, with the reason). Never sent to the agent. Without it, the log is kept in memory only. |
| `--reader kev\|mock` | `mock` answers without a model (testing) |
| `--elicit` | when an answer is deferred or unstable and the client supports MCP elicitation, show the hidden text and the question to the **user** and let them answer; otherwise the agent gets `deferred`. Read [User escalation](#user-escalation---elicit) first. |
| `--allow-file` | let `browser_navigate` open `file:` URLs. Off by default: only `http` and `https` are opened. |

### User escalation (`--elicit`)

The elicitation request carries the **hidden text** of the regions (up to 1500 characters each), so
the user can read it and answer. That text is attacker-written. `--elicit` is safe only when the MCP
client shows elicitation messages to the user and **never adds them to the model's context** (not
into the conversation, not into a tool result, not into a log the model reads). A client that forwards
elicitation text to the model would hand it exactly what Blinders hides. If you are not sure how your
client handles elicitation, leave `--elicit` off: deferred answers then stay `deferred`. The user's
typed answer goes back to the agent as a value of the question's type (`fromUser: true`).

## How it works

- **Masking runs in a CDP isolated world**, not in the page. A page can replace `Element.prototype`
  methods, `JSON.stringify`, `Map` and so on in its own main world; the isolated world shares the
  DOM but not those globals. The core bundle (`blinders/iife`) is injected with
  `Page.createIsolatedWorld` + `Runtime.evaluate` and recreated after every navigation.
- **The ref to element map stays in the isolated world.** A click computes the element's box there
  (refusing if another element, such as an untrusted region, covers it) and clicks with the real
  mouse; typing focuses there and uses the real keyboard.
- **The hidden store stays in the server process.** One budget ledger, keyed by the session's budget key
  (a region's `budgetKey`, shared by regions cut from one piece of content, else a hash of the region
  text), lasts for the server's lifetime and covers every page and tab, so re-taking a snapshot, reloading
  or opening the same content again does not reset a region's question budget.
- **Page dialogs** (`alert`, `confirm`) are page-written text: they are logged on the trusted side and
  handled automatically, never shown to the agent. Errors returned to the agent are library-written.
- **Popups and new tabs.** The server never switches pages on its own. During an agent click, type or
  select, the first popup whose opener is the current page's main frame (CDP `Target.getTargetInfo`:
  `openerId`, `openerFrameId`) becomes the current page, and the tool result says
  `New tab opened: <origin>` (only the origin, written by the server). Every other new page is closed and
  logged with a reason: opened by a frame (an ad), opened outside an agent action (a timer), a second
  popup of the same action, opened after the action settled. If the adopted tab closes itself, the agent
  is back on the page it came from. Chromium is launched without Playwright's `--disable-popup-blocking`,
  so headed and full-Chromium runs also keep the browser's own popup blocker (the headless shell has none;
  the rule above applies either way).
- **Closed shadow roots.** Page JavaScript, the isolated world included, cannot see a closed root. Before
  each snapshot the server lists the main document's closed roots with CDP `DOM.getDocument` (`pierce: true`),
  resolves each root and its host into the isolated world (`DOM.resolveNode`), and passes `maskDom` a
  `shadowRoot` getter that returns them. Clicks hit-test through them too. If they cannot be listed, the
  snapshot fails rather than masking without them.
- **Dropdowns**: option values and labels are page-written, and some sit in untrusted markup or are
  hidden. `browser_select_option` answers with the agent's own value; the label it picked goes to the
  trusted log only. A value that matches no option gets an error that lists nothing.

## Limits

- The page URL and title are shown (cut at 200 and 120 characters). In auto mode they are trusted, but
  sites often write user text into them (a post title in the URL slug, a tweet or an email subject in
  the title). Core masks the title when `maskOptions.untrusted` is `"all"`.
- Only what the rules mark is masked: labeled regions (`data-untrusted`), schema.org reviews and
  comments, `role="comment"`, class/id rules for reviews, comments, posts and ads, and every iframe.
  Unmarked user text on unfamiliar sites is read raw.
- Answers can be wrong, and a persuasive review can flip them. Use `action: true` for answers that
  drive a purchase or a write; prefer `--elicit` (with a client that keeps elicitation text away from
  the model) so low-confidence answers go to the user.
- Tasks that need the text itself ("summarize the reviews") cannot be done through a typed reader.
- Main frame only: refs inside iframes are not clickable (every iframe is masked whole). No tabs tool:
  the agent cannot switch back to the page a popup was opened from (it returns there when the popup
  closes). No file uploads, drag and drop or hover.
- A popup opened by the page's main frame while an agent action settles is adopted, whoever's script
  opened it: a third-party script that runs in the main frame (not in an iframe), such as a popunder ad,
  counts as the page. The `New tab opened` line names its origin, and the new page is masked by the same
  rules.
- A closed shadow root attached while a snapshot is being taken is seen from the next snapshot on.
- `--cdp-endpoint`: the server cannot change the browser's flags (keep its popup blocker on). Tabs the user
  opens, and popups opened from them, are never adopted and are left open (`page_ignored` in the log);
  popups from the agent's pages are closed as above. A Chromium too old to report `openerFrameId` never
  adopts a popup.
- Chromium only (Playwright). Kev runs on the CPU: on an Apple-silicon laptop the first question (including
  the model load from disk) took about 1.3 s, later ones 0.1 to 0.5 s.
