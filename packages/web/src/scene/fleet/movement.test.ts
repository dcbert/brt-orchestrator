import type { Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { runChange } from "./changes.ts";
import { buildFleetState, FINAL_WINDOW_MS, type FleetState } from "./model.ts";
import { movementsBetween } from "./movement.ts";

const T0 = Date.parse("2026-12-13T10:00:00.000Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
const machines = [machine({ capacity: 4 }), machine({ id: "m2", hostname: "beta", capacity: 4 })];
const fleet = (runs: Run[]) => buildFleetState(machines, runs, {}, T0 + 60_000);
const between = (before: Run[], after: Run[]) => movementsBetween(fleet(before), fleet(after)).map((m) => `${m.runId} ${m.kind}`);
const placeIn = (state: FleetState, id: string) => state.clusters.find((c) => c.runId === id)?.position;
const queued = (id = "r1", over: Partial<Run> = {}) => run({ id, state: "queued", machine_id: null, ...over });

describe("which change makes a run travel", () => {
  it("leaves the queue when it starts", () => {
    expect(between([queued()], [run()])).toEqual(["r1 start"]);
    expect(between([queued()], [run({ state: "preparing" })])).toEqual(["r1 start"]);
  });

  it("does not leave the queue while the machine can still refuse it", () => {
    expect(between([queued()], [run({ state: "queued" })])).toEqual([]);
  });

  it.each(["to_evaluate", "needs_attention"] as const)("goes to the runs that wait at %s", (state) => {
    expect(between([run()], [run({ state })])).toEqual(["r1 wait"]);
  });

  it("leaves when it is delivered, from its slot or from the runs that wait", () => {
    expect(between([run()], [run({ state: "delivered", updated_at: iso(1) })])).toEqual(["r1 deliver"]);
    expect(between([run({ state: "to_evaluate" })], [run({ state: "delivered", updated_at: iso(1) })])).toEqual(["r1 deliver"]);
  });

  it.each(["failed", "discarded"] as const)("stays in its slot when it is %s at work", (state) => {
    const other = run({ id: "r2", created_at: iso(5) });
    const before = fleet([run(), other]);
    const after = fleet([run({ state, updated_at: iso(1) }), other]);
    expect(movementsBetween(before, after)).toEqual([]);
    expect(placeIn(after, "r1")).toEqual(placeIn(before, "r1"));
    expect(placeIn(after, "r2")).toEqual(placeIn(before, "r2"));
  });

  it.each(["to_evaluate", "needs_attention"] as const)("stays next to its machine when it is discarded at %s", (state) => {
    const others = [run({ id: "r2", created_at: iso(5), state: "to_evaluate" }), run({ id: "r3", created_at: iso(6) })];
    const outside = new Set<string>();
    const at = (one: Partial<Run>, now = T0 + 60_000) => buildFleetState(machines, [run(one), ...others], {}, now, undefined, outside);
    const before = at({ state });
    const after = at({ state: "discarded", updated_at: iso(1) });
    expect(movementsBetween(before, after)).toEqual([]);
    expect(placeIn(after, "r1")).toEqual(placeIn(before, "r1"));
    expect(placeIn(at({ state: "discarded", updated_at: iso(1) }), "r1")).toEqual(placeIn(before, "r1"));
    expect(placeIn(at({ state: "discarded", updated_at: iso(1) }, T0 + FINAL_WINDOW_MS + 60_000), "r1")).toBeUndefined();
  });

  it("stays in its slot when it went back to work before it was discarded", () => {
    const outside = new Set<string>();
    const at = (one: Partial<Run>) => buildFleetState(machines, [run(one)], {}, T0 + 60_000, undefined, outside);
    at({ state: "to_evaluate" });
    const working = at({});
    expect(placeIn(at({ state: "discarded", updated_at: iso(1) }), "r1")).toEqual(placeIn(working, "r1"));
  });

  it("does not travel for anything else", () => {
    expect(between([run()], [run()])).toEqual([]);
    expect(between([], [run()])).toEqual([]);
    expect(between([run()], [])).toEqual([]);
    expect(between([run()], [queued()])).toEqual([]);
    expect(between([run()], [run({ machine_id: "m2" })])).toEqual([]);
    expect(between([run()], [run({ machine_id: "m2", state: "to_evaluate" })])).toEqual([]);
    expect(between([run()], [run({ state: "needs_input" })])).toEqual([]);
    expect(between([run({ state: "to_evaluate" })], [run()])).toEqual([]);
    expect(between([run({ state: "to_evaluate" })], [run({ state: "needs_attention" })])).toEqual([]);
  });

  it("does not travel when a part of the way is not known", () => {
    expect(between([queued()], [run({ state: "to_evaluate" })])).toEqual([]);
    expect(between([queued()], [run({ state: "delivered", updated_at: iso(1) })])).toEqual([]);
  });

  it("gives the oldest change first", () => {
    const after = [run({ id: "a", state: "to_evaluate", waits_since: iso(9) }), run({ id: "b", state: "to_evaluate", waits_since: iso(3) })];
    expect(between([run({ id: "a" }), run({ id: "b" })], after)).toEqual(["b wait", "a wait"]);
  });

  it("has a line in the recent changes for each movement", () => {
    const states = ["queued", "preparing", "running", "needs_input", "to_evaluate", "needs_attention", "delivered", "failed", "discarded"] as const;
    const known = Object.fromEntries(machines.map((m) => [m.id, m]));
    let seen = 0;
    for (const from of states) {
      for (const to of states) {
        const before = run({ state: from, machine_id: from === "queued" ? null : "m1", updated_at: iso(0) });
        const after = run({ state: to, machine_id: to === "queued" ? null : "m1", updated_at: iso(1) });
        if (movementsBetween(fleet([before]), fleet([after])).length === 0) continue;
        seen++;
        expect(runChange(before, after, known), `${from} to ${to}`).not.toBeNull();
      }
    }
    expect(seen).toBeGreaterThan(8);
  });
});
