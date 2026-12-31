import { describe, expect, it } from "vitest";
import { choosePlacement, projectLoads, projectSlotLimits, type Project, type Run } from "@brt/protocol";
import { planRuns, type NamedProjectLimits, type QueuedRun, type SchedulerMachine } from "./scheduler.ts";

const machine = (id: string, over: Partial<SchedulerMachine> = {}): SchedulerMachine => ({
  id,
  online: true,
  enabled: true,
  draining: false,
  repos: ["solar", "web", "api"],
  labels: [],
  capacity: 4,
  ...over,
});

let clock = 0;
const run = (id: string, project: string, over: Partial<QueuedRun> = {}): QueuedRun => ({
  id,
  repo: "solar",
  labels: [],
  pinned: null,
  created_at: `2026-12-13T10:${String(Math.floor(clock / 60) % 60).padStart(2, "0")}:${String(clock++ % 60).padStart(2, "0")}.000Z`,
  project,
  ...over,
});

const limits = (limit: Record<string, number>, load: Record<string, number> = {}): NamedProjectLimits => ({
  limits: limit,
  load: new Map(Object.entries(load)),
  names: new Map([
    ["alpha", "Alpha"],
    ["beta", "Beta"],
  ]),
});

const plan = (runs: QueuedRun[], machines: SchedulerMachine[], projects: NamedProjectLimits, load: Record<string, number> = {}, repoLimits: Record<string, number> = {}) => {
  const result = planRuns(runs, machines, new Map(Object.entries(load)), { limits: repoLimits, load: new Map() }, [], projects);
  return { assigned: Object.fromEntries(result.assignments.map((a) => [a.runId, a.machineId])), reasons: Object.fromEntries(result.reasons), order: result.assignments.map((a) => a.runId) };
};

describe("the slot limit of a project in planRuns", () => {
  it("holds the runs of a project at its limit and places the runs of other projects and of Other after them", () => {
    const result = plan([run("a1", "alpha"), run("a2", "alpha"), run("b1", "beta"), run("o1", "other")], [machine("m")], limits({ alpha: 1 }));
    expect(result.assigned).toEqual({ a1: "m", b1: "m", o1: "m" });
    expect(result.reasons).toEqual({ a2: "the project Alpha is at its limit of 1 run" });
  });

  it("counts the runs that hold a slot now, and a project over its limit starts nothing and stops nothing", () => {
    expect(plan([run("a1", "alpha")], [machine("m")], limits({ alpha: 2 }, { alpha: 3 }), { m: 3 })).toEqual({
      assigned: {},
      order: [],
      reasons: { a1: "the project Alpha is at its limit of 2 runs" },
    });
    expect(plan([run("a1", "alpha")], [machine("m")], limits({ alpha: 2 }, { alpha: 1 }), { m: 1 }).assigned).toEqual({ a1: "m" });
  });

  it("does not let a high-priority run of a full project block lower-priority runs of other projects", () => {
    const high = run("high", "alpha", { priority: 9 });
    const low = run("low", "beta");
    expect(plan([high, low], [machine("m", { capacity: 2 })], limits({ alpha: 1 }, { alpha: 1 }), { m: 1 }).assigned).toEqual({ low: "m" });
    // When the run of alpha ends, the high-priority run goes first and takes the only free slot.
    const later = plan([high, run("low2", "beta")], [machine("m", { capacity: 2 })], limits({ alpha: 1 }, { alpha: 0 }), { m: 1 });
    expect(later.order).toEqual(["high"]);
    expect(later.reasons).toEqual({ low2: "machine m is busy (2 of 2 slots used)" });
  });

  it("names the project limit before a repo limit and before a busy machine", () => {
    const both = plan([run("a1", "alpha")], [machine("m", { capacity: 1 })], limits({ alpha: 1 }, { alpha: 1 }), { m: 1 }, { solar: 1 });
    expect(both.reasons).toEqual({ a1: "the project Alpha is at its limit of 1 run" });
    const repoOnly = planRuns([run("a1", "alpha")], [machine("m")], new Map(), { limits: { solar: 1 }, load: new Map([["solar", 1]]) }, [], limits({ alpha: 2 }, { alpha: 1 }));
    expect(Object.fromEntries(repoOnly.reasons)).toEqual({ a1: "the repo solar is at its limit of 1 run" });
  });

  it("holds a pinned run and a workspace run by the limit of their project", () => {
    const pinned = run("p", "alpha", { pinned: "m" });
    const workspace = run("w", "alpha", { workspace: "work", kind: "ticket" });
    const result = plan([pinned, workspace], [machine("m", { workspace: "work", capabilities: ["ticket", "workspace"] })], limits({ alpha: 1 }, { alpha: 1 }));
    expect(result.reasons).toEqual({ p: "the project Alpha is at its limit of 1 run", w: "the project Alpha is at its limit of 1 run" });
  });

  it("gives Other no limit, and the id when the project has no name in the map", () => {
    expect(plan([run("o1", "other"), run("o2", "other")], [machine("m")], limits({ other: 1 })).assigned).toEqual({ o1: "m", o2: "m" });
    expect(plan([run("g1", "gone")], [machine("m")], limits({ gone: 1 }, { gone: 1 })).reasons).toEqual({ g1: "the project gone is at its limit of 1 run" });
  });

  it("cleans the name of the reason and cuts a long one", () => {
    const named: NamedProjectLimits = { limits: { alpha: 1 }, load: new Map([["alpha", 1]]), names: new Map([["alpha", `A\u202eB${"x".repeat(60)}`]]) };
    expect(plan([run("a1", "alpha")], [machine("m")], named).reasons.a1).toBe(`the project AB${"x".repeat(38)}… is at its limit of 1 run`);
  });

  it("changes nothing without projects", () => {
    const runs = [run("r1", "other"), run("r2", "other", { priority: 3 }), run("r3", "other")];
    const machines = [machine("m", { capacity: 2 })];
    const without = planRuns(runs, machines, new Map(), { limits: {}, load: new Map() });
    const withNone = planRuns(runs, machines, new Map(), { limits: {}, load: new Map() }, [], limits({}));
    expect(withNone).toEqual(without);
  });
});

