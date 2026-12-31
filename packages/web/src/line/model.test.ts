import { RunState, type Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { laneGroups, lineWords, stationNow, stationsOf } from "./model.ts";

const line = (run: Partial<Run>) =>
  stationsOf({ kind: "ticket", state: "running", ...run } as Run)
    .map((s) => `${s.id}:${s.state}`)
    .join(" ");

describe("the stations of a run", () => {
  it.each([
    ["queued", { state: "queued" }, "prepare:todo build:todo check:todo review:todo you:todo"],
    ["preparing", { state: "preparing" }, "prepare:works build:todo check:todo review:todo you:todo"],
    ["at the baseline", { stage: "baseline" }, "prepare:works build:todo check:todo review:todo you:todo"],
    ["building", { stage: "implement" }, "prepare:past build:works check:todo review:todo you:todo"],
    ["in a fix round", { stage: "fix", fix_rounds: 2 }, "prepare:past build:works check:back review:todo you:todo"],
    ["in the review", { stage: "review", gates_passed: true }, "prepare:past build:past check:past review:works you:todo"],
    ["to evaluate", { state: "to_evaluate", stage: "evaluate", gates_passed: true }, "prepare:past build:past check:past review:past you:need"],
    ["to evaluate with failed gates", { state: "to_evaluate", stage: "evaluate", gates_passed: false }, "prepare:past build:past check:failed review:todo you:need"],
    ["to evaluate with no change", { state: "to_evaluate", stage: "evaluate", gates_passed: false, nothing_to_change: true }, "prepare:past build:past check:hold review:todo you:need"],
    ["stopped while building", { state: "needs_attention", stage: "implement" }, "prepare:past build:hold check:todo review:todo you:need"],
    ["stopped at the gates", { state: "needs_attention", stage: "gates", gates_passed: false }, "prepare:past build:past check:failed review:todo you:need"],
    ["delivering", { state: "delivering", stage: "deliver", gates_passed: true }, "prepare:past build:past check:past review:past you:works"],
    ["delivered", { state: "delivered", stage: "deliver", gates_passed: true }, "prepare:past build:past check:past review:past you:approved"],
    ["merged automatically", { state: "delivered", stage: "deliver", gates_passed: true, delivered_by: "auto" }, "prepare:past build:past check:past review:past you:merged"],
    ["failed", { state: "failed", stage: "implement" }, "prepare:past build:failed check:todo review:todo you:todo"],
    ["discarded", { state: "discarded", stage: "implement" }, "prepare:past build:past check:todo review:todo you:todo"],
  ] as [string, Partial<Run>, string][])("shows a run that is %s", (_name, run, expected) => {
    expect(line(run)).toBe(expected);
  });

  it("leaves out the stations a run does not have", () => {
    expect(line({ kind: "prompt" })).toBe("prepare:past build:works you:todo");
    expect(line({ mode: "verify", stage: "implement" })).toBe("prepare:past build:works you:todo");
    expect(line({ mode: "verify", verify_gates: true, stage: "implement" })).toBe("prepare:past build:works check:todo you:todo");
    expect(line({ kind: "terminal" })).toBe("");
  });

  // An approval is the only thing the green station says: no other state may take it.
  it("shows approved only for a delivered run", () => {
    for (const state of ["queued", "preparing", "running", "needs_attention", "needs_input", "to_evaluate", "delivering", "merging", "discarded", "failed", "ended"] as const)
      expect(line({ state, stage: "deliver" })).not.toContain("approved");
  });

  it("says the line in words", () => {
    expect(lineWords(stationsOf({ kind: "ticket", state: "to_evaluate", stage: "evaluate", gates_passed: false } as Run))).toBe("Prepare reached, Build reached, Check not passed, needs you");
  });
});

describe("what a run says about its checks without its events", () => {
  const STATES = RunState.options;
  const says = (run: Partial<Run>) => {
    const stations = stationsOf({ kind: "ticket", ...run } as Run);
    return `${stations.find((s) => s.id === "check")?.state} ${stations.find((s) => s.id === "review")?.state} | ${lineWords(stations)}`;
  };
  const GATES = { passed: true, failed: false, missing: undefined } as const;
  const START = "Prepare reached, Build reached";
  it("says nothing checked for a run that no required gate checked", () => {
    expect(says({ state: "to_evaluate", stage: "evaluate", gates_passed: true, gates_checked: "none" })).toMatch(/^none past \| .*Check nothing checked/);
  });

  // Every state at the station where a run is in it. A repo without gates has gates_passed too, so "passed" is not said.
  const TABLE: Record<RunState, { stage?: Run["stage"]; passed: string; failed: string; missing: string }> = {
    queued: { passed: "todo todo | ", failed: "todo todo | ", missing: "todo todo | " },
    preparing: { stage: "prepare", passed: "back todo | Prepare working, Check ran on an earlier change", failed: "back todo | Prepare working, Check ran on an earlier change", missing: "todo todo | Prepare working" },
    running: { stage: "review", passed: `past works | ${START}, Check did not fail, Review working`, failed: `failed works | ${START}, Check not passed, Review working`, missing: `none works | ${START}, Check no result, Review working` },
    needs_attention: { stage: "deliver", passed: `past past | ${START}, Check did not fail, Review reached, needs you`, failed: `failed todo | ${START}, Check not passed, needs you`, missing: `none todo | ${START}, Check no result, needs you` },
    needs_input: { stage: "gates", passed: `hold todo | ${START}, Check stopped here, needs you`, failed: `failed todo | ${START}, Check not passed, needs you`, missing: `hold todo | ${START}, Check stopped here, needs you` },
    to_evaluate: { stage: "evaluate", passed: `past past | ${START}, Check did not fail, Review reached, needs you`, failed: `failed todo | ${START}, Check not passed, needs you`, missing: `none todo | ${START}, Check no result, needs you` },
    delivering: { stage: "deliver", passed: `past past | ${START}, Check did not fail, Review reached, being delivered`, failed: `failed todo | ${START}, Check not passed, being delivered`, missing: `none todo | ${START}, Check no result, being delivered` },
    merging: { stage: "deliver", passed: `past past | ${START}, Check did not fail, Review reached, being merged`, failed: `failed todo | ${START}, Check not passed, being merged`, missing: `none todo | ${START}, Check no result, being merged` },
    delivered: { stage: "deliver", passed: `past past | ${START}, Check did not fail, Review reached, approved`, failed: `failed todo | ${START}, Check not passed, approved`, missing: `none todo | ${START}, Check no result, approved` },
    failed: { stage: "review", passed: `past failed | ${START}, Check did not fail, Review failed`, failed: `failed failed | ${START}, Check not passed, Review failed`, missing: `none failed | ${START}, Check no result, Review failed` },
    discarded: { stage: "evaluate", passed: `past past | ${START}, Check did not fail, Review reached`, failed: `failed todo | ${START}, Check not passed`, missing: `none todo | ${START}, Check no result` },
    ended: { stage: "evaluate", passed: `past past | ${START}, Check did not fail, Review reached`, failed: `failed todo | ${START}, Check not passed`, missing: `none todo | ${START}, Check no result` },
  };

  it.each(STATES.flatMap((state) => (["passed", "failed", "missing"] as const).map((gates) => [state, gates] as const)))("a run that is %s with gates %s", (state, gates) => {
    const { stage, ...expected } = TABLE[state];
    expect(says({ state, ...(stage === undefined ? {} : { stage }), ...(GATES[gates] === undefined ? {} : { gates_passed: GATES[gates] }) })).toBe(expected[gates]);
  });

  // The server takes the pass away as soon as new work starts, also after gates that passed.
  it.each(["running", "needs_attention", "needs_input", "discarded", "ended"] as const)("does not say that the gates failed when the run is %s and works on a new change", (state) => {
    expect(says({ state, stage: "fix", fix_rounds: 1, gates_passed: false })).toContain("Check ran on an earlier change");
    expect(says({ state, stage: "implement", gates_passed: false })).toContain("Check ran on an earlier change");
  });

  it("leaves Check out of a run that has none, in every state", () => {
    for (const state of STATES) for (const run of [{ kind: "prompt" }, { mode: "verify", stage: "evaluate" }] as Partial<Run>[]) expect(says({ state, ...run })).not.toMatch(/Check|Review/);
  });
});

describe("who ended a delivered run", () => {
  const you = (run: Partial<Run>) => {
    const stations = stationsOf({ kind: "ticket", state: "delivered", stage: "deliver", gates_passed: true, ...run } as Run);
    return `${stations.at(-1)?.state}: ${lineWords(stations.slice(-1))}`;
  };
  const merge = (over: object) => ({ state: "refused", delivered_commit: "c", method: "merge", since: "2026-12-13T10:00:00.000Z", ...over }) as unknown as NonNullable<Run["merge"]>;

  it.each([
    ["a person approved", {}, "approved: approved"],
    ["a person approved after a refused merge", { merge: merge({ code: "conflict" }) }, "approved: approved"],
    ["BRT merged it", { delivered_by: "auto", merge: merge({ state: "merged" }) }, "merged: merged automatically"],
    ["a person merged it on the forge", { merge: merge({ code: "not_open", merged_by: "forge" }) }, "merged: merged on the forge"],
    ["nobody knows who merged it", { merge: merge({ code: "not_open", merged_by: "not_known" }) }, "past: delivered"],
    ["BRT merged it and said so late", { merge: merge({ state: "merged" }) }, "past: delivered"],
    ["every repo is merged, some by a person", { workspace: "shop", merge: merge({ state: "partial", repos: [{ repo: "api", state: "merged" }, { repo: "web", state: "not_merged", change_request: "merged", merged_by: "forge" }] }) }, "past: delivered"],
    ["a person approved what BRT merged in part", { workspace: "shop", merge: merge({ state: "partial", repos: [{ repo: "api", state: "merged" }, { repo: "web", state: "not_merged" }] }) }, "approved: approved"],
    ["a prompt run", { kind: "prompt", stage: undefined }, "past: delivered"],
    ["a verify-only run", { mode: "verify" }, "past: delivered"],
  ] as [string, Partial<Run>, string][])("%s", (_name, run, expected) => {
    expect(you(run)).toBe(expected);
  });
});

describe("the place of a run on the line", () => {
  const at = (run: Partial<Run>) => stationNow({ kind: "ticket", state: "running", ...run } as Run);

  it("is the busy station, the one it stopped at or the last one it passed", () => {
    expect(at({ stage: "fix", fix_rounds: 1 })).toEqual({ id: "build", state: "works" });
    expect(at({ state: "failed", stage: "implement" })).toEqual({ id: "build", state: "failed" });
    expect(at({ state: "needs_attention", stage: "gates", gates_passed: false })).toMatchObject({ id: "check", state: "failed" });
    expect(at({ state: "discarded", stage: "review" })).toEqual({ id: "review", state: "past" });
    expect(at({ state: "delivering", stage: "deliver", gates_passed: false })).toMatchObject({ id: "you", state: "works" });
    expect(at({ state: "queued" })).toBeNull();
    expect(at({ kind: "terminal" })).toBeNull();
  });

  it("groups the runs from the person back, keeps their order, and puts terminal sessions last", () => {
    const run = (id: string, over: Partial<Run>) => ({ id, kind: "ticket", state: "running", ...over }) as Run;
    const runs = [run("t", { kind: "terminal" }), run("p", { state: "preparing" }), run("b1", { stage: "implement" }), run("r", { stage: "review" }), run("b2", { stage: "fix" })];
    expect(laneGroups(runs).map((g) => [g.station, g.runs.map((r) => r.id)])).toEqual([
      ["review", ["r"]],
      ["build", ["b1", "b2"]],
      ["prepare", ["p"]],
      [null, ["t"]],
    ]);
  });
});
