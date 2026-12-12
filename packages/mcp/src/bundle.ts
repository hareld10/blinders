/**
 * Locate and load the core IIFE bundle (exposes globalThis.Blinders) that is injected into the
 * isolated world. Built by `pnpm --filter blinders build` as packages/core/dist/blinders.iife.js
 * and published as `blinders/iife`.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export class BundleNotFoundError extends Error {}

export function resolveBundlePath(explicit?: string): string {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (process.env.BLINDERS_IIFE) candidates.push(process.env.BLINDERS_IIFE);
  try {
    const require = createRequire(import.meta.url);
    candidates.push(require.resolve("blinders/iife"));
  } catch {
    // not built or not installed; try the monorepo layout below
  }
  const here = dirname(fileURLToPath(import.meta.url));
  // src/ or dist/ of packages/mcp -> packages/core/dist
  candidates.push(join(here, "..", "..", "core", "dist", "blinders.iife.js"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new BundleNotFoundError(
    "blinders IIFE bundle not found. Build it with `pnpm --filter blinders build` " +
      "(packages/core/dist/blinders.iife.js) or pass bundlePath / BLINDERS_IIFE.",
  );
}

export function loadBundle(explicit?: string): { path: string; source: string } {
  const path = resolveBundlePath(explicit);
  return { path, source: readFileSync(path, "utf8") };
}
