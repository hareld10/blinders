import { defineConfig } from "vitest/config";

// Workspace packages resolve to their TypeScript source through the "source" export condition.
// Vitest runs tests in Vite's SSR environment, which does not read the top-level resolve.conditions.
export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"], externalConditions: ["source"] } },
  test: { testTimeout: 120_000, hookTimeout: 120_000 },
});
