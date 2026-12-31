import { describe, expect, it } from "vitest";
import { holdsSlot, planRuns, type QueuedRun, type SchedulerMachine } from "./scheduler.ts";

const machine = (id: string, over: Partial<SchedulerMachine> = {}): SchedulerMachine => ({
  id,
  online: true,
  enabled: true,
  draining: false,
  repos: ["solar"],
  labels: [],
  capacity: 1,
  ...over,
});

let clock = 0;
const run = (id: string, over: Partial<QueuedRun> = {}): QueuedRun => ({
  id,
  repo: "solar",
  labels: [],
  pinned: null,
  created_at: `2026-12-13T10:00:${String(clock++ % 60).padStart(2, "0")}.000Z`,
  ...over,
});

const plan = (
  runs: QueuedRun[],
  machines: SchedulerMachine[],
  load: Record<string, number> = {},
  repos: { limits: Record<string, number>; load?: Record<string, number> } = { limits: {} },
) => {
  const result = planRuns(runs, machines, new Map(Object.entries(load)), { limits: repos.limits, load: new Map(Object.entries(repos.load ?? {})) });
  return { assigned: Object.fromEntries(result.assignments.map((a) => [a.runId, a.machineId])), reasons: Object.fromEntries(result.reasons) };
};

describe("planRuns", () => {
  it("places nothing and gives no reason when nothing waits", () => {
    expect(plan([], [machine("a")])).toEqual({ assigned: {}, reasons: {} });
  });

  it("gives the oldest run the only free slot, whatever the input order", () => {
    const young = run("young", { created_at: "2026-12-13T11:00:00.000Z" });
    const old = run("old", { created_at: "2026-12-13T09:00:00.000Z" });
    expect(plan([young, old], [machine("a")])).toEqual({
      assigned: { old: "a" },
      reasons: { young: "machine a is busy (1 of 1 slot used)" },
    });
  });

  it("keeps the input order for runs created in the same millisecond", () => {
    const at = "2026-12-13T10:00:00.000Z";
    expect(plan([run("r2", { created_at: at }), run("r1", { created_at: at })], [machine("a")]).assigned).toEqual({ r2: "a" });
  });

  it("picks the least loaded machine relative to capacity, ties by id", () => {
    const machines = [machine("b", { capacity: 4 }), machine("a", { capacity: 2 })];
    expect(plan([run("r1")], machines, { a: 1, b: 1 }).assigned).toEqual({ r1: "b" });
    expect(plan([run("r1")], machines, { a: 1, b: 2 }).assigned).toEqual({ r1: "a" });
    expect(plan([run("r1")], [machine("b"), machine("a")]).assigned).toEqual({ r1: "a" });
  });

  it("spreads several runs over machines as it fills them", () => {
    const machines = [machine("a", { capacity: 2 }), machine("b", { capacity: 2 })];
    expect(plan([run("r1"), run("r2"), run("r3"), run("r4"), run("r5")], machines)).toEqual({
      assigned: { r1: "a", r2: "b", r3: "a", r4: "b" },
      reasons: { r5: "all machines with the repo solar are busy (4 of 4 slots used)" },
    });
  });

  it("counts the load it is given, not only the runs it places", () => {
    expect(plan([run("r1")], [machine("a", { capacity: 2 })], { a: 2 }).reasons).toEqual({ r1: "machine a is busy (2 of 2 slots used)" });
  });

  it("does not let a run that cannot be placed block a younger one that can", () => {
    const machines = [machine("a"), machine("gpu", { labels: ["gpu"], repos: ["other"] })];
    expect(plan([run("old", { repo: "other" }), run("young")], machines)).toEqual({
      assigned: { old: "gpu", young: "a" },
      reasons: {},
    });
    expect(plan([run("old", { labels: ["gpu"] }), run("young")], machines)).toEqual({
      assigned: { young: "a" },
      reasons: { old: "no machine with the repo solar has the labels gpu" },
    });
  });

  it("needs every label of the run", () => {
    const machines = [machine("a", { labels: ["gpu"] }), machine("b", { labels: ["gpu", "big"] })];
    expect(plan([run("r1", { labels: ["gpu", "big"] })], machines).assigned).toEqual({ r1: "b" });
    expect(plan([run("r1", { labels: ["gpu", "nvme"] })], machines).reasons).toEqual({
      r1: "no machine with the repo solar has the labels gpu, nvme",
    });
  });

  it("says when no machine has the repo, and when some machines have not reported repos", () => {
    expect(plan([run("r1")], []).reasons).toEqual({ r1: "no enrolled machine has the repo solar" });
    expect(plan([run("r1")], [machine("a", { repos: ["x"] })]).reasons).toEqual({ r1: "no enrolled machine has the repo solar" });
    expect(plan([run("r1")], [machine("a", { repos: null, online: false }), machine("b", { repos: null, online: false })]).reasons).toEqual({
      r1: "no enrolled machine has the repo solar (2 offline machines have not reported their repos yet)",
    });
  });

  it.each<[string, Partial<SchedulerMachine>, string]>([
    ["offline", { online: false }, "machine a is offline"],
    ["disabled", { enabled: false }, "machine a is disabled"],
    ["disabled and offline", { enabled: false, online: false }, "machine a is disabled"],
    ["draining", { draining: true }, "machine a is draining"],
  ])("does not use a machine that is %s", (_name, over, reason) => {
    expect(plan([run("r1")], [machine("a", over)])).toEqual({ assigned: {}, reasons: { r1: reason } });
  });

  it("lists why each machine with the repo is unavailable", () => {
    const machines = [machine("a", { online: false }), machine("b", { draining: true }), machine("c", { repos: ["x"] })];
    expect(plan([run("r1")], machines).reasons).toEqual({ r1: "no machine with the repo solar is available: a is offline, b is draining" });
  });

  it("counts only available machines in the busy message", () => {
    const machines = [machine("a", { capacity: 2 }), machine("b", { online: false, capacity: 3 })];
    expect(plan([run("r1", { labels: [] })], machines, { a: 2 }).reasons).toEqual({
      r1: "all available machines with the repo solar are busy (2 of 2 slots used); b is offline",
    });
    const labelled = [machine("a", { labels: ["gpu"] }), machine("b", { labels: ["gpu"] })];
    expect(plan([run("r1", { labels: ["gpu"] })], labelled, { a: 1, b: 1 }).reasons).toEqual({
      r1: "all machines with the repo solar and the labels gpu are busy (2 of 2 slots used)",
    });
  });

  describe("a pinned run", () => {
    it("goes only to its machine, even when another one is free", () => {
      expect(plan([run("r1", { pinned: "b" })], [machine("a"), machine("b")]).assigned).toEqual({ r1: "b" });
      expect(plan([run("r1", { pinned: "b" })], [machine("a"), machine("b")], { b: 1 })).toEqual({
        assigned: {},
        reasons: { r1: "machine b is busy (1 of 1 slot used)" },
      });
    });

    it.each<[string, SchedulerMachine[], string]>([
      ["unknown", [machine("a")], "machine b is not enrolled"],
      ["offline", [machine("b", { online: false })], "machine b is offline"],
      ["disabled", [machine("b", { enabled: false })], "machine b is disabled"],
      ["draining", [machine("b", { draining: true })], "machine b is draining"],
      ["without the repo", [machine("b", { repos: ["x"] })], "machine b does not have the repo solar"],
      ["without the labels", [machine("b", { labels: ["gpu"] })], "machine b does not have the labels big"],
    ])("waits when its machine is %s", (_name, machines, reason) => {
      expect(plan([run("r1", { pinned: "b", labels: ["gpu", "big"] })], machines)).toEqual({ assigned: {}, reasons: { r1: reason } });
    });

    it("does not block a younger unpinned run", () => {
      expect(plan([run("old", { pinned: "b" }), run("young")], [machine("a"), machine("b", { online: false })])).toEqual({
        assigned: { young: "a" },
        reasons: { old: "machine b is offline" },
      });
    });
  });
});

