import { z } from "zod";
import { MaxChangedLines, MaxFiles, MergeMethod, ProtectedPaths, type RepoOnDefault } from "./auto-delivery.ts";
import { FORGE_PROJECT_PATTERN, Id, RepoAlias, RunBranchName, Timestamp } from "../models.ts";
import { ProtectionAnswer } from "./protection.ts";

// The merge step (repo rule 6 (b) and (c)): the runner merges the change request it delivered, through the forge, at
// exactly the commit it delivered, with a merge commit by default. The server sends change_request.merge; the runner
// answers with one merge.finished. A runner that knows the command says this capability in its hello. No variable on
// the worker turns it on or off.
export const MERGE = "merge";

// The runner can take part in the automatic delivery of a run that changes several repos: it reported the origin and the
// gate sandbox of each repo, keeps one revert per repo, and writes the ticket comment with the state of each repo.
export const WORKSPACE_MERGE = "workspace_merge";

export const MERGE_LIMITS = {
  repos: 20,
  // Text of the forge (an error, a refusal) is cut to this many characters.
  error: 500,
  // Paths named in a refusal for a protected path.
  paths: 20,
  path: 300,
  parents: 8,
} as const;

export const ObjectId = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/, "not a full git object id");

// A project path on the forge: owner/name or group/subgroup/name, bounded, with no segment of only dots.
export const MergeProject = z
  .string()
  .max(255)
  .regex(FORGE_PROJECT_PATTERN)
  .refine((path) => path.split("/").every((segment) => !/^\.+$/.test(segment)), "a segment of the project is only dots");

// Echoed in merge.finished, so a server can match an answer to the command it sent.
export const MergeCommandId = Id;

export const MergeKind = z.enum(["delivery", "revert"]);
export type MergeKind = z.infer<typeof MergeKind>;

// The size limit and the protected paths of the repo, as the decision used them. The runner compares them with the
// change request's changed files as the forge lists them at the delivered commit; the built-in protected paths
// (BUILTIN_PROTECTED_PATHS) always count as well.
export const MergeLimits = z.object({
  max_changed_lines: MaxChangedLines,
  max_files: MaxFiles,
  protected_paths: ProtectedPaths,
});
export type MergeLimits = z.infer<typeof MergeLimits>;

// One change request to merge. `repo` is the project on the forge, from the server's bound project: the runner merges
// only when it is the project of the run's own record.
export const MergeTarget = z.object({
  repo: MergeProject,
  branch: RunBranchName,
  commit_sha: ObjectId,
  base_sha: ObjectId,
  method: MergeMethod.default("merge"),
  // true: the base branch must be protected on the forge with at least one required check that binds the runner's login.
  require_protection: z.boolean(),
  limits: MergeLimits,
});
export type MergeTarget = z.infer<typeof MergeTarget>;

// merged: the forge merged it (now or before, by this runner). waiting: the forge's checks have not all passed yet,
// nothing was done. refused: nothing was done, with a code. not_tried: another repo of the same command stopped the
// merge first. unknown: the runner sent the merge call and cannot tell whether the forge merged.
// A state a newer runner adds is kept as its word: a reader treats only exactly "merged" as merged, and any word it
// does not know as "not known", never as merged.
export const MERGE_REPO_STATES = ["merged", "waiting", "refused", "not_tried", "unknown"] as const;
export type KnownMergeRepoState = (typeof MERGE_REPO_STATES)[number];
const StateWord = z.string().regex(/^[a-z_]{1,20}$/);
export const MergeRepoState = StateWord;
export type MergeRepoState = string;
// The state of the whole command: merged when every repo is merged; unknown when one repo is unknown; waiting when
// nothing was done because a check of the forge has not passed yet; refused otherwise.
export const MERGE_STATES = ["merged", "waiting", "refused", "unknown"] as const;
export type KnownMergeState = (typeof MERGE_STATES)[number];
export const MergeState = StateWord;

// A fixed word. A code a reader does not know is a refusal it cannot explain.
export const MergeCode = z.string().regex(/^[a-z_]{1,40}$/);

