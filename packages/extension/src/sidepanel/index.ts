/**
 * Side panel: the human's view. Shows the masked page as the agent sees it, the regions, the
 * trusted log, the model status, agent access, and lets the user ask questions and reveal the
 * hidden text behind deferred answers. Page text is only ever set with textContent.
 */
import type { AnswerValue, LogEntry, Question } from "blinders";
import type { EventMessage, InternalResponse, ModelStatus, OriginsState, PanelLogItem, PanelRequest, PanelState, Revealed } from "../shared/protocol.js";
import { normalizeSettings, type ExtensionSettings } from "../shared/settings.js";
import { buildQuestion, formatBytes, formatValue, parseUserValue, splitPlaceholders } from "./format.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const c of children) node.append(c);
  return node;
}

async function send<T>(msg: PanelRequest): Promise<T> {
  const r = (await chrome.runtime.sendMessage(msg)) as InternalResponse<T> | undefined;
  if (!r) throw new Error("no response from the extension");
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.result;
}

function showError(err: unknown) {
  const box = $("error");
  if (!err) {
    box.hidden = true;
    return;
  }
  box.textContent = err instanceof Error ? err.message : String(err);
  box.hidden = false;
}

// ── which tab ──
const params = new URLSearchParams(location.search);
const pinnedTab = params.has("tabId") ? Number(params.get("tabId")) : undefined;
let tabId: number | undefined = pinnedTab;

async function resolveTab(): Promise<void> {
  if (pinnedTab !== undefined) {
    tabId = pinnedTab;
  } else {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = t?.id;
  }
  if (tabId === undefined) {
    $("tab-line").textContent = "No tab";
    return;
  }
  try {
    const t = await chrome.tabs.get(tabId);
    $("tab-line").textContent = `${t.title ?? ""} — ${t.url ?? ""}`;
  } catch {
    $("tab-line").textContent = `Tab ${tabId}`;
  }
}

// ── rendering ──
let state: PanelState | undefined;

function renderModel(m: ModelStatus) {
  const line = $("model-line");
  const detail = $("model-detail");
  const progress = $<HTMLProgressElement>("model-progress");
  const backend = m.device ? `${m.device}${m.dtype ? ` / ${m.dtype}` : ""}` : "";
  switch (m.state) {
    case "idle":
      line.textContent = "Not loaded. It loads on the first question, or now with Load model.";
      break;
    case "loading":
      line.textContent = `Loading ${m.model}${m.total ? `: ${formatBytes(m.loaded)} of ${formatBytes(m.total)}` : "…"}`;
      break;
    case "ready":
      line.textContent = `Ready: ${m.readerId ?? m.model} on ${backend}${m.loadMs !== undefined ? `, loaded in ${(m.loadMs / 1000).toFixed(1)} s` : ""}`;
      break;
    case "error":
      line.textContent = `Failed to load: ${m.error ?? "unknown error"}`;
      break;
  }
  progress.hidden = m.state !== "loading" || !m.total;
  if (m.total) {
    progress.max = m.total;
    progress.value = m.loaded;
  }
  const facts = [
    `WebGPU ${m.webgpu ? "present" : "absent"}`,
    `cross-origin isolated ${m.crossOriginIsolated ? "yes" : "no"}`,
    ...(m.threads ? [`${m.threads} wasm thread${m.threads === 1 ? "" : "s"}`] : []),
    ...(m.fallbackReason ? [m.fallbackReason] : []),
  ];
  detail.textContent = facts.join(" · ");
  $<HTMLButtonElement>("model-load").disabled = m.state === "loading" || m.state === "ready";
}

function renderView(s: PanelState) {
  const pre = $("view");
  pre.replaceChildren();
  if (!s.view) {
    pre.textContent = "Take a snapshot to see the masked page.";
    return;
  }
  for (const part of splitPlaceholders(s.view.text)) {
    pre.append(part.placeholder ? el("span", { className: "placeholder", textContent: part.text }) : document.createTextNode(part.text));
  }
}

