// The push of the run branch that a person asks for before the approval, to try the change.
import { branchPushView as view, isVerifyOnly, pushCommandId, sameRepoTrees, TYPED_PUSH_REFUSAL, type BranchPush, type Command, type PushBranchRequest, type PushedTree, type Run } from "@brt/protocol";
import { implementTurnOpen, lastCaptureTrees, uncheckedMerge, type EventOf, type Facts } from "./facts.ts";
import { isTerminal } from "./run-state.ts";
import type { CommitText } from "./titles.ts";

export const PUSH_AT_WORK = "The branch of this run is being pushed. Try again in a moment.";

export const pushWaiting = (facts: Facts): EventOf<"branch.push_requested"> | undefined => (facts.push.answered ? undefined : facts.push.last);

type Captured = { round: number; trees: PushedTree[] };

// What an approval would deliver now.
function captured(run: Run, facts: Facts): Captured | undefined {
  if (run.workspace !== undefined) {
    const trees = lastCaptureTrees(facts);
    return facts.last_capture === undefined || trees.length === 0 ? undefined : { round: facts.last_capture.round, trees };
  }
  const { capture } = facts;
  return capture?.tree === undefined || capture.files.length === 0 ? undefined : { round: capture.round, trees: [{ tree: capture.tree }] };
}

const UNFETCHED = "This run started from the machine's local copy of the default branch, which can hold commits that are not on the remote and that the change does not show. So its branch is not pushed before your approval.";
const EMPTY_CHANGE = "The change is empty, so there is nothing to push.";
const NOT_CAPTURED = "There is no captured change to push.";

/** Why the branch of this run cannot be pushed before an approval now, or undefined. */
export function pushRefusal(run: Run, facts: Facts): string | undefined {
  if (isVerifyOnly(run)) return "A verify-only run delivers nothing, so it has no change to push.";
  if (run.task !== undefined) return TYPED_PUSH_REFUSAL;
  // A push would put code that no person approved into an open change request.
  if (run.follow_up_of !== undefined) return "This run goes on with the change request of an earlier run, so a push would change that change request before your approval.";
  if (facts.opened !== undefined || facts.change_requests.size > 0 || facts.repo_opened.size > 0) return "The run has a change request already, so a push would change it before your approval.";
  const prepared = facts.workspace;
  if (prepared !== undefined && (prepared.repos?.some((repo) => !repo.fetched) ?? !prepared.fetched)) return UNFETCHED;
  if (uncheckedMerge(facts)) return "The new base was merged and no gate round has captured the change since.";
  if (run.workspace !== undefined) {
    if (facts.last_capture?.repos?.some((entry) => entry.capture_error !== undefined)) return NOT_CAPTURED;
    return facts.last_capture !== undefined && lastCaptureTrees(facts).length === 0 ? EMPTY_CHANGE : undefined;
  }
  return facts.capture !== undefined && facts.capture.files.length === 0 ? EMPTY_CHANGE : undefined;
}

export type PushCheck = { refusal: string; status: 400 | 409 } | Captured;

export function checkPush(run: Run, facts: Facts, request: PushBranchRequest): PushCheck {
  const no = (refusal: string, status: 400 | 409 = 409): PushCheck => ({ refusal, status });
  if (run.state !== "to_evaluate") return no(`run is ${run.state}; its branch can be pushed only while it waits for your evaluation`);
  const refusal = pushRefusal(run, facts);
  if (refusal !== undefined) return no(refusal);
  if (run.workspace !== undefined ? request.trees === undefined : request.tree === undefined) return no(`the push needs the ${run.workspace !== undefined ? "trees" : "tree"} of the evidence you looked at`, 400);
  if (pushWaiting(facts) !== undefined) return no(PUSH_AT_WORK);
  if (implementTurnOpen(facts)) return no("The session is still working.");
  const now = captured(run, facts);
  if (now === undefined) return no(NOT_CAPTURED);
  const same = run.workspace !== undefined ? sameRepoTrees(request.trees ?? [], lastCaptureTrees(facts)) : request.tree === facts.capture?.tree;
  if (request.round !== now.round || !same) return no("The run has a newer change than the one you looked at. Reload the evaluation.");
  return now;
}

export const nextPushId = (run: Run, facts: Facts): string => pushCommandId(run.id, facts.push.requests + 1);

export const pushCommand = (run: Run, { title, full }: CommitText, { command_id, trees }: Pick<EventOf<"branch.push_requested">, "command_id" | "trees">): { id: string; command: Command } => ({
  id: command_id,
  command: { type: "run.push_branch", run_id: run.id, commit_title: title, ...(full === undefined ? {} : { commit_body: full }), trees },
});

export function branchPushView(run: Run, facts: Facts): BranchPush | undefined {
  const { last, pushed, error, unknown } = facts.push;
  if (last === undefined) return undefined;
  const workspace = run.workspace !== undefined;
  // Not captured(): an empty change is a capture too, and the pushed branch is older than it.
  const single = facts.capture?.tree === undefined ? undefined : facts.capture.files.length === 0 ? [] : [{ tree: facts.capture.tree }];
  return view({
    command_id: last.command_id,
    waiting: pushWaiting(facts) !== undefined,
    unknown,
    error,
    pushed: [...pushed].map(([repo, entry]) => ({ ...(repo === "" ? {} : { repo }), ...entry })),
    now: workspace ? (facts.last_capture === undefined ? undefined : lastCaptureTrees(facts)) : single,
    workspace,
    ended: isTerminal(run.state),
    delivered: run.state === "delivered",
  });
}
