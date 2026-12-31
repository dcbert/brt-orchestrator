# Merge step and revert

This page belongs to [Automatic delivery](automatic-delivery.md), which is **experimental and off by default**. After an approval of a person, BRT never merges: the run ends with an open change request.

The code: [`merge.ts`](../../packages/runner/src/delivery/merge.ts) and [`github-merge.ts`](../../packages/runner/src/forge/github-merge.ts) on the runner, [`automatic.ts`](../../packages/server/src/delivery/automatic.ts) and [`merge-queue.ts`](../../packages/server/src/delivery/merge-queue.ts) on the server.

## Rules

- **The runner merges through the forge,** with the login that it uses for change requests. It never pushes to the default branch.
- **Each merge call is bound to one commit,** the one that BRT delivered (`--match-head-commit`).
- **Never** with administrator rights, never with force, never with the automatic merge of the forge. BRT asks for no branch to be deleted. A setting of the forge can delete it.
- **Everything is read from the forge at that moment.** Stored results, links and the captured diff are not used.
- **A second merge call only when the first one provably did nothing.** In any other case a person decides.
- GitHub only. **Merging on GitLab is switched off and was never tried on a real GitLab.**

## Checks before a merge

The server sends the merge command every 60 seconds, for at most 60 minutes. The first one goes out 60 seconds after the change request is open, because the CI needs time to create its checks. The runner makes these checks each time, in this order:

