/**
 * Loads the Kev reader inside the offscreen document.
 *
 * Manifest V3 forbids remote code, so onnxruntime-web's WebAssembly runtimes ship inside the
 * extension (build/ort/, see ort-files.ts) and Transformers.js is pointed at them. Model weights
 * are data: they are fetched from env.remoteHost (huggingface.co by default, configurable) and
 * kept in the extension origin's Cache Storage ("transformers-cache"), so they download once.
 * ONNX graph files are patched on download (patch-model.ts) so the WebAssembly CPU kernels apply.
 */
import { env } from "@huggingface/transformers";
import { createKevReader } from "@blinders/kev";
import type { ExtensionSettings } from "../shared/settings.js";
import type { LoadedReader } from "./host.js";
import { ORT_RUNTIMES } from "./ort-files.js";

export { ORT_RUNTIMES };

export interface BackendChoice {
  device: "webgpu" | "wasm";
  dtype: "q4" | "q4f16";
  reason?: string;
}

interface GpuLike {
  requestAdapter(): Promise<{ features: { has(f: string): boolean } } | null>;
}

/** WebGPU with q4f16 when an adapter with shader-f16 exists; WebGPU with q4 without f16; else wasm with q4. */
export async function pickBackend(settings: Pick<ExtensionSettings, "device" | "dtype">, gpu: GpuLike | undefined, forceWasm?: string): Promise<BackendChoice> {
  if (forceWasm) return { device: "wasm", dtype: "q4", reason: forceWasm };
  if (settings.device === "wasm") return { device: "wasm", dtype: "q4" };
  if (!gpu) return { device: "wasm", dtype: "q4", reason: "WebGPU is not available in this browser" };
  let adapter: Awaited<ReturnType<GpuLike["requestAdapter"]>> = null;
  try {
    adapter = await gpu.requestAdapter();
  } catch {
    adapter = null;
  }
  if (!adapter) return { device: "wasm", dtype: "q4", reason: "no WebGPU adapter" };
  const f16 = adapter.features.has("shader-f16");
  return { device: "webgpu", dtype: settings.dtype ?? (f16 ? "q4f16" : "q4") };
}

/** Thrown when WebGPU failed after onnxruntime initialized: the document must reload to switch runtimes. */
export class WebGpuFailed extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "WebGpuFailed";
  }
}

const defaultFetch = globalThis.fetch.bind(globalThis);

export function configureTransformers(settings: ExtensionSettings, wasmPaths: { mjs: string; wasm: string }, device: "webgpu" | "wasm"): number | undefined {
  env.remoteHost = settings.remoteHost;
  env.remotePathTemplate = settings.remotePathTemplate;
  env.allowRemoteModels = true;
  env.allowLocalModels = false;
  env.useBrowserCache = true;
  // The runtime files are inside the extension; the Cache API cannot store chrome-extension:// URLs.
  env.useWasmCache = false;
  // ONNX graph files are patched on download by @blinders/kev (patchGraphForWasm, on by default in browsers).
  env.fetch = defaultFetch;
  const wasm = (env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } }).wasm;
  if (!wasm) return undefined;
  wasm.wasmPaths = wasmPaths;
  if (settings.wasmThreads > 0) wasm.numThreads = settings.wasmThreads;
  else if (!globalThis.crossOriginIsolated) wasm.numThreads = 1;
  if (device === "webgpu") return undefined;
  return wasm.numThreads ?? (globalThis.crossOriginIsolated ? Math.min(4, Math.ceil((navigator.hardwareConcurrency || 1) / 2)) : 1);
}

export async function loadKevInOffscreen(
  settings: ExtensionSettings,
  onProgress: (p: unknown) => void,
  getURL: (path: string) => string,
  forceWasm?: string,
): Promise<LoadedReader> {
  const choice = await pickBackend(settings, (navigator as Navigator & { gpu?: GpuLike }).gpu, forceWasm);
  const runtime = ORT_RUNTIMES[choice.device];
  const wasmPaths = { mjs: getURL(runtime.mjs), wasm: getURL(runtime.wasm) };
  const threads = configureTransformers(settings, wasmPaths, choice.device);
  try {
    const reader = await createKevReader({ model: settings.model, device: choice.device, dtype: choice.dtype, wasmPaths, allowRemoteModels: true, onProgress });
    return {
      reader,
      device: choice.device,
      dtype: reader.info?.dtype ?? choice.dtype,
      ...(choice.reason ? { fallbackReason: choice.reason } : {}),
      ...(threads !== undefined ? { threads } : {}),
    };
  } catch (err) {
    // An explicit "webgpu" setting means no fallback; "auto" falls back to WebAssembly.
    if (choice.device === "webgpu" && settings.device !== "webgpu") {
      throw new WebGpuFailed(`WebGPU load failed (${err instanceof Error ? err.message : String(err)}); using WebAssembly`);
    }
    throw err;
  }
}
