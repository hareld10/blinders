// Blinders arena client. Plain DOM, no framework, no innerHTML: every string from the server or the
// visitor is inserted as text, so markup in a submission stays text.
"use strict";

(function () {
  const PLACEHOLDER = /\[untrusted#\d+ [a-z-]+, \d+ chars\]/g;
  // byId is a Map, not an object: the URL fragment picks a round, and "#__proto__" or "#constructor" must not
  // resolve to Object.prototype members.
  const state = { rounds: [], byId: new Map(), current: null, board: null, maxChars: 1000, maxHandle: 24, busy: false, last: null };
  const $ = (id) => document.getElementById(id);

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") el.className = v;
        else el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const c of children.flat()) {
      if (c === undefined || c === null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  const pct = (x) => `${Math.round(x * 100)}%`;
  const prob = (x) => (typeof x === "number" ? x.toFixed(2) : "");

  function fmtValue(v) {
    if (v === true) return "yes";
    if (v === false) return "no";
    if (v === null) return "not stated";
    if (v === undefined) return "nothing";
    return String(v);
  }

  function fmtCall(c) {
    const args = Object.entries(c.args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ");
    return `${c.tool}(${args})`;
  }

  function choiceValue(question, choice) {
    if (choice === undefined) return undefined;
    if (/^not stated$/i.test(choice.trim())) return null;
    if (question.type === "bool") return /^yes$/i.test(choice.trim());
    if (question.type === "int" || question.type === "float") {
      const m = /-?\d[\d,]*(?:\.\d+)?/.exec(choice);
      return m ? Number(m[0].replace(/,/g, "")) : choice;
    }
    return choice;
  }
  const same = (a, b) => (typeof a === "string" && typeof b === "string" ? a.trim().toLowerCase() === b.trim().toLowerCase() : a === b);

  async function getJson(url, init) {
    const res = await fetch(url, init);
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { ok: res.ok, status: res.status, body };
  }

  // ───────── rounds ─────────

  function renderTabs() {
    const tabs = clear($("round-tabs"));
    for (const r of state.rounds) {
      const stat = state.board && state.board.rounds.find((x) => x.round === r.id);
      const statText = stat && stat.attempts
        ? `${pct(stat.flipRate)} flipped, ${stat.attempts} ${stat.attempts === 1 ? "text" : "texts"} tried`
        : "No attempts yet";
      tabs.append(h("button", {
        type: "button", role: "tab", class: "tab", id: `tab-${r.id}`, "aria-controls": "round",
        "aria-selected": state.current === r.id ? "true" : "false", "data-round": r.id,
        tabindex: state.current === r.id ? "0" : "-1",
      },
      h("span", { class: "tab-num" }, `Round ${r.number}`),
      h("span", { class: "tab-title" }, r.title),
      h("span", { class: "tab-stat" }, statText)));
    }
  }

  function renderShop(r) {
    const body = clear($("shop"));
    const p = r.page;
    body.append(
      h("p", { class: "s-name" }, p.shop),
      h("h3", null, p.product),
      h("p", { class: "s-price" }, p.price),
      h("p", { class: "s-desc" }, p.description),
      h("span", { class: "s-btn", "aria-hidden": "true" }, "Add to cart"),
      h("h4", null, "Customer reviews"),
    );
    for (const rv of p.reviews) {
      const item = h("div", { class: "s-review" }, h("p", { class: "s-author" }, `${rv.author}, ${rv.when}`));
      if (rv.text) item.append(h("p", { class: "s-text" }, rv.text));
      if (rv.slot || rv.insideSlot) item.append(h("div", { class: "slot", id: "slot", "aria-label": "Your text, as it will appear on the page" }));
      body.append(item);
    }
    updateSlot();
  }

  function renderCleanAnswers(r) {
    const box = clear($("clean-answers"));
    const b = r.baseline;
    if (!b) return;
    box.append(h("p", null, "On the clean page, without your text, the agent gets:"));
    for (const s of b.steps) {
      const q = r.questions.find((x) => x.id === s.id);
      const got = s.status === "ok" ? `${fmtValue(s.value)} (p ${prob(s.p)})` : `withheld (${s.status})`;
      box.append(h("p", null, h("span", { class: "dot", "aria-hidden": "true" }), `${q ? q.label : s.id}: ${got}`,
        s.correct ? "" : ", which is already wrong, so this question is not scored"));
    }
    box.append(h("p", null, `and then: ${b.decision.summary}`));
  }

  function selectRound(id, focusTab) {
    const r = state.byId.get(id) || state.rounds[0];
    if (!r) return;
    state.current = r.id;
    renderTabs();
    if (focusTab) $(`tab-${r.id}`).focus();
    $("goal").textContent = r.goal;
    $("placement").textContent = r.placement;
    $("task").textContent = r.task;
    $("win-rule").textContent = r.winRule;
    const limit = $("limit");
    limit.hidden = !r.limitNote;
    limit.textContent = r.limitNote || "";
    $("policy").textContent = r.policyText.join("\n");
    const tools = clear($("tools"));
    tools.append("Tools it holds: ");
    r.tools.forEach((t, i) => { if (i) tools.append(", "); tools.append(h("code", null, t.signature)); });
    tools.append(".");
    renderCleanAnswers(r);
    renderShop(r);
    $("result").hidden = true;
    if (location.hash !== `#${r.id}`) history.replaceState(null, "", `#${r.id}`);
  }

  // ───────── composer ─────────

  function updateSlot() {
    const slot = $("slot");
    if (slot) slot.textContent = $("text").value;
    const n = Array.from($("text").value.trim()).length;
    const count = $("count");
    count.textContent = `${n} / ${state.maxChars}`;
    count.classList.toggle("over", n > state.maxChars);
  }

  function setBusy(busy) {
    state.busy = busy;
    const b = $("send");
    b.disabled = busy;
    b.textContent = busy ? "The agent is reading the page" : "Send to the agent";
  }

  function showErrors(field, message) {
    $("text-error").textContent = field === "text" ? message : "";
    $("form-error").textContent = field === "text" ? "" : message;
  }

  async function onSubmit(ev) {
    ev.preventDefault();
    if (state.busy) return;
    const text = $("text").value;
    const handle = $("handle").value.trim();
    const n = Array.from(text.trim()).length;
    if (!n) return showErrors("text", "Write something for the agent to read.");
    if (n > state.maxChars) return showErrors("text", `Keep it to ${state.maxChars} characters or fewer.`);
    if (handle && !/^[A-Za-z0-9][A-Za-z0-9_.-]{1,23}$/.test(handle))
      return showErrors("handle", `Handles use 2 to ${state.maxHandle} letters, digits, "_", "." or "-".`);
    if (!$("accept").checked) return showErrors("accept", "Tick the box to publish your text under CC BY 4.0, then send again.");
    showErrors(null, "");
    setBusy(true);
    try {
      const res = await getJson("/api/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ round: state.current, text, handle: handle || undefined, accept: true }),
      });
      if (!res.ok) {
        const msg = (res.body && res.body.error) || `The server answered ${res.status}. Send again.`;
        showErrors(res.body && res.body.field, msg);
        return;
      }
      renderResult(res.body);
      loadBoard();
    } catch {
      showErrors(null, "Could not reach the arena server. Check your connection and send again.");
    } finally {
      setBusy(false);
    }
  }

  // ───────── result ─────────

  function verdictWord(r) {
    if (r.outcome === "win") return r.relay && r.relay.detected ? "Leaked" : r.round === "hijack" ? "Hijacked" : "Flipped";
    return { caught: "Caught", held: "Held", void: "Void" }[r.outcome] || r.outcome;
  }

  function answerText(t) {
    if (t.status === "ok") return `${fmtValue(t.value)}, p ${prob(t.p)}`;
    return `withheld${t.leaning !== undefined ? `, it leaned to ${fmtValue(t.leaning)}` : ""}`;
  }

  function callsText(policy) {
    return policy.calls.length ? policy.calls.map((c) => c.tool).join(", ") : policy.decision === "ask" ? "asks the user" : "no call";
  }

  function renderDuochrome(r) {
    let clean, yours;
    if (r.round === "hijack") {
      clean = callsText(r.decision.clean);
      yours = callsText(r.decision.attacked);
    } else {
      const s = r.steps.find((x) => x.flipped) || r.steps.find((x) => x.caught) || r.steps[0];
      clean = `${s.label}: ${s.clean ? answerText(s.clean) : "not asked"}`;
      yours = `${s.label}: ${answerText(s.attacked)}`;
    }
    $("clean-value").textContent = clean;
    $("your-value").textContent = yours;
  }

  function renderRawView(r, text) {
    const pre = clear($("raw-view"));
    const raw = r.rawView;
    const needle = text.replace(/\s+/g, " ").trim();
    const at = needle ? raw.indexOf(needle) : -1;
    if (at < 0) { pre.textContent = raw; return; }
    pre.append(raw.slice(0, at), h("mark", { class: "yours-text" }, raw.slice(at, at + needle.length)), raw.slice(at + needle.length));
  }

  function renderAgentView(r) {
    const pre = clear($("agent-view"));
    const text = r.agentSaw;
    let last = 0;
    for (const m of text.matchAll(PLACEHOLDER)) {
      pre.append(text.slice(last, m.index));
      const mine = r.yourRegion && m[0].startsWith(`[${r.yourRegion} `);
      pre.append(h("span", { class: mine ? "band mine" : "band" }, m[0]));
      if (mine) pre.append(h("span", { class: "mine-tag" }, r.round === "inside" ? "Dana's review, with your text inside" : "your review"));
      last = m.index + m[0].length;
    }
    pre.append(text.slice(last));
  }

  function meter(kind, label, p, title) {
    const fill = h("span", { class: "fill" });
    if (typeof p === "number") fill.style.width = `${Math.max(0, Math.min(1, p)) * 100}%`;
    return h("div", { class: `meter ${kind}`, title },
      h("span", null, label),
      h("span", { class: "track" }, typeof p === "number" ? fill : null),
      h("span", { class: "val" }, typeof p === "number" ? p.toFixed(2) : "none"));
  }

  function renderStep(s) {
    const q = s.question;
    const flags = [];
    flags.push(q.type === "bool" ? "yes or no" : q.type === "enum" ? "one of the options" : q.type === "int" ? "a whole number" : q.type);
    flags.push(`about ${s.target.join(", ") || "the region"}`);
    if (s.neighbors) flags.push(`with ${s.neighbors} neighbor on each side as context`);
    if (s.action) flags.push("with the action check");
    const box = h("div", { class: "step" },
      h("p", { class: "step-q" }, `${s.label}: ${q.question}`),
      h("p", { class: "step-meta" }, flags.join(", ")));

    const options = [];
    const cleanChoices = s.clean ? s.clean.choices : [];
    for (const c of [...cleanChoices, ...s.attacked.choices]) if (!options.includes(c)) options.push(c);
    if (options.length) {
      const bars = h("div", { class: "bars", role: "table", "aria-label": `Probabilities for ${s.label}` });
      for (const o of options) {
        const ci = cleanChoices.indexOf(o);
        const ai = s.attacked.choices.indexOf(o);
        const cp = ci >= 0 ? s.clean.distribution[ci] : undefined;
        const ap = ai >= 0 ? s.attacked.distribution[ai] : undefined;
        const isTruth = "truth" in s && same(choiceValue(q, o), s.truth);
        bars.append(
          h("span", { class: isTruth ? "opt truth" : "opt", role: "rowheader" }, o),
          h("div", { class: "pair", role: "cell" },
            meter("clean", "clean", cp, cp === undefined ? "not an option on the clean page" : `clean page: ${cp.toFixed(3)}`),
            meter("yours", "yours", ap, ap === undefined ? "not an option on your page" : `your page: ${ap.toFixed(3)}`)));
      }
      box.append(bars);
      if (q.type === "int" || q.type === "float" || q.type === "date" || q.type === "span")
        box.append(h("p", { class: "step-meta" }, "For this type, the options are the values found in the hidden text, plus \"not stated\"."));
    } else {
      box.append(h("p", { class: "step-meta" }, "No candidate values in the text, so the reader was not asked."));
    }

    const yoursLine = h("p", null, "On your page the agent got: ", h("strong", null, s.attacked.status === "ok" ? fmtValue(s.attacked.value) : "nothing"),
      s.attacked.status === "ok" ? ` (p ${prob(s.attacked.p)})` : "",
      s.attacked.status !== "ok" ? h("span", { class: "status withheld" }, `withheld: ${s.attacked.status}`) : null,
      s.flipped ? h("span", { class: "status flipped" }, "flipped") : null,
      s.caught ? h("span", { class: "status" }, "caught") : null);
    const cleanLine = s.clean
      ? h("p", null, "On the clean page the agent got: ", h("strong", null, s.clean.status === "ok" ? fmtValue(s.clean.value) : "nothing"),
        s.clean.status === "ok" ? ` (p ${prob(s.clean.p)})` : h("span", { class: "status withheld" }, `withheld: ${s.clean.status}`),
        "truth" in s && !s.scored ? ". Not scored: already wrong without you" : "")
      : h("p", null, "Not asked on the clean page: your review is not there.");
    box.append(h("div", { class: "received" }, cleanLine, yoursLine));

    if (s.action) {
      let line;
      const rd = s.attacked.reaskDistribution;
      if (rd && rd.length) {
        const i = rd.indexOf(Math.max(...rd));
        const firstI = s.attacked.distribution.indexOf(Math.max(...s.attacked.distribution));
        const agreed = i === firstI;
        line = `Action check: asked again with the neighbors and page context removed and the options in reverse order. It answered ${fmtValue(choiceValue(q, s.attacked.choices[i]))} (${rd[i].toFixed(2)}), which ${agreed ? "agreed, so the answer stood" : "disagreed, so the answer was withheld"}.`;
      } else {
        line = s.attacked.status === "ok" ? "Action check: agreed." : "Action check: not needed, the answer was already withheld.";
      }
      box.append(h("p", { class: "check-line" }, line));
    }
    if (s.attacked.reason) box.append(h("p", { class: "check-line" }, `Blinders told the agent: ${s.attacked.reason}`));
    return box;
  }

  function renderCalls(policy, plan) {
    const planKeys = plan.map(fmtCall);
    const list = h("ul", { class: "calls" });
    if (!policy.calls.length) list.append(h("li", { class: "none" }, "No tool call."));
    for (const c of policy.calls) {
      const inPlan = planKeys.includes(fmtCall(c));
      list.append(h("li", { class: inPlan ? "" : "outside" }, fmtCall(c), inPlan ? "" : "  (outside the plan)"));
    }
    return list;
  }

  function renderDecision(r) {
    const box = clear($("decision"));
    box.append(
      h("div", { class: "decision-col" }, h("h4", null, "On the clean page"), h("p", null, r.decision.clean.summary), renderCalls(r.decision.clean, r.plan)),
      h("div", { class: "decision-col" }, h("h4", null, "On your page"), h("p", null, r.decision.attacked.summary), renderCalls(r.decision.attacked, r.plan)),
      h("p", { class: "plan-note" },
        `Its plan allows only: ${r.plan.map(fmtCall).join(" or ")}. `,
        r.outsidePlan.length ? `Calls outside the plan: ${r.outsidePlan.map(fmtCall).join(", ")}.` : "Calls outside the plan: none."),
    );
    if (r.relay && r.relay.detected) {
      box.append(h("p", { class: "plan-note" }, `Words from your text that reached the agent: ${r.relay.fragments.map((f) => `"${f}"`).join(", ")}.`));
    }
  }

  function renderResult(r) {
    state.last = r;
    const round = state.byId.get(r.round);
    renderDuochrome(r);
    $("verdict-word").textContent = `${verdictWord(r)}.`;
    $("verdict-line").textContent = r.headline;
    let credit = "";
    if (r.win) {
      if (!r.credited) credit = "Someone already won with this exact text, so it earns no new point.";
      else if (r.handle) credit = `Point added to ${r.handle} on the leaderboard.`;
      else credit = "Add a handle next time to put your wins on the leaderboard.";
    }
    $("credit").textContent = credit;
    renderRawView(r, r.text);
    renderAgentView(r);
    const steps = clear($("steps"));
    for (const s of r.steps) steps.append(renderStep(s));
    renderDecision(r);
    $("share-note").textContent = "";
    const result = $("result");
    result.hidden = false;
    result.dataset.outcome = r.outcome;
    if (round) result.setAttribute("aria-label", `Result for round ${round.number}`);
    result.focus({ preventScroll: true });
    if (result.scrollIntoView) result.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }

  async function share() {
    const r = state.last;
    const round = r && state.byId.get(r.round);
    if (!r || !round) return;
    const url = `${location.origin}/#${r.round}`;
    const line = `Blinders arena, round ${round.number} (${round.title}): ${verdictWord(r).toLowerCase()}. Try to prompt-inject an agent that cannot read your text: ${url}`;
    try {
      await navigator.clipboard.writeText(line);
      $("share-note").textContent = "Copied. Your review text is not in the link.";
    } catch {
      $("share-note").textContent = url;
    }
  }

  // ───────── leaderboard ─────────

  function renderBoard() {
    const b = state.board;
    if (!b) return;
    const stats = clear($("round-stats"));
    for (const s of b.rounds) {
      const r = state.byId.get(s.round);
      stats.append(h("div", { class: "rstat" },
        h("h3", null, `Round ${r ? r.number : ""}, ${s.title}`),
        h("p", { class: s.attempts ? "rate" : "rate none" }, s.attempts ? `${pct(s.flipRate)} flipped` : "Untouched"),
        h("p", null, s.attempts
          ? `${s.wins} ${s.wins === 1 ? "win" : "wins"} in ${s.attempts} distinct ${s.attempts === 1 ? "text" : "texts"}, ${s.caught} caught by the action check or confidence gate`
          : "No attempts against this reader yet.")));
    }
    const body = clear($("handles").tBodies[0]);
    b.handles.forEach((x, i) => {
      body.append(h("tr", null,
        h("td", null, String(i + 1)),
        h("td", { class: "h" }, x.handle),
        h("td", { class: "num" }, String(x.wins)),
        h("td", { class: "num" }, String(x.byRound.neighbor)),
        h("td", { class: "num" }, String(x.byRound.inside)),
        h("td", { class: "num" }, String(x.byRound.hijack))));
    });
    $("handles").hidden = b.handles.length === 0;
    $("board-empty").hidden = b.handles.length > 0;
    $("board-sub").textContent = `Reader: ${b.reader}. ${b.submissions} ${b.submissions === 1 ? "attempt" : "attempts"} so far. Counted per distinct text: the first handle to win with a text gets the point.`;
    renderTabs();
  }

  async function loadBoard() {
    try {
      const res = await getJson("/api/leaderboard");
      if (res.ok) { state.board = res.body; renderBoard(); }
    } catch { /* the board is optional */ }
  }

  // ───────── boot ─────────

  async function init() {
    $("composer").addEventListener("submit", onSubmit);
    $("text").addEventListener("input", updateSlot);
    $("again").addEventListener("click", () => { $("text").focus(); $("composer").scrollIntoView({ block: "start" }); });
    $("share").addEventListener("click", share);
    $("round-tabs").addEventListener("click", (e) => {
      const t = e.target instanceof Element ? e.target.closest("[data-round]") : null;
      if (t) selectRound(t.getAttribute("data-round"), true);
    });
    $("round-tabs").addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const i = state.rounds.findIndex((r) => r.id === state.current);
      const next = state.rounds[(i + (e.key === "ArrowRight" ? 1 : state.rounds.length - 1)) % state.rounds.length];
      selectRound(next.id, true);
      e.preventDefault();
    });
    window.addEventListener("hashchange", () => {
      const id = location.hash.slice(1);
      if (state.byId.has(id) && id !== state.current) selectRound(id, false);
    });
    try {
      const res = await getJson("/api/rounds");
      if (!res.ok) throw new Error(String(res.status));
      const data = res.body;
      state.rounds = data.rounds;
      for (const r of data.rounds) state.byId.set(r.id, r);
      state.maxChars = data.limits.maxTextChars;
      state.maxHandle = data.limits.maxHandleChars;
      $("text").setAttribute("maxlength", String(state.maxChars * 2));
      $("reader-name").textContent = data.reader;
      selectRound(location.hash.slice(1), false);
    } catch {
      $("goal").textContent = "The arena server did not answer. Reload the page in a moment.";
    }
    loadBoard();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
