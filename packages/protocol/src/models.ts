import { z } from "zod";

export const PROTOCOL_VERSION = 1;

export const Id = z.string().min(1).max(200);
export const Timestamp = z.iso.datetime();

// "terminal": a session a person started by hand in a terminal on a worker. The orchestrator only watches it.
export const RunKind = z.enum(["prompt", "ticket", "terminal"]);
export type RunKind = z.infer<typeof RunKind>;

// What a prompt or ticket run may do. "verify": the session is read-only, and the pipeline runs no fix round, no
// review and no delivery; the run ends with the report of the session. Absent: "full", also for runs stored before it.
export const RunMode = z.enum(["full", "verify"]);
export type RunMode = z.infer<typeof RunMode>;

export const isVerifyOnly = (run: { mode?: RunMode | undefined }): boolean => run.mode === "verify";

export const RunState = z.enum([
  "queued",
  "preparing",
  "running",
  "needs_attention",
  "needs_input",
  "to_evaluate",
  "delivering",
  // The change request of an automatic delivery is open and the server waits until the runner has merged it. No session
  // or gate works, so it holds no slot.
  "merging",
  "delivered",
  "discarded",
  "failed",
  // A terminal session that is over. There is nothing to evaluate or deliver.
  "ended",
]);
export type RunState = z.infer<typeof RunState>;

export const FINAL_RUN_STATES: ReadonlySet<RunState> = new Set<RunState>(["failed", "discarded", "delivered", "ended"]);

export const isFinalRunState = (state: RunState): boolean => FINAL_RUN_STATES.has(state);

export const Limits = z.object({
  max_cost_usd: z.number().positive().optional(),
  max_turns: z.number().int().positive().optional(),
  max_wall_ms: z.number().int().positive().optional(),
});
export type Limits = z.infer<typeof Limits>;

export const Usage = z.object({
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cache_read_tokens: z.number().int().nonnegative().default(0),
  cache_creation_tokens: z.number().int().nonnegative().default(0),
  // Client-side estimate from Claude Code, not a billing figure.
  cost_usd_estimate: z.number().nonnegative().optional(),
  // true: part of a turn is missing, because the session ended before Claude Code reported the turn. The tokens
  // count what was seen of it, the cost does not; the real figures are at least these.
  incomplete: z.boolean().optional(),
});
export type Usage = z.infer<typeof Usage>;

// A ticket named by a key, such as PROJ-123 in Jira: project part, a dash, the number. The key reaches branch
// names and command lines, so nothing else is accepted.
export const TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,8}$/;
export const TicketKey = z.string().regex(TICKET_KEY_PATTERN, "a ticket key is like PROJ-123: uppercase letters, digits or _, a dash, a number");

// "PROJ-123" -> { project: "PROJ", number: 123 }, or null when it is not a ticket key.
export function splitTicketKey(key: string): { project: string; number: number } | null {
  if (!TICKET_KEY_PATTERN.test(key)) return null;
  const dash = key.lastIndexOf("-");
  return { project: key.slice(0, dash), number: Number(key.slice(dash + 1)) };
}

// A branch name that a person typed for a ticket run. It reaches git command lines, a push and the forge CLI, so the
// rule is stricter than git's: segments of letters, digits, _ . -, joined by "/".
export const RUN_BRANCH_PATTERN = /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/;
// Names a run branch never gets, in any case: default and long-lived branches. The runner also refuses the default
// branch of the repo.
export const PROTECTED_BRANCHES = ["head", "main", "master", "develop", "development", "trunk", "staging", "production", "release", "gh-pages"];

const RESERVED_REF_PREFIXES = ["refs", "origin", "head"];

// Why `name` cannot be the branch of a ticket run, or null.
export function runBranchProblem(name: string): string | null {
  if (name.length === 0 || name.length > 100) return "a branch name has 1 to 100 characters";
  if (!RUN_BRANCH_PATTERN.test(name)) return "a branch name has letters, digits, _ . or -, in parts joined by /, and each part starts with a letter or a digit";
  if (name.includes("..") || name.endsWith(".") || name.split("/").some((part) => part.endsWith(".lock"))) return 'a branch name may not hold "..", end with "." or have a part that ends with ".lock"';
  if (PROTECTED_BRANCHES.includes(name.toLowerCase())) return `${name} is a protected branch name`;
  // A local branch origin/main would make the ref origin/main ambiguous, and git takes the local branch.
  if (RESERVED_REF_PREFIXES.includes((name.split("/")[0] ?? "").toLowerCase())) return `a branch name may not start with ${name.split("/")[0]}/: git would read it as another ref`;
  return null;
}

