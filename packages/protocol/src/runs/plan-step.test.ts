import { describe, expect, it } from "vitest";
import { PLAN_LIMITS, readPlan } from "./plan-step.ts";

const plan = { goal: "g", changes: [{ paths: ["a.ts"], what: "w" }] };
const problem = (value: unknown): string => {
  const read = readPlan(value);
  return "problem" in read ? read.problem : "";
};

describe("readPlan", () => {
  it("takes a plan at the limits, with empty lists", () => {
    const changes = Array.from({ length: PLAN_LIMITS.changes }, () => ({ paths: [], what: "w".repeat(PLAN_LIMITS.text) }));
    expect(readPlan({ goal: "g", changes })).toMatchObject({ plan: { checks: [], not_doing: [], questions: [] } });
  });

  it("refuses what is over a limit, and never cuts it", () => {
    expect(problem({ ...plan, goal: "g".repeat(PLAN_LIMITS.text + 1) })).toMatch(/301 characters/);
    expect(problem({ goal: "g", changes: Array.from({ length: 8 }, () => ({ paths: ["p".repeat(100)], what: "w".repeat(300) })), checks: ["c"] })).toMatch(/in total; at most 3000/);
    for (const [list, entry] of [["changes", { what: "w" }], ["checks", "c"], ["not_doing", "n"], ["questions", { question: "q", suggestion: "s" }]] as const) {
      expect(problem({ ...plan, [list]: Array.from({ length: PLAN_LIMITS[list] + 1 }, () => entry) })).toMatch(new RegExp(`${list} has ${PLAN_LIMITS[list] + 1} entries`));
    }
  });

  it("bounds the paths of a change and needs text that can be seen", () => {
    const paths = (list: string[]) => ({ goal: "g", changes: [{ paths: list, what: "w" }] });
    expect(problem(paths(Array.from({ length: PLAN_LIMITS.paths + 1 }, () => "a")))).toMatch(/paths/);
    expect(problem(paths(Array.from({ length: 500_000 }, () => "")))).not.toBe("");
    for (const nothing of ["", "  ", "\u200B\u2060", "\u3164"]) {
      for (const value of [{ ...plan, goal: nothing }, { goal: "g", changes: [{ what: nothing }] }, paths([nothing]), { ...plan, checks: [nothing] }, { ...plan, not_doing: [nothing] }, { ...plan, questions: [{ question: nothing, suggestion: "s" }] }, { ...plan, questions: [{ question: "q", suggestion: nothing }] }]) {
        expect(problem(value), JSON.stringify(value).slice(0, 80)).not.toBe("");
      }
    }
  });

  it("refuses an empty plan, another shape and a field it would drop", () => {
    expect(problem({ goal: "g" })).toBe("the plan has no change and no question");
    for (const value of [null, "plan", {}, { ...plan, goal: "" }, { ...plan, risks: ["r"] }, { ...plan, changes: [{ what: "w", how: "h" }] }, { ...plan, questions: [{ question: "q" }] }]) {
      expect(problem(value)).toMatch(/does not have the expected shape/);
    }
  });
});