const alpha: Project = { id: "alpha", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: ["work"], slot_limit: 2 };
const beta: Project = { id: "beta", name: "Beta", colour: "teal", repos: ["web", "api"], workspaces: [] };

const placed = (over: Partial<Run> & { id: string }): Run =>
  ({ kind: "prompt", repo: "solar", labels: [], machine_id: "m", session_id: null, state: "running", created_at: "2026-12-13T10:00:00.000Z", updated_at: "2026-12-13T10:00:00.000Z", ...over }) as Run;

describe("projectLoads", () => {
  it("counts the runs that hold a slot by projectIdOf of now: queued with a machine, preparing, running, delivering", () => {
    const runs = [
      placed({ id: "q", state: "queued" }),
      placed({ id: "p", state: "preparing" }),
      placed({ id: "r", state: "running" }),
      placed({ id: "d", state: "delivering" }),
      placed({ id: "waiting", state: "queued", machine_id: null }),
      placed({ id: "eval", state: "to_evaluate" }),
      placed({ id: "input", state: "needs_input" }),
      placed({ id: "attention", state: "needs_attention" }),
      placed({ id: "done", state: "delivered" }),
      placed({ id: "terminal", kind: "terminal", state: "running" }),
    ];
    expect(projectLoads(runs, [alpha, beta])).toEqual(new Map([["alpha", 4]]));
    expect(projectLoads(runs, [])).toEqual(new Map());
    expect(projectLoads(runs, undefined)).toEqual(new Map());
  });

  it("counts a stored project before the derived one, and a run whose stored project is deleted for its derived project", () => {
    const runs = [placed({ id: "s", repo: "web", project: "beta" }), placed({ id: "d", repo: "web" }), placed({ id: "x", repo: "api", project: "deleted-1" })];
    expect(projectLoads(runs, [alpha, beta])).toEqual(new Map([["beta", 2], ["alpha", 1]]));
    // A rename changes nothing; a reorder moves the run without a stored project.
    expect(projectLoads(runs, [{ ...alpha, name: "Renamed" }, beta])).toEqual(new Map([["beta", 2], ["alpha", 1]]));
    expect(projectLoads(runs, [beta, alpha])).toEqual(new Map([["beta", 3]]));
  });

  it("counts a workspace run once, for its one project, whatever repos it changes", () => {
    const runs = [placed({ id: "w", repo: "api", workspace: "work", workspace_repos: ["solar", "api"] })];
    expect(projectLoads(runs, [alpha, beta])).toEqual(new Map([["alpha", 1]]));
  });

  it("gives the limits by project id, and none to a project without one", () => {
    expect(projectSlotLimits([alpha, beta])).toEqual({ alpha: 2 });
    expect(projectSlotLimits(undefined)).toEqual({});
  });
});

// Property tests over random queues, machines and limits. A small seeded generator keeps every failure reproducible.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROJECTS = ["alpha", "beta", "gamma", "other"];
const REPOS = ["solar", "web", "api"];

