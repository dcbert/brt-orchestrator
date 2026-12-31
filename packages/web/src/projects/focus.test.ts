import { OTHER_PROJECT, type Project, type Run, type RunState } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { buildBoard, COLUMNS, countNeedsYou } from "../board/model.ts";
import { groupCounts, NO_FILTER, parseFilter, withFilter } from "../fleet/filters.ts";
import { statusLine } from "../status/line.ts";
import { machine, run } from "../testing/fixtures.ts";
import { ALL_PROJECTS, focusScope, inFocus, knownFocus, projectParam, syncFocus, withProject } from "./focus.ts";

const project = (id: string, repos: string[], workspaces: string[] = []): Project => ({ id, name: id, colour: "blue", repos, workspaces });
const alpha = project("alpha", ["solar", "web"]);
const beta = project("beta", ["web", "metro"], ["work"]);
const projects = [alpha, beta];

describe("focus in the hash", () => {
  it("round-trips and keeps the other query parameters", () => {
    expect(withProject("#/board", "alpha")).toBe("#/board?project=alpha");
    expect(projectParam(withProject("#/board", "alpha"))).toBe("alpha");
    const filtered = withFilter("#/runs/r1?tab=gates", { ...NO_FILTER, repo: "solar" });
    const both = withProject(filtered, "beta");
    expect(projectParam(both)).toBe("beta");
    expect(parseFilter(both).repo).toBe("solar");
    expect(both).toContain("tab=gates");
    expect(projectParam(withProject(both, "all"))).toBe("all");
    expect(withProject("", "other")).toBe("#/?project=other");
    expect(projectParam("#/memory/repo/solar")).toBeNull();
    expect(projectParam("#/board?project=")).toBeNull();
  });

  it("knows the two pseudo projects and the projects of now", () => {
    expect(knownFocus(ALL_PROJECTS, [])).toBe(true);
    expect(knownFocus(OTHER_PROJECT, [])).toBe(true);
    expect(knownFocus("alpha", projects)).toBe(true);
    expect(knownFocus("gone", projects)).toBe(false);
  });
});

describe("syncFocus", () => {
  it("does nothing without projects", () => {
    expect(syncFocus("#/board?project=alpha", [], "beta")).toEqual({ focus: ALL_PROJECTS, replace: null, missing: null });
    expect(syncFocus("#/board", [], null)).toEqual({ focus: ALL_PROJECTS, replace: null, missing: null });
  });

  it("takes the focus the hash names, and writes nothing", () => {
    expect(syncFocus("#/board?project=beta", projects, "alpha")).toEqual({ focus: "beta", replace: null, missing: null });
    expect(syncFocus("#/?project=other", projects, null)).toEqual({ focus: OTHER_PROJECT, replace: null, missing: null });
  });

  it("keeps the current focus for a hash without project= and writes it into the entry", () => {
    expect(syncFocus("#/runs/r1", projects, "beta")).toEqual({ focus: "beta", replace: "#/runs/r1?project=beta", missing: null });
    expect(syncFocus("#/board?state=active", projects, "alpha").replace).toBe("#/board?state=active&project=alpha");
  });

  it("opens All projects the first time", () => {
    expect(syncFocus("", projects, null)).toEqual({ focus: ALL_PROJECTS, replace: "#/?project=all", missing: null });
  });

  it("falls back to All projects for an id that names no project, and says which", () => {
    expect(syncFocus("#/board?project=gone-1", projects, "alpha")).toEqual({ focus: ALL_PROJECTS, replace: "#/board?project=all", missing: "gone-1" });
    // A remembered project that was deleted since.
    expect(syncFocus("#/board", projects, "deleted-2")).toEqual({ focus: ALL_PROJECTS, replace: "#/board?project=all", missing: "deleted-2" });
  });
});

const STATES: RunState[] = ["queued", "preparing", "running", "needs_input", "delivering", "merging", "to_evaluate", "needs_attention", "delivered", "discarded", "failed", "ended"];
const REPOS = ["solar", "web", "metro", "dotfiles", "(other folder)"];

// A small fixed-seed generator, so a failure can be run again.
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomRuns(next: () => number, n: number): Run[] {
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  return Array.from({ length: n }, (_, i) => {
    const state = pick(STATES);
    const over: Partial<Run> = { id: `r${i}`, state, repo: pick(REPOS), machine_id: state === "queued" && next() < 0.5 ? null : "m1", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: Math.round(next() * 300) / 100 } };
    if (next() < 0.2) over.workspace = pick(["work", "lab"]);
    // Run.project is not in the protocol yet; projectOf already reads it.
    if (next() < 0.2) (over as Record<string, unknown>).project = pick(["alpha", "beta", "gone"]);
    return run(over);
  });
}