describe("planRuns with priority and limits", () => {
  it("places the higher priority first, then the older run", () => {
    const at = (minute: number) => `2026-12-13T10:${String(minute).padStart(2, "0")}:00.000Z`;
    const runs = [
      run("old-low", { priority: -5, created_at: at(0) }),
      run("old", { created_at: at(1) }),
      run("young-high", { priority: 10, created_at: at(5) }),
      run("young", { priority: 0, created_at: at(2) }),
    ];
    expect(plan(runs, [machine("a", { capacity: 2 })])).toEqual({
      assigned: { "young-high": "a", old: "a" },
      reasons: { young: "machine a is busy (2 of 2 slots used)", "old-low": "machine a is busy (2 of 2 slots used)" },
    });
  });

  it("keeps the input order for runs of the same priority and age", () => {
    const at = "2026-12-13T10:00:00.000Z";
    expect(plan([run("r2", { created_at: at, priority: 3 }), run("r1", { created_at: at, priority: 3 })], [machine("a")]).assigned).toEqual({ r2: "a" });
  });

  it("uses the smaller of capacity and slot_limit", () => {
    const limited = machine("atlas", { capacity: 4, slot_limit: 1 });
    expect(plan([run("r1"), run("r2")], [limited])).toEqual({
      assigned: { r1: "atlas" },
      reasons: { r2: "machine atlas is at its limit of 1 slot (set by a person; the runner offers 4)" },
    });
    expect(plan([run("r1"), run("r2"), run("r3")], [machine("a", { capacity: 2, slot_limit: 5 })])).toEqual({
      assigned: { r1: "a", r2: "a" },
      reasons: { r3: "machine a is busy (2 of 2 slots used)" },
    });
    expect(plan([run("r1", { pinned: "atlas" })], [machine("atlas", { capacity: 4, slot_limit: 2 })], { atlas: 2 }).reasons).toEqual({
      r1: "machine atlas is at its limit of 2 slots (set by a person; the runner offers 4)",
    });
  });

  it("balances by the effective slots and counts them in the busy message", () => {
    const machines = [machine("a", { capacity: 4, slot_limit: 1 }), machine("b", { capacity: 2 })];
    expect(plan([run("r1")], machines, { b: 1 }).assigned).toEqual({ r1: "a" });
    expect(plan([run("r1")], machines, { a: 1, b: 2 }).reasons).toEqual({ r1: "all machines with the repo solar are busy (3 of 3 slots used)" });
  });

  it("holds a repo to its limit over all machines", () => {
    const machines = [machine("a"), machine("b"), machine("c")];
    expect(plan([run("r1"), run("r2"), run("r3"), run("x", { repo: "other" })], [...machines, machine("d", { repos: ["other"] })], {}, { limits: { solar: 2 } })).toEqual({
      assigned: { r1: "a", r2: "b", x: "d" },
      reasons: { r3: "the repo solar is at its limit of 2 runs" },
    });
    expect(plan([run("r1")], machines, { a: 1 }, { limits: { solar: 1 }, load: { solar: 1 } }).reasons).toEqual({
      r1: "the repo solar is at its limit of 1 run",
    });
    expect(plan([run("r1")], machines, {}, { limits: { other: 1 }, load: { other: 5 } }).assigned).toEqual({ r1: "a" });
  });

  it("gives the slot of a repo to the higher priority run", () => {
    const runs = [run("low"), run("high", { priority: 1 })];
    expect(plan(runs, [machine("a"), machine("b")], {}, { limits: { solar: 1 } })).toEqual({
      assigned: { high: "a" },
      reasons: { low: "the repo solar is at its limit of 1 run" },
    });
  });
});

