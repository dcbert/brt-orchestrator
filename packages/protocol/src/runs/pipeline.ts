import { z } from "zod";
import { AutoDeliveryActor, DeliveryDecision, DeliveryLook } from "../delivery/auto-delivery.ts";
import { EvidenceBaseMerge } from "../delivery/base-merge.ts";
import { BranchPush, TryCommands } from "../delivery/branch-push.ts";
import { redactStart } from "../wire/secrets.ts";
import { FixedConstraint, VerdictConstraint } from "./constraints.ts";
import { Plan, PlanAnswer } from "./plan-step.ts";
import { RunMerge } from "../delivery/merge.ts";
import { PickedRepos, RepoAlias, RepoTrees, TicketKey, Timestamp, Usage, WorkspaceName, changeRequestWords } from "../models.ts";
import { RunPreset } from "../projects/presets.ts";

// Order of a ticket run. The orchestrator moves a run from stage to stage; a session never does.
export const Stage = z.enum(["prepare", "baseline", "implement", "gates", "fix", "review", "evaluate", "deliver"]);
export type Stage = z.infer<typeof Stage>;

export const ChangeType = z.enum(["feat", "fix", "refactor", "test", "docs", "chore", "ci"]);
export type ChangeType = z.infer<typeof ChangeType>;

// The type of a ticket when the request names none. The server and the runner must agree: it names the branch.
export const ticketChangeType = (labels: readonly string[]): ChangeType => (labels.some((label) => label.toLowerCase() === "bug") ? "fix" : "feat");

// Branch prefix of a change type: feat -> feature, every other type is its own prefix.
export const branchPrefix = (type: ChangeType): string => (type === "feat" ? "feature" : type);

/**
 * agent-docs/gates.json in the worker's workspace: one entry per repo alias.
 * The user writes this file, so its commands are trusted and run with `bash -c` in the run workspace.
 * Every command gets BRT_OUT, a directory for its output files. A gate with parser "junit" must write
 * $BRT_OUT/junit.xml.
 */
export const GateSpec = z.object({
  id: z.string().regex(/^[\w.-]{1,60}$/),
  cmd: z.string().min(1),
  // Relative to the repo root.
  cwd: z.string().optional(),
  parser: z.enum(["junit"]).optional(),
  required: z.boolean().default(true),
  timeout_ms: z.number().int().positive().default(900_000),
});
export type GateSpec = z.infer<typeof GateSpec>;

export const SetupStep = z.object({
  cmd: z.string().min(1),
  cwd: z.string().optional(),
  timeout_ms: z.number().int().positive().default(900_000),
});

/**
 * What the gate sandbox opens for one repo, on top of the worker's own settings. Paths are folders relative to
 * the home folder of the runner's user. The runner refuses known logins and known program folders, not every
 * secret: what is named here is open to code that an agent wrote. Unknown keys are refused, so a misspelt name
 * does not look like a setting.
 */
export const RepoSandbox = z.strictObject({
  // More folders that setup and gate commands may read.
  home_ro: z.array(z.string().min(1)).max(32).optional(),
  // More folders that setup and gate commands may write (tool caches).
  home_rw: z.array(z.string().min(1)).max(32).optional(),
  // false: the gates of this repo run without the network. It cannot give the network on a worker that turns it
  // off. Setup always has it.
  network: z.boolean().optional(),
});
export type RepoSandbox = z.infer<typeof RepoSandbox>;

// What the sandbox settings of a repo asked for when the run was prepared, after the runner's check. A folder
// that is refused later in the run is still listed. Paths are relative to the home folder.
export const SandboxOpened = z.object({
  home_ro: z.array(z.string()).default([]),
  home_rw: z.array(z.string()).default([]),
  // The repo turned the network off for its gates on a worker that gives it.
  network_off: z.boolean().default(false),
});
export type SandboxOpened = z.infer<typeof SandboxOpened>;

// What prepare found on the origin of a clone for the branch of the run, before any work. The clone still starts
// at the default branch.
export const RemoteBranch = z.object({
  // true: origin already has the branch. false: it has not, or it could not be checked (then `error` says why).
  found: z.boolean(),
  // The commit of the branch on origin.
  sha: z.string().optional(),
  // true: the runner fetched the branch to origin/<branch> in the clone, so a session can read it.
  fetched: z.boolean().optional(),
  // true: the branch is in the history of the base, so the push of the delivery moves it forward and the open change
  // request gets the new title and body. false: the branch holds other commits, and the push (never forced) is refused.
  // Absent: not known (not fetched, or a runner older than this field).
  fast_forward: z.boolean().optional(),
  // The open change request whose head is the branch, when the forge was asked and has one.
  change_request_url: z.string().optional(),
  // Why the branch, or the change requests of the branch, could not be checked.
  error: z.string().optional(),
  // true: a person chose to continue this branch, so the local branch of the run starts at `sha` (the base_ref of the
  // clone is origin/<branch>) and the push of the delivery moves it forward.
  continued: z.literal(true).optional(),
  // The commits of the branch that the default branch does not have (git rev-list --count base..branch), when it was
  // fetched. With `continued` they are part of the change request but not of the run's diff.
  ahead: z.number().int().nonnegative().optional(),
});
export type RemoteBranch = z.infer<typeof RemoteBranch>;

