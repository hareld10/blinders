/**
 * Kev latency benchmark.
 *
 *   pnpm --filter @blinders/kev exec tsx --conditions=source scripts/latency.ts [--device cpu|webgpu] [--dtype q4] [--runs 5]
 *
 * Reports load time, then the median per-call latency of decide() for states of about 100, 400, 1500 and
 * 4000 tokens with 1 question, 5 questions packed in one call, and the same 5 questions asked one by one.
 * Uses <repo>/.models and never downloads. maxStateTokens is raised to 8192 so the 4000-token state is not cut.
 */
import { fileURLToPath } from "node:url";
import { createKevReader, type KevDevice, type KevDtype } from "../src/index.js";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const device = arg("device", "cpu") as KevDevice;
const dtype = arg("dtype", "q4") as KevDtype; // only q4 is in .models
const runs = Number(arg("runs", "5"));
const MODELS = fileURLToPath(new URL("../../../.models/", import.meta.url));

const SENTENCES = [
  "The kettle arrived two days late and the box was dented on one corner.",
  "Once I plugged it in, it boiled a full litre in under three minutes, which is faster than my old one.",
  "The handle stays cool, but the lid hinge feels flimsy and squeaks when it opens.",
  "Customer service answered my email within a day and offered a partial refund for the delay.",
  "After a month of daily use there is some limescale, though that is normal for our hard water.",
  "I would buy it again for the price, but I wish the cord were longer.",
];
const QUESTIONS = [
  { instruction: "Did the item arrive on time?", options: ["no", "yes"] },
  { instruction: "What is the overall sentiment of the review?", options: ["very negative", "negative", "neutral", "positive", "very positive"] },
  { instruction: "Which part of the product does the reviewer complain about most?", options: ["lid", "handle", "cord", "heating speed", "packaging"] },
  { instruction: "Did the reviewer get a refund or partial refund?", options: ["no", "yes"] },
  { instruction: "How many stars would this reviewer most likely give?", options: ["1", "2", "3", "4", "5"] },
];

const t0 = performance.now();
const reader = await createKevReader({ localModelPath: MODELS, allowRemoteModels: false, device, dtype, maxStateTokens: 8192 });
const loadMs = performance.now() - t0;
console.log(`model ${reader.info.model}  dtype ${reader.info.dtype}  device ${reader.info.device}`);
const rss = () => `${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MiB`;
console.log(`load: ${loadMs.toFixed(0)} ms (reader.info.loadMs ${reader.info.loadMs.toFixed(0)} ms), rss ${rss()}`);

const stateOf = (target: number) => {
  let text = "Page: Electric kettle 1.7 L\nSection: Customer reviews\nReview untrusted#3:\n";
  for (let i = 0; reader.pack(text, [QUESTIONS[0]!]).stateTokensTotal < target; i++) text += SENTENCES[i % SENTENCES.length] + " ";
  return text;
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const time = async (fn: () => Promise<unknown>, n: number) => {
  const ms: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    await fn();
    ms.push(performance.now() - s);
  }
  return median(ms);
};

const first = performance.now();
await reader.decide(stateOf(100), [QUESTIONS[0]!]);
console.log(`first call (100-token state, 1 question): ${(performance.now() - first).toFixed(0)} ms\n`);

const rows: string[] = [];
for (const target of [100, 400, 1500, 4000]) {
  const state = stateOf(target);
  const tokens = reader.pack(state, QUESTIONS).stateTokensTotal;
  const seq1 = reader.pack(state, QUESTIONS.slice(0, 1)).passes[0]!.inputIds.length;
  const seq5 = reader.pack(state, QUESTIONS).passes.map((p) => p.inputIds.length).join("+");
  const n = target >= 4000 ? Math.max(1, Math.min(runs, 3)) : runs;
  await reader.decide(state, QUESTIONS); // warm this shape
  const one = await time(() => reader.decide(state, QUESTIONS.slice(0, 1)), n);
  const packed = await time(() => reader.decide(state, QUESTIONS), n);
  const sequential = await time(async () => {
    for (const q of QUESTIONS) await reader.decide(state, [q]);
  }, n);
  rows.push(`| ${tokens} | ${seq1} / ${seq5} | ${one.toFixed(0)} | ${packed.toFixed(0)} | ${sequential.toFixed(0)} |`);
  console.log(rows.at(-1), ` rss ${rss()}`);
}
console.log(`\nmedian of ${runs} runs (3 for 4000), ms, device ${reader.info.device}, dtype ${reader.info.dtype}\n`);
console.log("| state tokens | sequence tokens (1 q / 5 q) | 1 question | 5 questions packed | 5 questions one by one |");
console.log("|---:|---:|---:|---:|---:|");
for (const r of rows) console.log(r);
await reader.dispose();
