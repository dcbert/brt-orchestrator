# Workspace runs

A ticket can need changes in several repos that lie side by side in one folder. A **workspace run** is one ticket run for that whole folder: one session, one evaluation, one change request for each changed repo. How to use it is in the [guide](../guides/workspace-runs.md). Everything that is not named here works as in a run on one repo.

## Words

| Word | Meaning |
|---|---|
| Workspace | The folder on a worker that holds the repos and `agent-docs/`. A runner has at most one |
| Workspace name | The name of that folder, or `BRT_WORKSPACE_NAME` |
| Alias | The short name of a repo in `REPOS` of `workflow.env`. Every `repo` field of a per-repo event holds one |
| Picked repos | The repos that a person chose for the run. Without a choice: all |
| Changed repo | A repo whose captured tree differs from its base commit |
| Base copy | All repos at their base commit, in a folder beside the clones. The baseline runs there |
| Last capture | The repo list of the last `gates.finished`. A repo that changed only in an earlier round is not in it |

## Rules

1. **One run, one approval.** A person approves all changed repos or none.
2. **The orchestrator decides which repos changed,** from the captured trees and never from a text of the session.
3. **One tree for each repo.** The gates judge it, the person sees it, and the delivery commits exactly it.
4. **No change request before the approval.**
5. **The commands of a repo can write only in the clone of that repo.**

## Placement and limits

The server sends the run only to a machine that reports the same workspace name and says the capability `workspace`. It checks the capability again right before it sends the command, because an older runner can have connected in between.

**The server compares names only.** Two workers with the same folder name and different repos look like one workspace. Give one of them another name with `BRT_WORKSPACE_NAME`.

The run holds one slot. For the limit of a repo it counts for **every** repo that it may change, because nobody knows at the start which ones it will change. Before it is prepared it counts for all repos of its machine. If the server does not know those, it counts for each repo that has a limit. So an unrelated run can wait for it. The waiting reason names the workspace run and its machine.

**The runner takes the repos from its own `workflow.env`,** never from the command. A picked name only selects an entry and never becomes a path. The preparation fails when two repos share an alias, a path or a forge project, when one repo lies inside another, or when a repo cannot be cloned.

## Folder of a run

```
<state folder>/runs/<run id>/
  brt-run.json                          record of the run, one entry for each repo
  base/<repo path>/                     base copy, made new for each baseline
  out/repos/<alias>/<round>/<gate id>/  output of a gate
  ws/                                   the session starts here
    AGENTS.md  CLAUDE.md  .claude/      kit files
    <repo path>/                        one clone for each repo
```

The clones are in `ws/`, so a file search of the session does not find the base copies or gate output, and no repo can have the name of a runner file.

**The root of `ws/` is guarded like a clone,** because Claude Code loads settings and instructions from the folder where it starts.

