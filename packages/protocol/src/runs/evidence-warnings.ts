import { fewerPassed, shrunkSince, uncheckedGates, withoutRequired } from "./checked.ts";
import { matchPatch, splitPatch, unreadableCount } from "./patch.ts";
import { openDecisionIndexes, type DiffFile, type EvidencePack } from "./pipeline.ts";

// Every warning of an evidence pack, as typed kinds. The Evaluate page builds its warning rows from this list, and
// the automatic delivery decision stops on every kind that WARNING_STOPS marks, so the two cannot differ.

export const WARNING_KINDS = [
  "blocker_finding",
  "major_finding",
  "disputed_blocker",
  "no_review",
  "open_decision",
  "no_gates",
  "repo_no_gates",
  "baseline_broken",
  "constraint_failed",
  "check_incomplete",
  "fewer_tests_passed",
  "environment_changed",
  "change_got_smaller",
  "changed_during_gates",
  "touched_during_gates",
  "unreadable_change",
  "binary_file",
  "gitattributes_changed",
  "ignored_paths",
  "repo_setup_error",
  "repo_sandbox_opened",
  "issue_not_picked",
  "report_problems",
  "unfetched_base",
  "remote_branch",
  "branch_choice",
  "other_branch",
  "sandbox_opened",
  "gate_sandbox_off",
  "gate_sandbox_unreported",
  "gate_net_fallback",
  "gate_net_host",
  "gate_cache_shared",
  "gate_allow_opened",
  "policy_denials",
  "events_lost",
  "credential_in_change",
] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];

// true: the warning stops automatic delivery; false: the decision lists it as a note. The five kinds an operator sets
// on the worker or in the repo's gates.json entry (sandbox_opened, repo_sandbox_opened, gate_net_host,
// gate_cache_shared, gate_allow_opened) stop too: the condition is "no open warnings".
export const WARNING_STOPS: Readonly<Record<WarningKind, boolean>> = {
  blocker_finding: true,
  major_finding: true,
  disputed_blocker: true,
  no_review: true,
  open_decision: true,
  no_gates: true,
  repo_no_gates: true,
  baseline_broken: true,
  constraint_failed: true,
  check_incomplete: true,
  fewer_tests_passed: true,
  environment_changed: true,
  change_got_smaller: true,
  changed_during_gates: true,
  touched_during_gates: true,
  unreadable_change: true,
  binary_file: true,
  gitattributes_changed: true,
  ignored_paths: true,
  repo_setup_error: true,
  repo_sandbox_opened: true,
  issue_not_picked: true,
  report_problems: true,
  unfetched_base: true,
  remote_branch: true,
  branch_choice: true,
  other_branch: true,
  sandbox_opened: true,
  gate_sandbox_off: true,
  gate_sandbox_unreported: true,
  gate_net_fallback: true,
  gate_net_host: true,
  gate_cache_shared: true,
  gate_allow_opened: true,
  policy_denials: true,
  events_lost: true,
  credential_in_change: true,
};

// A kind this code does not know stops.
export const warningStops = (kind: string): boolean => (Object.hasOwn(WARNING_STOPS, kind) ? WARNING_STOPS[kind as WarningKind] : true);

export type WarningTone = "failed" | "attention" | "info";

export type EvidenceWarning = {
  kind: WarningKind;
  tone: WarningTone;
  // Workspace runs: the repo the warning is about.
  repo?: string;
  // The position in the list of the pack it is about: review.findings, report.open_decisions, unfetched_bases,
  // remote_branches, blockers_sent_to_fix, sandbox_rounds (of the pack, or of the entry of `repo`).
  index?: number;
  // unreadable_change: the files that cannot be read in full; binary_file: the binary files; events_lost: the events;
  // disputed_blocker: the blockers of the entry, 0 when the report of the review could not be read.
  // check_incomplete: the required gates in which no test passed and the repos with gates of which none is required.
  // fewer_tests_passed: the gates (FewerPassed); the tone is info when no gate is a clear case.
  // change_got_smaller: the number of the gate round whose change was too large.
  // credential_in_change: one warning per finding of credentials.found, `index` is its position there.
  count?: number;
};

// The run fields the list needs: whether the repo that has the issue is among the picked repos.
export type WarningRun = { repo: string; ticket?: { number?: number | undefined } | undefined };

const GITATTRIBUTES = /(?:^|\/)\.gitattributes$/i;

type PackDiff = { files: DiffFile[]; patch: string; truncated: boolean };

