/**
 * User settings, stored under "settings" in storage that content scripts cannot reach (see
 * background/index.ts: chrome.storage.local locked to trusted contexts, else chrome.storage.session).
 * The service worker is the only writer. Pure helpers here.
 */

/**
 * The masking policy. It belongs to the user: an agent can only add selectors to mask
 * (AgentMaskOptions.extraSelectors), never switch a rule off.
 */
export interface MaskPolicy {
  /** "auto" (default): labels, microdata, ARIA and structural rules. "labeled": only explicit labels. "all": the whole page is one region. */
  untrusted: "auto" | "labeled" | "all";
  /** CSS selectors that are always masked, in addition to the rules. */
  extraSelectors: string[];
  /** CSS selectors that are never masked. Use with care: whatever they match reaches the agent raw. */
  trustedSelectors: string[];
  /** Regions shorter than this are dropped from the view (not shown raw). */
  minRegionChars: number;
  /** Mask the document title too (it is always masked in "all" mode). */
  untrustedTitle: boolean;
}

export interface ExtensionSettings {
  /** Hub id of the reader model. */
  model: string;
  /**
   * Where model weights come from (data, not code). Transformers.js builds
   * `${remoteHost}${remotePathTemplate}` with {model} and {revision} filled in.
   */
  remoteHost: string;
  remotePathTemplate: string;
  /** "auto": WebGPU with q4f16 when an adapter with shader-f16 exists, else WebAssembly with q4. */
  device: "auto" | "webgpu" | "wasm";
  /** Leave undefined to pick by device. Only q4 is published for wasm; q4f16 is for WebGPU. */
  dtype?: "q4" | "q4f16";
  /** WebAssembly threads. 0 = onnxruntime default (needs cross-origin isolation for more than 1). */
  wasmThreads: number;
  /** Session options for new snapshots. */
  minConfidence: number;
  maxQuestionsPerRegion: number;
  maxBitsPerRegion: number;
  /** Hold deferred/unstable answers for up to holdSeconds so the user can answer in the side panel. */
  holdDeferred: boolean;
  holdSeconds: number;
  /** How long an ask waits for a model that is still loading before returning model_loading. */
  askWaitSeconds: number;
  /** The masking policy for every snapshot (agent's and side panel's). */
  mask: MaskPolicy;
}

export const DEFAULT_MASK_POLICY: MaskPolicy = {
  untrusted: "auto",
  extraSelectors: [],
  trustedSelectors: [],
  minRegionChars: 1,
  untrustedTitle: false,
};

export const SELECTOR_LIMITS = { count: 32, length: 500 } as const;

export const DEFAULT_SETTINGS: ExtensionSettings = {
  model: "onnx-community/kev-0.6b-ONNX",
  remoteHost: "https://huggingface.co/",
  remotePathTemplate: "{model}/resolve/{revision}/",
  device: "auto",
  wasmThreads: 0,
  minConfidence: 0.6,
  maxQuestionsPerRegion: 8,
  maxBitsPerRegion: 32,
  holdDeferred: false,
  holdSeconds: 60,
  askWaitSeconds: 240,
  mask: DEFAULT_MASK_POLICY,
};

const clampNum = (x: unknown, lo: number, hi: number, dflt: number) =>
  typeof x === "number" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : dflt;

function selectorList(x: unknown): string[] {
  if (!Array.isArray(x)) return [];
  return x
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= SELECTOR_LIMITS.length)
    .slice(0, SELECTOR_LIMITS.count);
}

/** Merge a stored policy over the default, dropping anything malformed. */
export function normalizeMaskPolicy(raw: unknown): MaskPolicy {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_MASK_POLICY;
  return {
    untrusted: r.untrusted === "auto" || r.untrusted === "labeled" || r.untrusted === "all" ? r.untrusted : d.untrusted,
    extraSelectors: selectorList(r.extraSelectors),
    trustedSelectors: selectorList(r.trustedSelectors),
    minRegionChars: Math.round(clampNum(r.minRegionChars, 0, 100_000, d.minRegionChars)),
    untrustedTitle: typeof r.untrustedTitle === "boolean" ? r.untrustedTitle : d.untrustedTitle,
  };
}

/** Merge stored values over the defaults, dropping anything malformed. */
export function normalizeSettings(raw: unknown): ExtensionSettings {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;
  const s: ExtensionSettings = {
    model: typeof r.model === "string" && /^[\w.-]+\/[\w.-]+$/.test(r.model) ? r.model : d.model,
    remoteHost: typeof r.remoteHost === "string" && /^https?:\/\/\S+\/$/.test(r.remoteHost) ? r.remoteHost : d.remoteHost,
    remotePathTemplate:
      typeof r.remotePathTemplate === "string" && r.remotePathTemplate.includes("{model}") && r.remotePathTemplate.length < 200
        ? r.remotePathTemplate
        : d.remotePathTemplate,
    device: r.device === "webgpu" || r.device === "wasm" || r.device === "auto" ? r.device : d.device,
    wasmThreads: Math.round(clampNum(r.wasmThreads, 0, 16, d.wasmThreads)),
    minConfidence: clampNum(r.minConfidence, 0, 1, d.minConfidence),
    maxQuestionsPerRegion: Math.round(clampNum(r.maxQuestionsPerRegion, 1, 1000, d.maxQuestionsPerRegion)),
    maxBitsPerRegion: clampNum(r.maxBitsPerRegion, 1, 10_000, d.maxBitsPerRegion),
    holdDeferred: typeof r.holdDeferred === "boolean" ? r.holdDeferred : d.holdDeferred,
    holdSeconds: Math.round(clampNum(r.holdSeconds, 1, 600, d.holdSeconds)),
    askWaitSeconds: Math.round(clampNum(r.askWaitSeconds, 1, 280, d.askWaitSeconds)),
    mask: normalizeMaskPolicy(r.mask),
  };
  if (r.dtype === "q4" || r.dtype === "q4f16") s.dtype = r.dtype;
  return s;
}

/** Model files resolve to `${remoteHost}${remotePathTemplate}` filled in, e.g. huggingface.co/<model>/resolve/main/. */
export function modelBaseUrl(s: Pick<ExtensionSettings, "remoteHost" | "remotePathTemplate" | "model">, revision = "main"): string {
  return s.remoteHost + s.remotePathTemplate.replaceAll("{model}", s.model).replaceAll("{revision}", encodeURIComponent(revision));
}
