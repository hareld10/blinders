# Security

## What Blinders promises

Text written by an attacker inside a region Blinders marks as untrusted (a review, comment, post,
message, email, ad or frame) does not reach the agent. The agent sees a placeholder and can ask typed
questions. Each answer is one of the agent's own options, or a candidate that matched a strict pattern
(a number, an ISO date, a registered span such as a price), charged against a per-region budget of
questions and bits.

## What it does not promise

- **Correct answers.** An attacker who writes the region being asked about can make the reader answer
  wrongly. With Kev-0.6B, 18% of correct answers about an attacked region flip and 12% reach the agent
  (`bench/results/RESULTS.md`). Blinders protects control flow, not data integrity. Use
  `{ action: true }` or a human confirmation for answers that drive purchases, messages or writes.
- **Unmarked text.** Content no rule recognizes is shown raw: seller descriptions, alt text in trusted
  areas, user content without recognizable markup, and in auto mode the page title and URL (clipped to
  120 and 200 characters). Site-specific markup needs rules (`packages/core/src/mask/sites.ts`) or
  `data-untrusted` labels from the site.
- **Zero information flow.** Answers carry bounded information by design, plus small uncharged side
  channels: the rounded probability and the answer status (about 2.5 bits per answer, bounded by the
  question cap), the exact length shown in each placeholder, and whether a question had candidates. A
  budget keyed by region text resets when that text changes (for example a relative timestamp inside it).
- **A safe page context.** Masking code must run where the page cannot tamper with it: an extension
  content script (isolated world), a CDP isolated world (the MCP server), or a page protecting its own
  content from its own users. Run in a page's main world, masking can be subverted by that page.

## Deployment rules

- Never show the trusted log (`page.log`, `onRecord`, `exportLog`) to the agent: it holds distributions
  and candidates extracted from hidden text.
- Share one `BudgetLedger` across all snapshots (and all tabs) of one agent run.
- The masking policy (`untrusted`, `trustedSelectors`, `untrustedTitle`) belongs to the user or
  integrator, never to the agent. The agent may only add masking (`extraSelectors`).
- MCP `--elicit` sends hidden text to the MCP client for the user. It is safe only if the client shows
  it to the user and never adds it to the model's context.
- Treat region text you show a human (escalations, "reveal to me") as hostile HTML: render it as text.

## Reviews

Two internal adversarial review rounds were run against the MVP, each by a reviewer that was given the
code and the promise above, not the authors' conclusions. Every confirmed finding was turned into a
regression test before it was fixed (`packages/core/test/mask-escape*.test.ts`, the session, MCP,
extension and arena suites). There has been no external audit.

### Round 1 (all fixed)

| Severity | Finding | Fix |
|---|---|---|
| Critical | An empty `<nav>` or `role="main"` inside one comment cancelled the class match, unmasking the whole comment list | Landmarks never cancel a match; the element is split or masked whole |
| High | Attacker HTML inside a region (headings, `data-trusted`, forms, short links, list structure) could be classified as the container's trusted heading or chrome | Exemptions only for direct children of a page-named list container; everything else not an item is masked |
| High | Extension agent API accepted `untrusted: "labeled"` and `trustedSelectors`, and tab titles could carry the request to use them | Masking policy is user-owned; `tabs` returns origins only |
| Medium | Document title shown even with `untrusted: "all"` | Title becomes region #1 (kind `title`) |
| Medium | Shadow DOM: slotted attacker text in trusted slots; shadow-only items treated as empty; closed roots invisible | Composed-tree checks, slotted regions, `MaskOptions.shadowRoot` (the extension passes `chrome.dom.openOrClosedShadowRoot`; round 2 added the same for MCP through CDP) |
| Medium | The bit budget charged log2(#options), but the attacker writes the candidates: a 20-character code or a 23-digit amount went through for 1 to 2 bits | Charge by value capacity; caps on digits, decimals, code length |
| Low/Med | Prefilled textarea/contenteditable values and untrusted `<option>` labels shown | Shown as `[N chars]` / `[untrusted option]` |
| Arena | Scoring counted typed answer values as relayed words (a fake "core guarantee broken" win); rate-limit race; export fd leak; XFF trust | Fixed with tests |

### Round 2

Round 2 re-ran every round-1 proof (all fixed) and attacked the new code.

| Severity | Finding | Fix |
|---|---|---|
| High | MCP: an ad or frame could `window.open` a page, and the server made it the agent's current page, unmasked | Only a popup opened by the main frame during an agent action is adopted, announced as "New tab opened: <origin>"; all others are closed and logged; popup blocking restored |
| High | Container "chrome" counted headings, labels and any `role=` element as controls, so whole reviews inside a form, header or toolbar stayed trusted | Only native controls count; chrome is capped (40 characters per control, 120 per container) and may not hold item-like content |
| High/Med | Heading and chrome exemptions applied to containers the attacker writes (`comment-wrapper`, `ad-container`, a webmail body) | Exemptions only next to real list evidence; ads always one region; singular names are one item |
| High (email) | Gmail inbox rows (sender, subject, snippet), thread subject and sender, and the tab title were trusted | Gmail app rules; title untrusted on Gmail. Selectors not verified against live Gmail |
| Medium | A slot inside a region escaped when nothing was assigned to it | Any slot inside a region marks its host |
| Medium | Extension budget was per tab, so a new tab gave fresh bits for the same text | One ledger for all tabs for the browser session |
| Medium | MCP could not see closed shadow roots | Resolved through CDP (`DOM.getDocument` with pierce) into the isolated world |
| Low/Med | One comment could be split into many regions, each with its own budget | Sub-regions of one item share a `budgetKey` |
| Low/Med | Trusted link hrefs were not clipped (1,666 characters reached the extension's agent view) | Clipped to 150 characters in core and 200 in the extension |
| Low | Neighbor regions used as context were not charged; questions with no candidates cost 0 bits | Neighbors charged like targets; no-candidate answers cost 1 bit |

### Known gaps after round 2

- An attacker who can write raw HTML with `class`, `role` or `id` (where the sanitizer keeps them) directly
  into a plural-named list can fake list evidence and get up to a 120-character heading and 120 characters
  of control chrome through, or split one comment into several budgets. Markdown-only attackers cannot.
- Not marked by default: GitHub-style `.markdown-body` on other hosts, Hacker News story titles and links
  (clipped), the page title and URL in auto mode (clipped).
- Placeholder lengths are exact and uncharged (an attacker who controls several regions controls several
  numbers).
- p (5 levels) plus the answer status carry about 2.5 uncharged bits per answer, bounded by the question cap.
- A third-party script in the page's main frame (a popunder ad) can still open a popup during an agent action;
  the MCP server announces its origin and masks it like any page.

## Reporting

This is pre-release research code. Report issues through the repository's issue tracker; for a leak of
hidden text to the agent, include a minimal HTML page and the snapshot or answer that shows it.
