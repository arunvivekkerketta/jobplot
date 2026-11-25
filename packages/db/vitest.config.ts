import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    // These suites share one Postgres and run in parallel. On a slow or synced
    // disk a few of them take longer than vitest's 5s default and fail with a
    // timeout rather than an assertion (the audit chain and job-dedupe tests have
    // both done this repeatedly), so the harness waits longer. A real hang still
    // fails, just later.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
