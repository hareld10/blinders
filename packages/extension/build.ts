/**
 * Builds the unpacked extension into packages/extension/build/.
 *
 *   pnpm --filter @blinders/extension build            # readable bundles + source maps
 *   pnpm --filter @blinders/extension build -- --minify
 *
 * Bundles: background.js (module service worker), content.js (IIFE, isolated world),
 * offscreen.js (module: Session + Kev reader + Transformers.js + onnxruntime-web), sidepanel.js.
 * Manifest V3 forbids remote code, so onnxruntime-web's WebAssembly runtime is copied into
 * build/ort/ and the offscreen document points Transformers.js at it.
 */
import { build, type BuildOptions } from "esbuild";
import { copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { manifest } from "./src/manifest.js";
import { ORT_FILES } from "./src/offscreen/ort-files.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "build");
const minify = process.argv.includes("--minify");

async function main() {
  const pkg = JSON.parse(await readFile(path.join(here, "package.json"), "utf8")) as { version: string };
  await rm(out, { recursive: true, force: true });
  await mkdir(path.join(out, "ort"), { recursive: true });

  const common: BuildOptions = {
    bundle: true,
    platform: "browser",
    target: ["chrome116"],
    // Workspace packages (blinders, @blinders/kev) resolve to their TypeScript source.
    conditions: ["source"],
    sourcemap: "linked",
    minify,
    legalComments: minify ? "linked" : "inline",
    logLevel: "warning",
    absWorkingDir: here,
    outdir: out,
    metafile: true,
  };

  const results = await Promise.all([
    build({ ...common, entryPoints: { background: "src/background/index.ts" }, format: "esm" }),
    build({ ...common, entryPoints: { content: "src/content/index.ts" }, format: "iife" }),
    build({ ...common, entryPoints: { offscreen: "src/offscreen/index.ts" }, format: "esm" }),
    build({ ...common, entryPoints: { sidepanel: "src/sidepanel/index.ts" }, format: "iife" }),
  ]);

  // The content script runs next to untrusted pages: it must not pull in the model runtime.
  const contentInputs = Object.keys(results[1]!.metafile!.inputs);
  const leaked = contentInputs.filter((p) => /onnxruntime|@huggingface/.test(p));
  if (leaked.length) throw new Error(`content.js unexpectedly bundles ${leaked.join(", ")}`);
  // One copy of Transformers.js: the extension's env settings must reach the instance kev uses.
  const tfCopies = new Set(
    Object.keys(results[2]!.metafile!.inputs)
      .filter((p) => p.includes("@huggingface/transformers/dist/"))
      .map((p) => p.slice(0, p.indexOf("@huggingface/transformers/dist/"))),
  );
  if (tfCopies.size > 1) throw new Error(`offscreen.js bundles ${tfCopies.size} copies of @huggingface/transformers`);

  await Promise.all([
    copyFile(path.join(here, "src/offscreen/offscreen.html"), path.join(out, "offscreen.html")),
    copyFile(path.join(here, "src/sidepanel/sidepanel.html"), path.join(out, "sidepanel.html")),
    copyFile(path.join(here, "src/sidepanel/sidepanel.css"), path.join(out, "sidepanel.css")),
    writeFile(path.join(out, "manifest.json"), JSON.stringify(manifest(pkg.version), null, 2) + "\n"),
  ]);

  // onnxruntime-web as Transformers.js resolves it (same copy the bundle imported).
  const tfDir = await realpath(path.join(here, "node_modules/@huggingface/transformers"));
  const tfRequire = createRequire(path.join(tfDir, "package.json"));
  for (const rel of ORT_FILES) {
    const file = path.basename(rel);
    const src = tfRequire.resolve(`onnxruntime-web/${file}`);
    await copyFile(src, path.join(out, rel));
  }

  const sizes: string[] = [];
  for (const f of ["background.js", "content.js", "offscreen.js", "sidepanel.js", ...ORT_FILES]) {
    sizes.push(`${f} ${((await stat(path.join(out, f))).size / 1e6).toFixed(2)} MB`);
  }
  console.log(`built ${path.relative(process.cwd(), out) || "."}/ (v${pkg.version}${minify ? ", minified" : ""})\n  ${sizes.join("\n  ")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
