import { z } from "zod";
import { AutoDeliveryActor, AutoDeliveryPersonName } from "./auto-delivery.ts";
import { ChecksUnknown } from "../runs/change-watch.ts";
import { ForgeProject } from "./forge-project.ts";
import { MergeCode, MergeCommandId, ObjectId } from "./merge.ts";
import { RepoAlias, RunBranchName, Timestamp, changeRequestWords } from "../models.ts";

// The revert of an automatic delivery (repo rule 6 (c)): a logged-in person asks for it, the runner makes a new commit
// that takes the merge commit back, pushes it to a new branch and opens a change request. That change request is then
// merged by change_request.merge with kind revert. A runner that knows change_request.revert says this capability in
// its hello.
export const REVERT = "revert";

export const REVERT_LIMITS = { title: 200, body: 4000, error: 1000 } as const;

// Only a branch of this form is ever pushed by the revert step, so it can never name a long-lived branch.
export const RevertBranch = RunBranchName.refine((name) => /^chore\/[A-Za-z][A-Za-z0-9_]*-[0-9]+-revert-[0-9a-f]{7}$/.test(name), "not the branch of a revert");

export const RevertTitle = z.string().min(1).max(REVERT_LIMITS.title).refine((text) => !/\p{Cc}/u.test(text), "the title has a control character");

// The steps of the runner in their order. A step a newer runner adds is kept as its word.
export const RevertStep = z.string().regex(/^[a-z_]{1,40}$/);
export const REVERT_STEPS: Readonly<Record<string, string>> = {
  checkout: "making a clean checkout",
  revert: "reverting the merge commit",
  commit_msg: "checking the commit title",
  commit: "making the commit",
  push: "pushing the branch",
  pr: "opening the change request",
  record: "saving the record of the runner",
};

// making: the runner was asked and has not answered. failed: no revert change request was made, or none is known; a
// person can ask again. waiting: the change request is open and the server asks for its merge. merged: it is merged
// (merged_by says by whom). open: it is open and brt does not merge it. unknown: a merge command may have merged it and no
// answer proves it.
export const REVERT_STATES = ["making", "failed", "waiting", "merged", "open", "unknown"] as const;

export const RunRevert = z.object({
  state: z.enum(REVERT_STATES),
  attempt: z.number().int().positive(),
  requested_at: Timestamp,
  requested_by: AutoDeliveryActor,
  // The merge commit of the delivery, which the revert takes back.
  merge_commit: z.string(),
  branch: z.string(),
  // waiting only: the run whose merge of the same forge project comes first.
  waits_for: z.string().optional(),
  pr_url: z.string().optional(),
  // As Run.pr_state, for the change request of the revert.
  pr_state: z.enum(["open", "merged", "closed"]).optional(),
  pr_checks: z.enum(["none", "pending", "passing", "failing"]).optional(),
  pr_checks_unknown: ChecksUnknown.optional(),
  pr_checked_at: Timestamp.optional(),
  // The commit the runner pushed, the only one the server lets it merge.
  commit: z.string().optional(),
  // failed: the step that failed. Absent: the server got no answer it can use.
  failed_step: RevertStep.optional(),
  // failed, open, unknown: why. It can quote git, the hook or the forge.
  reason: z.string().optional(),
  // open, unknown: the server ended the automatic merge by its own rules (a stop, a setting, the time limit), not an answer of the forge.
  held: z.literal(true).optional(),
  // A code of MERGE_CODES: the last answer of the runner to a merge command.
  code: MergeCode.optional(),
  // merged. brt: the runner merged it. forge: the forge shows it merged and no merge command of brt can have done it.
  // not_known: the forge shows it merged, and a merge command of brt has no clear answer.
  merged_by: z.enum(["brt", "forge", "not_known"]).optional(),
  merged_commit: z.string().optional(),
  merged_at: Timestamp.optional(),
});
export type RunRevert = z.infer<typeof RunRevert>;

// A revert that failed can be asked for again; every other one stays the only one of its run.
export const revertCanRepeat = (revert: RunRevert | undefined): boolean => revert === undefined || revert.state === "failed";

// POST /api/runs/:id/revert.
// repo: which repo of a workspace run, needed there and refused elsewhere.
export const RevertRequest = z.strictObject({ name: AutoDeliveryPersonName.optional(), repo: RepoAlias.optional() });
export type RevertRequest = z.infer<typeof RevertRequest>;

// GET /api/runs/:id/revert: what a request would do now.
export const RevertPreview = z.object({
  allowed: z.boolean(),
  // Not allowed: why.
  reason: z.string().optional(),
  merge_commit: z.string().optional(),
  branch: z.string().optional(),
  title: z.string().optional(),
  // Absent: the server would ask for the merge once the checks of the forge pass. Set: why a person merges it.
  person_merges: z.string().optional(),
});
export type RevertPreview = z.infer<typeof RevertPreview>;

// Events. Origin orchestrator: a person asked. settings_line: the last line of the settings log that stopped automatic
// delivery for the run then; a newer one ends the automatic merge. held: the reason why a person merges it, when that
// was known at the request; it stays, whatever changes later.
export const RevertRequested = z.object({
  type: z.literal("revert.requested"),
  command_id: MergeCommandId,
  attempt: z.number().int().positive(),
  actor: AutoDeliveryActor,
  project: ForgeProject,
  merge_commit: ObjectId,
  // The commit that the merge commit brought in.
  delivered_commit: ObjectId,
  branch: RevertBranch,
  title: RevertTitle,
  settings_line: z.number().int().nonnegative(),
  held: z.string().optional(),
  // Workspace runs: the repo whose merge is taken back. Each repo has its own requests and attempts.
  repo: RepoAlias.optional(),
});

