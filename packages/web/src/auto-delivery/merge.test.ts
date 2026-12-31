import type { Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { run } from "../testing/fixtures.ts";
import { baseMergeText, deliveryStoppedText, mergeHistory, mergeMarks } from "./merge.ts";

const merge = (over: Partial<NonNullable<Run["merge"]>>): NonNullable<Run["merge"]> => ({ state: "waiting", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z", ...over });
const REVERTED: NonNullable<Run["revert"]> = { state: "merged", merged_by: "brt", attempt: 1, requested_at: "2026-12-13T12:00:00.000Z", requested_by: { login: "0123abcd" }, merge_commit: "e".repeat(40), branch: "chore/GH-1-revert-eeeeeee" };
const labels = (over: Partial<Run>) => mergeMarks(run({ kind: "ticket", state: "delivered", ...over })).map((m) => m.label);

describe("the marks of the automatic merge step", () => {
  it.each<[string, Partial<Run>, string[]]>([
    ["a run a person approved", {}, []],
    ["an automatic delivery", { delivered_by: "auto", merge: merge({ state: "merged" }) }, ["Delivered automatically"]],
    ["a delivery in progress", { state: "delivering", automatic_delivery: true }, ["Automatic delivery"]],
    ["a run that waits for its merge", { state: "merging", automatic_delivery: true, merge: merge({}) }, ["Waits for the forge"]],
    ["a run that waits for another merge of its repo", { state: "merging", automatic_delivery: true, merge: merge({ waits_for: "r0" }) }, ["Waits for another merge"]],
    ["a merge that was not as expected", { state: "needs_attention", merge: merge({ state: "merged", code: "merged_other_base" }) }, ["Merged, not as expected"]],
    ["a merge that became known after a stop", { state: "discarded", merge: merge({ state: "merged" }) }, ["Merged by BRT"]],
    ["the same in several repos", { state: "discarded", workspace: "shop", merge: merge({ state: "merged" }) }, ["Merged by BRT"]],
    ["a new change request after such a merge", { earlier_merge: merge({ state: "merged", commit: "e".repeat(40) }), pr_state: "open" }, ["Earlier change merged"]],
    ["the same, with the earlier change reverted", { earlier_merge: merge({ state: "merged", commit: "e".repeat(40) }), pr_state: "open", revert: REVERTED }, ["Earlier change reverted", "Earlier change merged"]],
    ["a merge into another branch", { state: "needs_attention", merge: merge({ state: "merged", code: "merged_other_base", other_base: "next" }) }, ["Merged into another branch"]],
    ["new work after a merge into another branch", { state: "running", earlier_merge: merge({ state: "merged", code: "merged_other_base", other_base: "next" }) }, ["Earlier change merged into another branch"]],
    ["a merge nobody knows about", { merge: merge({ state: "unknown" }) }, ["May be merged"]],
    ["the same, merged on the forge since", { merge: merge({ state: "unknown" }), pr_state: "merged" }, []],
    ["the same, still open at the last read", { merge: merge({ state: "unknown" }), pr_state: "open" }, []],
    ["the same, closed on the forge", { merge: merge({ state: "unknown" }), pr_state: "closed" }, []],
    ["an automatic delivery after an earlier merge", { delivered_by: "auto", merge: merge({ state: "merged" }), earlier_merge: merge({ state: "merged", code: "merged_other_base" }) }, ["Delivered automatically", "Earlier change merged"]],
    ["an automatic delivery after an earlier unknown merge", { delivered_by: "auto", merge: merge({ state: "merged" }), earlier_merge: merge({ state: "unknown" }) }, ["Delivered automatically", "Earlier change may be merged"]],
    ["a refused merge", { merge: merge({ state: "refused" }), pr_state: "open" }, ["Merge refused"]],
    ["a refused merge that a person made on the forge", { merge: merge({ state: "refused" }), pr_state: "merged" }, []],
    ["a base merge at work", { state: "running", merge: merge({ state: "refused", code: "base_moved" }), base_merge: { count: 0, now: "merging" } }, ["Base moved: taking it in"]],
    ["the checks after a base merge", { state: "running", merge: merge({ state: "refused", code: "base_moved" }), base_merge: { count: 1, now: "checking" } }, ["Base moved: checking again"]],
    ["new work after a merge", { earlier_merge: merge({ state: "merged" }) }, ["Earlier change merged"]],
    ["new work after an unknown merge, then a refusal", { earlier_merge: merge({ state: "unknown" }), merge: merge({ state: "refused" }) }, ["Merge refused", "Earlier change may be merged"]],
  ])("%s", (_name, over, expected) => {
    expect(labels(over)).toEqual(expected);
  });

  it("says where the base went, and nothing without a finished base merge", () => {
    expect(baseMergeText(run({}))).toBeNull();
    expect(baseMergeText(run({ base_merge: { count: 0, now: "merging" } }))).toBeNull();
    expect(baseMergeText(run({ base_merge: { count: 1 } }))).toBe("The base branch moved during the delivery: BRT merged the new base into the run branch 1 time.");
    expect(baseMergeText(run({ delivered_by: "auto", base_merge: { count: 1 } }))).toMatch(/1 time\. The gates, the review and the decision ran again after that\.$/);
    expect(baseMergeText(run({ state: "needs_attention", base_merge: { count: 1, unchecked: true } }))).toMatch(/1 time\. No check ran on the result yet\.$/);
    expect(baseMergeText(run({ base_merge: { count: 2 } }))).toContain("2 times");
  });

  it("says which commit was delivered when the runner stopped a second delivery", () => {
    const commit = "3ae0713104eeab913f6467de88551d6e4e55eedf";
    expect(deliveryStoppedText(run({}))).toBeNull();
    expect(deliveryStoppedText(run({ base_merge: { count: 1 }, delivery_stopped: { commit, merged: true } }))).toBe("The pull request has the commit 3ae0713, which BRT delivered before, and that commit is merged. The commit with the new base was not pushed, and is not part of what was delivered.");
    expect(deliveryStoppedText(run({ delivery_stopped: { commit, pushed: true } }))).toBe("The pull request has the commit 3ae0713, which BRT delivered before. The new commit is on the run branch only, and is not part of what was delivered.");
  });

  it("never credits BRT or a person with a merge it does not know", () => {
    const text = (over: Partial<Run>) => mergeHistory(run({ kind: "ticket", state: "delivered", ...over }))?.text;
    expect(text({ merge: merge({ state: "refused" }), pr_state: "merged" })).toBe("BRT did not merge this change. The pull request was merged on the forge.");
    expect(text({ merge: merge({ state: "refused", merged_by: "forge" }), pr_state: "merged" })).toBe("BRT did not merge this change. The pull request was merged on the forge.");
    expect(text({ merge: merge({ state: "refused", merged_by: "not_known" }) })).toBe("The pull request is merged on the forge. It is not known whether BRT or a person merged it.");
    expect(text({ merge: merge({ state: "refused" }), pr_state: "closed" })).toBe("BRT merged nothing. The pull request was closed on the forge without a merge.");
    expect(text({ merge: merge({ state: "unknown" }), pr_state: "merged" })).toContain("does not know whether that merged it or a person did");
    expect(text({ merge: merge({ state: "unknown" }), pr_state: "closed" })).toBe("The pull request was closed on the forge without a merge. BRT asked for an automatic merge and got no clear answer.");
    expect(text({ merge: merge({ state: "unknown" }), pr_state: "open" })).toBe("The pull request was open, and not merged, when the forge was last read. BRT asked for an automatic merge and got no clear answer.");
    expect(mergeHistory(run({ kind: "ticket", state: "delivered", merge: merge({ state: "unknown" }), pr_state: "open" }))?.landed).toBe(false);
  });
});

describe("where the merge of a run on one repo went", () => {
  const text = (over: Partial<Run>) => mergeHistory(run({ kind: "ticket", state: "needs_attention", ...over }))?.text.replace(/[\u2068\u2069]/g, "");
  const odd = { state: "merged", code: "merged_other_base" } as const;

  it("names the other branch, and says not known without a name", () => {
    expect(text({ merge: merge({ ...odd, other_base: "next" }) })).toBe("BRT merged this change automatically into “next”, not the base branch that the run started from. Look at that branch on the forge.");
    expect(text({ earlier_merge: merge({ ...odd, other_base: "next" }) })).toBe("An earlier change of this run was merged automatically into “next”, not the base branch that the run started from. Look at that branch on the forge.");
    for (const code of ["merged_other_base", "merged_unverified"]) {
      expect(text({ merge: merge({ state: "merged", code }) })).toContain("It is not known whether it is on the default branch.");
      expect(text({ earlier_merge: merge({ state: "merged", code }) })).toContain("It is not known whether it is on the default branch.");
    }
  });

  it("names it when a person or nobody knows who merged it there", () => {
    for (const merged_by of ["forge", "not_known"] as const) expect(text({ pr_state: "merged", merge: merge({ state: "refused", code: "not_open", merged_by, other_base: "next" }) })).toContain("It was merged into “next”, not the base branch that the run started from.");
  });
});
