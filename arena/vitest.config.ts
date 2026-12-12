import { defineConfig } from "vitest/config";

// Workspace packages resolve to their TypeScript source through the "source" export condition.
// Vite 8 applies resolve.conditions to the client environment only; vitest runs tests in the ssr
// environment, so the condition is repeated there.
export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"], externalConditions: ["source"] } },
  test: { testTimeout: 120_000, hookTimeout: 120_000 },
});
