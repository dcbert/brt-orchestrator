// Scripted ticket runs for the mock orchestrator: every stage of the pipeline with realistic events.
import { createHash } from "node:crypto";
import { splitPatch } from "../src/pipeline/patch.ts";
import { changeRequestWords, remoteBranchPushText, runPreset, splitTicketKey, taskBranch, type AgentContext, type ContextItem, type DiffFile, type Finding, type RemoteBranch, type Event, type GateResult, type GateVerdict, type Run, type SandboxHint, type RunState, type Stage, type Usage } from "@brt/protocol";

const demoHash = (text: string): string => createHash("sha256").update(text).digest("hex");
const demoFile = (kind: "instruction" | "agent", path: string, source: ContextItem["source"], text: string): ContextItem => ({ kind, name: path.slice(path.lastIndexOf("/") + 1), source, path, sha256: demoHash(text), bytes: text.length, text });
const demoSkill = (name: string, source: ContextItem["source"], text: string): ContextItem => ({
  kind: "skill",
  name,
  source,
  path: `.claude/skills/${name}`,
  sha256: demoHash(`F SKILL.md ${demoHash(text)}`),
  bytes: text.length,
  text,
  files: [{ path: "SKILL.md", sha256: demoHash(text), bytes: text.length }],
});

// What a runner reports in workspace.prepared: one item per source, and a declared skill that lost to the repo's own.
function demoContext(repo: string): AgentContext {
  return {
    items: [
      demoFile("instruction", "../AGENTS.md", "kit", "# Workspace rules\n\nOne ticket per run. Match the style of the repo.\n"),
      demoFile("instruction", "AGENTS.md", "repo", `# ${repo}\n\nRun the tests before you report.\n`),
      demoSkill("ticket", "kit", "---\nname: ticket\ndescription: Steps of every ticket\n---\n\n1. Read the issue.\n2. Change the code.\n"),
      demoSkill("release-notes", "declared_global", "---\nname: release-notes\ndescription: How this team writes release notes\n---\n\nOne line per change, newest first.\n"),
      demoSkill("team-conventions", "declared_repo", `---\nname: team-conventions\ndescription: Conventions of ${repo}\n---\n\nNo new dependency without a note in the report.\n`),
      demoSkill("lint", "repo", "---\nname: lint\ndescription: The lint rules of this repo\n---\n\nRun the linter on changed files only.\n"),
      demoFile("agent", ".claude/agents/reviewer.md", "kit", "---\nname: reviewer\ndescription: Independent review\n---\n\nRead the diff, not the report.\n"),
    ],
    skipped: [{ name: "lint", source: "declared_global", reason: "the repo has its own skill of this name" }],
  };
}

// The folders the demo's gates.json opens, as the runner reports them on each round.
const DEMO_SANDBOX = { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: false };

// The mock keeps the change of this task with a date that has passed, and no file for it.
export const PAST_TASK = "Round prices to two decimals";

export type Step = [delayMs: number, run: (id: string) => void];

export interface TicketHost {
  emit: (runId: string, event: Event, agentId?: string | null, origin?: "runner" | "orchestrator") => void;
  setState: (runId: string, state: RunState, reason?: string) => void;
  updateRun: (runId: string, patch: Partial<Run>) => void;
  // The session that the next session events belong to.
  setSession: (runId: string, sessionId: string) => void;
  getRun: (runId: string) => Run | undefined;
}

export type TicketSpec = {
  forge: string;
  // Set for a repo on a GitLab worker (FORGE="gitlab"): the host of its GitLab.
  gitlab_host?: string;
  // The worker of this repo has no gate sandbox, so every round says so.
  no_gate_sandbox?: true;
  // The branch of the run is already on the remote, with an open change request.
  branch_on_remote?: true;
  number: number;
  title: string;
  body: string;
  labels: string[];
  configured: boolean;
};

export const TICKETS: Record<string, TicketSpec> = {
  billing: {
    forge: "acme/billing",
    number: 12,
    title: "Add a --csv flag to the report command",
    body: [
      "The `billing report` command prints a table. For the weekly sheet I need the same data as CSV.",
      "",
      "**Wanted**",
      "- `billing report --csv` writes CSV to stdout, one row per invoice.",
      "- Same columns as the table, in the same order.",
      "- The header row uses the column names of the table.",
      "",
      "Out of scope: a file output option. Redirecting stdout is enough.",
    ].join("\n"),
    labels: ["enhancement", "cli"],
    configured: true,
  },
  "design-system": {
    forge: "acme/design-system",
    number: 7,
    title: "Add a small size to the button",
    body: "Tables need a button that is less high. Add `size=\"sm\"` to the button.",
    labels: ["web"],
    configured: true,
  },
  "mobile-app": {
    forge: "acme/mobile-app",
    number: 41,
    title: "Document the retry field of the sync status",
    body: "The docs page of the sync status does not say that `retry_count` starts again at each login. Add one sentence.",
    labels: ["docs"],
    configured: false,
  },
  "web-shop": {
    forge: "shop/backend/web-shop",
    gitlab_host: "gitlab.example.com",
    no_gate_sandbox: true,
    branch_on_remote: true,
    number: 51,
    title: "Return the order amount with two decimals",
    body: "The API returns `amount` as a float with many decimals. Round it to two decimals in the response.",
    labels: ["api"],
    configured: true,
  },
};

const issueUrl = (spec: TicketSpec): string =>
  spec.gitlab_host ? `https://${spec.gitlab_host}/${spec.forge}/-/issues/${spec.number}` : `https://github.com/${spec.forge}/issues/${spec.number}`;
const changeRequestUrl = (spec: TicketSpec): string =>
  spec.gitlab_host ? `https://${spec.gitlab_host}/${spec.forge}/-/merge_requests/${spec.number + 30}` : `https://github.com/${spec.forge}/pull/${spec.number + 30}`;

// Other issue titles for seeded runs of the same repo, by issue number.
const TITLES: Record<number, string> = {
  15: "Handle a missing rates file without a crash",
  18: "Show the customer name in the report",
  20: "Round the totals to two decimals",
  23: "Read the tax rate of each country",
  31: "Show the queue reason on the board",
  33: "Parse the new delivery status page",
  44: "Speed up the product import",
  27: "Warn when an invoice is overdue",
  29: "Add a --watch flag to the report command",
  36: "Retry the sync after a timeout",
  45: "Export the order list as CSV",
  46: "Let support staff read orders",
  47: "Show the orders page to support staff",
  48: "Let support staff search orders",
};

const OLD_FAILURE = "tests.test_report.ReportTest::test_slow_network";
const NEW_FAILURE = "tests.test_report.ReportTest::test_csv_header_matches_table";

