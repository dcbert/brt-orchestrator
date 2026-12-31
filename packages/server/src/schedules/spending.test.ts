import { Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { spentToday, type Cost } from "./spending.ts";

const NOW = Date.parse("2026-03-10T10:00:00Z");
const TODAY = Date.parse("2026-03-10T02:00:00Z");
const YESTERDAY = Date.parse("2026-03-09T23:00:00Z");
const BEFORE = Date.parse("2026-03-09T20:00:00Z");

const run = (over: Partial<Run>): Run =>
  Run.parse({ id: "r", kind: "ticket", repo: "web-shop", machine_id: "m1", session_id: "s1", state: "to_evaluate", labels: [], limits: { max_cost_usd: 5 }, created_at: "2026-03-09T20:00:00Z", updated_at: "2026-03-10T02:00:00Z", ...over });
const usage = (cost: number, incomplete?: true): Run["usage"] => ({ input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost, ...(incomplete === undefined ? {} : { incomplete }) });
const at = (time: number, total: number): Cost => ({ at: time, total });

// costs: newest first, as the store gives them.
const counts = (over: Partial<Run>, costs: Cost[], { zone = "UTC", unknown = false } = {}): number =>
  spentToday(["r"], { run: () => run(over), costs: () => costs, unknown: () => unknown }, zone, NOW);

describe("what a run counts against the limit of the day", () => {
  it("counts a run at work with its cost limit, whenever it started", () => {
    for (const state of ["queued", "preparing", "running", "delivering"] as const) expect(counts({ state, usage: usage(1) }, [at(BEFORE, 1)])).toBe(5);
    // A person raised the limit; the cost can also be over it.
    expect(counts({ state: "running", limits: { max_cost_usd: 20 } }, [])).toBe(20);
    expect(counts({ state: "running", usage: usage(7) }, [])).toBe(7);
  });

  it("counts a run that works no more with what it cost since the day began", () => {
    expect(counts({ usage: usage(1.5) }, [at(TODAY, 1.5)])).toBe(1.5);
    // Started before midnight, and most of its cost came after it.
    expect(counts({ state: "delivered", usage: usage(4.5) }, [at(TODAY, 4.5), at(BEFORE, 1)])).toBe(3.5);
    expect(counts({ usage: usage(1.5) }, [at(BEFORE, 1.5)])).toBe(0);
    // Yesterday 23:00 in UTC is today in Rome.
    expect(counts({ usage: usage(1.5) }, [at(YESTERDAY, 1.5), at(BEFORE, 1)], { zone: "Europe/Rome" })).toBe(0.5);
  });

  it("counts the rest of the limit when a session did not report its cost", () => {
    expect(counts({ state: "failed", usage: usage(1) }, [at(TODAY, 1)], { unknown: true })).toBe(5);
    expect(counts({ state: "needs_attention", usage: usage(2) }, [at(TODAY, 2), at(BEFORE, 1)], { unknown: true })).toBe(4);
    expect(counts({ state: "discarded", session_id: null }, [at(TODAY, 0)])).toBe(0);
  });
});
