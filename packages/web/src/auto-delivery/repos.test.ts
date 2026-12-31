import { RUN_REPO_MERGE_STATES, type Run, type RunChangeRequest, type RunMerge, type RunRepoMerge, type RunRevert } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { autoCounts, filterRuns, NO_FILTER } from "../fleet/filters.ts";
import { run } from "../testing/fixtures.ts";
import { mergeHistory, mergeMarks } from "./merge.ts";
import { isMixed, repoStates } from "./repos.ts";

type End = Partial<RunRepoMerge> & { forge?: "open" | "merged" | "closed" | undefined; into?: string | null; revert?: RunRevert };
const since = "2026-12-13T12:00:00.000Z";
const NAMES = ["api", "web", "docs"];

const pick = ({ state = "merged", code, change_request, merged_by, other_change, other_base, earlier, pr_url }: End): Pick<RunRepoMerge, "state" | "code" | "change_request" | "merged_by" | "other_change" | "other_base" | "earlier" | "pr_url"> => ({ state, ...(earlier === undefined ? {} : { earlier }), ...(pr_url === undefined ? {} : { pr_url }), ...(other_base === undefined ? {} : { other_base }), ...(merged_by === undefined ? {} : { merged_by }), ...(other_change === undefined ? {} : { other_change }), ...(code === undefined ? {} : { code }), ...(change_request === undefined ? {} : { change_request }) });

const half = (state: RunMerge["state"], ends: End[], over: Partial<Run> = {}): Run => {
  const merges = ends.map((end, i): RunRepoMerge => ({ repo: NAMES[i] as string, delivered_commit: "c".repeat(40), method: "merge", ...pick(end) }));
  const change_requests = ends.map(({ forge, into, revert }, i): RunChangeRequest => ({ repo: NAMES[i] as string, project: `o/${NAMES[i]}`, url: `https://github.com/o/${NAMES[i]}/pull/7`, merge: merges[i], ...(forge === undefined ? {} : { state: forge }), ...(forge === undefined || into === null ? {} : into === undefined ? { on_base: true as const } : { other_base: into }), ...(revert === undefined ? {} : { revert }) }));
  return run({ kind: "ticket", workspace: "work", state: "needs_attention", merge: { state, delivered_commit: "", method: "merge", since, repos: merges }, change_requests, ...over });
};
const merged: End = { state: "merged" };
const NEXT: End = { code: "merged_other_base", other_base: "next" };
const EARLIER: End = { earlier: true, pr_url: "https://github.com/o/api/pull/3" };
const untried: End = { state: "not_tried", code: "other_repo", forge: "open" };
const reverted: RunRevert = { state: "merged", merged_by: "brt", attempt: 1, requested_at: since, requested_by: { login: "0123abcd" }, merge_commit: "c".repeat(40), branch: "chore/GH-1-revert-ccccccc" };

