/**
 * A deterministic Reader for tests and demos. It never reads anything for real.
 *
 *   createMockReader()                       // uniform-ish, deterministic in (state, question)
 *   createMockReader((state, q) => q.options.map((o) => (state.includes(o) ? 1 : 0.1)))
 */
import type { ChoiceQuestion, Reader } from "../types.js";
import { hashText } from "../session/hash.js";

export type MockReaderFn = (state: string, question: ChoiceQuestion) => number[] | Promise<number[]>;

export interface MockReader extends Reader {
  /** Every decide() call, in order (trusted side: contains the state). */
  readonly calls: Array<{ state: string; questions: ChoiceQuestion[] }>;
}

/** Weights in [1, 2) from a hash of (state, instruction, option, position): close to uniform, never equal. */
function uniformish(state: string, q: ChoiceQuestion): number[] {
  const stateHash = hashText(state);
  return q.options.map((o, i) => {
    const h = hashText(`${stateHash}\u0000${q.instruction}\u0000${i}\u0000${o}`);
    return 1 + parseInt(h.slice(0, 8), 16) / 0x100000000;
  });
}

function normalize(raw: unknown, size: number): number[] {
  if (!Array.isArray(raw) || raw.length !== size) {
    throw new Error(`mock reader: the function returned a list of the wrong length (expected ${size}).`);
  }
  const xs = raw.map((x) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0));
  const sum = xs.reduce((a, b) => a + b, 0);
  if (sum <= 0) return xs.map(() => 1 / size);
  return xs.map((x) => x / sum);
}

export function createMockReader(fn?: MockReaderFn): MockReader {
  const calls: Array<{ state: string; questions: ChoiceQuestion[] }> = [];
  return {
    id: "mock",
    calls,
    async decide(state: string, questions: ChoiceQuestion[]): Promise<number[][]> {
      calls.push({ state, questions: questions.map((q) => ({ instruction: q.instruction, options: [...q.options] })) });
      const out: number[][] = [];
      for (const q of questions) out.push(normalize(fn ? await fn(state, q) : uniformish(state, q), q.options.length));
      return out;
    },
  };
}
