import type { AutoDeliverySettings, Project } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { markState, markText, markWords, runSummary, type Target } from "./model.ts";
import { guardedChanges, heldMembers, heldText, holdingBack, looseningRemovals, unboundMembers, withoutGuarded } from "./projects.ts";
import { logValue } from "./settings-model.ts";

const at = "2026-12-20T10:00:00.000Z";
const by = { login: "3f9a0c21", name: "Ann" };
const machines = [{ id: "m1", enrolled_at: at }];
const repoOn = (name: string) => ({ enabled: true, max_changed_lines: 400, max_files: 15, protected_paths: [], merge_method: "merge" as const, changed_at: at, changed_by: by, binding: { project: { forge: "github" as const, host: "github.com", path: `a/${name}` }, machines } });
const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: ["ws"] };
const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "teal", repos: ["solar"], workspaces: [] };
const on = (repos: string[], workspaces: string[] = []) => ({ enabled: true, changed_at: at, changed_by: by, binding: { repos, workspaces } });
const auto = (projects?: AutoDeliverySettings["projects"]): AutoDeliverySettings => ({ repos: { solar: repoOn("solar") }, workspaces: { ws: { enabled: true, changed_at: at, changed_by: by, binding: { machines } } }, ...(projects ? { projects } : {}) });
const solar: Target = { scope: "repo", name: "solar" };
const ws: Target = { scope: "workspace", name: "ws" };

describe("the projects of the automatic delivery setting", () => {
  it("a project holds its members back while it is off, not set, or has not confirmed them", () => {
    expect(heldMembers(auto(), alpha)).toEqual([solar, ws]);
    expect(heldMembers(auto({ [alpha.id]: { ...on([]), enabled: false } }), alpha)).toEqual([solar, ws]);
    expect(heldMembers(auto({ [alpha.id]: on(["solar"]) }), alpha)).toEqual([ws]);
    expect(heldMembers(auto({ [alpha.id]: on(["solar", "web"], ["ws"]) }), alpha)).toEqual([]);
    expect(unboundMembers(auto({ [alpha.id]: on(["solar"]) }), alpha)).toEqual([{ scope: "repo", name: "web" }, ws]);
    expect(unboundMembers(auto(), alpha)).toEqual([]);
    expect(holdingBack(auto({ [alpha.id]: on(["solar"]) }), [alpha, beta], solar)).toEqual([beta]);
  });

  it("says it as the design record words it", () => {
    expect(heldText(auto(), alpha, [solar], [alpha, beta])).toBe("Automatic delivery is on for solar. Runs started for the project Alpha, or for no project, wait for a person until the project's own switch is on too.");
    expect(heldText(auto({ [alpha.id]: on([]), [beta.id]: on(["solar"]) }), alpha, [solar, ws], [alpha, beta])).toBe(
      "Automatic delivery is on for solar and the workspace ws. Runs started for the project Alpha, or for no project, wait for a person until someone confirms the members of the project again. Runs of solar started for the project Beta follow that project, which is on.",
    );
  });

  it("finds what the server's guard refuses, one change per member and one per deleted project", () => {
    const moved = guardedChanges(looseningRemovals(auto(), [alpha, beta], [{ ...alpha, name: "Omega", repos: ["web"] }, beta]));
    expect(moved).toEqual([{ project: { id: alpha.id, name: "Alpha" }, member: solar, on: [solar] }]);
    const deleted = guardedChanges(looseningRemovals(auto(), [alpha, beta], [beta]));
    expect(deleted).toEqual([{ project: { id: alpha.id, name: "Alpha" }, member: null, on: [solar, ws] }]);
    expect(looseningRemovals(auto(), [alpha, beta], [{ ...alpha, repos: ["solar"] }, beta])).toEqual([]);
    expect(withoutGuarded([alpha, beta], moved[0] as (typeof moved)[0])).toEqual([{ ...alpha, repos: ["web"] }, beta]);
    expect(withoutGuarded([alpha, beta], deleted[0] as (typeof deleted)[0])).toEqual([beta]);
  });

  it("New run follows the project of the run, and all of them when none is chosen", () => {
    const s = auto({ [alpha.id]: on(["solar"]) });
    const say = (project?: string) => runSummary(s, true, [solar], "on", [alpha, beta], project);
    expect(say(alpha.id)).toBe("On for repo solar. This run is merged without a person when every check passes.");
    expect(say(beta.id)).toBe("On for repo solar, but project Beta requires a person. A person approves this run.");
    expect(say()).toBe("On for repo solar, but project Beta requires a person. A person approves this run.");
    expect(runSummary(auto(), true, [solar], "on", [alpha, beta])).toBe("On for repo solar, but projects Alpha and Beta require a person. A person approves this run.");
    expect(runSummary(auto(), true, [solar], "on", [])).toBe("On for repo solar. This run is merged without a person when every check passes.");
    expect(runSummary(auto(), true, [ws, solar], "on", [{ ...alpha, repos: ["web"] }])).toBe("On for repo solar and workspace ws, but repo solar is outside the project of the workspace. A person approves this run.");
  });

  it("the mark counts projects, and does not say that the server merges while every repo is held", () => {
    const mark = markState(auto({ [alpha.id]: on(["solar"]) }), true, [alpha]);
    expect(markText(mark)).toBe("Automatic delivery: on for 1 repo, 1 workspace and 1 project");
    expect(markWords(mark, "on").word).toBe("Merges without a person");
    expect(markWords(markState(auto(), true, [alpha]), "on").word).toBe("Every run waits for you");
    // One project that lets it through is enough: a run can be started for it.
    expect(markWords(markState(auto({ [alpha.id]: on(["solar"]) }), true, [alpha, beta]), "on").word).toBe("Merges without a person");
    expect(markState({ repos: {}, workspaces: {}, projects: { [alpha.id]: on(["solar"]) } }, false)).toEqual({ kind: "inactive", repos: 0, workspaces: 0, projects: 1, why: "no login" });
  });

  it("reads the log values of a project", () => {
    const plain = (field: string, value: unknown) => logValue(field, value).replace(/[\u2068\u2069]/g, "");
    expect(plain("binding", { repos: ["solar", "web"], workspaces: ["ws"] })).toBe("repos solar and web, workspaces ws");
    expect(plain("binding", { repos: [], workspaces: [] })).toBe("no member");
    expect([plain("members", { repo: "solar" }), plain("members", null), plain("deleted", { name: "Alpha", repos: [], workspaces: [] }), plain("deleted", null)]).toEqual(["repo solar", "removed", "project Alpha", "deleted"]);
  });
});
