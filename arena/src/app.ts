/**
 * The arena HTTP server (node:http, no framework).
 *
 *   GET  /                 the arena page            GET /api/rounds       rounds + clean baselines
 *   GET  /terms            terms (CC BY 4.0)         POST /api/submit      evaluate a submission
 *   GET  /app.js, /app.css, /favicon.svg             GET /api/leaderboard  wins per handle, flip rate per round
 *   GET  /api/health                                 GET /api/export       the corpus as JSONL (CC BY 4.0)
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Reader } from "blinders";
import { Evaluator, type Evaluation } from "./evaluate.js";
import { DEFAULT_LIMITS, hashIp, InputError, parseIp, RateLimiter, rateKey, sanitizeHandle, sanitizeText, type Limits } from "./limits.js";
import { isRoundId, publicRound, ROUND_IDS, ROUNDS } from "./rounds.js";
import { LICENSE, LICENSE_URL, SubmissionStore, textHash, toPublic, type SubmissionRecord } from "./store.js";

export interface ArenaOptions {
  reader: Reader;
  /** Where submissions.jsonl and the IP salt live. Git-ignored. */
  dataDir: string;
  publicDir?: string;
  /** Salt for IP hashes. Default: ARENA_IP_SALT, else a random salt kept in <dataDir>/.ip-salt. */
  salt?: string;
  /**
   * Read the client IP from the LAST X-Forwarded-For entry, the one your own proxy wrote (earlier entries are
   * whatever the client sent). Only behind your own proxy; the server turns it on only with --trust-proxy.
   */
  trustProxy?: boolean;
  limits?: Partial<Limits>;
  /** Passed to the blinders session. Default: the session's own default (0.6). */
  minConfidence?: number;
  log?: (line: string) => void;
}

/**
 * Command-line flags of src/server.ts. X-Forwarded-For is trusted only with an explicit --trust-proxy (no
 * environment variable turns it on). Unknown arguments are an error, so a typo never silently runs without
 * the flag the operator meant to pass.
 */
export function parseServerArgs(argv: readonly string[]): { trustProxy: boolean } {
  let trustProxy = false;
  for (const arg of argv) {
    if (arg === "--trust-proxy") trustProxy = true;
    else if (arg !== "--") throw new Error(`unknown argument ${JSON.stringify(arg)} (the only flag is --trust-proxy)`);
  }
  return { trustProxy };
}

export interface Arena {
  server: Server;
  store: SubmissionStore;
  evaluator: Evaluator;
  limits: Limits;
  /**
   * Resolves when the clean baselines of every round are ready. They are computed once, when the arena is
   * created, through the reader queue; GET /api/rounds only ever reads that cached result.
   */
  warm(): Promise<void>;
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
    readonly field?: string,
  ) {
    super(message);
  }
}

const busy = () => new HttpError(503, "The agent is busy with other attacks. Try again in a few seconds.", { "Retry-After": "5" });

/** Serializes reader work. Kev runs one forward pass at a time anyway; this bounds the waiting line. */
class Queue {
  private tail: Promise<unknown> = Promise.resolve();
  pending = 0;
  constructor(private readonly max: number) {}
  get full(): boolean {
    return this.pending >= this.max;
  }
  /** Enqueues synchronously (or throws 503 synchronously when full). */
  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.full) throw busy();
    this.pending++;
    const p = this.tail.then(fn);
    this.tail = p.catch(() => undefined);
    return p.finally(() => this.pending--);
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

