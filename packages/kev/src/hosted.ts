/**
 * Hosted reader on TypeSafe's System One API (POST /v1/systemone, models such as Jev).
 *
 * Contract (https://api.typesafe.ai/openapi.json): the request carries `model`, `state` and named
 * `questions`; a choice question has `criteria` keyed by option name and its answer carries
 * `probabilities` keyed by the same names; a noul (yes/no) answer carries `noul` = p(yes).
 * Tested only against a mocked fetch.
 */
import type { ChoiceQuestion, Reader } from "blinders";
import { validateKevInput } from "./pack.js";

export interface TypeSafeReaderOptions {
  apiKey: string;
  /** Default "https://api.typesafe.ai". */
  baseUrl?: string;
  /** Default "jev-latest". */
  model?: string;
  /** Send questions whose options are exactly ["no", "yes"] as noul questions. Default true. */
  yesNoAsNoul?: boolean;
  /** Sends `TypeSafe-Danger-Zone-Long-Context: true` (raises context limits). Default false. */
  longContext?: boolean;
  /** Retries on 429 and 5xx, with exponential backoff (honors Retry-After). Default 2. */
  retries?: number;
  /** Per-request timeout. Default 30000 ms. */
  timeoutMs?: number;
  /** Custom fetch (tests, proxies). Default globalThis.fetch. */
  fetch?: typeof fetch;
}

/** HTTP or protocol failure. `detail` holds the service's explanation; it may quote request text, so it is not in `message`. */
export class TypeSafeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "TypeSafeError";
  }
}

type ApiQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, null> }
  | { type: "noul"; instructions: string };

interface ApiAnswer {
  type?: string;
  noul?: number;
  probabilities?: Record<string, number>;
}

export function createTypeSafeReader(options: TypeSafeReaderOptions): Reader & { dispose(): Promise<void> } {
  if (!options || typeof options.apiKey !== "string" || options.apiKey === "") {
    throw new TypeError("TypeSafe: apiKey is required");
  }
  const baseUrl = (options.baseUrl ?? "https://api.typesafe.ai").replace(/\/+$/, "");
  const model = options.model ?? "jev-latest";
  const yesNoAsNoul = options.yesNoAsNoul ?? true;
  const retries = options.retries ?? 2;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const isNoul = (q: ChoiceQuestion) =>
    yesNoAsNoul && q.options.length === 2 && q.options[0] === "no" && q.options[1] === "yes";

  const post = async (body: unknown, signal?: AbortSignal): Promise<unknown> => {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await doFetch(`${baseUrl}/v1/systemone`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
          ...(options.longContext ? { "TypeSafe-Danger-Zone-Long-Context": "true" } : {}),
        },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (res.ok) return res.json();
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < retries) {
        await res.body?.cancel().catch(() => undefined);
        const after = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 500 * 2 ** attempt, signal);
        continue;
      }
      let detail: unknown;
      try {
        detail = ((await res.json()) as { detail?: unknown }).detail;
      } catch {
        detail = undefined;
      }
      throw new TypeSafeError(`TypeSafe: request failed with HTTP ${res.status}`, res.status, detail);
    }
  };

  return {
    id: `typesafe-${model}`,
    async decide(state, questions, signal) {
      validateKevInput(state, questions, 255, "TypeSafe");
      if (questions.length === 0) return [];
      const apiQuestions: Record<string, ApiQuestion> = {};
      questions.forEach((q, i) => {
        if (new Set(q.options).size !== q.options.length) {
          throw new RangeError(`TypeSafe: questions[${i}] has duplicate options; option names must be unique`);
        }
        apiQuestions[`q${i}`] = isNoul(q)
          ? { type: "noul", instructions: q.instruction }
          : { type: "choice", instructions: q.instruction, criteria: Object.fromEntries(q.options.map((o) => [o, null])) };
      });
      const json = (await post({ model, state, questions: apiQuestions }, signal)) as { answers?: Record<string, ApiAnswer> };
      const answers = json?.answers;
      if (!answers || typeof answers !== "object") throw new TypeSafeError("TypeSafe: response has no answers");
      return questions.map((q, i) => {
        const a = Object.hasOwn(answers, `q${i}`) ? answers[`q${i}`] : undefined;
        if (!a) throw new TypeSafeError(`TypeSafe: response is missing the answer to questions[${i}]`);
        if (isNoul(q)) {
          if (typeof a.noul !== "number" || !(a.noul >= 0 && a.noul <= 1)) {
            throw new TypeSafeError(`TypeSafe: bad noul answer for questions[${i}]`);
          }
          return [1 - a.noul, a.noul];
        }
        const probs = a.probabilities;
        const raw = q.options.map((o) => (probs && Object.hasOwn(probs, o) ? probs[o] : undefined));
        if (!raw.every((p): p is number => typeof p === "number" && p >= 0 && Number.isFinite(p))) {
          throw new TypeSafeError(`TypeSafe: bad or missing probabilities for questions[${i}]`);
        }
        const sum = raw.reduce((s, p) => s + p, 0);
        if (!(sum > 0)) throw new TypeSafeError(`TypeSafe: probabilities for questions[${i}] sum to 0`);
        return raw.map((p) => p / sum);
      });
    },
    async dispose() {},
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
