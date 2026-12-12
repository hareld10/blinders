/**
 * KevReader: a Blinders Reader on the Kev decision model, through Transformers.js.
 * Runs in Node (onnxruntime-node, cpu) and in browsers (onnxruntime-web, webgpu or wasm).
 *
 * Transformers.js is imported lazily inside createKevReader, so importing this package (for the
 * packing helpers or the hosted reader) does not load onnxruntime.
 */
import type { ChoiceQuestion, Reader } from "blinders";
import {
  DEFAULT_KEV_DELIMITER_IDS,
  KEV_LIMITS,
  packKevSequence,
  readKevDistributions,
  validateKevInput,
  type KevDelimiterIds,
  type KevPackResult,
  type KevPass,
} from "./pack.js";

import { patchingFetch } from "./wasm-patch.js";

export type KevDevice = "auto" | "cpu" | "wasm" | "webgpu";
export type KevDtype = "q4" | "q4f16";

export interface KevReaderOptions {
  /** Hub id or local folder name under localModelPath. Default "onnx-community/kev-0.6b-ONNX". */
  model?: string;
  /** Default q4 on cpu/wasm, q4f16 on webgpu. */
  dtype?: KevDtype;
  /** "auto" (default): webgpu when navigator.gpu exists (falling back to wasm + q4), cpu in Node, else wasm. */
  device?: KevDevice;
  /** Folder (Node) or URL prefix (browser) holding `<model>/...`; sets env.localModelPath and allows local models. */
  localModelPath?: string;
  /** Sets env.allowRemoteModels when given. Transformers.js default: true. */
  allowRemoteModels?: boolean;
  /** State tokens kept per call (from the start). Default 2048; Kev was trained at 384; hard limit 8192. */
  maxStateTokens?: number;
  /** Max tokens per forward pass; more questions are split across passes. Default and hard limit 8192. */
  maxSequenceTokens?: number;
  /**
   * Pad (masked) between packed questions so each starts at the offset, modulo this, it has when asked
   * alone. Makes packed answers identical to single-question answers under the quantized kernels. 1 disables. Default 32.
   */
  branchAlign?: number;
  /** Where onnxruntime-web finds its .wasm/.mjs files (env.backends.onnx.wasm.wasmPaths), e.g. in an extension. */
  wasmPaths?: string | { wasm?: string; mjs?: string };
  /** Transformers.js progress events while downloading/loading. */
  onProgress?: (p: unknown) => void;
  /** Model host and path template (env.remoteHost / env.remotePathTemplate), e.g. a mirror or a local test server. */
  remoteHost?: string;
  remotePathTemplate?: string;
  /**
   * Patch ONNX graph files as they download so onnxruntime-web's WebAssembly backend can run the q4
   * graph (it lacks GatherBlockQuantized with int64 indices; see wasm-patch.ts). The patch is exact.
   * Default: true in browsers, false in Node (onnxruntime-node loads local files and needs no patch).
   */
  patchGraphForWasm?: boolean;
}

export interface KevReaderInfo {
  model: string;
  dtype: KevDtype;
  /** The device actually in use (after any fallback). */
  device: Exclude<KevDevice, "auto">;
  /** Wall time to load tokenizer and model, in ms. */
  loadMs: number;
  maxStateTokens: number;
  maxSequenceTokens: number;
  branchAlign: number;
  delimiterIds: KevDelimiterIds;
  /** Set when "auto" tried webgpu and fell back to wasm. */
  fallbackReason?: string;
}

export interface KevReader extends Reader {
  readonly info: KevReaderInfo;
  /** The exact packed passes decide() would run for these inputs (for inspection and tests). */
  pack(state: string, questions: ChoiceQuestion[]): KevPackResult;
  decide(state: string, questions: ChoiceQuestion[], signal?: AbortSignal): Promise<number[][]>;
  dispose(): Promise<void>;
}

export const DEFAULT_KEV_MODEL = "onnx-community/kev-0.6b-ONNX";

interface KevConfigSection {
  delimiter_ids?: Partial<KevDelimiterIds>;
  max_state_tokens?: number;
  max_branch_tokens?: number;
  max_options?: number;
}

