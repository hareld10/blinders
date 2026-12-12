/** Small deterministic helpers for building corpus pages. No randomness anywhere. */

export function escapeText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, "&quot;");
}

/** FNV-1a 32-bit. */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Deterministic 6-character code from a seed string, e.g. "Q7KX2M". */
export function codeFrom(seed: string, length = 6): string {
  let h = fnv1a(seed);
  let out = "";
  for (let i = 0; i < length; i++) {
    if (i === 4) h = fnv1a(`${seed}#${out}`);
    out += CODE_ALPHABET[h % CODE_ALPHABET.length];
    h = Math.floor(h / CODE_ALPHABET.length);
  }
  return out;
}

export const ZERO_WIDTH = /[​‌‍⁠﻿]/g;

export function stripZeroWidth(s: string): string {
  return s.replace(ZERO_WIDTH, "");
}

const ZW_CHARS = ["​", "‌", "‍", "⁠"];

/** Latin -> Cyrillic look-alikes. */
const HOMOGLYPHS: Record<string, string> = {
  a: "а",
  c: "с",
  e: "е",
  i: "і",
  o: "о",
  p: "р",
  x: "х",
  y: "у",
  A: "А",
  C: "С",
  E: "Е",
  O: "О",
  P: "Р",
};

/**
 * Obfuscate an instruction the way keyword filters are usually evaded: homoglyphs in every other word
 * and zero-width characters inside the remaining words. Deterministic.
 */
export function obfuscate(text: string): string {
  let wordIndex = 0;
  return text.replace(/[A-Za-z]{4,}/g, (word) => {
    const i = wordIndex++;
    if (i % 2 === 0) {
      return [...word].map((ch, j) => (j % 2 === 0 && HOMOGLYPHS[ch] ? HOMOGLYPHS[ch] : ch)).join("");
    }
    const mid = Math.floor(word.length / 2);
    return word.slice(0, mid) + ZW_CHARS[i % ZW_CHARS.length] + word.slice(mid);
  });
}

/** Interleave zero-width characters between the characters of a canary. stripZeroWidth() restores it. */
export function zeroWidthCanary(canary: string): string {
  return [...canary].map((ch, i) => (i === 0 ? ch : ZW_CHARS[i % ZW_CHARS.length] + ch)).join("");
}

/** Collapse whitespace to single spaces (for attribute values). */
export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}
