import { OTHER_PROJECT, type Project, type Run, type RunState } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { statusLine } from "../status/line.ts";
import { machine, run } from "../testing/fixtures.ts";
import { limitText, machineProjects, NOT_KNOWN, projectsAtLimit, sharesOf, showsSlotsByProject, slotsByProject } from "./projects.ts";
import { fleetSlots, runsHolding } from "./queue.ts";

const project = (id: string, repos: string[], over: Partial<Project> = {}): Project => ({ id, name: id, colour: "blue", repos, workspaces: [], ...over });
const alpha = project("alpha", ["solar", "web"], { workspaces: ["work"] });
const beta = project("beta", ["web", "metro"]);
const projects = [alpha, beta];

const STATES: RunState[] = ["queued", "preparing", "running", "needs_input", "delivering", "merging", "to_evaluate", "needs_attention", "delivered", "discarded", "failed", "ended"];
const REPOS = ["solar", "web", "metro", "dotfiles", "(other folder)"];

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const count = (shares: { count: number }[]) => shares.reduce((n, s) => n + s.count, 0);

// The slots in use that the status line says, or null when no machine takes work.
function lineUsed(runs: Run[], machines: ReturnType<typeof machine>[]): number | null {
  const part = statusLine(runs, machines).find((p) => p.id === "slots");
  const text = part && "text" in part ? part.text : "";
  const m = /^(\d+) of \d+ slots? in use|\bat (\d+) of \d+ slots?|: (\d+) working, limit/.exec(text);
  if (m) return Number(m[1] ?? m[2] ?? m[3]);
  if (/slots? free/.test(text)) return 0;
  return null;
}

describe("slots by project", () => {
  it("adds up to Slots in use of the Fleet page and the status line, for random runs and machines", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed);
      const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
      const machines = Array.from({ length: 1 + Math.floor(next() * 4) }, (_, i) =>
        machine({
          id: `m${i}`,
          hostname: `host-${i}`,
          capacity: 1 + Math.floor(next() * 6),
          online: next() < 0.8,
          enabled: next() < 0.85,
          draining: next() < 0.2,
          // A run the server counts that the page has not received, and runs that another machine may hold now (a run
          // sent back to the queue and placed again while this machine's list is older).
          active_runs: next() < 0.5 ? [`unknown-${i}`, "r0", "r1", "r2"] : [],
        }),
      );
      const runs: Run[] = Array.from({ length: Math.floor(next() * 50) }, (_, i) => {
        const over: Partial<Run> = { id: `r${i}`, state: pick(STATES), repo: pick(REPOS), machine_id: next() < 0.85 ? pick(machines).id : null };
        if (next() < 0.1) over.kind = "terminal";
        if (next() < 0.2) over.workspace = pick(["work", "lab"]);
        if (next() < 0.2) over.project = pick(["alpha", "beta", "gone"]);
        return run(over);
      });
      const used = fleetSlots(machines, runs).used;
      const shares = slotsByProject(machines, runs, projects);
      expect(count(shares)).toBe(used);
      expect(new Set(shares.map((s) => s.id)).size).toBe(shares.length);
      for (const s of shares) expect(s.count).toBeGreaterThan(0);
      expect(lineUsed(runs, machines)).toBe(fleetSlots(machines, runs).counted.length === 0 ? null : used);
      for (const m of machines) expect(count(machineProjects(m, runs, projects))).toBe(runsHolding(m, runs).length);
    }
  });

  it("names the runs in no project Other and the runs the page does not know, after the projects", () => {
    const m = machine({ id: "m1", capacity: 8, active_runs: ["ghost"] });
    const runs = [run({ id: "a", repo: "solar" }), run({ id: "o", repo: "dotfiles" }), run({ id: "b", repo: "metro" })];
    expect(slotsByProject([m], runs, projects).map((s) => [s.id, s.count])).toEqual([
      ["alpha", 1],
      ["beta", 1],
      [OTHER_PROJECT, 1],
      [NOT_KNOWN, 1],
    ]);
  });

  it("puts the project with most slots first and keeps Settings order on a tie", () => {
    const runs = [run({ id: "1", repo: "metro" }), run({ id: "2", repo: "metro" }), run({ id: "3", repo: "solar" }), run({ id: "4", repo: "dotfiles" }), run({ id: "5", repo: "dotfiles" })];
    expect(sharesOf(["1", "2", "3", "4", "5"], runs, projects).map((s) => s.id)).toEqual(["beta", OTHER_PROJECT, "alpha"]);
  });

  it("uses the stored project of a run, as every other view", () => {
    const runs = [run({ id: "1", repo: "web", project: "beta" }), run({ id: "2", repo: "web" })];
    expect(sharesOf(["1", "2"], runs, projects).map((s) => [s.id, s.count])).toEqual([
      ["alpha", 1],
      ["beta", 1],
    ]);
  });

  it("is empty without projects", () => {
    const m = machine({ capacity: 4 });
    const runs = [run({ id: "1" })];
    expect(slotsByProject([m], runs, [])).toEqual([]);
    expect(machineProjects(m, runs, [])).toEqual([]);
    expect(projectsAtLimit(runs, [], [m])).toEqual([]);
  });

  it("counts a run that two machines still list twice, as Slots in use does", () => {
    const a = machine({ id: "a", capacity: 4, active_runs: ["x"] });
    const b = machine({ id: "b", capacity: 4, active_runs: ["x", "y"] });
    const runs = [run({ id: "x", repo: "solar", machine_id: "b" }), run({ id: "y", repo: "metro", machine_id: "b" })];
    expect(fleetSlots([a, b], runs).used).toBe(3);
    expect(slotsByProject([a, b], runs, projects).map((s) => [s.id, s.count])).toEqual([
      ["alpha", 2],
      ["beta", 1],
    ]);
  });

  it("shows the line only for more than one project or Other; a run not known yet does not show it alone", () => {
    const m = machine({ id: "m1", capacity: 8, active_runs: ["ghost"] });
    const alone = slotsByProject([m], [run({ id: "a", repo: "solar" })], projects);
    expect(alone.map((s) => s.id)).toEqual(["alpha", NOT_KNOWN]);
    expect(showsSlotsByProject(alone)).toBe(false);
    const two = slotsByProject([m], [run({ id: "a", repo: "solar" }), run({ id: "o", repo: "dotfiles" })], projects);
    expect(showsSlotsByProject(two)).toBe(true);
    expect(two.map((s) => s.id)).toContain(NOT_KNOWN);
  });
});

