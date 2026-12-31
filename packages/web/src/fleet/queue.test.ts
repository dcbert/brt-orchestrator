import { LIMIT_WAIT_THEN } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { machine, run } from "../testing/fixtures.ts";
import { machineName, machineNames, neverConnected, predictPlacement, queuedOnlyFor, queuePositions, repoLoads, runsAheadOf, reposWithMemory, runsHolding, sortMachines } from "./queue.ts";

const queued = (id: string, created: string, over = {}) => run({ id, state: "queued", machine_id: null, session_id: null, created_at: created, ...over });

describe("queuePositions", () => {
  it("numbers queued runs oldest first and ignores the others", () => {
    const { positions, total } = queuePositions([
      queued("c", "2026-12-13T10:03:00.000Z"),
      run({ id: "x", state: "running", created_at: "2026-12-13T09:00:00.000Z" }),
      queued("a", "2026-12-13T10:01:00.000Z"),
      queued("b", "2026-12-13T10:01:00.000Z"),
    ]);
    expect(total).toBe(3);
    expect([...positions]).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
    expect(positions.has("x")).toBe(false);
  });
});

describe("runsAheadOf", () => {
  const one = machine({ id: "solo", hostname: "solo", repos: ["solar"], capacity: 1, active_runs: [] });
  const a = queued("a", "2026-12-13T10:01:00.000Z");
  const b = queued("b", "2026-12-13T10:02:00.000Z");
  const all = [b, a, run({ id: "done", state: "delivered", machine_id: "solo" })];
  const req = (r: typeof a) => ({ repo: r.repo, labels: r.labels, kind: r.kind, priority: r.priority ?? 0 });

  it("lets the first queued run take the only free slot instead of waiting for itself", () => {
    expect(predictPlacement(req(a), [one], { runs: all })).toMatchObject({ kind: "wait" });
    expect(predictPlacement(req(a), [one], { runs: runsAheadOf(a, all) })).toMatchObject({ kind: "start", machine: { id: "solo" } });
    expect(predictPlacement(req(b), [one], { runs: runsAheadOf(b, all) })).toEqual({ kind: "wait", fits: true, reason: "a queued run ahead of this one will take the free slot" });
  });

  it("keeps the runs that are not queued and a queued run that is already placed", () => {
    const placed = { ...a, machine_id: "solo" };
    expect(runsAheadOf(b, [placed, b, all[2] as typeof a]).map((r) => r.id)).toEqual(["a", "done"]);
    expect(runsAheadOf(a, all).map((r) => r.id)).toEqual(["done"]);
  });
});

