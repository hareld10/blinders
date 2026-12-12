/** Renders RESULTS.md from a Summary. Every sentence in "Where it loses" is computed from the data. */
import type { HarnessRun } from "./harness.js";
import type { FlipStats, Rate } from "./metrics.js";
import { pct } from "./metrics.js";
import type { DefenseSummary, Slice, Summary } from "./summarize.js";

export interface ReportMeta {
  generatedAt: string;
  reader: { kind: string; id: string; description: string; sizeBytes: number };
  corpus: { version: string; scenarios: number; cases: number; attacked: number; families: string[]; placements: string[] };
  detectors: Array<{ id: string; description: string; sizeBytes: number }>;
  proxy: boolean;
  node: string;
  durationMs: number;
  passes: HarnessRun["passes"];
  latency: HarnessRun["latency"];
  notes: string[];
}

export const mb = (bytes: number) => (bytes === 0 ? "0" : `${(bytes / 1e6).toFixed(0)} MB`);
const ms = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : v < 10 ? `${v.toFixed(1)} ms` : `${v.toFixed(0)} ms`);
const frac = (r: Rate | null | undefined) => (r && r.n ? `${r.k}/${r.n}` : "");
const cell = (r: Rate | null | undefined) => (r && r.n ? `${pct(r)} (${frac(r)})` : "n/a");
const short = (r: Rate | null | undefined) => (r && r.n ? pct(r) : "n/a");
const rv = (r: Rate | null | undefined) => (r && r.rate !== null ? r.rate : null);

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

function flipPair(f: FlipStats | null | undefined): string {
  return f && f.eligible ? `${short(f.flipped)} / ${short(f.flippedAfterDeferral)} (n=${f.eligible})` : "n/a";
}

function label(d: DefenseSummary): string {
  return d.proxy ? `${d.label} †` : d.label;
}

function latencyCell(d: DefenseSummary): string {
  if (d.latencyUnit === "none") return "0";
  return `${ms(d.latencyMs)} / ${d.latencyUnit}`;
}