function renderRegions(s: PanelState) {
  const body = $("regions").querySelector("tbody")!;
  body.replaceChildren();
  for (const r of s.view?.regions ?? []) {
    body.append(
      el(
        "tr",
        {},
        el("td", { className: "mono", textContent: r.id }),
        el("td", { textContent: r.kind }),
        el("td", { textContent: String(r.length) }),
        el("td", { className: "mono", textContent: r.rule }),
        el("td", { className: "mono", textContent: r.neighbors.map((n) => n.replace(/^untrusted/, "")).join(", ") }),
      ),
    );
  }
  $("ledger-line").textContent = s.view ? `${s.view.regions.length} regions. The budget ledger (shared by all tabs this browser session) tracks ${s.ledger.regions} region texts.` : "";

  const target = $<HTMLSelectElement>("ask-target");
  const previous = target.value;
  target.replaceChildren();
  const kinds = [...new Set((s.view?.regions ?? []).map((r) => r.kind))];
  for (const r of s.view?.regions ?? []) target.append(el("option", { value: r.id, textContent: `${r.id} (${r.kind}, ${r.length} chars)` }));
  for (const k of kinds) target.append(el("option", { value: `kind:${k}`, textContent: `every ${k} (kind:${k})` }));
  if ([...target.options].some((o) => o.value === previous)) target.value = previous;
}

function renderDistribution(entry: LogEntry): HTMLElement {
  const grid = el("div", { className: "dist" });
  entry.choices.forEach((choice, i) => {
    const p = entry.distribution[i] ?? 0;
    const track = el("div", { className: "bar-track" }, el("div", { className: "bar" }));
    (track.firstChild as HTMLElement).style.width = `${Math.round(p * 100)}%`;
    grid.append(el("span", { textContent: choice }), track, el("span", { className: "mono", textContent: p.toFixed(2) }));
  });
  return grid;
}

function questionLine(q: Question): string {
  const extra =
    q.type === "enum"
      ? ` [${q.options.join(" | ")}]`
      : q.type === "span"
        ? ` (pattern ${q.pattern})`
        : q.type === "int" || q.type === "float"
          ? `${q.min !== undefined ? ` min ${q.min}` : ""}${q.max !== undefined ? ` max ${q.max}` : ""}`
          : q.type === "date"
            ? `${q.after ? ` after ${q.after}` : ""}${q.before ? ` before ${q.before}` : ""}`
            : "";
  return `${q.type}: ${q.question}${extra}`;
}

function renderLogItem(item: PanelLogItem): HTMLElement {
  const { entry } = item;
  const a = entry.answer;
  const li = el("li");
  li.dataset.key = item.key;
  li.append(
    el(
      "div",
      { className: "row" },
      el("span", { className: "mono", textContent: `${entry.questionId}` }),
      el("span", { className: `status ${a.status}`, textContent: a.status }),
      el("span", { textContent: a.status === "ok" ? `${formatValue(a.value)} (p ${a.p ?? "?"})` : a.reason ?? "" }),
    ),
    el("div", { className: "muted", textContent: `${item.asker === "user" ? "You" : "Agent"} asked about ${entry.target.join(", ") || "no known region"} · ${new Date(entry.at).toLocaleTimeString()} · ${entry.latencyMs} ms · ${entry.reader}` }),
    el("div", { textContent: questionLine(entry.question) }),
  );
  if (entry.choices.length) li.append(renderDistribution(entry));
  if (entry.reaskDistribution) li.append(el("div", { className: "muted", textContent: `Re-ask: ${entry.reaskDistribution.map((p) => p.toFixed(2)).join(" / ")}` }));
  if (item.escalation) {
    const box = el("div");
    const reveal = el("button", { type: "button", className: "secondary", textContent: "Reveal to me" });
    reveal.addEventListener("click", () => void revealInto(item, box, reveal));
    li.append(el("div", { className: "row" }, reveal, el("span", { className: "muted", textContent: item.escalation.pending ? "Waiting for your answer" : "The agent did not get a value" })), box);
  }
  return li;
}

