import { mkdtempSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Project, Run } from "@brt/protocol";
import { Auth } from "../access/auth.ts";
import { MERGE_GAP_MS } from "./automatic.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import { Harness, dirs, toDecision } from "../testing/test-support-delivery.ts";

// The project level on runs that are on their way: the server acts (BRT_AUTO_DELIVERY=on) and solar is switched on.

const BASE = "b".repeat(40);
const COMMIT = "c".repeat(40);
const ACTOR = { login: "0123abcd", name: "Dana" };
const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: [] };
const beta: Project = { id: "beta-x1y2", name: "Beta", colour: "teal", repos: ["solar"], workspaces: [] };
const DISK = { timeout: 30_000 };

function harness(path = ":memory:"): Harness {
  const h = new Harness(path, { loginRequired: true, autoDeliveryOn: true });
  h.base = BASE;
  h.tree = (round) => String(round).repeat(40);
  h.switchOn();
  return h;
}

const onDisk = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "brt-tests-project-level-"));
  dirs.push(dir);
  return join(dir, "db.sqlite");
};

const person = (h: Harness): PersonActor => personFromRequest(new Auth(h.store, { mode: "off" }), { headers: {} } as IncomingMessage) as PersonActor;
const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const setProjects = (h: Harness, projects: Project[]): void => void h.orchestrator.putSettings({ ...h.orchestrator.settings, projects });
const projectsNow = (h: Harness): Project[] => h.orchestrator.settings.projects ?? [];

function switchProject(h: Harness, id: string, enabled: boolean): void {
  const project = projectsNow(h).find((p) => p.id === id) as Project;
  h.store.setAutoDeliveryField(person(h), ACTOR, { scope: "project", name: id }, "enabled", enabled, () => ({ binding: enabled ? { repos: project.repos, workspaces: project.workspaces } : null }));
  h.orchestrator.reloadSettings();
}

function removeRepo(h: Harness, id: string, repo: string): void {
  h.store.removeProjectMember(person(h), ACTOR, id, { repo }, () => {});
  h.orchestrator.reloadSettings();
}

function deleteProject(h: Harness, id: string): void {
  h.store.deleteProject(person(h), ACTOR, id, () => {});
  h.orchestrator.reloadSettings();
}

// Both projects on. A run with `stored` was started for alpha; without it the run stores none, as two projects hold solar.
function both(h: Harness): void {
  setProjects(h, [alpha, beta]);
  switchProject(h, alpha.id, true);
  switchProject(h, beta.id, true);
}

const decide = (h: Harness, stored: boolean): string => toDecision(h, undefined, undefined, stored ? alpha.id : undefined);

function delivered(h: Harness, id: string): void {
  h.take("run.deliver");
  h.emit(id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: COMMIT, pr_url: "https://github.com/acme/solar/pull/7" });
}

const merges = (h: Harness): number => h.commandTypes().filter((t) => t === "change_request.merge").length;
const nextTry = (h: Harness): void => h.orchestrator.checkMerges(Date.now() + MERGE_GAP_MS + 1_000);

// What happens after the decision, for a run of alpha and beta. Every one must end the automatic delivery for good.
const LATER: [string, (h: Harness) => void, RegExp][] = [
  ["the project switched off", (h) => switchProject(h, alpha.id, false), /switched off for a project of the run/],
  ["the project switched off and on again", (h) => (switchProject(h, alpha.id, false), switchProject(h, alpha.id, true)), /switched off for the repo or a project of the run, after the decision|switched off for a project/],
  ["the repo taken out of the project", (h) => removeRepo(h, alpha.id, "solar"), /not a member that a person confirmed|after the decision/],
  [
    "the repo taken out, added again and the project switched on again",
    (h) => {
      removeRepo(h, alpha.id, "solar");
      setProjects(h, [alpha, beta]);
      switchProject(h, alpha.id, true);
    },
    /not a member that a person confirmed|after the decision/,
  ],
  ["the project deleted", (h) => deleteProject(h, alpha.id), /the project of the run was deleted|after the decision/],
];

