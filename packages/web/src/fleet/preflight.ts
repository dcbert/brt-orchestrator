import { brtCommand, COMPOSE, CONTENT_PREFLIGHT_ID, gatesAliasProblem, preflightStatus, RepoAlias, type Machine, type Preflight, type PreflightCheck } from "@brt/protocol";

const LABELS: Record<string, string> = { claude_code: "Claude Code", git_version: "Git version", git_identity: "Git identity", tracker: "Tracker", repos: "REPOS", checkout: "Checkout", fetch: "Fetch", origin_head: "origin/HEAD", gates: "Gates", checks_read: "PR checks", content: "Files" };

export const checkLabel = (check: PreflightCheck): string => `${LABELS[check.id] ?? check.id}${check.repo !== undefined ? ` ${check.repo}` : ""}`;

const RANK = { failed: 0, warn: 1, ok: 2, skipped: 3 } as const;

// Failed first, then warnings; the order of the runner inside each group.
export const problems = (preflight: Preflight): PreflightCheck[] =>
  preflight.checks.filter((check) => check.status === "failed" || check.status === "warn").sort((a, b) => RANK[a.status] - RANK[b.status]);

// What a person left out in the setup step: shown, and never as a problem.
export const leftOut = (preflight: Preflight): PreflightCheck[] => preflight.checks.filter((check) => check.left_out === true && check.status === "skipped");

export function preflightSummary(preflight: Preflight): string {
  const count = `${preflight.checks.length} ${preflight.checks.length === 1 ? "check" : "checks"}`;
  const failed = preflight.checks.filter((check) => check.status === "failed").length;
  const warned = preflight.checks.filter((check) => check.status === "warn").length;
  if (preflightStatus(preflight) === "ok") return `No problem found in ${count}`;
  const parts = [failed > 0 ? `${failed} failed` : "", warned > 0 ? `${warned} ${warned === 1 ? "warning" : "warnings"}` : ""].filter(Boolean);
  return `${parts.join(", ")} of ${count}`;
}

export const NO_GATES = "no gates defined: runs will not be verified";

// The runner command that writes a gates.json entry for a repo from a template, then runs the doctor.
// Without a repo: with a placeholder. null: the name is no repo alias, so it must not get into a command that is copied.
// compose: every machine that the command is for runs in the Docker install of compose.yaml.
export const isCompose = (machines: readonly Machine[]): boolean => machines.length > 0 && machines.every((m) => m.capabilities.includes(COMPOSE));
export const gatesInitCommand = (repo?: string, compose = false): string | null => runnerCommand("gates-init", repo, compose);
export const runnerCommand = (name: "gates-init" | "doctor", repo = "<repo>", compose = false): string | null =>
  repo === "<repo>" || RepoAlias.safeParse(repo).success ? brtCommand("runner", `${name} ${repo}`, compose) : null;

// Why this page cannot help to give the repo gates.
export function gatesNameProblem(repo: string): string | null {
  const refused = gatesAliasProblem(repo);
  if (refused !== null) return `The gates cannot be set up: ${refused} agent-docs/gates.json. Give the repo another alias on the worker.`;
  return RepoAlias.safeParse(repo).success ? null : `The gates of ${JSON.stringify(repo)} cannot be set up here: a repo alias has only letters, digits, _ . or -, at most 100 characters. Correct the alias on the worker.`;
}

// unknown: the machine has sent no preflight yet, or its runner is older than the gates check. Never read as none.
export type RepoGatesState = { state: "ok" | "none" | "invalid" | "unknown"; message?: string };

export function repoGates(machine: Machine, repo: string): RepoGatesState {
  // Newer than the preflight, which runs once an hour: a check result proves that the repo has an entry with gates. One
  // that could not run says nothing about a refused entry.
  const checked = machine.doctor?.repos.find((found) => found.repo === repo);
  const check = machine.preflight?.checks.find((item) => item.id === "gates" && item.repo === repo);
  if (checked !== undefined && (checked.state !== "could_not_run" || check?.status !== "failed")) return { state: "ok" };
  if (check === undefined) return { state: "unknown" };
  const state = check.status === "ok" ? "ok" : check.status === "failed" ? "invalid" : check.status === "warn" ? "none" : "unknown";
  return { state, message: check.message };
}

// What a run on the repo does not get (submodules, Git LFS files), once per text, as the machines report it.
export const missingContent = (machines: readonly Machine[], repo: string): string[] => [
  ...new Set(machines.flatMap((m) => (m.preflight?.checks ?? []).filter((check) => check.id === CONTENT_PREFLIGHT_ID && check.repo === repo).map((check) => check.message))),
];

// The machines among these whose gates for the repo are missing or refused, and whether no machine reported at all.
export function gatesProblems(machines: readonly Machine[], repo: string): { none: Machine[]; invalid: Machine[]; unknown: boolean } {
  const states = machines.map((m) => [m, repoGates(m, repo).state] as const);
  return {
    none: states.filter(([, state]) => state === "none").map(([m]) => m),
    invalid: states.filter(([, state]) => state === "invalid").map(([m]) => m),
    unknown: states.length > 0 && states.every(([, state]) => state === "unknown"),
  };
}
