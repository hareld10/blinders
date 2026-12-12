import { defineConfig } from "vitest/config";

/** Unit tests. The Playwright end-to-end test has its own config: vitest.e2e.config.ts. */
export default defineConfig({
  resolve: { conditions: ["source"] },
  // Vitest runs tests in Vite's SSR environment, which does not read the top-level resolve.conditions.
  ssr: { resolve: { conditions: ["source"], externalConditions: ["source"] } },
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/e2e/**", "node_modules/**"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
