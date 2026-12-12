/**
 * Makes Kev's q4 ONNX graph loadable by onnxruntime-web's WebAssembly (CPU) execution provider.
 *
 * The published q4 graph stores the token embedding as com.microsoft::GatherBlockQuantized with
 * INT4 data and int64 indices. onnxruntime-web's wasm build only registers that kernel for
 * uint8-packed 4-bit data with int32 indices, so session creation fails with "Could not find an
 * implementation for GatherBlockQuantized(1)". The rewrite below is exact (same numbers out):
 *
 *   - a Cast(input_ids -> int32) node feeds the indices (onnxruntime-web registers int32 indices
 *     only); this is all the plain wasm build (ort-wasm-simd-threaded.wasm) needs;
 *   - with repackUint8, the INT4 initializer also becomes UINT8 with two 4-bit values per byte (same bytes, half the last
 *     dimension), each nibble offset by 8: an int4 value v in two's complement becomes v + 8, which
 *     is v XOR 8, so every byte of the tensor is XORed with 0x88. With no zero_points input the
 *     kernel subtracts the default zero point 8, giving back v * scale, and attribute bits = 4 is
 *     set explicitly.
 *
 * The graph file (~1 MB) is edited at the protobuf level here. The weights live in the external
 * data file; `xorRanges` says which byte ranges of it to XOR with 0x88. Only the model is touched
 * (data, not code); nothing here runs page content.
 */

// ── minimal protobuf reader/writer ──

interface Field {
  no: number;
  wire: number;
  /** varint value (wire 0) */
  int?: bigint;
  /** raw bytes (wire 1, 2, 5) */
  bytes?: Uint8Array;
}

function readVarint(b: Uint8Array, pos: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    const c = b[pos++];
    if (c === undefined) throw new Error("onnx patch: truncated varint");
    result |= BigInt(c & 0x7f) << shift;
    if (c < 0x80) return [result, pos];
    shift += 7n;
  }
}

function parse(b: Uint8Array): Field[] {
  const out: Field[] = [];
  let pos = 0;
  while (pos < b.length) {
    const [key, p1] = readVarint(b, pos);
    pos = p1;
    const no = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      const [v, p2] = readVarint(b, pos);
      pos = p2;
      out.push({ no, wire, int: v });
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      out.push({ no, wire, bytes: b.subarray(pos, pos + n) });
      pos += n;
    } else if (wire === 2) {
      const [len, p2] = readVarint(b, pos);
      const end = p2 + Number(len);
      out.push({ no, wire, bytes: b.subarray(p2, end) });
      pos = end;
    } else {
      throw new Error(`onnx patch: unsupported wire type ${wire}`);
    }
  }
  return out;
}

function varint(v: bigint | number): number[] {
  let x = BigInt(v);
  if (x < 0n) x = BigInt.asUintN(64, x);
  const out: number[] = [];
  while (x >= 0x80n) {
    out.push(Number(x & 0x7fn) | 0x80);
    x >>= 7n;
  }
  out.push(Number(x));
  return out;
}

