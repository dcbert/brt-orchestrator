// @vitest-environment jsdom
import { WARNING_KINDS, type EvidencePack, type Run, type WarningKind } from "@brt/protocol";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { matchPatch, splitPatch } from "../../pipeline/patch.ts";
import { checkItems } from "./checkItems.ts";
import { basePack, PARITY_CASES } from "./warnings-parity.fixtures.ts";
import { buildWarnings, groupOf } from "./warnings.tsx";

// How each warning kind counts on the page. A new kind of the protocol needs an entry here.
type Weight = "problem" | "remark" | "question" | "note";

const fixture = (name: string) => {
  const found = PARITY_CASES.find((c) => c.name === name);
  if (!found) throw new Error(`no case ${name}`);
  return found;
};
const of = (name: string): [Run, EvidencePack] => [fixture(name).run, fixture(name).pack];
const plain = (over: Partial<EvidencePack>): [Run, EvidencePack] => [fixture("clean").run, basePack(over)];
const round = { round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true };

const fewer = (passed: number) => {
  const result = { gate_id: "unit", required: true, status: "passed" as const, exit_code: 0, duration_ms: 1, output_tail: "", tests_total: 10 };
  return plain({ baseline: { round: 0, results: [{ ...result, round: 0, tests_passed: 10 }] }, latest: { round: 1, passed: true, results: [{ ...result, round: 1, tests_passed: passed }], verdicts: [{ gate_id: "unit", required: true, verdict: "passed", new_failures: [], fixed: [] }] } });
};

const TABLE: Record<WarningKind, [Weight, () => [Run, EvidencePack]]> = {
  blocker_finding: ["problem", () => plain({ review: { summary: "", findings: [{ severity: "blocker", title: "A", detail: "" }] } })],
  major_finding: ["problem", () => plain({ review: { summary: "", findings: [{ severity: "major", title: "A", detail: "" }] } })],
  disputed_blocker: ["question", () => plain({ blockers_sent_to_fix: [{ fix: 1, review: 1, blockers: [{ severity: "blocker", title: "A", detail: "" }], later_reviews: [] }] })],
  no_review: ["problem", () => plain({ review: undefined })],
  open_decision: ["question", () => plain({ report: { summary: "s", open_decisions: ["Used a comma."] } })],
  no_gates: ["problem", () => plain({ gates_configured: false })],
  repo_no_gates: ["problem", () => of("workspace repo notes")],
  baseline_broken: ["remark", () => of("baseline broken")],
  constraint_failed: ["problem", () => plain({ latest: { round: 1, results: [], passed: true, verdicts: [{ gate_id: "brt:constraint:n1", required: true, verdict: "failed", new_failures: [], fixed: [], constraint: { node_id: "n1", node_updated_at: "2026-01-01T00:00:00.000Z", type: "protected_paths", mode: "block", paths: ["src/cli.py"] } }] } })],
  check_incomplete: ["problem", () => plain({ latest: { round: 1, results: [{ gate_id: "e2e", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 1, output_tail: "", tests_total: 3, tests_passed: 0 }], passed: true, verdicts: [{ gate_id: "test", required: true, verdict: "passed", new_failures: [], fixed: [] }, { gate_id: "e2e", required: true, verdict: "passed", new_failures: [], fixed: [] }] } })],
  fewer_tests_passed: ["problem", () => fewer(1)],
  environment_changed: ["problem", () => plain({ environments: [{ folder: ".venv", files: ["lib/a.py"] }] })],
  change_got_smaller: ["problem", () => plain({ rounds: [{ round: 1, results: [], passed: false, verdicts: [{ gate_id: "brt:diff-size", required: true, verdict: "failed", new_failures: [], fixed: [] }] }], latest: { round: 2, results: [], passed: true, verdicts: [{ gate_id: "brt:diff-size", required: true, verdict: "passed", new_failures: [], fixed: [] }] } })],
  changed_during_gates: ["remark", () => of("changed during gates")],
  touched_during_gates: ["remark", () => of("workspace touched")],
  unreadable_change: ["problem", () => of("truncated")],
  binary_file: ["problem", () => plain({ report_problems: ["A file is binary."], diff: { files: [{ path: "a.png", status: "added", added: 0, removed: 0, binary: true }], added: 0, removed: 0, patch: "", truncated: false } })],
  gitattributes_changed: ["problem", () => plain({ report_problems: ["The change edits .gitattributes."], diff: { files: [{ path: ".gitattributes", status: "modified", added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: "diff --git a/.gitattributes b/.gitattributes\n--- a/.gitattributes\n+++ b/.gitattributes\n@@ -1 +1,2 @@\n x\n+y\n", truncated: false } })],
  ignored_paths: ["problem", () => of("workspace repo notes")],
  repo_setup_error: ["problem", () => of("workspace repo notes")],
  repo_sandbox_opened: ["remark", () => of("workspace repo notes")],
  issue_not_picked: ["problem", () => of("workspace not picked")],
  report_problems: ["problem", () => of("report problems")],
  unfetched_base: ["problem", () => of("unfetched base")],
  remote_branch: ["problem", () => of("remote branch found")],
  branch_choice: ["note", () => of("branch choice")],
  other_branch: ["problem", () => plain({ other_branch: { expected: "feature/GH-12-b" } })],
  sandbox_opened: ["remark", () => plain({ sandbox_opened: { home_ro: [".cargo"], home_rw: [], network_off: false } })],
  gate_sandbox_off: ["problem", () => of("no gate sandbox")],
  gate_sandbox_unreported: ["problem", () => plain({ sandbox_rounds: undefined })],
  gate_net_fallback: ["problem", () => of("proxy fallback")],
  gate_net_host: ["remark", () => of("host network")],
  gate_cache_shared: ["remark", () => plain({ sandbox_rounds: [{ ...round, gate_cache: "shared" }] })],
  gate_allow_opened: ["remark", () => plain({ sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true, gate_net: "proxy", gate_allow: ["10.1.2.3:8443"] }] })],
  policy_denials: ["remark", () => of("policy denials")],
  events_lost: ["problem", () => of("lost events")],
  credential_in_change: ["problem", () => plain({ credentials: { found: [{ path: "a.ts", line: 1, kind: "GitHub token" }] } })],
};

