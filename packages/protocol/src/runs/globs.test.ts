import { describe, expect, it } from "vitest";
import { BUILTIN_PROTECTED_PATHS } from "../delivery/auto-delivery.ts";
import { globMatches, judgePath, unjudgedPathReason } from "./globs.ts";

describe("globMatches", () => {
  it.each([
    [".github/**", ".github/workflows/ci.yml", true],
    [".github/**", ".github", true],
    [".github/**", "docs/.github/x", false],
    ["**/AGENTS.md", "AGENTS.md", true],
    ["**/AGENTS.md", "packages/web/AGENTS.md", true],
    ["**/AGENTS.md", "AGENTS.md.bak", false],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["src/?.ts", "src/a.ts", true],
    ["src/?.ts", "src/ab.ts", false],
    ["package.json", "package.json", true],
    ["package.json", "web/package.json", false],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a.b", "axb", false],
    [".github/**", ".GitHub/Workflows/CI.yml", true],
    ["**/CLAUDE.md", "x/claude.MD", true],
  ])("%s against %s is %s", (glob, path, result) => {
    expect(globMatches(glob, path)).toBe(result);
  });
});

// Each took longer than 20 s with a matcher that goes back over the path.
it.each([
  ["**/a/".repeat(39) + "z", "a/".repeat(60) + "f", false],
  ["**/a/".repeat(39) + "f", "a/".repeat(60) + "f", true],
  ["*a".repeat(90) + "b", "a".repeat(4000), false],
  ["*a".repeat(90), "a".repeat(4000), true],
])("answers at once for a pattern with many stars (%#)", (glob, path, result) => {
  expect(globMatches(glob, path)).toBe(result);
});

describe("judgePath", () => {
  it.each([
    ["", "empty"],
    ["/etc/passwd", "not_relative"],
    ["~/x", "not_relative"],
    ["C:/x", "not_relative"],
    ["a\\b", "not_relative"],
    ["a//b", "empty_folder"],
    ["a/", "empty_folder"],
    ["./AGENTS.md", "dot_folder"],
    ["src/../.github/x", "dot_folder"],
    ["AGENTS.md.", "trailing_dot_or_space"],
    ["AGENTS.md ", "trailing_dot_or_space"],
    [" AGENTS.md", "trailing_dot_or_space"],
    ["A\u200BGENTS.md", "odd_character"],
    ["a\u202Eb", "odd_character"],
    ["a\nb", "odd_character"],
    ["cafe\u0301.txt", "not_normalized"],
    ["\uFF21GENTS.md", "not_normalized"],
    ['"quoted"', "quoted"],
    ["x".repeat(5000), "too_long"],
  ])("cannot judge %j (%s), so it counts as protected", (path, reason) => {
    expect(unjudgedPathReason(path)).toBe(reason);
    expect(judgePath(path, [])).toEqual({ protected: true, unjudged: reason });
  });

  it("judges a plain path against the lists", () => {
    expect(judgePath("src/cli.py", BUILTIN_PROTECTED_PATHS)).toEqual({ protected: false });
    expect(judgePath("café/x.ts", BUILTIN_PROTECTED_PATHS)).toEqual({ protected: false });
    expect(judgePath(".gitlab-ci.yml", BUILTIN_PROTECTED_PATHS)).toEqual({ protected: true, glob: ".gitlab-ci.yml" });
    expect(judgePath("lib/CODEOWNERS", BUILTIN_PROTECTED_PATHS)).toEqual({ protected: true, glob: "**/CODEOWNERS" });
    expect(judgePath("sub/.claude/settings.json", BUILTIN_PROTECTED_PATHS)).toEqual({ protected: true, glob: "**/.claude/**" });
    expect(judgePath("vitest.config.ts", [...BUILTIN_PROTECTED_PATHS, "vitest.config.ts"])).toEqual({ protected: true, glob: "vitest.config.ts" });
  });
});
