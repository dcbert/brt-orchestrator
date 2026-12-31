import type { EvidencePack, EvidenceRepo, GateRound, Run } from "@brt/protocol";
import { run as baseRun } from "../../testing/fixtures.ts";

// Packs for the parity test of the warnings list: one or more per warning the Evaluate page shows. The expected rows
// in warnings-parity.expected.json were written by the page before the list moved to the protocol.

const ticketRun = (over: Partial<Run> = {}): Run =>
  baseRun({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a csv flag", stage: "evaluate", state: "to_evaluate", fix_rounds: 1, ...over });

const round = (n: number, passed: boolean, repo?: string): GateRound => ({
  round: n,
  passed,
  results: [{ ...(repo ? { repo } : {}), gate_id: "tests", round: n, required: true, status: passed ? "passed" : "failed", exit_code: passed ? 0 : 1, duration_ms: 900, output_tail: "" }],
  verdicts: [{ ...(repo ? { repo } : {}), gate_id: "tests", required: true, verdict: passed ? "passed" : "failed", new_failures: [], fixed: [] }],
});

const PATCH = "diff --git a/src/cli.py b/src/cli.py\n--- a/src/cli.py\n+++ b/src/cli.py\n@@ -1 +1,2 @@\n x\n+csv = True\n";

export const basePack = (over: Partial<EvidencePack> = {}): EvidencePack => ({
  run_id: "r1",
  ticket: { repo: "o/solar", number: 12, title: "Add a csv flag", body: "We need CSV." },
  branch: "feature/GH-12",
  gates_configured: true,
  sandbox_rounds: [1, 2].map((n) => ({ round: n, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true })),
  baseline: { round: 0, results: [{ gate_id: "tests", round: 0, required: true, status: "passed", exit_code: 0, duration_ms: 800, output_tail: "" }] },
  latest: round(1, true),
  rounds: [round(1, true)],
  gates_passed: true,
  tree: "abc1234def5678",
  changed_during_gates: [],
  fix_rounds: 1,
  report: { summary: "Added the flag.", open_decisions: [] },
  review: { summary: "", findings: [] },
  report_problems: [],
  report_problem_details: [],
  policy_denials: [],
  commit_title: "feat(GH-12): add a csv flag",
  diff: { files: [{ path: "src/cli.py", status: "modified", added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: PATCH, truncated: false },
  ...over,
});

const repoEntry = (repo: string, over: Partial<EvidenceRepo> = {}): EvidenceRepo => ({
  repo,
  project: `o/${repo}`,
  tree: `${repo}-tree`,
  diff: { files: [{ path: "src/a.ts", status: "modified", added: 1, removed: 0, binary: false }], added: 1, removed: 0, patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n x\n+y\n", truncated: false },
  gates_configured: true,
  sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true }],
  changed_during_gates: [],
  ...over,
});

const workspacePack = (repos: EvidenceRepo[], over: Partial<EvidencePack> = {}): EvidencePack => {
  const pack = basePack({ workspace: "dev", repos, trees: repos.flatMap((r) => (r.tree ? [{ repo: r.repo, tree: r.tree }] : [])), workspace_repos: repos.map((r) => r.repo), latest: round(1, true, "api"), rounds: [round(1, true, "api")], ...over });
  delete pack.diff;
  delete pack.tree;
  return pack;
};

const wsRun = ticketRun({ repo: "api", workspace: "dev" });

export const PARITY_CASES: { name: string; run: Run; pack: EvidencePack; forge?: string }[] = [
  { name: "clean", run: ticketRun(), pack: basePack() },
  {
    name: "findings",
    run: ticketRun(),
    pack: basePack({
      review: {
        summary: "approved",
        findings: [
          { severity: "blocker", title: "Breaks the parser", detail: "", file: "src/cli.py", line: 2 },
          { severity: "major", title: "Flags can be combined", detail: "", file: "src/cli.py", line: 47 },
          { severity: "major", title: "Docs missing", detail: "" },
          { severity: "minor", title: "Naming", detail: "" },
          { severity: "note", title: "Nice", detail: "" },
        ],
      },
    }),
  },
  { name: "no review", run: ticketRun(), pack: basePack({ review: undefined }) },
  { name: "no review without change", run: ticketRun(), pack: basePack({ review: undefined, diff: undefined }) },
  { name: "open decisions", run: ticketRun(), pack: basePack({ report: { summary: "s", open_decisions: ["Used a comma.", "Kept the old name."] } }) },
  { name: "no gates", run: ticketRun(), pack: basePack({ gates_configured: false }) },
  {
    name: "baseline broken",
    run: ticketRun(),
    pack: basePack({
      baseline: { round: 0, results: [{ gate_id: "lint", round: 0, required: true, status: "failed", exit_code: 1, duration_ms: 800, output_tail: "" }] },
      latest: { ...round(1, true), verdicts: [{ gate_id: "lint", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] }] },
    }),
  },
  { name: "changed during gates", run: ticketRun(), pack: basePack({ changed_during_gates: ["out/a.txt", "out/b.txt"] }) },
  { name: "truncated", run: ticketRun(), pack: basePack({ diff: { files: [{ path: "src/cli.py", status: "modified", added: 1, removed: 0, binary: false }, { path: "src/b.py", status: "modified", added: 3, removed: 0, binary: false }], added: 4, removed: 0, patch: PATCH, truncated: true } }) },
  { name: "content missing", run: ticketRun(), pack: basePack({ diff: { files: [{ path: "src/cli.py", status: "modified", added: 1, removed: 0, binary: false }, { path: "src/other.py", status: "modified", added: 2, removed: 0, binary: false }], added: 3, removed: 0, patch: PATCH, truncated: false } }) },
  { name: "binary", run: ticketRun(), pack: basePack({ diff: { files: [{ path: "img.png", status: "added", added: 0, removed: 0, binary: true }], added: 0, removed: 0, patch: "diff --git a/img.png b/img.png\nnew file mode 100644\nBinary files /dev/null and b/img.png differ\n", truncated: false } }) },
  { name: "report problems", run: ticketRun(), pack: basePack({ report_problems: ["The report had no json block.", "The change adds or modifies a .gitattributes file, which can change how files are shown in this diff."] }) },
  { name: "unfetched base", run: ticketRun({ allow_unfetched_base: true }), pack: basePack({ unfetched_bases: [{ base_ref: "origin/main", base_sha: "abc1234" }] }) },
  { name: "remote branch found", run: ticketRun(), pack: basePack({ remote_branches: [{ found: true, sha: "abc", fast_forward: true }] }) },
  { name: "remote branch refused", run: ticketRun(), pack: basePack({ remote_branches: [{ found: true, sha: "abc", fast_forward: false }] }) },
  { name: "remote branch continued", run: ticketRun(), pack: basePack({ remote_branches: [{ found: true, sha: "abc", fast_forward: false, continued: true, ahead: 2, change_request_url: "https://github.com/o/r/pull/9" }] }), forge: "github" },
  { name: "remote branch error", run: ticketRun(), pack: basePack({ remote_branches: [{ found: false, error: "could not reach origin" }] }) },
  { name: "branch choice", run: ticketRun(), pack: basePack({ remote_branches: [{ found: false }], branch_choices: [{ decision: "use_other_branch", branch: "feature/GH-12-b" }] }) },
  { name: "sandbox opened", run: ticketRun(), pack: basePack({ sandbox_rounds: undefined, sandbox_opened: { home_ro: [".cargo"], home_rw: [], network_off: false } }) },
  { name: "no gate sandbox", run: ticketRun(), pack: basePack({ sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: false }] }) },
  { name: "host network", run: ticketRun(), pack: basePack({ sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true, gate_net: "host", gate_cache: "overlay" }] }) },
  { name: "proxy fallback", run: ticketRun(), pack: basePack({ sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true, gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" }] }) },
  { name: "shared cache in setup", run: ticketRun(), pack: basePack({ setup_sandbox: { gate_cache: "shared" } }) },
  { name: "lost events", run: ticketRun(), pack: basePack({ lost_events: 17 }) },
  { name: "policy denials", run: ticketRun(), pack: basePack({ policy_denials: [{ name: "Bash", reason: "curl is not allowed", stage: "implement" }] }) },
  { name: "workspace clean", run: wsRun, pack: workspacePack([repoEntry("api"), repoEntry("web")]) },
  {
    name: "workspace repo notes",
    run: wsRun,
    pack: workspacePack([
      repoEntry("api", { gates_configured: false, changed_during_gates: ["dist/x.js"] }),
      repoEntry("web", { setup_error: "the setup command `npm ci` failed with exit code 1 in the clone", ignored: ["secret.env"], sandbox_opened: { home_ro: [".npm"], home_rw: [], network_off: true } }),
      repoEntry("docs", { diff: undefined, tree: undefined, capture_error: "boom", gates_configured: false }),
    ]),
  },
  { name: "workspace truncated", run: wsRun, pack: workspacePack([repoEntry("api", { diff: { files: [{ path: "a", status: "modified", added: 9, removed: 0, binary: false }], added: 9, removed: 0, patch: "", truncated: true } })]) },
  { name: "workspace not picked", run: wsRun, pack: workspacePack([repoEntry("web")], { picked_repos: ["web"] }) },
  { name: "workspace touched", run: wsRun, pack: workspacePack([repoEntry("api")], { touched_during_gates: ["web"] }) },
  {
    name: "everything",
    run: ticketRun(),
    pack: basePack({
      gates_configured: false,
      review: { summary: "", findings: [{ severity: "blocker", title: "B", detail: "" }, { severity: "major", title: "M", detail: "", file: "src/cli.py", line: 2 }] },
      report: { summary: "s", open_decisions: ["d1"] },
      changed_during_gates: ["x"],
      report_problems: ["p"],
      unfetched_bases: [{ repo: "api", base_ref: "main", base_sha: "abc", error: "offline" }],
      remote_branches: [{ found: true, fast_forward: false }],
      sandbox_rounds: [{ round: 1, home_ro: [], home_rw: [], network_off: false, gate_sandbox: false }],
      policy_denials: [{ name: "WebFetch", reason: "no network" }],
    }),
  },
];
