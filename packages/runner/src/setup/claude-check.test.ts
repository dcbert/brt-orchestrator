import { describe, expect, it } from "vitest";
import { bundledClaudeBinary, bundledClaudeCodeVersion } from "./claude-check.ts";

describe("the Claude Code of the Agent SDK", () => {
  it("knows its version without starting a session", () => {
    expect(bundledClaudeCodeVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("finds no binary for a platform that has no package", () => {
    expect(bundledClaudeBinary("plan9", "mips")).toBeUndefined();
  });
});
