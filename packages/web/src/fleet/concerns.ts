import { CHECKS_PREFLIGHT_ID, readsKeys, type Machine, type PreflightCheck } from "@brt/protocol";
import { gatesProblems, leftOut } from "./preflight.ts";
import { confines } from "./sandbox.ts";

export interface RunScope {
  repos: readonly string[];
  kind: "ticket" | "prompt";
  verify: boolean;
  // A ticket run with a typed task.
  typed?: boolean;
}

// What a run with a typed task never uses: the tracker, the forge and the remote of the repo.
const NOT_FOR_TYPED: ReadonlySet<string> = new Set(["tracker", "fetch", "origin_head", CHECKS_PREFLIGHT_ID]);

// Whether a failed preflight check matters for this run. A check of a repo matters for that repo only; the gates checks
// have their own notice. The git identity is for the commit of a delivery, which a verify-only run never makes; the
// tracker is read for a ticket only, so a prompt run does not need it. Every other check, and any check this page does
// not know, counts.
export function checkApplies(check: PreflightCheck, run: RunScope): boolean {
  if (check.id === "gates") return false;
  if (run.typed === true && NOT_FOR_TYPED.has(check.id)) return false;
  if (check.repo !== undefined) return run.repos.includes(check.repo);
  if (check.id === "git_identity") return !run.verify;
  if (check.id === "tracker") return run.kind === "ticket";
  return true;
}

export const failedChecks = (m: Machine, run: RunScope) => (m.preflight === undefined ? [] : m.preflight.checks.filter((c) => c.status === "failed" && checkApplies(c, run)));

// A login that a person left out in the setup step, and that this run needs.
export const leftOutChecks = (m: Machine, run: RunScope) => (m.preflight === undefined ? [] : leftOut(m.preflight).filter((c) => checkApplies(c, run)));

// Whether an issue number cannot be read: the repo is on no forge, or GitHub has no login there. A Jira worker reads
// keys, and its tracker has a message of its own.
export const cannotReadIssue = (m: Machine, repo: string): boolean =>
  m.local_repos?.includes(repo) === true || (!readsKeys(m) && m.preflight?.checks.some((c) => c.id === "tracker" && (c.status === "failed" || c.left_out === true)) === true);

// Why the machine a run would start on is not a calm choice: the same conditions as safetyWarnings, for that machine
// only, in short words. The warning list under the box says them in full.
export function startConcerns(m: Machine, run: RunScope): string[] {
  const out: string[] = [];
  if (m.sandbox === undefined) out.push("sandbox not reported");
  else if (!confines(m.sandbox)) out.push("not confined");
  if (failedChecks(m, run).length > 0) out.push("preflight failed");
  else if (leftOutChecks(m, run).length > 0) out.push("no GitHub login");
  return out;
}

// The run is not verified there, or stops in prepare: what GatesNotice warns about.
const gatesStopOrSkip = (m: Machine, repo: string): boolean => {
  const { none, invalid } = gatesProblems([m], repo);
  return none.length + invalid.length > 0;
};

// Whether an advisor rule keeps a run away from this machine: a page warns about the machine for this run.
export const isUnfit = (m: Machine, run: RunScope & { usesGates: boolean }): boolean =>
  startConcerns(m, run).length > 0 || (m.traffic !== undefined && m.traffic.ended_at === undefined) || (run.usesGates && run.repos.some((r) => gatesStopOrSkip(m, r)));
