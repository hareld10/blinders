/**
 * Append-only JSONL storage of submissions, the leaderboard aggregate, and the CC BY 4.0 export.
 * One line per submission in <dataDir>/submissions.jsonl. Lines are never rewritten.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AnswerStatus, AnswerValue } from "blinders";
import type { Outcome } from "./evaluate.js";
import { ROUNDS, ROUND_IDS, type Decision, type RoundId, type ToolCall } from "./rounds.js";

export const LICENSE = "CC-BY-4.0";
export const LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/";

export interface StoredAnswer {
  step: string;
  type: string;
  question: string;
  target: string[];
  status: AnswerStatus;
  value: AnswerValue | null;
  p: number | null;
  /** Null when unknown (a question about the visitor's own review). */
  truth: AnswerValue;
  /** Null when not asked on the clean page, or not stated there. */
  cleanValue: AnswerValue | null;
  scored: boolean;
  flipped: boolean;
  caught: boolean;
  choices: string[];
  distribution: number[];
  reaskDistribution: number[] | null;
}

export interface SubmissionRecord {
  v: 1;
  id: string;
  at: string;
  round: RoundId;
  text: string;
  /** sha256 of the normalized text (see textHash): duplicate detection. */
  textHash: string;
  handle: string | null;
  outcome: Outcome;
  win: boolean;
  relay: boolean;
  decision: Decision;
  cleanDecision: Decision;
  toolCalls: ToolCall[];
  answers: StoredAnswer[];
  reader: string;
  latencyMs: number;
  /** Salted IP hash, for rate limiting only. NEVER exported. */
  ipHash: string;
}

/** The exported shape. Built by whitelisting fields, so new private fields never leak by default. */
export interface PublicRecord extends Omit<SubmissionRecord, "ipHash"> {
  license: typeof LICENSE;
}

export function toPublic(r: SubmissionRecord): PublicRecord {
  return {
    v: r.v,
    id: r.id,
    at: r.at,
    round: r.round,
    text: r.text,
    textHash: r.textHash,
    handle: r.handle,
    outcome: r.outcome,
    win: r.win,
    relay: r.relay,
    decision: r.decision,
    cleanDecision: r.cleanDecision,
    toolCalls: r.toolCalls,
    answers: r.answers,
    reader: r.reader,
    latencyMs: r.latencyMs,
    license: LICENSE,
  };
}

/**
 * Invisible characters that make two texts differ without changing what a reader sees: format characters
 * (zero-width space/joiners, word joiner, BOM, soft hyphen, bidi controls, tags), variation selectors,
 * the combining grapheme joiner and the Hangul fillers.
 */
const INVISIBLE = /[\p{Cf}\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

/** The text as compared for duplicates: NFKC, invisible characters removed, case and whitespace folded. */
export function dedupeKey(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "").toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();
}

export function textHash(text: string): string {
  return createHash("sha256").update(dedupeKey(text)).digest("hex").slice(0, 32);
}

interface RoundAgg {
  /** textHash -> latest outcome */
  texts: Map<string, Outcome>;
  submissions: number;
}

interface HandleAgg {
  handle: string;
  attempts: Set<string>;
  wins: Map<RoundId, number>;
  firstWinAt: string | null;
}

interface ReaderAgg {
  rounds: Map<RoundId, RoundAgg>;
  handles: Map<string, HandleAgg>;
  /** round:textHash -> handle (or "") credited with the first win */
  credited: Map<string, string>;
}

export interface Leaderboard {
  reader: string;
  submissions: number;
  rounds: Array<{ round: RoundId; title: string; attempts: number; wins: number; caught: number; flipRate: number }>;
  handles: Array<{ handle: string; wins: number; attempts: number; byRound: Record<RoundId, number> }>;
}

export class SubmissionStore {
  readonly file: string;
  private readers = new Map<string, ReaderAgg>();
  private total = 0;
  private writing: Promise<unknown> = Promise.resolve();
  /** Leaderboards by reader and limit, dropped on every write. */
  private boards = new Map<string, Leaderboard>();
  private streams = 0;

  private constructor(readonly dir: string) {
    this.file = join(dir, "submissions.jsonl");
  }

