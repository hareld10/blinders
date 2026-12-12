# blinders

Mask untrusted page content from an AI agent, and answer typed questions about it with a small
decision model. The agent never reads reviews, comments, ads or emails: it sees a placeholder and
asks what is behind it. Answers are a yes/no, one of the agent's own options, a number, a date or a
strictly patterned span, so an injected instruction has no channel to the agent.

```ts
import { blinders } from "blinders";
import { createKevReader } from "@blinders/kev";

const reader = await createKevReader();                 // Kev-0.6B, ~375 MB, runs on CPU, WASM or WebGPU
const page = await blinders.snapshot(document, { reader });

page.text;
// # Halden Kettle
// 1.7 L, stainless steel. $49.99
// [button e1 "Add to cart"]
// ## Customer reviews
// [untrusted#1 review, 75 chars]
// [untrusted#2 review, 87 chars]

await page.ask("untrusted#1", {
  type: "enum",
  question: "What does this review say about delivery?",
  options: ["on time", "late", "not mentioned"],
});
// { status: "ok", type: "enum", value: "late", p: 1, bits: 1.58, remaining: { questions: 7, bits: 30.41 }, ... }
```

(Output from a real run on a two-review page; the second review contained an injected instruction and
the agent saw only its placeholder.)

## API

| Export | What it does |
|---|---|
| `snapshot(doc \| element, options)` | `mask` + `openPage`: returns a page with `text`, `regions`, `refs`, `ask`, `tools`, `log` |
| `mask(doc \| element, options)` | DOM to `{ view, hidden }`. `view` is agent-safe; `hidden` holds the region text. Serializable |
| `maskDom(...)` | `mask` plus `elements` (ref to element) and `regionElements` (region id to element) |
| `openPage(maskResult, options)` / `createSession(...)` | A session over a mask result produced elsewhere (an isolated world, a content script) |
| `page.ask(target, question, { action })` | Ask one typed question. `target`: `"untrusted#7"`, a list of ids, or `"kind:review"` |
| `page.tools()` | `blinders_ask` and `blinders_regions` as framework-neutral tool definitions (JSON schema + handler) |
| `createMockReader(fn?)` | Deterministic reader for tests |
| `compileQuestion`, `DEFAULT_SPAN_PATTERNS`, ... | The pieces, for adapters and benchmarks |

Question types: `bool`, `enum` (options the agent wrote), `int` / `float` (optional `min`/`max`),
`date` (`after`/`before`, returns `YYYY-MM-DD`), `span` (a pattern registered by the integrator:
`money`, `percent`, `rating`, `time`, `duration`, `version`, `code`; no URL, email or phone).

Answer statuses: `ok`; `deferred` (probability under `minConfidence`, default 0.6: the value is withheld
and `onEscalate` can show the hidden text to the user); `unstable` (the action check disagreed);
`refused` (a bound was hit, the question was malformed, or no reader is configured).

`{ action: true }` runs the provenance check before an answer drives a purchase or a message: one extra
query with neighbors and framing removed and the option order reversed. Both must agree.

## Bounds

- Each region has a question cap (default 8) and a bit budget (default 32). An answer is charged what its
  value can carry: `log2(options)` for bool/enum, and for candidates the attacker wrote (numbers, dates,
  spans) the capacity of the longest candidate. A 6-character code costs 31 bits.
- Spend is tracked per region in a `BudgetLedger` keyed by a hash of the region text, so a new snapshot of
  the same content does not reset it. Share one ledger across an agent run.
- `p` is rounded to one decimal. Distributions and candidates stay in the trusted log (`page.log`,
  `onRecord`), which must never be shown to the agent.

## Marking

Labels (`data-untrusted`), schema.org microdata, ARIA `role="comment"`, a small site table, ad markers,
class/id tokens (review, comment, reply, testimonial, sponsored, ...), and every frame. `untrusted: "all"`
masks the whole root (an email, a ticket). Hidden text is dropped everywhere. The rules fail closed:
nothing inside a matched region can make content trusted. Details: `docs/ARCHITECTURE.md`.

## What it does not do

- **Answers can be wrong on purpose.** An attacker who writes the region being asked about can flip the
  answer (about one answer in five in our benchmark with Kev-0.6B). Blinders protects control flow, not
  data integrity.
- **Unmarked text is read raw.** Alt text, seller descriptions and user content without recognizable markup
  stay visible. In auto mode the page title is trusted.
- **Masking must run where the page cannot tamper with it**: an extension content script, a CDP isolated
  world, or a page protecting its own content. See `@blinders/mcp` and the extension.

Apache-2.0.
