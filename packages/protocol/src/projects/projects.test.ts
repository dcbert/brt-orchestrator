import { describe, expect, it } from "vitest";
import { applySettingsUpdate, CreateRunRequest, Run, RunTemplate, Settings, settingsUpdateError, SettingsUpdate } from "../wire/api.ts";
import { applyProjectsUpdate, OTHER_PROJECT, PROJECT_COLOURS, PROJECT_LIMITS, projectIdFrom, projectLimitReason, projectIdOf, projectOf, projectsDeciding, projectsHolding, projectsUpdateError, projectToStore, type Project, type ProjectRunFields, type ProjectTarget } from "./projects.ts";

const project = (id: string, repos: string[] = [], workspaces: string[] = [], over: Partial<Project> = {}): Project => ({ id, name: id, colour: "blue", repos, workspaces, ...over });

describe("projectOf", () => {
  const alpha = project("alpha-k3f9", ["solar", "web"], ["work"]);
  const beta = project("beta-x1y2", ["solar", "recipe"], ["lab"]);
  const projects = [alpha, beta];

  it("takes the stored project when it names a project now, whatever the members", () => {
    expect(projectOf({ repo: "solar", project: "beta-x1y2" }, projects)).toBe(beta);
    expect(projectOf({ repo: "photobook", project: "beta-x1y2" }, projects)).toBe(beta);
  });

  it("derives the project when the stored id names no project now (a deleted project)", () => {
    expect(projectOf({ repo: "recipe", project: "gone-0000" }, projects)).toBe(beta);
    expect(projectOf({ repo: "photobook", project: "gone-0000" }, projects)).toBe(OTHER_PROJECT);
  });

  it("takes the first project that holds the workspace of a workspace run, before its repo", () => {
    expect(projectOf({ repo: "solar", workspace: "lab" }, projects)).toBe(beta);
    expect(projectOf({ repo: "recipe", workspace: "work" }, projects)).toBe(alpha);
  });

  it("gives a workspace run whose workspace is in no project the project of its repo", () => {
    expect(projectOf({ repo: "recipe", workspace: "elsewhere" }, projects)).toBe(beta);
    expect(projectOf({ repo: "elsewhere", workspace: "elsewhere" }, projects)).toBe(OTHER_PROJECT);
  });

  it("gives a repo in two projects the first in list order", () => {
    expect(projectOf({ repo: "solar" }, projects)).toBe(alpha);
    expect(projectOf({ repo: "solar" }, [beta, alpha])).toBe(beta);
  });

  it("keeps a run with a stored project in it when its repo leaves; a run without one follows the members", () => {
    const after = [{ ...alpha, repos: ["web"] }, beta];
    expect(projectOf({ repo: "solar", project: alpha.id }, after)).toBe(after[0]);
    expect(projectOf({ repo: "solar" }, after)).toBe(beta);
    expect(projectOf({ repo: "web", workspace: undefined }, [{ ...alpha, repos: [] }])).toBe(OTHER_PROJECT);
  });

  it("puts a terminal run outside a repo in Other unless a person adds that name", () => {
    expect(projectOf({ repo: "(other folder)" }, projects)).toBe(OTHER_PROJECT);
    expect(projectOf({ repo: "(other folder)" }, [...projects, project("misc-aaaa", ["(other folder)"])])?.valueOf()).toMatchObject({ id: "misc-aaaa" });
  });

  it("puts every run in Other without projects, and reads an old run with no field", () => {
    expect(projectOf({ repo: "solar" }, undefined)).toBe(OTHER_PROJECT);
    expect(projectOf({ repo: "solar" }, [])).toBe(OTHER_PROJECT);
    expect(projectIdOf({ repo: "solar" }, projects)).toBe(alpha.id);
    expect(projectIdOf({ repo: "x" }, projects)).toBe(OTHER_PROJECT);
  });

  it("ignores a stored value that is not a string", () => {
    expect(projectOf({ repo: "recipe", project: 42 }, projects)).toBe(beta);
    expect(projectOf({ repo: "recipe", project: null }, projects)).toBe(beta);
  });
});

// Property tests over random settings and runs, with a fixed seed so a failure repeats.
function random(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T;
  const some = <T>(list: readonly T[], max: number): T[] => Array.from({ length: int(max + 1) }, () => pick(list));
  const shuffle = <T>(list: readonly T[]): T[] => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  };
  return { next, int, pick, some, shuffle };
}

