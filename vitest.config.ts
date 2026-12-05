import { defineConfig } from "vitest/config";

// Separate from vite.config.ts, whose root is the UI folder.
export default defineConfig({
  root: ".",
  test: {
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    testTimeout: 20000,
    // Live-Nextcloud suites write to one test instance; run them one file at a time.
    fileParallelism: !(process.env.RUN_INTEGRATION === "1" || process.env.RUN_OAUTH === "1"),
  },
});
