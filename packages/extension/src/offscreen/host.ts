/**
 * The offscreen document's logic: one Session per tab over the latest snapshot, ONE budget ledger
 * shared by every tab (kept across snapshots, navigations and tab closes for the browser session),
 * the trusted log, escalations, and the reader's lifecycle. Hidden text lives here and nowhere else
 * in the extension (the service worker only passes it through). Independent of chrome.* for tests.
 *
 * The ledger is keyed by the session's budget key (a region's budgetKey, else a hash of its text),
 * so the same hidden text opened in a second tab, or after the first tab closed, draws on the same
 * budget: opening N tabs does not give an agent N budgets.
 */
import type { AnswerValue, ChoiceQuestion, Escalation, MaskResult, Reader, Session, SessionOptions } from "blinders";
import {
  errorBody,
  isRecord,
  ProtocolError,
  type Asker,
  type InternalResponse,
  type ModelFileProgress,
  type ModelStatus,
  type OffscreenRequest,
  type PanelEvent,
  type PanelLogItem,
  type PanelState,
  type Revealed,
} from "../shared/protocol.js";
import type { ExtensionSettings } from "../shared/settings.js";

export interface LoadedReader {
  reader: Reader;
  device: "webgpu" | "wasm";
  dtype: "q4" | "q4f16";
  fallbackReason?: string;
  threads?: number;
}

export type Spend = { questions: number; bits: number };

/**
 * Where the budget ledger persists (the service worker, in chrome.storage.session), so a restart of
 * this document does not reset budgets. The session needs a synchronous ledger, so the host keeps an
 * in-memory mirror and writes through.
 */
export interface LedgerStore {
  load(): Promise<Record<string, Spend>>;
  put(key: string, value: Spend): void;
}

export class MirroredLedger {
  constructor(
    private readonly map: Map<string, Spend>,
    private readonly onSet: (key: string, value: Spend) => void,
  ) {}
  get(key: string): Spend | undefined {
    const v = this.map.get(key);
    return v ? { ...v } : undefined;
  }
  set(key: string, value: Spend): this {
    const v = { questions: Number(value.questions), bits: Number(value.bits) };
    this.map.set(key, v);
    this.onSet(key, v);
    return this;
  }
  get size(): number {
    return this.map.size;
  }
}

/** Sessions carried across a restart of the offscreen document (WebGPU -> WebAssembly). */
export interface SavedTabs {
  tabs: { tabId: number; snapshotId: string; result: MaskResult; stale?: string; log: PanelLogItem[] }[];
}

export interface OffscreenDeps {
  createSession(result: MaskResult, options: SessionOptions): Session;
  loadReader(settings: ExtensionSettings, onProgress: (p: unknown) => void): Promise<LoadedReader>;
  getSettings(): Promise<ExtensionSettings>;
  broadcast(event: PanelEvent): void;
  env: { webgpu: boolean; crossOriginIsolated: boolean };
  ledgers?: LedgerStore;
  /** Called when WebGPU failed after the runtime initialized: restart this document on WebAssembly. */
  restartWithWasm?: (reason: string) => void;
  /** Sessions saved by a previous life of this document, restored before the first message. */
  restore?: () => SavedTabs | undefined;
  now?: () => number;
  /** Max log items kept per tab. Default 500. */
  maxLog?: number;
}

interface EscalationRecord {
  e: Escalation;
  pending: boolean;
  at: string;
  resolve?: (v: AnswerValue | undefined) => void;
}

interface TabState {
  session?: Session;
  snapshotId?: string;
  /** HIDDEN: kept to restore the session after a document restart. */
  result?: MaskResult;
  view?: MaskResult["view"];
  stale?: string;
  log: PanelLogItem[];
  escalations: Map<string, EscalationRecord>;
}

const keyOf = (snapshotId: string, questionId: string) => `${snapshotId}/${questionId}`;