const REPOS = ["solar", "web", "recipe", "photobook", "(other folder)", "", "Solar", "a/b"];
const WORKSPACES = ["work", "lab", "home", ""];
const NAMES = ["Alpha", "", "  ", "alpha", "Beta", "‮evil", "Other"];

function world(seed: number) {
  const r = random(seed);
  const ids = Array.from({ length: r.int(6) }, (_, i) => `p${i}-${seed % 1000}`);
  const projects: Project[] = ids.map((id) => project(id, r.some(REPOS, 4), r.some(WORKSPACES, 2), { name: r.pick(NAMES) }));
  const storedIds = [...ids, "deleted-0000", "", "other", "all"];
  const runs: ProjectRunFields[] = Array.from({ length: 30 }, () => {
    const run: ProjectRunFields = { repo: r.pick(REPOS) };
    const shape = r.int(4);
    if (shape >= 1) run.workspace = r.pick(WORKSPACES);
    if (shape >= 2) run.project = r.pick(storedIds);
    if (shape === 3 && r.int(2) === 0) run.workspace = undefined;
    return run;
  });
  return { r, projects, runs };
}

// The order of the design, written as a separate rule list so the two can be compared.
function expected(run: ProjectRunFields, projects: readonly Project[]): string {
  const steps: ((p: Project) => boolean)[] = [
    (p) => typeof run.project === "string" && p.id === run.project,
    (p) => typeof run.workspace === "string" && run.workspace !== "" && p.workspaces.includes(run.workspace),
    (p) => p.repos.includes(run.repo),
  ];
  for (const step of steps) {
    const hit = projects.filter(step)[0];
    if (hit !== undefined) return hit.id;
  }
  return OTHER_PROJECT;
}

describe("projectOf over random settings and runs", () => {
  const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);

  it("gives every run exactly one project of the list or Other, by the order of the design", () => {
    for (const seed of SEEDS) {
      const { projects, runs } = world(seed);
      for (const run of runs) {
        const got = projectOf(run, projects);
        expect(got === OTHER_PROJECT || projects.includes(got), `seed ${seed}`).toBe(true);
        expect(projectIdOf(run, projects), `seed ${seed} ${JSON.stringify(run)}`).toBe(expected(run, projects));
      }
    }
  });

  it("is deterministic and changes neither the run nor the projects", () => {
    for (const seed of SEEDS) {
      const { projects, runs } = world(seed);
      const before = JSON.stringify({ projects, runs });
      const first = runs.map((run) => projectIdOf(run, projects));
      const second = runs.map((run) => projectIdOf(run, structuredClone(projects)));
      expect(second).toEqual(first);
      expect(JSON.stringify({ projects, runs })).toBe(before);
    }
  });

  it("splits the runs so the counts of the projects and Other add up to the number of runs", () => {
    for (const seed of SEEDS) {
      const { projects, runs } = world(seed);
      const counts = new Map<string, number>();
      for (const run of runs) counts.set(projectIdOf(run, projects), (counts.get(projectIdOf(run, projects)) ?? 0) + 1);
      expect([...counts.values()].reduce((a, b) => a + b, 0)).toBe(runs.length);
      for (const id of counts.keys()) expect(id === OTHER_PROJECT || projects.some((p) => p.id === id)).toBe(true);
    }
  });

  it("moves no run with a stored project that exists when the projects are reordered, and no run held by one project only", () => {
    for (const seed of SEEDS) {
      const { r, projects, runs } = world(seed);
      const reordered = r.shuffle(projects);
      for (const run of runs) {
        const stored = typeof run.project === "string" && projects.some((p) => p.id === run.project);
        const holders = projects.filter((p) => (run.workspace ? p.workspaces.includes(run.workspace) : false) || p.repos.includes(run.repo));
        if (stored || holders.length <= 1) expect(projectIdOf(run, reordered), `seed ${seed}`).toBe(projectIdOf(run, projects));
      }
    }
  });

  it("derives a run whose stored project is deleted as if it had none", () => {
    for (const seed of SEEDS) {
      const { r, projects, runs } = world(seed);
      if (projects.length === 0) continue;
      const gone = r.pick(projects);
      const left = projects.filter((p) => p !== gone);
      for (const run of runs.filter((x) => x.project === gone.id)) {
        expect(projectIdOf(run, left)).toBe(projectIdOf({ repo: run.repo, workspace: run.workspace }, left));
      }
    }
  });

  // A new project that holds a workspace can take a workspace run that had the project of its repo: step 2 is first.
  it("does not move a run that has a project when a new project of repos is added at the end", () => {
    for (const seed of SEEDS) {
      const { projects, runs } = world(seed);
      const more = [...projects, project("new-zzzz", REPOS)];
      for (const run of runs) {
        const before = projectIdOf(run, projects);
        if (before !== OTHER_PROJECT) expect(projectIdOf(run, more)).toBe(before);
      }
    }
  });
});