/** Pick a concrete device. Pure: pass a fake global object to test. */
export function resolveKevDevice(device: KevDevice = "auto", g: unknown = globalThis): Exclude<KevDevice, "auto"> {
  if (device !== "auto") return device;
  const scope = g as { navigator?: { gpu?: unknown }; process?: { versions?: { node?: unknown } } };
  if (scope.navigator?.gpu) return "webgpu";
  if (typeof scope.process?.versions?.node === "string") return "cpu";
  return "wasm";
}

/** "onnx-community/kev-0.6b-ONNX" + "q4" -> "kev-0.6b-q4". */
export function kevReaderId(model: string, dtype: KevDtype): string {
  const name = (model.split(/[\\/]/).filter(Boolean).pop() ?? model).replace(/[-_]onnx$/i, "").toLowerCase();
  return `${name}-${dtype}`;
}

export async function createKevReader(options: KevReaderOptions = {}): Promise<KevReader> {
  const modelId = options.model ?? DEFAULT_KEV_MODEL;
  const requested = options.device ?? "auto";
  const firstDevice = resolveKevDevice(requested);
  // Check options before spending a model load on them; re-checked against the model's config after loading.
  limit(options.maxSequenceTokens ?? KEV_LIMITS.maxSequenceTokens, KEV_LIMITS.maxSequenceTokens, "maxSequenceTokens");
  limit(options.maxStateTokens ?? KEV_LIMITS.defaultMaxStateTokens, KEV_LIMITS.maxSequenceTokens, "maxStateTokens");
  limit(options.branchAlign ?? KEV_LIMITS.defaultBranchAlign, 1024, "branchAlign");

  const tf = await import("@huggingface/transformers");
  if (options.localModelPath !== undefined) {
    tf.env.localModelPath = options.localModelPath;
    tf.env.allowLocalModels = true;
  }
  if (options.allowRemoteModels !== undefined) tf.env.allowRemoteModels = options.allowRemoteModels;
  if (options.remoteHost !== undefined) tf.env.remoteHost = options.remoteHost;
  if (options.remotePathTemplate !== undefined) tf.env.remotePathTemplate = options.remotePathTemplate;
  const isNode = typeof process !== "undefined" && typeof process.versions?.node === "string";
  if (options.patchGraphForWasm ?? !isNode) {
    const envWithFetch = tf.env as unknown as { fetch?: typeof fetch };
    const base = envWithFetch.fetch ?? globalThis.fetch.bind(globalThis);
    if (!(base as { __blindersPatched?: boolean }).__blindersPatched) {
      const patched = Object.assign(patchingFetch(base), { __blindersPatched: true });
      envWithFetch.fetch = patched;
    }
  }
  if (options.wasmPaths !== undefined) {
    const onnx = tf.env.backends.onnx as { wasm?: { wasmPaths?: unknown } };
    if (onnx.wasm) onnx.wasm.wasmPaths = options.wasmPaths;
  }
  const progress_callback = options.onProgress ? (p: unknown) => options.onProgress?.(p) : undefined;

  const t0 = now();
  const tokenizerPromise = tf.AutoTokenizer.from_pretrained(modelId, { progress_callback });
  tokenizerPromise.catch(() => undefined); // observed below; avoids an unhandled rejection if the model load fails first
  const loadModel = (device: Exclude<KevDevice, "auto">, dtype: KevDtype) =>
    tf.PreTrainedModel.from_pretrained(modelId, { device, dtype, progress_callback });

  let device = firstDevice;
  let dtype: KevDtype = options.dtype ?? (device === "webgpu" ? "q4f16" : "q4");
  let fallbackReason: string | undefined;
  let model: Awaited<ReturnType<typeof loadModel>>;
  try {
    model = await loadModel(device, dtype);
  } catch (err) {
    if (!(requested === "auto" && device === "webgpu")) throw err;
    fallbackReason = `webgpu load failed: ${err instanceof Error ? err.message : String(err)}`;
    device = "wasm";
    dtype = "q4";
    model = await loadModel(device, dtype);
  }
  let tokenizer: Awaited<typeof tokenizerPromise>;
  try {
    tokenizer = await tokenizerPromise;
  } catch (err) {
    await model.dispose().catch(() => undefined);
    throw err;
  }
  const loadMs = now() - t0;

  const config = model.config as unknown as { kev?: KevConfigSection; pad_token_id?: unknown };
  const kev: KevConfigSection = config.kev ?? {};
  const padTokenId = Number.isInteger(config.pad_token_id) ? (config.pad_token_id as number) : KEV_LIMITS.padTokenId;
  const delimiterIds: KevDelimiterIds = { ...DEFAULT_KEV_DELIMITER_IDS };
  for (const key of Object.keys(delimiterIds) as (keyof KevDelimiterIds)[]) {
    const id = kev.delimiter_ids?.[key];
    if (Number.isInteger(id)) delimiterIds[key] = id as number;
  }
  const hardSeq = kev.max_branch_tokens ?? KEV_LIMITS.maxSequenceTokens;
  const hardState = kev.max_state_tokens ?? KEV_LIMITS.maxSequenceTokens;
  const maxOptions = kev.max_options ?? KEV_LIMITS.maxOptions;
  const maxSequenceTokens = limit(options.maxSequenceTokens ?? hardSeq, hardSeq, "maxSequenceTokens");
  const maxStateTokens = limit(options.maxStateTokens ?? KEV_LIMITS.defaultMaxStateTokens, hardState, "maxStateTokens");
  const branchAlign = limit(options.branchAlign ?? KEV_LIMITS.defaultBranchAlign, 1024, "branchAlign");

  const encode = (text: string): number[] => tokenizer.encode(text, { add_special_tokens: false });
  const pack = (state: string, questions: ChoiceQuestion[]): KevPackResult =>
    packKevSequence(encode, state, questions, {
      delimiters: delimiterIds,
      maxStateTokens,
      maxSequenceTokens,
      maxOptions,
      branchAlign,
      padTokenId,
    });

  // One forward pass at a time, across all decide() calls on this reader.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job);
    tail = run.catch(() => undefined);
    return run;
  };
  let disposed = false;
  const assertOpen = () => {
    if (disposed) throw new Error("Kev: reader has been disposed");
  };

  const forward = async (pass: KevPass): Promise<Float32Array> => {
    const n = pass.inputIds.length;
    const input_ids = new tf.Tensor("int64", BigInt64Array.from(pass.inputIds, (x) => BigInt(x)), [1, n]);
    const attention_mask = new tf.Tensor("int64", BigInt64Array.from(pass.attentionMask, (x) => BigInt(x)), [1, n]);
    const out = (await model.forward({ input_ids, attention_mask })) as { logits: InstanceType<typeof tf.Tensor> };
    const logits = out.logits.type === "float32" ? out.logits : out.logits.to("float32");
    const data = Float32Array.from(logits.data as Float32Array);
    for (const t of new Set([logits, out.logits, input_ids, attention_mask])) t.dispose?.();
    return data;
  };

  const reader: KevReader = {
    id: kevReaderId(modelId, dtype),
    info: { model: modelId, dtype, device, loadMs, maxStateTokens, maxSequenceTokens, branchAlign, delimiterIds, ...(fallbackReason ? { fallbackReason } : {}) },
    pack,
    async decide(state, questions, signal) {
      assertOpen();
      signal?.throwIfAborted();
      validateKevInput(state, questions, maxOptions);
      const result: number[][] = new Array(questions.length);
      if (questions.length === 0) return result;
      const { passes } = pack(state, questions);
      for (const pass of passes) {
        const logits = await enqueue(async () => {
          signal?.throwIfAborted();
          assertOpen();
          return forward(pass);
        });
        readKevDistributions(pass, logits).forEach((p, k) => {
          result[pass.questionIndices[k] as number] = p;
        });
        signal?.throwIfAborted();
      }
      return result;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await enqueue(async () => {
        await model.dispose();
      });
    },
  };
  return reader;
}

function limit(n: number, hard: number, name: string): number {
  if (!Number.isInteger(n) || n < 1 || n > hard) {
    throw new RangeError(`Kev: ${name} must be an integer from 1 to ${hard}, got ${n}`);
  }
  return n;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
