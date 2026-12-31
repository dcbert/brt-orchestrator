import { describe } from "vitest";
import { useShellTrees, modeTests, MODES } from "../testing/test-support-read-only-shell.ts";

// The allowed commands with ugrep and bfs as Claude Code starts them.

describe("the allowed commands, run with the real programs", () => {
  modeTests(MODES[1] as (typeof MODES)[number], useShellTrees());
});