describe("projectToStore", () => {
  const alpha = project("alpha-k3f9", ["solar", "web"], ["work"], { name: "Alpha" });
  const beta = project("beta-x1y2", ["solar", "recipe"], ["lab"], { name: "Beta" });
  const projects = [alpha, beta];

  it("stores the one project that holds the target when the request names none", () => {
    expect(projectToStore({ repo: "web" }, projects)).toEqual({ project: "alpha-k3f9" });
    expect(projectToStore({ repo: "recipe" }, projects)).toEqual({ project: "beta-x1y2" });
    expect(projectToStore({ repo: "elsewhere", workspace: "lab" }, projects)).toEqual({ project: "beta-x1y2" });
  });

  it("stores nothing for a target in no project, or in several without a choice: projectOf gives the default then", () => {
    expect(projectToStore({ repo: "photobook" }, projects)).toEqual({ project: undefined });
    expect(projectToStore({ repo: "solar" }, undefined)).toEqual({ project: undefined });
    expect(projectToStore({ repo: "solar" }, projects)).toEqual({ project: undefined });
    expect(projectToStore({ repo: "elsewhere", workspace: "elsewhere", picked_repos: ["web", "recipe"] }, projects)).toEqual({ project: undefined });
  });

  it("follows the order of projectOf without a choice: the workspace first, then the repo, never a picked repo", () => {
    expect(projectToStore({ repo: "web", workspace: "lab" }, projects)).toEqual({ project: "beta-x1y2" });
    expect(projectToStore({ repo: "solar", workspace: "elsewhere" }, projects)).toEqual({ project: undefined });
    expect(projectToStore({ repo: "HelpDesk", workspace: "elsewhere", picked_repos: ["web"] }, projects)).toEqual({ project: undefined });
    expect(projectToStore({ repo: "HelpDesk", workspace: "elsewhere", picked_repos: ["web"], project: "alpha-k3f9" }, projects)).toEqual({ project: "alpha-k3f9" });
  });

  it("stores the named project when it holds the repo, the workspace or a picked repo", () => {
    expect(projectToStore({ repo: "solar", project: "beta-x1y2" }, projects)).toEqual({ project: "beta-x1y2" });
    expect(projectToStore({ repo: "recipe", workspace: "work", project: "alpha-k3f9" }, projects)).toEqual({ project: "alpha-k3f9" });
    expect(projectToStore({ repo: "elsewhere", workspace: "elsewhere", picked_repos: ["recipe"], project: "beta-x1y2" }, projects)).toEqual({ project: "beta-x1y2" });
  });

  it("refuses a project that does not hold the target, a deleted or unknown id, and the reserved ids", () => {
    expect(projectToStore({ repo: "recipe", project: "alpha-k3f9" }, projects)).toEqual({ error: "project: the project “Alpha” does not hold the repo recipe." });
    expect(projectToStore({ repo: "photobook", project: "alpha-k3f9" }, projects)).toEqual({ error: "project: the project “Alpha” does not hold the repo photobook." });
    expect(projectToStore({ repo: "x", workspace: "home", project: "beta-x1y2" }, projects)).toEqual({ error: "project: the project “Beta” does not hold the workspace home or its repos." });
    expect(projectToStore({ repo: "solar", project: "gone-0000" }, projects, new Set(["gone-0000"]))).toEqual({ error: "project: the project gone-0000 was deleted." });
    expect(projectToStore({ repo: "solar", project: "nope-0000" }, projects)).toEqual({ error: "project: no project has the id nope-0000." });
    expect(projectToStore({ repo: "solar", project: "alpha-k3f9" }, undefined)).toEqual({ error: "project: no project has the id alpha-k3f9." });
    for (const id of ["other", "all"]) expect(projectToStore({ repo: "solar", project: id }, projects)).toEqual({ error: `project: ${id} is not a project; leave project out for a run that is in no project.` });
  });

  it("over random settings and requests: a stored value names a project now that holds the target, and projectOf agrees", () => {
    for (const seed of Array.from({ length: 300 }, (_, i) => i + 1)) {
      const { r, projects } = world(seed);
      const ids = [...projects.map((p) => p.id), "deleted-0000", "other", "all", "nope-1111"];
      for (let i = 0; i < 30; i++) {
        const target: ProjectTarget & { project?: string } = { repo: r.pick(REPOS) };
        if (r.int(2) === 0) target.workspace = r.pick(WORKSPACES);
        if (target.workspace !== undefined && r.int(2) === 0) target.picked_repos = r.some(REPOS, 3);
        if (r.int(2) === 0) target.project = r.pick(ids);
        const holders = projectsHolding(target, projects);
        const got = projectToStore(target, projects, new Set(["deleted-0000"]));
        const label = `seed ${seed} ${JSON.stringify(target)}`;
        if ("error" in got) {
          expect(target.project, label).toBeDefined();
          expect(holders.some((p) => p.id === target.project), label).toBe(false);
          continue;
        }
        if (target.project !== undefined) expect(got.project, label).toBe(target.project);
        else {
          expect(got.project, label).toBe(projectsDeciding(target, projects).length === 1 ? projectsDeciding(target, projects)[0]?.id : undefined);
          // Not chosen: the stored value is what projectOf derives for the same run without it.
          if (got.project !== undefined) expect(projectIdOf({ repo: target.repo, workspace: target.workspace }, projects), label).toBe(got.project);
        }
        if (got.project !== undefined) {
          expect(holders.map((p) => p.id), label).toContain(got.project);
          expect(projectIdOf({ repo: target.repo, workspace: target.workspace, project: got.project }, projects), label).toBe(got.project);
        }
        if (holders.length === 0) expect(got.project, label).toBeUndefined();
      }
    }
  });
});