function diffWarnings(out: EvidenceWarning[], diff: PackDiff, repo: string | undefined): void {
  const at = repo === undefined ? {} : { repo };
  const unreadable = unreadableCount(diff, matchPatch(diff.files, splitPatch(diff.patch)));
  if (diff.truncated || unreadable > 0) out.push({ kind: "unreadable_change", tone: diff.truncated ? "attention" : "failed", ...at, count: unreadable });
  const binary = diff.files.filter((f) => f.binary).length;
  if (binary > 0) out.push({ kind: "binary_file", tone: "attention", ...at, count: binary });
  if (diff.files.some((f) => f.status !== "deleted" && GITATTRIBUTES.test(f.path))) out.push({ kind: "gitattributes_changed", tone: "attention", ...at });
}

// Rows that baseline_broken, no_gates and repo_no_gates do not name.
function uncheckedRows(pack: EvidencePack): number {
  const { latest } = pack;
  if (!pack.gates_configured || latest?.verdicts === undefined || latest.capture_error !== undefined) return 0;
  // No gate of such a repo ran, and the round says why.
  const stopped = latest.verdicts.filter((v) => (v.gate_id === "brt:diff-capture" || v.gate_id === "brt:setup" || v.gate_id === "brt:empty-diff") && v.verdict === "failed");
  if (stopped.some((v) => v.repo === undefined)) return 0;
  const configured = (repo: string | undefined) => repo === undefined || pack.repos?.find((r) => r.repo === repo)?.gates_configured !== false;
  const missing = withoutRequired(latest).filter((repo) => configured(repo) && !stopped.some((v) => v.repo === repo));
  return uncheckedGates(latest).filter((v) => v.verdict === "passed").length + missing.length;
}

export function evidenceWarnings(pack: EvidencePack, run: WarningRun): EvidenceWarning[] {
  const out: EvidenceWarning[] = [];
  const findings = pack.review?.findings ?? [];
  findings.forEach((f, index) => {
    if (f.severity === "blocker") out.push({ kind: "blocker_finding", tone: "failed", index });
  });
  findings.forEach((f, index) => {
    if (f.severity === "major") out.push({ kind: "major_finding", tone: "attention", index });
  });
  // Whatever the fix round changed, and also without one (disputeRefusal).
  (pack.blockers_sent_to_fix ?? []).forEach((sent, index) => out.push({ kind: "disputed_blocker", tone: "attention", index, count: sent.blockers.length }));
  const changed = pack.diff !== undefined || (pack.repos ?? []).some((r) => r.diff !== undefined);
  if (pack.review === undefined && changed) out.push({ kind: "no_review", tone: "attention" });
  for (const index of openDecisionIndexes(pack)) out.push({ kind: "open_decision", tone: "attention", index });
  if (!pack.gates_configured) out.push({ kind: "no_gates", tone: "attention" });
  const verdicts = pack.latest?.verdicts ?? [];
  if (verdicts.some((v) => v.verdict === "baseline_broken")) out.push({ kind: "baseline_broken", tone: "attention" });
  if (verdicts.some((v) => v.gate_id.startsWith("brt:constraint:") && v.verdict !== "passed")) out.push({ kind: "constraint_failed", tone: "failed" });
  const incomplete = uncheckedRows(pack);
  if (incomplete > 0) out.push({ kind: "check_incomplete", tone: "attention", count: incomplete });
  const fewer = fewerPassed(pack.latest, pack.baseline?.results);
  if (fewer.length > 0) out.push({ kind: "fewer_tests_passed", tone: fewer.some((f) => f.clear) ? "attention" : "info", count: fewer.length });
  if ((pack.environments ?? []).length > 0) out.push({ kind: "environment_changed", tone: "attention" });
  for (const repo of pack.repos ?? []) if ((repo.environments ?? []).length > 0) out.push({ kind: "environment_changed", tone: "attention", repo: repo.repo });
  const shrunk = shrunkSince(pack.rounds, pack.latest);
  if (shrunk !== undefined) out.push({ kind: "change_got_smaller", tone: "attention", index: shrunk });
  if (pack.changed_during_gates.length > 0) out.push({ kind: "changed_during_gates", tone: "attention" });
  for (const repo of pack.repos ?? []) if (repo.changed_during_gates.length > 0) out.push({ kind: "changed_during_gates", tone: "attention", repo: repo.repo });
  for (const repo of pack.touched_during_gates ?? []) out.push({ kind: "touched_during_gates", tone: "attention", repo });
  if (pack.repos === undefined) {
    if (pack.diff !== undefined) diffWarnings(out, pack.diff, undefined);
  } else {
    for (const repo of pack.repos) {
      if (repo.diff !== undefined) diffWarnings(out, repo.diff, repo.repo);
      if (repo.diff === undefined && repo.tree === undefined) continue;
      const at = { tone: "attention" as const, repo: repo.repo };
      if (!repo.gates_configured) out.push({ kind: "repo_no_gates", ...at });
      if (repo.setup_error !== undefined) out.push({ kind: "repo_setup_error", ...at });
      if ((repo.ignored ?? []).length > 0 || repo.ignored_incomplete === true) out.push({ kind: "ignored_paths", ...at });
      const opened = repo.sandbox_opened;
      if (opened && (opened.home_ro.length > 0 || opened.home_rw.length > 0 || opened.network_off)) out.push({ kind: "repo_sandbox_opened", ...at });
    }
  }
  const number = run.ticket?.number;
  if (pack.picked_repos !== undefined && number !== undefined && !pack.picked_repos.includes(run.repo)) out.push({ kind: "issue_not_picked", tone: "attention" });
  if (pack.report_problems.length > 0) out.push({ kind: "report_problems", tone: "attention" });
  (pack.unfetched_bases ?? []).forEach((base, index) => out.push({ kind: "unfetched_base", tone: "attention", index, ...(base.repo !== undefined ? { repo: base.repo } : {}) }));
  const remote = pack.remote_branches ?? [];
  remote.forEach((branch, index) => {
    if (!branch.found && branch.error === undefined) return;
    const refused = branch.found && branch.continued !== true && branch.fast_forward === false;
    out.push({ kind: "remote_branch", tone: refused ? "failed" : "attention", index, ...(branch.repo !== undefined ? { repo: branch.repo } : {}) });
  });
  (pack.branch_choices ?? []).forEach((_, index) => out.push({ kind: "branch_choice", tone: "info", index }));
  if (pack.other_branch !== undefined) out.push({ kind: "other_branch", tone: "attention" });
  sandboxWarnings(out, pack);
  if (pack.policy_denials.length > 0) out.push({ kind: "policy_denials", tone: "attention" });
  (pack.credentials?.found ?? []).forEach((hit, index) => out.push({ kind: "credential_in_change", tone: "failed", index, ...(hit.repo !== undefined ? { repo: hit.repo } : {}) }));
  if (pack.lost_events !== undefined) out.push({ kind: "events_lost", tone: "attention", count: pack.lost_events });
  return out;
}

