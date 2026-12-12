import { defineConfig } from "tsup";

export default defineConfig([
  { entry: { index: "src/index.ts" }, format: ["esm"], dts: true, sourcemap: true, clean: true, target: "es2022" },
  // Self-contained bundle for injection into an isolated world (extension content script, CDP isolated world).
  // Exposes globalThis.Blinders. No model runtime inside: the reader lives in a separate context.
  { entry: { "blinders.iife": "src/index.ts" }, format: ["iife"], globalName: "Blinders", sourcemap: false, minify: false, target: "es2020", outExtension: () => ({ js: ".js" }) }
]);
