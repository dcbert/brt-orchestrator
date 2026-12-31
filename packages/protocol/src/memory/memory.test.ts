import { describe, expect, it } from "vitest";
import { MEMORY_LIMITS, RememberRequest, defaultAnchors as folded, memoryRepos, memoryTargets } from "./memory.ts";

const defaultAnchors = (paths: string[]) => folded(paths).anchors;

describe("defaultAnchors", () => {
  it("keeps up to 10 changed paths as they are", () => {
    expect(defaultAnchors(["src/b.ts", "src/a.ts", "src/a.ts"])).toEqual([{ path: "src/a.ts" }, { path: "src/b.ts" }]);
  });

  it("folds the deepest paths into their folders until at most 10 are left", () => {
    const paths = [...Array.from({ length: 12 }, (_, i) => `src/flags/f${i}.ts`), "docs/usage.md", "README.md"];
    expect(defaultAnchors(paths)).toEqual([{ path: "README.md" }, { path: "docs/usage.md" }, { path: "src/flags/" }]);
    expect(defaultAnchors(Array.from({ length: 30 }, (_, i) => `f${i}.ts`))).toHaveLength(MEMORY_LIMITS.anchors);
  });

  it("leaves out a path an anchor cannot hold or that looks like a credential, and counts it", () => {
    expect(folded(["../x", "/etc/passwd", "ok.ts", `x/ghp_${"A1b2C3d4E5".repeat(3)}abcdef`])).toEqual({ anchors: [{ path: "ok.ts" }], left_out: 3 });
  });
});

describe("memoryTargets", () => {
  it("gives each repo named first in an anchor its own anchors, relative to the repo", () => {
    expect(memoryTargets("work", ["solar", "web"], [{ path: "solar/src/a.py" }, { path: "web/" }, { path: "web/src/b.tsx", symbol: "B" }, { path: "docs/x.md" }])).toEqual({
      targets: [
        { scope: { repo: "solar" }, anchors: [{ path: "src/a.py" }] },
        { scope: { repo: "web" }, anchors: [{ path: "src/b.tsx", symbol: "B" }] },
      ],
      left_out: [{ path: "docs/x.md" }],
    });
  });

  it("drops empty and . segments, so a doubled or leading slash still names the repo", () => {
    const one = (path: string) => memoryTargets("work", ["web"], [{ path }]).targets;
    expect(one("web//a")).toEqual([{ scope: { repo: "web" }, anchors: [{ path: "a" }] }]);
    expect(one("web/./a")).toEqual([{ scope: { repo: "web" }, anchors: [{ path: "a" }] }]);
    expect(one("/web/a")).toEqual([{ scope: { repo: "web" }, anchors: [{ path: "a" }] }]);
    expect(one("web/")).toEqual([{ scope: { repo: "web" }, anchors: [] }]);
    expect(one("web//src/")).toEqual([{ scope: { repo: "web" }, anchors: [{ path: "src/" }] }]);
  });

  it("takes the repos of a run from the run record only", () => {
    expect(memoryRepos({ repo: "solar" })).toEqual(["solar"]);
    expect(memoryRepos({ repo: "solar", workspace: "work", workspace_repos: ["solar", "web"] })).toEqual(["solar", "web"]);
    expect(memoryRepos({ repo: "solar", workspace: "work" })).toEqual([]);
  });

  it("keeps one workspace node when no anchor names a repo", () => {
    expect(memoryTargets("work", ["solar"], [])).toEqual({ targets: [{ scope: { workspace: "work" }, anchors: [] }], left_out: [] });
    expect(memoryTargets("work", ["solar"], [{ path: "solarx/a" }])).toEqual({ targets: [{ scope: { workspace: "work" }, anchors: [{ path: "solarx/a" }] }], left_out: [] });
  });
});

describe("RememberRequest", () => {
  it("takes only the fields it knows", () => {
    expect(RememberRequest.safeParse({ title: "t", body: "b", anchors: [{ path: "src/" }] }).success).toBe(true);
    expect(RememberRequest.safeParse({ kind: "constraint" }).success).toBe(false);
    expect(RememberRequest.safeParse({ text_origin: "agent" }).success).toBe(false);
  });
});
