# BRT Orchestrator docs

Self-hosted web app that runs AI agents on your issues and tickets: your tests check each change, and you approve it before the pull request.

BRT Orchestrator (short: BRT) is a web control plane for Claude agents that run on several machines, for one software engineer or a whole team. [How it compares with other tools](comparison.md). New here: take the [quick start](guides/quick-start.md). Start with [concepts.md](concepts.md) for the words, then pick what you came for.

## Set it up

| Page | Read it when |
|---|---|
| [Is BRT for you?](is-brt-for-you.md) | You want to know who BRT is for, what it promises and what it does not. |
| [Quick start](guides/quick-start.md) | You want one orchestrator, one worker and a first run. |
| [Install with Docker](guides/docker.md) | You install, upgrade, back up or remove the Docker install of one orchestrator and one worker. |
| [Set up BRT for a team](guides/team.md) | The server runs on one machine and a worker on another, with TLS and a login for each person. |
| [Deploy the orchestrator](guides/deploy-orchestrator.md) | You run the server for real: Node or Docker, login, TLS, health, notifications. |
| [Add a worker](guides/add-a-worker.md) | You enrol a machine and install its runner, or run it as its own user, or start the runner image. |
| [Runner image](guides/runner-image.md) | You start a worker from the container image: sandbox, preflight, and what the image does not contain. |
| [Other coding agents](guides/coding-agents.md) | You want Grok Build or opencode next to Claude on a worker, for typed tasks. Experimental. |
| [Set up a Jira or GitLab worker](guides/gitlab-jira.md) | Your tickets are in Jira, or your code is on GitLab. Jira tickets work with code on GitHub, tested on Jira Cloud. On a repo from GitLab a typed task works; tickets and merge requests there are not ready: they were never tried on a real GitLab. |
| [Give each person a login](guides/users.md) | Several people use one server, or somebody leaves. |
| [Ask BRT from Claude Code](guides/claude-code.md) | You want to ask in a terminal what waits for you, without the web page. |
| [Upgrade](guides/upgrading.md) | A new version is out. |
| [What is new](whats-new.md) | You want to know what changed, and whether you have to do something. |
| [Roadmap](roadmap.md) | You want to know what we want to build next, and what is not planned. |

## Use it

| Page | Read it when |
|---|---|
| [Ticket runs](guides/ticket-runs.md) | You turn an issue into a pull request with gates and one evaluation. |
| [Start ticket runs on a schedule](guides/schedules.md) | You want BRT to take the open tickets with a label at set times, with a spending limit per day. |
| [Start a new application](guides/new-application.md) | You have no repo yet and want one with a starter, a first commit and gates. |
| [Choose how much checking a run gets](guides/presets.md) | A small change needs no review, or you want your own limits and instructions for some runs. |
| [Add gates from a template](guides/gates-from-a-template.md) | A repo has no gates, so its runs are not verified. |
| [Evaluate a run](guides/evaluate-a-run.md) | A run waits for you. |
| [Approve a plan first](guides/plan-first.md) | The agent must not write code before you saw what it wants to do. |
| [A typed task](guides/typed-task.md) | You want to try a ticket run without a GitHub login. |
| [A harder example](examples/retry-failed-payments.md) | You want to see a run where all tests passed and the change was still dangerous. |
| [Workspace runs](guides/workspace-runs.md) | One ticket needs changes in several repos. |
| [Automatic delivery](guides/automatic-delivery.md) | You want to see whether runs of a repo would qualify for delivery without a person, switch a repo on or off, or stop everything. |
| [Work on one project at a time](guides/projects.md) | You have many repos and want to see the runs of one group of them. |
| [Keep memory for later runs](guides/memory.md) | You want later runs of a repo to know a rule, a refused approach or a decision; or you correct or remove a note. |
| [Suggestions on the pages](guides/suggestions.md) | A page shows a block "Suggestion", and you want to know where it comes from or switch it off. |
| [Watch terminal sessions](guides/terminal-sessions.md) | You want your own Claude Code sessions in the UI, read-only. |
| [Troubleshooting](guides/troubleshooting.md) | Something refuses to start, a run waits, or a run needs attention. |

## Reference

| Page | What it lists |
|---|---|
| [Configuration](reference/configuration.md) | Every `BRT_*` variable of the server and the runner. |
| [Command line](reference/cli.md) | Server commands, the runner and `doctor`, the runner installer. |
| [Workspace kit files](reference/workspace-kit.md) | `workflow.env`, `gates.json`, the commit-msg hook, the environment of setup and gates. |
| [HTTP API](reference/rest-api.md) | Routes, login, metrics, settings, webhook body, live feed. |
| [Events](reference/events.md) | Every event type and the rules for changing them. |
| [Security model](reference/security.md) | What each sandbox layer confines and what it leaves open. |
| [Memory nodes](reference/memory.md) | The shared memory: node fields, limits, search, audit log, delete. |

## Architecture by topic

| Page | What it covers |
|---|---|
| [Protocol between server and runner](architecture/protocol.md) | Frames, events, commands, capabilities, lost connections and lost events. |
| [Claude Code sessions](architecture/sessions.md) | How Claude Code sessions start, stop, go on and count cost. |
| [Other coding agents](architecture/coding-agents.md) | How an agent other than Claude runs, with Grok Build and opencode. |
| [Machines and the queue](architecture/fleet.md) | Enrolment, the choice of a machine, limits, preflight, restarts. |
| [Pipeline of a ticket run](architecture/run-pipeline.md) | Stages, gate verdict, review, evaluation, delivery, plan, cost limit. |
| [What the server knows and what it believes](architecture/trust.md) | Which claims of a runner the server believes, and what a false one does. |
| [Sandbox and policy](architecture/sandbox.md) | What an agent and a gate can reach, and what stays open. |
| [Environment of commands](architecture/environment.md) | Which variables setup steps, gates, git and `gh` get, and why. |
| [Forge and tracker](architecture/forge-and-tracker.md) | GitHub, GitLab and Jira, the ticket comment, follow-up runs. |
| [Workspace runs](architecture/workspace-runs.md) | One ticket over several repos: folders, gate rounds, delivery. |
| [Automatic delivery](architecture/automatic-delivery.md) | Experimental, off by default: the decision, its levels and its risks. |
| [Merge step and revert](architecture/merge-and-revert.md) | What the runner checks before and after a merge, and how a revert works. |
| [Projects and presets](architecture/projects.md) | Groups of repos, slot limits, how much checking a run gets. |
| [Login and users](architecture/users.md) | Tokens, logins, the access log, transport. |
| [Terminal sessions](architecture/terminal-sessions.md) | Hooks and the socket on the worker. |
| [Web UI, automation and interfaces](architecture/web-ui.md) | Feed, scenes, suggestions, schedules, MCP, memory, metrics. |

## Work on BRT

| Page | What it covers |
|---|---|
| [Architecture](architecture.md) | The design on one page: parts, the way of a run, where trust ends, design rules. |
| [Contributing](development/contributing.md) | Repo rules, commands, packages, recorded streams. |
| [Work on the web UI](development/web-ui-dev.md) | Mock server, scene labs, layout of `packages/web`. |
| [CI and settings of the public repository](development/public-repo.md) | Which machine runs a job, what a job may do, and the settings to make by hand. |
| [Design of the web UI](development/ui-design.md) | What a page shows first, type, spacing, colour, numbers, motion, and the shared page parts. |