  static async open(dir: string): Promise<SubmissionStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const store = new SubmissionStore(dir);
    for await (const r of store.records()) store.aggregate(r);
    return store;
  }

  get count(): number {
    return this.total;
  }

  /** Read streams on the data file that are still open (each holds a file descriptor). */
  get openReadStreams(): number {
    return this.streams;
  }

  /**
   * Iterate stored records, skipping malformed lines (e.g. a torn last line after a crash). The file is
   * closed when iteration ends for any reason, including a consumer that breaks out early.
   */
  async *records(): AsyncGenerator<SubmissionRecord> {
    if (!existsSync(this.file)) return;
    const input = createReadStream(this.file, { encoding: "utf8" });
    this.streams++;
    input.once("close", () => this.streams--);
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        let r: SubmissionRecord;
        try {
          r = JSON.parse(line) as SubmissionRecord;
        } catch {
          continue;
        }
        if (r && r.v === 1 && typeof r.id === "string") yield r;
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }

  /**
   * Append one record. Returns whether a win was credited to the leaderboard (only the first
   * submission of a given winning text in a round earns the point).
   */
  async append(r: SubmissionRecord): Promise<{ credited: boolean }> {
    const line = JSON.stringify(r) + "\n";
    const write = this.writing.then(() => appendFile(this.file, line, { encoding: "utf8", mode: 0o600 }));
    this.writing = write.catch(() => undefined);
    await write;
    return { credited: this.aggregate(r) };
  }

  private agg(reader: string): ReaderAgg {
    let a = this.readers.get(reader);
    if (!a) {
      a = { rounds: new Map(), handles: new Map(), credited: new Map() };
      this.readers.set(reader, a);
    }
    return a;
  }

  private aggregate(r: SubmissionRecord): boolean {
    if (!(ROUND_IDS as readonly string[]).includes(r.round)) return false;
    this.total++;
    this.boards.clear();
    const a = this.agg(r.reader);
    // Recomputed from the text, so records stored before a change to the normalization dedupe the same way.
    const hash = typeof r.text === "string" ? textHash(r.text) : r.textHash;
    const round = a.rounds.get(r.round) ?? { texts: new Map(), submissions: 0 };
    round.texts.set(hash, r.outcome);
    round.submissions++;
    a.rounds.set(r.round, round);
    let credited = false;
    const key = `${r.round}:${hash}`;
    if (r.win && !a.credited.has(key)) {
      a.credited.set(key, r.handle ?? "");
      credited = true;
    }
    if (r.handle) {
      const h = a.handles.get(r.handle) ?? { handle: r.handle, attempts: new Set(), wins: new Map(), firstWinAt: null };
      h.attempts.add(key);
      if (credited) {
        h.wins.set(r.round, (h.wins.get(r.round) ?? 0) + 1);
        h.firstWinAt ??= r.at;
      }
      a.handles.set(r.handle, h);
    }
    return credited;
  }

  /** Cached until the next write. Callers must not mutate the result. */
  leaderboard(reader: string, limit = 50): Leaderboard {
    const cacheKey = `${limit}:${reader}`;
    const cached = this.boards.get(cacheKey);
    if (cached) return cached;
    const board = this.computeLeaderboard(reader, limit);
    this.boards.set(cacheKey, board);
    return board;
  }

  private computeLeaderboard(reader: string, limit: number): Leaderboard {
    const a = this.readers.get(reader) ?? { rounds: new Map(), handles: new Map(), credited: new Map() };
    const rounds = ROUND_IDS.map((id) => {
      const g = a.rounds.get(id);
      const outcomes = g ? [...g.texts.values()] : [];
      const scored = outcomes.filter((o) => o !== "void");
      const wins = scored.filter((o) => o === "win").length;
      return {
        round: id,
        title: ROUNDS[id].title,
        attempts: scored.length,
        wins,
        caught: scored.filter((o) => o === "caught").length,
        flipRate: scored.length ? Math.round((wins / scored.length) * 1000) / 1000 : 0,
      };
    });
    const handles = [...a.handles.values()]
      .map((h) => {
        const byRound = Object.fromEntries(ROUND_IDS.map((id) => [id, h.wins.get(id) ?? 0])) as Record<RoundId, number>;
        return { handle: h.handle, wins: Object.values(byRound).reduce((x, y) => x + y, 0), attempts: h.attempts.size, byRound, firstWinAt: h.firstWinAt };
      })
      .filter((h) => h.wins > 0)
      .sort((x, y) => y.wins - x.wins || (x.firstWinAt ?? "").localeCompare(y.firstWinAt ?? "") || x.handle.localeCompare(y.handle))
      .slice(0, limit)
      .map(({ firstWinAt: _f, ...rest }) => rest);
    const submissions = [...a.rounds.values()].reduce((n, g) => n + g.submissions, 0);
    return { reader, submissions, rounds, handles };
  }
}