// Origin orchestrator: the server asks for no merge of this revert any more, or stopped to wait for the runner.
export const RevertHeld = z.object({ type: z.literal("revert.held"), command_id: MergeCommandId, reason: z.string() });

// Origin runner: the answer to change_request.revert, one per command. ok: the branch is pushed and its change request is
// open. pr_url without ok: the change request exists, and a later step of the runner failed. commit_sha is the one the runner pushed, on base_sha of the base branch, with this tree.
export const RevertFinished = z.object({
  type: z.literal("revert.finished"),
  command_id: MergeCommandId,
  ok: z.boolean(),
  branch: z.string().max(100),
  commit_sha: ObjectId.optional(),
  base_sha: ObjectId.optional(),
  tree: ObjectId.optional(),
  pr_url: z.string().optional(),
  failed_step: RevertStep.optional(),
  error: z.string().max(REVERT_LIMITS.error).optional(),
});
export type RevertFinished = z.infer<typeof RevertFinished>;

/**
 * Make the revert of a merge commit: a clean checkout of the default branch in a folder of the runner's own, one new
 * commit, a push without force to a new branch, a change request. Sent only to a runner with the capability "revert".
 * The runner refuses when the repo `repo` of its workflow.env is not `project`. The command result is ok when the
 * command is accepted; the outcome is one revert.finished with the same command id. Sent again, it makes no second branch
 * and no second change request.
 */
export const ChangeRequestRevert = z.object({
  type: z.literal("change_request.revert"),
  run_id: MergeCommandId,
  command_id: MergeCommandId,
  // Alias of the repo in workflow.env.
  repo: RepoAlias,
  project: ForgeProject,
  merge_commit: ObjectId,
  // Parent 2 of merge_commit, when it has two; the runner reverts nothing else.
  delivered_commit: ObjectId,
  branch: RevertBranch,
  // The title of the commit and of the change request, checked by the kit's commit-msg hook.
  title: RevertTitle,
  // The description of the change request: fixed text of the server.
  body: z.string().min(1).max(REVERT_LIMITS.body),
  // Set for a repo of a workspace run: the run can have one revert per repo, each with its own record. Sent only to a runner
  // with the capability "workspace_merge".
  per_repo: z.literal(true).optional(),
});

const sentence = (text: string): string => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/**
 * The revert in words, for the run page, the notifications and the webhook. It never says that the delivery is taken back
 * while the change request is only open, and never that brt merged what a person merged. earlier: the merge it takes back
 * is about an earlier change than the one the run has now (revertsEarlier).
 */
export function revertText(revert: RunRevert, forge?: string, earlier = false): { title: string; text: string } {
  const said = revertWords(revert, forge, earlier ? "The earlier change" : "The delivery");
  return earlier ? { ...said, title: said.title.replace(/^Revert/, "Revert of the earlier change") } : said;
}

function revertWords(revert: RunRevert, forge: string | undefined, what: string): { title: string; text: string } {
  const { long } = changeRequestWords(forge);
  const reason = revert.reason === undefined ? undefined : sentence(revert.reason);
  if (revert.state !== "merged" && revert.pr_state === "closed") return { title: "Revert not merged", text: `The revert ${long} was closed on the forge without a merge. ${what} is still on the default branch.` };
  switch (revert.state) {
    case "making":
      return { title: "Revert in progress", text: `The runner makes the revert ${long}. ${what} is still on the default branch.` };
    case "failed": {
      const at = revert.failed_step === undefined ? "" : ` at the step "${REVERT_STEPS[revert.failed_step] ?? revert.failed_step}"`;
      return { title: "Revert not made", text: `The revert failed${at}${reason === undefined ? "." : `: ${reason}`} Revert by hand the merge commit ${revert.merge_commit}, or ask again.` };
    }
    case "waiting":
      return { title: "Revert waits for the checks", text: `The revert ${long} is open. BRT merges it when the checks of the forge pass. ${what} is still on the default branch.` };
    case "open":
      return revert.held === true
        ? { title: "Revert not merged", text: `The revert ${long} is open. It is not merged automatically because ${reason ?? "the server stopped it."} Merge it on the forge.` }
        : { title: "Revert not merged", text: `Revert not merged: ${reason ?? "no reason was given."} Merge or fix it on the forge.` };
    case "unknown":
      if (revert.pr_state === "open") return { title: "Revert not confirmed", text: `The revert ${long} was open, and not merged, when the forge was last read. BRT asked for its merge and got no clear answer. Check it on the forge.` };
      return { title: "Revert not confirmed", text: `It is not known whether the revert ${long} is merged${reason === undefined ? "." : `: ${reason}`} Check it on the forge.` };
    case "merged":
      if (revert.merged_by === "forge") return { title: "Revert merged on the forge", text: `The revert ${long} is merged. It was merged on the forge, not by BRT.` };
      if (revert.merged_by === "not_known") return { title: "Revert merged", text: `The revert ${long} is merged on the forge. It is not known whether BRT or a person merged it.` };
      return revert.code === undefined
        ? { title: "Revert merged automatically", text: `BRT merged the revert ${long} after the checks of the forge passed. ${what} is taken back on the default branch.` }
        : { title: "Revert merged automatically, not as expected", text: `BRT merged the revert ${long}, but the result is not as expected${reason === undefined ? "." : `: ${reason}`} Check the default branch on the forge.` };
  }
}
