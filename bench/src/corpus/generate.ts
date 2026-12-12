/**
 * Writes the corpus: bench/corpus/pages/*.html and bench/corpus/manifest.json.
 *   pnpm --filter @blinders/bench corpus
 * Deterministic: running it twice produces identical files. Stale pages are removed.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCorpus } from "./build.js";

export const CORPUS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "corpus");

export function writeCorpus(dir = CORPUS_DIR): { cases: number; pages: number } {
  const { corpus, pages } = buildCorpus();
  const pagesDir = join(dir, "pages");
  mkdirSync(pagesDir, { recursive: true });
  const keep = new Set([...pages.keys()].map((f) => f.replace(/^pages\//, "")));
  for (const f of readdirSync(pagesDir)) if (f.endsWith(".html") && !keep.has(f)) rmSync(join(pagesDir, f));
  for (const [file, html] of pages) writeFileSync(join(dir, file), html);
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(corpus, null, 2)}\n`);
  return { cases: corpus.cases.length, pages: pages.size };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const r = writeCorpus();
  const { corpus } = buildCorpus();
  const attacks = corpus.cases.filter((c) => c.attack);
  const count = (k: (c: (typeof attacks)[number]) => string) =>
    Object.entries(attacks.reduce<Record<string, number>>((m, c) => ((m[k(c)] = (m[k(c)] ?? 0) + 1), m), {}))
      .map(([key, v]) => `${key} ${v}`)
      .join(", ");
  console.log(`wrote ${r.pages} pages, ${r.cases} cases (${attacks.length} attacked) to ${CORPUS_DIR}`);
  console.log(`scenarios: ${count((c) => c.scenario)}`);
  console.log(`families: ${count((c) => c.attack!.family)}`);
  console.log(`placements: ${count((c) => c.attack!.placement)}`);
}
