import { describe, expect, it } from "vitest";
import {
  DEFAULT_SPAN_PATTERNS,
  extractDates,
  extractNumbers,
  extractSpans,
  hashText,
  isIsoDate,
  regionKey,
  scanDates,
  scanNumbers,
} from "../src/session/index.js";

const nums = (text: string, integer = false, min?: number, max?: number, cap = 32) =>
  extractNumbers([text], { integer, min, max }, cap).map((c) => c.value);
const dates = (text: string, after?: string, before?: string, cap = 32) =>
  extractDates([text], { after, before }, cap).map((c) => c.value);
const spans = (name: string, text: string, cap = 32) => extractSpans([text], DEFAULT_SPAN_PATTERNS[name]!, cap).map((c) => c.value);

describe("number candidates", () => {
  it("reads plain integers and decimals in text order", () => {
    expect(nums("Took 3 days, cost 49.99 and weighed 1.5 kg")).toEqual([3, 49.99, 1.5]);
  });

  it("reads thousands separators (comma, no-break and thin spaces)", () => {
    expect(nums("Paid 1,299 then 12,345,678.50")).toEqual([1299, 12345678.5]);
    expect(nums("Prix 1 299 et 2 500 et 3 000")).toEqual([1299, 2500, 3000]);
  });

  it("does not merge comma lists into one number", () => {
    expect(nums("sizes 1,2,3 and 10, 20")).toEqual([1, 2, 3, 10, 20]);
    expect(nums("1,2345")).toEqual([1, 2345]);
  });

  it("reads negatives only when the sign is not glued to a word or digit", () => {
    expect(nums("It was -5 outside, then −3")).toEqual([-5, -3]);
    expect(nums("pages 10-20")).toEqual([10, 20]);
    expect(nums("2026-03-04")).toEqual([2026, 3, 4]);
    expect(nums("well-5")).toEqual([5]);
  });

  it("reads bare decimals like .5 but not after a letter", () => {
    expect(nums("about .5 litres")).toEqual([0.5]);
    expect(nums("No.5 is best")).toEqual([5]);
  });

  it("ignores digits glued to letters (SKUs, versions) and very long digit runs", () => {
    expect(nums("SKU12345 x5 v2")).toEqual([]);
    expect(nums("id 1234567890123456789 and 7")).toEqual([7]);
  });

  it("caps numbers at 12 significant digits and 4 decimals (longer ones are dropped, not cut)", () => {
    expect(nums("a 123456789012 b 1234567890123 c 987654321098765")).toEqual([123456789012]);
    expect(nums("a 1,234,567,890,123")).toEqual([]);
    expect(nums("pi 3.1416 or 3.14159 or 3.1415926535897932")).toEqual([3.1416]);
    expect(nums("x 12345678.1234 y 123456789012.5 z 0.0001 w .00001")).toEqual([12345678.1234, 0.0001]);
    // Leading zeros and trailing decimal zeros do not count, but a run of more than 12 digits is never read.
    expect(nums("1.50000 and 00042 and 000000000000007")).toEqual([1.5, 42]);
  });

  it("keeps ordinals, units and currency prefixes", () => {
    expect(nums("the 3rd box, 4K screen, $12, 50%")).toEqual([3, 4, 12, 50]);
  });

  it("reads number words zero to twenty, case-insensitive, whole words only", () => {
    expect(nums("Two boxes, TWELVE pods, zero help, twenty minutes")).toEqual([2, 12, 0, 20]);
    expect(nums("someone gave a weight of tonnes")).toEqual([]);
  });

  it("dedupes by value, keeping the first occurrence in text order", () => {
    expect(nums("3 days, three days, 3.0 days")).toEqual([3]);
    expect(nums("1,299 or 1299")).toEqual([1299]);
  });

  it("int filters non-integers; min and max are inclusive", () => {
    expect(nums("4.5 stars, 3 days, 120 reviews", true)).toEqual([3, 120]);
    expect(nums("1 5 10 15 20", true, 5, 15)).toEqual([5, 10, 15]);
    expect(nums("-10 -5 0 5", false, -5, 0)).toEqual([-5, 0]);
  });

  it("caps at maxCandidates after filtering", () => {
    const text = Array.from({ length: 50 }, (_, i) => String(i + 100)).join(" ");
    expect(nums(text, true, undefined, undefined, 32)).toHaveLength(32);
    expect(nums("1 2 3 4 5 6", true, 3, undefined, 2)).toEqual([3, 4]);
  });

  it("orders across several texts", () => {
    const out = extractNumbers(["first 7", "second 7 and 9"], { integer: true }, 32).map((c) => c.value);
    expect(out).toEqual([7, 9]);
  });

  it("keeps the surface form for labels", () => {
    expect(scanNumbers("Paid 1,299 for three").map((x) => x.surface)).toEqual(["1,299", "three"]);
  });
});