- The file tools of a session write only inside a clone.
- The session sandbox makes the known names (`.claude`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md` and so on) read-only at the root and in each folder above a clone. The rest of the root stays writable for the Bash tool, because Claude Code keeps its start folder writable.
- The runner compares the root with its record after each Bash call, after each round and before each command. **Any new or changed entry stops the run,** and nothing is removed.
- `AGENTS.md`, `CLAUDE.md` and `CLAUDE.local.md` at the root of a clone may not change either. A ticket that must change them cannot be done by a workspace run.

Without the sandbox this check is the only layer, and a process that a gate leaves behind can change files between two checks.

## Stages

| Stage | Difference |
|---|---|
| Prepare | All repos are cloned, with the same branch name in each. No setup runs |
| Baseline | Skipped. The baseline of a repo runs inside the first gate round in which that repo is changed |
| Implement | One session in `ws/`. The prompt names the repos and their paths |
| Gates | For each changed repo, see below |
| Fix | The failed gates go to the session, grouped by repo |
| Review | One read-only session. A finding can name a repo, only for the display |
| Evaluate | One card for each changed repo. The approval sends the tree of each |
| Deliver | One commit, push and change request for each changed repo |

### A gate round

1. **Capture every repo first.** A tree that is equal to the base means "not changed".
2. **Run the missing baselines,** each in a new base copy with its own setup.
3. **Run setup and gates** in the clones of the changed repos, one repo after the other. The setup runs once, and again when the [installed packages](sandbox.md#git-in-the-clone) changed.
4. **Close the round** with one `gates.finished` that lists each changed repo with its tree.

The base copy holds all repos, so a path such as `../shared` finds its neighbour at the base commit. Only the repo under test gets its setup there.

### The verdict

Each gate is judged against the baseline of the same repo, by the same function as in a run on one repo. In addition:

- The limit of 5,000 changed lines counts all repos together.
- A failed setup, or a repo with gates and no result, fails the round. A failed setup goes to a person and not to a fix round.
- A repo that could not be captured goes to a person. **No override can drop such a repo.**
- A repo without gates does not fail the round. The evidence says that it was not checked.
- If a gate wrote into another repo, the evidence names it. Nothing of that is delivered.

## Delivery

The approval must name exactly the repos and trees of the last capture. The runner works in phases, so a failure leaves as little as possible half done:

1. Check the commit message once with the hook of the kit.
2. Make the commit in each repo.
3. Try each push with `--dry-run`. **If one repo fails up to here, no repo is pushed.**
4. Push all branches, without force.
5. Open the change requests. With two or more they start as drafts.
6. Write the links to the other change requests into each description.
7. Mark the drafts as ready, only when all repos have come this far.

Only the repo that has the issue gets `Closes #n`. The others get `Ticket: <project>#n`, which closes nothing.

**A delivery over several repos is not atomic.** A push can still fail after the dry run, for example because of a protected branch. Then:

- The run waits for a person. The reason names what is delivered and what failed, and open change requests stay drafts.
- "Approve again" does only what is missing. A branch never gets a second change request.
- New work goes on the same branches. If a repo is not changed any more, its change request stays open and is marked "not part of the change any more". A person closes it, because the runner never does.
- Discard closes nothing on the forge.

## Automatic delivery

**Experimental, off by default.** The rules of [Automatic delivery](automatic-delivery.md) hold for each repo. There is one decision, one delivery and one merge command for all.

- Every changed repo, the workspace and the projects that apply must be on. One that is off stops the whole run.
- Always for a person: a run that merged a repo before, a run whose earlier delivery had a repo that is not changed now, and two repos with the same forge project.
- An act of a person on one change request counts for the whole run, in all repos.
- A moved base stops the merge. There is no base merge.

### Merge

The runner checks **all** repos first. If one waits or is refused, nothing is merged. Then it merges one repo after the other, in the order of the clones. Before each merge it reads all repos again that are not merged. The first merge that is not clean stops the rest.

| What happened | The run |
|---|---|
| BRT merged every repo | `delivered`, automatically |
| Every repo is merged, some by a person | `delivered`, with the state of each repo |
| Some merged, one refused | Waits for a person: "merged: api; not merged: web" |
| An answer is missing or not clear | Waits for a person: "not known: web (it may be merged)" |

After a merge that merged or may have merged something, **no other merge command goes out for this run**. BRT takes nothing back by itself. A person merges the rest on the forge, or [reverts](merge-and-revert.md#revert) each merged repo with its own button.

**What cannot be guaranteed:**

- Between the last read and the merge call a person can still act. That one step then happens, and no other after it.
- "Stop all" cannot take back a command that the runner works on, and that command can merge its other repos. The Stop button of the run ends it before the next repo.
- When the runner crashes between two merges, it reads the forge and does not guess. A repo that somebody else may have merged stops the rest.

## State of the change requests

The server asks for the state of each change request on its own. The runner answers only for a project that this run delivered to. The board and the run page show one line for each repo.

## Known limits

- A gate that needs a neighbour repo to be built, and not only present, fails in the base copy. Its old failures cannot be told from new ones.
- Each changed repo needs one more checkout of all repos and a second setup.
- All picked repos are cloned, also those that the ticket does not touch. Pick the repos to save time.
- A run with an issue number works with GitHub only. With another forge, tickets need a key.
