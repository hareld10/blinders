/**
 * The reader behind blinders_ask. Kev is loaded lazily on the first question, so starting the
 * server, navigating and taking snapshots never load the model runtime.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockReader, type ChoiceQuestion, type Reader } from "blinders";

export type ReaderKind = "kev" | "mock";

export const KEV_MODEL_ID = "onnx-community/kev-0.6b-ONNX";

export interface ReaderInfo {
  kind: ReaderKind;
  /** Folder holding onnx-community/kev-0.6b-ONNX, or undefined for a Hugging Face download. */
  modelPath?: string;
  remote: boolean;
}

export interface LazyReader extends Reader {
  readonly loaded: boolean;
}

/** Wrap a loader so the reader is created on the first decide() call. A failed load is retried next time. */
export function createLazyReader(
  load: () => Promise<Reader>,
  pendingId: string,
  onError?: (error: unknown) => void,
): LazyReader {
  let real: Reader | undefined;
  let loading: Promise<Reader> | undefined;
  return {
    get id() {
      return real?.id ?? pendingId;
    },
    get loaded() {
      return real !== undefined;
    },
    async decide(state: string, questions: ChoiceQuestion[], signal?: AbortSignal) {
      if (!real) {
        loading ??= load();
        try {
          real = await loading;
        } catch (error) {
          loading = undefined;
          onError?.(error);
          throw error;
        }
      }
      return real.decide(state, questions, signal);
    },
    async dispose() {
      const r = real;
      real = undefined;
      loading = undefined;
      await r?.dispose?.();
    },
  };
}

/**
 * Default model folder: the nearest `.models` directory (walking up from the working directory and
 * from this package) that holds the Kev ONNX build. Undefined means "download from Hugging Face".
 */
export function findModelDir(start: string[] = defaultStarts()): string | undefined {
  for (const from of start) {
    let dir = resolve(from);
    for (;;) {
      const candidate = join(dir, ".models");
      if (existsSync(join(candidate, KEV_MODEL_ID, "config.json"))) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

function defaultStarts(): string[] {
  return [process.cwd(), dirname(fileURLToPath(import.meta.url))];
}

export function describeReader(kind: ReaderKind, modelPath?: string): ReaderInfo {
  if (kind === "mock") return { kind, remote: false };
  const dir = modelPath ? resolve(modelPath) : findModelDir();
  return dir ? { kind, modelPath: dir, remote: false } : { kind, remote: true };
}

export function createReader(
  info: ReaderInfo,
  onLoad?: (event: Record<string, unknown>) => void,
  onError?: (error: unknown) => void,
): LazyReader {
  if (info.kind === "mock") {
    const mock = createMockReader();
    const reader: LazyReader = { id: mock.id, loaded: true, decide: (s, q, signal) => mock.decide(s, q, signal) };
    return reader;
  }
  return createLazyReader(async () => {
    const started = Date.now();
    const { createKevReader } = await import("@blinders/kev");
    const reader = await createKevReader({
      ...(info.modelPath ? { localModelPath: info.modelPath.endsWith("/") ? info.modelPath : info.modelPath + "/" } : {}),
      allowRemoteModels: info.remote,
    });
    onLoad?.({ reader: reader.id, ms: Date.now() - started, modelPath: info.modelPath ?? "huggingface", info: reader.info });
    return reader;
  }, "kev-0.6b (loads on first question)", onError);
}
