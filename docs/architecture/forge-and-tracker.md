# Forge and tracker

The **forge** holds the code and the change requests. The **tracker** holds the tickets. The runner talks to both through command line programs that are logged in on the worker. The server never calls a forge or a tracker.

| | GitHub | GitLab | Jira |
|---|---|---|---|
| Program | `gh` | `glab` | `twg` |
| Tickets | issues, by number | no | tickets, by key such as `PROJ-123` |
| Change requests | pull requests | merge requests | |
| Merge step of automatic delivery | yes | switched off | |
| Tried on a real server | yes | **no** | Jira Cloud only |

**Tickets and merge requests on GitLab are not ready.** They were never tried on a real GitLab. The adapter was tested only with answers from recordings and answers made by hand. How to set up Jira, and what exists for GitLab, is in [Jira, and GitLab](../guides/gitlab-jira.md).

## Two interfaces

Both are in [`adapters.ts`](../../packages/runner/src/forge/adapters.ts). `FORGE` and `TRACKER` in `workflow.env` choose the adapter. Without them the worker uses GitHub for both. `BRT_TRACKER` sets the tracker from the environment of the runner.

| Interface | Does |
|---|---|
| `Forge` | Find, open and edit the change request of a branch, read its state and checks, and for GitHub the [merge step](merge-and-revert.md) |
| `Tracker` | Read one ticket, list open tickets with a label, write one comment |

An adapter also names the variables and folders where its program keeps a login. Sessions and gates never get any of them, also not those of a program that the worker does not use. See [Environment of commands](environment.md#gh).

Rules for every adapter:

- **The run keeps its forge and tracker.** Both are saved when the run is prepared. A later change of `workflow.env` changes no delivery of an older run.
- **A program runs in an empty folder,** not in the clone. In a clone, `glab` would take the project from the git remotes and write into `.git/config`.
- **Values from a ticket or a repo are never read as an option.** They go in the form `--flag=value`.
- **The answer is parsed strictly.** Words of an error can be in any language, so only codes are read.
- Every call has a time limit.

A worker with GitHub issues next to another forge is refused. The runner would read issues on GitHub in a project with the same name, and that can be the public project of a stranger.

### Which host

The host is `FORGE_HOST`, else the host in the address of `origin`. An SSH address can hold an alias from `~/.ssh/config`, which is no real host. So for GitHub the host of `origin` counts only when it is `github.com`, a `*.ghe.com` host, or a host that `gh` has a login for. Any other stops the run before a call, and the message names `FORGE_HOST`. A GitLab under a path prefix (`https://host/gitlab/`) is not supported.

## Tickets

- A run names its ticket by a number or by a key, never both. A run with a key goes only to a runner whose tracker reads keys, and a run with a number only to one whose tracker does not.
- The key is checked against a pattern on the server and again on the runner, because it becomes part of a branch name.
- Branch: `<type>/<KEY>-<n>`. Titles: `type(KEY-n): subject`. For GitHub issues, `KEY` is `TICKET_KEY` of `workflow.env`.
- After prepare the server checks that the runner read the ticket of this run. Otherwise the run fails.
- The text of the change request starts with `Closes #n` for an issue and with `Ticket: PROJ-123` for a key.
- A Jira description is turned into light Markdown. Text over 64 KB is cut, with a mark at the end.

The ticket text goes to the agent as data. A person who can write the ticket can try to steer the agent. See [Text of an agent](trust.md#text-of-an-agent) for what such text can never do.

## Comment on a Jira ticket

After a delivery the runner writes one comment on a ticket with a key: fixed text and the link. No text of an agent takes part, and the status of the ticket does not change. A GitHub issue gets no comment, because the change request is linked to it.

**Rather no comment than two.** The runner saves "started" before the call. When it is cut in between, it does not try again and says that the comment may exist. A person gets the button "Comment again" only when every failed try is known to have written nothing. A failed comment never changes the delivery.

## State of a change request

For a delivered run the server asks the runner every 3 minutes for the state and the checks, until the change request is merged or closed, or for 14 days. The machine must be online.

| Answer | Effect |
|---|---|
| State and checks | Shown on the page |
| The login may not read checks | "Not known", never "no checks". This happens with fine-grained tokens of GitHub. The preflight says it early |
| No change request has this branch | The page says so. The server asks less often, down to once an hour |
| The forge cannot be read | Logged. Nothing on the run changes |

For an open one the runner also reads the names of failing checks, whether there is a conflict, how many reviewers ask for changes, and how many comments there are. **Only numbers and names. The text of a comment never reaches BRT.** With one of the first three the run shows "The pull request needs a look". GitHub forgets now and then whether there is a conflict. The mark then stays as it was, so it does not blink. A notice for the mark is a setting, off by default.

These facts change what a page says, and nothing else. No gate and no decision reads them, and `delivered` stays final. BRT never answers a comment, runs a check again or closes anything because of them.

## Follow-up run

A person can start a new run on the change request of a delivered run, for example to repair a failing check. It is a normal run: a new clone, all gates, a new evaluation.

- It needs instructions of the person. BRT copies no text from the forge into them.
- The server takes the branch name from the delivered run, never from the request, and checks it like a name that a person gives.
- The runner finds the branch on `origin` and asks, as for [every branch that exists already](run-pipeline.md#prepare). With "Continue" the delivery updates the same change request.
- A run that continued a branch is never delivered automatically.
- **It cannot solve a conflict.** A delivery makes a commit with one parent, so it cannot record a merge. Solve a conflict on the forge.
- Workspace runs have no follow-up run.

**The prepared branch is compared.** The runner names the branch it prepared. When it is not the one that the server sent, or not the one that the ticket gives, the evaluation shows both names, and only a person can approve.
