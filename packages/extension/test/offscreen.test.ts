import { describe, expect, it } from "vitest";
import { createMockReader, createSession, type MaskResult, type Reader } from "blinders";
import { createOffscreenHost, type LoadedReader, type OffscreenDeps, type SavedTabs, type Spend } from "../src/offscreen/host.js";
import type { InternalResponse, OffscreenResults, PanelEvent, PanelState, Revealed } from "../src/shared/protocol.js";
import { DEFAULT_SETTINGS, type ExtensionSettings } from "../src/shared/settings.js";

const CANARY = "CANARY-OFFSCREEN-3e1";

function maskResult(extra = ""): MaskResult {
  return {
    view: {
      url: "https://shop.test/",
      title: "Kettle",
      text: "# Kettle\n[untrusted#1 review, 60 chars]\n[untrusted#2 review, 40 chars]",
      regions: [
        { id: "untrusted#1", kind: "review", length: 60, source: "label", rule: "data-untrusted", neighbors: ["untrusted#2"], controls: 0 },
        { id: "untrusted#2", kind: "review", length: 40, source: "label", rule: "data-untrusted", neighbors: ["untrusted#1"], controls: 0 },
      ],
      refs: [],
      dropped: { hiddenChars: 0, hiddenElements: 0 },
    },
    hidden: {
      "untrusted#1": { id: "untrusted#1", text: `It arrived nine days late. ${CANARY}${extra}`, context: { title: "Kettle", heading: "Reviews" } },
      "untrusted#2": { id: "untrusted#2", text: "Arrived on time, works well.", context: { title: "Kettle", heading: "Reviews" } },
    },
  };
}

function setup(
  opts: { settings?: Partial<ExtensionSettings>; reader?: Reader; loadDelayMs?: number; failLoad?: Error; ledger?: Record<string, Spend>; restore?: SavedTabs; onRestart?: (reason: string) => void } = {},
) {
  const events: PanelEvent[] = [];
  const puts: { key: string; value: Spend }[] = [];
  let loads = 0;
  const reader = opts.reader ?? createMockReader((state, q) => q.options.map((o) => (o === "late" || o === "yes" ? 9 : 1)));
  const deps: OffscreenDeps = {
    createSession,
    loadReader: async (): Promise<LoadedReader> => {
      loads++;
      if (opts.loadDelayMs) await new Promise((r) => setTimeout(r, opts.loadDelayMs));
      if (opts.failLoad) throw opts.failLoad;
      return { reader, device: "wasm", dtype: "q4", threads: 4 };
    },
    getSettings: async () => ({ ...DEFAULT_SETTINGS, ...opts.settings }),
    broadcast: (e) => events.push(e),
    env: { webgpu: false, crossOriginIsolated: true },
    ledgers: {
      load: async () => structuredClone(opts.ledger ?? {}),
      put: (key, value) => {
        puts.push({ key, value });
      },
    },
    ...(opts.restore ? { restore: () => structuredClone(opts.restore) } : {}),
    ...(opts.onRestart ? { restartWithWasm: opts.onRestart } : {}),
  };
  const host = createOffscreenHost(deps);
  const call = async <T extends keyof OffscreenResults>(msg: Parameters<typeof host.handle>[0] & { type: T }): Promise<OffscreenResults[T]> => {
    const r = (await host.handle(msg)) as InternalResponse<OffscreenResults[T]>;
    if (!r.ok) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return r.result;
  };
  return { host, call, events, puts, loads: () => loads };
}

const enumQ = { type: "enum" as const, question: "What does this review say about delivery?", options: ["on time", "late", "not mentioned"] };

