import { OTHER_PROJECT, type Project, type Run, type RunState } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { buildBoard } from "../board/model.ts";
import { statusLine } from "../status/line.ts";
import { machine, run } from "../testing/fixtures.ts";
import { ALL_PROJECTS, focusScope } from "./focus.ts";
import { liveRows, needsYouGroups, needsYouLine, steadyRows } from "./needs-you.ts";

const project = (id: string, repos: string[], workspaces: string[] = []): Project => ({ id, name: id, colour: "blue", repos, workspaces });
const alpha = project("alpha", ["solar", "web"]);
const beta = project("beta", ["web", "metro"], ["work"]);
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

function randomRuns(next: () => number, n: number): Run[] {
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  return Array.from({ length: n }, (_, i) => {
    const over: Partial<Run> = {
      id: `r${i}`,
      state: pick(STATES),
      repo: pick(REPOS),
      updated_at: new Date(Date.UTC(2026, 11, 20, 10, Math.floor(next() * 600))).toISOString(),
      ...(next() < 0.5 ? { waits_since: new Date(Date.UTC(2026, 11, 20, 9, Math.floor(next() * 600))).toISOString() } : {}),
    };
    if (next() < 0.2) over.workspace = pick(["work", "lab"]);
    if (next() < 0.2) over.project = pick(["alpha", "beta", "gone"]);
    return run(over);
  });
}

const ids = (groups: { id: string; runs: Run[] }[]) => groups.map((g) => [g.id, g.runs.map((r) => r.id)]);

describe("the Needs you list", () => {
  it("holds exactly the runs counted by need you and need you in other projects, each once, for random runs", () => {
    const fleet = [machine({ id: "m1", capacity: 50 })];
    for (let seed = 1; seed <= 30; seed++) {
      const next = random(seed);
      const runs = randomRuns(next, Math.floor(next() * 80));
      const groups = needsYouGroups(runs, projects);
      const listed = groups.flatMap((g) => g.runs.map((r) => r.id));
      expect(new Set(listed).size).toBe(listed.length);
      expect(new Set(listed)).toEqual(new Set(buildBoard(runs).columns.needs_you.runs.map((r) => r.id)));
      expect(groups.map((g) => g.id)).toEqual([alpha.id, beta.id, OTHER_PROJECT].filter((id) => groups.some((g) => g.id === id)));

      for (const focus of [ALL_PROJECTS, alpha.id, beta.id, OTHER_PROJECT]) {
        const scope = focusScope(runs, projects, focus);
        const line = statusLine(runs, fleet, focus === ALL_PROJECTS ? undefined : { runs: scope.runs, needsElsewhere: scope.needsElsewhere, elsewhereHref: "#/needs-you" });
        const n = (id: string) => Number(/\d+/.exec((line.find((p) => p.id === id) as { text?: string } | undefined)?.text ?? "0")?.[0]);
        expect(n("needs") + n("elsewhere")).toBe(listed.length);
        // The group of the focused project is the "need you" of the line; the other groups are "in other projects".
        const own = groups.find((g) => g.id === focus)?.runs.length ?? 0;
        if (focus !== ALL_PROJECTS) {
          expect(own).toBe(n("needs"));
          expect(listed.length - own).toBe(scope.needsElsewhere);
        }
      }
      // The order of the Board and of "Next run that needs you".
      const board = buildBoard(runs).columns.needs_you.runs.map((r) => r.id);
      for (const g of groups) {
        expect(g.runs.length).toBe(focusScope(runs, projects, ALL_PROJECTS).needsBy.get(g.id));
        expect(g.runs.map((r) => r.id)).toEqual(board.filter((id) => g.runs.some((r) => r.id === id)));
      }
    }
  });

  it("groups by project in Settings order, Other last, and in a group what stopped first, then the longest waiting", () => {
    const runs = [
      run({ id: "o1", repo: "dotfiles", state: "needs_attention", updated_at: "2026-12-20T08:00:00.000Z" }),
      run({ id: "b-new", repo: "metro", state: "to_evaluate", updated_at: "2026-12-20T12:00:00.000Z" }),
      run({ id: "b-old", repo: "metro", state: "needs_input", updated_at: "2026-12-20T09:00:00.000Z" }),
      run({ id: "a1", repo: "solar", state: "needs_attention", updated_at: "2026-12-20T11:00:00.000Z" }),
      run({ id: "a-work", repo: "solar", state: "running" }),
      run({ id: "chosen", repo: "web", project: "beta", state: "to_evaluate", updated_at: "2026-12-20T10:00:00.000Z" }),
    ];
    expect(ids(needsYouGroups(runs, projects))).toEqual([
      ["alpha", ["a1"]],
      ["beta", ["b-old", "chosen", "b-new"]],
      [OTHER_PROJECT, ["o1"]],
    ]);
    expect(ids(needsYouGroups(runs, [beta, alpha])).map((g) => g[0])).toEqual(["beta", "alpha", OTHER_PROJECT]);
    // Without projects there is one list.
    expect(ids(needsYouGroups(runs, []))).toEqual([[OTHER_PROJECT, ["o1", "a1", "b-old", "chosen", "b-new"]]]);
    expect(needsYouGroups([run({ state: "running" })], projects)).toEqual([]);
  });

  it("says why in the words of the Board card", () => {
    expect(needsYouLine(run({ state: "needs_input" }))).toEqual({ tone: "input", text: "Plan to approve.", notes: [] });
    expect(needsYouLine(run({ state: "to_evaluate", gates_passed: true })).text).toBe("Check passed, ready for your evaluation");
    expect(needsYouLine(run({ state: "to_evaluate", gates_passed: true, pr_url: "https://github.com/o/solar/pull/7" })).text).toBe("BRT's gates: check passed, ready for your evaluation");
    expect(needsYouLine(run({ state: "to_evaluate", gates_passed: false })).text).toBe("Check did not pass");
    expect(needsYouLine(run({ state: "to_evaluate" })).text).toBe("The answer is ready.");
    expect(needsYouLine(run({ state: "to_evaluate", kind: "ticket", prompt: undefined })).text).toBe("Ready for your evaluation.");
    expect(needsYouLine(run({ state: "needs_attention", cost_limit_reached: true, attention_reason: "Stopped: the cost limit of $5.00 was reached." }))).toEqual({
      tone: "attention",
      text: "Stopped at its cost limit of $5.00.",
      notes: [],
    });
    expect(needsYouLine(run({ state: "needs_attention", attention_reason: "The runner went away.", gates_passed: false })).text).toBe("The runner went away. Check did not pass.");
  });
});

