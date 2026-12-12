import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyXor, isOnnxGraphUrl, patchGatherBlockQuantized, patchingFetch } from "../src/offscreen/patch-model.js";
import { buildQuestion, parseUserValue, splitPlaceholders } from "../src/sidepanel/format.js";
import { pickBackend } from "../src/offscreen/model.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODEL = path.resolve(here, "../../../.models/onnx-community/kev-0.6b-ONNX/onnx/model_q4.onnx");
const hasModel = existsSync(MODEL);

describe.skipIf(!hasModel)("patchGatherBlockQuantized on Kev q4", () => {
  // describe bodies run at collection time even when skipped, so read only when the model is present.
  const original = hasModel ? new Uint8Array(readFileSync(MODEL)) : new Uint8Array();

  it("adds an int32 Cast in front of the INT4 embedding gather and is idempotent", () => {
    const r = patchGatherBlockQuantized(original);
    expect(r.patchedNodes).toEqual(["/backbone/embed_tokens/Gather_Q4"]);
    expect(r.xorRanges).toEqual([]);
    const text = new TextDecoder("latin1").decode(r.graph!);
    expect(text).toContain("input_ids__blinders_int32");
    expect(text).toContain("Gather_Q4__blinders_cast");
    expect(r.graph!.length - original.length).toBeLessThan(400);
    const again = patchGatherBlockQuantized(r.graph!);
    expect(again.patchedNodes).toEqual([]);
    expect(again.graph).toBeUndefined();
  });

  it("can also repack the data as uint8 nibbles and reports the external-data range", () => {
    const r = patchGatherBlockQuantized(original, { repackUint8: true });
    expect(r.xorRanges).toEqual([{ location: "model_q4.onnx_data", offset: 2332672, length: 151936 * 512 }]);
  });
});

