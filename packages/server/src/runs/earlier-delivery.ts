import { EarlierDelivery, type RunLateDelivery, changeRequestNumber, changeRequestWords, mergeCodeText, type DeliveryStop, type MergeRepoResult, type Run, type RunDeliveryStopped } from "@brt/protocol";
import { deliveryUnknown, inCloneOrder, type EventOf, type Facts, type MergeFacts } from "./facts.ts";
import { notOpenChange, readNotOpen } from "./not-open.ts";
import type { StateChange } from "./run-state.ts";
import { webUrl } from "./urls.ts";

// A second automatic delivery of a run goes to the change request of the first one, which a person may have closed,
// merged or changed meanwhile. The runner checks it right before the push; the rules here keep the second delivery from
// a runner that cannot, say what its answer makes of the run, and refuse a delivery to any other change request.

// Named in run.deliver: the delivery the open stage began with, else the last one.
export function earlierOf(facts: Facts): EventOf<"delivery.finished"> | undefined {
  return facts.stage?.stage === "deliver" && facts.stage.open ? facts.stage_earlier : facts.opened;
}

const named = ({ pr_url, commit_sha }: Partial<EventOf<"delivery.finished">> = {}): EarlierDelivery | undefined => EarlierDelivery.safeParse({ pr_url, commit_sha }).data;

export const earlierDelivery = (facts: Facts): EarlierDelivery | undefined => named(earlierOf(facts));

// Workspace runs: the same per repo.
const repoEarlier = (facts: Facts): Facts["repo_opened"] => (facts.stage?.stage === "deliver" && facts.stage.open ? facts.stage_repo_earlier : facts.repo_opened);
export const repoEarlierDelivery = (facts: Facts, repo: string): EarlierDelivery | undefined => named(repoEarlier(facts).get(repo));

/** Why the server must not start or go on with one more automatic delivery of the run, or null. */
export function earlierHold(run: Run, facts: Facts): string | null {
  const { long } = changeRequestWords(run.forge ?? facts.workspace?.forge);
  const unnamed = [...repoEarlier(facts)].find(([, delivery]) => named(delivery) === undefined);
  if (unnamed !== undefined) return `the ${long} of the earlier delivery of the repo ${unnamed[0]} is not known`;
  if (earlierOf(facts) === undefined) return null;
  if (earlierDelivery(facts) === undefined) return `the ${long} of the earlier delivery is not known`;
  return null;
}

/**
 * Whether a merge is about the change that the run, or one of its repos, has now: the same commit and the same change
 * request as the last delivery, and no newer work that is captured and not delivered. Else it is the merge of an earlier
 * change, and says nothing of the one now.
 */
export function mergeOfNow(merge: Pick<MergeFacts, "commit" | "tree" | "pr_url">, delivered: EventOf<"delivery.finished"> | undefined, tree: string | undefined): boolean {
  return sameDelivery(merge, delivered) && (tree === undefined || merge.tree === undefined || tree === merge.tree);
}

export function sameDelivery(merge: Pick<MergeFacts, "commit" | "pr_url">, delivered: EventOf<"delivery.finished"> | undefined): boolean {
  if (delivered === undefined) return true;
  const [asked, now] = [changeRequestNumber(merge.pr_url), changeRequestNumber(delivered.pr_url)];
  return (delivered.commit_sha === undefined || delivered.commit_sha === merge.commit) && (asked === undefined || now === undefined || asked === now);
}

// What somebody did on the forge to a change request of brt, by the code of the answer. "unreadable" is nobody's act.
const ACTS: Readonly<Record<string, string>> = {
  closed: "was closed",
  merged: "was merged",
  not_open: "was not open any more",
  draft: "was set back to draft",
  base_branch_differs: "got another base branch",
  auto_merge_on: "was set to merge by itself",
  head_moved: "got a commit that BRT did not make",
  branch_deleted: "lost its branch",
  other: "was changed",
};