describe("holdsSlot", () => {
  it("counts runs that work or are about to, not runs that wait for the human or are final", () => {
    expect(["queued", "preparing", "running", "delivering"].every((state) => holdsSlot(state as never))).toBe(true);
    expect(["to_evaluate", "needs_attention", "needs_input", "delivered", "discarded", "failed"].some((state) => holdsSlot(state as never))).toBe(false);
  });
});

describe("ticket runs", () => {
  it("places a ticket run only on a machine that can do ticket runs", () => {
    const prompts = machine("a");
    const tickets = machine("b", { capabilities: ["ticket"] });
    expect(plan([run("t", { kind: "ticket" })], [prompts, tickets])).toEqual({ assigned: { t: "b" }, reasons: {} });
    expect(plan([run("p", { kind: "prompt" })], [prompts])).toEqual({ assigned: { p: "a" }, reasons: {} });
    expect(plan([run("t", { kind: "ticket" })], [prompts])).toEqual({
      assigned: {},
      reasons: { t: "no machine that can do ticket runs has the repo solar" },
    });
    expect(plan([run("t", { kind: "ticket", pinned: "a" })], [prompts])).toEqual({
      assigned: {},
      reasons: { t: "machine a cannot do ticket runs" },
    });
  });

  it("places a ticket named by a key only on a machine whose runner knows keys", () => {
    const old = machine("b", { capabilities: ["ticket"] });
    const keys = machine("c", { capabilities: ["ticket", "ticket_key"] });
    expect(plan([run("k", { kind: "ticket", ticket_key: true })], [old, keys])).toEqual({ assigned: { k: "c" }, reasons: {} });
    expect(plan([run("k", { kind: "ticket", ticket_key: true })], [old])).toEqual({
      assigned: {},
      reasons: { k: "no machine that can do ticket runs with a ticket key (a Jira worker, BRT_TRACKER=jira) has the repo solar" },
    });
    expect(plan([run("k", { kind: "ticket", ticket_key: true, pinned: "b" })], [old])).toEqual({
      assigned: {},
      reasons: { k: "machine b cannot do ticket runs with a ticket key (a Jira worker, BRT_TRACKER=jira)" },
    });
  });
});

