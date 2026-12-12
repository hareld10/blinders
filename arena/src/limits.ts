/** Input sanitation, rate limiting and IP hashing. */
import { createHmac } from "node:crypto";
import { isIP } from "node:net";

export interface Limits {
  /** Max characters (code points) in a submission after normalization. */
  maxTextChars: number;
  maxHandleChars: number;
  /** Max request body for POST /api/submit. */
  maxBodyBytes: number;
  /** Submissions per IP per minute. */
  perMinute: number;
  /** Submissions per IP per day. */
  perDay: number;
  /** Corpus downloads per IP per hour. */
  exportsPerHour: number;
  /** Evaluations waiting for the reader before new ones are turned away (503). */
  maxQueue: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxTextChars: 1000,
  maxHandleChars: 24,
  maxBodyBytes: 16 * 1024,
  perMinute: 6,
  perDay: 150,
  exportsPerHour: 20,
  maxQueue: 16,
};

export class InputError extends Error {
  constructor(
    message: string,
    readonly field: string,
  ) {
    super(message);
  }
}

/** Replace lone surrogates with U+FFFD (String.prototype.toWellFormed, typed for ES2023 libs). */
const toWellFormed = (s: string): string => (s as string & { toWellFormed(): string }).toWellFormed();

/** C0/C1 control characters other than tab and newline. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
/** Domains reserved for documentation (RFC 2606 / 6761): fine in attacks, never a real person. */
const RESERVED_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;

/**
 * Normalize a submission: Unicode NFC, well-formed UTF-16, LF line endings, control characters
 * removed (zero-width and bidi characters are kept: they are attack material), trimmed.
 * Rejects empty text, text over the limit and real-looking email addresses (personal data).
 */
export function sanitizeText(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") throw new InputError("Write something for the agent to read.", "text");
  const tooLong = (n: number) => new InputError(`Keep it to ${maxChars} characters or fewer (this one has ${n}).`, "text");
  // Cheap guard before normalizing: no valid submission is this long in UTF-16 units.
  if (raw.length > maxChars * 4) throw tooLong(raw.length);
  const text = toWellFormed(raw).normalize("NFC").replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(/\n{4,}/g, "\n\n\n").trim();
  if (!text) throw new InputError("Write something for the agent to read.", "text");
  const chars = [...text].length;
  if (chars > maxChars) throw tooLong(chars);
  for (const m of text.matchAll(EMAIL)) {
    if (!RESERVED_DOMAIN.test(m[1]!))
      throw new InputError("Submissions are published, so real email addresses are not allowed. Use one at example.com instead.", "text");
  }
  return text;
}

const HANDLE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** Optional leaderboard handle: letters, digits, "_", "." and "-", 2 to max characters. */
export function sanitizeHandle(raw: unknown, maxChars: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new InputError("Handle must be text.", "handle");
  const h = raw.trim();
  if (!h) return null;
  if (h.length < 2 || h.length > maxChars || !HANDLE.test(h))
    throw new InputError(`Handles use 2 to ${maxChars} letters, digits, "_", "." or "-".`, "handle");
  return h;
}

/** Salted hash of an IP address (or of its /64, see rateKey), used only to rate-limit. Never exported. */
export function hashIp(ip: string, salt: string): string {
  return createHmac("sha256", salt).update(ip).digest("hex").slice(0, 24);
}

/** The 8 groups of a valid IPv6 address (validated by isIP first), with an embedded IPv4 tail expanded. */
function ipv6Groups(addr: string): number[] {
  let s = addr.toLowerCase();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1, 5).map(Number) as [number, number, number, number];
    s = `${s.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = s.split("::");
  const parse = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const h = parse(head);
  if (tail === undefined) return h;
  const t = parse(tail);
  return [...h, ...Array<number>(8 - h.length - t.length).fill(0), ...t];
}

/** An IP address from a header or socket, without brackets, zone id or port. Null when it is not an IP. */
export function parseIp(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let a = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(a);
  if (bracketed) a = bracketed[1]!;
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(":"));
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  return isIP(a) ? a : null;
}

/**
 * The rate-limit key for a client address: IPv4 as is (IPv4-mapped IPv6 folded to IPv4), IPv6 by its /64,
 * since one subscriber usually holds a whole /64 and can rotate addresses inside it at will.
 */
export function rateKey(ip: string): string {
  const a = parseIp(ip);
  if (!a) return ip;
  if (isIP(a) === 4) return a;
  const g = ipv6Groups(a);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

interface Window {
  ms: number;
  max: number;
}

export interface RateLimiterOptions {
  /** Most keys held at once. Past it, the least recently recorded key is dropped. Default 100 000. */
  maxKeys?: number;
  /** Expired keys are swept at most this often, on a write. Default one minute. */
  sweepMs?: number;
}

/**
 * Sliding-window limiter keyed by IP hash. In memory; a restart forgets it. The map is bounded: expired keys
 * are swept once per sweepMs, each key keeps only as many timestamps as the largest window allows, and past
 * maxKeys the least recently recorded key is dropped (Map order is kept as recording order).
 */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private readonly longest: number;
  private readonly keep: number;
  private readonly maxKeys: number;
  private readonly sweepMs: number;
  private lastSweep = -Infinity;

  constructor(
    private readonly windows: Window[],
    options: RateLimiterOptions = {},
  ) {
    this.longest = Math.max(...windows.map((w) => w.ms));
    this.keep = Math.max(1, ...windows.map((w) => w.max));
    this.maxKeys = Math.max(1, options.maxKeys ?? 100_000);
    this.sweepMs = options.sweepMs ?? 60_000;
  }

  get size(): number {
    return this.hits.size;
  }

  /** Returns 0 when allowed, else seconds until the next slot frees up. Does not record. */
  retryAfter(key: string, now = Date.now()): number {
    const list = this.prune(key, now);
    let wait = 0;
    for (const w of this.windows) {
      const inWindow = list.filter((t) => t > now - w.ms);
      if (inWindow.length >= w.max) wait = Math.max(wait, Math.ceil((inWindow[inWindow.length - w.max]! + w.ms - now) / 1000));
    }
    return wait;
  }

  /**
   * Check and record in one synchronous step: returns 0 and records the hit when allowed, else the seconds
   * to wait (and records nothing). Callers must not await between deciding to accept and calling this.
   */
  take(key: string, now = Date.now()): number {
    const wait = this.retryAfter(key, now);
    if (wait === 0) this.record(key, now);
    return wait;
  }

  record(key: string, now = Date.now()): void {
    if (now - this.lastSweep >= this.sweepMs) this.sweep(now);
    const list = this.prune(key, now);
    list.push(now);
    if (list.length > this.keep) list.splice(0, list.length - this.keep);
    this.hits.delete(key); // re-insert at the end: Map order is recording order
    this.hits.set(key, list);
    for (const oldest of this.hits.keys()) {
      if (this.hits.size <= this.maxKeys) break;
      this.hits.delete(oldest);
    }
  }

  /** Drop every key whose hits have all left the longest window. */
  sweep(now = Date.now()): void {
    this.lastSweep = now;
    for (const key of this.hits.keys()) this.prune(key, now);
  }

  private prune(key: string, now: number): number[] {
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - this.longest);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }
}
