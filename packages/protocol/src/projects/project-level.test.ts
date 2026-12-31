import { describe, expect, it } from "vitest";
import type { AutoDeliveryProject, DecisionReason } from "../delivery/auto-delivery.ts";
import { looseningText, projectLevels, type DecisionProject, type ProjectLevelInput } from "./project-level.ts";

const AT = "2026-12-20T10:00:00.000Z";
const project = (id: string, repos: string[], workspaces: string[] = []): DecisionProject => ({ id, name: id.toUpperCase(), repos, workspaces });
const on = (repos: string[], workspaces: string[] = [], over: Partial<AutoDeliveryProject> = {}): AutoDeliveryProject => ({ enabled: true, changed_at: AT, changed_by: { login: "0123abcd" }, binding: { repos, workspaces }, ...over });
const off = (repos: string[]): AutoDeliveryProject => ({ enabled: false, changed_at: AT, changed_by: { login: "0123abcd" }, binding: { repos, workspaces: [] } });

const word = (r: DecisionReason) => [r.code, r.project, r.repo ?? r.name].filter((x) => x !== undefined).join(":");
const asked = (input: ProjectLevelInput) => {
  const { reasons, levels } = projectLevels(input);
  // Every row that does not allow has a reason, and a reason comes with no row that allows alone.
  if (levels.length > 0) expect(reasons.length === 0).toBe(levels.every((l) => l.allowed));
  return { why: reasons.map(word), asked: levels.map((l) => l.id) };
};
const ticket = (projects: DecisionProject[] | null, entries: Record<string, AutoDeliveryProject>, stored?: string) =>
  asked({ run: { repo: "solar", ...(stored === undefined ? {} : { project: stored }) }, repos: ["solar"], projects, entries });
const workspace = (projects: DecisionProject[], entries: Record<string, AutoDeliveryProject>, repos: string[], stored?: string) =>
  asked({ run: { repo: "api", workspace: "dev", ...(stored === undefined ? {} : { project: stored }) }, repos, projects, entries });

const a = project("a", ["solar", "web"]);
const b = project("b", ["solar"]);

describe("projectLevels: a ticket run on one repo", () => {
  it("in no project has no project level", () => {
    expect(ticket([], {})).toEqual({ why: [], asked: [] });
    expect(ticket([project("a", ["other"])], {})).toEqual({ why: [], asked: [] });
  });

  it("with a stored project asks that project alone, also when its repo is in another one too", () => {
    expect(ticket([a, b], { a: on(["solar"]), b: off(["solar"]) }, "a")).toEqual({ why: [], asked: ["a"] });
    expect(ticket([a, b], { a: on(["solar"]) }, "a")).toEqual({ why: [], asked: ["a"] });
    expect(ticket([a, b], { a: on(["solar"]), b: off(["solar"]) }, "b")).toEqual({ why: ["project_level_off:b"], asked: ["b"] });
  });

  it("without a stored project needs every project that holds the repo", () => {
    expect(ticket([a, b], { a: on(["solar"]), b: on(["solar"]) })).toEqual({ why: [], asked: ["a", "b"] });
    expect(ticket([a, b], { a: on(["solar"]), b: off(["solar"]) })).toEqual({ why: ["project_level_off:b"], asked: ["a", "b"] });
    expect(ticket([a, b], { b: on(["solar"]) })).toEqual({ why: ["project_level_not_set:a"], asked: ["a", "b"] });
    expect(ticket([a, project("c", ["other"])], { a: on(["solar"]) })).toEqual({ why: [], asked: ["a"] });
  });

  it("with a stored id that names no project now waits for a person, whatever the other projects say", () => {
    expect(ticket([b], { b: on(["solar"]) }, "a")).toEqual({ why: ["project_missing:a"], asked: [] });
    expect(ticket([], {}, "a").why).toEqual(["project_missing:a"]);
  });

  it("needs a binding that lists the repo, and the repo still in the project", () => {
    expect(ticket([a], { a: on(["web"]) }).why).toEqual(["not_bound_member:a:solar"]);
    expect(ticket([a], { a: { enabled: true, changed_at: AT, changed_by: { login: "0123abcd" } } }).why).toEqual(["project_level_not_bound:a"]);
    // The run stays with its stored project after the repo left it.
    expect(ticket([project("a", ["web"])], { a: on(["solar", "web"]) }, "a").why).toEqual(["not_bound_member:a:solar"]);
    // A workspace of the same name is not the repo.
    expect(ticket([a], { a: on([], ["solar"]) }).why).toEqual(["not_bound_member:a:solar"]);
  });

  it("waits for a person when the projects cannot be read, and never takes an entry from the prototype", () => {
    expect(ticket(null, {}).why).toEqual(["projects_unreadable"]);
    expect(ticket(undefined as unknown as null, {}).why).toEqual(["projects_unreadable"]);
    expect(ticket([project("constructor", ["solar"])], {}).why).toEqual(["project_level_not_set:constructor"]);
  });
});

