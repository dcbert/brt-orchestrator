import { describe, expect, it } from "vitest";
import { CONSTRAINT_LIMITS, ConstraintCheck, CreateMemoryNodeRequest, RememberRequest, UpdateMemoryNodeRequest, changedPaths, checkWork, judgeConstraint, type ComputedCheck, type DiffFile } from "../index.ts";

const file = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({ path, status: "modified", added: 1, removed: 1, binary: false, ...over });
const judge = (check: Record<string, unknown>, files: DiffFile[], folder = "") => judgeConstraint(ConstraintCheck.parse(check) as ComputedCheck, changedPaths(files, folder));

describe("ConstraintCheck", () => {
  it("warns by default, and knows three types", () => {
    expect(ConstraintCheck.parse({ type: "protected_paths", paths: ["docs/**"] })).toEqual({ type: "protected_paths", mode: "warn", paths: ["docs/**"] });
    expect(ConstraintCheck.parse({ type: "paired_paths", mode: "block", when: ["a"], then: ["b"] })).toMatchObject({ mode: "block" });
    expect(ConstraintCheck.parse({ type: "gate", gate_id: "arch.rules" })).toEqual({ type: "gate", gate_id: "arch.rules" });
  });

  it.each<[string, Record<string, unknown>]>([
    ["an unknown type", { type: "imports", paths: ["a"] }],
    ["an unknown field", { type: "protected_paths", paths: ["a"], text: "x" }],
    ["an unknown mode", { type: "protected_paths", mode: "ignore", paths: ["a"] }],
    ["no pattern", { type: "protected_paths", paths: [] }],
    ["too many patterns", { type: "protected_paths", paths: Array.from({ length: CONSTRAINT_LIMITS.globs + 1 }, (_, i) => `f${i}`) }],
    ["a pattern for every file", { type: "protected_paths", paths: ["**"] }],
    ["an absolute pattern", { type: "protected_paths", paths: ["/etc/x"] }],
    ["a parent folder", { type: "paired_paths", when: ["a"], then: ["../b"] }],
    ["a mode on a gate", { type: "gate", gate_id: "x", mode: "block" }],
    ["a check of the orchestrator as gate", { type: "gate", gate_id: "brt:diff-size" }],
  ])("refuses %s", (_name, check) => {
    expect(ConstraintCheck.safeParse(check).success).toBe(false);
  });

  it("is part of a node a person writes, and never of Remember this", () => {
    const check = { type: "protected_paths", paths: ["docs/**"] };
    expect(CreateMemoryNodeRequest.parse({ repo: "solar", kind: "constraint", title: "t", check }).check).toMatchObject({ mode: "warn" });
    expect(UpdateMemoryNodeRequest.parse({ check: null })).toEqual({ check: null });
    expect(RememberRequest.safeParse({ title: "t", check }).success).toBe(false);
  });
});

describe("protected_paths", () => {
  const check = { type: "protected_paths", paths: ["docs/**", "*.lock"] };

  it.each<[string, DiffFile, string[]]>([
    ["added", file("docs/new.md", { status: "added" }), ["docs/new.md"]],
    ["modified", file("docs/a/b.md"), ["docs/a/b.md"]],
    ["deleted", file("yarn.lock", { status: "deleted" }), ["yarn.lock"]],
    ["renamed into", file("docs/x.md", { status: "renamed", old_path: "src/x.md" }), ["docs/x.md"]],
    ["renamed out", file("src/x.md", { status: "renamed", old_path: "docs/x.md" }), ["docs/x.md"]],
    ["another letter case", file("Docs/x.md"), ["Docs/x.md"]],
    ["a rename without the old path", file("src/x.md", { status: "renamed" }), ["src/x.md"]],
    ["a path the matcher cannot judge", file("src/a\u200Bb.md"), ["src/a\u200Bb.md"]],
  ])("fails for a file %s", (_name, changed, paths) => {
    expect(judge(check, [file("src/ok.ts"), changed])).toEqual({ failed: true, paths });
  });

  it("passes for other files and for no file", () => {
    expect(judge(check, [file("src/docs/a.md"), file("sub/yarn.lock"), file("src/b.ts", { status: "renamed", old_path: "src/a.ts" })])).toEqual({ failed: false, paths: [] });
    expect(judge(check, [])).toEqual({ failed: false, paths: [] });
  });

  it("lists the paths sorted and once", () => {
    expect(judge(check, [file("docs/b"), file("docs/a"), file("docs/c", { status: "renamed", old_path: "docs/a" })]).paths).toEqual(["docs/a", "docs/b", "docs/c"]);
  });
});

describe("paired_paths", () => {
  const check = { type: "paired_paths", when: ["src/api/**"], then: ["docs/api.md", "docs/api/**"] };
  const api = file("src/api/routes.ts");

  it("fails when the first changes alone, and names what changed", () => {
    expect(judge(check, [api, file("docs/other.md")])).toEqual({ failed: true, paths: ["src/api/routes.ts"] });
    expect(judge(check, [file("src/old.ts", { status: "renamed", old_path: "src/api/old.ts" })])).toEqual({ failed: true, paths: ["src/api/old.ts"] });
  });

  it.each<[string, DiffFile]>([
    ["added", file("docs/api/new.md", { status: "added" })],
    ["modified", file("docs/api.md")],
    ["deleted", file("docs/api/old.md", { status: "deleted" })],
    ["renamed", file("docs/api/new.md", { status: "renamed", old_path: "docs/old.md" })],
  ])("passes when the other is %s too", (_name, other) => {
    expect(judge(check, [api, other]).failed).toBe(false);
  });

  it("passes when the first did not change", () => {
    expect(judge(check, [file("docs/api.md")]).failed).toBe(false);
  });

  it("never takes a path it cannot judge as the paired one", () => {
    expect(judge(check, [api, file("docs/api/a\u202Eb.md")]).failed).toBe(true);
    expect(judge(check, [api, file("docs/api/x.md", { status: "renamed" })]).failed).toBe(true);
  });
});

it("a constraint of a workspace sees the repo first, and judges the path inside the repo", () => {
  const check = ConstraintCheck.parse({ type: "paired_paths", when: ["api/openapi.yaml"], then: ["web/src/gen/**"] }) as ComputedCheck;
  const api = changedPaths([file("openapi.yaml")], "api/");
  expect(judgeConstraint(check, [...api, ...changedPaths([file("src/App.tsx")], "web/")])).toEqual({ failed: true, paths: ["api/openapi.yaml"] });
  expect(judgeConstraint(check, [...api, ...changedPaths([file("src/gen/client.ts")], "web/")]).failed).toBe(false);
  expect(judge({ type: "protected_paths", paths: ["web/x"] }, [file('"quoted')], "web/")).toEqual({ failed: true, paths: ['web/"quoted'] });
});

it("the work of a check is its patterns times the paths, and a long path counts more", () => {
  const check = ConstraintCheck.parse({ type: "paired_paths", when: ["a", "b"], then: ["c"] }) as ComputedCheck;
  expect(checkWork(check, changedPaths([file("a"), file("x".repeat(250)), file("d", { status: "renamed", old_path: "e" })]))).toBe(3 * (1 + 3 + 2));
});