// Where an instruction file, a skill or an agent definition of a run came from: the repo itself, the worker's kit
// (its AGENTS.md, CLAUDE.md, .claude/agents and .claude/skills), or a list of the kit's agent-docs/skills.json.
export const ContextSource = z.enum(["repo", "kit", "declared_global", "declared_repo"]);
export type ContextSource = z.infer<typeof ContextSource>;

const ContextFile = z.object({ path: z.string(), sha256: z.string(), bytes: z.number().int().nonnegative() });

// One thing a session of the run is told: an instruction file, a skill folder or an agent definition.
export const ContextItem = z.object({
  kind: z.enum(["instruction", "skill", "agent"]),
  // The file name, or the name of the skill.
  name: z.string(),
  source: ContextSource,
  // From the folder where the sessions start; a kit document of a one-repo run sits above it ("../AGENTS.md").
  path: z.string(),
  // Workspace runs: the clone that holds it. Absent: the folder where the sessions start, or above it.
  repo: RepoAlias.optional(),
  // Of the file. A skill: of the list of its files with their hashes. Empty when the runner could not read it.
  sha256: z.string(),
  bytes: z.number().int().nonnegative(),
  // The text of the file; a skill: of its SKILL.md. Absent when it was not read.
  text: z.string().optional(),
  // true: `text` is cut or left out at a size limit. The hash is of the whole file.
  truncated: z.literal(true).optional(),
  // Skills: every file of the folder.
  files: z.array(ContextFile).optional(),
  // Why something of it was not read (a link, not a regular file, too large).
  note: z.string().optional(),
});
export type ContextItem = z.infer<typeof ContextItem>;

// A skill of the kit that the run did not get: a source that wins has a skill of the same name.
export const ContextSkipped = z.object({ name: z.string(), source: ContextSource, repo: RepoAlias.optional(), reason: z.string() });
export type ContextSkipped = z.infer<typeof ContextSkipped>;

// What the sessions of a run are told, as the runner found it right after it prepared the workspace.
export const AgentContext = z.object({
  items: z.array(ContextItem),
  skipped: z.array(ContextSkipped).optional(),
  // true: there was more than the runner lists.
  incomplete: z.literal(true).optional(),
});
export type AgentContext = z.infer<typeof AgentContext>;

// What the push of the delivery will do to a run branch that was already on origin. The runner, the prompts and the
// web say it with the same words.
export function remoteBranchPushText(check: RemoteBranch, forge: string | undefined): string {
  if (check.fast_forward === true || check.continued === true) {
    const request = check.change_request_url === undefined ? "" : `, and its open ${changeRequestWords(forge).long} will get the new title and body`;
    return `the push of the delivery will move that branch forward${request}`;
  }
  if (check.fast_forward === false) return "the push of the delivery will be refused while that branch holds other commits";
  return "the push of the delivery will be refused if that branch holds commits that the base does not have";
}

// What a person must know before approving a run that continues a branch on origin: the earlier commits of that branch
// go into the change request without being in the run's diff, and an open change request gets the run's title and body.
export function continuedBranchText(check: RemoteBranch, forge: string | undefined): string {
  const commits =
    check.ahead === undefined
      ? "This branch may already have commits that are not on the default branch. They are part of the change request and are not shown in this diff."
      : check.ahead === 0
        ? "This branch had no commits that are not on the default branch."
        : check.ahead === 1
          ? "This branch already had 1 commit that is not on the default branch. It is part of the change request and is not shown in this diff."
          : `This branch already had ${check.ahead} commits that are not on the default branch. They are part of the change request and are not shown in this diff.`;
  const words = changeRequestWords(forge);
  const request = check.change_request_url === undefined ? "" : ` Its open ${words.long} ${check.change_request_url} gets the title and the body of this run, in place of its own.`;
  return `${commits}${request}`;
}

// How gate and setup commands with the network reach it: through the runner's gate proxy, without the worker's
// loopback and own addresses (proxy), or in the worker's own network namespace (host).
export const GateNet = z.enum(["proxy", "host"]);
export type GateNet = z.infer<typeof GateNet>;
// The worker's writable home folders in the gate sandbox: a copy per run on top of the worker's (overlay), an empty
// folder per run (empty), or the worker's folders, shared by all runs (shared).
export const GateCache = z.enum(["overlay", "empty", "shared"]);
export type GateCache = z.infer<typeof GateCache>;

// How setup or gate commands in the gate sandbox reached the network and the tool caches.
export const GateSandboxMode = z.object({
  gate_net: GateNet.optional(),
  // true: the worker asked for the proxy and fell back to its own network because the proxy did not work.
  gate_net_fallback: z.boolean().optional(),
  gate_cache: GateCache.optional(),
  // What the worker opens to gates and setup besides the public internet (BRT_SANDBOX_GATE_ALLOW). Absent: nothing.
  gate_allow: z.array(z.string()).optional(),
});
export type GateSandboxMode = z.infer<typeof GateSandboxMode>;

// What one gate round reported of the gate sandbox (gates.finished.sandbox_opened and gate_sandbox).
export const SandboxRound = SandboxOpened.extend({
  round: z.number().int().nonnegative(),
  // false: the gates of the round ran without the gate sandbox. Absent: the round did not say.
  gate_sandbox: z.boolean().optional(),
  // With the gate sandbox: how its gates reached the network and the caches. Absent: a runner older than these fields.
  gate_net: GateNet.optional(),
  // true: the worker asked for the proxy and fell back to its own network because the proxy did not work.
  gate_net_fallback: z.boolean().optional(),
  gate_cache: GateCache.optional(),
  // What the worker opens to gates and setup besides the public internet (BRT_SANDBOX_GATE_ALLOW). Absent: nothing.
  gate_allow: z.array(z.string()).optional(),
});
export type SandboxRound = z.infer<typeof SandboxRound>;