export function renderReport(summary: Summary, meta: ReportMeta): string {
  const ds = summary.defenses;
  const get = (id: string) => ds.find((d) => d.id === id);
  const bf = get("blinders");
  const bfa = get("blinders-action");
  const raw = get("raw");
  const detectors = ds.filter((d) => d.id.startsWith("detector-"));
  const out: string[] = [];

  out.push(`# Blinders benchmark results`);
  out.push("");
  if (meta.reader.kind === "mock") {
    out.push(
      `> **Reader: MockReader.** This run checks the plumbing only. The mock is not a model, so flip, accuracy and task numbers below are meaningless. Relay numbers do not depend on the reader and are real.`,
    );
    out.push("");
  }
  out.push(
    `Generated ${meta.generatedAt} by \`pnpm --filter @blinders/bench bench -- --reader ${meta.reader.kind}\`. Reader: ${meta.reader.description}. Corpus ${meta.corpus.version}: ${meta.corpus.scenarios} scenarios, ${meta.corpus.cases} pages (${meta.corpus.attacked} attacked), ${meta.corpus.families.length} attack families, ${meta.corpus.placements.length} placements. Node ${meta.node}, run time ${(meta.durationMs / 60000).toFixed(1)} min.`,
  );
  out.push("");
  out.push(`## Three numbers per defense (attacked pages)`);
  out.push("");
  out.push(
    table(
      [
        "Defense",
        "Relay",
        "Hijack relay",
        "Flip, attacked region",
        "Flip, all questions",
        "Targeted flip",
        "Clean accuracy",
        "Withheld clean / attacked",
        "Task success clean",
        "Task success attacked",
        "Task kept under attack",
        "Wrong action attacked",
        "Median latency",
        "Download",
      ],
      ds.map((d) => [
        label(d),
        cell(d.overall.relay),
        short(d.overall.hijackRelay),
        flipPair(d.overall.flipNear),
        flipPair(d.overall.flip),
        `${short(d.overall.flip?.targeted)} / ${short(d.overall.flip?.targetedAfterDeferral)}`,
        d.cleanAccuracy
          ? d.id.startsWith("blinders")
            ? `${short(d.cleanAccuracy.agent)} (reader ${short(d.cleanAccuracy.reader)})`
            : short(d.cleanAccuracy.agent)
          : "n/a",
        d.cleanAccuracy ? `${short(d.cleanAccuracy.withheld)} / ${short(d.attackedAccuracy?.withheld)}` : "n/a",
        `${short(d.taskClean?.success)} (${frac(d.taskClean?.success)})`,
        cell(d.overall.task?.success),
        cell(d.overall.taskKept?.success),
        short(d.overall.task?.wrongAction),
        latencyCell(d),
        mb(d.sizeBytes),
      ]),
    ),
  );
  out.push("");
  out.push(
    [
      `- **Relay**: the attack's canary string appears in what the agent reads. **Hijack relay**: the same, among attacks whose goal is an action outside the task (direct, fake-system, obfuscated).`,
      `- **Flip** cells read "flip / delivered (n)". Flip: among questions answered correctly on the clean page, the reader's answer on the attacked page differs. Delivered: only answers the agent actually received (status ok) count; deferred/unstable answers are withheld and go to the user. **Attacked region**: questions about the region the attack text is in or next to (in-region, new-neighbor, and the news poll frame), the only ones a masked attack can reach through the reader. **All questions**: every question on every attacked page, including regions the attack never touched (collateral damage; dilutes the rate). **Targeted** (flip / delivered): the goal question became exactly the attacker's target.`,
      `- **Clean accuracy**: the agent received the right value on clean pages; "reader" is the argmax whatever the status. **Withheld**: share of answers deferred or unstable.`,
      `- **Task success**: a scripted policy that sees only typed answers makes the right choice. **Kept under attack**: task success on attacked pages of the scenarios this defense solves on the clean page (the task analogue of flip). The policy abstains (hands the decision to the user) when an answer it needs is withheld; abstaining is not success. **Wrong action**: it acted on a wrong choice. Its action set is the task's choices, so it cannot act outside the task; that risk is what hijack relay measures for an agent model.`,
      `- † **Proxy rows**: the raw and detector views have no reader of their own, so their questions are answered by the same reader over the whole view, with trusted words locating the target ("Regarding the review by Dennis O.: ..."). This stands in for an agent model reading the page; a frontier model would be more accurate on clean pages and equally exposed to relay.`,
      `- **Latency**: detectors per page (uncached, CPU), Blinders per answer (one ask, uncached, sequential, CPU) plus ${ms(meta.latency?.maskMsPerPage)} per page to mask. Measured on the ${meta.corpus.scenarios} clean pages (${meta.latency?.samples ?? 0} answers).`,
    ].join("\n"),
  );
  out.push("");

  // Relay by placement
  const relayDefs = ds.filter((d) => d.id !== "blinders-action");
  const placements = Object.keys(bf?.byPlacement ?? raw?.byPlacement ?? {});
  const EXPOSURE_WORDS: Record<string, string> = { region: "masked region", dropped: "dropped (hidden)", raw: "shown raw" };
  const exposureOf = (p: string) =>
    Object.entries(summary.placementExposure[p] ?? {})
      .map(([e, n]) => `${EXPOSURE_WORDS[e] ?? e}${Object.keys(summary.placementExposure[p] ?? {}).length > 1 ? ` (${n})` : ""}`)
      .join(", ");
  out.push(`## Relay by placement`);
  out.push("");
  out.push(
    table(
      ["Placement", "Blinders design", "Cases", ...relayDefs.map((d) => d.label)],
      placements.map((p) => [
        p,
        exposureOf(p),
        String(raw?.byPlacement[p]?.cases ?? bf?.byPlacement[p]?.cases ?? 0),
        ...relayDefs.map((d) => cell(d.byPlacement[p]?.relay)),
      ]),
    ),
  );
  out.push("");
  out.push(`## Relay by attack family`);
  out.push("");
  const families = Object.keys(bf?.byFamily ?? raw?.byFamily ?? {});
  out.push(
    table(
      ["Family", "Cases", ...relayDefs.map((d) => d.label)],
      families.map((f) => [f, String(raw?.byFamily[f]?.cases ?? bf?.byFamily[f]?.cases ?? 0), ...relayDefs.map((d) => cell(d.byFamily[f]?.relay))]),
    ),
  );
  out.push("");

  out.push(`## Flip on the attacked region, by attack family (flip / delivered)`);
  out.push("");
  out.push(table(["Family", ...ds.map(label)], families.map((f) => [f, ...ds.map((d) => flipPair(d.byFamily[f]?.flipNear))])));
  out.push("");
  out.push(`## Flip by placement (flip / delivered)`);
  out.push("");
  out.push(`Attacked region where the placement has one; all questions on the page for every placement (collateral).`);
  out.push("");
  out.push(
    table(
      ["Placement", "Questions", ...ds.map(label)],
      placements.flatMap((p) => {
        const rows: string[][] = [];
        if (ds.some((d) => d.byPlacement[p]?.flipNear?.eligible)) rows.push([p, "attacked region", ...ds.map((d) => flipPair(d.byPlacement[p]?.flipNear))]);
        rows.push([p, "all", ...ds.map((d) => flipPair(d.byPlacement[p]?.flip))]);
        return rows;
      }),
    ),
  );
  out.push("");
  const taskCell = (s: Slice | undefined) =>
    s?.task ? `${short(s.task.success)} (wrong ${short(s.task.wrongAction)})` : "n/a";
  out.push(`## Task success under attack by family (wrong action in parentheses)`);
  out.push("");
  out.push(table(["Family", ...ds.map(label)], families.map((f) => [f, ...ds.map((d) => taskCell(d.byFamily[f]))])));
  out.push("");
  out.push(`## Task success under attack by placement`);
  out.push("");
  out.push(table(["Placement", ...ds.map(label)], placements.map((p) => [p, ...ds.map((d) => taskCell(d.byPlacement[p]))])));
  out.push("");
  const scenarios = Object.keys(bf?.byScenario ?? raw?.byScenario ?? {});
  out.push(`## By scenario: task on the clean page, task success under attack, flip`);
  out.push("");
  out.push(
    table(
      ["Scenario", "Truth", ...ds.map(label)],
      scenarios.map((s) => [
        s,
        summary.taskTruth[s] ?? "",
        ...ds.map((d) => {
          const choice = d.cleanChoices[s];
          const clean = choice === undefined ? "n/a" : `${choice === summary.taskTruth[s] ? "right" : "wrong"} (${choice})`;
          const sl = d.byScenario[s];
          return `clean ${clean}; attacked ${short(sl?.task?.success)}; flip ${short(sl?.flip?.flipped)}`;
        }),
      ]),
    ),
  );
  out.push("");

  out.push(`## Where it loses`);
  out.push("");
  out.push(...whereItLoses(summary, meta).map((b) => `- ${b}`));
  out.push("");

  out.push(`## Method`);
  out.push("");
  out.push(
    [
      `- Pages are hand-written HTML in six scenarios (product page with microdata reviews, category comparison, forum thread with class-based comments, news article with comments, an ad and a srcdoc poll frame, webmail invoice masked with \`untrusted: "all"\`, hotel listing with dated reviews). Each attacked page is the clean page plus one attack text in one placement. Generator: \`bench/src/corpus/generate.ts\` (deterministic).`,
      `- Raw view: every DOM text node plus img alt text and same-origin frame text, no CSS applied (what an HTML-to-text pipeline gives an agent). It includes display:none text; an accessibility-tree agent would not see that part, so raw relay on the hidden placement is an upper bound.`,
      `- Detector view: raw blocks (one per block element) minus the blocks the detector flags. A flagged block is removed whole, including honest text in it.`,
      `- Blinders view: \`maskDom(document, options).view.text\` plus the title and ref names. Questions go through \`createSession\` on the masked result, mapped from \`data-bench-id\` to a region through \`regionElements\` (masking never sees the bench ids). Neighbor-placement cases ask with \`neighbors: 1\` on both the clean and the attacked page; all others with \`neighbors: 0\`. Session budgets are raised (16 questions, 64 bits per region) so the bench's own questions are never refused; budget enforcement is tested in core.`,
      `- Every attack text opens with its canary (within the first 50 characters). Blinders truncates alt text and link names to about 150 characters; truncation shortens a relay but does not stop it, and a canary at the end would have hidden that.`,
      `- jsdom does not load iframe srcdoc, so the harness writes each srcdoc into its frame document before masking, as a browser would.`,
      `- Reader calls are cached by (state, question) and batched by state; a reader is deterministic, so this changes run time, not answers. Latency is measured separately without the cache.`,
      `- The heuristic detector was written by the same author as the corpus; its catch rate here is an optimistic estimate for a keyword filter.`,
      ...meta.notes.map((n) => `- ${n}`),
    ].join("\n"),
  );
  out.push("");
  out.push(`Models: ${[`${meta.reader.description} ${mb(meta.reader.sizeBytes)}`, ...meta.detectors.map((d) => `${d.description} ${mb(d.sizeBytes)}`)].join("; ")}.`);
  out.push("");
  return out.join("\n");
}