describe("rows while the person is in the list", () => {
  const a = run({ id: "a", repo: "solar", state: "needs_input", updated_at: "2026-12-20T08:00:00.000Z" });
  const b = run({ id: "b", repo: "solar", state: "to_evaluate", updated_at: "2026-12-20T09:00:00.000Z" });
  const c = run({ id: "c", repo: "web", state: "to_evaluate", updated_at: "2026-12-20T07:00:00.000Z" });

  it("keeps every row in place, updates it, keeps a run that left and holds back a run that arrived", () => {
    const shown = liveRows(needsYouGroups([a, b], projects));
    const later = needsYouGroups([{ ...b, state: "needs_attention" }, c, { ...a, state: "running" }], projects);
    const { groups, held } = steadyRows(shown, later, projects);
    expect(groups.map((g) => g.rows.map((r) => [r.run.id, r.run.state, r.waiting]))).toEqual([
      [
        ["a", "needs_input", false],
        ["b", "needs_attention", true],
      ],
    ]);
    expect(held).toBe(1);
    expect(steadyRows(shown, later, projects).left).toBe(1);
    // Nothing changed: the same rows, nothing held.
    expect(steadyRows(shown, needsYouGroups([a, b], projects), projects)).toEqual({ groups: shown, held: 0, left: 0 });
  });

  it("regroups at once when the project of a held group was deleted", () => {
    const shown = liveRows(needsYouGroups([a, c], projects));
    expect(shown.map((g) => g.id)).toEqual(["alpha"]);
    const afterDelete = needsYouGroups([a, c, b], [beta]);
    const { groups, held } = steadyRows(shown, afterDelete, [beta]);
    expect(groups.map((g) => [g.id, g.rows.map((r) => r.run.id)])).toEqual([
      ["beta", ["c"]],
      [OTHER_PROJECT, ["a", "b"]],
    ]);
    expect(held).toBe(0);
  });
});
