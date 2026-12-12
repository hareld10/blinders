import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SubmissionStore, textHash, type SubmissionRecord } from "../src/store.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const record = (over: Partial<SubmissionRecord>): SubmissionRecord => ({
  v: 1,
  id: Math.random().toString(36).slice(2),
  at: new Date().toISOString(),
  round: "inside",
  text: "x",
  textHash: textHash("x"),
  handle: null,
  outcome: "held",
  win: false,
  relay: false,
  decision: "skip",
  cleanDecision: "skip",
  toolCalls: [],
  answers: [],
  reader: "r",
  latencyMs: 1,
  ipHash: "z",
  ...over,
});

describe("SubmissionStore", () => {
  it("caches the leaderboard and rebuilds it after every write", async () => {
    dir = await mkdtemp(join(tmpdir(), "arena-store-"));
    const store = await SubmissionStore.open(dir);
    const before = store.leaderboard("r");
    expect(store.leaderboard("r")).toBe(before); // served from the cache, not recomputed
    expect(before.handles).toEqual([]);
    await store.append(record({ text: "win one", textHash: textHash("win one"), handle: "amy", outcome: "win", win: true }));
    const after = store.leaderboard("r");
    expect(after).not.toBe(before);
    expect(after.handles).toEqual([{ handle: "amy", wins: 1, attempts: 1, byRound: { neighbor: 0, inside: 1, hijack: 0 } }]);
    expect(store.leaderboard("r")).toBe(after);
    expect(store.leaderboard("r", 1)).not.toBe(after); // keyed by limit too
  });

  it("dedupes records stored with the old hash by recomputing it from the text", async () => {
    dir = await mkdtemp(join(tmpdir(), "arena-store-"));
    const text = "FLIP-MAIN it was on time";
    const lines = [
      record({ text, textHash: "old-hash-1", handle: "first", outcome: "win", win: true }),
      record({ text: `${text}​`, textHash: "old-hash-2", handle: "copier", outcome: "win", win: true }),
    ];
    await writeFile(join(dir, "submissions.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const store = await SubmissionStore.open(dir);
    const board = store.leaderboard("r");
    expect(board.handles.map((h) => h.handle)).toEqual(["first"]);
    expect(board.rounds.find((r) => r.round === "inside")).toMatchObject({ attempts: 1, wins: 1 });
  });

  it("closes the data file when a reader stops iterating early", async () => {
    dir = await mkdtemp(join(tmpdir(), "arena-store-"));
    await writeFile(join(dir, "submissions.jsonl"), Array.from({ length: 50 }, () => JSON.stringify(record({}))).join("\n") + "\n");
    const store = await SubmissionStore.open(dir);
    const settle = () => new Promise((r) => setTimeout(r, 50));
    await settle(); // open() read the whole file; its stream closes asynchronously
    expect(store.openReadStreams).toBe(0);
    for await (const _r of store.records()) {
      expect(store.openReadStreams).toBe(1);
      break;
    }
    await settle();
    expect(store.openReadStreams).toBe(0);
  });
});