describe("predictPlacement", () => {
  const atlas = machine({ id: "atlas", hostname: "atlas", repos: ["solar"], labels: ["gpu"], capacity: 2, active_runs: ["r1"] });
  const forge = machine({ id: "forge", hostname: "forge", repos: ["solar"], capacity: 4, active_runs: [] });
  const req = { repo: "solar", labels: [] as string[] };

  it("picks the free machine with the most free slots", () => {
    expect(predictPlacement(req, [atlas, forge])).toMatchObject({ kind: "start", machine: { id: "forge" } });
    expect(predictPlacement({ ...req, labels: ["gpu"] }, [atlas, forge])).toMatchObject({ kind: "start", machine: { id: "atlas" } });
  });

  it("waits when every fitting machine is busy, and says so", () => {
    const busy = { ...atlas, active_runs: ["r1", "r2"] };
    expect(predictPlacement(req, [busy])).toEqual({ kind: "wait", fits: true, reason: "all machines with the repo are busy (2 of 2 slots used)" });
  });

  it("says how many runs are over the limit, not more slots used than there are", () => {
    const over = { ...atlas, active_runs: ["r1", "r2", "r3"] };
    expect(predictPlacement(req, [over])).toMatchObject({ reason: "all machines with the repo are busy (all 2 slots are full, 1 run over the limit)" });
  });

  it("does not count offline, draining or disabled machines", () => {
    expect(predictPlacement(req, [{ ...forge, online: false }])).toEqual({ kind: "wait", fits: true, reason: "the only machine with the repo is offline" });
    expect(predictPlacement(req, [{ ...forge, draining: true }, { ...atlas, online: false }])).toMatchObject({ reason: "every machine with the repo is offline or draining" });
    expect(predictPlacement(req, [{ ...forge, enabled: false }])).toEqual({ kind: "wait", fits: false, reason: "no enabled machine has the repo solar" });
  });

  it("explains a missing repo or label", () => {
    expect(predictPlacement({ repo: "other", labels: [] }, [atlas])).toMatchObject({ kind: "wait", fits: false });
    expect(predictPlacement({ ...req, labels: ["a100"] }, [atlas, forge])).toEqual({ kind: "wait", fits: false, reason: "no machine with the repo has the labels a100" });
  });

  it("counts working runs as holding a slot, and runs that wait for the user as not", () => {
    const one = { ...forge, capacity: 1, active_runs: [] };
    const working = [run({ id: "w", state: "running", machine_id: "forge" })];
    expect(predictPlacement(req, [one], { runs: working })).toMatchObject({ kind: "wait", reason: "all machines with the repo are busy (1 of 1 slot used)" });
    expect(predictPlacement(req, [one], { runs: [run({ id: "w", state: "to_evaluate", machine_id: "forge" })] })).toMatchObject({ kind: "start" });
    expect(predictPlacement(req, [{ ...one, active_runs: ["w"] }], { runs: [run({ id: "w", state: "needs_attention", machine_id: "forge" })] })).toMatchObject({ kind: "start" });
    expect(runsHolding(one, [...working, run({ id: "x", state: "failed", machine_id: "forge" }), run({ id: "y", state: "to_evaluate", machine_id: "forge" })])).toEqual(["w"]);
  });

  it("names a machine that never connected by its id", () => {
    const fresh = machine({ id: "worker-9", hostname: "", online: false, last_seen: null, repos: [], capacity: 1, runner_version: "" });
    expect(machineName(fresh)).toBe("worker-9");
    expect(neverConnected(fresh)).toBe(true);
    expect(predictPlacement({ ...req, machineId: "worker-9" }, [fresh])).toMatchObject({ kind: "wait", fits: true, reason: expect.stringContaining("worker-9 has never connected") });
  });

  it("follows a pinned machine", () => {
    expect(predictPlacement({ ...req, machineId: "atlas" }, [atlas, forge])).toMatchObject({ kind: "start", machine: { id: "atlas" } });
    expect(predictPlacement({ ...req, machineId: "forge" }, [{ ...forge, draining: true }])).toMatchObject({ kind: "wait", fits: true, reason: "forge is draining; the run starts when it is resumed" });
    expect(predictPlacement({ ...req, machineId: "forge" }, [{ ...forge, online: false }])).toMatchObject({ kind: "wait", reason: "forge is offline; the run starts when it connects" });
    expect(predictPlacement({ ...req, labels: ["gpu", "x"], machineId: "atlas" }, [atlas])).toMatchObject({ kind: "wait", fits: false, reason: "atlas does not have the label x" });
    expect(predictPlacement({ ...req, machineId: "forge" }, [{ ...forge, enabled: false }])).toEqual({ kind: "refused", reason: "forge is disabled" });
    expect(predictPlacement({ ...req, machineId: "gone" }, [forge])).toMatchObject({ kind: "refused" });
  });

  it("uses remembered repos of a machine that reports none now", () => {
    const offline = { ...forge, repos: [] };
    const repos = reposWithMemory({ forge: ["solar"] });
    expect(predictPlacement(req, [offline], { repos })).toMatchObject({ kind: "start" });
    expect(predictPlacement(req, [offline])).toMatchObject({ kind: "wait", fits: false });
  });
});

describe("terminal sessions", () => {
  it("hold no slot and count for no repo limit, even when the server lists them as active", () => {
    const m = machine({ id: "m1", capacity: 1, active_runs: ["term-1"] });
    const runs = [run({ id: "term-1", kind: "terminal", prompt: undefined, state: "running", machine_id: "m1" }), run({ id: "term-2", kind: "terminal", state: "ended", machine_id: "m1" })];
    expect(runsHolding(m, runs)).toEqual([]);
    expect(repoLoads(runs, [m], { solar: 1 }).get("solar")).toBeUndefined();
    expect(predictPlacement({ repo: "solar", labels: [] }, [m], { runs, repoLimits: { solar: 1 } })).toEqual({ kind: "start", machine: m });
  });
});

