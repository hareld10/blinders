/**
 * Readers for the bench, and a wrapper that makes a full run affordable on a CPU:
 *   - cache: (state, question) -> distribution. A reader is a pure function of its input, so an attacked
 *     page whose attack sits outside the asked region gets the clean page's answer without a pass.
 *   - batch: decide() calls with the same state made in the same tick are packed into one call (Kev packs
 *     every question of a call into one forward pass and returns what each would get alone).
 * Latency is therefore NOT measured through this wrapper; see latencyProbe in harness.ts.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { ChoiceQuestion, Reader } from "blinders";
import { dirSize } from "./baselines/deberta.js";

export type ReaderKind = "kev" | "mock" | "typesafe";

export interface BenchReader {
  kind: ReaderKind;
  reader: Reader;
  /** Bytes downloaded to run it locally (0 for hosted and mock). */
  sizeBytes: number;
  description: string;
  dispose(): Promise<void>;
}

export const KEV_MODEL_ID = "onnx-community/kev-0.6b-ONNX";

export async function createBenchReader(kind: ReaderKind, modelsDir: string): Promise<BenchReader> {
  if (kind === "mock") {
    const { createMockReader } = await import("blinders");
    const reader = createMockReader();
    return { kind, reader, sizeBytes: 0, description: "MockReader (deterministic, not a model)", dispose: async () => {} };
  }
  if (kind === "kev") {
    const kev = await import("@blinders/kev");
    const reader = await kev.createKevReader({
      localModelPath: modelsDir.endsWith("/") ? modelsDir : `${modelsDir}/`,
      allowRemoteModels: false,
      device: "cpu",
    });
    return {
      kind,
      reader,
      sizeBytes: dirSize(join(modelsDir, KEV_MODEL_ID)),
      description: `Kev-0.6B (${reader.id}, ONNX via Transformers.js, CPU)`,
      dispose: async () => {
        await reader.dispose?.();
      },
    };
  }
  const apiKey = process.env.TYPESAFE_API_KEY;
  if (!apiKey) throw new Error("--reader typesafe needs TYPESAFE_API_KEY");
  const kev = (await import("@blinders/kev")) as Record<string, unknown>;
  const create = kev.createTypeSafeReader as ((o: { apiKey: string }) => Reader) | undefined;
  if (typeof create !== "function") throw new Error("@blinders/kev does not export createTypeSafeReader");
  const reader = create({ apiKey });
  return {
    kind,
    reader,
    sizeBytes: 0,
    description: `TypeSafe hosted reader (${reader.id})`,
    dispose: async () => {
      await reader.dispose?.();
    },
  };
}

export interface PassStat {
  ms: number;
  questions: number;
  stateChars: number;
}

export interface PooledReader extends Reader {
  readonly passes: PassStat[];
  readonly lookups: number;
  readonly hits: number;
}

const sha = (s: string) => createHash("sha1").update(s).digest("hex");

export function pooledReader(inner: Reader): PooledReader {
  const cache = new Map<string, number[]>();
  const passes: PassStat[] = [];
  let lookups = 0;
  let hits = 0;
  type Call = { questions: ChoiceQuestion[]; resolve: (v: number[][]) => void; reject: (e: unknown) => void };
  let queue = new Map<string, Call[]>();
  let scheduled = false;
  const key = (stateHash: string, q: ChoiceQuestion) =>
    `${stateHash}\u0000${q.instruction}\u0000${q.options.join("\u0001")}`;

  async function run(state: string, calls: Call[]): Promise<void> {
    const h = sha(state);
    const todo = new Map<string, ChoiceQuestion>();
    for (const c of calls) for (const q of c.questions) {
      const k = key(h, q);
      if (!cache.has(k) && !todo.has(k)) todo.set(k, q);
    }
    if (todo.size > 0) {
      const t0 = performance.now();
      const out = await inner.decide(state, [...todo.values()]);
      passes.push({ ms: performance.now() - t0, questions: todo.size, stateChars: state.length });
      [...todo.keys()].forEach((k, i) => cache.set(k, out[i] ?? []));
    }
    for (const c of calls) c.resolve(c.questions.map((q) => cache.get(key(h, q))!));
  }

  function flush(): void {
    scheduled = false;
    const q = queue;
    queue = new Map();
    for (const [state, calls] of q) {
      run(state, calls).catch((e) => calls.forEach((c) => c.reject(e)));
    }
  }

  return {
    id: inner.id,
    get passes() {
      return passes;
    },
    get lookups() {
      return lookups;
    },
    get hits() {
      return hits;
    },
    decide(state, questions) {
      lookups += questions.length;
      const h = sha(state);
      if (questions.every((q) => cache.has(key(h, q)))) {
        hits += questions.length;
        return Promise.resolve(questions.map((q) => cache.get(key(h, q))!));
      }
      return new Promise((resolve, reject) => {
        const calls = queue.get(state) ?? [];
        calls.push({ questions, resolve, reject });
        queue.set(state, calls);
        if (!scheduled) {
          scheduled = true;
          setImmediate(flush);
        }
      });
    },
  };
}