describe("a run whose projects are switched on", () => {
  it.each([true, false])("is delivered and merged without a person (stored project: %s)", (stored) => {
    const h = harness();
    both(h);
    const id = decide(h, stored);
    expect(run(h, id).project).toBe(stored ? alpha.id : undefined);
    expect(h.decisions(id)).toMatchObject([{ mode: "auto", shadow: false, policy: { project_level: (stored ? [alpha] : [alpha, beta]).map((p) => ({ id: p.id, name: p.name, enabled: true, bound: true, allowed: true, members: { repos: ["solar"], workspaces: [] } })) } }]);
    delivered(h, id);
    expect(run(h, id).state).toBe("merging");
    nextTry(h);
    expect(merges(h)).toBe(1);
  });

  it("waits for a person when one of two projects does not allow it, unless the run was started for the other one", () => {
    const h = harness();
    both(h);
    switchProject(h, beta.id, false);
    const derived = decide(h, false);
    expect(run(h, derived).state).toBe("to_evaluate");
    expect(h.decisions(derived)[0]?.checks[0]?.reasons).toEqual([{ code: "project_level_off", project: beta.id, project_name: "Beta" }]);
    const own = harness();
    both(own);
    switchProject(own, beta.id, false);
    expect(run(own, decide(own, true)).state).toBe("delivering");
  });
});

describe.each([
  ["with a stored project", true],
  ["without one", false],
])("after the decision about a run %s", (_name, stored) => {
  it.each(LATER)("%s ends the wait for the merge, with no merge command", (_what, later, why) => {
    const h = harness();
    both(h);
    const id = decide(h, stored);
    delivered(h, id);
    expect(run(h, id).state).toBe("merging");
    later(h);
    nextTry(h);
    expect(merges(h)).toBe(0);
    expect(run(h, id).state).toBe("needs_attention");
    expect(run(h, id).attention_reason).toMatch(why);
  });

  it.each(LATER)("%s before the change request is open ends it before any merge", (_what, later) => {
    const h = harness();
    both(h);
    const id = decide(h, stored);
    expect(run(h, id).state).toBe("delivering");
    later(h);
    delivered(h, id);
    nextTry(h);
    expect(merges(h)).toBe(0);
    expect(run(h, id).state).toBe("needs_attention");
  });

  it.each(LATER)("%s while the server is down sends no delivery again after the start", DISK, (_what, later) => {
    const path = onDisk();
    const h = harness(path);
    both(h);
    const id = decide(h, stored);
    h.orchestrator.runnerClosed(h.conn, "m1");
    later(h);
    h.restart();
    h.connect(["ticket", "merge", "change_request_check"]);
    expect(h.commandTypes().filter((t) => t === "run.deliver")).toEqual([]);
    expect(run(h, id).state).toBe("needs_attention");
  });
});

it("a plain save that puts the repo into one more project ends the wait, also when that project is switched on", () => {
  for (const on of [false, true]) {
    const h = harness();
    setProjects(h, []);
    const id = decide(h, false);
    expect(run(h, id).state).toBe("delivering");
    setProjects(h, [beta]);
    if (on) switchProject(h, beta.id, true);
    delivered(h, id);
    nextTry(h);
    expect(merges(h)).toBe(0);
    expect(run(h, id).attention_reason).toMatch(on ? /the projects of the run changed after the decision/ : /not set for a project of the run/);
  }
});

it("the change of another project, or of another member, does not end the delivery of a run", () => {
  const h = harness();
  const gamma: Project = { ...beta, id: "gamma-0000", name: "Gamma", repos: ["web"] };
  setProjects(h, [alpha, gamma, beta]);
  for (const p of [alpha, gamma, beta]) switchProject(h, p.id, true);
  const id = decide(h, true);
  delivered(h, id);
  switchProject(h, gamma.id, false);
  switchProject(h, beta.id, false);
  removeRepo(h, alpha.id, "web");
  deleteProject(h, gamma.id);
  nextTry(h);
  expect(merges(h)).toBe(1);
});

