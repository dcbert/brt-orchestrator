import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A guard against a hang. Tests that restart a server take more than the default 5 s on a loaded machine.
    testTimeout: 20_000,
    include: ["packages/*/src/**/*.test.{ts,tsx}"],
    setupFiles: ["packages/testkit/src/clean-env.ts", "packages/web/src/testing/dom-setup.ts"],
  },
});