export const RunBranchName = z.string().superRefine((name, ctx) => {
  const problem = runBranchProblem(name);
  if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
});

// A project on the forge: owner/name on GitHub, group/name or group/subgroup/name on GitLab.
export const FORGE_PROJECT_PATTERN = /^[\w.-]+(?:\/[\w.-]+)+$/;

// The name of a forge as FORGE of workflow.env gives it: "github", "gitlab". A string, not an enum, so a runner with
// a new forge does not make its events unreadable for an older server.
export const ForgeName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

export type ChangeRequestWords = {
  // "PR" or "MR".
  short: string;
  // "pull request" or "merge request".
  long: string;
  // "Pull request" or "Merge request".
  title: string;
};

// How the UI and the server name the change request of a run. Absent forge: GitHub, as for runs stored before the
// forge was recorded.
export function changeRequestWords(forge: string | undefined): ChangeRequestWords {
  if (forge === "gitlab") return { short: "MR", long: "merge request", title: "Merge request" };
  return { short: "PR", long: "pull request", title: "Pull request" };
}

// The name of a workspace: the folder on a worker that holds several repos side by side. It reaches paths and
// messages, so nothing else is accepted.
export const WORKSPACE_NAME_PATTERN = /^[A-Za-z0-9][\w.-]{0,99}$/;
export const WorkspaceName = z.string().regex(WORKSPACE_NAME_PATTERN, "a workspace name has letters, digits, _ . or -, at most 100 characters");

// The alias of a repo in REPOS of workflow.env, as the per-repo fields of a workspace run carry it. It is one path
// segment: no slash, and not "." or "..".
export const REPO_ALIAS_PATTERN = /^(?!\.{1,2}$)[\w.-]{1,100}$/;
export const RepoAlias = z.string().regex(REPO_ALIAS_PATTERN, "a repo alias has letters, digits, _ . or -, at most 100 characters");

// Longest repo (or workspace) name a ticket lookup carries.
export const MAX_LOOKUP_REPO = 200;

// A label a schedule looks for. No comma: the forge reads it as a list.
export const ScheduleLabel = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .regex(/^[^,\p{Cc}\p{Cf}]+$/u, "a label has no comma and no control character");

// The most tickets one list of a runner holds.
export const MAX_LISTED_TICKETS = 200;

// The repos a person picked for a workspace run: each an alias of REPOS, at least one, none twice. Absent: every repo.
export const MAX_PICKED_REPOS = 200;
export const PickedRepos = z
  .array(RepoAlias)
  .min(1, "pick at least one repo")
  .max(MAX_PICKED_REPOS)
  .refine((repos) => new Set(repos).size === repos.length, "a repo is picked twice");
export type PickedRepos = z.infer<typeof PickedRepos>;

// One repo of a workspace run with the git tree of its captured change.
export const RepoTree = z.object({ repo: RepoAlias, tree: z.string().min(1) });
export type RepoTree = z.infer<typeof RepoTree>;

// The trees of the changed repos of a workspace run: each repo at most once.
export const RepoTrees = z.array(RepoTree).refine((trees) => new Set(trees.map((t) => t.repo)).size === trees.length, "a repo is listed twice");
export type RepoTrees = z.infer<typeof RepoTrees>;

// true when both lists name the same repos with the same trees, in any order.
export function sameRepoTrees(a: readonly RepoTree[], b: readonly RepoTree[]): boolean {
  if (a.length !== b.length) return false;
  const trees = new Map(a.map((t) => [t.repo, t.tree]));
  return trees.size === a.length && b.every((t) => trees.get(t.repo) === t.tree) && new Set(b.map((t) => t.repo)).size === b.length;
}

