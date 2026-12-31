import { describe, expect, it } from "vitest";
import { checkScope, fewerPassed, nothingPassed, onlyTooLarge, shrunkSince, uncheckedGates, uncheckedReasons } from "./checked.ts";
import type { GateResult, GateVerdict } from "./pipeline.ts";

const row = (gate_id: string, verdict: GateVerdict["verdict"] = "passed", over: Partial<GateVerdict> = {}): GateVerdict => ({ gate_id, required: true, verdict, new_failures: [], fixed: [], ...over });
const result = (gate_id: string, over: Partial<GateResult> = {}): GateResult => ({ gate_id, round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 1, output_tail: "", ...over });
const size = (verdict: GateVerdict["verdict"]) => row("brt:diff-size", verdict);

describe("how much of a change was checked", () => {
  it.each([
    ["no round", undefined, [], "none"],
    ["only the checks of BRT", { verdicts: [size("passed")] }, [], "none"],
    ["one gate that passed", { verdicts: [row("test"), size("passed")] }, [], "all"],
    ["every gate broken on the base", { verdicts: [row("test", "baseline_broken"), row("lint", "baseline_broken")] }, [], "none"],
    ["one of two broken on the base", { verdicts: [row("test"), row("lint", "baseline_broken")] }, [], "part"],
    ["a gate that is not required", { verdicts: [row("lint", "passed", { required: false })] }, [], "none"],
    ["a broken gate that is not required beside a real one", { verdicts: [row("test"), row("lint", "baseline_broken", { required: false })] }, [], "all"],
    ["a gate that found a failure", { verdicts: [row("test", "failed")] }, [], "all"],
    ["a gate in which every test was skipped", { verdicts: [row("test")], results: [result("test", { tests_total: 3, tests_passed: 0, failing_tests: [] })] }, [], "none"],
    ["old failures beside tests that pass", { verdicts: [row("test")], results: [result("test", { status: "failed", tests_total: 3, tests_passed: 2, failing_tests: ["a"] })] }, [], "all"],
    ["a gate of an older worker that does not count passed tests", { verdicts: [row("test")], results: [result("test", { tests_total: 3, failing_tests: [] })] }, [], "unknown"],
    ["a gate of an older worker without a test report", { verdicts: [row("test")], results: [result("test")] }, [], "all"],
    ["a changed repo whose only gate is not required", { verdicts: [row("test", "passed", { repo: "api" }), row("lint", "passed", { repo: "web", required: false })] }, [], "part"],
    ["a changed repo without a gate", { verdicts: [row("test", "passed", { repo: "api" })] }, ["api", "web"], "part"],
    ["every changed repo with a gate", { verdicts: [row("test", "passed", { repo: "api" }), row("test", "passed", { repo: "web" })] }, ["api", "web"], "all"],
  ] as const)("%s", (_name, round, repos, scope) => {
    expect(checkScope(round as Parameters<typeof checkScope>[0], repos)).toBe(scope);
  });

  it("names the gates that said nothing", () => {
    expect(uncheckedGates({ verdicts: [row("test"), row("lint", "baseline_broken"), size("passed")] }).map((v) => v.gate_id)).toEqual(["lint"]);
  });

  it("says for each gate why it checked nothing", () => {
    const verdicts = [row("test"), row("e2e"), row("lint", "baseline_broken")];
    const results = [result("test"), result("e2e", { tests_total: 10, tests_passed: 0, failing_tests: [] }), result("lint", { status: "failed" })];
    const baseline = [result("e2e", { round: 0, tests_total: 10, tests_passed: 10 }), result("lint", { round: 0, status: "failed" })];
    expect(uncheckedReasons({ verdicts, results }, baseline)).toEqual([
      { broken: false, text: "e2e skipped every test, and 10 passed before the change" },
      { broken: true, text: "lint failed before the change too" },
    ]);
    expect(uncheckedReasons({ verdicts: [row("lint", "passed", { required: false })] })).toEqual([{ broken: false, text: "no gate that ran is required" }]);
  });

  it.each([
    ["9 of 10 newly skipped", 10, 1, "clear"],
    ["one flaky skip in a small suite", 5, 4, null],
    ["one flaky skip of two tests", 2, 1, null],
    ["2 of 10", 10, 8, "seen"],
    ["exactly a tenth", 20, 18, null],
    ["more than a tenth", 20, 17, "seen"],
    ["10 of 1,000", 1000, 990, null],
    ["11 of 1,000", 1000, 989, "seen"],
    ["exactly half", 10, 5, "seen"],
    ["less than half", 10, 4, "clear"],
    ["more tests than before", 10, 12, null],
    ["renamed tests", 10, 10, null],
    ["none at all, which another rule names", 10, 0, null],
    ["an older worker now", 10, undefined, null],
    ["an older worker on the base commit", undefined, 1, null],
  ])("fewer passed tests: %s", (_name, before, now, expected) => {
    const count = (n: number | undefined) => ({ tests_total: 1000, ...(n === undefined ? {} : { tests_passed: n }) });
    const [found] = fewerPassed({ verdicts: [row("t")], results: [result("t", count(now))] }, [result("t", { round: 0, ...count(before) })]);
    expect(found === undefined ? null : found.clear ? "clear" : "seen").toBe(expected);
  });

  it("names fewer passed tests with both numbers, per repo, and only for a required gate that did not fail", () => {
    const now = [result("t", { repo: "api", tests_total: 2, tests_passed: 1 }), result("t", { repo: "web", tests_total: 10, tests_passed: 1 })];
    const base = [result("t", { repo: "api", round: 0, tests_total: 11, tests_passed: 10, status: "failed" }), result("t", { repo: "web", round: 0, tests_total: 10, tests_passed: 10 })];
    const texts = (over: Partial<GateVerdict>, verdict?: GateVerdict["verdict"]) => fewerPassed({ verdicts: ["api", "web"].map((repo) => row("t", verdict, { repo, ...over })), results: now }, base).map((f) => f.text);
    expect(texts({})).toEqual(["api/t 1 of 2, before 10 of 11", "web/t 1 of 10, before 10 of 10"]);
    expect(texts({ required: false })).toEqual([]);
    expect(texts({}, "failed")).toEqual([]);
  });

  it("reads a result of an older runner, which has no count of passed tests", () => {
    expect(nothingPassed(result("t", { status: "failed", tests_total: 2, failing_tests: ["a", "b"] }))).toBe(true);
    expect(nothingPassed(result("t", { status: "failed", tests_total: 2, failing_tests: ["a"] }))).toBe(false);
    expect(nothingPassed(result("t", { status: "failed" }))).toBe(false);
  });

  it("knows a change that failed only because of its size, and one that got smaller", () => {
    expect(onlyTooLarge({ verdicts: [row("test"), size("failed")] })).toBe(true);
    expect(onlyTooLarge({ verdicts: [row("test", "failed"), size("failed")] })).toBe(false);
    const rounds = [{ round: 1, results: [], verdicts: [size("failed")] }, { round: 2, results: [], verdicts: [size("passed")] }];
    expect(shrunkSince(rounds, rounds[1])).toBe(1);
    expect(shrunkSince(rounds.slice(0, 1), rounds[0])).toBeUndefined();
  });
});