function sandboxWarnings(out: EvidenceWarning[], pack: EvidencePack): void {
  if (pack.repos !== undefined) {
    for (const repo of pack.repos) if (repo.tree !== undefined) modeWarnings(out, repo, pack.latest?.round, { repo: repo.repo });
    return;
  }
  if (pack.sandbox_opened !== undefined) out.push({ kind: "sandbox_opened", tone: "attention" });
  modeWarnings(out, pack, pack.latest?.round, {});
}

function modeWarnings(out: EvidenceWarning[], from: Pick<EvidencePack, "sandbox_rounds" | "setup_sandbox">, last: number | undefined, at: { repo?: string }): void {
  const rounds = from.sandbox_rounds ?? [];
  rounds.forEach((round, index) => {
    if (round.gate_sandbox === false) out.push({ kind: "gate_sandbox_off", tone: "attention", ...at, index });
    if (round.gate_net_fallback === true) out.push({ kind: "gate_net_fallback", tone: "attention", ...at, index });
    if (round.gate_net === "host" && !round.network_off) out.push({ kind: "gate_net_host", tone: "attention", ...at, index });
    if ((round.gate_allow ?? []).length > 0 && !round.network_off) out.push({ kind: "gate_allow_opened", tone: "attention", ...at, index });
    if (round.gate_cache === "shared") out.push({ kind: "gate_cache_shared", tone: "attention", ...at, index });
  });
  if (from.setup_sandbox?.gate_net_fallback === true) out.push({ kind: "gate_net_fallback", tone: "attention", ...at });
  if (from.setup_sandbox?.gate_net === "host") out.push({ kind: "gate_net_host", tone: "attention", ...at });
  if ((from.setup_sandbox?.gate_allow ?? []).length > 0) out.push({ kind: "gate_allow_opened", tone: "attention", ...at });
  if (from.setup_sandbox?.gate_cache === "shared") out.push({ kind: "gate_cache_shared", tone: "attention", ...at });
  // The gates of the last round must say that they ran in the gate sandbox, in a workspace run those of each repo.
  if (last !== undefined && !rounds.some((round) => round.round === last && round.gate_sandbox !== undefined)) out.push({ kind: "gate_sandbox_unreported", tone: "attention", ...at });
}
