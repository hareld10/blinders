import { defineConfig } from "vitest/config";

/** End-to-end: loads build/ into Chromium with Playwright. Run `pnpm test:e2e` (builds first). */
export default defineConfig({
  test: {
    include: ["test/e2e/**/*.e2e.ts"],
    testTimeout: 900_000,
    hookTimeout: 900_000,
    fileParallelism: false,
    reporters: ["verbose"],
  },
});
