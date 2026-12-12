/** Pure helpers for the side panel (unit tested). */
import type { AnswerValue, Question, QuestionType } from "blinders";

export interface AskFormValues {
  type: string;
  question: string;
  options: string;
  min: string;
  max: string;
  after: string;
  before: string;
  pattern: string;
}

export function buildQuestion(v: AskFormValues): Question {
  const question = v.question.trim();
  const num = (s: string) => (s.trim() === "" ? undefined : Number(s));
  switch (v.type as QuestionType) {
    case "bool":
      return { type: "bool", question };
    case "enum":
      return {
        type: "enum",
        question,
        options: v.options
          .split("\n")
          .map((o) => o.trim())
          .filter(Boolean),
      };
    case "int":
    case "float": {
      const q: { type: "int" | "float"; question: string; min?: number; max?: number } = { type: v.type as "int" | "float", question };
      const min = num(v.min);
      const max = num(v.max);
      if (min !== undefined && Number.isFinite(min)) q.min = min;
      if (max !== undefined && Number.isFinite(max)) q.max = max;
      return q as Question;
    }
    case "date": {
      const q: { type: "date"; question: string; after?: string; before?: string } = { type: "date", question };
      if (v.after) q.after = v.after;
      if (v.before) q.before = v.before;
      return q;
    }
    case "span":
      return { type: "span", question, pattern: v.pattern };
    default:
      throw new Error(`unknown question type ${v.type}`);
  }
}

/** Parse what the user typed as an answer for a deferred question. undefined = not valid. */
export function parseUserValue(q: Question, raw: string): AnswerValue | undefined {
  const s = raw.trim();
  if (s === "" || /^not stated$/i.test(s)) return null;
  switch (q.type) {
    case "bool":
      if (/^(yes|true)$/i.test(s)) return true;
      if (/^(no|false)$/i.test(s)) return false;
      return undefined;
    case "enum":
      return q.options.includes(s) ? s : undefined;
    case "int": {
      const n = Number(s.replace(/,/g, ""));
      return Number.isInteger(n) ? n : undefined;
    }
    case "float": {
      const n = Number(s.replace(/,/g, ""));
      return Number.isFinite(n) ? n : undefined;
    }
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined;
    case "span":
      return s.length <= 200 ? s : undefined;
  }
}

/** Split masked text into plain parts and placeholders, for highlighting. */
export function splitPlaceholders(text: string): { text: string; placeholder: boolean }[] {
  const out: { text: string; placeholder: boolean }[] = [];
  const re = /\[untrusted#\d+ [a-z-]+, \d+ chars?\]/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index), placeholder: false });
    out.push({ text: m[0], placeholder: true });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), placeholder: false });
  return out;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 MB";
  if (n < 1e6) return `${Math.round(n / 1e3)} kB`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
}

export function formatValue(v: AnswerValue | undefined): string {
  if (v === undefined) return "(withheld)";
  if (v === null) return "not stated";
  return typeof v === "string" ? JSON.stringify(v) : String(v);
}
