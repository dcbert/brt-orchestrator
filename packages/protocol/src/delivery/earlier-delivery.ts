import { z } from "zod";
import { Timestamp } from "../models.ts";
import { MERGE_LIMITS, MergeRepoResult, ObjectId } from "./merge.ts";

// The second delivery of an automatic run goes to the change request of the first one. A person can close, merge or
// change that one meanwhile, so run.deliver names it (`earlier`), and the runner reads it by its number right before the
// push and once more after it: it pushes to no other one and opens none. A runner that does this says the capability in
// its hello; any other runner gets no automatic delivery at all: a first one can also come again
// after its change request was opened, and only this runner then looks for that one (`automatic` of run.deliver).
export const CHANGE_REQUEST_CHECK = "change_request_check";

export const EarlierDelivery = z.object({
  pr_url: z.string().max(500).refine((url) => changeRequestNumber(url) !== undefined, "not the link of a change request"),
  // The commit of that delivery.
  commit_sha: ObjectId,
});
export type EarlierDelivery = z.infer<typeof EarlierDelivery>;

// The id of the nth delivery command of a run. The runner refuses one that is older than its last one, or has the same number
// for another change: a server restored from a backup counts from an older number.
export const deliveryCommandId = (runId: string, attempt: number): string => `${runId}:deliver:${attempt}`;
export const deliveryAttempt = (commandId: string): number | undefined => {
  const attempt = /:deliver:(\d{1,9})$/.exec(commandId)?.[1];
  return attempt === undefined ? undefined : Number(attempt);
};

// The number of a pull request, or the iid of a merge request.
export function changeRequestNumber(url: string | undefined): number | undefined {
  const number = Number(/\/(?:pull|merge_requests)\/([1-9]\d{0,14})$/.exec(url ?? "")?.[1]);
  return Number.isNaN(number) ? undefined : number;
}

/**
 * Why the runner did not go on with a delivery that names an earlier one. `code` is a code of MERGE_CODES: not_open,
 * draft, base_branch_differs, auto_merge_on, head_moved, branch_deleted, unreadable. The other fields are as in
 * merge.finished, read from the change request of the earlier delivery.
 */
export const DeliveryStop = MergeRepoResult.pick({ change_request: true, head_sha_now: true, other_base: true, earlier_call: true }).extend({
  code: z.string().regex(/^[a-z_]{1,40}$/),
  // Untrusted text of the forge or of the runner, cut.
  error: z.string().max(MERGE_LIMITS.error).optional(),
  // The branch was pushed already when the runner saw it. Absent: nothing was pushed.
  pushed: z.literal(true).optional(),
});
export type DeliveryStop = z.infer<typeof DeliveryStop>;

// Run.delivery_stopped: the runner stopped the last automatic delivery of the run because of what became of the change
// request of the one before. `commit`: the commit of that one, which is the delivered change; the new commit is not.
// merged: the forge merged `commit`, so it is live and the new commit is not. pushed: the new commit was on the run
// branch already. other_commit: the change request is at another commit than `commit`. A person who
// approves delivers the new commit.
export const RunDeliveryStopped = z.object({ commit: z.string(), merged: z.literal(true).optional(), pushed: z.literal(true).optional(), other_commit: z.literal(true).optional() });
export type RunDeliveryStopped = z.infer<typeof RunDeliveryStopped>;

// Run.late_delivery: the result of the last delivery came after the server had stopped to wait for it. It says what is on the
// forge; the run did not go on with it. `at`: the runner's time of it. `text`: one sentence without a full stop, which can hold
// error text of the runner. `links`: the change requests of that delivery.
export const RunLateDelivery = z.object({ at: Timestamp, ok: z.boolean(), text: z.string(), links: z.array(z.object({ repo: z.string().optional(), url: z.string() })) });
export type RunLateDelivery = z.infer<typeof RunLateDelivery>;
