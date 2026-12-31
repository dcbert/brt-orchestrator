# Workspace runs

A ticket can need changes in several repos that sit side by side in one workspace folder on a worker (the `REPOS` of its `agent-docs/workflow.env`). In the new-run form, pick **workspace <name>** as the target of a ticket run. For an issue number, also pick the repo whose tracker has the issue; a ticket key needs no repo. The run goes only to a machine whose runner has that workspace (its folder name, or `BRT_WORKSPACE_NAME`). It may change every repo of the workspace, or only the repos you tick under **Repos of the run** (all are ticked by default). You approve all changes at once, and each changed repo gets its own pull or merge request, linked to the others. The board lists every change request of a delivered workspace run with its state and checks, and the server reads the state of each one as for a run on one repo. A workspace run counts in the limits per repo for every repo of its workspace, and waits while any of them is at its limit. Details are in the architecture page [Workspace runs](../architecture/workspace-runs.md).

## Before you start

- The repos sit side by side in one workspace folder on the worker and are listed in `REPOS` of its `agent-docs/workflow.env`.
- Each repo that may change has an entry in `agent-docs/gates.json`; a changed repo without one is marked in the evidence pack as checked by nothing.
- The server knows the workspace by the folder name, or by `BRT_WORKSPACE_NAME` of the runner.

## How it differs from a run on one repo

- The session starts in the folder that holds all the clones and may write only inside the clones.
- Setup of a repo runs when that repo first changes.
- Each gate round runs the gates of every changed repo; each result row names its repo.
- You approve the trees of all changed repos at once. Each changed repo gets its own change request, and the change requests link to each other.
- A delivery can stop halfway. The run then needs attention, and its reason and the evidence pack name the delivered repos and the failed ones. Approve again to retry: the runner does only what is missing. BRT never closes a change request, also not on discard; a change request that is no longer part of the change is marked so that you close it.
- It can have [a plan to approve first](plan-first.md#a-run-over-several-repositories): one plan for all repositories.
- A workspace run cannot change its cost limit yet. So **New run** fills in no [default limit](ticket-runs.md#the-default-limit) for it, and a limit that you set ends the work when it is reached.

## Delivery without a person

A workspace run can be delivered and merged without you when automatic delivery is on for **every changed repo, the workspace, and the project** when there is one. See [automatic-delivery.md](automatic-delivery.md). One level off, or one repo with incomplete evidence, and the whole run waits for you. The worker needs a runner of this version (capabilities `workspace_merge` and `change_request_check`), and the run must be prepared by it.

BRT opens all change requests, waits until every one is ready, and then merges them one after the other, in the order of `REPOS`. When one is not ready or is refused, none is merged. When you close, merge, draft or change one of them yourself before that, BRT stops for all repos and asks you. After that no later delivery of the run is automatic, in any repo. **Approve** then opens a new change request in each repo whose earlier one is closed, and BRT does not merge it.

### When only some repos are merged

No forge can merge several repos in one step. A base branch can move, or a check can change, after the first merge. Then the run needs attention, and the Evaluate page starts with what is live:

| The repo says | It means | What you do |
|---|---|---|
| merged | The change is on the default branch | Nothing, or **Revert** |
| merged into another branch, with its name | The change went into a branch other than the base branch that the run started from: the base branch of the change request was changed just before the merge, or the default branch got a new name. BRT cannot revert the merge | Look at that branch on the forge. If it is not the default branch and you want the change there, merge it by hand |
| merged, not as expected | It is not known whether the change is on the default branch: the merge commit is another one than expected, or could not be read | Look at the default branch. Revert it there by hand if needed |
| merged on the forge, not by BRT | A person merged the delivered change | Nothing. Revert it on the forge if needed |
| merged on the forge, and it is not known into which branch | The forge said "merged" later, and the runner did not say into which branch | Look at the default branch on the forge |
| not merged, with a reason | The change request is open and was refused | Fix the reason and merge it on the forge |
| closed on the forge without a merge | A person closed it | Decide on the forge |
| not tried | An earlier repo stopped the merge | Merge it on the forge |
| not known | BRT asked for the merge and got no clear answer | Look at the forge first |

**A timeout or a restart of the runner in the middle of a merge call.** When `gh` or `glab` on the runner uses your own login, BRT cannot tell its own merge from one of yours. The page then says that it is not known whether BRT or a person merged that repo, and BRT offers no revert for it. BRT does not merge the repos after it. Finish by hand: look at the forge, merge the other change requests there, or take the merged one back there.
| not proven that it is the delivered change | It was merged at another commit, or the runner did not say at which one | Look at the default branch |

Then choose one:

1. **Go forward.** Open each change request that is not merged and merge it on the forge. Then press **Approve** to end the run.
2. **Go back.** Press **Revert** at each merged repo. Each revert is a change request of its own, with its own state. Close the change requests that are not merged.

BRT does neither by itself, and it never asks for a second merge in this run. New work in the run (Request changes) also ends with your approval.

To stop a merge that is in progress, press **Stop** on the run: the repos that are not merged yet stay open. **Stop all** and switching a repo off prevent the next merge command, but not one that the runner already works on. When its answer comes after the stop, the page shows which repos are merged, and each repo that BRT merged can be reverted.

## Pick the repos of a run

A ticket often needs two or three repos of a large workspace. Untick the others under **Repos of the run** in the new-run form. The runner then clones only the ticked repos: the session, the gates, the base copy, the evidence pack and the delivery see only them, and the run counts in the repo limits only for them. The issue of an issue number can be in a repo you did not tick: the runner still reads it, but no change request then closes it, and the form and the Evaluate page say so. A template keeps the ticked repos. The run needs a runner that knows this (it says the capability `workspace_pick`); an older runner never gets it, and the run waits with a reason. The Evaluate page says which repos the run cloned and whether they were picked.

With the API: `POST /api/runs` with `"kind": "ticket"` and `"workspace": "<name>"`, and optionally `"picked_repos": ["api", "web"]`; see [rest-api.md](../reference/rest-api.md#create-a-run).
