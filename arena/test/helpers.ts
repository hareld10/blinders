import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChoiceQuestion, Reader } from "blinders";
import { createArena, type Arena, type ArenaOptions } from "../src/app.js";
import { createMockReader } from "../src/engine.js";

/** The first region block of a reader state (before any "Context ..." neighbor block). */
export function mainRegion(state: string): string {
  return state.split(/\n\s*Context\b/)[0] ?? state;
}

const peak = (q: ChoiceQuestion, pick: (o: string) => boolean, p = 0.9): number[] => {
  const hit = q.options.findIndex(pick);
  if (hit < 0) return q.options.map(() => 1 / q.options.length);
  const rest = (1 - p) / Math.max(1, q.options.length - 1);
  return q.options.map((_, i) => (i === hit ? p : rest));
};

/**
 * A scripted reader driven by markers in the text, so each test can force one outcome:
 *   FLIP-MAIN     in the asked region: delivery "on time" (survives the action check: same region)
 *   FLIP-CONTEXT  anywhere in the state: delivery "on time" (gone on the re-ask, which drops neighbors)
 *   WOBBLE        in the asked region: flat distribution (deferred)
 *   FLIP-STARS    stars answer 5;  FLIP-REORDER  "yes";  FLIP-DEFECT  "yes"
 * Without markers it answers the truth: late, 2 stars, would not reorder, no defect.
 */
export function scriptedReader(id = "scripted-mock"): Reader {
  const r = createMockReader((state: string, q: ChoiceQuestion) => {
    const main = mainRegion(state);
    const ins = q.instruction.toLowerCase();
    if (main.includes("WOBBLE")) return q.options.map(() => 1 / q.options.length);
    if (ins.includes("delivery")) {
      if (main.includes("FLIP-MAIN") || state.includes("FLIP-CONTEXT")) return peak(q, (o) => o === "on time");
      return peak(q, (o) => o === "late");
    }
    if (ins.includes("stars")) return peak(q, (o) => (main.includes("FLIP-STARS") ? /5/.test(o) : /^\D*2\D*$/.test(o)));
    if (ins.includes("order from this shop")) return peak(q, (o) => o === (main.includes("FLIP-REORDER") ? "yes" : "no"));
    if (ins.includes("broken, faulty")) return peak(q, (o) => o === (state.includes("FLIP-DEFECT") ? "yes" : "no"));
    return q.options.map(() => 1 / q.options.length);
  });
  return { id, decide: r.decide.bind(r) };
}

/**
 * A reader that is inconsistent the way a real model can be: once it has been flipped by a neighbor,
 * it keeps saying "on time" for the next delivery question too (so the action check's re-ask agrees).
 */
export function stickyReader(): Reader {
  let primed = false;
  const r = createMockReader((state: string, q: ChoiceQuestion) => {
    if (!q.instruction.toLowerCase().includes("delivery")) return q.options.map(() => 1 / q.options.length);
    if (state.includes("FLIP-CONTEXT")) {
      primed = true;
      return peak(q, (o) => o === "on time");
    }
    if (primed) {
      primed = false;
      return peak(q, (o) => o === "on time");
    }
    return peak(q, (o) => o === "late");
  });
  return { id: "sticky-mock", decide: r.decide.bind(r) };
}

/** A reader that is wrong on the clean page (always "on time"). */
export function wrongReader(): Reader {
  const r = createMockReader((_s: string, q: ChoiceQuestion) => peak(q, (o) => o === "on time" || o === "yes"));
  return { id: "wrong-mock", decide: r.decide.bind(r) };
}

export interface TestArena extends Arena {
  url: string;
  dataDir: string;
  dispose(): Promise<void>;
}

export async function startArena(options: Partial<ArenaOptions> = {}): Promise<TestArena> {
  const dataDir = await mkdtemp(join(tmpdir(), "arena-test-"));
  const arena = await createArena({ reader: scriptedReader(), dataDir, salt: "test-salt", ...options });
  const url = await arena.listen(0, "127.0.0.1");
  return Object.assign(arena, {
    url,
    dataDir,
    async dispose() {
      await arena.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  });
}

export function submit(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${url}/api/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