// A ticket is named by its number in the repo's tracker (a GitHub issue) or by a key. Exactly one of the two.
export const TicketRef = z
  .object({
    number: z.number().int().positive().optional(),
    key: TicketKey.optional(),
    // The project on the forge (FORGE_PROJECT_PATTERN). The runner knows it (workflow.env) and reports it in ticket.fetched.
    repo: z.string().regex(FORGE_PROJECT_PATTERN).optional(),
  })
  .refine((ref) => (ref.number === undefined) !== (ref.key === undefined), "a ticket has a number or a key, not both");
export type TicketRef = z.infer<typeof TicketRef>;

// How the UI and messages name a ticket: PROJ-123 for a key, #12 for a number.
export const ticketLabel = (ref: { number?: number | undefined; key?: string | undefined }): string => ref.key ?? `#${ref.number ?? "?"}`;

// The runner's preflight: checks of the worker's setup that a run would otherwise meet late. It only reports; it never
// stops the runner. `id` is a string (git_version, git_identity, tracker, repos, fetch, origin_head, gates), so a new check leaves a
// frame valid; a status that a server does not know reads as "warn". `gates` of a repo: ok (gates.json gives it gates),
// warn (no gates, so its runs are not verified) or failed (gates.json or its sandbox settings are refused). A runner
// that sends no `gates` check for a repo is older: whether the repo has gates is unknown.
export const PREFLIGHT_STATUSES = ["ok", "warn", "failed", "skipped"] as const;
// A `warn` for a repo with submodules or Git LFS files, which a run does not get. No such check: nothing found.
export const CONTENT_PREFLIGHT_ID = "content";
export const MAX_PREFLIGHT_MESSAGE = 2000;
export const MAX_PREFLIGHT_CHECKS = 500;
export const PreflightCheck = z.object({
  id: z.string().min(1).max(40),
  // The alias of the repo the check is about. Absent: a check of the worker.
  repo: z.string().max(200).optional(),
  status: z.enum(PREFLIGHT_STATUSES).catch("warn"),
  message: z.string().max(MAX_PREFLIGHT_MESSAGE),
  // With "skipped": a person left this out in the setup step. No problem of the machine, but a run that needs it fails.
  left_out: z.boolean().optional(),
});
export type PreflightCheck = z.infer<typeof PreflightCheck>;
export const Preflight = z.object({
  finished_at: Timestamp,
  duration_ms: z.number().int().nonnegative(),
  checks: z.array(PreflightCheck).max(MAX_PREFLIGHT_CHECKS),
});
export type Preflight = z.infer<typeof Preflight>;

// What the gates doctor found for one repo: its setup and gates, run once by the runner on a new clone. Only fixed texts
// and gate ids of the runner, never output of a command or a path. A state that a server does not know reads as
// could_not_run.
export const DOCTOR_STATES = ["passed", "failed", "could_not_run"] as const;
export const MAX_DOCTOR_REPOS = 500;
export const MAX_DOCTOR_GATES = 100;
export const RepoDoctor = z.object({
  repo: z.string().max(200),
  state: z.enum(DOCTOR_STATES).catch("could_not_run"),
  // The required gates that did not pass.
  failing_gates: z.array(z.string().max(60)).max(MAX_DOCTOR_GATES).optional(),
  reason: z.string().max(200).optional(),
  finished_at: Timestamp,
});
export type RepoDoctor = z.infer<typeof RepoDoctor>;
// `repos` holds only results for the gates entry the repo has now; a repo with gates that is not in it was not checked
// yet. enabled false: switched off on the worker. It only warns: no run and no delivery decision reads it.
export const MachineDoctor = z.object({ enabled: z.boolean(), repos: z.array(RepoDoctor).max(MAX_DOCTOR_REPOS) });
export type MachineDoctor = z.infer<typeof MachineDoctor>;

// The worst status of a preflight: failed, then warn, then ok. Skipped checks count as ok.
export function preflightStatus(preflight: Pick<Preflight, "checks">): "ok" | "warn" | "failed" {
  if (preflight.checks.some((check) => check.status === "failed")) return "failed";
  return preflight.checks.some((check) => check.status === "warn") ? "warn" : "ok";
}