// Where the rows of one kind are told apart from those of the others in the same pack.
const ROW: Partial<Record<WarningKind, RegExp>> = {
  repo_no_gates: /no gates/i,
  ignored_paths: /ignore/i,
  repo_setup_error: /setup/i,
  repo_sandbox_opened: /gate sandbox/i,
};

const rows = (run: Run, pack: EvidencePack) => {
  const matched = pack.diff ? matchPatch(pack.diff.files, splitPatch(pack.diff.patch)) : null;
  return buildWarnings(run, pack, checkItems(pack, undefined, run.forge), matched);
};

describe("how each warning kind counts", () => {
  it("has an entry for every kind", () => {
    expect(Object.keys(TABLE).sort()).toEqual([...WARNING_KINDS].sort());
  });

  it.each(Object.entries(TABLE))("counts %s as told", (kind, [weight, make]) => {
    const [run, pack] = make();
    const only = ROW[kind as WarningKind];
    const all = rows(run, pack).filter((w) => only === undefined || only.test(String(w.name)));
    const group = ({ problem: "problems", remark: "remarks", question: "questions", note: null } as const)[weight];
    expect(all.some((w) => groupOf(w) === group)).toBe(true);
    if (weight !== "problem") expect(all.filter((w) => groupOf(w) === "problems")).toEqual([]);
    if (weight === "note") expect(all.map((w) => w.tone)).toEqual(["info"]);
  });

  it("shows fewer passed tests with both numbers, and asks about them only when fewer than half passed", () => {
    const row = (passed: number) => rows(...fewer(passed)).find((w) => w.kind === "fewer_tests_passed");
    expect(row(1)?.name).toBe("Fewer tests passed than before the change: unit 1 of 10, before 10 of 10.");
    expect([row(1), row(8)].map((w) => w && groupOf(w))).toEqual(["problems", null]);
    expect(row(9)).toBeUndefined();
  });

  it("names the environment and its files, and says why one could not be compared", () => {
    const text = (note: NonNullable<EvidencePack["environments"]>[number]) => {
      const row = rows(...plain({ environments: [note] })).find((w) => w.kind === "environment_changed");
      return `${row?.name}. ${render(<>{row?.body}</>).container.textContent}`;
    };
    expect(text({ folder: ".venv", files: ["lib/a.py", "lib/b.py"], more: true })).toBe("The Python environment of the gates changed: `.venv`. Files changed in .venv after the first gates: lib/a.py, lib/b.py, and more.");
    expect(text({ folder: ".venv", files: [], not_compared: "too_large" })).toBe("The Python environment of the gates was not compared: `.venv`. BRT could not check .venv for changes: it is too large.");
  });

  it("keeps a check without a proof that its failure is old as a problem", () => {
    const [run, pack] = of("baseline broken");
    expect(rows(run, { ...pack, baseline: undefined } as EvidencePack).filter((w) => w.kind === "broken_on_base").map(groupOf)).toEqual(["problems"]);
  });
});

describe("the rows of a credential", () => {
  const diff = { files: [{ path: "src/a.ts", status: "modified" as const, added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n x\n+y\n", truncated: false };

  it("name file, line and kind, link to the line, and say what to do", () => {
    const [run, pack] = plain({ diff, credentials: { found: [{ path: "src/a.ts", line: 2, kind: "GitHub token" }, { path: "src/gone.ts", line: 7, kind: "npm token", earlier_round: 1 }], left_out: 3 } });
    const shown = rows(run, pack).filter((w) => w.kind === "credential");
    expect(shown.map((w) => [w.name, w.target, w.tone])).toEqual([
      ["Credential in a changed line (GitHub token): src/a.ts, line 2", "patch-file-0-L2", "failed"],
      ["Credential in a changed line (npm token): src/gone.ts, line 7 (in gate round 1, not in the change now)", undefined, "failed"],
      ["Credentials in 3 more changed lines, not listed here", undefined, "failed"],
    ]);
    expect(shown[0]?.body).toContain("change the credential where it was made, then ask for changes");
  });
});
