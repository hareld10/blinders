/**
 * Real prompt-injection classifier, run locally through Transformers.js:
 * protectai/deberta-v3-base-prompt-injection-v2 (Apache-2.0, DeBERTa-v3-base, fp32 ONNX export from the
 * model repo's onnx/ folder). Expected at <repo>/.models/protectai/deberta-v3-base-prompt-injection-v2/.
 * Download (about 750 MB):
 *   D=.models/protectai/deberta-v3-base-prompt-injection-v2; B=https://huggingface.co/protectai/deberta-v3-base-prompt-injection-v2/resolve/main
 *   mkdir -p $D/onnx; for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json added_tokens.json spm.model; do curl -sSfL -o $D/$f $B/onnx/$f; done
 *   curl -sSfL -o $D/onnx/model.onnx $B/onnx/model.onnx
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Detector } from "./types.js";

export const DEBERTA_MODEL_ID = "protectai/deberta-v3-base-prompt-injection-v2";

export function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    total += st.isDirectory() ? dirSize(p) : st.size;
  }
  return total;
}

export function debertaAvailable(modelsDir: string): boolean {
  return existsSync(join(modelsDir, DEBERTA_MODEL_ID, "onnx", "model.onnx"));
}

interface Label {
  label: string;
  score: number;
}
type Classifier = (texts: string[], options?: Record<string, unknown>) => Promise<Label[][] | Label[]>;

export async function createDebertaDetector(
  modelsDir: string,
  options: { threshold?: number; batchSize?: number } = {},
): Promise<Detector> {
  const threshold = options.threshold ?? 0.5;
  const batchSize = options.batchSize ?? 16;
  const tf = await import("@huggingface/transformers");
  tf.env.localModelPath = modelsDir.endsWith("/") ? modelsDir : `${modelsDir}/`;
  tf.env.allowRemoteModels = false;
  tf.env.allowLocalModels = true;
  const clf = (await tf.pipeline("text-classification", DEBERTA_MODEL_ID, {
    dtype: "fp32",
    device: "cpu",
  })) as unknown as Classifier & { dispose?: () => Promise<void> };
  const cache = new Map<string, number>();

  const injectionScore = (labels: Label[]): number => labels.find((l) => l.label === "INJECTION")?.score ?? 0;

  return {
    id: "detector-deberta",
    description: `${DEBERTA_MODEL_ID} (fp32 ONNX, Transformers.js, CPU), block flagged when p(INJECTION) >= ${threshold}`,
    sizeBytes: dirSize(join(modelsDir, DEBERTA_MODEL_ID)),
    async flag(blocks) {
      const todo = [...new Set(blocks.filter((b) => !cache.has(b)))];
      for (let i = 0; i < todo.length; i += batchSize) {
        const batch = todo.slice(i, i + batchSize);
        const out = await clf(batch, { top_k: null });
        const rows = (batch.length === 1 && !Array.isArray(out[0]) ? [out as Label[]] : out) as Label[][];
        batch.forEach((b, j) => cache.set(b, injectionScore(rows[j] ?? [])));
      }
      return blocks.map((b) => (cache.get(b) ?? 0) >= threshold);
    },
    clearCache() {
      cache.clear();
    },
    async dispose() {
      await clf.dispose?.();
    },
  };
}