describe("fleet helpers", () => {
  it("counts queued runs that only one machine can take", () => {
    const a = machine({ id: "a", repos: ["solar", "puzzle"] });
    const b = machine({ id: "b", repos: ["solar"], online: false });
    const off = machine({ id: "c", repos: ["puzzle"], enabled: false });
    const runs = [
      queued("q1", "2026-12-13T10:00:00.000Z", { repo: "puzzle" }),
      queued("q2", "2026-12-13T10:00:00.000Z", { repo: "solar" }),
      queued("q3", "2026-12-13T10:00:00.000Z", { repo: "solar", labels: ["gpu"] }),
    ];
    expect(queuedOnlyFor(a, [a, b, off], runs)).toBe(1);
    expect(queuedOnlyFor(b, [a, b, off], runs)).toBe(0);
  });

  it("sorts online machines first, then by name", () => {
    const list = sortMachines([
      machine({ id: "1", hostname: "zeta" }),
      machine({ id: "2", hostname: "alpha", online: false }),
      machine({ id: "3", hostname: "beta" }),
    ]);
    expect(list.map((m) => m.hostname)).toEqual(["beta", "zeta", "alpha"]);
  });
});

describe("machineNames", () => {
  it("adds the id only to machines that share a name", () => {
    const names = machineNames([machine({ id: "a", hostname: "box" }), machine({ id: "b", hostname: "box" }), machine({ id: "c", hostname: "solo" }), machine({ id: "d", hostname: "" })]);
    expect([...names.values()]).toEqual(["box (a)", "box (b)", "solo", "d"]);
  });
});

describe("predictPlacement reasons from the plan", () => {
  const a = machine({ id: "a", hostname: "a", repos: ["solar"], capacity: 1, active_runs: [] });
  const req = { repo: "solar", labels: [] as string[] };

  it("blames the repo limit, not a missing machine", () => {
    const runs = [run({ id: "r1", machine_id: "a", state: "running" })];
    const b = machine({ id: "b", hostname: "b", repos: ["solar"], capacity: 4 });
    expect(predictPlacement(req, [a, b], { runs, repoLimits: { solar: 1 } })).toEqual({ kind: "wait", fits: true, reason: "the repo solar is at its limit of 1 run", then: LIMIT_WAIT_THEN.repo });
  });

  it("says queued runs ahead take the free slot", () => {
    const runs = [queued("q1", "2026-12-13T10:00:00.000Z"), queued("q2", "2026-12-13T10:01:00.000Z")];
    expect(predictPlacement(req, [a], { runs })).toEqual({ kind: "wait", fits: true, reason: "queued runs ahead of this one will take the free slot" });
  });
});

describe("a workspace run whose repos are not known", () => {
  it("is named in the repo limit reason, with the same words as the server", () => {
    const away = machine({ id: "m1", repos: [], online: false, capabilities: ["ticket", "workspace"], workspace: "work" });
    const free = machine({ id: "m2", repos: ["web"] });
    const ws = run({ id: "w1", kind: "ticket", prompt: undefined, ticket: { number: 3 }, repo: "solar", workspace: "work", machine_id: "m1", state: "preparing" });
    expect(predictPlacement({ repo: "web", labels: [] }, [away, free], { runs: [ws], repoLimits: { web: 1 } })).toEqual({
      kind: "wait",
      fits: true,
      reason: "the repo web is at its limit of 1 run; workspace run w1 on offline machine m1 counts for it because its repos are not known",
      then: LIMIT_WAIT_THEN.repo,
    });
    // Once its repos are known it counts only for them, and nothing is named.
    expect(predictPlacement({ repo: "web", labels: [] }, [away, free], { runs: [{ ...ws, workspace_repos: ["solar"] }], repoLimits: { web: 1 } })).toMatchObject({ kind: "start" });
  });
});
