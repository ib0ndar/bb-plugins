import { defineConfig } from "vitest/config";

// Unit tests live next to the code as src/**/*.test.ts(x). Tests that render
// React add `// @vitest-environment jsdom` at the top of the file.
//
// Wall-clock budgets are failure ceilings, not expectations: tests run as many
// parallel workers, often on a busy host, so a budget sized for an idle machine
// flakes under load. Keep them generous here instead of per-test overrides;
// src/test-setup.ts does the same for Testing Library's waitFor/findBy.
export default defineConfig({
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
    setupFiles: ["src/test-setup.ts"],
    // Vitest's default is availableParallelism - 1 (15 here); three concurrent
    // suites then ask for 45 workers on 16 cores and the load breaks timing.
    // 4 caps three suites at 12. Vitest itself lets VITEST_MAX_WORKERS or
    // --maxWorkers override this for a solo run on an idle machine.
    maxWorkers: 4,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