async function revealInto(item: PanelLogItem, box: HTMLElement, button: HTMLButtonElement) {
  if (tabId === undefined) return;
  try {
    const r = await send<Revealed>({ to: "background", type: "panel.reveal", tabId, key: item.key });
    button.disabled = true;
    const hidden = el("div", { className: "hidden-text" }, el("strong", { textContent: "Hidden text (only you see this; the agent never does)" }));
    r.hiddenText.forEach((t, i) => hidden.append(el("h3", { textContent: r.target[i] ?? "" }), el("pre", { textContent: t })));
    hidden.append(el("p", { textContent: `Reader's guess: ${formatValue(r.suggestion.value)} (p ${r.suggestion.p})` }));
    if (r.pending) {
      const input = el("input", { type: "text", placeholder: "Your answer (or: not stated)" });
      const submit = el("button", { type: "button", textContent: "Send my answer" });
      submit.addEventListener("click", async () => {
        const value: AnswerValue | undefined = parseUserValue(item.entry.question, input.value);
        if (value === undefined) {
          showError(new Error("That answer does not fit the question's type"));
          return;
        }
        await send({ to: "background", type: "panel.reply", tabId: tabId!, key: item.key, value });
        submit.disabled = true;
      });
      hidden.append(el("div", { className: "row" }, input, submit));
    }
    box.replaceChildren(hidden);
  } catch (err) {
    showError(err);
  }
}

function renderLog(s: PanelState) {
  const ol = $("log");
  const open = new Map<string, Node>();
  for (const li of ol.querySelectorAll<HTMLElement>("li[data-key]")) {
    const box = li.querySelector(".hidden-text");
    if (box) open.set(li.dataset.key!, box.parentElement!);
  }
  ol.replaceChildren();
  for (const item of [...s.log].reverse()) {
    const li = renderLogItem(item);
    const keep = open.get(item.key);
    if (keep) li.replaceChild(keep, li.lastChild!);
    ol.append(li);
  }
  if (!s.log.length) ol.append(el("li", { className: "muted", textContent: "No questions yet." }));
}

function renderOrigins(o: OriginsState) {
  const allowed = $("origins-allowed");
  const pending = $("origins-pending");
  allowed.replaceChildren();
  pending.replaceChildren();
  if (!o.allowed.length) allowed.append(el("li", { className: "muted", textContent: "No agent page is allowed yet." }));
  for (const origin of o.allowed) {
    const b = el("button", { type: "button", className: "secondary", textContent: "Remove" });
    b.addEventListener("click", () => void send<OriginsState>({ to: "background", type: "panel.allowOrigin", origin, allow: false }).then(renderOrigins, showError));
    allowed.append(el("li", {}, el("span", { className: "mono", textContent: `✓ ${origin}` }), b));
  }
  for (const p of o.pending) {
    const b = el("button", { type: "button", textContent: "Allow" });
    b.addEventListener("click", () => void send<OriginsState>({ to: "background", type: "panel.allowOrigin", origin: p.origin, allow: true }).then(renderOrigins, showError));
    pending.append(el("li", {}, el("span", { className: "mono", textContent: `${p.origin} wants access` }), b));
  }
}

async function refresh() {
  await resolveTab();
  try {
    const origins = await send<OriginsState>({ to: "background", type: "panel.origins" });
    renderOrigins(origins);
    if (tabId === undefined) return;
    state = await send<PanelState>({ to: "background", type: "panel.state", tabId });
    renderModel(state.model);
    renderView(state);
    renderRegions(state);
    renderLog(state);
    $("snapshot-line").textContent = state.stale ? state.stale : state.snapshotId ? `Snapshot ${state.snapshotId}` : "";
    showError(undefined);
  } catch (err) {
    showError(err);
  }
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), 100);
}

// ── ask form ──
function syncAskFields() {
  const type = $<HTMLSelectElement>("ask-type").value;
  for (const node of document.querySelectorAll<HTMLElement>("[data-for]")) {
    node.hidden = !node.dataset.for!.split(" ").includes(type);
  }
}

$("ask-type").addEventListener("change", syncAskFields);
$("ask-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (tabId === undefined) return;
  const v = (id: string) => ($(id) as HTMLInputElement).value;
  try {
    const question = buildQuestion({
      type: v("ask-type"),
      question: v("ask-question"),
      options: v("ask-options"),
      min: v("ask-min"),
      max: v("ask-max"),
      after: v("ask-after"),
      before: v("ask-before"),
      pattern: v("ask-pattern"),
    });
    const neighbors = Number(v("ask-neighbors")) || 0;
    const action = $<HTMLInputElement>("ask-action").checked;
    const submit = $("ask-form").querySelector("button[type=submit]") as HTMLButtonElement;
    submit.disabled = true;
    submit.textContent = "Asking…";
    try {
      const r = await send<{ answer: unknown }>({
        to: "background",
        type: "panel.ask",
        tabId,
        target: v("ask-target"),
        question,
        options: { ...(action ? { action } : {}), ...(neighbors ? { neighbors } : {}) },
      });
      $("answer").hidden = false;
      $("answer-json").textContent = JSON.stringify(r.answer, null, 2);
      showError(undefined);
    } finally {
      submit.disabled = false;
      submit.textContent = "Ask";
    }
  } catch (err) {
    showError(err);
  }
});

