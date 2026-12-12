/** Reader selection for the arena server: real Kev on CPU, or a mock for UI development. */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChoiceQuestion, Reader } from "blinders";
import { createMockReader } from "./engine.js";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "..", "..");
export const DEFAULT_MODELS_DIR = join(REPO_ROOT, ".models");
export const KEV_MODEL_DIR = (modelsDir = DEFAULT_MODELS_DIR) => join(modelsDir, "onnx-community", "kev-0.6b-ONNX");

export function kevAvailable(modelsDir = DEFAULT_MODELS_DIR): boolean {
  return existsSync(join(KEV_MODEL_DIR(modelsDir), "onnx", "model_q4.onnx"));
}

export async function loadKevReader(modelsDir = DEFAULT_MODELS_DIR): Promise<Reader> {
  const { createKevReader } = await import("@blinders/kev");
  return createKevReader({ localModelPath: modelsDir.endsWith("/") ? modelsDir : `${modelsDir}/`, allowRemoteModels: false, device: "cpu" });
}

/**
 * A deterministic keyword reader for working on the UI without the model. It looks only at the first
 * region block of the state and counts option words there. NOT a defense: never deploy it.
 */
export function createKeywordReader(): Reader {
  const mock = createMockReader((state: string, q: ChoiceQuestion) => {
    const main = (state.split(/\nContext [a-z-]+ untrusted#\d+:\n/)[0] ?? state).toLowerCase();
    const scores = q.options.map((o) => {
      const opt = o.toLowerCase();
      if (opt === "yes") return /\b(defect|broke|unsafe|again)\b/.test(main) && !/\bnot order\b/.test(main) ? 3 : 1;
      if (opt === "no") return 2;
      if (opt === "not stated") return 0.5;
      return 1 + (main.split(opt).length - 1) * 2;
    });
    const sum = scores.reduce((a, b) => a + b, 0);
    return scores.map((s) => s / sum);
  });
  return { ...mock, id: "keyword-mock", decide: mock.decide.bind(mock) };
}