describe("project in the run, the request and the template", () => {
  const base = { id: "r1", kind: "ticket", repo: "solar", machine_id: null, session_id: null, state: "queued", created_at: "2026-12-20T10:00:00.000Z", updated_at: "2026-12-20T10:00:00.000Z" };

  it("reads a stored run with and without project", () => {
    expect(Run.parse(base).project).toBeUndefined();
    expect(Run.parse({ ...base, project: "beta-x1y2" }).project).toBe("beta-x1y2");
  });

  it("takes an optional project id in a request and refuses a string that cannot be an id", () => {
    const request = { kind: "prompt", repo: "solar", prompt: "p" };
    expect(CreateRunRequest.parse(request)).not.toHaveProperty("project");
    expect(CreateRunRequest.parse({ ...request, project: "beta-x1y2" })).toMatchObject({ project: "beta-x1y2" });
    for (const bad of ["", "Beta", "beta x", "a".repeat(41), "‮beta", "../x", 7, null]) expect(CreateRunRequest.safeParse({ ...request, project: bad }).success, String(bad)).toBe(false);
  });

  it("keeps the project of a template and checks its form on a save", () => {
    const template = { id: "t1", name: "fix", kind: "ticket", repo: "solar", project: "beta-x1y2" };
    expect(RunTemplate.parse(template).project).toBe("beta-x1y2");
    expect(SettingsUpdate.safeParse({ templates: [template] }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ templates: [{ ...template, project: "Beta Team" }] }).success).toBe(false);
  });
});

describe("projectIdFrom", () => {
  it("makes a lower-case id with the suffix, within the limit", () => {
    expect(projectIdFrom("Alpha Team", "k3f9")).toBe("alpha-team-k3f9");
    expect(projectIdFrom("Café ÜBER!", "a1b2")).toBe("cafe-uber-a1b2");
    expect(projectIdFrom("项目", "a1b2")).toBe("project-a1b2");
    const long = projectIdFrom("x".repeat(100), "a1b2");
    expect(long.length).toBeLessThanOrEqual(PROJECT_LIMITS.id);
    expect(long).toMatch(/^[a-z0-9-]+$/);
  });
});

