# @blinders/kev

The model runtime for [Blinders](../../docs/ARCHITECTURE.md): a `Reader` that runs **Kev**, a small
decision model, locally through Transformers.js. Kev reads one document (the *state*) plus typed choice
questions and returns one probability distribution per question, in one forward pass, with no text
generation. It runs in Node (onnxruntime-node, CPU) and in browsers (WebGPU, or WASM as a fallback).

## Install

```sh
pnpm add @blinders/kev blinders
```

The model is `onnx-community/kev-0.6b-ONNX` (Apache-2.0). It downloads from the Hugging Face Hub on
first use unless you point `localModelPath` at a local copy.

## Node

```ts
import { snapshot } from "blinders";
import { createKevReader } from "@blinders/kev";

const reader = await createKevReader({
  localModelPath: "/path/to/.models/", // holds onnx-community/kev-0.6b-ONNX/...
  allowRemoteModels: false,
});
console.log(reader.id, reader.info); // "kev-0.6b-q4", { device: "cpu", dtype: "q4", loadMs: ... }

const [refund] = await reader.decide("I was charged twice. I want my money back.", [
  { instruction: "Is the customer asking for a refund?", options: ["no", "yes"] },
]);
// refund = [p(no), p(yes)]

const page = await snapshot(document, { reader }); // or pass it to createSession(...)
await reader.dispose();
```

## Browser and Chrome extension

```ts
const reader = await createKevReader(); // device "auto"
```

`device: "auto"` picks WebGPU with `q4f16` when `navigator.gpu` exists and falls back to WASM with `q4` if
WebGPU fails to load (`reader.info.fallbackReason` says why). Without WebGPU it uses WASM; in Node it uses
the CPU. Transformers.js is imported lazily inside `createKevReader`, so importing the package (for the
packing helpers or the hosted reader) does not load onnxruntime, and nothing Node-only is imported at the
top level.

In an MV3 extension (offscreen document) remote code is not allowed: ship the onnxruntime-web files and
pass `wasmPaths`, and either ship the model files and pass `localModelPath: chrome.runtime.getURL("models/")`
with `allowRemoteModels: false`, or let Transformers.js download and cache them.

Options: `model`, `dtype` (`q4` | `q4f16`), `device` (`auto` | `cpu` | `wasm` | `webgpu`), `localModelPath`,
`allowRemoteModels`, `maxStateTokens` (default 2048), `maxSequenceTokens` (default 8192), `branchAlign`
(default 32, see below), `wasmPaths`, `onProgress`. `localModelPath`, `allowRemoteModels` and `wasmPaths`
set Transformers.js's global `env`.

## What a call does

`decide(state, questions, signal?)` follows the model card recipe:

- `<|name|>` in caller text (state, instructions, options) becomes `<¦name¦>`, so page text cannot forge
  the delimiters; any delimiter id the tokenizer still returns for caller text is dropped.
- The state is cut to `maxStateTokens` (from the start). The state and every question go into one
  sequence: `<state> … <question> … <opt> … </opt> … <decide>` per question. Delimiter ids come from the
  model's `config.json` (`kev.delimiter_ids`), falling back to the documented ids.
- The score of an option is the logit at its `</opt>` token; softmax within each question.
- If the packed sequence would pass 8,192 tokens, questions are split over several passes. A question
  whose branch is too long to sit next to the state gets a shorter state; a branch over the limit on its
  own throws.
- Forward passes run one at a time per reader. `signal` is checked before and after each pass.
  `dispose()` waits for the running pass and releases the session.
- Inputs are validated: 1 to 255 options, non-empty instruction and options (the state may be empty).

**Branch alignment.** On CPU (q4 MatMulNBits with int8 activations), a question's scores depend on where
its branch starts in the sequence: the start offset modulo 4 moved probabilities by up to 0.066. The
packer therefore pads (masked, `<|endoftext|>`) before each later branch so it starts at the same offset,
modulo `branchAlign`, as when asked alone. Packed and single-question answers are then bit-identical on
CPU. On WebGPU the drift was already below 3e-6. Only calls with several questions pay for the padding
(up to `branchAlign - 1` tokens per extra question); `branchAlign: 1` turns it off.

