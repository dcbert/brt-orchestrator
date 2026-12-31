import type { EvidencePack, EvidenceRepo, GateRound } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { approveRequest, changeSummary, emptyChange, findingGroups, hasDelivery, ignoredNote, noChangeText, noDiffText, reposOfRounds, roundOfRepo } from "./evidence.ts";

const diff = (added: number, truncated = false) => ({ files: [{ path: "a.ts", status: "modified" as const, added, removed: 1, binary: false }], added, removed: 1, patch: "", truncated });
const repo = (name: string, over: Partial<EvidenceRepo> = {}): EvidenceRepo => ({ repo: name, gates_configured: true, changed_during_gates: [], tree: `t-${name}`, diff: diff(2), ...over });
const round: GateRound = {
  round: 1,
  results: [
    { repo: "web", gate_id: "tests", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 1, output_tail: "" },
    { repo: "api", gate_id: "tests", round: 1, required: true, status: "failed", exit_code: 1, duration_ms: 1, output_tail: "" },
  ],
  verdicts: [
    { repo: "api", gate_id: "tests", required: true, verdict: "failed", new_failures: [], fixed: [] },
    { gate_id: "brt:diff-size", required: true, verdict: "passed", new_failures: [], fixed: [] },
  ],
};
const pack = (over: Partial<EvidencePack> = {}): EvidencePack => ({
  run_id: "r1",
  gates_configured: true,
  rounds: [round],
  latest: round,
  gates_passed: false,
  changed_during_gates: [],
  fix_rounds: 0,
  report_problems: [],
  report_problem_details: [],
  policy_denials: [],
  workspace: "work",
  repos: [repo("api"), repo("web", { diff: diff(3, true) })],
  trees: [
    { repo: "api", tree: "t-api" },
    { repo: "web", tree: "t-web" },
  ],
  ...over,
});

describe("the evidence of a workspace run", () => {
  it("approves with the tree of every repo, and a single-repo run with its one tree", () => {
    expect(approveRequest(pack(), false)).toEqual({ decision: "approve", trees: [{ repo: "api", tree: "t-api" }, { repo: "web", tree: "t-web" }] });
    expect(approveRequest(pack(), true)).toMatchObject({ override: true });
    const single = pack({ workspace: undefined, repos: undefined, trees: undefined, tree: "abc" });
    expect(approveRequest(single, false)).toEqual({ decision: "approve", tree: "abc" });
    const disputed = { ...single, blockers_sent_to_fix: [true, false, undefined].map((same_tree, i) => ({ fix: i + 1, review: i + 1, blockers: [], later_reviews: [], ...(same_tree === undefined ? {} : { same_tree }) })) };
    // Without a question the request claims no confirmation, so the server refuses it.
    expect(approveRequest(disputed, false)).toEqual({ decision: "approve", tree: "abc" });
    expect(approveRequest(disputed, false, true)).toEqual({ decision: "approve", tree: "abc", confirmed_disputes: [1, 2, 3] });
    expect(hasDelivery(single)).toBe(true);
    expect(hasDelivery(pack({ trees: [] }))).toBe(false);
    const emptySingle = { ...single, diff: { files: [], added: 0, removed: 0, patch: "", truncated: false } };
    expect(emptyChange(emptySingle)).toBe(true);
    expect(hasDelivery(emptySingle)).toBe(false);
    expect(emptyChange(pack({ repos: [], trees: [] }))).toBe(true);
    expect(emptyChange(pack())).toBe(false);
  });

  it("splits a round by repo and keeps the checks about the whole run apart", () => {
    expect(roundOfRepo(round, "api")?.results.map((r) => r.repo)).toEqual(["api"]);
    expect(roundOfRepo(round, "api")?.verdicts?.map((v) => v.gate_id)).toEqual(["tests"]);
    expect(roundOfRepo(round, undefined)?.verdicts?.map((v) => v.gate_id)).toEqual(["brt:diff-size"]);
    expect(reposOfRounds(pack(), [round])).toEqual(["api", "web"]);
    expect(reposOfRounds(pack({ repos: [repo("web")] }), [round])).toEqual(["web", "api"]);
  });

  it("groups findings by repo, and puts a finding without a known repo under the whole run", () => {
    const groups = findingGroups(
      pack({
        review: {
          summary: "",
          findings: [
            { severity: "major", title: "a", detail: "", repo: "web" },
            { severity: "minor", title: "b", detail: "" },
            { severity: "note", title: "c", detail: "", repo: "nope" },
            { severity: "blocker", title: "d", detail: "", repo: "api" },
          ],
        },
      }),
    );
    expect(groups.map((g) => [g.repo, g.findings.map((f) => f.title)])).toEqual([
      ["api", ["d"]],
      ["web", ["a"]],
      [undefined, ["b", "c"]],
    ]);
  });

  it("sums the change of all repos and says why a repo or the run has no diff", () => {
    expect(changeSummary(pack())).toEqual({ files: 2, added: 5, removed: 2, truncated: true, repos: 2 });
    expect(changeSummary(pack({ repos: [], latest: undefined }))).toBeUndefined();
    expect(changeSummary(pack({ repos: [] }))).toEqual({ files: 0, added: 0, removed: 0, truncated: false, repos: 0 });
    expect(noChangeText(pack({ repos: [] }))).toBe("No repo differs from its base commit in gate round 1.");
    expect(noChangeText(pack({ latest: undefined }))).toBe("No change was captured yet.");
    expect(noChangeText(pack({ workspace: undefined }))).toBe("No change was captured yet.");
    expect(noDiffText(repo("api", { capture_error: "a nested git repository", diff: undefined }))).toBe("The change of this repo could not be captured: a nested git repository");
  });

  it("names the paths that new ignore rules hide in a repo, each quoted", () => {
    expect(ignoredNote(repo("api"))).toBeUndefined();
    expect(ignoredNote(repo("api", { ignored: ["hid/a, b", "hid/.gitignore"], ignored_incomplete: true }))).toBe(
      'This diff does not show these files, because an ignore rule that is new since the base commit hides them. The gates see them: "hid/a, b", "hid/.gitignore", and more.',
    );
    expect(ignoredNote(repo("api", { ignored_incomplete: true }))).toMatch(/^The runner could not check all ignored paths/);
  });
});