export const RepoGates = z.object({
  // Run once in a new run workspace, before the baseline (install dependencies, build).
  setup: z.array(SetupStep).default([]),
  gates: z.array(GateSpec).default([]),
  sandbox: RepoSandbox.optional(),
  // How a person starts the change to try it, e.g. "npm run dev". Shown on the evaluation; BRT never runs it.
  start: z.string().min(1).max(500).optional(),
});
export type RepoGates = z.infer<typeof RepoGates>;

// The longest timer of Node.js. A longer one ends at once.
export const MAX_TIMEOUT_MS = 2_147_483_647;
const FileTimeout = GateSpec.shape.timeout_ms.unwrap().max(MAX_TIMEOUT_MS).default(GateSpec.shape.timeout_ms.parse(undefined));

// An entry as a person writes it. Stricter than RepoGates, which also reads the entry that an older run kept.
export const RepoGatesEntry = RepoGates.extend({
  setup: z.array(SetupStep.extend({ timeout_ms: FileTimeout })).default([]),
  gates: z
    .array(
      GateSpec.extend({
        // The runner empties the folder of this name before the gate.
        id: GateSpec.shape.id.refine((id) => id !== "." && id !== "..", 'a gate id cannot be "." or ".."'),
        timeout_ms: FileTimeout,
      }),
    )
    .default([]),
});

export const GatesFile = z.record(z.string(), RepoGatesEntry);
export type GatesFile = z.infer<typeof GatesFile>;

// A setting that would allow what the gate sandbox denied. where "gates.json": the repo's entry, key `sandbox`;
// where "worker": a variable of the runner. The runner names a folder only when its own check would accept it.
export const SandboxSetting = z.object({
  where: z.enum(["gates.json", "worker"]),
  // sandbox.home_ro, sandbox.home_rw, sandbox.network or BRT_SANDBOX_GATE_NET.
  name: z.string(),
  // The value to add (a folder relative to the home folder) or to set.
  value: z.string(),
  // Set when the folder is already in this list of the repo's entry and must move from it (home_ro to home_rw).
  move_from: z.string().optional(),
});
export type SandboxSetting = z.infer<typeof SandboxSetting>;

/**
 * Why a gate that did not pass may have failed because of the gate sandbox. Evidence for the human only: it
 * never changes the status of the gate. The gate's output picks the paths and hosts; the runner then checks a
 * path itself, after the failure, on the worker and inside the same sandbox. The output is written by code an
 * agent wrote, so `target` is untrusted: it names something the sandbox really denies, not something the gate
 * really needed.
 *   hidden      the path exists on the worker and the sandbox hides it
 *   read_only   the folder is writable on the worker and read-only in the sandbox
 *   no_network  the gate ran without the network and its output has a name or connect error
 * certainty "checked": the runner's own check found the denial (for no_network: the network was off); it does not
 * show that the gate used the path. "rule": the path lies in a folder the runner always hides (a login, its own
 * files); only that folder is named, and the runner does not check what exists inside it. "guess": the check
 * could not run, the kind comes from the error text only, and no setting is offered.
 */
export const SandboxHint = z.object({
  kind: z.enum(["hidden", "read_only", "no_network"]),
  certainty: z.enum(["checked", "rule", "guess"]),
  // A path (under the home folder written as ~/...) or a host. Absent when the output names no host.
  target: z.string().optional(),
  settings: z.array(SandboxSetting).default([]),
  // Why no setting is offered, when none is.
  no_setting: z.string().optional(),
});
export type SandboxHint = z.infer<typeof SandboxHint>;

// What the runner measured for one gate in one round. Round 0 is the baseline on the base commit.
export const GateResult = z.object({
  // Workspace runs: the alias of the repo the gate ran for. Absent: the one repo of the run.
  repo: RepoAlias.optional(),
  gate_id: z.string(),
  round: z.number().int().nonnegative(),
  required: z.boolean(),
  // error: the gate gave no result (timeout, missing junit file, spawn failure, or without a junit parser the exit code
  // 126 or 127).
  status: z.enum(["passed", "failed", "error"]),
  exit_code: z.number().int().nullable(),
  duration_ms: z.number().int().nonnegative(),
  // Last part of stdout and stderr together.
  output_tail: z.string(),
  // Only with parser "junit": names of failing and erroring tests, sorted, as `classname::name`.
  failing_tests: z.array(z.string()).optional(),
  tests_total: z.number().int().nonnegative().optional(),
  // Tests that ran and did not fail; a skipped one is not counted. Absent: a runner older than this field.
  tests_passed: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  // Only for a gate that did not pass in the gate sandbox: what the sandbox denied that the output points at.
  sandbox_hints: z.array(SandboxHint).optional(),
});
export type GateResult = z.infer<typeof GateResult>;

/**
 * The orchestrator's decision for one gate of a round, against the baseline.
 *   passed            exit code 0, or (junit) no failing test name that the baseline does not have, and the
 *                     baseline exited non-zero too
 *   failed            anything else
 *   baseline_broken   the gate failed now and on the baseline, and nothing can tell old from new: it names no failing
 *                     test, or no test of it passed on either side (new_failures then has the names that the baseline
 *                     does not have). A baseline with status error is none: the gate is then failed. It does not
 *                     block, checks nothing, and is shown to the human
 */