export const MERGE_CODES: Readonly<Record<string, string>> = {
  not_delivered: "the runner did not deliver this commit to this change request for this run",
  run_untrusted: "the run workspace was changed where the runner does not allow it",
  stopped: "the run was stopped before the merge",
  forge_unsupported: "the runner cannot merge on this forge",
  gitlab_not_verified: "merging is not verified for GitLab yet",
  method_unsupported: "the runner does not merge with this method",
  not_open: "the change request is not open",
  draft: "the change request is a draft",
  head_moved: "the head of the change request is not the delivered commit",
  branch_deleted: "the branch of the change request was deleted on the forge",
  base_branch_differs: "the change request targets another branch than the run's base branch",
  base_moved: "the base branch on the forge is not at the base commit of the run",
  no_protection: "the base branch is not protected with a required check that binds the runner's login",
  no_checks: "the forge has no check on the delivered commit",
  checks_pending: "a check of the forge on the delivered commit has not finished",
  checks_failed: "a check of the forge on the delivered commit did not pass",
  mergeable_unknown: "the forge has not computed yet whether the change request can be merged",
  conflict: "the change request has a conflict with its base branch",
  review_required: "a review that the forge requires is missing",
  auto_merge_on: "the forge's own automatic merge is set on the change request",
  merge_queue: "the base branch uses a merge queue",
  binary_file: "the change on the forge touches a file with no text diff, which may be binary: a person approves it",
  too_large: "the change on the forge is larger than the repo's limit",
  protected_path: "the change on the forge touches a protected path",
  method_differs: "the project on the forge does not merge with this method",
  unreadable: "an answer of the forge could not be read",
  forge_refused: "the forge refused the merge",
  merge_unconfirmed: "the runner sent the merge call and cannot tell whether the forge merged",
  record_unsaved: "the runner could not save its run record before the merge call, so it did not call",
  merged_other_base: "merged, but the merge commit is not the delivered change on the base the runner checked",
  merged_unverified: "merged, but the runner could not read the merge commit",
  other_repo: "another repo of the delivery stopped the merge first",
  command_seen: "the runner has already seen this merge command, so it did nothing now; the server may have been restored from a backup",
};

export const mergeCodeText = (code: string | undefined): string =>
  code !== undefined && Object.hasOwn(MERGE_CODES, code) ? (MERGE_CODES[code] as string) : "no known reason was given";

export const MergeRepoResult = z.object({
  repo: MergeProject,
  commit_sha: ObjectId,
  state: MergeRepoState,
  code: MergeCode.optional(),
  // Untrusted text of the forge or of the runner, cut.
  error: z.string().max(MERGE_LIMITS.error).optional(),
  method: MergeMethod.optional(),
  // base_moved: the commit of the base branch on the forge now.
  base_sha_now: ObjectId.optional(),
  // not_open: what the forge says of the change request, "merged" or "closed". Absent: none was found, or an older runner.
  change_request: StateWord.optional(),
  // Only with change_request "merged". head_sha_now: the commit the forge merged; absent: an older runner, and nobody
  // knows which commit it was. other_base: the branch it was merged into (text of the forge), only when that is not the
  // run's base branch; also with the code merged_other_base. earlier_call: a merge call of the runner for
  // this commit started before and its end is not known.
  head_sha_now: ObjectId.optional(),
  other_base: z.string().max(100).optional(),
  earlier_call: z.literal(true).optional(),
  // What the runner read of the protection of the base branch before the merge (m3), whether or not it was required.
  protection: ProtectionAnswer.optional(),
  // true: the forge did not let the runner read the rules of the base branch (403, or not in the repo's plan). The
  // step went on as for an unprotected repo: no independent check, and a merge queue there cannot be seen.
  rules_unreadable: z.literal(true).optional(),
  // m4: the checks of the forge on the delivered commit.
  checks: z.object({ total: z.number().int().nonnegative(), passed: z.number().int().nonnegative(), pending: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), suites_pending: z.number().int().nonnegative().optional(), suites_failed: z.number().int().nonnegative().optional(), suites_ignored: z.number().int().nonnegative().optional() }).optional(),
  // The change as the forge lists it from the base commit to the delivered commit.
  changes: z.object({ files: z.number().int().nonnegative(), changed_lines: z.number().int().nonnegative() }).optional(),
  // protected_path: the paths that matched or could not be judged, the first MERGE_LIMITS.paths.
  paths: z.array(z.string().max(MERGE_LIMITS.path)).max(MERGE_LIMITS.paths).optional(),
  // merged: the merge commit the forge made, its parents in order and its tree (absent when the forge does not give it).
  merge_commit_sha: ObjectId.optional(),
  parents: z.array(ObjectId).max(MERGE_LIMITS.parents).optional(),
  tree: ObjectId.optional(),
});
export type MergeRepoResult = z.infer<typeof MergeRepoResult>;

export const MergedBy = z.enum(["forge", "not_known"]);
export type MergedBy = z.infer<typeof MergedBy>;
// What the answers to the merge commands read of a change request on the forge. For the pages only: no decision reads it.
// checked_at: the server's time of the command that the answer is for, so the forge was read at that time or later; never
// the runner's clock. checks absent: not known. head_moved: the change request has another commit than the delivered one.
export const MergeForgeRead = z.object({
  state: z.enum(["open", "merged", "closed"]),
  checks: z.enum(["none", "pending", "passing", "failing"]).optional(),
  checked_at: Timestamp,
  head_moved: z.literal(true).optional(),
});
export type MergeForgeRead = z.infer<typeof MergeForgeRead>;
// One repo of the merge of a workspace run. waiting: the run is merging. merged: brt merged it; with `code`, not as the server
// expected. not_merged: brt did not merge it, for `code`. not_tried: another repo stopped the merge first. not_known: a
// merge command may have merged it and no answer proves it.
export const RUN_REPO_MERGE_STATES = ["waiting", "merged", "not_merged", "not_tried", "not_known"] as const;
export const RunRepoMerge = z.object({
  repo: RepoAlias,
  state: z.enum(RUN_REPO_MERGE_STATES),
  delivered_commit: z.string(),
  method: MergeMethod,
  code: MergeCode.optional(),
  // not_merged with not_open: what the forge said of the change request. "merged": a person merged it there.
  change_request: z.enum(["merged", "closed"]).optional(),
  // With change_request "merged": by a person on the forge, or not known by whom.
  merged_by: MergedBy.optional(),
  // With change_request "merged": it is not proven that the delivered commit was merged into the base branch of the run.
  other_change: z.literal(true).optional(),
  // merged, or change_request "merged": the branch it was merged into (text of the forge), when that is not the base
  // branch of the run.
  other_base: z.string().max(100).optional(),
  // merged: the merge commit, and when the server learned of it.
  commit: z.string().optional(),
  at: Timestamp.optional(),
  no_independent_check: z.literal(true).optional(),
  // It is about an earlier change of this repo than the one the run has now, or the one in its change request. pr_url: the
  // change request that it is about.
  earlier: z.literal(true).optional(),
  pr_url: z.string().optional(),
  forge_read: MergeForgeRead.optional(),
});
export type RunRepoMerge = z.infer<typeof RunRepoMerge>;