it("a run started for a project that is deleted before the decision waits for a person", () => {
  const h = harness();
  both(h);
  const created = h.orchestrator.createRun.bind(h.orchestrator);
  h.orchestrator.createRun = (request) => {
    const made = created(request);
    deleteProject(h, alpha.id);
    return made;
  };
  const id = decide(h, true);
  expect(run(h, id).state).toBe("to_evaluate");
  expect(h.decisions(id)[0]?.checks[0]?.reasons).toEqual([{ code: "project_missing", project: alpha.id }]);
});

it("a member list that cannot be read stops every automatic delivery", DISK, () => {
  const path = onDisk();
  const h = harness(path);
  setProjects(h, [{ ...alpha, repos: ["web"] }]);
  const db = new DatabaseSync(path);
  db.prepare("UPDATE projects SET repos = '[\"web\"'").run();
  db.close();
  const id = decide(h, false);
  expect(run(h, id).state).toBe("to_evaluate");
  expect(h.decisions(id)[0]?.checks[0]?.reasons).toEqual([{ code: "projects_unreadable" }]);
  // The list may hold solar, so a plain save must not write it anew.
  expect(() => setProjects(h, projectsNow(h))).toThrow(/Removing solar from the project Alpha/);
});

it("the decision of a run in no project records no project level", () => {
  const h = harness();
  const id = decide(h, false);
  expect(h.decisions(id)[0]).toMatchObject({ mode: "auto", version: 22 });
  expect(h.decisions(id)[0]?.policy).not.toHaveProperty("project_level");
});

it("the log line of a deleted project counts for the runs of its members, and only for those", () => {
  const h = harness();
  both(h);
  const line = (over: Partial<Run>) => h.store.lastAutoDeliveryOff({ repo: "solar", machine_id: "m1", ...over });
  expect([line({}), line({ project: beta.id })]).toEqual([0, 0]);
  deleteProject(h, beta.id);
  expect(line({})).toBeGreaterThan(0);
  expect(line({ project: beta.id })).toBe(line({}));
  expect(line({ project: alpha.id })).toBe(0);
  expect(line({ repo: "web" })).toBe(0);
});

// The older server writes only the table projects.
it("the start after a stay on an older server follows what it did to the projects", DISK, () => {
  const path = onDisk();
  const h = harness(path);
  both(h);
  const entries = () => h.store.getSettings().auto_delivery?.projects ?? {};
  const older = (sql: string) => {
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
  };
  h.restart();
  const log = () => h.store.settingsLog({ scope: "project", name: alpha.id, limit: 50 });
  const lines = log().length;
  expect(entries()[alpha.id]?.binding).toEqual({ repos: ["solar", "web"], workspaces: [] });

  older(`UPDATE projects SET repos = '["web"]' WHERE id = '${alpha.id}'; UPDATE projects SET deleted_at = '2026-12-21T10:00:00.000Z' WHERE id = '${beta.id}'`);
  h.restart();
  expect(entries()).toEqual({ [alpha.id]: expect.objectContaining({ enabled: true, binding: { repos: ["web"], workspaces: [] } }) });
  expect(log()).toHaveLength(lines + 1);
  expect(log()[0]).toMatchObject({ field: "binding", new_value: { repos: ["web"], workspaces: [] }, reason: "the members had changed when the server started" });

  setProjects(h, [alpha]);
  expect(entries()[alpha.id]?.binding).toEqual({ repos: ["web"], workspaces: [] });

  older(`UPDATE projects SET repos = '["web"' WHERE id = '${alpha.id}'`);
  h.restart();
  expect(log()).toHaveLength(lines + 1);
});