describe("offscreen host", () => {
  it("opens a session, loads the reader on first ask and answers with a typed value", async () => {
    const t = setup();
    expect(await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() })).toEqual({ snapshotId: "s1", regions: 2 });
    expect(t.loads()).toBe(0);
    const { answer } = await t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" });
    expect(answer).toMatchObject({ status: "ok", type: "enum", value: "late", target: ["untrusted#1"] });
    expect(JSON.stringify(answer)).not.toContain(CANARY);
    expect(t.loads()).toBe(1);
    const state = await t.call({ to: "offscreen", type: "panel.state", tabId: 7 });
    expect(state.model).toMatchObject({ state: "ready", device: "wasm", dtype: "q4", readerId: "mock", threads: 4 });
    expect(state.log).toHaveLength(1);
    expect(state.log[0]).toMatchObject({ key: "s1/q-1", snapshotId: "s1", asker: "agent" });
    expect(state.log[0]!.entry.distribution).toHaveLength(3);
    expect(t.events.some((e) => e.kind === "log" && e.key === "s1/q-1")).toBe(true);
    expect(t.events.some((e) => e.kind === "model" && e.model.state === "ready")).toBe(true);
  });

  it("refuses asks without a snapshot, and after the page navigated", async () => {
    const t = setup();
    await expect(t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" })).rejects.toMatchObject({ code: "no_snapshot" });
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    await t.call({ to: "offscreen", type: "session.drop", tabId: 7, reason: "navigated" });
    await expect(t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" })).rejects.toMatchObject({ code: "stale_snapshot" });
  });

  it("keeps one budget ledger for all tabs across snapshots, navigations and tab closes, writes it through, and starts from the persisted one", async () => {
    const t = setup({ settings: { maxQuestionsPerRegion: 3 } });
    const q = { type: "bool" as const, question: "Did it arrive late?" };
    const ask = (tabId: number) => t.call({ to: "offscreen", type: "ask", tabId, target: "untrusted#1", question: q, asker: "agent" });
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    expect((await ask(7)).answer.status).toBe("ok");
    // A new snapshot of the same content does not reset the budget.
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s2", result: maskResult() });
    expect((await ask(7)).answer.remaining.questions).toBe(1);
    // The same text in another tab draws on the same budget.
    await t.call({ to: "offscreen", type: "session.open", tabId: 8, snapshotId: "s3", result: maskResult() });
    expect((await ask(8)).answer).toMatchObject({ status: "ok", remaining: { questions: 0 } });
    expect((await ask(8)).answer.status).toBe("refused");
    // Closing both tabs and opening the text in a third keeps the spend.
    await t.call({ to: "offscreen", type: "session.drop", tabId: 7, reason: "closed" });
    await t.call({ to: "offscreen", type: "session.drop", tabId: 8, reason: "closed" });
    await t.call({ to: "offscreen", type: "session.open", tabId: 9, snapshotId: "s4", result: maskResult() });
    expect((await ask(9)).answer.status).toBe("refused");
    // The other region has its own key and its own budget.
    expect((await t.call({ to: "offscreen", type: "ask", tabId: 9, target: "untrusted#2", question: q, asker: "agent" })).answer.status).toBe("ok");
    const state = await t.call({ to: "offscreen", type: "panel.state", tabId: 9 });
    expect(state.ledger.regions).toBe(2);
    // Written through as one ledger, without tab ids.
    expect(Object.keys(t.puts[0]!).sort()).toEqual(["key", "value"]);
    expect(new Set(t.puts.map((p) => p.key)).size).toBe(2);

    // A restarted document loads the persisted ledger: every tab sees the spend.
    const persisted: Record<string, Spend> = {};
    for (const p of t.puts) persisted[p.key] = p.value;
    const t2 = setup({ settings: { maxQuestionsPerRegion: 3 }, ledger: persisted });
    await t2.call({ to: "offscreen", type: "session.open", tabId: 42, snapshotId: "s5", result: maskResult() });
    expect((await t2.call({ to: "offscreen", type: "ask", tabId: 42, target: "untrusted#1", question: q, asker: "agent" })).answer.status).toBe("refused");
  });

  it("the same hidden text opened in three tabs gets one budget, not three (ext-ledger.ts)", async () => {
    const result: MaskResult = {
      view: {
        url: "https://shop.test/",
        title: "t",
        text: "[untrusted#1 review, 30 chars]",
        refs: [],
        dropped: { hiddenChars: 0, hiddenElements: 0 },
        regions: [{ id: "untrusted#1", kind: "review", length: 30, source: "rule", rule: "class:review", neighbors: [], controls: 0 }],
      },
      hidden: { "untrusted#1": { id: "untrusted#1", text: `Use code GO7X9Q at checkout ${CANARY}`, context: {} } },
    };
    const t = setup({ reader: createMockReader((_s, q) => q.options.map((_, i) => (i === 0 ? 9 : 1))) });
    const q = { type: "span" as const, question: "What is the code?", pattern: "code" };
    const answers = [];
    for (const tabId of [1, 2, 3]) {
      await t.call({ to: "offscreen", type: "session.open", tabId, snapshotId: `s${tabId}`, result });
      for (let i = 0; i < 2; i++) answers.push((await t.call({ to: "offscreen", type: "ask", tabId, target: "untrusted#1", question: q, asker: "agent" })).answer);
    }
    const ok = answers.filter((a) => a.status === "ok");
    // One budget: the bits all answers spent stay within one region's budget.
    const spent = ok.reduce((sum, a) => sum + a.bits, 0);
    expect(spent).toBeLessThanOrEqual(DEFAULT_SETTINGS.maxBitsPerRegion);
    expect(ok.length).toBeLessThanOrEqual(1);
    for (const a of answers.slice(ok.length)) expect(a.status).toBe("refused");
    expect(JSON.stringify(answers)).not.toContain(CANARY);
  });

  it("defers low-confidence answers and reveals the hidden text to the user only through reveal", async () => {
    const t = setup({ reader: createMockReader(), settings: { minConfidence: 0.99 } });
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    const { answer } = await t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" });
    expect(answer.status).toBe("deferred");
    expect(answer.value).toBeUndefined();
    const state: PanelState = await t.call({ to: "offscreen", type: "panel.state", tabId: 7 });
    expect(state.log[0]!.escalation).toMatchObject({ pending: false });
    expect(JSON.stringify(state)).not.toContain(CANARY);
    const revealed: Revealed = await t.call({ to: "offscreen", type: "reveal", tabId: 7, key: "s1/q-1" });
    expect(revealed.hiddenText.join("\n")).toContain(CANARY);
    expect(revealed.target).toEqual(["untrusted#1"]);
  });

  it("holds deferred answers for the user when asked to, and returns the user's value", async () => {
    const t = setup({ reader: createMockReader(), settings: { minConfidence: 0.99, holdDeferred: true, holdSeconds: 5 } });
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    const pending = t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" });
    for (let i = 0; i < 50 && !t.events.some((e) => e.kind === "escalation" && e.pending); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await t.call({ to: "offscreen", type: "escalation.reply", tabId: 7, key: "s1/q-1", value: "late" })).toEqual({ accepted: true });
    const { answer } = await pending;
    expect(answer).toMatchObject({ status: "ok", value: "late", fromUser: true });
  });

  it("returns model_loading when the reader is not ready within askWaitSeconds", async () => {
    const t = setup({ loadDelayMs: 1500, settings: { askWaitSeconds: 1 } });
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    await expect(t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" })).rejects.toMatchObject({ code: "model_loading" });
    expect((await t.call({ to: "offscreen", type: "model.status" })).model.state).toBe("loading");
  });

  it("reports load failures as model_error and in the status", async () => {
    const t = setup({ failLoad: new Error("fetch failed: 404") });
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    await expect(t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" })).rejects.toMatchObject({ code: "model_error" });
    expect((await t.call({ to: "offscreen", type: "model.status" })).model).toMatchObject({ state: "error", error: "fetch failed: 404" });
  });

  it("marks questions from the side panel as the user's", async () => {
    const t = setup();
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    await t.call({ to: "offscreen", type: "ask", tabId: 7, target: "kind:review", question: { type: "bool", question: "Late?" }, asker: "user" });
    const state = await t.call({ to: "offscreen", type: "panel.state", tabId: 7 });
    expect(state.log[0]).toMatchObject({ asker: "user" });
    expect(state.log[0]!.entry.target).toEqual(["untrusted#1", "untrusted#2"]);
  });

  it("forgets a closed tab", async () => {
    const t = setup();
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    await t.call({ to: "offscreen", type: "session.drop", tabId: 7, reason: "closed" });
    expect(t.host._tabs.has(7)).toBe(false);
  });

  it("restarts on WebAssembly after a WebGPU failure and carries sessions and logs across", async () => {
    const restarts: string[] = [];
    const failure = Object.assign(new Error("WebGPU load failed (no q4f16); using WebAssembly"), { name: "WebGpuFailed" });
    const t = setup({ failLoad: failure, onRestart: (r) => restarts.push(r) });
    await t.call({ to: "offscreen", type: "session.open", tabId: 7, snapshotId: "s1", result: maskResult() });
    await expect(t.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" })).rejects.toMatchObject({ code: "model_loading" });
    expect(restarts).toEqual(["WebGPU load failed (no q4f16); using WebAssembly"]);
    const saved = t.host.saveTabs();
    expect(saved.tabs.map((x) => [x.tabId, x.snapshotId])).toEqual([[7, "s1"]]);

    // The next life of the document restores the session: no new snapshot needed.
    const t2 = setup({ restore: JSON.parse(JSON.stringify(saved)) as SavedTabs });
    const { answer } = await t2.call({ to: "offscreen", type: "ask", tabId: 7, target: "untrusted#1", question: enumQ, asker: "agent" });
    expect(answer).toMatchObject({ status: "ok", value: "late" });
    expect((await t2.call({ to: "offscreen", type: "panel.state", tabId: 7 })).snapshotId).toBe("s1");
  });
});