const PATCH = [
  "diff --git a/src/billing/cli.py b/src/billing/cli.py",
  "index 3b1f0a2..8c44e1d 100644",
  "--- a/src/billing/cli.py",
  "+++ b/src/billing/cli.py",
  "@@ -16,9 +16,12 @@ def build_parser() -> argparse.ArgumentParser:",
  "     report = sub.add_parser(\"report\", help=\"print one line per invoice\")",
  "     report.add_argument(\"--once\", action=\"store_true\")",
  "     report.add_argument(\"--json\", action=\"store_true\")",
  "+    report.add_argument(\"--csv\", action=\"store_true\", help=\"write CSV to stdout\")",
  "     report.add_argument(\"--interval\", type=float, default=1.0)",
  "     return parser",
  " ",
  "@@ -41,6 +44,8 @@ def main(argv: list[str] | None = None) -> int:",
  "     rows = collect(args.once)",
  "     if args.json:",
  "         print(render_json(rows))",
  "+    elif args.csv:",
  "+        write_csv(rows, sys.stdout)",
  "     else:",
  "         print(render_table(rows))",
  "     return 0",
  "diff --git a/src/billing/report.py b/src/billing/report.py",
  "index 51aa3c0..e09b7f2 100644",
  "--- a/src/billing/report.py",
  "+++ b/src/billing/report.py",
  "@@ -1,4 +1,6 @@",
  "+import csv",
  " import json",
  "+from typing import IO",
  " ",
  " COLUMNS = [\"invoice\", \"customer\", \"net\", \"tax\", \"total\", \"currency\"]",
  " ",
  "@@ -28,3 +30,11 @@ def render_json(rows: list[dict]) -> str:",
  "     return json.dumps(rows, indent=2)",
  " ",
  "+",
  "+def write_csv(rows: list[dict], out: IO[str]) -> None:",
  "+    \"\"\"Same columns as the table, in the same order.\"\"\"",
  "+    writer = csv.DictWriter(out, fieldnames=COLUMNS, extrasaction=\"ignore\")",
  "+    writer.writeheader()",
  "+    for row in rows:",
  "+        writer.writerow(row)",
  "diff --git a/tests/test_report.py b/tests/test_report.py",
  "index 77de901..1c2a3f4 100644",
  "--- a/tests/test_report.py",
  "+++ b/tests/test_report.py",
  "@@ -1,5 +1,7 @@",
  "+import io",
  " import unittest",
  " ",
  "-from billing.report import render_table",
  "+from billing.report import COLUMNS, render_table, write_csv",
  " ",
  " ",
  "@@ -40,3 +42,15 @@ class ReportTest(unittest.TestCase):",
  "     def test_slow_network(self):",
  "         self.assertTrue(remote_rates(timeout=0.5))",
  "+",
  "+    def test_csv_header_matches_table(self):",
  "+        out = io.StringIO()",
  "+        write_csv([], out)",
  "+        self.assertEqual(out.getvalue().strip().split(\",\"), COLUMNS)",
  "+",
  "+    def test_csv_one_row_per_invoice(self):",
  "+        out = io.StringIO()",
  "+        write_csv([{\"invoice\": 1}, {\"invoice\": 2}], out)",
  "+        self.assertEqual(len(out.getvalue().strip().splitlines()), 3)",
  "diff --git a/docs/cli.md b/docs/cli.md",
  "new file mode 100644",
  "index 0000000..4d2e1aa",
  "--- /dev/null",
  "+++ b/docs/cli.md",
  "@@ -0,0 +1,6 @@",
  "+# Command line",
  "+",
  "+`billing report` prints one line per invoice.",
  "+",
  "+- `--json` prints JSON.",
  "+- `--csv` prints CSV with the same columns as the table.",
  "diff --git a/src/billing/utïls.ts b/src/billing/utïls.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/billing/utïls.ts",
  "@@ -0,0 +1,2 @@",
  "+export const COLUMNS_CSV = \"invoice,customer\";",
  "+export const SEPARATOR = \",\";",
  "diff --git a/scripts/report\u202Etxt.sh b/scripts/report\u202Etxt.sh",
  "new file mode 100755",
  "--- /dev/null",
  "+++ b/scripts/report\u202Etxt.sh",
  "@@ -0,0 +1,2 @@",
  "+#!/bin/sh",
  "+billing report --csv > report.csv",
  "diff --git a/tests/fixtures/sample.bin b/tests/fixtures/sample.bin",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/tests/fixtures/sample.bin",
  "@@ -0,0 +1,2 @@",
  "+INV\u0001\u0002 total 37",
  "+INV\u0001\u0003 total 91",
  "",
].join("\n");

// The runner flags a file as binary by its content and still sends its text (git diff --text).
const BINARY = new Set(["tests/fixtures/sample.bin"]);

const filesOf = (patch: string): DiffFile[] =>
  splitPatch(patch).map((f) => ({ path: f.path, status: f.title === "new file" ? "added" : f.title === "deleted" ? "deleted" : "modified", added: f.added, removed: f.removed, binary: f.binary || BINARY.has(f.path) }));

const FILES = filesOf(PATCH);

const DOCS_PATCH = [
  "diff --git a/docs/api/sync-status.md b/docs/api/sync-status.md",
  "index 1a2b3c4..5d6e7f8 100644",
  "--- a/docs/api/sync-status.md",
  "+++ b/docs/api/sync-status.md",
  "@@ -12,4 +12,6 @@ The app asks every 60 seconds.",
  " | `last_sync` | time of the last sync |",
  " | `retry_count` | tries so far |",
  " ",
  "+`retry_count` starts again at 0 after each login.",
  "+",
  " ## Errors",
  "",
].join("\n");

const DOCS_FILES = filesOf(DOCS_PATCH);

const sha = () => Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const usage = (input: number, output: number, cost: number): Usage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_tokens: input * 3,
  cache_creation_tokens: 0,
  cost_usd_estimate: cost,
});

// code: GH-12 for an issue number, PROJ-123 for a ticket named by a key (then key is set too).
type RunMemo = { spec: TicketSpec; ticketKey: string; code: string; key: string | undefined; gatesRound: number; fixRounds: number; reviews: number; deliveries: number; totals: Map<string, Usage>; tree: string };

const REVIEW_BLOCKER: Finding = {
  severity: "blocker",
  title: "Support staff can change orders",
  detail: "The issue asks for read access. The new role also passes the check of the write routes.",
  file: "src/billing/cli.py",
  line: 47,
};

const REMOTE_SHA = "5e1d0c4a9b7f3e2d1c0b9a8f7e6d5c4b3a291807";

const BASE_FETCH_ERROR = 'git fetch: fatal: unable to access "https://github.com/acme/billing.git/": Could not resolve host: github.com';