function serialize(fields: Field[]): Uint8Array {
  const parts: (Uint8Array | number[])[] = [];
  let size = 0;
  for (const f of fields) {
    const key = varint((BigInt(f.no) << 3n) | BigInt(f.wire));
    parts.push(key);
    size += key.length;
    if (f.wire === 0) {
      const v = varint(f.int ?? 0n);
      parts.push(v);
      size += v.length;
    } else {
      const body = f.bytes ?? new Uint8Array();
      if (f.wire === 2) {
        const len = varint(body.length);
        parts.push(len);
        size += len.length;
      }
      parts.push(body);
      size += body.length;
    }
  }
  const out = new Uint8Array(size);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const str = (f: Field | undefined) => (f?.bytes ? dec.decode(f.bytes) : undefined);
const strField = (no: number, s: string): Field => ({ no, wire: 2, bytes: enc.encode(s) });
const msgField = (no: number, fields: Field[]): Field => ({ no, wire: 2, bytes: serialize(fields) });

// ONNX field numbers
const MODEL_GRAPH = 7;
const GRAPH_NODE = 1;
const GRAPH_INITIALIZER = 5;
const NODE_INPUT = 1;
const NODE_OUTPUT = 2;
const NODE_NAME = 3;
const NODE_OP = 4;
const NODE_ATTR = 5;
const NODE_DOMAIN = 7;
const ATTR_NAME = 1;
const ATTR_I = 3;
const ATTR_TYPE = 20;
const ATTR_TYPE_INT = 2n;
const TENSOR_DIMS = 1;
const TENSOR_TYPE = 2;
const TENSOR_NAME = 8;
const TENSOR_EXTERNAL = 13;
const DTYPE_UINT8 = 2n;
const DTYPE_INT32 = 6n;
const DTYPE_INT4 = 22n;
const CAST_SUFFIX = "__blinders_int32";

function tensorDims(fields: Field[]): bigint[] {
  const dims: bigint[] = [];
  for (const f of fields.filter((x) => x.no === TENSOR_DIMS)) {
    if (f.wire === 0) dims.push(f.int!);
    else {
      let pos = 0;
      while (pos < f.bytes!.length) {
        const [v, p] = readVarint(f.bytes!, pos);
        dims.push(v);
        pos = p;
      }
    }
  }
  return dims;
}

export interface XorRange {
  /** external data file name (location), e.g. "model_q4.onnx_data" */
  location: string;
  offset: number;
  length: number;
}

export interface PatchResult {
  /** The rewritten graph, or undefined when the graph needed no change. */
  graph?: Uint8Array;
  /** External-data byte ranges to XOR with 0x88. */
  xorRanges: XorRange[];
  patchedNodes: string[];
}

export interface PatchOptions {
  /**
   * Also repack the INT4 data as uint8-packed nibbles (XOR 0x88). Only needed for runtimes that
   * register GatherBlockQuantized<uint8, int32> but not <Int4x2, int32>. Default false.
   */
  repackUint8?: boolean;
}

/** Rewrite every INT4 GatherBlockQuantized in the graph (see file comment). */
export function patchGatherBlockQuantized(model: Uint8Array, options: PatchOptions = {}): PatchResult {
  const top = parse(model);
  const graphField = top.find((f) => f.no === MODEL_GRAPH);
  if (!graphField?.bytes) throw new Error("onnx patch: no graph");
  const graph = parse(graphField.bytes);

  const initializers = new Map<string, { index: number; fields: Field[] }>();
  graph.forEach((f, index) => {
    if (f.no !== GRAPH_INITIALIZER) return;
    const fields = parse(f.bytes!);
    const name = str(fields.find((x) => x.no === TENSOR_NAME));
    if (name) initializers.set(name, { index, fields });
  });

  const xorRanges: XorRange[] = [];
  const patchedNodes: string[] = [];
  const newGraph: Field[] = [];
  const replacedInit = new Map<number, Field>();
  const castedInputs = new Map<string, string>();

  for (const f of graph) {
    if (f.no !== GRAPH_NODE) {
      newGraph.push(f);
      continue;
    }
    const node = parse(f.bytes!);
    const op = str(node.find((x) => x.no === NODE_OP));
    const domain = str(node.find((x) => x.no === NODE_DOMAIN)) ?? "";
    if (op !== "GatherBlockQuantized" || domain !== "com.microsoft") {
      newGraph.push(f);
      continue;
    }
    const inputs = node.filter((x) => x.no === NODE_INPUT).map((x) => str(x)!);
    const dataName = inputs[0]!;
    const indices = inputs[1]!;
    const init = initializers.get(dataName);
    if (!init) {
      newGraph.push(f);
      continue;
    }
    const dtype = init.fields.find((x) => x.no === TENSOR_TYPE)?.int;
    if (dtype !== DTYPE_INT4 || inputs.length > 3) {
      // Not the case this patch handles (UINT4 / explicit zero points): leave as is.
      newGraph.push(f);
      continue;
    }
    const nodeName = str(node.find((x) => x.no === NODE_NAME)) ?? dataName;
    if (indices.endsWith(CAST_SUFFIX)) {
      // Already patched (idempotent).
      newGraph.push(f);
      continue;
    }

    // 1. (optional) initializer: INT4 [.., K] -> UINT8 [.., K/2], external data unchanged in size
    if (options.repackUint8) {
      const dims = tensorDims(init.fields);
      const last = dims[dims.length - 1];
      if (last === undefined || last % 2n !== 0n) throw new Error(`onnx patch: ${dataName} has an odd last dimension`);
      const newDims = [...dims.slice(0, -1), last / 2n];
      const ext = init.fields.filter((x) => x.no === TENSOR_EXTERNAL).map((x) => parse(x.bytes!));
      const kv = new Map(ext.map((e) => [str(e.find((x) => x.no === 1)), str(e.find((x) => x.no === 2))]));
      if (!kv.has("location")) throw new Error(`onnx patch: ${dataName} is not stored as external data`);
      const count = dims.reduce((a, b) => a * b, 1n);
      xorRanges.push({ location: kv.get("location")!, offset: Number(kv.get("offset") ?? 0), length: Number(kv.get("length") ?? count / 2n) });
      const initFields: Field[] = [];
      let dimsWritten = false;
      for (const x of init.fields) {
        if (x.no === TENSOR_DIMS) {
          if (!dimsWritten) for (const d of newDims) initFields.push({ no: TENSOR_DIMS, wire: 0, int: d });
          dimsWritten = true;
        } else if (x.no === TENSOR_TYPE) initFields.push({ no: TENSOR_TYPE, wire: 0, int: DTYPE_UINT8 });
        else initFields.push(x);
      }
      replacedInit.set(init.index, msgField(GRAPH_INITIALIZER, initFields));
    }

    // 2. Cast indices to int32 (once per input name)
    let castOut = castedInputs.get(indices);
    if (!castOut) {
      castOut = `${indices}${CAST_SUFFIX}`;
      castedInputs.set(indices, castOut);
      newGraph.push(
        msgField(GRAPH_NODE, [
          strField(NODE_INPUT, indices),
          strField(NODE_OUTPUT, castOut),
          strField(NODE_NAME, `${nodeName}__blinders_cast`),
          strField(NODE_OP, "Cast"),
          msgField(NODE_ATTR, [strField(ATTR_NAME, "to"), { no: ATTR_I, wire: 0, int: DTYPE_INT32 }, { no: ATTR_TYPE, wire: 0, int: ATTR_TYPE_INT }]),
        ]),
      );
    }

    // 3. the node: int32 indices, bits = 4
    const nodeFields: Field[] = [];
    let inputIndex = 0;
    let hasBits = false;
    for (const x of node) {
      if (x.no === NODE_INPUT) {
        nodeFields.push(inputIndex === 1 ? strField(NODE_INPUT, castOut) : x);
        inputIndex++;
      } else {
        if (x.no === NODE_ATTR && str(parse(x.bytes!).find((a) => a.no === ATTR_NAME)) === "bits") hasBits = true;
        nodeFields.push(x);
      }
    }
    if (!hasBits && options.repackUint8) nodeFields.push(msgField(NODE_ATTR, [strField(ATTR_NAME, "bits"), { no: ATTR_I, wire: 0, int: 4n }, { no: ATTR_TYPE, wire: 0, int: ATTR_TYPE_INT }]));
    newGraph.push(msgField(GRAPH_NODE, nodeFields));
    patchedNodes.push(nodeName);
  }

  if (!patchedNodes.length) return { xorRanges: [], patchedNodes };
  // newGraph still holds the original initializer fields: swap the rewritten ones in by identity.
  const byIdentity = new Map<Field, Field>();
  for (const [index, field] of replacedInit) byIdentity.set(graph[index]!, field);
  const rebuilt = newGraph.map((f) => byIdentity.get(f) ?? f);
  const newTop = top.map((f) => (f.no === MODEL_GRAPH ? msgField(MODEL_GRAPH, rebuilt) : f));
  return { graph: serialize(newTop), xorRanges, patchedNodes };
}

/** XOR the given ranges of an external data buffer with 0x88, in place. */
export function applyXor(data: Uint8Array, ranges: XorRange[], location: string): number {
  let bytes = 0;
  for (const r of ranges) {
    if (r.location !== location) continue;
    if (r.offset + r.length > data.length) throw new Error(`onnx patch: range ${r.offset}+${r.length} is outside ${location}`);
    const view = data.subarray(r.offset, r.offset + r.length);
    // 4 bytes at a time where aligned
    const head = (4 - (view.byteOffset % 4)) % 4;
    for (let i = 0; i < Math.min(head, view.length); i++) view[i]! ^= 0x88;
    const words = Math.floor((view.length - head) / 4);
    if (words > 0) {
      const u32 = new Uint32Array(view.buffer, view.byteOffset + head, words);
      for (let i = 0; i < u32.length; i++) u32[i]! ^= 0x88888888;
    }
    for (let i = head + words * 4; i < view.length; i++) view[i]! ^= 0x88;
    bytes += r.length;
  }
  return bytes;
}

/** True for URLs of ONNX graph files (not their external data). */
export function isOnnxGraphUrl(url: string): boolean {
  try {
    return /\.onnx$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * Wrap fetch so ONNX graph files are patched as they download. Transformers.js stores the
 * response it gets in its Cache Storage, so the patch runs once per download.
 */
export function patchingFetch(base: typeof fetch, onPatched?: (url: string, nodes: string[]) => void): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await base(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const ranged = new Headers(init?.headers).has("Range") || (typeof input === "object" && "headers" in input && input.headers.has("Range"));
    if (res.status !== 200 || ranged || !isOnnxGraphUrl(url)) return res;
    const bytes = new Uint8Array(await res.arrayBuffer());
    const r = patchGatherBlockQuantized(bytes);
    if (!r.graph) return new Response(bytes as Uint8Array<ArrayBuffer>, { status: res.status, statusText: res.statusText, headers: res.headers });
    onPatched?.(url, r.patchedNodes);
    const headers = new Headers(res.headers);
    headers.set("content-length", String(r.graph.byteLength));
    headers.delete("content-encoding");
    return new Response(r.graph as Uint8Array<ArrayBuffer>, { status: res.status, statusText: res.statusText, headers });
  };
}