describe("a ticket named by an issue number with GitHub and Jira workers", () => {
  const github = (over: Partial<SchedulerMachine> = {}) => machine("g", { capabilities: ["ticket", "typed_task", "workspace"], workspace: "work", ...over });
  const jira = (over: Partial<SchedulerMachine> = {}) => machine("a", { capabilities: ["ticket", "ticket_key", "typed_task", "workspace"], workspace: "work", ...over });
  const key = "a Jira worker, so start the run with the ticket key, such as PROJ-123";

  it("goes to the GitHub worker, and a key to the Jira worker", () => {
    expect(plan([run("n", { kind: "ticket" }), run("k", { kind: "ticket", ticket_key: true })], [jira(), github()])).toEqual({ assigned: { n: "g", k: "a" }, reasons: {} });
    expect(plan([run("t", { kind: "ticket", typed: true })], [jira()])).toEqual({ assigned: { t: "a" }, reasons: {} });
  });

  it("waits for a GitHub worker that is offline or full", () => {
    expect(plan([run("n", { kind: "ticket" })], [jira(), github({ online: false })])).toEqual({ assigned: {}, reasons: { n: "machine g is offline" } });
    expect(plan([run("n", { kind: "ticket" })], [jira(), github()], { g: 1 }).assigned).toEqual({});
  });

  it("says that a key is needed when only Jira workers are there, or when a person picked one", () => {
    expect(plan([run("n", { kind: "ticket" })], [jira()]).reasons).toEqual({ n: `no machine with the repo solar reads issue numbers; a is ${key}` });
    expect(plan([run("n", { kind: "ticket" })], [jira(), machine("u", { online: false, repos: null, capabilities: [] })]).reasons).toEqual({
      n: `no machine with the repo solar reads issue numbers (1 offline machine has not reported their repos yet); a is ${key}`,
    });
    expect(plan([run("n", { kind: "ticket", pinned: "a" })], [jira(), github()]).reasons).toEqual({ n: `machine a is ${key}` });
    expect(plan([run("n", { kind: "ticket", workspace: "work" })], [jira()]).reasons).toEqual({ n: `no machine with the workspace work reads issue numbers; a is ${key}` });
    // An older runner does not know the plan step: a key would not help there.
    expect(plan([run("n", { kind: "ticket", plan: true })], [jira()]).reasons).toEqual({ n: "no machine that can do runs with a plan step (a newer runner) has the repo solar" });
  });
});

describe("terminal runs", () => {
  it("are never placed and get no reason", () => {
    expect(plan([run("t", { kind: "terminal" }), run("p")], [machine("a")])).toEqual({ assigned: { p: "a" }, reasons: {} });
  });
});