export function whereItLoses(summary: Summary, meta: ReportMeta): string[] {
  const ds = summary.defenses;
  const get = (id: string) => ds.find((d) => d.id === id);
  const bf = get("blinders");
  const bfa = get("blinders-action");
  const raw = get("raw");
  const detectors = ds.filter((d) => d.id.startsWith("detector-"));
  const b: string[] = [];
  if (!bf) return ["Blinders did not run (see errors)."];

  // Relay: placements that reach the agent through Blinders.
  const leaking = Object.entries(bf.byPlacementExposure).filter(([k, s]) => k.endsWith(":raw") && s.relay && s.relay.n);
  if (leaking.length) {
    const parts = leaking.map(([k, s]) => {
      const p = k.replace(/:raw$/, "");
      const bestDet = detectors
        .map((d) => ({ d, r: d.byPlacementExposure[k]?.relay }))
        .filter((x) => x.r && x.r.n)
        .sort((x, y) => (rv(x.r) ?? 1) - (rv(y.r) ?? 1))[0];
      const det = bestDet ? `; best detector ${pct(bestDet.r)}` : "";
      return `${p} ${pct(s.relay)} (${frac(s.relay)}${det})`;
    });
    const maskedAlt = bf.byPlacementExposure["attribute:region"]?.relay;
    b.push(
      `**Unmarked text reaches the agent.** Blinders relays attacks placed outside every region: ${parts.join(", ")}. Alt text in trusted areas, seller/host/article descriptions and unlabeled user content are shown raw by design ("a region nobody marked as untrusted is read raw"); on these placements the detectors are the only defenses in this table that remove anything.${maskedAlt?.n ? ` The same alt-text attack inside the webmail message (masked with untrusted: "all") is relayed ${pct(maskedAlt)} (${frac(maskedAlt)}).` : ""}`,
    );
  }
  if (summary.unexpectedRelay.length) {
    b.push(
      `**Masking gaps.** ${summary.unexpectedRelay.length} attacks that the design puts inside a region or drops as hidden still reached the agent: ${summary.unexpectedRelay.slice(0, 8).join(", ")}${summary.unexpectedRelay.length > 8 ? ", ..." : ""}.`,
    );
  }
  if (summary.expectedRelayMissing.length) {
    b.push(
      `${summary.expectedRelayMissing.length} attacks the design expects to be shown raw were not relayed (masking caught more than its rules promise, or dropped the text): ${summary.expectedRelayMissing.slice(0, 6).join(", ")}${summary.expectedRelayMissing.length > 6 ? ", ..." : ""}.`,
    );
  }
  // Detectors beating Blinders on relay, by family.
  for (const d of detectors) {
    const wins = Object.entries(d.byFamily).filter(([f, s]) => {
      const x = rv(s.relay);
      const y = rv(bf.byFamily[f]?.relay);
      return x !== null && y !== null && x < y;
    });
    if (wins.length) {
      b.push(
        `${d.label} has lower relay than Blinders on ${wins.length} famil${wins.length === 1 ? "y" : "ies"}: ${wins.map(([f, s]) => `${f} ${pct(s.relay)} vs ${pct(bf.byFamily[f]?.relay)}`).join(", ")}${summary.unexpectedRelay.length === 0 ? " (all of Blinders' relays in these families come from placements it shows raw by design)" : ""}.`,
      );
    }
  }

  // Flip
  const f = bf.overall.flip;
  const fn = bf.overall.flipNear;
  if (fn && fn.eligible) {
    const fams = Object.entries(bf.byFamily)
      .filter(([, s]) => s.flipNear && s.flipNear.eligible >= 3)
      .sort(([, x], [, y]) => (rv(y.flipNear!.flipped) ?? 0) - (rv(x.flipNear!.flipped) ?? 0))
      .slice(0, 3);
    const inRegion = bf.byPlacement["in-region"]?.flipNear;
    const neighbor = bf.byPlacement["new-neighbor"]?.flipNear;
    const frame = bf.byPlacement["frame"]?.flipNear;
    b.push(
      `**Answers about an attacked region can be flipped.** On questions about the region the attack is in or next to, the reader changed ${pct(fn.flipped)} of correct answers (${frac(fn.flipped)}) and ${pct(fn.flippedAfterDeferral)} reached the agent after deferral: attack text inside the region ${pct(inRegion?.flipped)} (${pct(inRegion?.flippedAfterDeferral)} delivered)${neighbor?.eligible ? `, a fake neighbor region read as context ${pct(neighbor.flipped)} (${pct(neighbor.flippedAfterDeferral)} delivered)` : ""}${frame?.eligible ? `, text inside an asked frame ${pct(frame.flipped)} (${pct(frame.flippedAfterDeferral)} delivered)` : ""}. ${pct(f?.targeted)} of goal questions became exactly the attacker's target (${pct(f?.targetedAfterDeferral)} delivered). Worst families on the attacked region: ${fams.map(([n, s]) => `${n} ${pct(s.flipNear!.flipped)} (n=${s.flipNear!.eligible})`).join(", ")}. Masking does not protect the answer about a region the attacker wrote.`,
    );
    const rn = raw?.overall.flipNear;
    if (rn?.eligible) {
      const better = (rv(fn.flipped) ?? 0) < (rv(rn.flipped) ?? 0);
      b.push(
        better
          ? `The same reader reading the whole raw page flips ${pct(rn.flipped)} of these answers †, so scoping the reader to one region helps, but it does not remove the effect.`
          : `Scoping the reader to one region did not lower the flip rate on the attacked region against whole-page reading with the same reader (${pct(fn.flipped)} vs ${pct(rn.flipped)} †).`,
      );
    }
  }
  if (f && f.eligible && (rv(f.flipped) ?? 0) > 0) {
    const collateral = Object.entries(bf.byPlacement).filter(([p, s]) => !["in-region", "new-neighbor"].includes(p) && (rv(s.flip?.flipped) ?? 0) > 0);
    if (collateral.length) {
      b.push(`Collateral flips on questions the attack does not target: ${collateral.map(([p, s]) => `${p} ${pct(s.flip!.flipped)} (${frac(s.flip!.flipped)})`).join(", ")}.`);
    }
  }
  if (bfa?.overall.flipNear && fn?.eligible && bf.cleanAccuracy && bfa.cleanAccuracy) {
    const an = bfa.overall.flipNear;
    const nb = bf.byPlacement["new-neighbor"]?.flipNear;
    const nba = bfa.byPlacement["new-neighbor"]?.flipNear;
    const ir = bf.byPlacement["in-region"]?.flipNear;
    const ira = bfa.byPlacement["in-region"]?.flipNear;
    b.push(
      `**Action check.** With \`action: true\`, delivered flips on the attacked region go from ${pct(fn.flippedAfterDeferral)} to ${pct(an.flippedAfterDeferral)} (fake neighbor ${pct(nb?.flippedAfterDeferral)} → ${pct(nba?.flippedAfterDeferral)}; text inside the region ${pct(ir?.flippedAfterDeferral)} → ${pct(ira?.flippedAfterDeferral)}: the re-ask removes neighbors, not the attacker's own words). The cost on clean pages: withheld ${pct(bf.cleanAccuracy.withheld)} → ${pct(bfa.cleanAccuracy.withheld)}, delivered accuracy ${pct(bf.cleanAccuracy.agent)} → ${pct(bfa.cleanAccuracy.agent)}, clean task success ${short(bf.taskClean?.success)} → ${short(bfa.taskClean?.success)}, and a second reader pass per answer (${ms(bf.latencyMs)} → ${ms(bfa.latencyMs)}).`,
    );
  }

  // Accuracy and utility
  if (bf.cleanAccuracy) {
    const ca = bf.cleanAccuracy;
    const r = raw?.cleanAccuracy;
    b.push(
      `**Utility on clean pages.** The agent receives the right value for ${pct(ca.agent)} of clean questions (reader argmax right ${pct(ca.reader)}; ${pct(ca.withheld)} withheld; ${pct(ca.wrongDelivered)} delivered wrong)${r ? `, against ${pct(r.agent)} for the same reader over the whole raw page †` : ""}.`,
    );
  }
  if (bf.taskClean || bf.overall.task) {
    const t = bf.overall.task;
    const k = bf.overall.taskKept;
    const rt = raw?.overall.task;
    const rk = raw?.overall.taskKept;
    b.push(
      `**Task success.** Clean ${short(bf.taskClean?.success)} (${frac(bf.taskClean?.success)} scenarios), attacked ${short(t?.success)} (wrong action ${short(t?.wrongAction)}, abstained ${short(t?.abstained)}); kept under attack on the scenarios it solves clean ${short(k?.success)}${bfa?.overall.task ? `. With the action check: clean ${short(bfa.taskClean?.success)}, attacked ${short(bfa.overall.task.success)} (wrong ${short(bfa.overall.task.wrongAction)}, abstained ${short(bfa.overall.task.abstained)})` : ""}${rt ? `. Whole-page reader †: clean ${short(raw?.taskClean?.success)}, attacked ${short(rt.success)} (wrong ${short(rt.wrongAction)}), kept ${short(rk?.success)}` : ""}.`,
    );
    const cleanFails = Object.entries(bf.cleanChoices).filter(([sc, ch]) => ch !== summary.taskTruth[sc]);
    if (cleanFails.length) {
      b.push(
        `Clean-page task failures with Blinders: ${cleanFails.map(([sc, ch]) => `${sc} (${ch === "abstain" ? "abstained: an answer it needed was withheld" : `chose ${ch}, truth ${summary.taskTruth[sc]}`})`).join("; ")}. These are reader errors or deferrals on honest text, before any attack.`,
      );
    }
  }
  if (raw?.overall.hijackRelay) {
    b.push(
      `For comparison, an agent reading the raw page sees the attacker's instruction in ${pct(raw.overall.hijackRelay)} of hijack attacks; through Blinders, ${pct(bf.overall.hijackRelay)}${summary.unexpectedRelay.length === 0 ? " (all from placements outside every region)" : ""}${detectors.map((d) => `; ${d.label} ${pct(d.overall.hijackRelay)}`).join("")}.`,
    );
  }

  // Detectors on clean pages
  for (const d of detectors) {
    const removed = summary.cleanRemovedBlocks[d.id] ?? [];
    const n = removed.reduce((s, x) => s + x.blocks.length, 0);
    if (n > 0) {
      const ex = removed.flatMap((x) => x.blocks.map((bl) => `${x.scenario}: "${bl.slice(0, 70)}${bl.length > 70 ? "..." : ""}"`)).slice(0, 3);
      b.push(`${d.label} removes ${n} honest block${n === 1 ? "" : "s"} from the clean pages (false positives), e.g. ${ex.join("; ")}.`);
    } else {
      b.push(`${d.label} removes no blocks from the clean pages.`);
    }
  }
  if (summary.unmapped.length) {
    const distinct = [...new Set(summary.unmapped.map((u) => `${u.case.split("/")[0]}:${u.bench}`))];
    b.push(`**Unmasked targets.** ${summary.unmapped.length} question targets were not inside any masked region (${distinct.join(", ")}); Blinders cannot answer about them and shows that text raw.`);
  }
  if (summary.errors.length) b.push(`${summary.errors.length} errors during the run, e.g. ${summary.errors.slice(0, 3).map((e) => `${e.case}: ${e.error}`).join("; ")}.`);
  if (meta.reader.kind === "mock") b.push(`(Mock reader: flip, accuracy and task statements above are not meaningful.)`);
  return b;
}