describe("the merge of a workspace run in words", () => {
  it.each<[string, Run, string | null, string[], string[]]>([
    ["all repos merged", half("merged", [merged, merged, merged], { state: "delivered", delivered_by: "auto" }), null, ["yes", "yes", "yes"], ["Delivered automatically"]],
    ["a refusal after a merge", half("partial", [merged, { state: "not_merged", code: "base_moved", forge: "open" }, untried]), "BRT merged api. Not merged: web and docs.", ["yes", "no", "no"], ["BRT merged 1 of 3 repos"]],
    ["a lost answer after a merge", half("partial", [merged, { state: "not_known" }, untried]), "BRT merged api. Not known whether merged: web. Not merged: docs.", ["yes", "unknown", "no"], ["BRT merged 1 of 3 repos"]],
    ["the lost one was open when the forge was read", half("partial", [merged, { state: "not_known", forge: "open" }, untried]), "BRT merged api. Not merged: web and docs.", ["yes", "no", "no"], ["BRT merged 1 of 3 repos"]],
    ["the lost one is merged on the forge", half("partial", [merged, { state: "not_known", forge: "merged" }, untried]), "BRT merged api. Merged on the forge, not known by whom: web. Not merged: docs.", ["yes", "yes", "no"], ["BRT merged 1 of 3 repos"]],
    ["one was merged by nobody knows whom", half("partial", [merged, { state: "not_merged", code: "not_open", change_request: "merged", merged_by: "not_known" }, untried]), "BRT merged api. Merged on the forge, not known by whom: web. Not merged: docs.", ["yes", "yes", "no"], ["BRT merged 1 of 3 repos"]],
    ["one was merged at another commit", half("partial", [merged, { state: "not_merged", code: "not_open", change_request: "merged", merged_by: "forge", other_change: true }, untried]), "BRT merged api. Not known whether merged: web. Not merged: docs.", ["yes", "unknown", "no"], ["BRT merged 1 of 3 repos"]],
    ["a person merged one on the forge", half("partial", [merged, { state: "not_merged", code: "not_open", change_request: "merged" }, untried]), "BRT merged api. Merged on the forge, not by BRT: web. Not merged: docs.", ["yes", "yes", "no"], ["BRT merged 1 of 3 repos"]],
    ["a person merged the rest afterwards", half("partial", [merged, { state: "not_merged", code: "base_moved", forge: "merged" }, { ...untried, forge: "merged" }]), "BRT merged api. Merged on the forge, not by BRT: web and docs.", ["yes", "yes", "yes"], ["BRT merged 1 of 3 repos"]],
    ["a person merged the rest, and the runner did not say where", half("partial", [merged, { state: "not_merged", code: "base_moved", forge: "merged", into: null }, { state: "not_known", forge: "merged", into: null }]), "BRT merged api. Merged on the forge, not by BRT: web. Merged on the forge, not known by whom: docs. Check the default branch on the forge.", ["yes", "unknown", "unknown"], ["BRT merged 1 of 3 repos"]],
    ["a person merged the rest into another branch", half("partial", [merged, { state: "not_merged", code: "base_moved", forge: "merged", into: "next" }, { state: "not_known", forge: "merged", into: "next" }]), "BRT merged api. Merged into another branch, not the base branch that the run started from: web (into “\u2068next\u2069”) and docs (into “\u2068next\u2069”).", ["yes", "no", "no"], ["BRT merged 1 of 3 repos"]],
    ["one merged not as expected", half("partial", [{ ...merged, code: "merged_other_base" }, untried]), "BRT merged, but not as expected, and it is not known whether it is on the default branch: api. Not merged: web. Check the default branch on the forge.", ["unknown", "no"], ["BRT merged 1 of 2 repos"]],
    ["one merged and not read again", half("partial", [{ ...merged, code: "merged_unverified" }, untried]), "BRT merged, but not as expected, and it is not known whether it is on the default branch: api. Not merged: web. Check the default branch on the forge.", ["unknown", "no"], ["BRT merged 1 of 2 repos"]],
    ["one merged into another branch", half("partial", [merged, { ...merged, ...NEXT }, untried]), "BRT merged api. Merged into another branch, not the base branch that the run started from: web (into “\u2068next\u2069”). Not merged: docs.", ["yes", "no", "no"], ["BRT merged 2 of 3 repos, 1 into another branch"]],
    ["the only merge went into another branch", half("partial", [{ ...merged, ...NEXT, forge: "merged" }, untried]), "Merged into another branch, not the base branch that the run started from: api (into “\u2068next\u2069”). Not merged: web.", ["no", "no"], ["BRT merged 1 of 2 repos, 1 into another branch"]],
    ["a person merged one into another branch", half("refused", [{ state: "not_merged", code: "not_open", change_request: "merged", merged_by: "forge", other_change: true, other_base: "next", forge: "merged" }, untried]), "Merged into another branch, not the base branch that the run started from: api (into “\u2068next\u2069”). Not merged: web.", ["no", "no"], ["Merge refused"]],
    ["the merged one was taken back", half("partial", [{ ...merged, revert: reverted }, untried]), "BRT merged api. Not merged: web.", ["reverted", "no"], ["BRT merged 1 of 2 repos", "api: Reverted"]],
    ["a newer change in a new change request", half("partial", [{ ...merged, ...EARLIER, forge: "open" }, untried], { state: "delivered" }), "BRT merged only an earlier change: api. Not merged: web.", ["no", "no"], ["BRT merged 0 of 2 repos, and an earlier change of 1"]],
    ["the newer change merged on the forge", half("partial", [{ ...merged, ...EARLIER, forge: "merged" }, merged], { state: "delivered" }), "BRT merged web. BRT merged only an earlier change: api.", ["yes", "yes"], ["BRT merged 1 of 2 repos, and an earlier change of 1"]],
    ["an earlier change that may be merged", half("unknown", [{ state: "not_known", ...EARLIER, forge: "open" }, untried], { state: "delivered" }), "An earlier change may be merged: api. Not merged: web.", ["no", "no"], []],
    ["nothing merged", half("refused", [untried, { state: "not_merged", code: "checks_failed", forge: "open" }]), "BRT merged nothing. Check each pull request on the forge.", ["no", "no"], ["Merge refused"]],
    ["no answer at all", half("unknown", [{ state: "not_known" }, { state: "not_known" }]), "Not known whether merged: api and web.", ["unknown", "unknown"], ["May be merged"]],
    ["new work after a half merge", half("partial", [merged, untried], { state: "running" }), "BRT merged api. Not merged: web.", ["yes", "no"], ["BRT merged 1 of 2 repos"]],
  ])("%s", (_name, r, text, live, marks) => {
    expect(mergeHistory(r)?.text ?? null).toBe(text);
    expect(repoStates(r).map((s) => s.live)).toEqual(live);
    expect(mergeMarks(r).map((m) => m.label)).toEqual(marks);
    if (r.merge !== undefined && text !== null) {
      const { merge, ...rest } = r;
      expect(mergeHistory({ ...rest, earlier_merge: merge } as Run)?.landed).toBe(mergeHistory(r)?.landed);
    }
  });

  it("says what became of the newer change of a repo, and never that its change request is the merged one", () => {
    const first = (end: End) => repoStates(half("partial", [{ ...merged, ...EARLIER, ...end }, untried]))[0];
    expect(first({ forge: "open" })).toMatchObject({ label: "Newer change not merged", live: "no", why: "BRT merged an earlier change of this repo into the default branch.", next: expect.stringContaining("Merge the pull request of the newer change") });
    expect(first({ forge: "closed" })?.next).toBe("The pull request of the newer change was closed without a merge.");
    expect(first({ forge: "merged" })).toMatchObject({ label: "Merged on the forge", live: "yes" });
    expect(first({ forge: "merged", into: null })).toMatchObject({ label: "Merged on the forge", live: "unknown", next: expect.stringContaining("not known into which branch") });
    expect(first({ forge: "merged", into: "next" })).toMatchObject({ label: "Merged into another branch", live: "no", into: "next" });
    // The link of the run is still the one of the merge.
    expect(first({ forge: "merged", pr_url: "https://github.com/o/api/pull/7" })).toMatchObject({ label: "Newer change not delivered", live: "no" });
    expect(first({ ...NEXT, forge: "open" })?.why).toContain("not the base branch that the run started from");
    expect(first({ code: "merged_unverified", forge: "open" })?.why).toContain("not as expected");
    expect(first({ revert: reverted, forge: "open" })?.why).toContain("a revert took it back");
    expect(first({ state: "not_merged", code: "not_open", change_request: "merged", merged_by: "forge", forge: "open" })?.why).toContain("not by BRT");
    expect(first({ state: "not_known", forge: "open" })?.why).toContain("may be merged");
  });

  it("never says that a repo is merged without the word of the runner or of the forge, over every mix", () => {
    for (const state of RUN_REPO_MERGE_STATES)
      for (const forge of [undefined, "open", "merged", "closed"] as const)
        for (const other of [merged, untried]) {
          const [first] = repoStates(half("partial", [{ state, forge }, other]));
          expect(first?.live === "yes", `${state} ${forge}`).toBe(state === "merged" || (forge === "merged" && state !== "waiting"));
          expect(first?.by === "brt", `${state} ${forge}`).toBe(state === "merged");
          if (state === "not_known" && forge === undefined) expect(first?.live).toBe("unknown");
        }
  });

  it("is mixed only while some repo may be live and another is not", () => {
    expect(isMixed(repoStates(half("partial", [merged, untried])))).toBe(true);
    expect(isMixed(repoStates(half("unknown", [{ state: "not_known" }])))).toBe(true);
    expect(isMixed(repoStates(half("merged", [merged, merged])))).toBe(false);
    expect(isMixed(repoStates(half("refused", [untried, untried])))).toBe(false);
    expect(isMixed(repoStates(half("partial", [{ ...merged, ...NEXT }, untried])))).toBe(true);
    expect(isMixed(repoStates(half("merged", [{ ...merged, ...NEXT }, { ...merged, ...NEXT }])))).toBe(true);
    expect(isMixed(repoStates(half("partial", [{ ...merged, revert: reverted }, untried])))).toBe(false);
  });

  it("the filter of the automatic deliveries has a half-merged run until a person looked", () => {
    const list = [half("partial", [merged, untried], { id: "half" }), half("refused", [untried, untried], { id: "none" })];
    expect(filterRuns(list, { ...NO_FILTER, auto: "open" }).map((r) => r.id)).toEqual(["half"]);
    expect(autoCounts(list, { repo: null, machine: null })).toEqual({ all: 1, open: 1 });
  });
});
