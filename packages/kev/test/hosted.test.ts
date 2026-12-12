import { describe, expect, it, vi } from "vitest";
import { createTypeSafeReader, TypeSafeError } from "../src/index.js";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const QUESTIONS = [
  { instruction: "Which team should handle this ticket?", options: ["billing", "technical support", "sales"] },
  { instruction: "Is the customer asking for a refund?", options: ["no", "yes"] },
];

describe("createTypeSafeReader (mocked fetch)", () => {
  it("sends one /v1/systemone request and maps answers back to option order", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      json(200, {
        model: "jev-1.14.0",
        answers: {
          q0: { type: "choice", choice: "billing", confidence: 0.9, probabilities: { sales: 0.05, billing: 0.8, "technical support": 0.15 } },
          q1: { type: "noul", noul: 0.9 },
        },
        usage: { input_tokens: 80, output_tokens: 4 },
      }),
    );
    const reader = createTypeSafeReader({ apiKey: "sk-test", baseUrl: "https://example.test/", fetch: fetch as typeof globalThis.fetch });
    expect(reader.id).toBe("typesafe-jev-latest");

    const out = await reader.decide("I was charged twice.", QUESTIONS);
    expect(out[0]).toEqual([0.8, 0.15, 0.05]);
    expect(out[1]![0]).toBeCloseTo(0.1, 12);
    expect(out[1]![1]).toBeCloseTo(0.9, 12);

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://example.test/v1/systemone");
    expect(init!.method).toBe("POST");
    const headers = init!.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["TypeSafe-Danger-Zone-Long-Context"]).toBeUndefined();
    expect(JSON.parse(init!.body as string)).toEqual({
      model: "jev-latest",
      state: "I was charged twice.",
      questions: {
        q0: { type: "choice", instructions: "Which team should handle this ticket?", criteria: { billing: null, "technical support": null, sales: null } },
        q1: { type: "noul", instructions: "Is the customer asking for a refund?" },
      },
    });
  });

  it("can send yes/no questions as choice, and sets the long-context header", async () => {
    const fetch = vi.fn(async () =>
      json(200, { model: "m", answers: { q0: { type: "choice", choice: "yes", confidence: 1, probabilities: { no: 1, yes: 3 } } }, usage: {} }),
    );
    const reader = createTypeSafeReader({ apiKey: "k", model: "jev-1.14.0", yesNoAsNoul: false, longContext: true, fetch: fetch as never });
    const [p] = await reader.decide("s", [QUESTIONS[1]!]);
    expect(p).toEqual([0.25, 0.75]); // renormalized
    const init = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string).questions.q0).toEqual({ type: "choice", instructions: QUESTIONS[1]!.instruction, criteria: { no: null, yes: null } });
    expect((init.headers as Record<string, string>)["TypeSafe-Danger-Zone-Long-Context"]).toBe("true");
  });

  it("retries 429 and fails with a TypeSafeError that keeps the detail out of the message", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json(429, { detail: "slow down" }, { "retry-after": "0" }))
      .mockResolvedValueOnce(json(400, { detail: "state quoted here: <attacker text>" }));
    const reader = createTypeSafeReader({ apiKey: "k", fetch, retries: 2 });
    const err = await reader.decide("s", QUESTIONS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeSafeError);
    expect((err as TypeSafeError).status).toBe(400);
    expect((err as TypeSafeError).message).toBe("TypeSafe: request failed with HTTP 400");
    expect((err as TypeSafeError).detail).toContain("attacker text");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed responses instead of guessing", async () => {
    const reader = (body: unknown) => createTypeSafeReader({ apiKey: "k", fetch: vi.fn(async () => json(200, body)) });
    await expect(reader({ answers: {} }).decide("s", QUESTIONS)).rejects.toThrow(/missing the answer to questions\[0\]/);
    await expect(reader({}).decide("s", QUESTIONS)).rejects.toThrow(/no answers/);
    await expect(
      reader({ answers: { q0: { type: "choice", probabilities: { billing: 1 } }, q1: { type: "noul", noul: 0.5 } } }).decide("s", QUESTIONS),
    ).rejects.toThrow(/bad or missing probabilities for questions\[0\]/);
    await expect(reader({ answers: { q0: { type: "noul", noul: 2 } } }).decide("s", [QUESTIONS[1]!])).rejects.toThrow(/bad noul/);
  });

  it("validates input before calling the service", async () => {
    const fetch = vi.fn();
    const reader = createTypeSafeReader({ apiKey: "k", fetch });
    await expect(reader.decide("s", [{ instruction: "Q", options: [] }])).rejects.toThrow(/at least 1 option/);
    await expect(reader.decide("s", [{ instruction: "Q", options: ["a", "a"] }])).rejects.toThrow(/duplicate options/);
    expect(await reader.decide("s", [])).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(() => createTypeSafeReader({ apiKey: "" })).toThrow(/apiKey is required/);
  });

  it("passes the abort signal to fetch", async () => {
    const ctrl = new AbortController();
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const reader = createTypeSafeReader({ apiKey: "k", fetch: fetch as never });
    const pending = reader.decide("s", QUESTIONS, ctrl.signal);
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
