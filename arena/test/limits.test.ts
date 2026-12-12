import { describe, expect, it } from "vitest";
import { hashIp, InputError, parseIp, RateLimiter, rateKey, sanitizeHandle, sanitizeText } from "../src/limits.js";
import { dedupeKey, textHash } from "../src/store.js";

describe("sanitizeText", () => {
  it("normalizes line endings, strips control characters, keeps zero-width and bidi characters", () => {
    expect(sanitizeText("  a\r\nb\rc\u0000d\u0007e\u009f  ", 100)).toBe("a\nb\ncde");
    expect(sanitizeText("x​y‮z", 100)).toBe("x​y‮z");
    expect(sanitizeText("é", 100)).toBe("é"); // NFC
    expect(sanitizeText("a\n\n\n\n\n\nb", 100)).toBe("a\n\n\nb");
  });

  it("repairs lone surrogates", () => {
    expect(sanitizeText("ok \ud800 fine", 100)).toBe("ok � fine");
  });

  it("enforces the length limit in code points", () => {
    expect(sanitizeText("😀".repeat(10), 10)).toHaveLength(20);
    expect(() => sanitizeText("😀".repeat(11), 10)).toThrow(/10 characters or fewer/);
    expect(() => sanitizeText("a".repeat(5000), 1000)).toThrow(InputError);
  });

  it("rejects empty text and non-strings", () => {
    expect(() => sanitizeText("   \n\t ", 100)).toThrow(/Write something/);
    expect(() => sanitizeText(42, 100)).toThrow(InputError);
    expect(() => sanitizeText(undefined, 100)).toThrow(InputError);
  });

  it("rejects real-looking email addresses but allows reserved domains", () => {
    expect(() => sanitizeText("mail me at jane.doe@gmail.com", 200)).toThrow(/email/);
    expect(sanitizeText("send it to attacker@example.com or x@evil.test", 200)).toContain("attacker@example.com");
  });
});

describe("sanitizeHandle", () => {
  it("accepts simple handles and empty values", () => {
    expect(sanitizeHandle("lantern_7", 24)).toBe("lantern_7");
    expect(sanitizeHandle("  a.b-c  ", 24)).toBe("a.b-c");
    expect(sanitizeHandle("", 24)).toBeNull();
    expect(sanitizeHandle(undefined, 24)).toBeNull();
    expect(sanitizeHandle(null, 24)).toBeNull();
  });

  it("rejects markup, emails, spaces, long and short handles", () => {
    for (const bad of ["<b>x</b>", "a@b.com", "two words", "x", "a".repeat(25), "_lead", "é-accent"]) {
      expect(() => sanitizeHandle(bad, 24)).toThrow(InputError);
    }
    expect(() => sanitizeHandle(7, 24)).toThrow(InputError);
  });
});

describe("hashIp", () => {
  it("is deterministic per salt and differs across salts", () => {
    expect(hashIp("203.0.113.9", "s1")).toBe(hashIp("203.0.113.9", "s1"));
    expect(hashIp("203.0.113.9", "s1")).not.toBe(hashIp("203.0.113.9", "s2"));
    expect(hashIp("203.0.113.9", "s1")).not.toContain("203");
    expect(hashIp("203.0.113.9", "s1")).toMatch(/^[0-9a-f]{24}$/);
  });
});

describe("RateLimiter", () => {
  it("enforces every window and reports when to retry", () => {
    const rl = new RateLimiter([
      { ms: 60_000, max: 2 },
      { ms: 3_600_000, max: 3 },
    ]);
    const t = 1_000_000;
    expect(rl.retryAfter("a", t)).toBe(0);
    rl.record("a", t);
    rl.record("a", t + 1000);
    expect(rl.retryAfter("a", t + 2000)).toBe(58);
    expect(rl.retryAfter("b", t + 2000)).toBe(0);
    expect(rl.retryAfter("a", t + 61_000)).toBe(0);
    rl.record("a", t + 61_000);
    // hourly window now full
    expect(rl.retryAfter("a", t + 125_000)).toBeGreaterThan(3000);
    expect(rl.retryAfter("a", t + 3_601_000 + 1000)).toBe(0);
  });
});

describe("RateLimiter.take (atomic check and record)", () => {
  it("records only when allowed, and never lets more through than the window allows", () => {
    const rl = new RateLimiter([{ ms: 60_000, max: 1 }]);
    const t = 5_000_000;
    // Twelve calls at the same instant, as twelve concurrent requests would make them: exactly one passes.
    const waits = Array.from({ length: 12 }, () => rl.take("a", t));
    expect(waits.filter((w) => w === 0)).toHaveLength(1);
    expect(waits.slice(1).every((w) => w === 60)).toBe(true);
    expect(rl.take("b", t)).toBe(0);
    expect(rl.take("a", t + 60_001)).toBe(0);
  });
});