describe("counts per project", () => {
  it("add up to the counts without a focus, for random runs", () => {
    const fleet = [machine({ id: "m1", capacity: 50 })];
    for (let seed = 1; seed <= 25; seed++) {
      const next = random(seed);
      const runs = randomRuns(next, Math.floor(next() * 80));
      const focuses = [...projects.map((p) => p.id), OTHER_PROJECT];
      const total = focusScope(runs, projects, ALL_PROJECTS);
      expect(total.runs).toHaveLength(runs.length);
      expect(total.needsElsewhere).toBe(0);

      const board = buildBoard(runs, { shown: { delivered: 1000, ended: 1000 } });
      const sums = Object.fromEntries(COLUMNS.map((c) => [c, 0]));
      let runsSum = 0;
      let needsSum = 0;
      let costSum = 0;
      const groups = { active: 0, waiting: 0, queued: 0, finished: 0 };
      for (const focus of focuses) {
        const scope = focusScope(runs, projects, focus);
        expect(scope.runs.every((r) => inFocus(r, projects, focus))).toBe(true);
        const ids = new Set(scope.runs.map((r) => r.id));
        const focused = buildBoard(runs, { inScope: (r) => ids.has(r.id), shown: { delivered: 1000, ended: 1000 } });
        for (const c of COLUMNS) sums[c] = (sums[c] ?? 0) + focused.columns[c].total;
        // The queue positions stay those of the whole queue.
        expect(focused.positions).toEqual(board.positions);
        runsSum += scope.runs.length;
        const needs = countNeedsYou(scope.runs);
        needsSum += needs;
        expect(scope.needsBy.get(focus) ?? 0).toBe(needs);
        expect(scope.runsBy.get(focus) ?? 0).toBe(scope.runs.length);

        const line = statusLine(runs, fleet, { runs: scope.runs, needsElsewhere: scope.needsElsewhere, elsewhereHref: "#/board?project=all" });
        const n = (id: string) => Number(/\d+/.exec((line.find((p) => p.id === id) as { text?: string } | undefined)?.text ?? "0")?.[0]);
        // "need you" here plus "need you in other projects" is every run that needs a person.
        expect(n("needs") + n("elsewhere")).toBe(countNeedsYou(runs));
        const cost = line.find((p) => p.id === "cost");
        costSum += cost?.id === "cost" ? cost.usd : 0;
        const g = groupCounts(scope.runs, NO_FILTER);
        for (const k of Object.keys(groups) as (keyof typeof groups)[]) groups[k] += g[k];
      }
      expect(runsSum).toBe(runs.length);
      expect(needsSum).toBe(countNeedsYou(runs));
      for (const c of COLUMNS) expect(sums[c]).toBe(board.columns[c].total);
      expect(groups).toEqual(groupCounts(runs, NO_FILTER));
      const all = statusLine(runs, fleet).find((p) => p.id === "cost");
      // A focus whose cost is below one cent shows no cost part, so the sum can be lower by less than a cent each.
      expect(Math.abs((all?.id === "cost" ? all.usd : 0) - costSum)).toBeLessThan(0.01 * focuses.length);
      expect([...total.needsBy.values()].reduce((a, b) => a + b, 0)).toBe(countNeedsYou(runs));
    }
  });

  it("puts a run in exactly one project: stored, then workspace, then repo, else Other", () => {
    const scope = (r: Run) => focusScope([r], projects, ALL_PROJECTS).runsBy;
    expect([...scope(run({ repo: "web" })).keys()]).toEqual(["alpha"]);
    expect([...scope(run({ repo: "web", workspace: "work" })).keys()]).toEqual(["beta"]);
    expect([...scope(run({ repo: "solar", project: "beta" } as Partial<Run>)).keys()]).toEqual(["beta"]);
    expect([...scope(run({ repo: "dotfiles" })).keys()]).toEqual([OTHER_PROJECT]);
  });

  it("counts a run of a shared repo with a stored project in that project only, also when it is not the first in order", () => {
    const runs = [
      run({ id: "chosen", repo: "web", project: "beta", state: "needs_input" }),
      run({ id: "derived", repo: "web", state: "needs_input" }),
      run({ id: "chosen-first", repo: "web", project: "alpha", state: "running" }),
    ];
    const inAlpha = focusScope(runs, projects, "alpha");
    const inBeta = focusScope(runs, projects, "beta");
    expect(inAlpha.runs.map((r) => r.id)).toEqual(["derived", "chosen-first"]);
    expect(inBeta.runs.map((r) => r.id)).toEqual(["chosen"]);
    expect(inAlpha.needsElsewhere).toBe(1);
    expect(inBeta.needsElsewhere).toBe(1);
    const all = focusScope(runs, projects, ALL_PROJECTS);
    expect(Object.fromEntries(all.runsBy)).toEqual({ alpha: 2, beta: 1 });
    expect(Object.fromEntries(all.needsBy)).toEqual({ alpha: 1, beta: 1 });
  });
});