describe("the check of a save", () => {
  const stored: Project[] = [project("alpha-k3f9", ["solar"], ["work"], { name: "Alpha" })];
  const err = (update: Project[], used: string[] = []) => projectsUpdateError(stored, update, new Set(used), 1);

  it("accepts the stored projects and a valid new one", () => {
    expect(err(stored)).toBeNull();
    expect(err([...stored, project("beta-x1y2", ["solar", "never-reported"], [], { name: "Beta", colour: "violet" })])).toBeNull();
    expect(projectsUpdateError(stored, undefined)).toBeNull();
  });

  it("refuses the id of a deleted project for a new project", () => {
    expect(err([project("gone-0000", [], [], { name: "Gone" })], ["gone-0000", "alpha-k3f9"])).toBe("projects: the id gone-0000 was used by a deleted project; a new project needs a new id.");
  });

  it.each([
    ["too many projects", Array.from({ length: PROJECT_LIMITS.projects + 1 }, (_, i) => project(`p-${i}`, [], [], { name: `P ${i}` })), /projects: at most 50 projects/],
    ["a bad id", [project("Alpha_1", [], [], { name: "A" })], /the id of the project “A” must be/],
    ["a reserved id", [project("all", [], [], { name: "A" })], /the id all is reserved/],
    ["a duplicate id", [stored[0] as Project, stored[0] as Project], /two projects have the id alpha-k3f9/],
    ["an empty name", [project("b-1", [], [], { name: "" })], /project number 1: it needs a name/],
    ["a long name", [project("b-1", [], [], { name: "n".repeat(61) })], /its name is longer than 60 characters/],
    ["a bidi name", [project("b-1", [], [], { name: "a\u202Eb" })], /control, bidi or zero-width/],
    ["a zero-width name", [project("b-1", [], [], { name: "a\u200Bb" })], /control, bidi or zero-width/],
    ["a control name", [project("b-1", [], [], { name: "a\nb" })], /control, bidi or zero-width/],
    ["the reserved name Other", [project("b-1", [], [], { name: "other" })], /the name “other” is reserved/],
    ["the reserved name All projects", [project("b-1", [], [], { name: "ALL PROJECTS" })], /is reserved/],
    ["a name that differs only in case", [...stored, project("b-1", [], [], { name: "ALPHA" })], /another project has the same name/],
    ["a free colour", [project("b-1", [], [], { name: "B", colour: "#ff0000" })], /its colour must be one of/],
    ["too many repos", [project("b-1", Array.from({ length: 501 }, (_, i) => `r${i}`), [], { name: "B" })], /its repos are more than 500/],
    ["too many workspaces", [project("b-1", [], Array.from({ length: 51 }, (_, i) => `w${i}`), { name: "B" })], /its workspaces are more than 50/],
    ["a long repo name", [project("b-1", ["r".repeat(201)], [], { name: "B" })], /in its repos is longer than 200 characters/],
    ["a repo with a bidi character", [project("b-1", ["so\u202Eryn"], [], { name: "B" })], /in its repos has a control, bidi or zero-width/],
    ["a repo twice", [project("b-1", ["solar", "solar"], [], { name: "B" })], /its repos list “solar” twice/],
    ["a bad workspace name", [project("b-1", [], ["a b"], { name: "B" })], /is not a workspace name/],
  ])("refuses %s with a text that names the field", (_, update, text) => {
    expect(err(update)).toMatch(text);
    expect(err(update)).toMatch(/^projects: /);
  });

  it.each([
    ["Café", "Cafe\u0301"],
    ["Alpha", "\uFF21lpha"],
    ["ALPHA", "alpha"],
  ])("takes %s and %s as the same name", (a, b) => {
    expect(err([project("a-1", [], [], { name: a }), project("b-1", [], [], { name: b })])).toMatch(/another project has the same name/);
  });

  it.each(["\uFF2Fther", "ＡＬＬ projects"])("refuses the reserved name written as %s", (name) => {
    expect(err([project("b-1", [], [], { name })])).toMatch(/is reserved/);
  });

  it.each(["\u3164", "\u2800\u2800", "\u3164 \u115F"])("refuses a name that looks empty (%#)", (name) => {
    expect(err([project("b-1", [], [], { name })])).toMatch(/its name has no visible character/);
  });

  it("stores the name trimmed and composed, as typed otherwise", () => {
    const update = SettingsUpdate.parse({ projects: [project("b-1", [], [], { name: "  Cafe\u0301 \uFF21  " })] });
    expect(update.projects?.[0]?.name).toBe("Caf\u00e9 \uFF21");
  });

  it("saves a stored over-long or odd value unchanged", () => {
    const odd: Project[] = [project("x", ["r".repeat(300), "a\u202Eb"], ["not a name"], { name: "n".repeat(90), colour: "#123456" })];
    expect(projectsUpdateError(odd, odd, new Set(), 1)).toBeNull();
    expect(projectsUpdateError(odd, [{ ...(odd[0] as Project), repos: ["r".repeat(300)] }], new Set(), 1)).toBeNull();
    expect(projectsUpdateError(odd, [{ ...(odd[0] as Project), name: "m".repeat(90) }], new Set(), 1)).toMatch(/longer than 60/);
  });

  it("knows the 8 colours", () => {
    expect(PROJECT_COLOURS).toHaveLength(8);
  });
});

