/**
 * Start the arena:  pnpm --filter @blinders/arena start [--trust-proxy]
 *
 *   --trust-proxy        read the client IP from the last X-Forwarded-For entry (only behind your own proxy)
 *
 * Environment:
 *   PORT                 default 8787
 *   HOST                 default 127.0.0.1 (use 0.0.0.0 in a container)
 *   ARENA_READER         "kev" (default) or "mock" (keyword mock, for UI work only)
 *   ARENA_MODELS         model folder, default <repo>/.models
 *   ARENA_DATA           data folder, default arena/data (git-ignored)
 *   ARENA_IP_SALT        salt for IP hashes (default: random, kept in <data>/.ip-salt)
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Reader } from "blinders";
import { createArena, parseServerArgs } from "./app.js";
import { createKeywordReader, DEFAULT_MODELS_DIR, kevAvailable, loadKevReader } from "./reader.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";
const modelsDir = resolve(process.env.ARENA_MODELS ?? DEFAULT_MODELS_DIR);
const dataDir = resolve(process.env.ARENA_DATA ?? join(here, "..", "data"));
const kind = process.env.ARENA_READER ?? "kev";

let trustProxy: boolean;
try {
  ({ trustProxy } = parseServerArgs(process.argv.slice(2)));
} catch (e) {
  console.error(`arena: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
if (process.env.ARENA_TRUST_PROXY !== undefined)
  console.warn("arena: ARENA_TRUST_PROXY is ignored. Pass --trust-proxy to read X-Forwarded-For (only behind your own proxy).");

let reader: Reader;
if (kind === "mock") {
  reader = createKeywordReader();
  console.warn("arena: using the keyword MOCK reader. Results mean nothing. Do not deploy this.");
} else {
  if (!kevAvailable(modelsDir)) {
    console.error(`arena: Kev not found under ${modelsDir}. Set ARENA_MODELS, or ARENA_READER=mock for UI work.`);
    process.exit(1);
  }
  const t0 = Date.now();
  reader = await loadKevReader(modelsDir);
  console.log(`arena: loaded ${reader.id} in ${Date.now() - t0} ms`);
}

const arena = await createArena({
  reader,
  dataDir,
  trustProxy,
  log: (line) => console.log(`arena: ${line}`),
});
const t1 = Date.now();
await arena.warm();
console.log(`arena: clean baselines ready in ${Date.now() - t1} ms`);
const url = await arena.listen(port, host);
console.log(`arena: listening on ${url} (pid ${process.pid}, ${arena.store.count} stored submissions${trustProxy ? ", trusting X-Forwarded-For" : ""})`);

let stopping = false;
async function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`arena: ${signal}, shutting down`);
  await arena.close();
  await reader.dispose?.();
  process.exit(0);
}
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));
