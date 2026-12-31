import { RunState } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { parseRoute } from "../route.ts";
import { run } from "../testing/fixtures.ts";
import { autoCounts, filterRuns, groupCounts, groupOf, NO_FILTER, parseFilter, withFilter } from "./filters.ts";

describe("run filters", () => {
  it("puts every run state in one group", () => {
    const groups = Object.fromEntries(RunState.options.map((s) => [s, groupOf(s)]));
    expect(groups).toEqual({
      queued: "queued",
      preparing: "active",
      running: "active",
      needs_attention: "waiting",
      needs_input: "active",
      to_evaluate: "waiting",
      delivering: "active",
      merging: "active",
      delivered: "finished",
      discarded: "finished",
      failed: "finished",
      ended: "finished",
    });
  });

  const runs = [
    run({ id: "a", state: "running", repo: "solar", machine_id: "m1" }),
    run({ id: "b", state: "to_evaluate", repo: "solar", machine_id: "m2" }),
    run({ id: "c", state: "needs_attention", repo: "photobook", machine_id: "m1" }),
    run({ id: "d", state: "queued", repo: "solar", machine_id: null }),
    run({ id: "e", state: "failed", repo: "photobook", machine_id: "m2" }),
  ];

  it("filters by group, repo and machine, and counts groups under the other filters", () => {
    expect(filterRuns(runs, { ...NO_FILTER, group: "waiting" }).map((r) => r.id)).toEqual(["b", "c"]);
    expect(filterRuns(runs, { group: "waiting", repo: "solar", machine: null, auto: null }).map((r) => r.id)).toEqual(["b"]);
    expect(filterRuns(runs, { ...NO_FILTER, machine: "m1" }).map((r) => r.id)).toEqual(["a", "c"]);
    expect(groupCounts(runs, NO_FILTER)).toEqual({ active: 1, waiting: 2, queued: 1, finished: 1 });
    expect(groupCounts(runs, { group: "finished", repo: "solar", machine: null, auto: null })).toEqual({ active: 1, waiting: 1, queued: 1, finished: 0 });
  });

  it("shows only automatic deliveries, all or those nobody looked at, with the other filters and in every count", () => {
    const auto = (id: string, over = {}) => run({ id, state: "delivered", delivered_by: "auto", ...over });
    const looked = { looked_at: { at: "2026-12-13T12:00:00.000Z", actor: { login: "0123abcd" } } };
    const list = [auto("a"), auto("b", looked), auto("c", { repo: "web" }), run({ id: "d", state: "delivered" }), run({ id: "e", state: "delivering", automatic_delivery: true })];
    expect(filterRuns(list, { ...NO_FILTER, auto: "all" }).map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(filterRuns(list, { ...NO_FILTER, auto: "open", repo: "solar" }).map((r) => r.id)).toEqual(["a"]);
    expect(groupCounts(list, { ...NO_FILTER, auto: "all" })).toEqual({ active: 0, waiting: 0, queued: 0, finished: 3 });
    expect(autoCounts(list, { repo: "solar", machine: null })).toEqual({ all: 2, open: 1 });
  });

  it("round-trips through the hash and keeps the run view parameters", () => {
    const filter = { group: "queued", repo: "brt orchestrator", machine: "m/1", auto: "open" } as const;
    const hash = withFilter("#/runs/r1?tab=graph&node=a1", filter);
    expect(hash).toBe("#/runs/r1?tab=graph&node=a1&state=queued&repo=brt+orchestrator&machine=m%2F1&automatic=open");
    expect(parseFilter(hash)).toEqual(filter);
    expect(parseRoute(hash)).toEqual({ page: "run", runId: "r1", tab: "graph", node: "a1" });
    expect(withFilter(hash, NO_FILTER)).toBe("#/runs/r1?tab=graph&node=a1");
    expect(withFilter("", { ...NO_FILTER, group: "active" })).toBe("#/?state=active");
    expect(parseRoute(withFilter("#/fleet", filter))).toEqual({ page: "fleet" });
    expect(parseRoute(withFilter("#/new", filter))).toEqual({ page: "new" });
    expect(parseFilter("#/?state=bogus&repo=&automatic=yes")).toEqual(NO_FILTER);
  });
});