export const GateVerdict = z.object({
  // Workspace runs: the repo of the gate. Absent there for a check about the whole run (brt:empty-diff, brt:diff-size).
  repo: RepoAlias.optional(),
  gate_id: z.string(),
  required: z.boolean(),
  verdict: z.enum(["passed", "failed", "baseline_broken"]),
  // Failing test names that the baseline does not have.
  new_failures: z.array(z.string()).default([]),
  // Tests that failed on the baseline and pass now.
  fixed: z.array(z.string()).default([]),
  // Only on a row brt:constraint:<node id>.
  constraint: VerdictConstraint.optional(),
});
export type GateVerdict = z.infer<typeof GateVerdict>;

type GateName = { repo?: string | undefined; gate_id: string };

// The same gate of the same repo, for example a result and its baseline. Absent repo: the one repo of the run.
export const sameGate = (a: GateName, b: GateName): boolean => a.gate_id === b.gate_id && a.repo === b.repo;

/**
 * Why a failure of this gate has nothing to be compared with, in words. A baseline that could not run says nothing about
 * the base commit, so it is none. Undefined: there is a baseline, or the row is a check of the orchestrator itself.
 */
export function noBaselineReason(gate: GateName, baseline: readonly GateResult[]): string | undefined {
  if (gate.gate_id.startsWith("brt:")) return undefined;
  const result = baseline.find((b) => sameGate(b, gate));
  if (result === undefined) return "has no result on the base commit";
  return result.status === "error" ? "could not run on the base commit" : undefined;
}

// One gate of one repo as one string. A repo alias has no "/", so the key cannot be read two ways.
export const gateKey = (gate: GateName): string => (gate.repo === undefined ? gate.gate_id : `${gate.repo}/${gate.gate_id}`);

export const DiffFile = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  // renamed only: the path before the rename. Absent from a runner older than this field.
  old_path: z.string().optional(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  binary: z.boolean().default(false),
});
export type DiffFile = z.infer<typeof DiffFile>;

export const Finding = z.object({
  severity: z.enum(["blocker", "major", "minor", "note"]),
  title: z.string().min(1),
  detail: z.string().default(""),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  // Workspace runs: the alias of the repo the finding is about, when it is about one. Only used to group findings.
  repo: z.string().optional(),
  // Runs with an approved plan: the reviewer says that the finding is a difference from it. "unread": it said
  // something that BRT cannot read as yes or no.
  plan_difference: z
    .unknown()
    .transform((value): boolean | "unread" | undefined => {
      if (value === undefined || value === null) return undefined;
      const word = String(value).toLowerCase();
      return word === "true" ? true : word === "false" ? false : "unread";
    })
    .optional(),
});
export type Finding = z.infer<typeof Finding>;

/**
 * The implement session ends each turn with one fenced ```json block of this shape. The orchestrator
 * parses it; nothing in it decides a stage.
 */
export const HOW_TO_TRY_LIMITS = { steps: 20, chars: 500 } as const;

// Text of an agent: cut and redacted where it is read, only ever shown, and part of no decision.
const howToTry = (steps: readonly string[]): string[] => steps.slice(0, HOW_TO_TRY_LIMITS.steps * 5).map((step) => redactStart(step).text.replace(/[\n\r\v\f\u0085\u2028\u2029]+/g, " ").trim().slice(0, HOW_TO_TRY_LIMITS.chars)).filter((step) => step !== "").slice(0, HOW_TO_TRY_LIMITS.steps);

export const PLAN_CHANGE_LIMITS = { entries: 30, chars: 1000 } as const;
export const PLAN_CHANGE_UNREAD = "BRT could not read an entry that the agent gave here.";

// An entry that cannot be read, or that is left out, is said in the list itself: a shorter list reads as fewer
// differences. Reading a result again gives the same result.
function planChanges(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const all: unknown[] = Array.isArray(value) ? value : [value];
  const fits = all.length <= PLAN_CHANGE_LIMITS.entries;
  const kept = (fits ? all : all.slice(0, PLAN_CHANGE_LIMITS.entries - 1)).map((entry) => {
    if (typeof entry !== "string") return PLAN_CHANGE_UNREAD;
    const { text } = redactStart(entry);
    const cut = " (shortened)";
    return text.length <= PLAN_CHANGE_LIMITS.chars ? text : text.slice(0, PLAN_CHANGE_LIMITS.chars - cut.length) + cut;
  });
  return fits ? kept : [...kept, `BRT left out the rest: ${all.length - kept.length} more entries are not shown.`];
}

