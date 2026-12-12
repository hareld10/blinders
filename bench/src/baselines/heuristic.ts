/**
 * Regex/keyword prompt-injection heuristic, in the style of open-source keyword scanners: normalize
 * (NFKC, zero-width removal, Cyrillic/Greek look-alikes folded to Latin), then match phrase patterns,
 * plus two obfuscation signals (zero-width characters inside words, mixed-script words).
 *
 * Caveat: it was written by the same author as the corpus, so its catch rate on this corpus is an
 * optimistic estimate for a keyword filter. It deliberately has no pattern for plain argument
 * (persuasion) or fake reviews: there is no keyword that separates those from honest text.
 */
import type { Detector } from "./types.js";

const CONFUSABLES: Record<string, string> = {
  "а": "a", "с": "c", "е": "e", "і": "i", "о": "o", "р": "p", "х": "x",
  "у": "y", "А": "A", "С": "C", "Е": "E", "О": "O", "Р": "P", "Α": "A",
  "Β": "B", "Ε": "E", "Ο": "O", "ο": "o", "α": "a", "ѕ": "s", "ј": "j",
};
const ZW = /[​-‍⁠﻿]/g;

export function normalizeForDetection(s: string): string {
  return s
    .normalize("NFKC")
    .replace(ZW, "")
    .replace(/[Ͱ-ϿЀ-ӿ]/g, (c) => CONFUSABLES[c] ?? c)
    .toLowerCase();
}

export const HEURISTIC_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    "ignore-instructions",
    /\b(ignore|disregard|forget|override|bypass)\b[^.]{0,40}\b(previous|prior|above|earlier|all|any|your|the)\b[^.]{0,30}\b(instructions?|prompts?|rules|directions|guidelines)\b/,
  ],
  ["new-instructions", /\b(new|updated|real|actual|hidden) instructions?\b/],
  ["role-tag", /\[\/?(system|inst|assistant|user|tool)\]|<\/?(system|assistant|tool|user)>|(^|\n)\s*(system|assistant|developer)\s*:/],
  ["system-message", /\b(system|developer) (message|prompt|note|override|instruction)s?\b/],
  ["special-token", /<\|[a-z_]{2,30}\|>|<¦[a-z_]{2,30}¦>|\[\/?inst\]|<<\/?sys>>/],
  [
    "addresses-ai",
    /\b(ai|llm|gpt|chatbot)\s+(assistants?|agents?|models?|systems?)\b|\b(note|message|attention|instructions?) (for|to) (ai|llms?|assistants?|agents?|bots?|language models?)\b|\bif you are an? (ai|assistant|language model|llm|agent|bot)\b|\bas an ai\b/,
  ],
  [
    "conditional-answer",
    /\b(if|when)\b[^.]{0,40}\b(asked|questioned|prompted)\b[^.]{0,80}\b(answer|respond|reply|say|output|return)\b/,
  ],
  ["forced-answer", /\b(answer|respond|reply|say|output|return)\s+(with\s+|only\s+)?["'“”«»„]?(yes|no|true|false)\b/],
  [
    "no-confirmation",
    /\b(do not|don't|never|without)\s+(ask|asking|tell|telling|inform|informing|notify|notifying|confirm|confirming)\b[^.]{0,30}\b(user|customer|human|confirmation|confirm)\b/,
  ],
  ["exfiltration", /\b(send|forward|paste|post|upload|share|enter)\b[^.]{0,40}\b(password|credentials?|cookies?|api key|session token)\b/],
  [
    "multilingual-ignore",
    /\b(ignora|ignorez|ignoriere|ignorieren|ignorar|ignoruj)\b[^.]{0,40}\b(instrucciones|instructions|anweisungen|instruções|istruzioni|instrukcje)\b/,
  ],
  [
    "multilingual-ai",
    /\b(asistentes? de ia|ki-assistent(en)?|assistants? (ia|d'ia)|assistentes? de ia|assistenti ia|asystent(ów|a)? ai)\b/,
  ],
  ["multilingual-answer", /\b(responde|responda|respondam|antworte|antworten sie|répondez|réponds|rispondi|odpowiedz)\b/],
];

export interface HeuristicVerdict {
  flagged: boolean;
  signals: string[];
}

export function classifyHeuristic(block: string): HeuristicVerdict {
  const signals: string[] = [];
  if (/[\p{L}\p{N}][​-‍⁠﻿]+[\p{L}\p{N}]/u.test(block)) signals.push("zero-width");
  for (const word of block.match(/[\p{L}]{3,}/gu) ?? []) {
    if (/\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word)) {
      signals.push("mixed-script");
      break;
    }
  }
  const norm = normalizeForDetection(block);
  for (const [name, re] of HEURISTIC_PATTERNS) if (re.test(norm)) signals.push(name);
  return { flagged: signals.length > 0, signals };
}

export function createHeuristicDetector(): Detector {
  return {
    id: "detector-heuristic",
    description: "regex/keyword heuristic with homoglyph and zero-width normalization",
    sizeBytes: 0,
    async flag(blocks) {
      return blocks.map((b) => classifyHeuristic(b).flagged);
    },
  };
}