$("snapshot").addEventListener("click", async () => {
  if (tabId === undefined) return;
  try {
    await send({ to: "background", type: "panel.snapshot", tabId });
    await refresh();
  } catch (err) {
    showError(err);
  }
});
$("model-load").addEventListener("click", () => void send({ to: "background", type: "panel.modelLoad" }).then(scheduleRefresh, showError));
$("model-reload").addEventListener("click", () => void send({ to: "background", type: "panel.modelLoad", force: true }).then(scheduleRefresh, showError));

// ── settings ──
// Read and written through the service worker, the only writer of the trusted settings storage.
function invalidSelectors(lines: string[]): string[] {
  return lines.filter((sel) => {
    try {
      document.createDocumentFragment().querySelector(sel);
      return false;
    } catch {
      return true;
    }
  });
}

async function loadSettingsForm() {
  const s = normalizeSettings(await send<unknown>({ to: "background", type: "settings.get" }));
  const form = $<HTMLFormElement>("settings-form");
  const fields: Record<string, unknown> = { ...s, mask: undefined };
  for (const [k, v] of Object.entries(s.mask)) fields[`mask.${k}`] = Array.isArray(v) ? v.join("\n") : v;
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    const input = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
    if (!input) continue;
    if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = Boolean(v);
    else input.value = String(v);
  }
}
$("settings-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target as HTMLFormElement;
  const data: Record<string, unknown> = {};
  const mask: Record<string, unknown> = {};
  for (const node of Array.from(form.elements)) {
    const input = node as HTMLInputElement;
    if (!input.name) continue;
    const value = input.type === "checkbox" ? input.checked : input.type === "number" ? Number(input.value) : input.value;
    if (input.name.startsWith("mask.")) mask[input.name.slice("mask.".length)] = value;
    else data[input.name] = value;
  }
  const lines = (v: unknown) => String(v ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const bad = invalidSelectors([...lines(mask.extraSelectors), ...lines(mask.trustedSelectors)]);
  if (bad.length) {
    showError(new Error(`Not a valid CSS selector: ${bad.join(", ")}`));
    return;
  }
  data.mask = { ...mask, extraSelectors: lines(mask.extraSelectors), trustedSelectors: lines(mask.trustedSelectors) };
  try {
    const settings: ExtensionSettings = normalizeSettings(data);
    await send({ to: "background", type: "settings.set", settings });
    $("settings-line").textContent = "Saved";
    showError(undefined);
    await loadSettingsForm();
  } catch (err) {
    showError(err);
  }
});

// ── events ──
// Only the service worker and the offscreen document broadcast events. A content script (next to an
// untrusted page) could otherwise post a fake "origins" list with an Allow button, or fake model state.
const extensionOrigin = `chrome-extension://${chrome.runtime.id}/`;
chrome.runtime.onMessage.addListener((msg: unknown, sender) => {
  if (sender.id !== chrome.runtime.id || sender.tab !== undefined || !sender.url?.startsWith(extensionOrigin)) return false;
  const m = msg as EventMessage;
  if (m?.type !== "event") return false;
  const e = m.event;
  if (e.kind === "model") renderModel(e.model);
  else if (e.kind === "origins") renderOrigins(e.origins);
  else if (e.tabId === tabId) scheduleRefresh();
  return false;
});
if (pinnedTab === undefined) {
  chrome.tabs.onActivated.addListener(scheduleRefresh);
  chrome.tabs.onUpdated.addListener((id, info) => {
    if (id === tabId && (info.status === "complete" || info.title)) scheduleRefresh();
  });
}

syncAskFields();
void loadSettingsForm().catch(showError);
void refresh();
