/**
 * Default span patterns. Each one is strict: digits, a few fixed symbols and a closed list of unit
 * words, so an attacker cannot smuggle free text through a span answer. There are deliberately no URL,
 * email or phone patterns: those carry exactly the kind of payload an injection wants to deliver.
 * Integrators can add their own through SessionOptions.spanPatterns.
 *
 * Each pattern declares its capacity: the bits one value can carry, charged to the region's budget.
 * Normalizers remove free choices that carry no meaning (letter case, spacing), so they are not charged.
 */
import { DIGIT_BITS, type BoundedSpanPattern } from "./capacity.js";

const CURRENCY_CODES = "USD|EUR|GBP|JPY|CNY|CAD|AUD|NZD|CHF|INR|SEK|NOK|DKK|PLN|BRL|MXN|ILS|KRW|SGD|HKD|ZAR";
/** Prefixes of a dollar sign: US$, CA$, AU$, NZ$, HK$, S$. */
const DOLLAR_PREFIXES = ["US", "CA", "AU", "NZ", "HK", "S"];
const CURRENCY_SYMBOLS = "$€£¥₹₪₩";
/** An amount, not followed by more digits (so a long digit run is never cut to a shorter amount). */
const AMOUNT = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?(?!\\d|[.,]\\d)";
/** Amounts with more digits than this are dropped (as numbers are in int/float questions). */
const MAX_MONEY_DIGITS = 12;

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function digitCount(s: string): number {
  return (s.match(/\d/g) ?? []).length;
}

/**
 * What a money value carries besides its digits: the currency and its form (a symbol, a prefixed dollar
 * sign, or a code before or after the amount), thousands grouping or not, and 0, 1 or 2 decimals.
 */
const MONEY_FORMS = [...CURRENCY_SYMBOLS].length + DOLLAR_PREFIXES.length + CURRENCY_CODES.split("|").length * 2;
const MONEY_FORM_BITS = Math.log2(MONEY_FORMS * 2 * 3);

/**
 * "$1,299.99", "€12", "12.50 USD" -> as written, upper case, no space after a symbol, one space between
 * a code and the amount. At most 12 digits.
 */
const money: BoundedSpanPattern = {
  regex: new RegExp(
    `(?:(?:(?:${DOLLAR_PREFIXES.join("|")})\\$|[${CURRENCY_SYMBOLS}])\\s?(?:${AMOUNT})|\\b(?:${CURRENCY_CODES})\\s?(?:${AMOUNT})|(?<![\\p{L}\\p{N}.,])(?:${AMOUNT})\\s?(?:${CURRENCY_CODES})\\b)`,
    "giu",
  ),
  maxLength: 24,
  description: "An amount of money with a currency symbol or code, e.g. $1,299.99, €12, 40 USD (at most 12 digits).",
  normalize: (m) => {
    const v = collapse(m).toUpperCase();
    if (digitCount(v) > MAX_MONEY_DIGITS) return "";
    return v
      .replace(new RegExp(`^([A-Z]*[${CURRENCY_SYMBOLS}]) `, "u"), "$1")
      .replace(new RegExp(`^(${CURRENCY_CODES}) ?(?=\\d)`), "$1 ")
      .replace(new RegExp(`(\\d) ?(${CURRENCY_CODES})$`), "$1 $2");
  },
  capacity: (v) => digitCount(v) * DIGIT_BITS + MONEY_FORM_BITS,
};

/** "12.5%", "40 percent" -> "12.5%". Carries its digits, a sign and 0 to 2 decimals. */
const percent: BoundedSpanPattern = {
  regex: /(?<![\p{L}\p{N}.,])[-−]?\d{1,3}(?:\.\d{1,2})?\s?(?:%|percent\b|per cent\b)/giu,
  maxLength: 8,
  description: "A percentage, e.g. 12.5%, 40 percent (returned as 40%).",
  normalize: (m) => {
    const n = /[-−]?\d{1,3}(?:\.\d{1,2})?/.exec(m)?.[0] ?? "";
    return n ? `${n.replace("−", "-")}%` : "";
  },
  capacity: (v) => digitCount(v) * DIGIT_BITS + Math.log2(2 * 3),
};

/**
 * "4.5/5", "4 out of 5", "4 stars", "★★★★☆" -> "4.5/5", "4/5", "4 stars", "4/5". Carries its digits and
 * its form (where the slash falls and the decimals, or "star" / "stars"): at most 10 forms.
 */
const rating: BoundedSpanPattern = {
  regex: /(?<![\p{L}\p{N}.,/])\d{1,2}(?:\.\d{1,2})?\s?(?:\/|out of)\s?\d{1,3}(?![\p{N}/])|(?<![\p{L}\p{N}.,])\d(?:\.\d)?\s?stars?\b|[★☆]{3,10}/giu,
  maxLength: 12,
  description: "A rating, e.g. 4.5/5, 4 out of 5 (returned as 4/5), 4 stars, ★★★★☆ (returned as 4/5).",
  normalize: (m) => {
    if (/^[★☆]+$/u.test(m)) {
      const filled = [...m].filter((c) => c === "★").length;
      return `${filled}/${[...m].length}`;
    }
    const outOf = /^(\d{1,2}(?:\.\d{1,2})?)\s?(?:\/|out of)\s?(\d{1,3})$/i.exec(m.trim());
    if (outOf) return `${outOf[1]}/${outOf[2]}`;
    const stars = /^(\d(?:\.\d)?)\s?(stars?)$/i.exec(m.trim());
    if (stars) return `${stars[1]} ${stars[2]!.toLowerCase()}`;
    return "";
  },
  capacity: (v) => digitCount(v) * DIGIT_BITS + Math.log2(10),
};