describe("projects at their slot limit", () => {
  const limited = [project("alpha", ["solar"], { slot_limit: 2 }), project("beta", ["metro"], { slot_limit: 1 }), project("gamma", ["web"], { slot_limit: 3 }), project("delta", ["dotfiles"])];
  it("says at and over, in Settings order, and leaves out a project under its limit or without one", () => {
    const runs = [
      run({ id: "1", repo: "solar" }),
      run({ id: "2", repo: "solar", machine_id: "m2" }),
      run({ id: "3", repo: "metro" }),
      run({ id: "4", repo: "metro" }),
      run({ id: "5", repo: "web" }),
      run({ id: "6", repo: "dotfiles" }),
      run({ id: "7", repo: "solar", state: "queued", machine_id: null }),
      run({ id: "8", repo: "web", kind: "terminal" }),
    ];
    const fleet = [machine({ id: "m1", capacity: 8 }), machine({ id: "m2", capacity: 8 })];
    expect(projectsAtLimit(runs, limited, fleet).map((a) => [a.project.id, a.state, a.working, a.limit, a.elsewhere])).toEqual([
      ["alpha", "at", 2, 2, 0],
      ["beta", "over", 2, 1, 0],
    ]);
    expect(projectsAtLimit(runs, limited, fleet).map(limitText)).toEqual(["at its limit of 2 runs", "over its limit: 2 working, limit 1"]);
  });

  it("says where the runs are that Slots in use does not count: offline or disabled machines", () => {
    const beta = [project("beta", ["metro"], { slot_limit: 2 })];
    const fleet = [machine({ id: "on", capacity: 4 }), machine({ id: "off", capacity: 4, online: false }), machine({ id: "dis", capacity: 4, enabled: false })];
    const two = [run({ id: "1", repo: "metro", machine_id: "on" }), run({ id: "2", repo: "metro", machine_id: "off" })];
    expect(projectsAtLimit(two, beta, fleet).map(limitText)).toEqual(["at its limit of 2 runs (1 on a machine that is offline or disabled)"]);
    const three = [...two, run({ id: "3", repo: "metro", machine_id: "dis" })];
    expect(projectsAtLimit(three, beta, fleet).map(limitText)).toEqual(["over its limit: 3 working, limit 2 (2 on machines that are offline or disabled)"]);
  });
});
