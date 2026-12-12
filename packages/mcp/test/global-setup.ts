/**
 * The server injects packages/core/dist/blinders.iife.js into the isolated world. Build it when it
 * is missing or older than core's sources, so tests always run against the current mask.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const core = fileURLToPath(new URL("../../core", import.meta.url));
const bundle = join(core, "dist", "blinders.iife.js");

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs);
  }
  return newest;
}

export default function setup(): void {
  if (existsSync(bundle) && statSync(bundle).mtimeMs >= newestMtime(join(core, "src"))) return;
  execFileSync("pnpm", ["--filter", "blinders", "build"], { cwd: core, stdio: "inherit" });
}
