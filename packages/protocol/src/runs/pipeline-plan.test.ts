import { describe, expect, it } from "vitest";
import { Finding, PLAN_CHANGE_LIMITS, PLAN_CHANGE_UNREAD, SessionReport } from "./pipeline.ts";

const report = (plan_changes: unknown) => SessionReport.parse({ summary: "s", plan_changes }).plan_changes;

describe("what an agent says about the plan", () => {
  it("keeps the entries it can read and says that one could not be read", () => {
    expect(report("I left the README.")).toEqual(["I left the README."]);
    expect(report(["a", null, { point: "b" }, "c"])).toEqual(["a", PLAN_CHANGE_UNREAD, PLAN_CHANGE_UNREAD, "c"]);
    expect(report({ point: "b" })).toEqual([PLAN_CHANGE_UNREAD]);
    expect(report(undefined)).toBeUndefined();
    expect(report(null)).toBeUndefined();
  });

  it("limits the number and the length, redacts, and reads its own result again as it is", () => {
    const long = report(["x ".repeat(2000), `token ghp_${"a1".repeat(18)}`, ...Array.from({ length: 50 }, (_, i) => `n${i}`)]) ?? [];
    expect(long).toHaveLength(PLAN_CHANGE_LIMITS.entries);
    expect(long[0]?.length).toBeLessThanOrEqual(PLAN_CHANGE_LIMITS.chars);
    expect(long[1]).toBe("token [redacted]");
    expect(long.at(-1)).toContain("more entries are not shown");
    expect(report(long)).toEqual(long);
  });

  it("reads a mark of the reviewer written as a text, and keeps that it could not", () => {
    const mark = (plan_difference: unknown) => Finding.parse({ severity: "minor", title: "t", plan_difference }).plan_difference;
    expect([mark(true), mark("true"), mark("False"), mark(undefined), mark(null)]).toEqual([true, true, false, undefined, undefined]);
    expect([mark("yes, partly"), mark(1)]).toEqual(["unread", "unread"]);
  });
});