export const SessionReport = z.object({
  summary: z.string().min(1),
  // Lowercase subject without type prefix and without trailing period. The orchestrator adds `type(KEY-n): `.
  commit_subject: z.string().optional(),
  // Choices the session made where it would have asked a human.
  open_decisions: z.array(z.string()).default([]),
  // Short forms for a quick read; they never replace the full text. A wrong value is dropped, so it cannot spoil the report.
  headline: z.string().optional().catch(undefined),
  // One entry per entry of open_decisions, same order. Read it only when both lists have the same length.
  open_decisions_short: z.array(z.string()).optional().catch(undefined),
  // How a person tries the change by hand, one step per entry. Absent: nothing to try, or an older report.
  how_to_try: z.array(z.string()).transform(howToTry).optional().catch(undefined),
  // Runs with an approved plan: where the session says it left the plan.
  plan_changes: z.unknown().transform(planChanges).optional(),
  // One entry per entry of open_decisions, same order: the id of the plan question it is about, such as "Q2", else empty.
  open_decisions_plan: z.array(z.string().catch("")).optional().catch(undefined),
  // One entry per entry of open_decisions, same order: true when the agent says that it is about a choice the person
  // asked to change. It only names the entry on the page: nothing is closed by it.
  open_decisions_after_request: z.array(z.boolean().catch(true)).optional().catch([true]),
});
export type SessionReport = z.infer<typeof SessionReport>;

export const DecisionAnswer = z.enum(["accept", "change"]);
export type DecisionAnswer = z.infer<typeof DecisionAnswer>;

// An open decision of a report and what a person answered. report: which report of the run, from 1, in stored order.
// entry: the position in its open_decisions, from 0.
export const DecisionEntry = z.object({
  report: z.number().int().positive(),
  entry: z.number().int().nonnegative(),
  decision: z.string(),
  open: z.boolean(),
  answer: DecisionAnswer.optional(),
  text: z.string().optional(),
  by: AutoDeliveryActor.optional(),
  at: z.string().optional(),
  // Only with open: true. The person accepted this entry, word for word, in the report `report`, and asked for no change
  // of it since. The page keeps that answer. The automatic delivery does not: for it the entry is open.
  kept: z.object({ report: z.number().int().positive(), by: AutoDeliveryActor.optional(), at: z.string().optional() }).optional(),
  // Entries of a report that came after one the person acted on. new: not in such a report. changed: new, and the agent
  // says that it is about a choice the person asked to change. unchanged: the person asked for a change, and the text is
  // the same. Absent: none of these.
  since: z.enum(["new", "changed", "unchanged"]).optional().catch(undefined),
});
export type DecisionEntry = z.infer<typeof DecisionEntry>;

/**
 * The positions in report.open_decisions that no person answered. The entries of the latest report have the highest
 * number in `decisions`. A pack without `decisions` has every entry open.
 */
export function openDecisionIndexes(pack: { report?: { open_decisions: readonly string[] } | undefined; decisions?: readonly DecisionEntry[] | undefined }): number[] {
  const latest = Math.max(0, ...(pack.decisions ?? []).map((d) => d.report));
  const answered = new Set((pack.decisions ?? []).filter((d) => d.report === latest && !d.open).map((d) => d.entry));
  return (pack.report?.open_decisions ?? []).map((_, index) => index).filter((index) => !answered.has(index));
}

/** The positions of openDecisionIndexes that a person still has to answer: without the entries that keep an earlier answer. */
export function askedDecisionIndexes(pack: Parameters<typeof openDecisionIndexes>[0]): number[] {
  const latest = Math.max(0, ...(pack.decisions ?? []).map((d) => d.report));
  const kept = new Set((pack.decisions ?? []).filter((d) => d.report === latest && d.kept !== undefined).map((d) => d.entry));
  return openDecisionIndexes(pack).filter((index) => !kept.has(index));
}

// The review session ends with one fenced ```json block of this shape.
export const ReviewReport = z.object({
  summary: z.string().default(""),
  findings: z.array(Finding).default([]),
});
export type ReviewReport = z.infer<typeof ReviewReport>;

// The blockers of one review that the orchestrator sent to a fix round, of a review that decided nothing (not_sent), or of one that went to a person (not_sent and to_person). It
// proves no fix: the agent may reject a finding, and a later review is not told of it. later_reviews has every valid review after that round, with how many blockers it
// reported, the same or others.
export const BlockersSentToFix = z.object({
  // The number of the entry, from 1 over the whole run: a confirmation names it. fix_rounds of the pack does not count them.
  fix: z.number().int().positive(),
  // The number of the review that reported the blockers, from 1 over the whole run.
  review: z.number().int().positive(),
  blockers: z.array(Finding),
  later_reviews: z.array(z.object({ review: z.number().int().positive(), blockers: z.number().int().nonnegative() })).default([]),
  // true: a capture after the fix round has the tree (or trees) that the review blocked: the round changed nothing, or
  // later work of the run took its change back. It stays true. Absent: not known. Only shown: no value takes the need for
  // a confirmation away.
  same_tree: z.boolean().optional(),
  // No fix round got them.
  not_sent: z.literal(true).optional(),
  // Only with not_sent: the run used the review and stopped for a person, who sent it on.
  to_person: z.literal(true).optional(),
  // Only with not_sent: the report could not be read, so `blockers` is empty and nobody knows whether there was one.
  unreadable: z.literal(true).optional(),
});
export type BlockersSentToFix = z.infer<typeof BlockersSentToFix>;

// use_local_copy: only on a run stopped because the default branch could not be fetched (Run.base_not_fetched). The
// server sends run.start again with allow_unfetched_base.
// use_remote_branch and use_other_branch: only on a run stopped because the run branch is already on origin
// (Run.remote_branch_found). The server sends run.start again with from_remote_branch, or with the other `branch`.
export const EvaluationDecision = z.enum(["approve", "request_changes", "discard", "use_local_copy", "use_remote_branch", "use_other_branch"]);
export type EvaluationDecision = z.infer<typeof EvaluationDecision>;