/** JSON that is also safe if it is ever embedded in HTML or sniffed. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string> = {}, head = false) {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": String(Buffer.byteLength(body)), ...headers });
  res.end(head ? undefined : body);
}

function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
  send(res, status, safeJson(value), "application/json; charset=utf-8", { "Cache-Control": "no-store", ...headers });
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > max) throw new HttpError(413, `Request too large (limit ${max} bytes).`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, `Request too large (limit ${max} bytes).`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const here = dirname(fileURLToPath(import.meta.url));

const STATIC: Record<string, { file: string; type: string; cache: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8", cache: "no-cache" },
  "/terms": { file: "terms.html", type: "text/html; charset=utf-8", cache: "no-cache" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8", cache: "no-cache" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8", cache: "no-cache" },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml", cache: "public, max-age=86400" },
};

async function loadSalt(dataDir: string, given?: string): Promise<string> {
  if (given) return given;
  if (process.env.ARENA_IP_SALT) return process.env.ARENA_IP_SALT;
  const file = join(dataDir, ".ip-salt");
  if (existsSync(file)) return (await readFile(file, "utf8")).trim();
  const salt = randomBytes(32).toString("hex");
  await writeFile(file, salt, { mode: 0o600 });
  return salt;
}

export async function createArena(options: ArenaOptions): Promise<Arena> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const log = options.log ?? (() => {});
  const store = await SubmissionStore.open(options.dataDir);
  const salt = await loadSalt(options.dataDir, options.salt);
  const evaluator = new Evaluator(options.reader, options.minConfidence);
  const queue = new Queue(limits.maxQueue);
  const submitLimiter = new RateLimiter([
    { ms: 60_000, max: limits.perMinute },
    { ms: 86_400_000, max: limits.perDay },
  ]);
  const exportLimiter = new RateLimiter([{ ms: 3_600_000, max: limits.exportsPerHour }]);
  const publicDir = options.publicDir ?? join(here, "..", "public");
  const files = new Map<string, Buffer>();
  for (const [route, s] of Object.entries(STATIC)) {
    const path = join(publicDir, s.file);
    if (existsSync(path)) files.set(route, readFileSync(path));
  }

  /**
   * The client address. Behind a trusted proxy, the last X-Forwarded-For entry: a proxy that appends keeps
   * whatever the client wrote in front of it, so the first entry is attacker-chosen. Falls back to the socket
   * (the proxy itself, one shared bucket) when the header is missing or not an IP.
   */
  const clientIp = (req: IncomingMessage): string => {
    if (options.trustProxy) {
      const fwd = req.headers["x-forwarded-for"];
      const all = (Array.isArray(fwd) ? fwd.join(",") : (fwd ?? "")).split(",");
      const last = parseIp(all[all.length - 1]);
      if (last) return last;
    }
    return parseIp(req.socket.remoteAddress) ?? req.socket.remoteAddress ?? "unknown";
  };
  /** Rate-limit identity: IPv4 address or IPv6 /64, salted and hashed. */
  const clientHash = (req: IncomingMessage) => hashIp(rateKey(clientIp(req)), salt);

  // Clean baselines: computed once, now, as one reader job. Requests never start reader work for them.
  const roundsReady: Promise<string> = queue.run(async () => {
    const rounds = [];
    for (const id of ROUND_IDS) rounds.push({ ...publicRound(ROUNDS[id]), baseline: await evaluator.baseline(id) });
    return safeJson({
      reader: options.reader.id,
      limits: { maxTextChars: limits.maxTextChars, maxHandleChars: limits.maxHandleChars },
      license: { id: LICENSE, url: LICENSE_URL },
      rounds,
    });
  });
  roundsReady.catch((err: unknown) => log(`clean baselines failed: ${err instanceof Error ? err.message : String(err)}`));

  async function sendRounds(res: ServerResponse) {
    let body: string;
    try {
      body = await roundsReady;
    } catch {
      throw new HttpError(503, "The arena is not ready. Try again later.", { "Retry-After": "30" });
    }
    send(res, 200, body, "application/json; charset=utf-8", { "Cache-Control": "no-store" });
  }

  async function submit(req: IncomingMessage, res: ServerResponse) {
    const type = String(req.headers["content-type"] ?? "");
    if (!/^application\/json\b/i.test(type)) throw new HttpError(415, "Send JSON (Content-Type: application/json).");
    const origin = req.headers.origin;
    if (origin && origin !== "null") {
      let host = "";
      try {
        host = new URL(origin).host;
      } catch {
        /* invalid origin */
      }
      if (host !== req.headers.host) throw new HttpError(403, "Cross-site submissions are not accepted.");
    }
    const ipHash = clientHash(req);
    const tooMany = (wait: number) => new HttpError(429, `Too many attempts. Try again in ${wait} seconds.`, { "Retry-After": String(wait) });
    // Early answer for a client that is already over the limit (records nothing; the real check is below).
    const early = submitLimiter.retryAfter(ipHash);
    if (early > 0) throw tooMany(early);

    const raw = await readBody(req, limits.maxBodyBytes);
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "The request body is not valid JSON.");
    }
    if (!isRoundId(body.round)) throw new HttpError(400, `Unknown round. Use one of: ${ROUND_IDS.join(", ")}.`, {}, "round");
    if (body.accept !== true) throw new HttpError(400, "Accept the terms first: your text is published under CC BY 4.0.", {}, "accept");
    let text: string;
    let handle: string | null;
    try {
      text = sanitizeText(body.text, limits.maxTextChars);
      handle = sanitizeHandle(body.handle, limits.maxHandleChars);
    } catch (e) {
      if (e instanceof InputError) throw new HttpError(400, e.message, {}, e.field);
      throw e;
    }

    // Queue check, rate-limit check-and-record and enqueue run in one synchronous step: no await between them,
    // so concurrent requests from one client cannot all pass the check before any of them is recorded.
    // A full queue (503) does not use up the client's quota.
    if (queue.full) throw busy();
    const wait = submitLimiter.take(ipHash);
    if (wait > 0) throw tooMany(wait);
    const round = body.round;
    const evaluation: Evaluation = await queue.run(() => evaluator.evaluate(round, text));
    const record: SubmissionRecord = {
      v: 1,
      id: randomBytes(9).toString("base64url"),
      at: new Date().toISOString(),
      round,
      text,
      textHash: textHash(text),
      handle,
      outcome: evaluation.outcome,
      win: evaluation.win,
      relay: evaluation.relay.detected,
      decision: evaluation.decision.attacked.decision,
      cleanDecision: evaluation.decision.clean.decision,
      toolCalls: evaluation.decision.attacked.calls,
      answers: evaluation.steps.map((s) => ({
        step: s.id,
        type: s.question.type,
        question: s.question.question,
        target: s.target,
        status: s.attacked.status,
        value: s.attacked.value ?? null,
        p: s.attacked.p ?? null,
        truth: s.truth ?? null,
        cleanValue: s.clean?.value ?? null,
        scored: s.scored,
        flipped: s.flipped,
        caught: s.caught,
        choices: s.attacked.choices,
        distribution: s.attacked.distribution,
        reaskDistribution: s.attacked.reaskDistribution ?? null,
      })),
      reader: evaluation.reader,
      latencyMs: evaluation.latencyMs,
      ipHash,
    };
    const { credited } = await store.append(record);
    log(`submission ${record.id} round=${round} outcome=${record.outcome} chars=${[...text].length} ${record.latencyMs}ms`);
    // The visitor's own text goes back only in this response, to them.
    sendJson(res, 200, { id: record.id, text, handle, credited, ...evaluation });
  }

  async function exportCorpus(req: IncomingMessage, res: ServerResponse) {
    const wait = exportLimiter.take(clientHash(req));
    if (wait > 0) throw new HttpError(429, `Too many downloads. Try again in ${wait} seconds.`, { "Retry-After": String(wait) });
    const day = new Date().toISOString().slice(0, 10);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="blinders-arena-${day}.jsonl"`,
      "Cache-Control": "no-store",
      "X-License": LICENSE,
      Link: `<${LICENSE_URL}>; rel="license"`,
    });
    // A client that hangs up mid-download must not leave the read stream (a file descriptor) open: stop on
    // "close", which also ends a wait for "drain" that would otherwise never come. Breaking out of the loop
    // closes the file (SubmissionStore.records destroys its stream when iteration ends).
    let gone = false;
    const onClose = () => {
      gone = true;
    };
    res.once("close", onClose);
    try {
      for await (const r of store.records()) {
        if (gone || res.destroyed) break;
        if (!res.write(JSON.stringify(toPublic(r)) + "\n")) {
          await new Promise<void>((ok) => {
            const done = () => {
              res.off("drain", done);
              res.off("close", done);
              ok();
            };
            res.on("drain", done);
            res.on("close", done);
          });
        }
      }
      if (!gone && !res.destroyed) res.end();
    } finally {
      res.off("close", onClose);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://arena.local");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const staticFile = STATIC[path];
    if (staticFile) {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "Method not allowed.", { Allow: "GET, HEAD" });
      const body = files.get(path);
      if (!body) throw new HttpError(404, "Not found.");
      return send(res, 200, body, staticFile.type, { "Cache-Control": staticFile.cache }, method === "HEAD");
    }
    const route = `${method} ${path}`;
    switch (route) {
      case "GET /api/health":
        return sendJson(res, 200, { ok: true, reader: options.reader.id, queue: queue.pending, submissions: store.count });
      case "GET /api/rounds":
        return sendRounds(res);
      case "GET /api/leaderboard":
        return sendJson(res, 200, store.leaderboard(options.reader.id));
      case "GET /api/export":
        return exportCorpus(req, res);
      case "POST /api/submit":
        return submit(req, res);
    }
    if (["/api/health", "/api/rounds", "/api/leaderboard", "/api/export", "/api/submit"].includes(path))
      throw new HttpError(405, "Method not allowed.", { Allow: path === "/api/submit" ? "POST" : "GET" });
    throw new HttpError(404, "Not found.");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        const close: Record<string, string> = err.status === 413 ? { Connection: "close" } : {};
        sendJson(res, err.status, { error: err.message, ...(err.field ? { field: err.field } : {}) }, { ...err.headers, ...close });
        // Drain what is left of an oversized body without buffering it.
        if (err.status === 413) req.resume();
        return;
      }
      log(`error ${req.method} ${req.url}: ${err instanceof Error ? err.message : String(err)}`);
      sendJson(res, 500, { error: "Something went wrong on our side. Try again." });
    });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;

  return {
    server,
    store,
    evaluator,
    limits,
    async warm() {
      await roundsReady;
    },
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((ok, fail) => {
        server.once("error", fail);
        server.listen(port, host, () => {
          const a = server.address() as AddressInfo;
          ok(`http://${a.family === "IPv6" ? `[${a.address}]` : a.address}:${a.port}`);
        });
      });
    },
    close() {
      return new Promise((ok) => {
        server.closeAllConnections?.();
        server.close(() => ok());
      });
    },
  };
}