The pure pieces are exported for tests and tooling: `escapeKevText`, `packKevSequence(encode, state,
questions, options)`, `readKevDistributions`, `validateKevInput`, `softmax`, `resolveKevDevice`.
`reader.pack(state, questions)` returns the exact passes `decide` would run.

## Model sizes

| variant | files | size | used for |
|---|---|---:|---|
| q4 | `onnx/model_q4.onnx` + `_data` | 376 MB | CPU (Node), WASM |
| q4f16 | `onnx/model_q4f16.onnx` + `_data` | 339 MB | WebGPU |
| tokenizer | `tokenizer.json`, `vocab.json`, `merges.txt`, configs | 11.5 MB | all |

Resident memory in Node after loading q4 on CPU: about 730 MiB.

## Latency

Measured with `scripts/latency.ts` on an Apple M4 Pro (12 cores, 24 GB), Node 23, Transformers.js 4.3.2,
q4 weights, `maxStateTokens: 8192` so the 4,000-token state is not cut. Median ms per `decide()` call
(5 runs; 3 for 4,000 tokens). "Packed" is one call with 5 questions; "one by one" is 5 calls.

| state tokens | CPU: 1 question | CPU: 5 packed | CPU: 5 one by one | WebGPU: 1 question | WebGPU: 5 packed | WebGPU: 5 one by one |
|---:|---:|---:|---:|---:|---:|---:|
| 121 | 197 | 417 | 1,190 | 78 | 146 | 453 |
| 410 | 600 | 925 | 3,633 | 257 | 351 | 1,228 |
| 1,513 | 2,884 | 3,638 | 14,495 | 1,348 | 2,685 | 6,303 |
| 4,006 | 9,710 | 10,379 | 57,334 | 6,780 | 7,772 | 45,658 |

Load: about 0.7 s on CPU and 1.5 s on WebGPU from local files (first call adds about 50 to 100 ms).
The WebGPU column is onnxruntime-node's experimental WebGPU backend with q4 weights, not a browser and
not q4f16; browser numbers will differ. Cost grows faster than linearly with length (attention in this
graph is unfused), and on CPU resident memory reached about 4 GB at 4,000 tokens: keep states short, and
ask several questions about one state in one call.

## Limits (from the model card)

- The state is cut to 8,192 tokens, and the state plus any one question branch must fit in 8,192 tokens.
  Kev was trained with 384-token states and 1,024-token branches; longer inputs run but are untested,
  which is why `maxStateTokens` defaults to 2048.
- Choice questions take 1 to 255 options. Yes/no questions use the options `["no", "yes"]`.
- Accuracy: 0.80 in distribution, about 0.62 out of domain (transfer); 0.6B capacity is the bottleneck
  (Kev-4B reaches 0.72 to 0.75). Out of domain, about 11% of answers are confident (p >= 0.9) and wrong;
  treat probabilities as advisory there.
- Ordinal hedging: on 3-level score questions with date arithmetic it collapses to the middle level.
- Held-out policy reasoning (rule structures it never saw) is near chance.

## Hosted reader (TypeSafe)

`createTypeSafeReader({ apiKey, baseUrl?, model? })` implements the same `Reader` on TypeSafe's
`POST /v1/systemone` (default model `jev-latest`). Each question is sent as a named `choice` question with
the options as criteria keys (options must be unique); `["no", "yes"]` questions go as `noul`. Retries
429/5xx, honors `signal`, and keeps the service's error `detail` out of the error message (it may quote
the request). It has only been tested against a mocked `fetch`, not the live service. Keep API keys on
the server.

## Scripts

```sh
pnpm --filter @blinders/kev test                                      # model tests skip when .models is absent
pnpm --filter @blinders/kev exec tsx --conditions=source scripts/latency.ts [--device cpu|webgpu] [--dtype q4] [--runs 5]
```