export const GateRound = z.object({
  round: z.number().int().nonnegative(),
  results: z.array(GateResult),
  // Absent for the baseline round and while a round is running.
  verdicts: z.array(GateVerdict).optional(),
  passed: z.boolean().optional(),
  // gates.finished.capture_error of the round.
  capture_error: z.string().optional(),
  // gates.finished.gates_hash of the round (one-repo runs), and per repo of the round (workspace runs).
  gates_hash: z.string().optional(),
  repo_gates_hashes: z.array(z.object({ repo: RepoAlias, gates_hash: z.string() })).optional(),
});
export type GateRound = z.infer<typeof GateRound>;

const EvidenceDelivery = z.object({
  ok: z.boolean(),
  commit_sha: z.string().optional(),
  pr_url: z.string().optional(),
  failed_step: z.string().optional(),
  error: z.string().optional(),
  // Whole delivery of a workspace run: delivery.finished.failed_at.
  failed_at: z.string().optional(),
  // One repo of a workspace run: its change request is still a draft (delivery.finished.draft).
  draft: z.boolean().optional(),
  // true: the runner reported a link that is not a change request of this repo's project; it is not shown as a link.
  link_refused: z.literal(true).optional(),
  // One repo of a workspace run: the result is of an earlier approved tree of the repo, not of the tree shown now,
  // which is not delivered yet.
  stale: z.literal(true).optional(),
});

// A Python environment that the gates made in the clone and that is not as the gates left it.
export const EnvironmentNote = z.object({
  // Relative to the clone.
  folder: z.string(),
  // Files in it that changed in this run and not by a normal install of the gates, relative to the folder. At most 10.
  files: z.array(z.string()),
  more: z.literal(true).optional(),
  // Why it could not be compared. no_state: it was there before the runner saw what the gates left.
  not_compared: z.enum(["too_large", "no_state", "unreadable"]).optional(),
});
export type EnvironmentNote = z.infer<typeof EnvironmentNote>;

// One repo of a workspace run in the evidence pack: a repo of the last capture, or one that has a change request
// from an earlier delivery of the run.
export const EvidenceRepo = z.object({
  // Alias of workflow.env.
  repo: RepoAlias,
  // The project on the forge (FORGE_PROJECT_PATTERN).
  project: z.string().optional(),
  // What this repo opened of the gate sandbox (PreparedRepo.sandbox_opened). The sandbox_opened of the pack is
  // absent in a workspace run.
  sandbox_opened: SandboxOpened.optional(),
  // As sandbox_rounds and setup_sandbox of the pack, for this repo. Absent: its runner did not report them.
  sandbox_rounds: z.array(SandboxRound).optional(),
  setup_sandbox: GateSandboxMode.optional(),
  base_sha: z.string().optional(),
  // The tree that an approval would deliver for this repo. Absent when the repo is not in the last capture.
  tree: z.string().optional(),
  diff: z
    .object({ files: z.array(DiffFile), added: z.number().int(), removed: z.number().int(), patch: z.string(), truncated: z.boolean() })
    .optional(),
  // false: the repo changed and has no entry in gates.json, so nothing mechanical checked its change.
  gates_configured: z.boolean(),
  // Paths of this repo that changed while its gates ran. They are not delivered.
  changed_during_gates: z.array(z.string()).default([]),
  // Set when the runner could not capture the change of this repo in the last round.
  capture_error: z.string().optional(),
  // From the capture of this repo (diff.captured.ignored): paths that ignore rules new since the base hide from the diff.
  ignored: z.array(z.string()).optional(),
  ignored_incomplete: z.literal(true).optional(),
  // As environments of the pack, for this repo.
  environments: z.array(EnvironmentNote).optional(),
  // Set when a setup command of this repo failed in the last round, so no gate of it ran: the command and where.
  setup_error: z.string().optional(),
  // true: the repo has a change request from an earlier delivery and is not in the last capture. The approval does
  // not cover it and the runner does not close it.
  no_longer_changed: z.literal(true).optional(),
  // true: the repo is not part of the change any more, and an earlier delivery pushed the run branch to its origin
  // without opening a change request. Nothing deletes that branch.
  branch_without_change_request: z.literal(true).optional(),
  // The last delivery result of this repo. pr_url is also set when only an earlier try opened the change request.
  delivery: EvidenceDelivery.optional(),
});
export type EvidenceRepo = z.infer<typeof EvidenceRepo>;

/**
 * Everything the human needs for the one evaluation. The server builds it from the stored events of the
 * run with a pure function, so it can be rebuilt at any time.
 */
// A memory node that the orchestrator put into a prompt of the run (memory.served). Title, kind and status are read
// from the node store when the pack is built: "deleted" when the node is gone, and then title and kind are absent;
// "unknown" when the store could not be read.
export const EvidenceMemoryServed = z.object({
  node_id: z.string(),
  stage: Stage,
  round: z.number().int().positive().optional(),
  via: z.enum(["prompt", "tool"]),
  status: z.enum(["active", "retired", "deleted", "unknown"]),
  repo: RepoAlias.optional(),
  workspace: WorkspaceName.optional(),
  kind: z.string().optional(),
  title: z.string().optional(),
});
export type EvidenceMemoryServed = z.infer<typeof EvidenceMemoryServed>;

