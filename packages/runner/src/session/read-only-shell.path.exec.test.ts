import { describe } from "vitest";
import { useShellTrees, modeTests, MODES } from "../testing/test-support-read-only-shell.ts";

// The allowed commands with the programs on PATH.

describe("the allowed commands, run with the real programs", () => {
  modeTests(MODES[0] as (typeof MODES)[number], useShellTrees());
});
