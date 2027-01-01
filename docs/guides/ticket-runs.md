# Ticket runs

A ticket run turns one issue into one pull request (or merge request), with mechanical gates and one evaluation by you at the end. Unless automatic delivery is on for the repo (off by default; see [Automatic delivery](../architecture/automatic-delivery.md)), nothing is delivered before you approve, and nothing is merged.

## The stages

A ticket run goes through these stages:

```mermaid
flowchart LR
  prepare --> baseline --> implement --> gates
  gates -- "failed" --> fix
  fix --> gates
  gates -- "passed" --> review
  review -- "blocker, once" --> fix
  review -- "no blocker" --> evaluate
  evaluate -- "request changes" --> implement
  evaluate -- "approve" --> deliver
  gates -- "still failing after 3 fixes" --> attention["needs attention"]
```

A ticket run takes an issue number, or a ticket key such as `PROJ-123` when the worker's tracker names tickets by key (the GitHub tracker does not), and goes through: prepare (fetch the issue, clone, branch `<type>/<KEY>-<n>` or `<type>/PROJ-123`, setup), baseline gates on the base commit, implement, gates, up to 3 fix rounds, a read-only review, your one evaluation, and deliver (commit, push without force, open the PR). Unless automatic delivery is on for the repo (off by default), nothing is delivered before you approve, and nothing is merged.

The run page groups these stages into five stations: **Prepare**, **Build**, **Check**, **Review** and **You**. The column "On the page" names the station of each stage. When BRT merges the change by itself, the last station is named **Deliver** during the merge and **Merged** after it.

