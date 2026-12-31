# Automatic delivery

**Experimental, off by default.** With automatic delivery the server delivers a run and lets the runner merge its change request, and no person approves it. This page explains how the server decides. How the merge works is in [Merge step and revert](merge-and-revert.md). How to use it is in the [guide](../guides/automatic-delivery.md).

**Green gates do not prove that a change is right.** Read [Risks](#risks) before you switch it on.

## The rules behind it

1. **Any doubt means that a person approves.** A setting that cannot be read is off. An unknown warning, action or state stops.
2. **Text of an agent can stop an automatic delivery. It can never allow one.**
3. **The decision is code over stored facts.** No clock, no call, no judgement of a model about whether it is safe.
4. **Off wins at once,** also after the decision and until the last moment before the merge call.
5. **The forge must agree.** A change request without a passed check of the forge is never merged automatically.
6. **Never a loop.** One decision for each tree. A refused merge is not tried again without a person.

## Modes of the server

| `BRT_AUTO_DELIVERY` | Effect |
|---|---|
| `shadow` (default) | The decision is made, stored and shown. **Every run still waits for a person** |
| `on` | A run whose decision is automatic is delivered and merged |
| `off` | Nothing is automatic, and nobody can start it again in the web UI. The server writes a line in the settings log at each start, so a run that was on its way before stays with a person |

A change from `shadow` to `on` writes no such line.

## Levels

A run is automatic only when every level that applies to it says so. The strictest wins.

| Run | Levels that must all be on |
|---|---|
| Ticket run on one repo | The repo, and [the projects](projects.md) that apply |
| Workspace run | Every repo with a change, the workspace, and the projects that apply |
| Prompt run, terminal session, verify-only run | Never |

A level that has no stored value is off. Each change has a route of its own and adds a line to a log that only grows: time, actor, scope, field, old and new value. `PUT /api/settings` never changes it. The routes are in [HTTP API](../reference/rest-api.md).

**Who switched it on** is a user, when the server has users. With the shared login it is a name that the person typed, and **nobody verifies it**.

## Binding

A repo alias is only a name that a machine reports. Any machine can report it. So a person who switches a level on also confirms what stands behind the name:

| Level | Bound to |
|---|---|
| Repo | The forge project (forge, host, path) and the machines that report it |
| Workspace | The machines |
| Project | See [Projects](projects.md) |

- Only an enabled, online machine with a token of its own can be bound. A machine with the shared token cannot.
- When the machines report different forge projects, nothing is bound.
- If something changed between the dialog and the click, the server answers 409 and binds nothing.
- A machine is bound as it was enrolled. A machine that was deleted and added again is another machine.
- A machine is added as carefully as a level is switched on. Removing one needs no confirmation. Without a machine the level counts as off. Switching off removes the binding.

**Where the forge project comes from.** The runner reads `origin` as its own git resolves it. It reports a project only when `origin` pushes to the place that it fetches from. The server accepts plain `https` and SSH addresses with printable ASCII characters only, so a letter that looks alike is never equal. The path must be the project in `workflow.env`.

**Before each push,** of every delivery, the runner reads both addresses again. If they differ from each other or from the reported origin, nothing is pushed. This check compares addresses. It cannot see a redirect in the git configuration of the host, such as `core.sshCommand`. A session cannot write that configuration, but whoever controls the worker can.

## The decision

The function is [`autoDeliveryDecision`](../../packages/protocol/src/delivery/delivery-decision.ts). The server calls it once when a run arrives at Evaluate after a review without a blocker. It stores the result as `delivery.decided`, with every check, every reason and the settings of that moment. A restart never decides again for the same tree. If the code fails, the result is "a person approves".

All eight checks are always made, so the page can show every reason.

| # | Check | Passes when |
|---|---|---|
| 1 | `setting` | Automatic delivery is not stopped, the login is on, and every level is on and bound to this machine and this forge project |
| 2 | `run` | It is a ticket run that may be automatic, and no person has stepped in. See [below](#when-a-person-acted) |
| 3 | `runner` | The machine is online, and the runner says that it can merge and can look at a change request before a push. The forge is GitHub, and the merge method is not `rebase` |
| 4 | `gates_green` | The last gate round passed, and the captured tree is known |
| 5 | `real_gates` | Each changed repo has at least one required gate of its own that passed with real tests, also compared with the baseline. The gate list did not change during the run |
| 6 | `no_open_warnings` | The evidence has no warning. All kinds stop, also kinds that are added later |
| 7 | `size` | At most 400 changed lines and 15 files for each repo. Both limits can be set for a repo |
| 8 | `protected_paths` | No file on a protected path is added, changed, deleted or renamed |

**These runs are never automatic:** a verify-only run, a plan step, a run that a schedule or an MCP client started, a run from the local copy, a run on a branch that existed already, a run whose branch a person had pushed before the approval, and a run with a preset that holds it back.

**What the server cannot see** in check 5 is the command of a gate. A gate that runs `true` passes. The gate list is a file of the operator of the worker, so the operator must take care of it.

### Warnings that stop

Every warning that the Evaluate page shows also stops an automatic delivery. The list is in [`evidence-warnings.ts`](../../packages/protocol/src/runs/evidence-warnings.ts). The groups:

- **Review:** a blocker or major finding, also one that a fix round answered or that stopped the run earlier; no review; a report that cannot be read; decisions that the agent made without you.
- **Gates:** no gates, a gate that was red on the base already, a required gate with only skipped tests or with clearly fewer passed tests, a Python environment of the gates that changed or could not be compared, files that changed while gates ran, a change that became smaller to pass the size limit, a failed setup, a constraint that failed or could not be read.
- **Change:** a cut patch, a binary file, `.gitattributes`, ignore rules that hide files, a credential in an added line of any round.
- **Start:** another branch than expected, a branch that exists on the remote, a ticket of a repo that is not in the run.
- **Isolation:** gates without the sandbox, or a sandbox with an opening: shared cache, host network, open folders, or targets in `BRT_SANDBOX_GATE_ALLOW`. A repo that needs such an opening cannot use automatic delivery.
- **Record:** a refused tool call, or lost events.

Minor findings and notes are no warnings and do not stop.

### Protected paths

This list is built in and cannot be switched off. Each file can change the forge's checks or the rules for agents:

`.github/**`, `.gitlab-ci.yml`, `.gitlab/**`, `.circleci/**`, `agent-docs/**`, `**/.claude/**`, `**/AGENTS.md`, `**/CLAUDE.md`, `**/CODEOWNERS`, `.gitmodules`, `**/.gitattributes`

Each repo can add up to 50 patterns of its own. **Add the scripts that your CI calls.** They are not in the built-in list. The comparison ignores upper and lower case. A path that cannot be judged stops: one with `..`, a control character or a backslash, a symbolic link, a submodule, or a rename without its old path.

## When a person acted

| Action | Effect on later decisions of the run |
|---|---|
| Request changes, a message to the agent, an answer to an open decision | A person approves for the rest of the run |
| Approve, discard, stop, a choice about an existing branch, a push of the branch before the approval | A person approves |
| An act on the forge: close, merge, set to draft, change the base, delete the branch | A person approves for the rest of the run |
| A higher cost limit, an interrupted turn | Automatic again, but only on a gate round that **started after** the action |
| An action that the code does not know | A person approves |

The order is the order of the stored events. A clock is never read, because the clock of a runner is only a claim. When the order cannot be proven, a person approves.

A person who had to step in did part of the work. That is why such a run is not one that BRT did alone.

## After the decision

```mermaid
stateDiagram-v2
  [*] --> decided: review without a blocker
  decided --> to_evaluate: a person approves
  decided --> delivering: automatic, mode on
  delivering --> merging: change request open
  merging --> delivered: merged
  merging --> running: the base moved, all checks again
  running --> decided: a new decision
  merging --> needs_attention: refused, stopped, 60 minutes over
```

`merging` holds no slot, because waiting for the forge can take an hour.

**All eight checks are made again** right before the delivery and before each merge command, with the settings of now. The server also compares the tree, the round, the projects and the merge method with the decision.

- A limit that became stricter counts. A looser one does not widen a decision that is stored.
- The decision holds the last line of the settings log that switched something off. When a later such line exists, a person approves, **also when automatic delivery was started again since**.
- The target of the merge comes from the binding, never from a link that the runner reported.
- An automatic delivery never writes `evaluation.recorded`. That event always means that a person decided.

The event and the new state of the run are stored in one transaction, and only then the command is sent. After a restart, a command without an answer goes out again with the same id.

## The base branch moved

Another change can reach the base branch while a run waits. Then the change was not tested together with it. For a run on one repo:

1. The runner sees it before a merge try, answers `base_moved` and merges nothing.
2. The server makes all checks again and sends `run.merge_base`.
3. The runner merges the new base into the delivered commit, inside the workspace of the run. No hook, merge driver or git configuration takes part. Nothing is pushed.
4. The gates run on the new base alone, as a new baseline, and on the merged tree. The review runs again.
5. The server makes a **new decision**. The stricter limits of the first decision and of now count.
6. The new commit is pushed without force, and the merge step starts again.

| Case | Result |
|---|---|
| Conflict, a failed gate, or a blocker after the base merge | A person decides. **No agent repairs anything on this way** |
| The base moved a third time | A person decides. A run gets at most 2 base merges |
| The new base does not contain the old one | A person decides |
| The merge changes a file that the delivered change did not touch | A person approves. This can also stop a run that is fine, for example after a rename |
| A workspace run or a revert | No base merge. A person decides |

A base merge that was not checked to the end cannot be approved, also not with an override. "Request changes" is the way on. Size and protected paths are judged on what the merge would add to the base branch.

## A second automatic delivery

After a base merge, a run delivers a second time. In the minutes between, a person can have closed or merged the change request. That is a decision, and BRT does not work against it.

- The command names the change request and commit of the delivery before. The runner looks at that one, by its number, before a base merge and right before the push.
- When it is closed, merged, a draft, on another base, set to merge by itself, at a commit that is not from this run, without its branch, or not readable, **nothing is pushed and no other change request is opened**.
- It looks again after the push. The push itself has no condition on the forge. A person who acts in exactly that moment gets the new commit on the branch. The run then says so, and no merge follows.
- When a person approves later, that is a new decision. Then the runner opens a new change request in place of a closed one.

**A crash while a change request is opened.** The runner saves a mark before it opens one. When it finds the mark after a restart, it reads what is on the forge and never opens a second one. If the mark cannot be saved, nothing is opened.

**A result that comes late or never.** The first late result of the last command is taken as knowledge: the page shows the commit and the link, and the state of the run does not change. While the result of any delivery is not known, a person approves.

**A server that was restored from a backup** counts its commands from an older number. The runner keeps the number and the content of its last delivery command. It answers an old command from its record or with a refusal, and never pushes or merges a second time because of it. The run then goes to a person.

## Stop

"Stop all automatic deliveries" is in the Settings and in the shell of every page. It sends every run in `merging` to a person. No new merge or base merge starts, and reverts are not merged automatically. `BRT_AUTO_DELIVERY=off` does the same for an operator without access to the page.

**A merge call that is already at the forge cannot be taken back.** For a workspace run, a command that the runner already works on can also still merge its other repos. The Stop button of the run ends that.

## What people see

- A mark on every page while any level is on.
- In the change request: "No person approved this change", with the table of the checks, before any text of an agent.
- A notice at each automatic merge, each refused merge, and after a base merge.
- The last 10 automatic deliveries of each repo, a filter on the board, and a "Looked at" mark that approves nothing.
- A permanent warning for a repo without branch protection, or when the protection is not known.

## What protects, and what remains

| Attempt or fault | Protection | What remains |
|---|---|---|
| A run changes its gates | The list is outside the clone, and its hash is compared | A gate runs code of the repo, so a change can weaken a test. Use protected paths and checks of the forge |
| A run changes the limits | They are on the server. No route can be reached from a session in the sandbox | Without the sandbox, a session on a desktop could read a browser cookie |
| A run changes the CI | Built-in protected paths | Scripts that the CI calls: add them |
| An agent writes that a person approved | No check reads text as a permission | Nothing known |
| A runner reports green gates that never ran | The required checks of the forge | **A repo without branch protection has no independent check** |
| Two runs merge one after the other | The second one sees that the base moved | More waiting on a busy repo |
| Somebody switches it on by mistake | A dialog with all limits, and the name of the repo typed by hand | A person who confirms anyway |

## Risks

1. **Green gates are not correctness.** The checks make the set of changes smaller. A wrong change inside the limits is merged.
2. **The review is a model and not a control.** Code can mislead it. A runner could also report a review that never took place.
3. **Merged can mean live.** When the default branch deploys, an automatic delivery is an automatic deployment.
4. **A runner that is taken over holds the forge login.** Only the rules of the forge stop it. Nothing on the worker itself forbids a merge: every bound runner of a current version can do it. Give the runner a login that is **not an administrator** of the project.
5. **Without branch protection, the word of the runner is the only proof** of the gates, of the checks and of the merge. BRT allows this and shows a permanent warning. The warning does not remove the risk.
6. **A hostile ticket can steer the agent** to a change that passes every check. Nothing here judges intent.
7. **After a base merge the merged tree is code that no person saw.** Gates, review and the checks of the forge ran on it.
8. **A delivery over several repos can end half merged.** See [Workspace runs](workspace-runs.md#merge).
9. **The time between decision and merge** can be up to an hour. The checks before each merge cover the known cases.