describe("projectLevels: a workspace run", () => {
  const p = project("p", ["api", "web"], ["dev"]);
  const all = on(["api", "web"], ["dev"]);

  it("inside its project asks that project for every changed repo and the workspace", () => {
    expect(workspace([p], { p: all }, ["api", "web"])).toEqual({ why: [], asked: ["p"] });
    expect(workspace([p], { p: all }, ["api", "web"], "p")).toEqual({ why: [], asked: ["p"] });
    expect(workspace([p], { p: on(["api"], ["dev"]) }, ["api", "web"]).why).toEqual(["not_bound_member:p:web"]);
    expect(workspace([p], { p: on(["api", "web"]) }, ["api", "web"]).why).toEqual(["not_bound_member:p:dev"]);
    expect(workspace([p], {}, ["api"]).why).toEqual(["project_level_not_set:p"]);
  });

  it("without a stored project also asks every other project that holds the workspace or a changed repo", () => {
    const q = project("q", ["web"]);
    const w = project("w", [], ["dev"]);
    expect(workspace([p, q, w], { p: all, q: on(["web"]), w: on([], ["dev"]) }, ["api", "web"])).toEqual({ why: [], asked: ["p", "q", "w"] });
    expect(workspace([p, q, w], { p: all, w: on([], ["dev"]) }, ["api", "web"]).why).toEqual(["project_level_not_set:q"]);
    expect(workspace([p, q, w], { p: all, q: on(["web"]) }, ["api", "web"]).why).toEqual(["project_level_not_set:w"]);
    // Not a repo this delivery changes.
    expect(workspace([p, q], { p: all }, ["api"])).toEqual({ why: [], asked: ["p"] });
    // The stored project decides alone.
    expect(workspace([p, q, w], { p: all }, ["api", "web"], "p")).toEqual({ why: [], asked: ["p"] });
  });

  it("with a changed repo outside its project is never automatic, and names the repo", () => {
    const q = project("q", ["billing"]);
    const entries = { p: all, q: on(["billing"]) };
    expect(workspace([p, q], entries, ["api", "billing"])).toEqual({ why: ["repos_outside_project:p:billing"], asked: [] });
    expect(workspace([p, q], entries, ["api", "billing"], "p").why).toEqual(["repos_outside_project:p:billing"]);
    expect(workspace([p], entries, ["api", "in-no-project"]).why).toEqual(["repos_outside_project:p:in-no-project"]);
    // Also in another project: still inside its own.
    expect(workspace([p, project("q", ["web"])], { p: all, q: on(["web"]) }, ["api", "web"]).why).toEqual([]);
  });

  it("in no project has no level, unless a changed repo is in one", () => {
    expect(workspace([project("q", ["billing"])], {}, ["api", "web"])).toEqual({ why: [], asked: [] });
    expect(workspace([project("q", ["web"])], { q: on(["web"]) }, ["api", "web"]).why).toEqual(["repos_outside_project:web"]);
  });

  it("with a stored id that names no project now waits for a person", () => {
    expect(workspace([p], { p: all }, ["api"], "gone").why).toEqual(["project_missing:gone"]);
  });
});

it("looseningText names each removal once, at most five, and says where to do it", () => {
  const alpha = { id: "a", name: "Alpha" };
  const repo = (name: string) => ({ project: alpha, deleted: false, member: { level: "repo" as const, name } });
  expect(looseningText([repo("solar")])).toBe(
    "Removing solar from the project Alpha can make delivery less strict, because automatic delivery is on for solar. Remove it in Settings, Projects, with a confirmation.",
  );
  expect(looseningText([{ project: alpha, deleted: true, member: { level: "workspace", name: "dev" } }])).toBe(
    "Deleting the project Alpha can make delivery less strict, because automatic delivery is on for the workspace dev. Delete it in Settings, Projects, with a confirmation.",
  );
  const many = looseningText(["r1", "r2", "r3", "r4", "r5", "r6", "r7"].map(repo));
  expect(many).toContain("r5");
  expect(many).not.toContain("r6");
  expect(many).toContain(" And 2 more. Do each of them in Settings");
});