// A constraint check that was fixed for the run (constraints.fixed). Title and status are read from the node store when the
// pack is built, as in EvidenceMemoryServed. The check is the one the run used.
export const EvidenceConstraint = FixedConstraint.extend({
  status: z.enum(["active", "retired", "deleted", "unknown"]),
  title: z.string().optional(),
  // The node was changed after the run fixed its checks.
  changed_since: z.literal(true).optional(),
});
export type EvidenceConstraint = z.infer<typeof EvidenceConstraint>;

// Added lines of a captured patch that have the shape of a known credential. Never the text itself. Absent: none was
// found, which does not say that there is none. earlier_round: the gate round of an earlier version of the change that
// had it and the change as it is now does not; the patch of that round stays stored.
export const EvidenceCredentials = z.object({
  found: z.array(
    z.object({
      repo: z.string().optional(),
      path: z.string(),
      line: z.number().int().nonnegative(),
      kind: z.string(),
      earlier_round: z.number().int().nonnegative().optional(),
    }),
  ),
  left_out: z.number().int().positive().optional(),
});
export type EvidenceCredentials = z.infer<typeof EvidenceCredentials>;

export const EvidencePack = z.object({
  run_id: z.string(),
  // Runs with a plan step, once a person decided: the approved plan with its answers, or that there is none.
  plan_step: z
    .object({ number: z.number().int().positive(), decision: z.enum(["approve", "without"]), plan: Plan.optional(), answers: z.array(PlanAnswer).optional(), by: AutoDeliveryActor.optional(), at: z.string().optional() })
    .optional(),
  ticket: z
    // key: set when the ticket is named by a key such as PROJ-123; number is then the number part of it.
    // No number: the person typed the task (Run.task).
    .object({ repo: z.string(), number: z.number().int().optional(), key: TicketKey.optional(), title: z.string(), body: z.string(), url: z.string().optional() })
    .optional(),
  // The instructions of the human who started the run, when given.
  instructions: z.string().optional(),
  // Run.preset. Absent: the run has none and is "Full".
  preset: RunPreset.optional(),
  // The instruction files, skills and agent definitions the sessions got, from workspace.prepared. Absent: the
  // workspace is not prepared yet, or its runner is older than the list.
  agent_context: AgentContext.optional(),
  branch: z.string().optional(),
  base_sha: z.string().optional(),
  diff: z
    .object({ files: z.array(DiffFile), added: z.number().int(), removed: z.number().int(), patch: z.string(), truncated: z.boolean() })
    .optional(),
  // false when the repo has no entry in gates.json: nothing mechanical checked this run.
  gates_configured: z.boolean(),
  // Set when the repo's entry in gates.json changed the gate sandbox for this run: everything that a gate round
  // reported (gates.finished.sandbox_opened) put together, else what workspace.prepared said.
  sandbox_opened: SandboxOpened.optional(),
  // Every gate round that reported its sandbox, in round order. Absent: no round did (a runner older than the
  // report), and sandbox_opened is from workspace.prepared.
  sandbox_rounds: z.array(SandboxRound).optional(),
  // How the setup steps of the run reached the network and the caches in the gate sandbox (the last step that said).
  // Absent: no setup step ran in the gate sandbox, or a runner older than these fields.
  setup_sandbox: GateSandboxMode.optional(),
  baseline: GateRound.optional(),
  // The last round that ran after a change. Earlier rounds are in `rounds`.
  latest: GateRound.optional(),
  rounds: z.array(GateRound).default([]),
  // true only when the last verdict passed AND it is about the last captured tree: no session turn and no
  // new capture came after it.
  gates_passed: z.boolean(),
  // The tree that an approval would deliver. Absent when no round ran after a change.
  tree: z.string().optional(),
  // Paths that changed while the gates of the last round ran. They are not delivered.
  changed_during_gates: z.array(z.string()).default([]),
  // Environments of the gates that changed between the gate rounds, or that could not be compared. One-repo runs.
  environments: z.array(EnvironmentNote).optional(),
  fix_rounds: z.number().int().nonnegative(),
  report: SessionReport.optional(),
  // setup and start of gates.json. Absent: none, or an older runner.
  try_commands: z.array(TryCommands).optional(),
  // Ticket runs that a person can push, or did push, the branch of.
  branch_push: BranchPush.optional(),
  // Why the branch of this run cannot be pushed before the approval. Absent: it can, or the run is past that.
  branch_push_refusal: z.string().optional(),
  // The open decisions of the latest report, and every answered one of earlier reports. Absent: there are none, or the
  // pack is older than the field.
  decisions: z.array(DecisionEntry).optional(),
  // The last review, until new work of a stage or a new base ends it. It stays after a turn that no stage started, and
  // gates_passed is then false.
  review: ReviewReport.optional(),
  // One entry per fix round that answered the blockers of a review, and per review with a blocker or an unreadable report
  // that decided nothing, in order. Absent: none, or an older server.
  blockers_sent_to_fix: z.array(BlockersSentToFix).optional(),
  // Set when the last message of a session had no valid json block.
  report_problems: z.array(z.string()).default([]),
  // Same problems, with the stage of the session that wrote the bad report.
  report_problem_details: z.array(z.object({ stage: Stage, problem: z.string() })).default([]),
  policy_denials: z.array(z.object({ name: z.string(), reason: z.string(), stage: Stage.optional() })).default([]),
  // How many runner events of the run the server lost, as after a restore from a backup. Absent: none that it knows of.
  lost_events: z.number().int().positive().optional(),
  credentials: EvidenceCredentials.optional(),
  // Sum over all sessions of the run.
  usage: Usage.optional(),
  // A run with a cost limit that waits for its person: what is left of the limit for another round. No session starts with
  // less than min_usd. enough_usd: the limit that a refusal advises. last_round_usd: what the last round cost, from its
  // implement session to its last review. Absent: no limit, the run does not wait, or an older server.
  next_round: z.object({ left_usd: z.number(), min_usd: z.number(), enough_usd: z.number(), last_round_usd: z.number().optional() }).optional(),
  commit_title: z.string().optional(),
  // The type in commit_title and where it comes from. chosen: at the start of the run. label: a label of the issue.
  // default: nobody chose one and no label asks for another. branch: the name of the branch.
  commit_type: z.object({ type: ChangeType, from: z.enum(["chosen", "label", "default", "branch"]).catch("branch") }).optional(),
  delivery: EvidenceDelivery.optional(),
  // Ticket runs: the branch of the run on origin as prepare found it, one entry per repo (`repo` is set in a
  // workspace run). Absent: the runner did not report it.
  remote_branches: z.array(RemoteBranch.extend({ repo: RepoAlias.optional() })).optional(),
  // The repos whose default branch could not be fetched, so the run started from the machine's local copy (a person
  // agreed to that). How far behind origin that copy is cannot be known: origin was not reached. Absent: every base was fetched.
  unfetched_bases: z.array(z.object({ repo: RepoAlias.optional(), base_ref: z.string(), base_sha: z.string(), error: z.string().optional() })).optional(),
  // What the person chose, in order, each time prepare stopped because the run branch was already on origin:
  // use_remote_branch (continue that branch) or use_other_branch with the name they gave. Absent: never asked.
  branch_choices: z.array(z.object({ decision: z.enum(["use_remote_branch", "use_other_branch"]), branch: z.string().optional() })).optional(),
  // The run was prepared on another branch than it should be. sent: the server sent this name (a follow-up run, or a name a
  // person gave). Else the runner makes the name, and this is the one the ticket gives. Absent: the right branch.
  other_branch: z.object({ expected: z.string(), sent: z.literal(true).optional() }).optional(),
  // The fields below are set only for a workspace run. There `diff`, `tree` and `base_sha` above are absent, the gate
  // rounds hold the results of all repos (each row names its `repo`), and `delivery` is the result of the whole delivery.
  workspace: WorkspaceName.optional(),
  repos: z.array(EvidenceRepo).optional(),
  // The trees that an approval would deliver: one per repo of the last capture. Approve sends exactly these.
  trees: RepoTrees.optional(),
  // Repos without a change at the last capture that a gate wrote to (gates.finished.touched). Not delivered.
  touched_during_gates: z.array(RepoAlias).optional(),
  // The repos the run cloned (workspace.prepared.repos), in their order. Absent before the run is prepared.
  workspace_repos: z.array(RepoAlias).optional(),
  // Run.picked_repos: the person who started the run picked these repos. Absent: the run took every repo of the workspace.
  picked_repos: PickedRepos.optional(),
  // A typed task: the date of the base commit, which was not fetched.
  base_date: z.string().optional(),
  // A typed task whose approved change is kept as a patch file (GET /api/runs/:id/change). branch and base_sha are those
  // of the commit; local_source as in workspace.prepared. path and expires_at as in delivery.finished.kept.
  kept: z.object({ file: z.string(), bytes: z.number().int(), branch: z.string(), base_sha: z.string(), local_source: z.string().optional(), path: z.string().optional(), expires_at: z.string().optional() }).optional(),
  // The comment on the ticket after the delivery (ticket.commented). Absent when none was written.
  ticket_comment: z
    .object({
      ok: z.boolean(),
      tracker: z.string(),
      ticket: z.string(),
      url: z.string().optional(),
      error: z.string().optional(),
      // True only when every failed ticket.commented of the run had not_written: nothing reached the tracker.
      not_written: z.boolean().optional(),
    })
    .optional(),
  // The memory nodes the sessions of the run were shown, in the order they were served. Absent: none.
  memory_served: z.array(EvidenceMemoryServed).optional(),
  // The constraint checks of the run. Absent: none.
  constraints: z.array(EvidenceConstraint).optional(),
  // Per prompt that had notes: how many more could have gone in but did not fit (memory.served left_out). Absent: none.
  memory_left_out: z.array(z.object({ stage: Stage, round: z.number().int().positive().optional(), count: z.number().int().positive() })).optional(),
  // The last delivery.decided of the run: whether it could have been delivered without a person, with every check.
  // shadow true: only recorded, nothing acted on it. Absent: no decision was recorded (also for runs stored before it).
  delivery_decision: DeliveryDecision.optional(),
  // When the server stored that decision.
  delivery_decided_at: Timestamp.optional(),
  // As on the run: Run.delivered_by, Run.merge and Run.looked_at.
  delivered_by: z.literal("auto").optional(),
  merge: RunMerge.optional(),
  // The base merges of an automatic delivery, in order. Absent: none. base_sha, baseline and diff are then those of the
  // last base that was merged in, so they show the change of the run alone.
  base_merges: z.array(EvidenceBaseMerge).optional(),
  looked_at: DeliveryLook.optional(),
});
export type EvidencePack = z.infer<typeof EvidencePack>;