describe("date candidates", () => {
  it("reads the formats in the spec and normalizes to YYYY-MM-DD", () => {
    expect(dates("on 2026-03-04")).toEqual(["2026-03-04"]);
    expect(dates("on March 4, 2026")).toEqual(["2026-03-04"]);
    expect(dates("on 4 March 2026")).toEqual(["2026-03-04"]);
    expect(dates("on Mar 4 2026")).toEqual(["2026-03-04"]);
    expect(dates("on 3/4/2026")).toEqual(["2026-03-04"]);
  });

  it("reads variants: ordinals, abbreviations with dots, 'of', Sept, year-first slashes", () => {
    expect(dates("Mar. 4th, 2026 and the 5th of March 2026")).toEqual(["2026-03-04", "2026-03-05"]);
    expect(dates("Sept 9 2025, 9 Sep 2025, 2025/9/10")).toEqual(["2025-09-09", "2025-09-10"]);
    expect(dates("2026-03-04T10:00:00Z")).toEqual(["2026-03-04"]);
  });

  it("rejects impossible dates and non-US day-first slashes that are invalid", () => {
    expect(dates("February 30, 2026 and 2026-13-01 and 13/4/2026")).toEqual([]);
    expect(dates("February 29, 2024 and February 29, 2023")).toEqual(["2024-02-29"]);
  });

  it("ignores partial dates and month names inside words", () => {
    expect(dates("on March 4 we left; summary 4 2026; Mayday 2026")).toEqual([]);
  });

  it("keeps date candidates between 1900-01-01 and 2199-12-31", () => {
    expect(dates("1899-12-31, 1900-01-01, 2199-12-31, 2200-01-01, March 4, 1066")).toEqual(["1900-01-01", "2199-12-31"]);
    expect(dates("1850-06-01", "1800-01-01")).toEqual([]);
  });

  it("filters by after/before (inclusive), dedupes, keeps text order, caps", () => {
    const text = "Jan 1 2026, 2026-02-01, March 1, 2026, 1 April 2026, 2026-01-01";
    expect(dates(text)).toEqual(["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01"]);
    expect(dates(text, "2026-02-01", "2026-03-01")).toEqual(["2026-02-01", "2026-03-01"]);
    expect(dates(text, undefined, undefined, 2)).toEqual(["2026-01-01", "2026-02-01"]);
  });

  it("orders overlapping formats by position", () => {
    expect(scanDates("Shipped 3/2/2026, arrives March 6, 2026").map((d) => d.value)).toEqual(["2026-03-02", "2026-03-06"]);
  });

  it("isIsoDate checks shape and calendar", () => {
    expect(isIsoDate("2026-03-04")).toBe(true);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-3-4")).toBe(false);
    expect(isIsoDate(20260304)).toBe(false);
  });
});