| # | Check | If not |
|---|---|---|
| 1 | The change request is open, no draft, on the base branch of the run, not set to merge by itself on the forge, and its head is the delivered commit | Refused |
| 2 | The base branch is still at the commit that the change was tested on | [Base merge](automatic-delivery.md#the-base-branch-moved), or a person |
| 3 | The base branch has no merge queue, and the project allows the merge method | Refused |
| 4 | The branch protection, when it was there at the decision | Refused |
| 5 | No conflict, and no required review is missing | Refused |
| 6 | The files that the forge lists respect the limits and the protected paths, and none is binary | Refused |
| 7 | At least one check of the forge exists, and **every** check passed | Wait, also when one failed or none exists. After the 60 minutes a person decides |

Then checks 1 and 2 are read once more, and the merge call follows at once.

**Before reading anything** the runner compares the command with its own record: the project, the branch, the delivered commit and the base. A commit that it did not deliver is refused.

**Checks of the forge.** Only `success` passes. `neutral` and `skipped` count as failed. On GitHub, check suites that are not complete are waited for. One kind is not: a suite of another app than GitHub Actions that has no check run after 5 minutes. GitHub opens such a suite for each installed app, and some apps never report.

**What the runner cannot see:**

- **CI that has not started.** One fast green check can pass while the real CI has created nothing yet. Only a required check in the branch protection closes this gap.
- **A merge queue, when the login may not read the branch rules.** Then the merge call may only put the change request in the queue. The runner reads this as "not known", and a person decides.
- **Text files that are too large for GitHub to show.** They look like binary files and are refused.

A repo without CI cannot use the automatic merge.

## After the merge call

The runner reads the change request again after every call, also after one that failed.

| What it finds | Answer |
|---|---|
| Merged, the parents are the tested base and the delivered commit, and the tree is the delivered tree | `merged` |
| Merged, with other parents, another tree or another branch | `merged_other_base`: a person looks at it |
| Not merged, and the forge itself stated a refusal | `forge_refused`, with its text |
| Anything else: a timeout, an unknown text, or a call that was accepted while the change request still shows open | `unknown` |

**One read that shows "open" proves nothing.** GitHub can finish a merge after `gh` stopped waiting.

The runner saves that a call starts **before** it makes the call. If this cannot be saved, it does not call. After a restart it reads the forge first. As long as the outcome is not known, the answer stays `unknown` and there is no second call. This ends when the forge shows the change request as merged or closed.

### Who merged

A person can merge between the last read and the call of BRT. So a merge counts as made by BRT only when the call itself ended with success. If not, the runner compares the login that merged with its own.

| Result | The page says |
|---|---|
| Another login | Merged on the forge, not by BRT |
| The same login, or not readable | It is not known whether BRT or a person merged |
| Merged at another commit | A person looks at it |
| Closed | Closed on the forge without a merge |

A login name never goes into an event or a log.

## One merge at a time

A forge can refuse two merges of one project at the same moment. So the server keeps one queue for each forge project:

1. a merge command that was sent and has no answer,
2. a revert,
3. a run that takes in a new base,
4. a run that already waits for the checks of the forge,
5. the run that waits longest.

- The time limit of a run stands still while it waits behind another merge.
- A turn holds the others for at most 60 minutes. A machine that is offline during a base merge is passed over after 5 minutes.
- A command that was sent and then stopped holds the project for up to 2 minutes.
- The order is read from the events, so a restart finds the same one. It holds inside one server process only.

## Merge method

The default is a **merge commit**. Squash can be chosen for a repo. A rebase is refused.

A merge commit keeps the delivered commit as its second parent, so the runner can prove what was merged. Its first parent is the branch before the merge, so a revert takes back exactly this delivery. The method is stored with the decision. A change of the method after that gives the run to a person.

On GitHub, the setting "Require branches to be up to date before merging" closes the short time between the last read of the base and the merge. It is worth switching on.

## Branch protection

A required check on the forge is the **only control that does not run on the worker**. The runner reads the protection when a person switches a repo on, when a machine is added, with "Check now", and before each merge.

| State | Meaning |
|---|---|
| `protected` | At least one required check binds the login of this runner |
| `unprotected` | The forge says that there is none, or that this login can skip it |
| `unknown` | Everything else, with a reason. An answer 401, 403 or 404 is always `unknown` |

- The answer is a **claim of the runner**, shown with its age. After 24 hours it is old and counts as `unknown`.
- Every bound machine must say `protected`. If they differ, the strictest answer counts.
- The decision does not use it. `protected` adds a rule: if the protection is gone later, the merge is refused. The other two states add a permanent warning.
- The runner makes only GET requests, to a fixed set of addresses.
- On GitHub it reads classic branch protection and rulesets. A classic check counts when it is enforced for everyone, or for others than administrators and the login is no administrator. A ruleset counts when it is active and this login can never skip it. A private repo on a free plan does not let anybody read its rules, so it is `unknown`.

**Not tested:** the answer `protected` on GitHub was checked with answers made from the API description, not on a real protected repo. Reading the protection on GitLab is switched off.

## Revert

A person can take an automatic delivery back. Only a person starts a revert, and BRT never starts one by itself.

1. **The person asks,** on the page of the run. This works for a merge that BRT made and can prove. It does not work for a delivery that a person approved, and not for a revert.
2. **The runner makes the revert** on the current base branch, on a new branch, without a session. It opens a change request with fixed text. A conflict ends here, with the text "revert by hand".
3. **The merge step** checks it like a delivery: at least one check of the forge, and all of them passed. Then it merges.
4. **Otherwise the change request stays open,** and the page says why. A person merges it on the forge.

Details:

- Only the machine that delivered the run makes the revert, because only its record can prove the delivery. The machine must be online and bound. If it is not, revert by hand on the forge.
- **While automatic delivery is stopped or off for the repo,** the change request of the revert is made, and a person merges it. This is the normal order in an incident: stop first, then revert.
- A stop between the request and the merge is final for this revert, also after a new start.
- When the base moves, a person merges. A revert has no base merge.
- The whole step has 60 minutes from the request.
- The state, the evidence and the delivery of the run do not change. The revert is shown beside them.
- After a base merge, the revert takes back the change of the run and keeps the new base.
- The runner uses `git merge-tree` in an empty repository and not `git revert`. A merge setting such as `merge=union` could otherwise report success while the delivered lines are still there.
- A repeated command makes no second branch and no second change request.

**Risk:** no gate of the worker runs on a revert. Only the checks of the forge judge it. It can break the default branch when later changes need the delivery.

## When an answer is missing

After a stop, a lost machine or the end of the time, a command can still have done its work. The run then says that the change **may be merged**. The first late answer corrects the text. It does not change the state of the run and starts nothing. If it proves a clean merge, the revert is offered.