describe("workspace runs", () => {
  const capable = (id: string, over: Partial<SchedulerMachine> = {}) => machine(id, { capabilities: ["ticket", "workspace"], workspace: "work", ...over });

  it("go only to a machine with the capability and the same workspace name, and to one with the repo of an issue number", () => {
    const numbered = run("n", { kind: "ticket", workspace: "work" });
    expect(plan([numbered], [machine("a", { capabilities: ["ticket"] }), capable("b", { workspace: "other" }), capable("c")])).toEqual({ assigned: { n: "c" }, reasons: {} });
    expect(plan([numbered], [capable("c", { repos: ["api"] })])).toEqual({ assigned: {}, reasons: { n: "no machine that can do workspace runs has the workspace work" } });
    const keyed = run("k", { kind: "ticket", workspace: "work", ticket_key: true, repo: "work" });
    expect(plan([keyed], [capable("c", { repos: ["api"], capabilities: ["ticket", "ticket_key", "workspace"] })])).toEqual({ assigned: { k: "c" }, reasons: {} });
    expect(plan([keyed], [capable("c", { repos: ["api"] })]).assigned).toEqual({});
  });

  it("need both the ticket and the workspace capability, not only the workspace name", () => {
    const numbered = run("n", { kind: "ticket", workspace: "work" });
    expect(plan([numbered], [capable("a", { capabilities: ["ticket"] })]).assigned).toEqual({});
    expect(plan([numbered], [capable("b", { capabilities: ["workspace"] })]).assigned).toEqual({});
  });

  it("hold one slot and wait for a free one", () => {
    const ws = run("w", { kind: "ticket", workspace: "work" });
    expect(plan([ws], [capable("c")], { c: 1 })).toEqual({ assigned: {}, reasons: { w: "no machine with the workspace work is free: c is busy (1 of 1 slot used)" } });
  });

  it("wait while any repo of the workspace is at its limit, and count for every repo of the workspace once placed", () => {
    const ws = run("w", { kind: "ticket", workspace: "work" });
    const both = capable("c", { repos: ["solar", "web"], capacity: 3 });
    expect(plan([ws], [both], {}, { limits: { web: 1 }, load: { web: 1 } })).toEqual({
      assigned: {},
      reasons: { w: "the repo web of the workspace work is at its limit of 1 run" },
    });
    expect(plan([ws], [both], {}, { limits: { other: 1 }, load: { other: 1 } })).toEqual({ assigned: { w: "c" }, reasons: {} });
    // Once placed it counts for web too, so the run on web after it waits.
    expect(plan([ws, run("p", { repo: "web" })], [both, machine("d", { repos: ["web"] })], {}, { limits: { web: 1 } })).toEqual({
      assigned: { w: "c" },
      reasons: { p: "the repo web is at its limit of 1 run" },
    });
    // A run on one repo of the workspace that is placed first holds the workspace run back.
    expect(plan([run("p", { repo: "web", priority: 1 }), ws], [both], {}, { limits: { web: 1 } })).toEqual({
      assigned: { p: "c" },
      reasons: { w: "the repo web of the workspace work is at its limit of 1 run" },
    });
  });

  it("use the repos of each machine, so a machine whose repos are under their limits still takes the run", () => {
    const ws = run("w", { kind: "ticket", workspace: "work" });
    const wide = capable("a", { repos: ["solar", "web"] });
    const narrow = capable("b", { repos: ["solar"] });
    expect(plan([ws], [wide, narrow], {}, { limits: { web: 1 }, load: { web: 1 } })).toEqual({ assigned: { w: "b" }, reasons: {} });
    // The other machine is busy, so the limit is what the run waits for.
    expect(plan([ws], [wide, narrow], { b: 1 }, { limits: { web: 1 }, load: { web: 1 } })).toEqual({
      assigned: {},
      reasons: { w: "the repo web of the workspace work is at its limit of 1 run" },
    });
  });

  it("with picked repos go only to a runner that can clone only them and has each, and count only for those repos", () => {
    const picked = run("w", { kind: "ticket", workspace: "work", repo: "solar", picked_repos: ["solar"] });
    const both = { repos: ["solar", "web"], capacity: 3 };
    expect(plan([picked], [capable("old", both)])).toEqual({
      assigned: {},
      reasons: { w: "no machine that can do workspace runs with picked repos has the workspace work and the repos solar" },
    });
    const able = capable("c", { ...both, capabilities: ["ticket", "workspace", "workspace_pick"] });
    expect(plan([picked], [able])).toEqual({ assigned: { w: "c" }, reasons: {} });
    expect(plan([{ ...picked, picked_repos: ["solar", "docs"] }], [able]).assigned).toEqual({});
    // web is at its limit, and the run did not pick it.
    expect(plan([picked], [able], {}, { limits: { web: 1 }, load: { web: 1 } })).toEqual({ assigned: { w: "c" }, reasons: {} });
    expect(plan([picked], [able], {}, { limits: { solar: 1 }, load: { solar: 1 } }).reasons).toEqual({ w: "the repo solar of the workspace work is at its limit of 1 run" });
  });

  it("name the workspace runs that count for a repo limit only because their repos are not known", () => {
    const single = run("p", { repo: "web" });
    const free = machine("d", { repos: ["web"] });
    const limits = { limits: { web: 1 }, load: { web: 1 } };
    const result = (blind: { run_id: string; machine_id: string; online: boolean }[]) =>
      planRuns([single], [free], new Map(), { limits: limits.limits, load: new Map(Object.entries(limits.load)) }, blind).reasons.get("p");
    expect(result([])).toBe("the repo web is at its limit of 1 run");
    expect(result([{ run_id: "w1", machine_id: "m1", online: false }])).toBe(
      "the repo web is at its limit of 1 run; workspace run w1 on offline machine m1 counts for it because its repos are not known",
    );
    expect(result([{ run_id: "w1", machine_id: "m1", online: false }, { run_id: "w2", machine_id: "m2", online: true }])).toBe(
      "the repo web is at its limit of 1 run; workspace runs w1 on offline machine m1 and w2 on machine m2 count for it because their repos are not known",
    );
  });
});