export function createOffscreenHost(deps: OffscreenDeps) {
  const now = deps.now ?? (() => performance.now());
  const maxLog = deps.maxLog ?? 500;
  const tabs = new Map<number, TabState>();
  const ledgerMap = new Map<string, Spend>();
  /** The one ledger every tab's sessions charge. */
  const ledger = new MirroredLedger(ledgerMap, (key, value) => deps.ledgers?.put(key, value));
  const ready = (async () => {
    if (!deps.ledgers) return;
    try {
      const all = await deps.ledgers.load();
      for (const [key, v] of Object.entries(all ?? {})) {
        const questions = Number(v?.questions);
        const bits = Number(v?.bits);
        if (Number.isFinite(questions) && Number.isFinite(bits)) ledgerMap.set(key, { questions, bits });
      }
    } catch {
      // Start with an empty ledger rather than not at all.
    }
  })().then(async () => {
    const saved = deps.restore?.();
    for (const t of saved?.tabs ?? []) {
      try {
        await openSession(t.tabId, t.snapshotId, t.result);
        const state = tabs.get(t.tabId)!;
        state.log = t.log;
        if (t.stale) {
          delete state.session;
          state.stale = t.stale;
        }
      } catch {
        // A session that cannot be restored is dropped; the agent takes a new snapshot.
      }
    }
  });

  // ── model ──
  const files = new Map<string, ModelFileProgress>();
  let status: ModelStatus = {
    state: "idle",
    model: "",
    files: [],
    loaded: 0,
    total: 0,
    webgpu: deps.env.webgpu,
    crossOriginIsolated: deps.env.crossOriginIsolated,
  };
  let loaded: LoadedReader | undefined;
  let loading: Promise<LoadedReader> | undefined;
  let lastBroadcast = 0;
  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;

  const snapshotStatus = (): ModelStatus => ({ ...status, files: [...files.values()].map((f) => ({ ...f })) });

  function emitModel(force = false) {
    const t = Date.now();
    if (!force && t - lastBroadcast < 250) {
      broadcastTimer ??= setTimeout(() => {
        broadcastTimer = undefined;
        emitModel(true);
      }, 250);
      return;
    }
    lastBroadcast = t;
    deps.broadcast({ kind: "model", model: snapshotStatus() });
  }

  function onProgress(p: unknown) {
    if (!isRecord(p)) return;
    const file = typeof p.file === "string" ? p.file : undefined;
    if (!file) return;
    const prev = files.get(file) ?? { file, loaded: 0, total: 0 };
    if (typeof p.total === "number" && p.total > 0) prev.total = p.total;
    if (typeof p.loaded === "number") prev.loaded = p.loaded;
    if (p.status === "done" && prev.total > 0) prev.loaded = prev.total;
    files.set(file, prev);
    let l = 0;
    let tot = 0;
    for (const f of files.values()) {
      l += f.loaded;
      tot += f.total;
    }
    status.loaded = l;
    status.total = tot;
    emitModel();
  }

  function startLoad(force: boolean): Promise<LoadedReader> {
    if (loading && !force) return loading;
    const previous = loaded;
    loaded = undefined;
    files.clear();
    const t0 = now();
    status = { state: "loading", model: status.model, files: [], loaded: 0, total: 0, webgpu: status.webgpu, crossOriginIsolated: status.crossOriginIsolated };
    emitModel(true);
    const run = (async () => {
      if (previous) await previous.reader.dispose?.().catch(() => undefined);
      const settings = await deps.getSettings();
      status = { ...status, model: settings.model };
      return deps.loadReader(settings, onProgress);
    })();
    loading = run;
    run.then(
      (r) => {
        if (loading !== run) return;
        loaded = r;
        status = {
          ...status,
          state: "ready",
          device: r.device,
          dtype: r.dtype,
          readerId: r.reader.id,
          loadMs: Math.round(now() - t0),
          ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}),
          ...(typeof r.threads === "number" ? { threads: r.threads } : {}),
        };
        emitModel(true);
      },
      (err: unknown) => {
        if (loading !== run) return;
        loading = undefined;
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof Error && err.name === "WebGpuFailed" && deps.restartWithWasm) {
          status = { ...status, state: "error", error: `${message}; restarting the reader`, fallbackReason: message };
          emitModel(true);
          deps.restartWithWasm(message);
          return;
        }
        status = { ...status, state: "error", error: message };
        emitModel(true);
      },
    );
    return run;
  }

  /** Wait for the reader, at most `seconds`. Starts loading if needed. */
  async function readyReader(seconds: number): Promise<LoadedReader> {
    if (loaded) return loaded;
    const p = startLoad(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ProtocolError("model_loading", `the reader model is still loading (${Math.round(status.loaded / 1e6)} of ${Math.round(status.total / 1e6)} MB); poll status and ask again`)),
        seconds * 1000,
      );
    });
    try {
      return await Promise.race([p, timeout]);
    } catch (err) {
      if (err instanceof ProtocolError) throw err;
      if (err instanceof Error && err.name === "WebGpuFailed") {
        throw new ProtocolError("model_loading", "WebGPU failed; the reader is restarting on WebAssembly. Take a new snapshot and ask again.");
      }
      throw new ProtocolError("model_error", `the reader model failed to load: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Handed to sessions. The reader loads lazily; ask() makes sure it is ready first. */
  const lazyReader: Reader = {
    get id() {
      return loaded?.reader.id ?? "kev (not loaded)";
    },
    async decide(state: string, questions: ChoiceQuestion[], signal?: AbortSignal) {
      const r = loaded ?? (await startLoad(false));
      return r.reader.decide(state, questions, signal);
    },
  };

  // ── asks are serialized: one model, and onRecord must know who asked ──
  let askTail: Promise<unknown> = Promise.resolve();
  let currentAsker: Asker = "agent";
  const serialize = <T>(job: () => Promise<T>): Promise<T> => {
    const run = askTail.then(job, job);
    askTail = run.catch(() => undefined);
    return run;
  };

  function tab(tabId: number): TabState {
    let t = tabs.get(tabId);
    if (!t) {
      t = { log: [], escalations: new Map() };
      tabs.set(tabId, t);
    }
    return t;
  }

  async function openSession(tabId: number, snapshotId: string, result: MaskResult) {
    const settings = await deps.getSettings();
    const t = tab(tabId);
    const session = deps.createSession(result, {
      reader: lazyReader,
      ledger,
      minConfidence: settings.minConfidence,
      maxQuestionsPerRegion: settings.maxQuestionsPerRegion,
      maxBitsPerRegion: settings.maxBitsPerRegion,
      onEscalate: async (e) => {
        const key = keyOf(snapshotId, e.questionId);
        const rec: EscalationRecord = { e, pending: settings.holdDeferred, at: new Date().toISOString() };
        t.escalations.set(key, rec);
        deps.broadcast({ kind: "escalation", tabId, key, pending: rec.pending });
        if (!settings.holdDeferred) return undefined;
        const value = await new Promise<AnswerValue | undefined>((resolve) => {
          rec.resolve = resolve;
          setTimeout(() => resolve(undefined), settings.holdSeconds * 1000);
        });
        rec.pending = false;
        delete rec.resolve;
        deps.broadcast({ kind: "escalation", tabId, key, pending: false });
        return value;
      },
      onRecord: (entry) => {
        const key = keyOf(snapshotId, entry.questionId);
        const rec = t.escalations.get(key);
        t.log.push({
          key,
          snapshotId,
          asker: currentAsker,
          entry: structuredCloneSafe(entry),
          ...(rec ? { escalation: { reason: rec.e.reason, pending: rec.pending, at: rec.at } } : {}),
        });
        if (t.log.length > maxLog) t.log.splice(0, t.log.length - maxLog);
        deps.broadcast({ kind: "log", tabId, key });
      },
    });
    t.session = session;
    t.snapshotId = snapshotId;
    t.result = result;
    t.view = result.view;
    delete t.stale;
    return { snapshotId, regions: result.view.regions.length };
  }

  function panelState(tabId: number): PanelState {
    const t = tabs.get(tabId);
    const model = snapshotStatus();
    if (!t) return { tabId, log: [], model, ledger: { regions: ledger.size } };
    return {
      tabId,
      ...(t.snapshotId ? { snapshotId: t.snapshotId } : {}),
      ...(t.stale ? { stale: t.stale } : {}),
      ...(t.view ? { view: t.view } : {}),
      log: t.log.map((item) => {
        const rec = t.escalations.get(item.key);
        return rec ? { ...item, escalation: { reason: rec.e.reason, pending: rec.pending, at: rec.at } } : item;
      }),
      model,
      ledger: { regions: ledger.size },
    };
  }

  async function handle(msg: OffscreenRequest): Promise<InternalResponse<unknown>> {
    try {
      await ready;
      switch (msg.type) {
        case "ping":
          return { ok: true, result: { ready: true } };
        case "session.open":
          return { ok: true, result: await openSession(msg.tabId, msg.snapshotId, msg.result) };
        case "session.drop": {
          // The budget ledger is never dropped: it is shared by all tabs and outlives them.
          const t = tabs.get(msg.tabId);
          if (!t) return { ok: true, result: { dropped: false } };
          if (msg.reason === "closed") {
            for (const rec of t.escalations.values()) rec.resolve?.(undefined);
            tabs.delete(msg.tabId);
          } else if (t.session) {
            delete t.session;
            t.stale = "the page changed since the last snapshot; take a new snapshot";
            deps.broadcast({ kind: "session", tabId: msg.tabId, stale: t.stale });
          }
          return { ok: true, result: { dropped: true } };
        }
        case "ask": {
          const t = tabs.get(msg.tabId);
          if (!t?.snapshotId) throw new ProtocolError("no_snapshot", "take a snapshot of this tab first");
          if (!t.session) throw new ProtocolError("stale_snapshot", t.stale ?? "take a new snapshot");
          const session = t.session;
          const settings = await deps.getSettings();
          await readyReader(settings.askWaitSeconds);
          const answer = await serialize(async () => {
            currentAsker = msg.asker;
            try {
              return await session.ask(msg.target, msg.question, msg.options);
            } finally {
              currentAsker = "agent";
            }
          });
          return { ok: true, result: { answer } };
        }
        case "model.status":
          return { ok: true, result: { model: snapshotStatus() } };
        case "model.load": {
          const p = startLoad(Boolean(msg.force));
          if (msg.wait) {
            const settings = await deps.getSettings();
            await readyReader(settings.askWaitSeconds);
          } else {
            p.catch(() => undefined);
          }
          return { ok: true, result: { model: snapshotStatus() } };
        }
        case "panel.state":
          return { ok: true, result: panelState(msg.tabId) };
        case "session.regions": {
          // For the agent's `regions`: summaries only, never the log or the view.
          const t = tabs.get(msg.tabId);
          if (!t?.snapshotId || !t.view) return { ok: true, result: {} };
          return {
            ok: true,
            result: { snapshotId: t.snapshotId, ...(t.stale ? { stale: t.stale } : {}), regions: t.view.regions.map((r) => ({ ...r, neighbors: [...r.neighbors] })) },
          };
        }
        case "reveal": {
          const rec = tabs.get(msg.tabId)?.escalations.get(msg.key);
          if (!rec) throw new ProtocolError("bad_request", "nothing to reveal for that question");
          const revealed: Revealed = {
            key: msg.key,
            target: [...rec.e.target],
            hiddenText: [...rec.e.hiddenText],
            suggestion: { ...rec.e.suggestion },
            reason: rec.e.reason,
            pending: rec.pending,
          };
          return { ok: true, result: revealed };
        }
        case "escalation.reply": {
          const rec = tabs.get(msg.tabId)?.escalations.get(msg.key);
          if (!rec?.resolve) return { ok: true, result: { accepted: false } };
          rec.resolve(msg.value);
          return { ok: true, result: { accepted: true } };
        }
        default:
          throw new ProtocolError("bad_request", "unknown offscreen message");
      }
    } catch (err) {
      return { ok: false, error: errorBody(err) };
    }
  }

  /** For a restart: the open sessions' inputs and logs (contains hidden text; stays in this origin). */
  function saveTabs(): SavedTabs {
    const out: SavedTabs = { tabs: [] };
    for (const [tabId, t] of tabs) {
      if (!t.result || !t.snapshotId) continue;
      out.tabs.push({ tabId, snapshotId: t.snapshotId, result: t.result, ...(t.stale ? { stale: t.stale } : {}), log: t.log });
    }
    return out;
  }

  return {
    handle,
    ready,
    saveTabs,
    status: snapshotStatus,
    /** For tests. */
    _tabs: tabs,
  };
}

function structuredCloneSafe<T>(x: T): T {
  try {
    return structuredClone(x);
  } catch {
    return JSON.parse(JSON.stringify(x)) as T;
  }
}

export type OffscreenHost = ReturnType<typeof createOffscreenHost>;
