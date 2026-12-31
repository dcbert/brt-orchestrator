import type { EvidencePack } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { checkItems, findingTarget } from "./checkItems.ts";

const pack = (over: Partial<EvidencePack> = {}): EvidencePack => ({
  run_id: "r1",
  gates_configured: true,
  rounds: [],
  gates_passed: true,
  changed_during_gates: [],
  fix_rounds: 0,
  report_problems: [],
  report_problem_details: [],
  policy_denials: [],
  diff: { files: [{ path: "src/cli.py", status: "modified", added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: "", truncated: false },
  review: { summary: "", findings: [] },
  ...over,
});

describe("checkItems", () => {
  it("is empty for a clean pack", () => {
    expect(checkItems(pack())).toEqual([]);
  });

  it("lists blocker and major findings by name, not minor ones, blockers first", () => {
    const items = checkItems(
      pack({
        review: {
          summary: "",
          findings: [
            { severity: "minor", title: "Typo", detail: "" },
            { severity: "major", title: "Flags can be combined", detail: "", file: "src/cli.py", line: 47 },
            { severity: "blocker", title: "Deletes data", detail: "" },
          ],
        },
      }),
    );
    expect(items.map((i) => [i.tone, i.text])).toEqual([
      ["failed", "Blocker finding: Deletes data"],
      ["attention", "Major finding: Flags can be combined (src/cli.py:47)"],
    ]);
    expect(items[1]?.target).toBe("patch-file-0-L47");
  });

  it("does not call a gate broken on the base commit when it could not run there", () => {
    const items = checkItems(
      pack({
        baseline: { round: 0, results: [{ gate_id: "lint", round: 0, required: true, status: "error", exit_code: null, duration_ms: 0, output_tail: "" }] },
        latest: { round: 1, results: [], verdicts: [{ gate_id: "lint", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] }], passed: true },
      }),
    );
    expect(items.map((i) => i.text)).toEqual(["Nothing shows that the failure is old, because a gate could not run on the base commit: lint."]);
  });

  it("names open decisions, missing gates, gates broken on base, files changed during gates, a local base and a remote branch", () => {
    const items = checkItems(
      pack({
        gates_configured: false,
        report: { summary: "s", open_decisions: ["Used a comma."] },
        baseline: { round: 0, results: [{ gate_id: "typecheck", round: 0, required: true, status: "failed", exit_code: 1, duration_ms: 1, output_tail: "" }] },
        latest: { round: 1, results: [], verdicts: [{ gate_id: "typecheck", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] }], passed: true },
        changed_during_gates: [".coverage"],
        unfetched_bases: [{ base_ref: "origin/main", base_sha: "abc" }],
        remote_branches: [{ found: true, fast_forward: false }],
      }),
    );
    expect(items.map((i) => i.kind)).toEqual(["decision", "no_gates", "broken_on_base", "changed_during_gates", "unfetched_base", "remote_branch"]);
    expect(items.map((i) => i.text)).toEqual([
      "Decided without you: Used a comma.",
      "No gates are configured: no test, lint or build checked this change.",
      "Failed before the change too, so not a check of this change: typecheck.",
      "Changed while the gates ran, and not delivered: .coverage.",
      "Started from the local copy: origin/main could not be fetched.",
      "The branch already existed on the remote. It holds other commits, so the push will be refused.",
    ]);
    expect(items.at(-1)?.tone).toBe("failed");
  });

  it("says when a change has no review", () => {
    expect(checkItems(pack({ review: undefined })).map((i) => i.kind)).toEqual(["no_review"]);
  });
});

describe("findingTarget", () => {
  const f = { severity: "major" as const, title: "t", detail: "", file: "src/cli.py", line: 9 };

  it("points to the line when the change shows it, else to the file, and to nothing for a file not in the change", () => {
    expect(findingTarget(pack(), f, () => new Set([9]))).toBe("patch-file-0-L9");
    expect(findingTarget(pack(), f, () => new Set([1]))).toBe("patch-file-0");
    expect(findingTarget(pack(), { ...f, file: "other.py" })).toBeUndefined();
  });

  it("looks in the repo of the finding in a workspace run", () => {
    const repo = (name: string) => ({ repo: name, gates_configured: true, changed_during_gates: [], diff: { files: [{ path: "src/cli.py", status: "modified" as const, added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: "", truncated: false } });
    const ws = pack({ diff: undefined, repos: [repo("api"), repo("web")] });
    expect(findingTarget(ws, { ...f, repo: "web" }, () => new Set())).toBe("patch-web-file-0");
  });
  it("names the earlier commits and the open pull request of a continued branch before the approval", () => {
    const items = checkItems(pack({ remote_branches: [{ found: true, fast_forward: false, continued: true, ahead: 3, change_request_url: "https://github.com/o/r/pull/9" }] }), undefined, "github");
    expect(items.find((i) => i.kind === "remote_branch")?.text).toBe(
      "The run continues the branch that was on the remote, as a person chose. This branch already had 3 commits that are not on the default branch. They are part of the change request and are not shown in this diff. Its open pull request https://github.com/o/r/pull/9 gets the title and the body of this run, in place of its own.",
    );
  });
});