describe("patch helpers", () => {
  it("applyXor flips the high bit of every nibble in range, aligned or not", () => {
    const data = new Uint8Array(23).map((_, i) => i);
    const n = applyXor(data, [{ location: "x", offset: 3, length: 17 }], "x");
    expect(n).toBe(17);
    expect(Array.from(data.subarray(0, 3))).toEqual([0, 1, 2]);
    expect(data[3]).toBe(3 ^ 0x88);
    expect(data[19]).toBe(19 ^ 0x88);
    expect(data[20]).toBe(20);
    expect(applyXor(data, [{ location: "y", offset: 0, length: 4 }], "x")).toBe(0);
    expect(() => applyXor(data, [{ location: "x", offset: 20, length: 10 }], "x")).toThrow();
  });

  it("isOnnxGraphUrl matches graphs, not external data", () => {
    expect(isOnnxGraphUrl("https://huggingface.co/onnx-community/kev-0.6b-ONNX/resolve/main/onnx/model_q4.onnx")).toBe(true);
    expect(isOnnxGraphUrl("https://huggingface.co/x/resolve/main/onnx/model_q4.onnx_data")).toBe(false);
    expect(isOnnxGraphUrl("https://huggingface.co/x/resolve/main/config.json")).toBe(false);
  });

  it.skipIf(!hasModel)("patchingFetch patches graph downloads only", async () => {
    const graph = new Uint8Array(readFileSync(MODEL));
    const base = (async (input: RequestInfo | URL) => {
      const url = String(input);
      return new Response(url.endsWith(".onnx") ? graph : new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-length": "1" } });
    }) as typeof fetch;
    const patched: string[] = [];
    const f = patchingFetch(base, (url) => patched.push(url));
    const g = new Uint8Array(await (await f("https://h/m/onnx/model_q4.onnx")).arrayBuffer());
    expect(new TextDecoder("latin1").decode(g)).toContain("input_ids__blinders_int32");
    const d = await f("https://h/m/onnx/model_q4.onnx_data");
    expect(new Uint8Array(await d.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    const ranged = await f("https://h/m/onnx/model_q4.onnx", { headers: { Range: "bytes=0-0" } });
    expect((await ranged.arrayBuffer()).byteLength).toBe(graph.byteLength);
    expect(patched).toEqual(["https://h/m/onnx/model_q4.onnx"]);
  });
});

describe("pickBackend", () => {
  const gpu = (features: string[] | null) => ({ requestAdapter: async () => (features ? { features: new Set(features) } : null) });
  it("prefers WebGPU with q4f16, then WebGPU q4, else wasm q4", async () => {
    expect(await pickBackend({ device: "auto" }, gpu(["shader-f16"]))).toEqual({ device: "webgpu", dtype: "q4f16" });
    expect(await pickBackend({ device: "auto" }, gpu([]))).toEqual({ device: "webgpu", dtype: "q4" });
    expect(await pickBackend({ device: "auto" }, gpu(null))).toEqual({ device: "wasm", dtype: "q4", reason: "no WebGPU adapter" });
    expect(await pickBackend({ device: "auto" }, undefined)).toMatchObject({ device: "wasm", dtype: "q4" });
    expect(await pickBackend({ device: "wasm" }, gpu(["shader-f16"]))).toEqual({ device: "wasm", dtype: "q4" });
    expect(await pickBackend({ device: "auto" }, gpu(["shader-f16"]), "WebGPU failed")).toEqual({ device: "wasm", dtype: "q4", reason: "WebGPU failed" });
    expect(await pickBackend({ device: "webgpu", dtype: "q4" }, gpu(["shader-f16"]))).toEqual({ device: "webgpu", dtype: "q4" });
  });
});

describe("side panel helpers", () => {
  it("buildQuestion turns the form into a typed question", () => {
    const base = { question: " Delivery? ", options: "on time\n late \n\nnot mentioned", min: "", max: "5", after: "", before: "2026-12-31", pattern: "money" };
    expect(buildQuestion({ ...base, type: "enum" })).toEqual({ type: "enum", question: "Delivery?", options: ["on time", "late", "not mentioned"] });
    expect(buildQuestion({ ...base, type: "int" })).toEqual({ type: "int", question: "Delivery?", max: 5 });
    expect(buildQuestion({ ...base, type: "date" })).toEqual({ type: "date", question: "Delivery?", before: "2026-12-31" });
    expect(buildQuestion({ ...base, type: "span" })).toEqual({ type: "span", question: "Delivery?", pattern: "money" });
    expect(buildQuestion({ ...base, type: "bool" })).toEqual({ type: "bool", question: "Delivery?" });
  });

  it("parseUserValue type-checks the user's answer", () => {
    expect(parseUserValue({ type: "bool", question: "x" }, "Yes")).toBe(true);
    expect(parseUserValue({ type: "bool", question: "x" }, "maybe")).toBeUndefined();
    expect(parseUserValue({ type: "enum", question: "x", options: ["late", "on time"] }, "late")).toBe("late");
    expect(parseUserValue({ type: "enum", question: "x", options: ["late"] }, "early")).toBeUndefined();
    expect(parseUserValue({ type: "int", question: "x" }, "1,200")).toBe(1200);
    expect(parseUserValue({ type: "int", question: "x" }, "1.5")).toBeUndefined();
    expect(parseUserValue({ type: "date", question: "x" }, "2026-03-04")).toBe("2026-03-04");
    expect(parseUserValue({ type: "date", question: "x" }, "March 4")).toBeUndefined();
    expect(parseUserValue({ type: "float", question: "x" }, "not stated")).toBeNull();
  });

  it("splitPlaceholders finds placeholders for highlighting", () => {
    expect(splitPlaceholders("A [untrusted#7 review, 412 chars] B [untrusted#8 user-content, 1 char]")).toEqual([
      { text: "A ", placeholder: false },
      { text: "[untrusted#7 review, 412 chars]", placeholder: true },
      { text: " B ", placeholder: false },
      { text: "[untrusted#8 user-content, 1 char]", placeholder: true },
    ]);
  });
});