/** The act that an answer about the change request of a delivery tells of, or undefined. */
export function forgeAct({ code, change_request }: { code?: string | undefined; change_request?: string | undefined }): string | undefined {
  if (code === "not_open") return change_request === "closed" || change_request === "merged" ? change_request : code;
  return code !== undefined && Object.hasOwn(ACTS, code) ? code : undefined;
}

/** The same for an answer that stopped a delivery: a code of a newer runner is an act too, "unreadable" is none. */
export const stopAct = (answer: DeliveryStop): string | undefined => (answer.code === "unreadable" ? undefined : (forgeAct(answer) ?? "other"));

export const actedOnForge = (act: string | undefined): string => `a change request of the run branch ${ACTS[act ?? ""] ?? "was changed"} on the forge, so a person decides about every later delivery of this run`;

export const DELIVERY_UNKNOWN = "the result of an earlier delivery of this run is not known, and BRT may not know its change request, so a person decides";

/** Why no delivery of the run is automatic any more, or undefined. */
export const lockedWords = (facts: Facts): string | undefined => (facts.acted_on_forge !== undefined ? actedOnForge(facts.acted_on_forge) : deliveryUnknown(facts) ? DELIVERY_UNKNOWN : undefined);

// Whether the open automatic delivery ended at another change request than the one it was sent to.
export function deliveredElsewhere(facts: Facts): boolean {
  const other = (earlier: EventOf<"delivery.finished">, now: EventOf<"delivery.finished"> | undefined): boolean => {
    const number = changeRequestNumber(earlier.pr_url);
    return number === undefined || changeRequestNumber(now?.pr_url) !== number;
  };
  if (facts.stage_earlier !== undefined && other(facts.stage_earlier, facts.delivery)) return true;
  return [...facts.stage_repo_deliveries].some(([repo, now]) => {
    const earlier = facts.stage_repo_earlier.get(repo);
    return earlier !== undefined && other(earlier, now);
  });
}

export type StoppedDelivery = { commit_sha: string; answer: DeliveryStop };

// The answer as one entry of merge.finished about the commit delivered before, so not-open.ts reads it.
export const stopEntry = ({ commit_sha, answer }: StoppedDelivery): Pick<MergeRepoResult, "commit_sha" | "change_request" | "head_sha_now" | "other_base" | "earlier_call"> => {
  const { change_request, head_sha_now, other_base, earlier_call } = answer;
  return {
    commit_sha,
    // Only "not_open" says what became of the change request.
    ...(answer.code !== "not_open" || change_request === undefined ? {} : { change_request }),
    ...(head_sha_now === undefined ? {} : { head_sha_now }),
    ...(other_base === undefined ? {} : { other_base }),
    ...(earlier_call === undefined ? {} : { earlier_call }),
  };
};

export function runDeliveryStopped(facts: Facts, byBrt: boolean): RunDeliveryStopped | undefined {
  const stop = facts.delivery_stop;
  if (stop === undefined || facts.stage_earlier === undefined || facts.attempt?.result?.stopped === undefined) return undefined;
  const out: RunDeliveryStopped = { commit: stop.commit_sha };
  if (readNotOpen(stopEntry(stop)).kind === "delivered" || byBrt) out.merged = true;
  if (stop.answer.pushed === true) out.pushed = true;
  if (stop.answer.head_sha_now !== undefined && stop.answer.head_sha_now !== stop.commit_sha) out.other_commit = true;
  return out;
}

// The first delivery came again after the runner had begun to open a change request, and it found that one ended, or could
// not read it. error: the runner's words, with the link.
export function firstStopReason(run: Run, facts: Facts, error: string | undefined): string {
  const { long } = changeRequestWords(run.forge ?? facts.workspace?.forge);
  return `not delivered automatically: BRT had begun a delivery before, and then ${error ?? "the runner stopped"}. BRT opened no other ${long} and merged nothing. Look at the ${long}s of the run branch`;
}

