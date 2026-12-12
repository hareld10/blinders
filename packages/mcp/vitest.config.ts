import { defineConfig } from "vitest/config";

// Workspace packages resolve to their TypeScript source through the "source" export condition.
// Vitest runs tests in Vite's SSR environment, which does not read the top-level resolve.conditions.
const conditions = ["source", "import", "module", "node", "default"];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: ["source"] } },
  test: { testTimeout: 120_000, hookTimeout: 120_000, globalSetup: ["test/global-setup.ts"] },
});
