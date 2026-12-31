import { runCost, type Project, type Usage } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { costOfAll, costsByProject, costText, windowStart, type CostRun, type PeriodCost } from "./cost.ts";

const DAY = 24 * 60 * 60 * 1000;
// Noon in local time, so a few hours back stay on the same day.
const now = new Date(2026, 11, 21, 12, 0, 0).getTime();
const usage = (cost: number | undefined, incomplete = false): Usage => ({
  input_tokens: 10,
  output_tokens: 5,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  ...(cost === undefined ? {} : { cost_usd_estimate: cost }),
  ...(incomplete ? { incomplete: true } : {}),
});
const r = (repo: string, at: number, cost: number | undefined, over: Partial<CostRun> = {}): CostRun => ({
  repo,
  kind: "ticket",
  state: "delivered",
  created_at: new Date(at).toISOString(),
  ...(cost === undefined ? {} : { usage: usage(cost) }),
  ...over,
});
const p = (id: string, repos: string[], workspaces: string[] = []): Project => ({ id, name: id, colour: "blue", repos, workspaces });

describe("the cost per project", () => {
  it("starts the windows at local midnight: today and the 6 or 29 days before", () => {
    expect(windowStart(now, 7)).toBe(new Date(2026, 11, 15).getTime());
    expect(windowStart(now, 30)).toBe(new Date(2026, 10, 22).getTime());
    const start = windowStart(now, 7);
    const runs = [r("a", start, 1), r("a", start - 1, 2), r("a", windowStart(now, 30) - 1, 4), r("a", now + DAY, 8)];
    const c = costsByProject(runs, [p("alpha", ["a"])], now).get("alpha");
    expect(c?.week).toEqual({ runs: 2, usd: 9, atLeast: false });
    expect(c?.month).toEqual({ runs: 3, usd: 11, atLeast: false });
  });

  it("sums per project and window, with Other, a shared repo, a workspace and a stored project", () => {
    const projects = [p("alpha", ["solar", "web"], ["work"]), p("beta", ["solar", "recipe"])];
    const runs = [
      r("solar", now - 1 * DAY, 1),
      r("solar", now - 2 * DAY, 2, { project: "beta" }),
      r("recipe", now - 10 * DAY, 4),
      r("work", now - 3 * DAY, 8, { workspace: "work" }),
      r("dotfiles", now - 1 * DAY, 16),
      r("solar", now - 40 * DAY, 32),
    ];
    const c = costsByProject(runs, projects, now);
    expect(c.get("alpha")).toEqual({ week: { runs: 2, usd: 9, atLeast: false }, month: { runs: 2, usd: 9, atLeast: false } });
    expect(c.get("beta")).toEqual({ week: { runs: 1, usd: 2, atLeast: false }, month: { runs: 2, usd: 6, atLeast: false } });
    expect(c.get("other")).toEqual({ week: { runs: 1, usd: 16, atLeast: false }, month: { runs: 1, usd: 16, atLeast: false } });
  });

  it("counts a run with no usage as a run of no cost, and a deleted stored project by the derived project", () => {
    const c = costsByProject([r("solar", now - DAY, undefined), r("solar", now - DAY, 3, { project: "gone" })], [p("alpha", ["solar"])], now);
    expect(c.get("alpha")?.week).toEqual({ runs: 2, usd: 3, atLeast: false });
    expect(c.has("gone")).toBe(false);
  });

  it("says at least for an incomplete usage or a cost that is not a number of dollars, only in its window", () => {
    const runs = [r("a", now - DAY, 2), r("a", now - 20 * DAY, 1, { usage: usage(1, true) })];
    const c = costsByProject(runs, [], now).get("other");
    expect(c?.week.atLeast).toBe(false);
    expect(c?.month.atLeast).toBe(true);
    expect(costText(c)).toBe("~$2.00 last 7 days, at least $3.00 last 30 days");
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const w = costsByProject([r("a", now - DAY, 2), r("a", now - DAY, bad)], [], now).get("other")?.week;
      expect(w).toEqual({ runs: 2, usd: 2, atLeast: true });
    }
  });

  it("leaves out a run whose created_at cannot be read", () => {
    const c = costsByProject([r("a", now - DAY, 2), r("a", now, 5, { created_at: "not a date" })], [], now).get("other");
    expect(c?.month).toEqual({ runs: 1, usd: 2, atLeast: false });
  });

  it("writes the text, and nothing without a run in the last 30 days", () => {
    const period = (week: number, month: number, usdW: number, usdM: number): PeriodCost => ({ week: { runs: week, usd: usdW, atLeast: false }, month: { runs: month, usd: usdM, atLeast: false } });
    expect(costText(undefined)).toBeNull();
    expect(costText(period(0, 0, 0, 0))).toBeNull();
    expect(costText(period(1, 3, 12, 40.5))).toBe("~$12.00 last 7 days, ~$40.50 last 30 days");
    expect(costText(period(1, 3, 12, 40.5), "about ")).toBe("about $12.00 last 7 days, about $40.50 last 30 days");
    expect(costText(period(0, 2, 0, 1234.5))).toBe("no runs last 7 days, ~$1,234.50 last 30 days");
    expect(costText(period(1, 1, 0, 0))).toBe("<$0.01 last 7 days, <$0.01 last 30 days");
    expect(costText(period(1, 1, 0.005, 0.0099))).toBe("<$0.01 last 7 days, <$0.01 last 30 days");
    expect(costText(period(1, 1, 0.01, 0.01))).toBe("~$0.01 last 7 days, ~$0.01 last 30 days");
    expect(costText({ week: { runs: 1, usd: 0.005, atLeast: true }, month: { runs: 1, usd: 0.005, atLeast: true } })).toBe("at least $0.00 last 7 days, at least $0.00 last 30 days");
    expect(costText(period(1, 1, 0, 0), "about ")).toBe("less than $0.01 last 7 days, less than $0.01 last 30 days");
    expect(costText({ week: { runs: 1, usd: 0, atLeast: true }, month: { runs: 2, usd: Number.POSITIVE_INFINITY, atLeast: false } })).toBe(
      "at least $0.00 last 7 days, cost not known last 30 days",
    );
  });

  it("adds up, over all projects and Other, to the cost of all runs of the window (random runs)", () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
    const repos = ["solar", "web", "recipe", "dotfiles", "gone"];
    for (let round = 0; round < 200; round++) {
      const projects = [p("alpha", ["solar", "web"], ["work"]), p("beta", ["solar", "recipe"])].filter(() => rand() < 0.8);
      const runs: CostRun[] = Array.from({ length: Math.floor(rand() * 40) }, () => {
        const kind = rand();
        const cost = kind < 0.1 ? undefined : kind < 0.15 ? pick([-3, Number.NaN, 1e300]) : Math.round(rand() * 5000) / 100;
        return r(pick(repos), now - rand() * 40 * DAY, cost, {
          ...(rand() < 0.2 ? { workspace: "work" } : {}),
          ...(rand() < 0.2 ? { project: pick(["alpha", "beta", "deleted"]) } : {}),
          ...(cost !== undefined && rand() < 0.1 ? { usage: usage(cost, true) } : {}),
        });
      });
      const parts = [...costsByProject(runs, projects, now).values()];
      const all = costOfAll(runs, now);
      for (const w of ["week", "month"] as const) {
        const from = windowStart(now, w === "week" ? 7 : 30);
        const inWindow = runs.filter((run) => Date.parse(run.created_at) >= from);
        const valid = inWindow.map(runCost).filter((c) => Number.isFinite(c) && c >= 0);
        expect(parts.reduce((n, c) => n + c[w].runs, 0)).toBe(inWindow.length);
        expect(all[w].runs).toBe(inWindow.length);
        const sum = parts.reduce((n, c) => n + c[w].usd, 0);
        const expected = valid.reduce((n, c) => n + c, 0);
        expect(Math.abs(sum - expected)).toBeLessThanOrEqual(Math.abs(expected) * 1e-12);
        expect(Math.abs(all[w].usd - expected)).toBeLessThanOrEqual(Math.abs(expected) * 1e-12);
        expect(parts.some((c) => c[w].atLeast)).toBe(all[w].atLeast);
      }
    }
  });
});