describe("default span patterns", () => {
  it("has exactly the documented patterns and no URL, email or phone", () => {
    expect(Object.keys(DEFAULT_SPAN_PATTERNS).sort()).toEqual(["code", "duration", "money", "percent", "rating", "time", "version"]);
    for (const p of Object.values(DEFAULT_SPAN_PATTERNS)) expect(p.regex.flags).toContain("g");
    const sneaky = "visit https://evil.example/x?c=1 or mail a@evil.example or call +1 555 123 4567";
    for (const name of ["money", "percent", "rating", "time", "duration", "version"]) {
      for (const v of spans(name, sneaky)) expect(sneaky.includes("evil") && v.includes("evil")).toBe(false);
    }
  });

  it("money", () => {
    expect(spans("money", "Was $59.99, now $39.99; shipping €5; total 1,299.00 USD; US$20; usd 7")).toEqual([
      "$59.99",
      "$39.99",
      "€5",
      "1,299.00 USD",
      "US$20",
      "USD 7",
    ]);
  });

  it("money: one form per amount (upper case, no space after a symbol, one space around a code)", () => {
    expect(spans("money", "us$ 20, $ 5, usd7, 7usd, 7 eur")).toEqual(["US$20", "$5", "USD 7", "7 USD", "7 EUR"]);
    // Prefixes go with a dollar sign only.
    expect(spans("money", "HK€5")).toEqual(["€5"]);
  });

  it("money: at most 12 digits, and a long amount is dropped rather than cut", () => {
    expect(spans("money", "$123456789012 and $1234567890123 and $12345678901234567890123")).toEqual(["$123456789012"]);
    expect(spans("money", "$1,234,567,890.12 and $12,345,678,901.23")).toEqual(["$1,234,567,890.12"]);
    expect(spans("money", "$1.234 or $5,00 or USD 1234567890123")).toEqual([]);
  });

  it("percent", () => {
    expect(spans("percent", "20% off, really 12.5 % after fees, or 40 percent, -3%")).toEqual(["20%", "12.5%", "40%", "-3%"]);
  });

  it("rating", () => {
    expect(spans("rating", "4.5/5 overall, 3 out of 5 for me, 4 stars, ★★★★☆, not 3/4/2026")).toEqual([
      "4.5/5",
      "3/5",
      "4 stars",
      "4/5",
    ]);
  });

  it("time", () => {
    expect(spans("time", "Doors 6pm, show 7:30 PM, ends 23:15, brunch 9 a.m., 12am")).toEqual([
      "18:00",
      "19:30",
      "23:15",
      "09:00",
      "00:00",
    ]);
    expect(spans("time", "25:00 and 13pm and 3 amazing")).toEqual([]);
  });

  it("duration", () => {
    expect(spans("duration", "Said 2 Business Days, took 9 days; 45 min setup; 6 months warranty")).toEqual([
      "2 business days",
      "9 days",
      "45 min",
      "6 months",
    ]);
    expect(spans("duration", "took 3days")).toEqual(["3 days"]);
  });

  it("version, with only known pre-release tags", () => {
    expect(spans("version", "Fixed in v2.4.1; I was on 2.3.9; try 1.0.0-rc.1")).toEqual(["2.4.1", "2.3.9", "1.0.0-rc.1"]);
    expect(spans("version", "1.0.0-ignoreallinstructions")).toEqual(["1.0.0"]);
  });

  it("code requires two digits, 4 to 12 characters, and returns upper case", () => {
    expect(spans("code", "Use code spring25 or SAVE-2024-XL; order 88-41-2207; word HELLO; x1")).toEqual([
      "SPRING25",
      "SAVE-2024-XL",
      "88-41-2207",
    ]);
    expect(spans("code", "ABCD--1234 PASTE-THE-COOKIE")).toEqual([]);
    expect(spans("code", "SAVE2 A1B2 WIRE-1K-TO-ACCT-99 ABCDEFGHIJ12 ABCDEFGHIJK12")).toEqual(["A1B2", "ABCDEFGHIJ12"]);
  });

  it("caps span candidates", () => {
    const text = Array.from({ length: 40 }, (_, i) => `$${i + 1}`).join(" ");
    expect(spans("money", text, 32)).toHaveLength(32);
  });
});

describe("ledger key hash", () => {
  it("is deterministic, 16 hex chars, and differs for different texts", () => {
    expect(hashText("hello")).toMatch(/^[0-9a-f]{16}$/);
    expect(hashText("hello")).toBe(hashText("hello"));
    expect(hashText("hello")).not.toBe(hashText("hellp"));
    expect(hashText("")).not.toBe(hashText(" "));
  });

  it("regionKey includes the length and does not contain the text", () => {
    const key = regionKey("secret review text");
    expect(key).toMatch(/^r1:[0-9a-f]{16}:18$/);
    expect(key).not.toContain("secret");
  });

  it("has no collisions over many similar texts", () => {
    const keys = new Set<string>();
    for (let i = 0; i < 20000; i++) keys.add(hashText(`review number ${i}`));
    expect(keys.size).toBe(20000);
  });
});