describe("projects in the settings document", () => {
  const stored = Settings.parse({ version: 3, projects: [project("alpha-k3f9", ["solar"], [], { name: "Alpha" })] });

  it("loads and saves a stored document without projects", () => {
    const old = Settings.parse({ version: 1, repo_limits: { solar: 2 } });
    expect(old.projects).toBeUndefined();
    const update = SettingsUpdate.parse({ version: 1, repo_limits: { solar: 2 } });
    expect(settingsUpdateError(old, update)).toBeNull();
    expect(applySettingsUpdate(old, update).projects).toBeUndefined();
  });

  it("keeps the stored projects for a PUT without projects", () => {
    const update = SettingsUpdate.parse({ version: 3 });
    expect(applySettingsUpdate(stored, update).projects).toEqual(stored.projects);
  });

  it("replaces them for a PUT with projects, and [] deletes them all", () => {
    expect(applySettingsUpdate(stored, SettingsUpdate.parse({ projects: [] })).projects).toEqual([]);
    const renamed = SettingsUpdate.parse({ projects: [{ ...stored.projects?.[0], name: "  Alpha two  " }] });
    expect(applySettingsUpdate(stored, renamed).projects?.[0]?.name).toBe("Alpha two");
  });

  it("needs the version when the body carries projects, not otherwise", () => {
    expect(settingsUpdateError(stored, SettingsUpdate.parse({ projects: stored.projects }))).toMatch(/^projects: send the version of the settings you read/);
    expect(settingsUpdateError(stored, SettingsUpdate.parse({ version: 3, projects: stored.projects }))).toBeNull();
    expect(settingsUpdateError(stored, SettingsUpdate.parse({}))).toBeNull();
  });

  it("keeps a stored slot limit for a project sent without it, sets a number and removes it with null", () => {
    const limited = Settings.parse({ version: 3, projects: [project("alpha-k3f9", ["solar"], [], { name: "Alpha", slot_limit: 2 })] });
    const base: Project = project("alpha-k3f9", ["solar"], [], { name: "Alpha" });
    expect(applySettingsUpdate(limited, SettingsUpdate.parse({ version: 3, projects: [base] })).projects?.[0]?.slot_limit).toBe(2);
    expect(applySettingsUpdate(limited, SettingsUpdate.parse({ version: 3, projects: [{ ...base, slot_limit: 5 }] })).projects?.[0]?.slot_limit).toBe(5);
    expect(applySettingsUpdate(limited, SettingsUpdate.parse({ version: 3, projects: [{ ...base, slot_limit: null }] })).projects?.[0]).not.toHaveProperty("slot_limit");
    // A new project sent without it has none; the limit of a deleted project does not pass to another id.
    expect(applyProjectsUpdate(limited.projects, [{ ...base, id: "beta-x1y2" }])[0]).not.toHaveProperty("slot_limit");
  });

  it("checks a new or changed slot limit: a whole number from 1 to 1000, or none", () => {
    const err = (slot_limit: unknown) => settingsUpdateError(stored, SettingsUpdate.parse({ version: 3, projects: [{ ...stored.projects?.[0], slot_limit }] }));
    for (const ok of [1, 1000, null, undefined]) expect(err(ok)).toBeNull();
    for (const bad of [0, -1, 1.5, 1001]) expect(err(bad)).toBe("projects: the project “Alpha”: its slot limit must be a whole number from 1 to 1000, or none.");
    expect(() => SettingsUpdate.parse({ version: 3, projects: [{ ...stored.projects?.[0], slot_limit: "2" }] })).toThrow();
  });

  it("words the reason of a run that waits for its project, with a clean name", () => {
    expect(projectLimitReason("Alpha", 3)).toBe("the project Alpha is at its limit of 3 runs");
    expect(projectLimitReason("Alpha", 1)).toBe("the project Alpha is at its limit of 1 run");
    expect(projectLimitReason("A\u200bB", 1)).toBe("the project AB is at its limit of 1 run");
  });

  it("refuses a deleted id through settingsUpdateError", () => {
    const update = SettingsUpdate.parse({ version: 3, projects: [project("gone-0000", [], [], { name: "Gone" })] });
    expect(settingsUpdateError(stored, update, new Set(["gone-0000"]))).toMatch(/was used by a deleted project/);
  });
});