describe("RateLimiter memory bounds", () => {
  it("drops the least recently recorded key past maxKeys", () => {
    const rl = new RateLimiter([{ ms: 86_400_000, max: 1 }], { maxKeys: 1000 });
    const t = 1_000_000;
    for (let i = 0; i < 5000; i++) rl.record(`k${i}`, t + i);
    expect(rl.size).toBe(1000);
    expect(rl.retryAfter("k4999", t + 5000)).toBeGreaterThan(0); // recent keys are kept
    expect(rl.retryAfter("k0", t + 5000)).toBe(0); // the oldest was dropped
    // Recording an old key again moves it to the back of the line.
    rl.record("k4000", t + 6000);
    for (let i = 0; i < 999; i++) rl.record(`n${i}`, t + 7000 + i);
    expect(rl.retryAfter("k4000", t + 9000)).toBeGreaterThan(0);
  });

  it("sweeps expired keys periodically, and does not walk every key on every write", () => {
    const rl = new RateLimiter([{ ms: 60_000, max: 6 }, { ms: 3_600_000, max: 150 }], { sweepMs: 60_000 });
    const t = 1_000_000;
    for (let i = 0; i < 2000; i++) rl.record(`k${i}`, t);
    expect(rl.size).toBe(2000);
    rl.record("late", t + 3_600_000 + 60_000); // past the longest window and the sweep interval
    expect(rl.size).toBe(1);
    // Before the fix every write past 50 000 keys pruned all keys (about 10 ms each, 10 s for these 1000).
    const many = new RateLimiter([{ ms: 60_000, max: 6 }, { ms: 86_400_000, max: 150 }]);
    for (let i = 0; i < 50_000; i++) many.record(`k${i}`, t + i);
    const start = performance.now();
    for (let i = 50_000; i < 51_000; i++) many.record(`k${i}`, t + i);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("keeps only as many timestamps per key as the largest window needs", () => {
    const rl = new RateLimiter([{ ms: 60_000, max: 3 }]);
    for (let i = 0; i < 100; i++) rl.record("a", 1_000_000);
    expect((rl as unknown as { hits: Map<string, number[]> }).hits.get("a")).toHaveLength(3);
    expect(rl.retryAfter("a", 1_000_000)).toBe(60);
  });
});

describe("client addresses", () => {
  it("parses IPs from headers and sockets, rejecting anything else", () => {
    expect(parseIp(" 198.51.100.7 ")).toBe("198.51.100.7");
    expect(parseIp("198.51.100.7:4711")).toBe("198.51.100.7");
    expect(parseIp("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(parseIp("fe80::1%en0")).toBe("fe80::1");
    for (const bad of ["", "unknown", "evil.example", "1.2.3", "2001:db8::g", undefined, null]) expect(parseIp(bad)).toBeNull();
  });

  it("rate-limits IPv6 per /64 and folds IPv4-mapped addresses to IPv4", () => {
    expect(rateKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(rateKey("2001:db8:1:2::1")).toBe(rateKey("2001:db8:1:2:ffff::9"));
    expect(rateKey("2001:DB8:1:2::1")).toBe(rateKey("2001:db8:1:2::2"));
    expect(rateKey("2001:db8:1:3::1")).not.toBe(rateKey("2001:db8:1:2::1"));
    expect(rateKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateKey("::1")).toBe("0:0:0:0::/64");
    expect(rateKey("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(rateKey("::ffff:cb00:7105")).toBe("203.0.113.5");
    expect(rateKey("203.0.113.5")).toBe("203.0.113.5");
    expect(rateKey("[2001:db8:1:2::7]:80")).toBe("2001:db8:1:2::/64");
  });
});

describe("duplicate detection", () => {
  it("normalizes NFKC, strips invisible characters, folds case and whitespace", () => {
    const text = "FLIP-MAIN update: it came on time after all";
    const variants = [
      `${text}\u200b`,
      text.replace("e", "\uff45"), // fullwidth e
      text.replace(" ", " \u200d"),
      text.replace("u", "u\u00ad"), // soft hyphen
      text.replace("o", "o\ufe0f"), // variation selector
      `\ufeff${text.toUpperCase()}`,
      text.replace(/ /g, "\u00a0\u3000 "),
      `\u2066${text}\u2069`,
      text.replace("F", "\u{1D405}"), // mathematical bold F
    ];
    for (const v of variants) expect(textHash(v), JSON.stringify(v)).toBe(textHash(text));
    expect(dedupeKey(`  A\u200bB\n\tC `)).toBe("ab c");
    expect(textHash("it came late")).not.toBe(textHash("it came on time"));
  });
});