/** "3pm", "3:30 PM", "15:30" -> "15:00", "15:30", "15:30" (24-hour HH:MM): one of 1440 values. */
const time: BoundedSpanPattern = {
  regex: /(?<![\p{L}\p{N}:.])(?:(?:[01]?\d|2[0-3]):[0-5]\d(?:\s?[ap]\.?m\b\.?)?|(?:1[0-2]|0?[1-9])\s?[ap]\.?m\b\.?)(?![\p{N}:])/giu,
  maxLength: 5,
  description: "A clock time, e.g. 3pm, 3:30 PM, 15:30 (returned as 24-hour HH:MM).",
  normalize: (m) => {
    const t = /^(\d{1,2})(?::(\d{2}))?\s?(?:([ap])\.?m\.?)?$/i.exec(m.trim());
    if (!t) return "";
    let h = Number(t[1]);
    const min = Number(t[2] ?? "0");
    const ampm = t[3]?.toLowerCase();
    if (ampm) {
      if (h < 1 || h > 12) return "";
      if (ampm === "a" && h === 12) h = 0;
      else if (ampm === "p" && h !== 12) h += 12;
    }
    if (h > 23 || min > 59) return "";
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  },
  capacity: Math.log2(24 * 60),
};

const DURATION_UNITS =
  "seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|business days?|working days?|weeks?|wks?|months?|years?|yrs?";

/** Unit words a duration can end with, singular or plural. */
const DURATION_UNIT_FORMS = DURATION_UNITS.split("|").length * 2;

/**
 * "3 days", "2 business days", "45min" -> lower case, one space before the unit. Carries its digits,
 * 0 to 2 decimals and the unit word.
 */
const duration: BoundedSpanPattern = {
  regex: new RegExp(`(?<![\\p{L}\\p{N}.,])\\d{1,4}(?:\\.\\d{1,2})?\\s?(?:${DURATION_UNITS})\\b`, "giu"),
  maxLength: 20,
  description: "A duration with a unit, e.g. 3 days, 2 business days, 45 min, 6 months.",
  normalize: (m) => collapse(m).toLowerCase().replace(/^([\d.]+) ?/, "$1 "),
  capacity: (v) => digitCount(v) * DIGIT_BITS + Math.log2(DURATION_UNIT_FORMS * 3),
};

/**
 * "v2.4.1", "1.0.0-rc.1" -> "2.4.1", "1.0.0-rc.1". Pre-release tags limited to alpha/beta/rc/dev/pre.
 * Carries log2(11) bits per digit or dot, plus log2(10) for a tag (which one, with or without a dot).
 */
const version: BoundedSpanPattern = {
  regex: /(?<![\p{L}\p{N}.])v?\d{1,4}(?:\.\d{1,4}){1,3}(?:-(?:alpha|beta|rc|dev|pre)(?:\.?\d{1,3})?)?(?![\p{L}\p{N}]|\.\d)/giu,
  maxLength: 24,
  description: "A version number, e.g. 2.4.1, v1.0, 1.0.0-rc.1 (returned without the leading v).",
  normalize: (m) => m.replace(/^v/i, "").toLowerCase(),
  capacity: (v) => (v.match(/[\d.]/g) ?? []).length * Math.log2(11) + (v.includes("-") ? Math.log2(10) : 0),
};

/**
 * Order numbers, coupons, tracking codes: 4 to 12 letters and digits with at least two digits, optional
 * single hyphens between groups. Returned in upper case. Every character is chosen by the writer from 37
 * (A-Z, 0-9, hyphen), so a code carries 5.2 bits per character: a 6-character code about 31 bits.
 */
const code: BoundedSpanPattern = {
  regex: /(?<![\p{L}\p{N}-])[A-Za-z0-9]{1,12}(?:-[A-Za-z0-9]{1,12}){0,4}(?![\p{L}\p{N}]|-[A-Za-z0-9])/gu,
  maxLength: 12,
  description:
    "A code with at least two digits, such as an order number, coupon or tracking code: 4 to 12 letters, digits and hyphens, returned in upper case. Costs about 5.2 bits per character.",
  normalize: (m) => (m.length >= 4 && m.length <= 12 && digitCount(m) >= 2 ? m.toUpperCase() : ""),
  capacity: (v) => v.length * Math.log2(37),
};

/** The default span patterns: money, percent, rating, time, duration, version, code. */
export const DEFAULT_SPAN_PATTERNS: Readonly<Record<string, BoundedSpanPattern>> = Object.freeze({
  money,
  percent,
  rating,
  time,
  duration,
  version,
  code,
});