function scenario(seed: number) {
  const random = rng(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const machines = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, i) =>
    machine(`m${i}`, { capacity: 1 + Math.floor(random() * 4), repos: REPOS.filter(() => random() < 0.8), online: random() < 0.9 }),
  );
  const projectLimits: Record<string, number> = {};
  for (const p of PROJECTS) if (p !== "other" && random() < 0.7) projectLimits[p] = 1 + Math.floor(random() * 3);
  const repoLimits: Record<string, number> = {};
  for (const r of REPOS) if (random() < 0.3) repoLimits[r] = 1 + Math.floor(random() * 3);
  // Start loads: sometimes over a limit, as after a reorder or a lowered limit.
  const projectLoad: Record<string, number> = {};
  for (const p of PROJECTS) projectLoad[p] = Math.floor(random() * 4);
  const load: Record<string, number> = {};
  for (const m of machines) load[m.id] = Math.floor(random() * (m.capacity + 1));
  const queued = Array.from({ length: Math.floor(random() * 12) }, (_, i) =>
    run(`r${i}`, pick(PROJECTS), { repo: pick(REPOS), priority: Math.floor(random() * 3), created_at: `2026-12-13T10:00:${String(Math.floor(random() * 60)).padStart(2, "0")}.000Z` }),
  );
  return { machines, projectLimits, repoLimits, projectLoad, load, queued };
}

describe("the slot limit of a project, over random queues", () => {
  const seeds = Array.from({ length: 400 }, (_, i) => i + 1);

  it("never places a run of a project at or over its limit, and never passes a limit by scheduling", () => {
    for (const seed of seeds) {
      const s = scenario(seed);
      const result = planRuns(
        s.queued,
        s.machines,
        new Map(Object.entries(s.load)),
        { limits: s.repoLimits, load: new Map() },
        [],
        { limits: s.projectLimits, load: new Map(Object.entries(s.projectLoad)), names: new Map() },
      );
      const added = new Map<string, number>();
      for (const a of result.assignments) {
        const p = s.queued.find((r) => r.id === a.runId)?.project ?? "";
        added.set(p, (added.get(p) ?? 0) + 1);
      }
      for (const [p, n] of added) {
        const limit = s.projectLimits[p];
        if (limit === undefined) continue;
        const before = s.projectLoad[p] ?? 0;
        // Only a run under its limit starts: the sum stays at most the limit, and a project that was over it gets none.
        expect(before + n <= limit || n === 0, `seed ${seed}, project ${p}`).toBe(true);
        expect(n <= Math.max(0, limit - before), `seed ${seed}, project ${p}`).toBe(true);
      }
    }
  });

  it("starts every run that fits under all limits once the plan is done (no run is left that could start)", () => {
    for (const seed of seeds) {
      const s = scenario(seed);
      const result = planRuns(
        s.queued,
        s.machines,
        new Map(Object.entries(s.load)),
        { limits: s.repoLimits, load: new Map() },
        [],
        { limits: s.projectLimits, load: new Map(Object.entries(s.projectLoad)), names: new Map() },
      );
      const used = new Map(Object.entries(s.load));
      const repoUsed = new Map<string, number>();
      const projectUsed = new Map(Object.entries(s.projectLoad));
      for (const a of result.assignments) {
        const r = s.queued.find((q) => q.id === a.runId);
        if (r === undefined) continue;
        used.set(a.machineId, (used.get(a.machineId) ?? 0) + 1);
        repoUsed.set(r.repo, (repoUsed.get(r.repo) ?? 0) + 1);
        projectUsed.set(r.project ?? "", (projectUsed.get(r.project ?? "") ?? 0) + 1);
      }
      for (const r of s.queued) {
        if (result.assignments.some((a) => a.runId === r.id)) continue;
        const choice = choosePlacement(r, s.machines, used, { limits: s.repoLimits, load: repoUsed }, { limits: s.projectLimits, load: projectUsed });
        expect(choice.kind, `seed ${seed}, run ${r.id}`).not.toBe("machine");
        expect(result.reasons.has(r.id), `seed ${seed}, run ${r.id}`).toBe(true);
      }
    }
  });

  it("starts the runs in the order priority, then age", () => {
    for (const seed of seeds) {
      const s = scenario(seed);
      const result = planRuns(
        s.queued,
        s.machines,
        new Map(Object.entries(s.load)),
        { limits: s.repoLimits, load: new Map() },
        [],
        { limits: s.projectLimits, load: new Map(Object.entries(s.projectLoad)), names: new Map() },
      );
      const started = result.assignments.map((a) => s.queued.find((r) => r.id === a.runId) as QueuedRun);
      for (let i = 1; i < started.length; i += 1) {
        const a = started[i - 1] as QueuedRun;
        const b = started[i] as QueuedRun;
        const ok = (a.priority ?? 0) > (b.priority ?? 0) || ((a.priority ?? 0) === (b.priority ?? 0) && a.created_at <= b.created_at);
        expect(ok, `seed ${seed}: ${a.id} before ${b.id}`).toBe(true);
      }
    }
  });

  it("gives the same plan as without project limits when no project has a limit", () => {
    for (const seed of seeds) {
      const s = scenario(seed);
      const args = [s.queued, s.machines, new Map(Object.entries(s.load)), { limits: s.repoLimits, load: new Map() }] as const;
      expect(planRuns(...args, [], { limits: {}, load: new Map(Object.entries(s.projectLoad)), names: new Map() }), `seed ${seed}`).toEqual(planRuns(...args));
    }
  });
});