| Stage | On the page | What happens | Who decides |
|---|---|---|---|
| prepare | Prepare | The runner reads the issue, clones the repo into a new run workspace, creates the branch and runs the setup commands. It stops in `needs_attention` when it cannot fetch the default branch (see [troubleshooting](troubleshooting.md#a-ticket-run-needs-attention)). It also checks whether the branch already exists on the remote, and if so, which open PR or MR it has. When it does, the run stops before any session and asks you: continue from the remote branch, use another branch name, or stop the run (see [troubleshooting](troubleshooting.md#a-ticket-run-needs-attention)). | runner |
| baseline | Prepare | The gates run on the base commit (round 0), so later rounds can tell new failures from old ones. | gates |
| implement | Build | A Claude Code session makes the change and ends with a short JSON report. | the session works; it decides nothing |
| gates | Check | The runner captures the change as a git tree and runs the gates on it. | the orchestrator, from the gate results against the baseline |
| fix | Build | When the gates fail, the implement session gets the failures. Up to 3 fix rounds; then the run needs attention, and earlier when a fix round changed nothing. A change that is only too large (more than 5,000 lines) gets no fix round: the review runs, and then you decide about the size. An empty change after a turn that ended with a valid report gets no fix round: the run goes to evaluate, and you decide whether nothing needs to change. | gates |
| review | Review | A read-only review session reads the change. A blocker is sent back to the implement session once. | the orchestrator, from the parsed findings |
| evaluate | You | The run waits for you with its evidence pack. You can have the run branch pushed first, to [try the change](evaluate-a-run.md#try-it-before-you-decide). | you |
| deliver | You | Commit exactly the judged tree, push without force, open the PR. | runner, after your approval, or after a decision with the result automatic when automatic delivery is on for the repo (off by default) |

## Start a ticket run

In the new-run form choose **ticket**, the repo (the form offers the one of your last run, or the only one; with several repos and no earlier run you choose), and the issue number (or a key such as `PROJ-123` on a Jira worker). Once you stop typing, the title of the ticket shows under the field, read by a machine that has the repo, so a wrong number shows before the run is queued. When the tracker has no such ticket the line says so; when no machine can look it up (none is online with the repo, or its runner is older) it says that too. In both cases the run can still start; when a machine was asked and gave no ticket (it is not there, the tracker refused, or the machine did not answer), the form asks once before it starts the run. Optionally pick a change type, a model, labels, a priority and a machine, and change the [cost limit](#the-default-limit). Templates in **Settings** save a set of these values. The form can show one [suggestion](suggestions.md), for example a cost limit.

The form has a field **Agent** when a machine has another coding agent than Claude. For now another agent can only do [typed tasks](typed-task.md), so a run for an issue uses Claude, also when **Settings** > **Default agent** names another one. The field says why.

You can add optional instructions (at most 4,000 characters) to a ticket run in the new-run form. The implement session gets them with the issue, the reviewer gets them as context, and the evidence pack shows them. They are not copied into the PR.

The **Preset** field says how much checking the run gets: "Full" is what this page describes, "Quick" has no review, and you can save your own. See [Choose how much checking a run gets](presets.md).

With **Approve a plan first** the run stops before any code is written and waits for you: see [Approve a plan first](plan-first.md).

A run can also be started with `POST /api/runs`; see [rest-api.md](../reference/rest-api.md#create-a-run).

## Follow-up run

A delivered run is final. To go on with its pull request (a reviewer asks for a change, a check fails), click **Start a follow-up run** on the Evaluate page of the delivered run (the station **You**). It is there for every delivered ticket run on one repo.

1. The new-run form opens with the repo and the issue. Write under **Instructions** what the run must do. They are required, and BRT copies no comment, review or check result into the form.
2. The run takes the branch of the delivered run. When that branch is still on the remote, the run stops before any session and asks you. **Continue from the remote branch** builds on its commits, and the delivery updates the same pull request with the new commit, title and text. With another branch name the run starts from the default branch and gets its own pull request.
3. When the branch is gone, the run starts from the default branch, and the delivery opens a new pull request. It also opens a new one when the old one is merged or closed.

When BRT reverted the delivery, the form says what happens to the reverted change. After a merge commit it **does not come back** when you continue the old branch, because git counts its commits as merged. To have it again, choose another branch name when the run asks, and ask for the change under **Instructions**. After a squash merge it does come back with the old branch.

The run then goes through all stages like any other. A run that continued the branch always waits for your approval, also when automatic delivery is on. The push is never forced: when somebody pushed to the branch after the run was prepared, the push is refused and their commit stays. When the machine prepared the run on another branch than the server sent, the Evaluate page names both branches and the run waits for your approval. Both run pages link to each other.

It needs a runner of this version or newer (the capability `remote_branch_start`); without one the run waits in the queue and says so. With **Verify only**, another repo or another issue in the form, the run is an ordinary run without the link and the branch. A follow-up run cannot solve a conflict with the default branch: solve that on the forge.

A follow-up run takes a [preset](presets.md) like any other ticket run; it does not take over the one of the delivered run. It cannot be read-only: when the default of the project is "Verify only", the form uses "Full" and says so.

## Verify only

Choose **Verify only** in the **Preset** field of the new-run form when you want an answer, not a change: for example "is this ticket already done?" or "where is this handled?". The run then:

- starts the session read-only: it can read and search the clone, but not change a file;
- runs no gates, no fix round, no review and no delivery;
- goes to **to evaluate** when the session ends its turn with its report.

Read the report on the Evaluate page. **Ask a follow-up question** sends a question to the same read-only session, and the run waits for you again. **Close the run** ends it (it is recorded as discarded, with the note "Closed after verify."). Approve is not offered: nothing is delivered.

**Run the gates on the base** (only with Verify only, not for a whole workspace) runs the gates of `gates.json` once on the base branch, before the session. Use it to see whether the base builds and passes; the evidence pack shows the result as the baseline. It is off by default because setup and gates take time.

A prompt run can be verify-only too (**Verify only** under **Options**): its session is read-only. It needs a runner that says the capability `read_only_prompt` (every runner of this version); with an older runner the run waits in the queue, and its reason says so. The run page says **Verify only** after the state, for both kinds.

## The cost limit

A cost limit is for the whole run: the implement session, the reviews and the fix rounds together. Amounts are estimates of Claude Code, not a bill.

This section is about runs with Claude. A [typed task](typed-task.md#start-the-run) with another agent keeps its limit in the same way; its amounts come from the service of that agent, see [Coding agents](coding-agents.md#limits).

- Claude Code reports the cost of a turn only when the turn ends, and a turn can take more than an hour. While a turn is open, the pages show the cost before it with "this turn not counted yet", or "cost not counted yet" when there is no cost before it. The limit works during the turn: Claude Code stops the turn when it reaches it.
- Each session gets only what is left of the limit. When a review spent money, the next fix or request for changes goes to a new implement session with what is left. It goes on with the conversation of the earlier one, so the agent does not read everything again. Claude Code reads the conversation anew, which is part of the cost of that session.
- When less than $0.25 is left, no session starts and the run stops at its cost limit. Raise the limit to go on. A limit under $1 may stop a run before its review.
- A session that ends without a report of its cost (its runner restarted or crashed during a turn, or BRT ended it in a turn that gave no result) counts with all the money it was given, because nobody knows what it spent. The message says how much that is and what limit is needed to go on.
- A run has one implement session at a time: when a new one takes over, the one before it is ended first. When a background agent of the old one was still at work then, the cost of that cut turn can be missing from the run's cost: at most one background turn or model call for each replacement.
- A workspace run cannot raise its limit yet, so for its limit only the reported cost counts: what a lost session spent without a report is not in it.
- A run can pass its limit by the model call that is under way when the money ends, not by a whole session. This is usually well below $1.
- Prompt runs cannot raise their limit either. When one stops at it, it needs attention with the message "stopped at its cost limit of $0.30" (with its own limit), and you evaluate or discard it.
- The conversation is a file that Claude Code keeps on the machine of the run. When it cannot be loaded (deleted, or a container that lost its files), or the runner is too old for this, the new session starts from the ticket and the change in the run workspace, with the full instruction. The transcript of the run says so.

### The default limit

**New run** fills in a limit of **$10** for a ticket run on one repo: an issue, a [typed task](typed-task.md), a follow-up run or a verify-only run. The field says where the value comes from, and you see it in the summary before you start.

| You want | Do this |
|---|---|
| Another limit for this run | Write it in **Options** > **Max cost in USD** |
| No limit for this run | **Remove limit** under the field. This also removes the limit of a preset |
| Another default, or none | **Settings** > **Cost limit** |

A preset, a template or a [schedule](schedules.md) with its own limit wins over the default.

A template keeps what the form held when you saved it: your own limit, the default, or that you removed the limit (also the limit of a preset). A template that holds none of these, such as one saved before the default existed, gets the limit of its preset and no default; the field offers to set it. **Settings** > **Templates** says next to each template what applies.

Prompt runs and runs on a whole workspace get no default: they cannot raise a limit, so a stop would end their work. The form says so.

The default is a value of the page. A run from the [API](../reference/rest-api.md#create-a-run) has a limit only when the request or its preset gives one, and a run from [MCP](claude-code.md) has the limit of its token.

At the limit the run needs attention. Its change stays in the run workspace: write a higher value in **Raise and continue**, and it goes on.

## While it runs

- The Board shows the run under **working**, on the line at its station (**Prepare**, **Build**, **Check** or **Review**), with its last activity: "Running a command" while a call is open (with how long it runs after a minute), "Edited cli.py, 2m ago" once it ended. A soft light passes over the words when the run reports a tool call; it stops while the page is reconnecting. When more than three runs are at the same station, each takes one line of text; the number at the station counts all of them, and a click on it shows only these runs. **Settings > Motion > Calm mode** turns the light and the counting figures off in this browser and keeps the same words. The run page has the same line for its own run, and each station opens what happened there: **Prepare** the ticket and the setup, **Build** the live transcript, **Check** the gates, **Review** the findings of the reviewer, **You** the evaluation. A station says its result and its time; its tooltip lists the rounds. Beside the facts of the run are the denials, the stats (tokens, cost and time per stage, and the tools), the agent graph and the 3D scene. **Details** has the rest: id, model, working time, tokens, who started it. A run that has not started its session opens on **Prepare**.
- You can send a message to the implement session; when its turn ends, the gates run again.
- You can interrupt or stop the run at any time before delivery.
- When the run's cost estimate reaches its limit, the orchestrator stops it and it needs attention. Raise the limit on the run page and it goes on in a new implement session with the same conversation.

When the run waits for you, it shows under **need you**, and the browser and the webhook notify you. How to read the evidence pack and decide is in [evaluate-a-run.md](evaluate-a-run.md).

## Forge and tracker

**Jira tickets work with code on GitHub, tested on Jira Cloud.** **Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab.** A [typed task](typed-task.md) works on a repo from there. See [gitlab-jira.md](gitlab-jira.md).

The worker needs `gh` installed and logged in (`FORGE` and `TRACKER` in `agent-docs/workflow.env` default to `github`), and the workspace needs `agent-docs/gates.json` with one entry per repo alias (see [workspace-kit.md](../reference/workspace-kit.md)). For merge requests on GitLab, set `FORGE="gitlab"` and install `glab`, logged in as the runner's user (`glab auth login --hostname <host>`), and set `BRT_TRACKER=jira`: the runner refuses every ticket run of a worker with `FORGE="gitlab"` and the GitHub tracker, and does not offer that worker for ticket runs, because the GitHub tracker would read an issue of another project with the same name on GitHub. The projects in `REPOS` are then `group/name` or `group/subgroup/name`. On GitHub, the host is also `FORGE_HOST`, else the host of the `origin` URL, else `github.com`. A host from the origin URL is used only when it is `github.com`, a `*.ghe.com` host or a host that `gh` is logged in to (also when an enterprise token is set); any other one (for example an ssh alias such as `git@github.com-work:o/r.git`) stops the run until you set `FORGE_HOST`. Log `gh` in for that host with `gh auth login --hostname <host>`, or set a token in the runner's environment: `GH_TOKEN` (or `GITHUB_TOKEN`) for `github.com` and a `*.ghe.com` host, `GH_ENTERPRISE_TOKEN` (or `GITHUB_ENTERPRISE_TOKEN`) for a GitHub Enterprise Server host. A worker that logs in to a GitHub Enterprise Server host by token only (no `gh auth login`) must set `FORGE_HOST` to that host: the runner never takes it from the origin URL, so the token cannot go to a host that an ssh alias names. For a self-hosted GitLab, set `FORGE_HOST="gitlab.example.com"` (or `host:port`), or let the runner take the host from the `origin` URL of the repo (set `FORGE_HOST` when the origin uses an ssh alias or another ssh host). A GitLab under a path prefix (`https://host/gitlab/`) is not supported.

### Jira tickets

Set `BRT_TRACKER=jira` in the env file of the runner to read tickets by key, such as `PROJ-123`, with the Atlassian CLI `twg`. Install `twg` and run `twg login` as the runner's user. twg keeps the login in `auth.conf` of `TWG_CONFIG_DIR`, else of `$XDG_CONFIG_HOME/twg`, else of `~/.config/twg`. The runner then says in its hello that it reads ticket keys, so runs with a key go only to such a worker. The runner calls `twg` with `DO_NOT_TRACK=1`. Sessions and gates get no `TWG_*` variable and an empty `TWG_CONFIG_DIR`, and both sandboxes hide `~/.config/twg`. They hide only that folder: if the runner's user has another `XDG_CONFIG_HOME` or `TWG_CONFIG_DIR`, keep that folder inside a folder the sandboxes hide. The same holds for `glab`: both sandboxes hide `~/.config/glab-cli` (where glab keeps a token as plain text when there is no keyring), and a `GLAB_CONFIG_DIR` or `XDG_CONFIG_HOME` of another place must stay inside a hidden folder.

The description reaches the session as Markdown: headings, lists, tables, code blocks, links with their address, and struck text. A file, a picture or a macro of the ticket is only named, not read. When the ticket is not there, or the account may not see it, Jira gives the same answer, and so does BRT. On the New run page the form asks for a **Ticket key** and takes no number when only Jira workers have the repo, or when you picked one. With GitHub and Jira workers on one repo, a number goes to a GitHub worker and a key to a Jira worker.

After a delivery, the runner adds one comment to the Jira ticket with the pull request link. The text is fixed; no agent writes it, and the ticket status is not changed. The run page shows whether the comment was written, failed (with the reason, for example `twg` is not logged in) or is still pending; the server asks again when the machine reconnects. A comment is never written twice: if the runner stopped while it wrote one, it says that the comment may exist and asks you to check the ticket. When BRT knows that Jira stored nothing (for example `twg` is not logged in or not installed, or Jira refused the comment), the run page shows a **Comment again** button: fix the cause, then press it, and the runner writes the comment once. A comment that may exist gets no such button. A failed comment does not undo the delivery. A GitHub issue gets no comment: the pull request says `Closes #n`, and GitHub links the two.

### PR or MR

The Board, the run page, the evaluation screen, the transcript and the browser notifications say "MR" and "merge request" for a run on a GitLab worker, and "PR" and "pull request" for every other run. The word comes from the forge the run was prepared with. A run prepared by an older runner, and every run stored by an older server, has no forge recorded and reads as GitHub. The webhook body carries `run.forge` (`"gitlab"`) when it is known.

The setup step by step: [gitlab-jira.md](gitlab-jira.md).

## Several repos at once

A ticket that needs changes in several repos of one workspace can run as one workspace run: [workspace-runs.md](workspace-runs.md). There you can pick the repos the run uses; by default it takes every repo of the workspace.