export function createTicketScripts(host: TicketHost, options: { deliverFail: boolean }) {
  const memo = new Map<string, RunMemo>();
  const m = (id: string): RunMemo => {
    let x = memo.get(id);
    if (!x) {
      const run = host.getRun(id);
      const spec = TICKETS[run?.repo ?? ""] ?? TICKETS.billing;
      if (!spec) throw new Error("no ticket spec");
      const key = run?.ticket?.key;
      const parts = key ? splitTicketKey(key) : null;
      const number = parts?.number ?? run?.ticket?.number ?? spec.number;
      const ticketKey = parts?.project ?? "GH";
      x = { spec: { ...spec, number, title: TITLES[number] ?? spec.title }, ticketKey, code: `${ticketKey}-${number}`, key, gatesRound: 0, fixRounds: 0, reviews: 0, deliveries: 0, totals: new Map(), tree: "" };
      memo.set(id, x);
    }
    return x;
  };
  const orch = (id: string, e: Event) => host.emit(id, e, null, "orchestrator");
  const runner = (id: string, e: Event, agent: string | null = null) => host.emit(id, e, agent, "runner");
  const implSession = (id: string) => `${id}-impl`;

  const addUsage = (id: string, session: string, turn: Usage) => {
    const x = m(id);
    const before = x.totals.get(session);
    const total: Usage = before
      ? {
          input_tokens: before.input_tokens + turn.input_tokens,
          output_tokens: before.output_tokens + turn.output_tokens,
          cache_read_tokens: before.cache_read_tokens + turn.cache_read_tokens,
          cache_creation_tokens: before.cache_creation_tokens + turn.cache_creation_tokens,
          cost_usd_estimate: (before.cost_usd_estimate ?? 0) + (turn.cost_usd_estimate ?? 0),
        }
      : turn;
    x.totals.set(session, total);
    runner(id, { type: "usage.updated", usage: total });
    let sum: Usage | undefined;
    for (const u of x.totals.values()) {
      sum = sum
        ? {
            input_tokens: sum.input_tokens + u.input_tokens,
            output_tokens: sum.output_tokens + u.output_tokens,
            cache_read_tokens: sum.cache_read_tokens + u.cache_read_tokens,
            cache_creation_tokens: sum.cache_creation_tokens + u.cache_creation_tokens,
            cost_usd_estimate: (sum.cost_usd_estimate ?? 0) + (u.cost_usd_estimate ?? 0),
          }
        : u;
    }
    if (sum) host.updateRun(id, { usage: sum });
  };

  const stage = (id: string, s: Stage, round?: number) => {
    orch(id, round === undefined ? { type: "stage.started", stage: s } : { type: "stage.started", stage: s, round });
    host.updateRun(id, { stage: s });
  };
  const stageEnd = (id: string, s: Event & { type: "stage.ended" }) => orch(id, s);

  // fetchError: origin could not be fetched and the person agreed to the local copy. chosen: the run branch was on origin
  // and the person continued it, or gave another name.
  function prepare(fetchError?: string, chosen?: { branch: string } | { continued: true }): Step[] {
    return [
      [200, (id) => host.setState(id, "preparing", "the machine accepted the run")],
      [100, (id) => stage(id, "prepare")],
      [700, (id) => {
        const { spec, ticketKey, key } = m(id);
        const url = key ? `https://acme.atlassian.net/browse/${key}` : issueUrl(spec);
        runner(id, { type: "ticket.fetched", repo: spec.forge, number: spec.number, title: spec.title, body: spec.body, labels: spec.labels, url, ticket_key: ticketKey, ...(key ? { key } : {}) });
        host.updateRun(id, { ticket_title: spec.title });
      }],
      [900, (id) => {
        const run = host.getRun(id);
        const repo = run?.repo ?? "repo";
        const branch = chosen !== undefined && "branch" in chosen ? chosen.branch : run?.task !== undefined ? taskBranch("feature", run.task.title, id) : run?.follow_up_branch ?? `${run?.change_type === "fix" ? "fix" : "feature"}/${m(id).code}`;
        const forge = m(id).spec.gitlab_host ? "gitlab" : "github";
        const spec = m(id).spec;
        const continued = chosen !== undefined && "continued" in chosen;
        // A branch made from the issue on the forge: it is at the base, so the push moves it forward.
        const remote_branch: RemoteBranch = continued
          ? { found: true, sha: REMOTE_SHA, fetched: true, fast_forward: false, continued: true, ahead: 2, change_request_url: changeRequestUrl(spec) }
          : spec.branch_on_remote && chosen === undefined
            ? { found: true, sha: sha(), fetched: true, fast_forward: true, change_request_url: changeRequestUrl(spec) }
            : { found: false };
        const from = continued ? `the run continues that branch (it starts from origin/${branch}), as a person chose` : "the run starts from origin/main, not from that branch";
        if (remote_branch.found) runner(id, { type: "log", level: "warn", message: `the branch ${branch} already exists on the origin of ${repo}; ${from}, and ${remoteBranchPushText(remote_branch, forge)}` });
        const base = continued ? { base_ref: `origin/${branch}`, base_sha: REMOTE_SHA } : { base_ref: "main", base_sha: sha() };
        runner(id, { type: "workspace.prepared", path: `/home/brt/.local/share/brt/runs/${id}/${repo}`, repo, ...base, fetched: fetchError === undefined, ...(fetchError !== undefined ? { fetch_error: fetchError } : {}), branch, forge, remote_branch, try_commands: [{ setup: ["python -m venv .venv && .venv/bin/pip install -e '.[dev]'"], start: ".venv/bin/billing report --csv" }], ...(spec.no_gate_sandbox ? {} : { sandbox_opened: DEMO_SANDBOX }), agent_context: demoContext(repo) });
        host.updateRun(id, forge === "gitlab" ? { branch, forge } : { branch });
      }],
      [1600, (id) => runner(id, { type: "setup.finished", cmd: "python -m pip install -e '.[test]'", ok: true, exit_code: 0, duration_ms: 14_200, output_tail: "Successfully installed billing-0.4.0 pytest-8.3.4", ...(m(id).spec.no_gate_sandbox ? {} : { gate_net: "proxy" as const, gate_cache: "overlay" as const }) })],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "prepare", outcome: "passed" })],
    ];
  }

  const HIDDEN_HINT: SandboxHint = { kind: "hidden", certainty: "checked", target: "~/tools/fixtures/rates-sample.json", settings: [{ where: "gates.json", name: "sandbox.home_ro", value: "tools/fixtures" }] };
  const NETWORK_HINT: SandboxHint = { kind: "no_network", certainty: "checked", target: "telemetry.example.com", settings: [{ where: "worker", name: "BRT_SANDBOX_GATE_NET", value: "1" }] };

  const gateResult = (gate_id: string, round: number, r: Partial<GateResult> & Pick<GateResult, "status">): GateResult => ({
    gate_id,
    round,
    required: true,
    exit_code: r.status === "passed" ? 0 : 1,
    duration_ms: 1000,
    output_tail: "",
    ...r,
  });

  // `roundOf` is read when a step runs: the round number of a later round is not known when the script is built.
  function runGates(roundOf: (id: string) => number, outcome: "pass" | "fail" | "base", partial = false): Step[] {
    const fail = outcome === "fail";
    const round = outcome === "base" ? 0 : 1;
    const tests = gateResult("tests", round, {
      status: fail || round === 0 ? "failed" : "passed",
      exit_code: fail || round === 0 ? 1 : 0,
      duration_ms: round === 0 ? 8_400 : 9_100,
      tests_total: round === 0 ? 61 : 63,
      tests_passed: round === 0 ? 60 : fail ? 61 : 63,
      failing_tests: round === 0 ? [OLD_FAILURE] : fail ? [NEW_FAILURE, OLD_FAILURE].sort() : [],
      output_tail:
        round === 0
          ? `FAILED ${OLD_FAILURE.replace(".ReportTest::", "::ReportTest::")} - TimeoutError: no answer in 0.5 s\nE   NameResolutionError: Failed to resolve 'telemetry.example.com'\n========= 1 failed, 60 passed in 8.31s =========`
          : fail
            ? [
                "    def test_csv_header_matches_table(self):",
                "        out = io.StringIO()",
                "        write_csv([], out)",
                ">       self.assertEqual(out.getvalue().strip().split(\",\"), COLUMNS)",
                "E       AssertionError: Lists differ: ['invoice', 'customer', 'net'] != ['invoice', 'customer', 'net', 'tax', 'total', 'currency']",
                "",
                "tests/test_report.py:47: AssertionError",
                "FAILED tests/test_report.py::ReportTest::test_csv_header_matches_table",
                "E   FileNotFoundError: [Errno 2] No such file or directory: '/home/brt/tools/fixtures/rates-sample.json'",
                "FAILED tests/test_report.py::ReportTest::test_slow_network - TimeoutError",
                "E   NameResolutionError: Failed to resolve 'telemetry.example.com'",
                "========= 2 failed, 61 passed in 9.02s =========",
              ].join("\n")
            : "========= 63 passed in 9.07s =========",
      ...(fail || round === 0 ? { sandbox_hints: [...(fail ? [HIDDEN_HINT] : []), NETWORK_HINT] } : {}),
    });
    const lint = gateResult("lint", round, { status: "passed", duration_ms: 1_300, output_tail: "All checks passed!" });
    const types = gateResult("typecheck", round, {
      status: "failed",
      exit_code: 1,
      duration_ms: 4_800,
      output_tail: "src/billing/totals.py:88: error: Item \"None\" of \"Optional[str]\" has no attribute \"split\"  [union-attr]\nFound 1 error in 1 file (checked 14 source files)",
    });
    const steps: Step[] = [];
    for (const g of [tests, lint, types]) {
      steps.push([300, (id) => runner(id, { type: "gate.started", gate_id: g.gate_id, round: roundOf(id) })]);
      if (partial) return steps;
      steps.push([g.duration_ms / 4, (id) => runner(id, { type: "gate.finished", ...g, round: roundOf(id) })]);
    }
    // A passing round in the mock leaves a coverage file behind, so the evaluation view shows the notice.
    const changedDuring = round > 0 && !fail ? [".coverage"] : [];
    const sandboxOf = (id: string) => (m(id).spec.no_gate_sandbox ? { sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false } : { sandbox_opened: DEMO_SANDBOX, gate_sandbox: true, gate_net: "proxy" as const, gate_cache: "overlay" as const });
    steps.push([100, (id) => runner(id, round > 0 ? { type: "gates.finished", round: roundOf(id), configured: true, changed_during: changedDuring, ...sandboxOf(id) } : { type: "gates.finished", round: 0, configured: true, ...sandboxOf(id) })]);
    return steps;
  }

  // The runner found a guarded file changed and ran no gate: every gate reads "not run" and the round names why.
  function refusedRound(): Step[] {
    const reason =
      ".git/hooks/pre-commit changed in the clone. That could make git or Claude Code run a command outside the sandbox, so the runner runs no more git commands and starts no session in the workspace of this run";
    return [
      [300, (id) => {
        const x = m(id);
        x.gatesRound += 1;
        stage(id, "gates", x.gatesRound);
      }],
      [200, (id) => runner(id, { type: "log", level: "error", message: `gate round ${m(id).gatesRound} not run: ${reason}` })],
      ...["tests", "lint", "typecheck"].map((gate): Step => [100, (id) => runner(id, { ...gateResult(gate, m(id).gatesRound, { status: "error", exit_code: null, duration_ms: 0, error: `not run: ${reason}` }), type: "gate.finished" })]),
      [100, (id) => runner(id, { type: "gates.finished", round: m(id).gatesRound, configured: true, capture_error: reason })],
      [100, (id) => {
        const n = m(id).gatesRound;
        orch(id, {
          type: "gates.verdict",
          round: n,
          passed: false,
          verdicts: [
            ...["tests", "lint", "typecheck"].map((gate_id) => ({ gate_id, required: true, verdict: "failed" as const, new_failures: [], fixed: [] })),
            { gate_id: "brt:diff-capture", required: true, verdict: "failed" as const, new_failures: [], fixed: [] },
          ],
        });
        host.updateRun(id, { gates_passed: false });
      }],
      ...needsAttention(`gate round 1 could not be checked: ${reason}`),
    ];
  }

  function baseline(): Step[] {
    return [
      [200, (id) => stage(id, "baseline")],
      ...withSpec((spec) =>
        spec.configured
          ? [...runGates(() => 0, "base"), [100, (id) => stageEnd(id, { type: "stage.ended", stage: "baseline", outcome: "passed", reason: "2 gates fail on the base commit; later rounds are compared with it" })]]
          : [
              [400, (id) => runner(id, { type: "gates.finished", round: 0, configured: false })],
              [100, (id) => stageEnd(id, { type: "stage.ended", stage: "baseline", outcome: "skipped", reason: "no gates are configured for this repo" })],
            ],
      ),
    ];
  }

  // Steps that depend on the spec of the run. The spec is known when the script is built, from the run id.
  let currentSpec: TicketSpec = TICKETS.billing as TicketSpec;
  // The preset of the run whose steps are made.
  let withReview = true;
  const use = (runId: string): void => {
    currentSpec = m(runId).spec;
    withReview = runPreset(host.getRun(runId) ?? {}).review;
  };
  function withSpec(f: (spec: TicketSpec) => Step[]): Step[] {
    return f(currentSpec);
  }

  // The agent of the run, as its session names it.
  const programOf = (id: string) =>
    host.getRun(id)?.agent === "grok" ? { model: "grok-4.7", agent: "grok" as const, agent_version: "1.0.122" } : { model: "claude-opus-5-5", claude_code_version: "2.4.0" };

  function implement(partial = false): Step[] {
    const t = (id: string, n: string) => `${id}-${n}`;
    const steps: Step[] = [
      [200, (id) => host.setState(id, "running", "the implement session started")],
      [100, (id) => stage(id, "implement")],
      [150, (id) => {
        host.setSession(id, implSession(id));
        runner(id, { type: "session.started", ...programOf(id), cwd: `/home/brt/runs/${id}/${host.getRun(id)?.repo ?? "repo"}`, permission_mode: "dontAsk", stage: "implement" });
      }],
      [150, (id) => runner(id, { type: "message.user", source: "orchestrator", text: `Implement issue ${m(id).key ?? `#${m(id).spec.number}`}: ${m(id).spec.title}\n\n${m(id).spec.body}\n\nRun the gates you are judged by before you finish. End your turn with one fenced json block: summary, commit_subject, open_decisions.` })],
      [900, (id) => runner(id, { type: "message.assistant", text: "I'll read the report module and the CLI first, then add the flag and tests." })],
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "i1"), name: "Read", input: { file_path: "src/billing/report.py" } })],
      [600, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "i1"), is_error: false, output: "COLUMNS = [\"invoice\", \"customer\", \"net\", \"tax\", \"total\", \"currency\"]\n\ndef render_table(rows): ...", truncated: false })],
      [300, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "i2"), name: "Grep", input: { pattern: "add_argument", path: "src/billing" } })],
      [500, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "i2"), is_error: false, output: "src/billing/cli.py:17\nsrc/billing/cli.py:18\nsrc/billing/cli.py:19", truncated: false })],
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "i3"), name: "WebFetch", input: { url: "https://docs.python.org/3/library/csv.html" } })],
      [150, (id) => runner(id, { type: "policy.denied", tool_use_id: t(id, "i3"), name: "WebFetch", reason: "Web access is denied in run sessions." })],
      [100, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "i3"), is_error: true, output: "Denied by policy.", truncated: false })],
      [500, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "i4"), name: "Edit", input: { file_path: "src/billing/cli.py", old_string: "    report.add_argument(\"--json\", action=\"store_true\")\n", new_string: "    report.add_argument(\"--json\", action=\"store_true\")\n    report.add_argument(\"--csv\", action=\"store_true\", help=\"write CSV to stdout\")\n" } })],
      [500, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "i4"), is_error: false, output: "The file src/billing/cli.py has been updated.", truncated: false })],
    ];
    if (partial) return steps;
    return [
      ...steps,
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "i5"), name: "Edit", input: { file_path: "src/billing/report.py", old_string: "import json\n", new_string: "import csv\nimport json\nfrom typing import IO\n" } })],
      [400, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "i5"), is_error: false, output: "The file src/billing/report.py has been updated.", truncated: false })],
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "i6"), name: "Bash", input: { command: "python -m pytest tests/test_report.py -q", description: "Run the report tests" } })],
      [1500, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "i6"), is_error: true, output: "FAILED tests/test_report.py::ReportTest::test_slow_network - TimeoutError\n1 failed, 14 passed in 1.92s", truncated: false })],
      [700, (id) => runner(id, { type: "message.assistant", text: "The only failure is `test_slow_network`, which also fails on main (it needs the network).\n\n```json\n{\"summary\": \"Added `billing report --csv`. It writes the same columns as the table, with a header row. Added two tests and a short docs page.\", \"commit_subject\": \"add a csv flag to the report command\", \"open_decisions\": [\"The issue does not say which separator to use. I used a comma, the CSV default.\", \"I left `--csv` and `--json` combinable; `--json` wins when both are given.\"]}\n```" })],
      [200, (id) => addUsage(id, implSession(id), usage(52_000, 3_100, 0.46))],
      [100, (id) => runner(id, { type: "turn.ended", outcome: "success", usage: usage(52_000, 3_100, 0.46), num_turns: 11, duration_ms: 21_300 })],
      [150, (id) => orch(id, { type: "report.parsed", report: { summary: "Added `billing report --csv`. It writes the same columns as the table, with a header row. Added two tests and a short docs page.", commit_subject: "add a csv flag to the report command", open_decisions: ["The issue does not say which separator to use. I used a comma, the CSV default.", "I left `--csv` and `--json` combinable; `--json` wins when both are given."], headline: "`billing report` can now write its table as CSV.", open_decisions_short: ["The separator is a comma.", "With `--csv` and `--json` together, JSON wins."], how_to_try: ["Run `billing report --csv` in a checkout with sample data. Expected: a header row, then one line per customer.", "Run it with `--json` too. Expected: JSON output, as before."] } })],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "implement", outcome: "passed" })],
    ];
  }

  function gatesRound(outcome: "pass" | "fail", partial = false, sameTree = false): Step[] {
    const steps: Step[] = [
      [300, (id) => {
        const x = m(id);
        x.gatesRound += 1;
        stage(id, "gates", x.gatesRound);
      }],
      [300, (id) => {
        const x = m(id);
        const docs = !x.spec.configured;
        if (!sameTree) x.tree = sha();
        runner(id, { type: "diff.captured", round: x.gatesRound, base_sha: sha(), files: docs ? DOCS_FILES : FILES, patch: docs ? DOCS_PATCH : PATCH, truncated: false, tree: x.tree });
      }],
    ];
    if (!currentSpec.configured) {
      return [
        ...steps,
        [300, (id) => runner(id, { type: "gates.finished", round: m(id).gatesRound, configured: false, changed_during: [] })],
        [100, (id) => orch(id, { type: "gates.verdict", round: m(id).gatesRound, passed: true, verdicts: [], tree: m(id).tree })],
        [100, (id) => {
          stageEnd(id, { type: "stage.ended", stage: "gates", round: m(id).gatesRound, outcome: "passed", reason: "no gates are configured for this repo" });
          host.updateRun(id, { gates_passed: true });
        }],
      ];
    }
    const fail = outcome === "fail";
    const verdicts: GateVerdict[] = [
      { gate_id: "tests", required: true, verdict: fail ? "failed" : "passed", new_failures: fail ? [NEW_FAILURE] : [], fixed: fail ? [] : [OLD_FAILURE] },
      { gate_id: "lint", required: true, verdict: "passed", new_failures: [], fixed: [] },
      { gate_id: "typecheck", required: true, verdict: "baseline_broken", new_failures: [], fixed: [] },
    ];
    const gateSteps = runGates((id) => m(id).gatesRound, outcome, partial);
    if (partial) return [...steps, ...gateSteps];
    return [
      ...steps,
      ...gateSteps,
      [200, (id) => orch(id, { type: "gates.verdict", round: m(id).gatesRound, passed: !fail, verdicts, tree: m(id).tree })],
      [100, (id) => {
        stageEnd(id, fail
          ? { type: "stage.ended", stage: "gates", round: m(id).gatesRound, outcome: "failed", reason: "tests: 1 new failing test" }
          : { type: "stage.ended", stage: "gates", round: m(id).gatesRound, outcome: "passed" });
        host.updateRun(id, { gates_passed: !fail });
      }],
    ];
  }

  function fixRound(lastFix: boolean): Step[] {
    return [
      [300, (id) => {
        const x = m(id);
        x.fixRounds += 1;
        stage(id, "fix", x.fixRounds);
        host.updateRun(id, { fix_rounds: x.fixRounds });
        host.setSession(id, implSession(id));
      }],
      [150, (id) => runner(id, { type: "message.user", source: "orchestrator", text: `The gates failed in round ${m(id).gatesRound}.\n\ntests: 1 new failing test\n- ${NEW_FAILURE}\n\nThe base commit also fails ${OLD_FAILURE}; that one is not yours. Fix the new failure and end with the json block.` })],
      [900, (id) => runner(id, { type: "message.assistant", text: lastFix ? "The header still has the old short column names. Trying another fix." : "The header uses the short names. `write_csv` must use `COLUMNS`, not the table titles." })],
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: `${id}-fx${m(id).fixRounds}`, name: "Edit", input: { file_path: "src/billing/report.py", old_string: "fieldnames=TITLES", new_string: "fieldnames=COLUMNS" } })],
      [500, (id) => runner(id, { type: "tool.finished", tool_use_id: `${id}-fx${m(id).fixRounds}`, is_error: false, output: "The file src/billing/report.py has been updated.", truncated: false })],
      [300, (id) => addUsage(id, implSession(id), usage(18_000, 900, 0.14))],
      [100, (id) => runner(id, { type: "turn.ended", outcome: "success", usage: usage(18_000, 900, 0.14), num_turns: 3, duration_ms: 5_200 })],
      [150, (id) => orch(id, { type: "report.parsed", report: { summary: "Added `billing report --csv`. It writes the same columns as the table, with a header row. Fixed the header to use the column names. Added two tests and a short docs page.", commit_subject: "add a csv flag to the report command", open_decisions: ["The issue does not say which separator to use. I used a comma, the CSV default.", "I left `--csv` and `--json` combinable; `--json` wins when both are given."], headline: "`billing report` can now write its table as CSV.", open_decisions_short: ["The separator is a comma.", "With `--csv` and `--json` together, JSON wins."], how_to_try: ["Run `billing report --csv` in a checkout with sample data. Expected: a header row, then one line per customer.", "Run it with `--json` too. Expected: JSON output, as before."] } })],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "fix", round: m(id).fixRounds, outcome: "passed" })],
    ];
  }

  function review(blocker?: Finding): Step[] {
    if (!withReview) return [];
    const t = (id: string, n: string) => `${id}-rv${m(id).reviews}-${n}`;
    const rev = (id: string) => `${id}-rev-${m(id).reviews}`;
    const summary = blocker ? "One blocker: the change must not go out like this." : "The flag works and is tested. No blocker.";
    const findings = blocker ? [blocker] : [
      { severity: "major" as const, title: "--csv and --json together give JSON without a warning", detail: "A user who passes both gets no hint that --csv was ignored. Make them exclusive with an argparse group.", file: "src/billing/cli.py", line: 47 },
      { severity: "minor" as const, title: "The docs page is not linked from the README", detail: "", file: "docs/cli.md", line: 1 },
    ];
    return [
      [300, (id) => {
        m(id).reviews += 1;
        stage(id, "review");
        host.setSession(id, rev(id));
      }],
      [200, (id) => runner(id, { type: "session.started", ...programOf(id), cwd: `/home/brt/runs/${id}/${host.getRun(id)?.repo ?? "repo"}`, permission_mode: "dontAsk", stage: "review", read_only: true })],
      [150, (id) => runner(id, { type: "message.user", source: "orchestrator", text: `Review the change on this branch against issue ${m(id).key ?? `#${m(id).spec.number}`}. You cannot write files. End with one fenced json block: summary, findings (severity blocker, major, minor or note; file; line).` })],
      [500, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "d"), name: "Bash", input: { command: "git diff main --stat" } })],
      [500, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "d"), is_error: false, output: " docs/cli.md          |  6 ++++++\n src/billing/cli.py     |  3 +++\n src/billing/report.py  | 10 ++++++++++\n tests/test_report.py | 14 +++++++++++++-\n 4 files changed, 32 insertions(+), 1 deletion(-)", truncated: false })],
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "r"), name: "Read", input: { file_path: "src/billing/cli.py" } })],
      [500, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "r"), is_error: false, output: "    if args.json:\n        print(render_json(rows))\n    elif args.csv:\n        write_csv(rows, sys.stdout)", truncated: false })],
      [300, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "e"), name: "Edit", input: { file_path: "src/billing/cli.py", old_string: "elif args.csv", new_string: "if args.csv" } })],
      [150, (id) => runner(id, { type: "policy.denied", tool_use_id: t(id, "e"), name: "Edit", reason: "The review session is read-only." })],
      [100, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "e"), is_error: true, output: "Denied by policy.", truncated: false })],
      [800, (id) => runner(id, { type: "message.assistant", text: `${blocker ? "The change does more than the issue allows." : "The change does what the issue asks. One major point and one minor point."}\n\n\`\`\`json\n${JSON.stringify({ summary, findings })}\n\`\`\`` })],
      [200, (id) => addUsage(id, rev(id), usage(31_000, 1_400, 0.22))],
      [100, (id) => runner(id, { type: "turn.ended", outcome: "success", usage: usage(31_000, 1_400, 0.22), num_turns: 5, duration_ms: 9_800 })],
      [150, (id) => orch(id, { type: "review.parsed", review: { summary, findings }, blockers: blocker ? [blocker] : [] })],
      [100, (id) => runner(id, { type: "session.ended", outcome: "closed", reason: "the review is done" })],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "review", ...(blocker ? { outcome: "failed", reason: "the reviewer found 1 blocker(s)" } : { outcome: "passed", reason: "no blocker" }) })],
    ];
  }

  function reviewFix(blocker: Finding, disputed = false): Step[] {
    return [
      [300, (id) => {
        stage(id, "fix");
        host.setSession(id, implSession(id));
      }],
      [150, (id) => runner(id, { type: "message.user", source: "orchestrator", text: `The reviewer found a blocker.\n\n- ${blocker.title} (${blocker.file}:${blocker.line}): ${blocker.detail}` })],
      [900, (id) => runner(id, { type: "message.assistant", text: disputed ? "The finding is wrong: the write routes already check the admin role. I left the code as it is." : "The write routes now need the admin role. Support staff can only read." })],
      [300, (id) => addUsage(id, implSession(id), usage(14_000, 800, 0.12))],
      [100, (id) => runner(id, { type: "turn.ended", outcome: "success", usage: usage(14_000, 800, 0.12), num_turns: 3, duration_ms: 4_800 })],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "fix", outcome: "passed" })],
    ];
  }

  // A verify-only run: a read-only session reads the code and answers with a report. No gates, fix round, review or delivery.
  function verify(question?: string): Step[] {
    const t = (id: string, n: string) => `${id}-v${Date.now().toString(36)}-${n}`;
    const summary = "The issue is not done yet: `billing report` has no --csv flag, and no test covers CSV output.";
    const report = { summary, open_decisions: ["I did not run the tests: the session is read-only and the gates were off."] };
    return [
      [200, (id) => host.setState(id, "running", question === undefined ? "the verify session started" : "follow-up question")],
      [100, (id) => stage(id, "implement")],
      [150, (id) => {
        host.setSession(id, implSession(id));
        if (question === undefined) runner(id, { type: "session.started", ...programOf(id), cwd: `/home/brt/runs/${id}/${host.getRun(id)?.repo ?? "repo"}`, permission_mode: "dontAsk", stage: "implement", read_only: true });
      }],
      [150, (id) => runner(id, { type: "message.user", source: question === undefined ? "orchestrator" : "human", text: question ?? `Check issue ${m(id).key ?? `#${m(id).spec.number}`} against the code: ${m(id).spec.title}. You are read-only. End with one fenced json block: summary, open_decisions.` })],
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: t(id, "g"), name: "Grep", input: { pattern: "add_argument", path: "src/billing" } })],
      [500, (id) => runner(id, { type: "tool.finished", tool_use_id: t(id, "g"), is_error: false, output: "src/billing/cli.py:17\nsrc/billing/cli.py:18", truncated: false })],
      [700, (id) => runner(id, { type: "message.assistant", text: `${summary}\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` })],
      [200, (id) => addUsage(id, implSession(id), usage(21_000, 800, 0.12))],
      [100, (id) => runner(id, { type: "turn.ended", outcome: "success", usage: usage(21_000, 800, 0.12), num_turns: 3, duration_ms: 6_100 })],
      [150, (id) => orch(id, { type: "report.parsed", report })],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "implement", outcome: "passed" })],
      [200, (id) => stage(id, "evaluate")],
      [100, (id) => host.setState(id, "to_evaluate", "a verify-only run ends with the report of its session: read it, then close the run")],
    ];
  }

  function skipBaseline(): Step[] {
    return [
      [200, (id) => stage(id, "baseline")],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "baseline", outcome: "skipped", reason: "a verify-only run without gates runs no gate" })],
    ];
  }

  function toEvaluate(): Step[] {
    return [
      [200, (id) => stage(id, "evaluate")],
      [100, (id) => host.setState(id, "to_evaluate", "ready for your evaluation")],
    ];
  }

  function needsAttention(reason: string): Step[] {
    return [
      [100, (id) => host.updateRun(id, { attention_reason: reason })],
      [50, (id) => host.setState(id, "needs_attention", reason)],
    ];
  }

  function deliver(alwaysOk = false): Step[] {
    return [
      [100, (id) => {
        stageEnd(id, { type: "stage.ended", stage: "evaluate", outcome: "passed", reason: "approved" });
        stage(id, "deliver");
        host.updateRun(id, { attention_reason: undefined });
        host.setState(id, "delivering", "approved by the user");
        orch(id, { type: "log", level: "info", message: `run.deliver sent with tree ${m(id).tree.slice(0, 12)}` });
      }],
      [2800, (id) => {
        const x = m(id);
        x.deliveries += 1;
        const branch = host.getRun(id)?.branch ?? `feature/${x.code}`;
        if (host.getRun(id)?.task !== undefined) {
          runner(id, { type: "delivery.finished", ok: true, branch, commit_sha: sha(), kept: { bytes: 4096, sha256: "0".repeat(64), expires_at: new Date(Date.now() + (host.getRun(id)?.task?.title === PAST_TASK ? -2 : 90) * 86_400_000).toISOString() } });
          stageEnd(id, { type: "stage.ended", stage: "deliver", outcome: "passed" });
          host.setState(id, "delivered", "the change was kept");
          return;
        }
        if (options.deliverFail && !alwaysOk && x.deliveries === 1) {
          runner(id, { type: "delivery.finished", ok: false, branch, failed_step: "push", error: "remote: error: GH006: Protected branch update failed for refs/heads/" + branch + ". Required status check \"ci\" is expected." });
          stageEnd(id, { type: "stage.ended", stage: "deliver", outcome: "failed", reason: "the push was refused" });
          host.updateRun(id, { attention_reason: "The delivery failed at the push step. Approve again to retry." });
          host.setState(id, "needs_attention", "the delivery failed");
          return;
        }
        const pr = changeRequestUrl(x.spec);
        const words = changeRequestWords(x.spec.gitlab_host ? "gitlab" : undefined);
        runner(id, { type: "delivery.finished", ok: true, branch, commit_sha: sha(), pr_url: pr });
        stageEnd(id, { type: "stage.ended", stage: "deliver", outcome: "passed" });
        host.updateRun(id, { pr_url: pr });
        host.setState(id, "delivered", `${words.long} opened`);
        orch(id, { type: "log", level: "info", message: x.key ? "ticket.comment sent" : `no ticket comment: the issue is linked by the ${words.short} body` });
      }],
      // Only a ticket named by a key gets a comment, written by the runner. The first one fails without a login.
      [900, (id) => {
        const x = m(id);
        const run = host.getRun(id);
        if (!x.key || run?.state !== "delivered") return;
        const pr = run.pr_url;
        const failed = options.deliverFail === true;
        runner(id, {
          type: "ticket.commented",
          ok: !failed,
          tracker: "jira",
          ticket: x.key,
          pr_urls: pr ? [pr] : [],
          ...(failed
            ? { error: "twg is not logged in on this machine: run 'twg login' as the runner's user (AUTH_REQUIRED: authentication required. No valid credentials found.)", not_written: true }
            : { url: `https://acme.atlassian.net/browse/${x.key}?focusedCommentId=10042` }),
        });
      }],
    ];
  }

  function changes(text: string, source: "human" | "orchestrator"): Step[] {
    return [
      [100, (id) => {
        host.updateRun(id, { attention_reason: undefined });
        host.setState(id, "running", source === "human" ? "changes requested" : "message from the user");
        stage(id, "implement");
        host.setSession(id, implSession(id));
        host.updateRun(id, { gates_passed: false });
      }],
      [100, (id) => runner(id, { type: "message.user", source: "human", text })],
      [900, (id) => runner(id, { type: "message.assistant", text: "I made `--csv` and `--json` exclusive with an argparse group." })],
      [400, (id) => runner(id, { type: "tool.started", tool_use_id: `${id}-c${Date.now()}`, name: "Edit", input: { file_path: "src/billing/cli.py", old_string: "report.add_argument(\"--json\"", new_string: "fmt = report.add_mutually_exclusive_group()\n    fmt.add_argument(\"--json\"" } })],
      [300, (id) => addUsage(id, implSession(id), usage(12_000, 700, 0.1))],
      [100, (id) => runner(id, { type: "turn.ended", outcome: "success", usage: usage(12_000, 700, 0.1), num_turns: 2, duration_ms: 3_900 })],
      [100, (id) => stageEnd(id, { type: "stage.ended", stage: "implement", outcome: "passed" })],
    ];
  }

  // Builds the steps of a scenario for one run. The spec comes from the run's repo.
  function script(runId: string, scenario: Scenario): Step[] {
    use(runId);
    const fullToReview = [...prepare(), ...baseline(), ...implement(), ...gatesRound("fail"), ...fixRound(false), ...gatesRound("pass"), ...review()];
    switch (scenario) {
      case "full":
        return [...fullToReview, ...toEvaluate()];
      case "implement":
        return [...prepare(), ...baseline(), ...implement(true)];
      case "gates2":
        return [...prepare(), ...baseline(), ...implement(), ...gatesRound("fail"), ...fixRound(false), ...gatesRound("pass", true)];
      case "attention":
        return [
          ...prepare(),
          ...baseline(),
          ...implement(),
          ...gatesRound("fail"),
          ...fixRound(false),
          ...gatesRound("fail"),
          ...fixRound(false),
          ...gatesRound("fail"),
          ...fixRound(true),
          ...gatesRound("fail"),
          ...needsAttention(`The gates still fail after ${3} fix rounds: tests has 1 new failing test (${NEW_FAILURE}).`),
        ];
      case "refused":
        return [...prepare(), ...baseline(), ...implement(), ...refusedRound()];
      case "no_gates":
        return [...prepare(), ...baseline(), ...implement(), ...gatesRound("pass"), ...review(), ...toEvaluate()];
      case "review_answered":
      case "review_unchanged":
      case "review_blocked": {
        const again = scenario === "review_blocked";
        return [
          ...prepare(),
          ...baseline(),
          ...implement(),
          ...gatesRound("pass"),
          ...review(REVIEW_BLOCKER),
          ...reviewFix(REVIEW_BLOCKER, scenario === "review_unchanged"),
          ...gatesRound("pass", false, scenario === "review_unchanged"),
          ...(again ? [...review(REVIEW_BLOCKER), ...needsAttention("the reviewer still found 1 blocker(s) after 1 round(s) of fixes")] : [...review(), ...toEvaluate()]),
        ];
      }
      case "cost_limit": {
        const reason = (id: string) => `the cost limit of $${(host.getRun(id)?.limits?.max_cost_usd ?? 0).toFixed(2)} is reached`;
        return [
          ...prepare(),
          ...baseline(),
          ...implement(true),
          [200, (id) => addUsage(id, implSession(id), usage(610_000, 41_000, (host.getRun(id)?.limits?.max_cost_usd ?? 5) + 0.18))],
          [100, (id) => {
            runner(id, { type: "turn.ended", outcome: "interrupted", num_turns: 30, duration_ms: 210_000 });
            stageEnd(id, { type: "stage.ended", stage: "implement", outcome: "failed", reason: reason(id) });
            host.updateRun(id, { attention_reason: reason(id), cost_limit_reached: true });
            host.setState(id, "needs_attention", reason(id));
          }],
        ];
      }
      case "verify":
        return [...prepare(), ...skipBaseline(), ...verify()];
      case "verify_gates":
        return [...prepare(), ...baseline(), ...verify()];
      case "base_not_fetched": {
        const reason = (id: string) =>
          `could not fetch origin/main of repo ${host.getRun(id)?.repo ?? "repo"} (${BASE_FETCH_ERROR}). The run did not start. Fix the remote and start the run again, or start it with "Use the local copy if origin cannot be fetched" to work from this machine's local copy.`;
        return [
          [100, (id) => stage(id, "prepare")],
          [700, (id) => {
            const { spec, ticketKey } = m(id);
            runner(id, { type: "ticket.fetched", repo: spec.forge, number: spec.number, title: spec.title, body: spec.body, labels: spec.labels, url: issueUrl(spec), ticket_key: ticketKey });
            host.updateRun(id, { ticket_title: spec.title });
          }],
          [300, (id) => {
            stageEnd(id, { type: "stage.ended", stage: "prepare", outcome: "failed", reason: reason(id) });
            host.updateRun(id, { attention_reason: reason(id), base_not_fetched: true });
            host.setState(id, "needs_attention", reason(id));
          }],
        ];
      }
      case "remote_branch_found": {
        const reason = (id: string) =>
          `the branch ${host.getRun(id)?.follow_up_branch ?? `feature/${m(id).code}`} already exists on the origin of ${host.getRun(id)?.repo ?? "repo"} at ${REMOTE_SHA.slice(0, 12)} with the open pull request ${changeRequestUrl(m(id).spec)}; it holds 2 commits that the default branch does not have. The run did not start. Continue from that branch, use another branch name, or discard the run.`;
        return [
          [100, (id) => stage(id, "prepare")],
          [700, (id) => {
            const { spec, ticketKey } = m(id);
            runner(id, { type: "ticket.fetched", repo: spec.forge, number: spec.number, title: spec.title, body: spec.body, labels: spec.labels, url: issueUrl(spec), ticket_key: ticketKey });
            host.updateRun(id, { ticket_title: spec.title });
          }],
          [300, (id) => {
            stageEnd(id, { type: "stage.ended", stage: "prepare", outcome: "failed", reason: reason(id) });
            host.updateRun(id, { attention_reason: reason(id), remote_branch_found: true });
            host.setState(id, "needs_attention", reason(id));
          }],
        ];
      }
      case "delivered":
        return [...fullToReview, ...toEvaluate(), [500, (id) => orch(id, { type: "evaluation.recorded", decision: "approve", override: false, tree: m(id).tree })], ...deliver(true)];
    }
  }

  return {
    script,
    approve: (runId: string, override: boolean, tree: string, confirmed_disputes?: number[]): Step[] => {
      use(runId);
      m(runId).tree = tree;
      return [[0, (id) => orch(id, { type: "evaluation.recorded", decision: "approve", override, tree, ...(confirmed_disputes === undefined ? {} : { confirmed_disputes }) })], ...deliver()];
    },
    interrupt: (runId: string): Step[] => {
      use(runId);
      const open = host.getRun(runId)?.stage;
      return [
        [0, (id) => {
          runner(id, { type: "turn.ended", outcome: "interrupted", num_turns: 1, duration_ms: 1_000 });
          if (open) stageEnd(id, { type: "stage.ended", stage: open, outcome: "failed", reason: "interrupted by the user" });
        }],
        ...needsAttention("interrupted by the user"),
      ];
    },
    requestChanges: (runId: string, text: string): Step[] => {
      use(runId);
      if (host.getRun(runId)?.mode === "verify") {
        return [
          [0, (id) => {
            orch(id, { type: "evaluation.recorded", decision: "request_changes", text, override: false });
            stageEnd(id, { type: "stage.ended", stage: "evaluate", outcome: "skipped" });
          }],
          ...verify(text),
        ];
      }
      return [
        [0, (id) => {
          orch(id, { type: "evaluation.recorded", decision: "request_changes", text, override: false });
          stageEnd(id, { type: "stage.ended", stage: "evaluate", outcome: "skipped" });
        }],
        ...changes(text, "human"),
        ...gatesRound("pass"),
        ...review(),
        ...toEvaluate(),
      ];
    },
    message: (runId: string, text: string): Step[] => {
      use(runId);
      if (host.getRun(runId)?.mode === "verify") return [[0, (id) => stageEnd(id, { type: "stage.ended", stage: "evaluate", outcome: "skipped" })], ...verify(text)];
      return [...changes(text, "orchestrator"), ...gatesRound("pass"), ...review(), ...toEvaluate()];
    },
    useLocalCopy: (runId: string): Step[] => {
      use(runId);
      return [
        [0, (id) => {
          orch(id, { type: "evaluation.recorded", decision: "use_local_copy", override: false });
          host.updateRun(id, { attention_reason: undefined, base_not_fetched: undefined, allow_unfetched_base: true });
          host.setState(id, "queued", "continue from the local copy");
        }],
        ...prepare(BASE_FETCH_ERROR),
        ...baseline(),
        ...implement(),
        ...gatesRound("pass"),
        ...review(),
        ...toEvaluate(),
      ];
    },
    chooseBranch: (runId: string, choice: { branch: string } | { continued: true }): Step[] => {
      use(runId);
      return [
        [0, (id) => {
          orch(id, "branch" in choice ? { type: "evaluation.recorded", decision: "use_other_branch", override: false, branch: choice.branch } : { type: "evaluation.recorded", decision: "use_remote_branch", override: false });
          host.updateRun(id, { attention_reason: undefined, remote_branch_found: undefined });
          host.setState(id, "queued", "branch chosen");
        }],
        ...prepare(undefined, choice),
        ...baseline(),
        ...implement(),
        ...gatesRound("pass"),
        ...review(),
        ...toEvaluate(),
      ];
    },
    discard: (): Step[] => [
      [0, (id) => {
        orch(id, { type: "evaluation.recorded", decision: "discard", override: false });
        stageEnd(id, { type: "stage.ended", stage: "evaluate", outcome: "skipped", reason: "discarded" });
        host.updateRun(id, { attention_reason: undefined });
        host.setState(id, "discarded", "discarded by the user");
      }],
    ],
  };
}

export type Scenario = "full" | "implement" | "gates2" | "attention" | "refused" | "no_gates" | "review_answered" | "review_unchanged" | "review_blocked" | "delivered" | "cost_limit" | "verify" | "verify_gates" | "base_not_fetched" | "remote_branch_found";
