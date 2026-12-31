import { z } from "zod";
import { MergeLimits, MergeCode, MergeCommandId, MergeProject, ObjectId } from "./merge.ts";
import { MergeMethod } from "./auto-delivery.ts";
import { DeliveryStop } from "./earlier-delivery.ts";
import { RunBranchName, Timestamp } from "../models.ts";

// The base merge step (repo rule 6): the base branch moved during an automatic delivery, so the runner merges the new
// base commit into the delivered commit, inside the run workspace. It is never a merge into the base branch, and it
// pushes nothing. The server sends run.merge_base; the runner answers with one base.merged. A runner that knows the
// command, and gates.run with `base_merge`, says this capability in its hello.
export const BASE_MERGE = "base_merge";

export const BASE_MERGE_LIMITS = {
  // At most this many base merges per run; when the base moved once more, a person decides.
  per_run: 2,
  // Paths named in a base.merged that failed.
  paths: 20,
  path: 300,
  error: 500,
} as const;

export const BASE_MERGE_CODES: Readonly<Record<string, string>> = {
  conflict: "merging the new base into the run branch conflicts",
  base_moved: "the base branch moved again",
  base_rewritten: "the base branch was rewritten: its new commit does not contain the old one",
  not_open: "the change request of the delivered commit is not open any more",
  not_delivered: "the runner did not deliver this commit on this base for this run",
  nothing_left: "the new base already holds the change of the run",
  kit_file: "the new base has a file where the runner put a file of the workflow kit",
  session_at_work: "a session of the run is at work",
  run_untrusted: "the run workspace was changed where the runner does not allow it",
  message_refused: "the commit-msg hook of the workflow kit refused the message of the merge commit",
  stopped: "the run was stopped",
  command_seen: "the runner has already seen this command for another base merge, so it did nothing; the server may have been restored from a backup",
  failed: "the runner could not merge the new base into the run branch",
};

export const baseMergeCodeText = (code: string | undefined): string =>
  code !== undefined && Object.hasOwn(BASE_MERGE_CODES, code) ? (BASE_MERGE_CODES[code] as string) : (BASE_MERGE_CODES.failed as string);

// What run.merge_base and base_merge.requested name. from_base_sha: the base the delivered commit was judged on.
export const BaseMergeTarget = z.object({
  repo: MergeProject,
  branch: RunBranchName,
  // The delivered commit, the first parent of the new commit.
  commit_sha: ObjectId,
  from_base_sha: ObjectId,
  // The commit of the base branch that the forge named, the second parent.
  base_sha: ObjectId,
});
// The runner's refusal of a session or a delivery while it merges. The server knows it in a stored reason, which is no
// longer true once the runner has answered.
export const BASE_MERGE_AT_WORK = "the new base is being merged into the run branch; nothing else may use the clone now. Try again when it is done";

export type BaseMergeTarget = z.infer<typeof BaseMergeTarget>;

// What holds for the next decision from the decision this delivery began with: a later setting can only be stricter.
export const BaseMergeCarry = z.object({
  limits: MergeLimits,
  method: MergeMethod,
  // DeliveryDecision.settings_line of that decision.
  settings_line: z.number().int().nonnegative(),
  // The ids of the projects of the run in that decision, sorted.
  projects: z.array(z.string().max(100)).default([]),
});
export type BaseMergeCarry = z.infer<typeof BaseMergeCarry>;

export const BaseMergeResult = z.object({
  command_id: MergeCommandId,
  ok: z.boolean(),
  // As in the command.
  commit_sha: ObjectId,
  from_base_sha: ObjectId,
  base_sha: ObjectId,
  // ok: the new commit (parents: the delivered commit, then the base commit), its tree, and how many commits of the
  // base branch it brought in.
  merge_commit_sha: ObjectId.optional(),
  tree: ObjectId.optional(),
  base_commits: z.number().int().positive().optional(),
  // Not ok: a code of BASE_MERGE_CODES, and text of git or the runner, cut.
  code: MergeCode.optional(),
  error: z.string().max(BASE_MERGE_LIMITS.error).optional(),
  // base_moved: the commit of the base branch now.
  base_sha_now: ObjectId.optional(),
  // conflict and kit_file: the first BASE_MERGE_LIMITS.paths paths, and how many more there are.
  paths: z.array(z.string().max(BASE_MERGE_LIMITS.path)).max(BASE_MERGE_LIMITS.paths).optional(),
  paths_left_out: z.number().int().positive().optional(),
  // not_open: what the forge says of the change request of the delivered commit.
  stopped: DeliveryStop.optional(),
});
export type BaseMergeResult = z.infer<typeof BaseMergeResult>;

// The base merges of a run, for lists and marks: the base branch was merged into the run branch, never the other way.
export const RunBaseMerge = z.object({
  // Base merges that the runner finished.
  count: z.number().int().nonnegative(),
  // merging: the runner merges the new base into the run branch. checking: every check runs again on the new commit.
  // Absent: neither.
  now: z.enum(["merging", "checking"]).optional(),
  // The new base is merged into the run branch, and no gate round has captured that change yet: it cannot be approved.
  unchecked: z.literal(true).optional(),
});
export type RunBaseMerge = z.infer<typeof RunBaseMerge>;

// One base merge in the evidence.
export const EvidenceBaseMerge = z.object({
  at: Timestamp.optional(),
  // merging: no answer yet. merged: the new base is merged into the run branch. failed: it is not, for `code`.
  state: z.enum(["merging", "merged", "failed"]),
  from_base_sha: z.string(),
  base_sha: z.string(),
  delivered_commit: z.string(),
  commit: z.string().optional(),
  base_commits: z.number().int().positive().optional(),
  code: MergeCode.optional(),
  paths: z.array(z.string()).optional(),
  paths_left_out: z.number().int().positive().optional(),
  // The run does not wait for the answer any more, and none came: nobody knows whether the runner merged.
  unanswered: z.literal(true).optional(),
  // The gates on the new base alone. failed: at least one could not run there. Absent: they did not run.
  baseline: z.enum(["ran", "failed"]).optional(),
  // A person sent the run on after it, so the rounds and the decision are also about that later work.
  sent_on: z.literal(true).optional(),
  // The gate rounds after it, and the last decision (absent: none).
  rounds: z.array(z.object({ round: z.number().int().positive(), passed: z.boolean() })).default([]),
  decision: z.enum(["auto", "person"]).optional(),
});
export type EvidenceBaseMerge = z.infer<typeof EvidenceBaseMerge>;