// cr: names the change request of the earlier delivery, with its link.
export function stopChange(run: Run, facts: Facts, cr: string, stop: StoppedDelivery, byBrt: boolean): StateChange & { reason: string } {
  const { answer } = stop;
  const { long } = changeRequestWords(run.forge ?? facts.workspace?.forge);
  // None after a person sent the run on: new work ends the base merge.
  const merged = facts.base_merge?.answer;
  const what = merged?.ok === true ? "the commit with the new base" : "the new commit";
  const did = answer.pushed === true
    ? `BRT had pushed ${what} to the run branch a moment before. It stopped, opened no other ${long} and merged nothing`
    : `BRT stopped: it did not ${merged?.ok === false ? "merge the new base into the run branch" : `push ${what}`}, opened no other ${long} and merged nothing`;
  const known = byBrt ? { state: "delivered" as const, reason: `${cr} is merged at the delivered commit. BRT merged it, and the runner said so only after the server had stopped waiting for it.` } : notOpenChange(cr, stopEntry(stop));
  if (known?.state === "delivered") {
    const live = `${known.reason} The merged commit is ${stop.commit_sha}, delivered before`;
    if (merged !== undefined) return { state: "delivered", reason: `${live} the base moved${merged.ok ? `, not ${what}` : ""}. ${did}.` };
    return { state: "needs_attention", cause: "merge_unconfirmed", reason: `${live} a person sent the run on. The new work is not delivered. ${did}` };
  }
  if (known !== null) return { ...known, reason: `${known.reason}. ${did}` };
  const detail = answer.code === "unreadable" && answer.error !== undefined ? ` (${answer.error})` : "";
  const target = answer.code === "base_branch_differs" && answer.other_base !== undefined ? ` (${JSON.stringify(answer.other_base)})` : "";
  return { state: "needs_attention", cause: "merge_refused", reason: `not merged automatically: ${mergeCodeText(answer.code)}${target}${detail}. ${did}. Look at ${cr}` };
}

function lateWords(result: EventOf<"delivery.finished">): string {
  if (result.ok) return `delivered the change${result.commit_sha === undefined ? "" : ` (commit ${result.commit_sha.slice(0, 12)})`}`;
  if (result.stopped === undefined) return `failed${result.failed_step === undefined ? "" : ` at the step ${result.failed_step}`}: ${result.error ?? "no error given"}`;
  const act = stopAct(result.stopped);
  const why = act === undefined ? (result.error ?? "the change request could not be read") : `a change request of the run branch ${ACTS[act] ?? ACTS.other} on the forge`;
  return `stopped, because ${why}${result.stopped.pushed === true ? ". The new commit is on the run branch" : ""}`;
}

/** The result of the last delivery, when it came after the server had stopped to wait for it. */
export function lateDelivery(facts: Facts): RunLateDelivery | undefined {
  const { attempt } = facts;
  if (attempt?.result === undefined || attempt.late_at === undefined) return undefined;
  const { result } = attempt;
  const each = inCloneOrder(facts, [...attempt.repos].map(([repo, own]) => ({ repo, own })));
  const said = each.length > 0 ? `${result.ok ? "it had delivered every repo" : "it had not delivered every repo"} (${each.map(({ repo, own }) => `${repo}: ${lateWords(own)}`).join("; ")})${result.ok || each.some(({ own }) => !own.ok) ? "" : `: ${result.error ?? "no error given"}`}` : result.ok ? `it had ${lateWords(result)}` : `the delivery ${lateWords(result)}`;
  const links = [...each, { repo: undefined, own: result }].flatMap(({ repo, own }) => {
    const url = webUrl(own.pr_url);
    return url === undefined ? [] : [{ ...(repo === undefined ? {} : { repo }), url }];
  });
  return { at: attempt.late_at, ok: result.ok, text: `The runner answered later: ${said}. BRT did not go on with it and merged nothing of it`, links };
}