// The merge of an automatic delivery, from the first time the run enters merging until new work starts;
// it then becomes Run.earlier_merge. A merge that is not about the change request and the commit of the last delivery is
// there too.
export const RunMerge = z.object({
  // waiting: the run is merging. merged: the forge merged it; with `code`, not as the server expected. refused: the
  // merge step did nothing, for `code`. unknown: a merge command may have merged it and no answer proves it.
  // stopped: the server ended the wait (a switch, the time limit, a person) and no sent command is without its answer.
  // partial, workspace runs only: brt merged some of the repos and not all of them; `repos` says which.
  state: z.enum(["waiting", "merged", "refused", "unknown", "stopped", "partial"]),
  // The delivered commit, the only one the server lets the runner merge. Empty in a workspace run: `repos` has one per repo.
  delivered_commit: z.string(),
  method: MergeMethod,
  // When the run entered merging.
  since: Timestamp,
  // waiting only: the run whose merge of the same forge project comes first.
  waits_for: z.string().optional(),
  // A code of MERGE_CODES: the last answer of the runner.
  code: MergeCode.optional(),
  // merged: the merge commit, and when the server learned of it.
  commit: z.string().optional(),
  at: Timestamp.optional(),
  // No required check of the forge is known to bind the runner's login: the runner's word was the only check.
  no_independent_check: z.literal(true).optional(),
  // refused with not_open, and the forge says that the change request is merged: on the forge and not by brt, or not
  // known by whom. Such a run is never delivered_by "auto".
  merged_by: MergedBy.optional(),
  // merged, or with merged_by: the branch it was merged into (text of the forge), when that is not the base
  // branch of the run.
  other_base: z.string().max(100).optional(),
  // Workspace runs: every repo of the delivery, in the order of the merge.
  repos: z.array(RunRepoMerge).optional(),
  // Only as Run.earlier_merge, for a run on one repo: the change request that it is about.
  pr_url: z.string().optional(),
  // Runs on one repo; a workspace run has it per repo.
  forge_read: MergeForgeRead.optional(),
});
export type RunMerge = z.infer<typeof RunMerge>;

// Whether the change of a repo is on the default branch, as far as the server knows: for the words of a page. It is no
// ground for another automatic step: a change that was merged anywhere stops those.
export function repoOnDefault(merge: Pick<RunRepoMerge, "state" | "code" | "change_request" | "other_change" | "other_base">): RepoOnDefault {
  if (merge.state === "not_known") return "unknown";
  if (merge.state !== "merged" && merge.change_request !== "merged") return "no";
  // The default branch can have been renamed since the run started.
  if (merge.other_base !== undefined) return "unknown";
  return (merge.state === "merged" ? merge.code !== undefined : merge.other_change === true) ? "unknown" : "yes";
}

// other_base is text of the forge.
export const otherBaseText = (branch: string): string => `into the branch ${JSON.stringify(branch)}, not the base branch that the run started from`;

// One repo in words, for the reason of a run, the pages and the change request.
export function repoMergeText(merge: Pick<RunRepoMerge, "state" | "code" | "change_request" | "merged_by" | "other_change" | "other_base">): string {
  switch (merge.state) {
    case "waiting":
      return "waits for the merge";
    case "merged":
      if (merge.other_base !== undefined) return `merged ${otherBaseText(merge.other_base)}`;
      return merge.code === undefined ? "merged" : `merged, and not as expected: ${mergeCodeText(merge.code)}`;
    case "not_tried":
      return "not tried";
    case "not_known":
      return "not known whether it is merged";
    case "not_merged":
      if (merge.change_request === "merged") {
        const who = merge.merged_by === "not_known" ? "not known whether by BRT or a person" : "not by BRT";
        if (merge.other_base !== undefined) return `merged on the forge ${otherBaseText(merge.other_base)}, ${who}`;
        return `merged on the forge, ${who}${merge.other_change === true ? ", and it is not proven that it is the delivered change" : ""}`;
      }
      if (merge.change_request === "closed") return "closed on the forge without a merge";
      return merge.code === undefined ? "not merged" : mergeCodeText(merge.code);
  }
}
