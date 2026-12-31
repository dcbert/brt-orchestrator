import { describe, expect, it } from "vitest";
import { run, stored } from "../testing/fixtures.ts";
import { typedOf } from "./draft.ts";
import { approveLabel, planOf, planStage, tooLittleLeft } from "./model.ts";

const requested = stored(1, { type: "plan.requested", command_id: "c1", number: 1, attempt: 1 }, { origin: "orchestrator" });
const proposed = stored(2, { type: "plan.proposed", number: 1, hash: "a".repeat(64), problem: "no json" }, { origin: "orchestrator" });
const decided = stored(3, { type: "plan.decided", number: 1, hash: "a".repeat(64), decision: "without" }, { origin: "orchestrator" });

describe("planStage", () => {
  const stage = (state: Parameters<typeof run>[0], events: (typeof requested)[], replayed: "current" | "stale" | "never" = "current") => planStage(run({ kind: "ticket", plan: true, ...state }), planOf(events), replayed === "never" ? undefined : replayed);

  it("follows the run from the writing of the plan to the decision", () => {
    expect(stage({ state: "queued" }, [])).toBe("none");
    expect(stage({ state: "running" }, [requested])).toBe("planning");
    expect(stage({ state: "needs_input" }, [])).toBe("loading");
    expect(stage({ state: "needs_input" }, [requested, proposed])).toBe("decide");
    expect(stage({ state: "running" }, [requested, proposed, decided])).toBe("decided");
    expect(stage({ state: "needs_attention", cost_limit_reached: true }, [requested])).toBe("cost");
    expect(stage({ state: "needs_attention" }, [requested])).toBe("stuck");
    expect(stage({ state: "needs_attention" }, [])).toBe("stuck");
    expect(stage({ state: "needs_attention", base_not_fetched: true }, [requested])).toBe("none");
    expect(stage({ state: "discarded" }, [requested, proposed])).toBe("over");
  });

  it("says nothing about a missing decision before the events are complete", () => {
    for (const replayed of ["never", "stale"] as const) expect(stage({ state: "needs_attention" }, [requested], replayed)).toBe("loading");
    expect(stage({ state: "needs_input" }, [requested, proposed], "never")).toBe("loading");
    expect(stage({ state: "needs_input" }, [requested, proposed], "stale")).toBe("decide");
    expect(stage({ state: "discarded" }, [requested], "never")).toBe("loading");
    expect(stage({ state: "running" }, [requested], "never")).toBe("none");
  });

  it("is none for a run without the plan step", () => {
    expect(planStage(run({ state: "needs_input" }), planOf([requested, proposed]), "current")).toBe("none");
  });
});

describe("approveLabel", () => {
  it("names what is approved", () => {
    expect(approveLabel(0, 0)).toBe("Approve the plan");
    expect(approveLabel(1, 0)).toBe("Approve with 1 suggestion");
    expect(approveLabel(4, 0)).toBe("Approve with 4 suggestions");
    expect(approveLabel(4, 1)).toBe("Approve with 1 answer and 3 suggestions");
    expect(approveLabel(2, 2)).toBe("Approve with 2 answers");
  });
});

describe("tooLittleLeft", () => {
  it("is true only when less than one session is left of a limit", () => {
    const spent = (cost: number, limit?: number) =>
      tooLittleLeft(run({ usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost }, ...(limit === undefined ? {} : { limits: { max_cost_usd: limit } }) }));
    expect(spent(0.9, 1)).toBe(true);
    expect(spent(0.5, 1)).toBe(false);
    expect(spent(9)).toBe(false);
  });
});

describe("typedOf", () => {
  it("keeps only what the person wrote", () => {
    expect(typedOf({ questions: ["A?", "B?"], picks: { 0: null, 1: "mine" }, correction: " " })).toEqual([{ label: "B?", text: "mine" }]);
  });
});
