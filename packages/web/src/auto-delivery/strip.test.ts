import { describe, expect, it } from "vitest";
import { inShell, mayMerge, quietText, type Counted, type MarkState } from "./model.ts";

const on = (repos: number, workspaces = 0, held = false): Counted => ({ kind: "on", repos, workspaces, ...(held ? { held: true } : {}) });
const inactive: Counted = { kind: "inactive", repos: 1, workspaces: 0, why: "not bound" };

describe("when the strip stands on every page", () => {
  it.each<[string, MarkState, "shadow" | "on" | "off" | undefined, boolean]>([
    ["nothing on", { kind: "none" }, "on", false],
    ["acting, one repo on", on(1), "on", true],
    ["acting, one repo and one workspace", on(1, 1), "on", true],
    ["acting, only a workspace: its repos are not on", on(0, 1), "on", false],
    ["acting, only a project", { kind: "on", repos: 0, workspaces: 0, projects: 1 }, "on", false],
    ["acting, every repo held by its projects", on(1, 0, true), "on", false],
    ["acting, every repo held, but a workspace is on: not certain", on(1, 1, true), "on", true],
    ["shadow mode", on(1), "shadow", false],
    ["a server that says no mode records only", on(1), undefined, false],
    ["acting is off", on(1), "off", false],
    ["not active", inactive, "on", false],
    ["not active in shadow mode", inactive, "shadow", false],
  ])("%s", (_, mark, mode, may) => {
    expect(mayMerge(mark, mode)).toBe(may);
    expect(inShell(mark, mode, false)).toBe(mode === "on" && mark.kind !== "none");
  });

  it.each(["shadow", "on", "off", undefined] as const)("always stands while stopped (%s)", (mode) => {
    expect(inShell({ kind: "stopped", byServer: false }, mode, false)).toBe(true);
    expect(inShell({ kind: "stopped", byServer: true }, mode, false)).toBe(true);
  });

  it.each<[string, MarkState]>([
    ["shadow", on(1)],
    ["not active", inactive],
    ["stopped", { kind: "stopped", byServer: false }],
  ])("stands while the state is not known, with something on before (%s)", (_, mark) => {
    expect(inShell(mark, "shadow", true)).toBe(true);
  });

  it("stays away while the state is not known and nothing was on", () => {
    expect(inShell({ kind: "none" }, "on", true)).toBe(false);
  });

  it("says in one sentence why nothing merges", () => {
    expect(quietText(on(2), "shadow")).toBe("Automatic delivery is on for 2 repos in shadow mode: every run waits for you.");
    expect(quietText(inactive, "on")).toBe("Automatic delivery is on for 1 repo, but not active (not bound): every run waits for you.");
    expect(quietText(on(0, 1), "on")).toBe("Automatic delivery is on for 1 workspace, but every run waits for you.");
  });
});
