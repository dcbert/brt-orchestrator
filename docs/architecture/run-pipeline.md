# Pipeline of a ticket run

The pipeline is code in the server, not a prompt: [`packages/server/src/pipeline/pipeline.ts`](../../packages/server/src/pipeline/pipeline.ts). It is a pure function. It takes the run, the stored facts of the run and one input (an event, a command result or an action of a person) and returns the next commands and events. The runner only executes commands. A session never moves a stage.

For the use of ticket runs read [Ticket runs](../guides/ticket-runs.md) and [Evaluate a run](../guides/evaluate-a-run.md). Runs over several repos are in [Workspace runs](workspace-runs.md).

## Stages

| Stage | Who works | Passes when |
|---|---|---|
| prepare | runner | The ticket is read, the clone is ready, every setup step ended well |
| baseline | runner | Every gate has a result on the base commit. A failing gate does not fail this stage: later rounds are compared with it |
| implement | a Claude Code session | Its turn ended with success |
| gates | runner, then server | The [verdict](#gate-verdict) passed |
| fix | the implement session | It got the failures and its turn ended. Then gates again. At most 3 times (`MAX_FIX_ROUNDS`), or fewer by the [preset](projects.md#presets) |
| review | a new read-only session | It reported no blocker. Blockers go to the implement session once (`MAX_REVIEW_ROUNDS`), then gates and review again |
| evaluate | a person | A person decides |
| deliver | runner | The change is pushed and the change request is open |

There is no stage that starts the application and looks at its behaviour.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> preparing: machine found
  preparing --> needs_input: a plan waits
  needs_input --> preparing: plan decided
  preparing --> running: implement starts
  running --> to_evaluate: gates and review done
  running --> needs_attention: rounds used up, error, cost limit
  needs_attention --> running: message, changes, higher limit
  to_evaluate --> running: request changes
  to_evaluate --> delivering: approve
  needs_attention --> delivering: approve with override
  running --> delivering: automatic decision
  delivering --> delivered: a person approved
  delivering --> merging: automatic
  merging --> delivered: merged
  delivering --> needs_attention: delivery failed
  merging --> needs_attention: not merged, or not known
```

`discarded` and `failed` can follow every state that is not final. The way through `merging` exists only with [automatic delivery](automatic-delivery.md), which is experimental and off by default.

## Prepare

The runner makes a folder for the run and clones the repo of the worker into it. The checkout of the person is not touched, and no git worktree is made in it.

**The instructions of the workspace** (`AGENTS.md`, `CLAUDE.md`, agent definitions, skills) are copied into the folder, because Claude Code does not load them from outside the clone. The runner takes them out of every capture again, so they never reach a change request. What the agents were told is listed in the evaluation, with source and hash. The rules of these files, also for declared skills, are in [Workspace kit files](../reference/workspace-kit.md).

**The base is fetched.** When the default branch cannot be fetched from `origin`, the run stops and does not use the older copy of the worker by itself. A person can agree to that copy, before the run or on the stopped run. The run then stays on this machine, because another machine has another copy. How far the copy is behind is not known, and the evaluation says so. An automatic delivery is never possible for such a run.

**The run branch exists already on `origin`.** The run stops before any session, and the person chooses:

| Choice | Effect |
|---|---|
| Continue from the remote branch | The work builds on it. The change request will also carry its earlier commits. They are not in the diff of the run, so the evaluation counts them |
| Another branch name | The run starts from the default branch under this name. The name is checked: no protected name such as `main`, no `..`, no part that ends with `.lock` |
| Stop | |

Workspace runs and verify-only runs are not asked. They go on and show a warning. BRT never forces a push, so a delivery to a branch that moved is refused by git.

## Gate verdict

The runner reports results. The server decides, against the baseline. Totals of tests are never the reason for a pass: the names of the failing tests are compared.

| Result now | Verdict |
|---|---|
| Exit code 0 | `passed` |
| JUnit gate: every failing test failed on the baseline too, and the baseline exited non-zero | `passed` |
| JUnit gate: every failing test failed on the baseline too, but the baseline exited 0 | `failed`. The exit code has another cause |
| JUnit gate: a failing test that the baseline does not have | `failed`, with the new names |
| JUnit gate: no test passes now, and none passed on the baseline | `baseline_broken`. No fix can prove anything here |
| Gate without JUnit: failed now, passed on the baseline | `failed` |
| Failed now and on the baseline, without names to compare | `baseline_broken` |
| Failed now, and the gate could not run on the baseline | `failed`. There is nothing to compare with |
| The gate did not run or did not end: timeout, no report file, exit code 126 or 127 without JUnit | `failed` |

The round passes when no required gate is `failed`. `baseline_broken` does not block, and the person sees it.

A JUnit gate also fails when it ran no test, when it ran fewer than half of the tests of the baseline, or when it failed without naming a test and the baseline did not fail in the same way.

The server adds checks of its own, with ids that start with `brt:`: an empty change, a change over 5,000 lines, a change that could not be captured, a patch too large to show, and the constraints of the [shared memory](../reference/memory.md). A gate id in `gates.json` cannot hold `:`, so nobody can fake such a row.

**Passed does not mean checked.** A round can pass although no gate judged the change: the repo has no gates, every gate is `baseline_broken`, or every test was skipped. BRT keeps this apart (`checkScope` in [`checked.ts`](../../packages/protocol/src/runs/checked.ts): `all`, `part`, `none`, `unknown`) and says it wherever it says how the check went.

**Fewer passed tests.** Skipped tests are part of a total, so BRT compares the number of passed tests too (`fewerPassed` in the same file). It names a required gate, with both numbers, when at least 2 fewer tests passed than on the baseline, and that is more than a tenth of them or more than 10 tests:

| Passed before | Named from |
|---|---|
| 10 | 2 fewer |
| 50 | 6 fewer |
| 100 and more | 11 fewer |

- It stops an automatic delivery. An approval asks first only when fewer than half of the tests still pass.
- BRT cannot tell a skipped test from a removed one. The totals help: "1 of 10, before 10 of 10" is skipped, "1 of 1, before 10 of 10" is removed.
- A renamed test changes no number. One flaky test alone never counts.
- A worker that does not report the number of passed tests gives no such warning. When it is missing for the last round, that alone stops an automatic delivery.

### No fix round without a reason

- After a fix round that changed nothing, a failing round goes to a person. The same words would give the same change.
- A change that is only too large starts no fix round, because a session that must make a change smaller leaves work out. The review runs, then a person decides. When a later round is smaller, a warning says that work can be missing.
- **An empty change can be right.** When the session ended with a valid report and changed nothing, the run goes to the person with the question whether nothing needs to change. To accept is a discard. An empty change cannot be approved.
- When the change of a round cannot be captured, no gate runs and the run waits for a person with the reason. The session does not see the reason.

## One tree

What the gates checked, what the person saw and what is delivered is the same git tree.

1. Before each gate round the runner captures the workspace as a tree (`diff.captured`). It builds the index from the base commit and does not use the index of the session.
2. The gates judge the workspace. The verdict names the tree. The person sees its diff.
3. An approval names the tree on the page. The server refuses it when the run has a newer one.
4. The delivery commits exactly this tree with `git commit-tree`. It never looks at the working files again.

Files that change while the gates run are listed for the person and are not delivered. A verdict expires as soon as the implement session works again. An approval with override delivers the last captured tree, never edits that were not captured.

The patch is made by git from the two trees, with no diff driver and no text conversion of the repo. So a `.gitattributes` file cannot hide content from the person. The page shows control characters in file names as visible text.

## Review

The review session is new, reads only, and gets the ticket, the instructions and everything the person asked for. The newest words of the person win. It is a model and not a control: it can miss a problem.

- When its last message is no valid report, the run stops for a person.
- A review that nobody waits for any more, for example because a person sent a message, is read all the same. When it names a blocker, or its report cannot be read, the approval asks for a confirmation.
- **A blocker that went to a fix round stays open for the person.** The agent may argue against a blocker instead of fixing it, and no code can tell whether a change answers it. So an approval must confirm each of these fix rounds, else the server refuses it. Each one also stops automatic delivery for the rest of the run.

## Evaluate

The person sees the evidence pack: the diff, the verdicts, the findings, open decisions, warnings and the cost. The fields are in the [HTTP API](../reference/rest-api.md).

The server refuses an approval when

- the run is not in `to_evaluate` or `needs_attention`,
- the tree is not the last captured one, or the change is empty,
- a session still works, or a merge with a new base was not checked yet,
- the last round did not pass, or the session worked after it, and the person did not choose the override,
- a review was not read yet, or a blocker that went to a fix round is not confirmed,
- a plan waits for its decision, or the run is verify-only.

**Open decisions.** An agent lists choices that change what the person gets and that the ticket left open. The person can accept each one or ask for something else. Accepting starts nothing. Only the server writes that a decision was answered, so no text of an agent can do it. When a later report repeats an accepted choice with exactly the same text, the page does not ask again. For automatic delivery every such decision still counts as open.

**A message** to a run in `running` is refused: interrupt first. In `to_evaluate` and `needs_attention` it starts a new implement round, then gates and review.

**The whole file.** The page can show a whole file around the patch. The server asks the runner for it when a person opens it, and stores nothing.

- The runner reads only git objects of the captured tree and its base, and only files of the change. It follows no link, runs no filter, and does not read a clone that something tampered with.
- It hides known shapes of credentials line by line. The patch itself is not redacted.
- The patch stays the truth. The unchanged lines around it are the word of the runner, and the page says so.
- When the machine is offline or the folder is gone, the page shows the patch alone and says why.

## Deliver

A delivery starts after an approval, or after an [automatic decision](automatic-delivery.md).

1. The runner checks the message with the `commit-msg` hook of the workspace kit.
2. It commits the tree on the base commit. The commit is not signed, because nobody is there to answer a prompt. The author is the git identity of the runner's user.
3. It pushes without force. Right before, it checks that `origin` is still the one it reported at the start.
4. It opens the change request, or gives an open one of the same branch the new title and text.

**A delivery that a person approved never merges.** Only the [merge step](merge-and-revert.md) merges, and only after an automatic decision.

Every step is saved in the run record before the next one starts, so a delivery that a crash cut goes on from there and pushes nothing twice. A new tree after an earlier push becomes a commit on top of it.

**The text of the change request** starts with lines that BRT made: the ticket, the gate table, the tree, the override when there was one. Texts of an agent follow inside code fences, so they can mention nobody and close no other issue. A title that holds a link, a mention or markup is replaced by one made from the ticket title.

**The link of the change request** is what the runner reported. The server shows it only when it is a web link of one change request in the project of the run. See [Trust](trust.md#the-link-of-a-change-request).

### Push before the approval

A person who wants to try the change on their own machine can push the run branch first. The run stays in `to_evaluate`, and no change request is opened. The commit is the same one that a later delivery uses.

- It is refused when a change request of the branch is open, when the run is a follow-up run, or when it started from the worker's own copy of the base. In these cases a push would put code on the remote that no person approved or can see in the diff.
- While it runs, no session starts.
- It is an action of a person: the run is never delivered automatically after it.
- A discarded run leaves its branch on the remote.

`gates.json` can name a `start` command, and the agent can list steps to try. BRT shows both and never runs them.

## Plan step

With `plan: true` a person approves a plan before any code is written.

1. After the clone, a read-only session writes the plan: goal, changes, checks, what it will not do, and questions. The server checks its shape and limits and never cuts it. After one failed repeat, the problem waits for a person.
2. The run is `needs_input` and holds no slot. The plan has a number and a hash, so nobody can approve a plan that they did not see.
3. The person approves, asks for a change, or goes on without a plan.
4. Then the baseline runs, and a new implement session goes on with the conversation. The plan and the answers are data in its prompt.

**The lock.** While no person decided, one function (`planLock`) lets only these commands out: prepare, stop, interrupt, end of a session, and a read-only planning session without memory. The lock is in the server. An older server that reads the same database does not have it: see [Going back to an older server](../guides/upgrading.md#going-back-to-an-older-server).

The page compares the plan with the change and shows the difference. No gate and no decision reads this comparison. A run with a plan step is never delivered automatically, because the person approved a plan and not the change.

## Typed task

A run can have a task that a person typed, or that an AI session gave [through MCP](../guides/claude-code.md#start-a-run), in place of a ticket. It needs no forge and no tracker login.

- The run starts from the default branch as the worker has it. Nothing is fetched.
- An approval sends `run.keep`, never a delivery. The runner makes a commit of the approved tree in the clone and writes a patch file on the worker (`<state folder>/kept/`, readable only for its user). Before it reports success it applies the patch to the base and compares the trees.
- The runner refuses every command that would reach a remote for such a run, whatever the server says.
- A download asks the runner. The server hands out only a file with the size and hash of the approval, and stores no copy.
- The patch is kept for `BRT_KEPT_CHANGE_DAYS` days (90). It is removed only after two checks at least 24 hours apart found it due, so one wrong clock removes nothing.

## Verify only

A run with `mode: "verify"` gives an answer and no change. Its session is read-only. There are no gate rounds after it, no review and no delivery. The person can ask more questions and then closes the run.

## Cost limit

A run can have a limit in US dollars. It is a guard against runaway work, counted from the estimate that Claude Code reports. It is not a control against a hostile worker.

- The New run page fills in $10, or the value from the settings. A run of a schedule always has a limit, and a run of an MCP client gets at most the limit of its token. Only a run that is started through the plain API has none by itself.
- When the cost passes the limit, the server interrupts the session and the run waits in `needs_attention`. A higher limit lets it go on. A run can pass its limit by one model call: see [Budget of a session](sessions.md#budget-of-a-session).
- A person can change the limit while the run waits: queued, during prepare and baseline, or in `needs_input`, `needs_attention` and `to_evaluate`. The new value must be higher than what is spent, and at most $10,000.
- **A workspace run cannot change its limit.** When it is reached, evaluate the run or discard it.
- Every change is an event, so the history shows it.

## After a restart

The engine keeps no state of its own. It folds the stored events of a run into facts ([`facts.ts`](../../packages/server/src/runs/facts.ts)). After a restart or a reconnect the server sends the command that is still open again, with the same id.

- **One event, one transaction.** The server stores an event together with the steps it causes, or nothing. An event that is not stored is not acknowledged, so the runner sends it again.
- When a step fails with an error that cannot pass by itself, the event is stored and the run goes to `needs_attention`. The machine and its other runs go on.
- When a session ends by itself, the run goes to `needs_attention`, not to `failed`, because the workspace is still there. The next message starts a new session.
- **A delivery that nobody works on** is found by the heartbeat. After 30 seconds the run needs attention, and the reason says that the branch may be pushed and a change request may be open.
- A message to a prompt run that got lost is not sent again. Write it again.
