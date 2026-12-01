import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["evals/**/*.eval.ts"],
    testTimeout: 2 * 60 * 60 * 1000,
    // The eval's summary and explicit missing-credentials notice are output,
    // not incidental test debug logs.
    disableConsoleIntercept: true,
    silent: false,
  },
});
