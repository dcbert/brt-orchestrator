# Architecture

This page is for a developer who wants to understand, check or change BRT. It takes about 15 minutes. Details are on one page for each topic, linked at the end of each section and [in a list](#all-topics).

For the use of BRT start with [Concepts](concepts.md).

## Goal

One web page to start work, to see every run and every agent live, and to give one decision for each run. The work runs on other machines.

The time of a person is the most expensive part. So a run works alone as long as it can, and programs with a clear answer, called gates, say whether the change is good enough to be looked at.

BRT drives Claude Code. For typed tasks it can also use Grok Build and opencode, which are experimental: see [Other coding agents](architecture/coding-agents.md).

## Words

| Word | Meaning |
|---|---|
| Orchestrator | The central server with the web UI. It owns the state, the queue and the pipeline. It never runs a model itself |
| Runner | The daemon on a worker. It starts Claude Code sessions, runs the gates and sends events |
| Machine | A host with one runner |
| Run | One unit of work: a ticket, a typed task, a prompt, or a terminal session that BRT watches |
| Stage | A step of a ticket run: prepare, baseline, implement, gates, fix, review, evaluate, deliver |
| Session | One Claude Code session. A run can have several |
| Gate | A command with an exit code, such as the tests of the repo. The operator of the worker lists the gates |
| Baseline | The gates on the base commit, before any work. It shows which failures are old |
| Tree | The git id of the exact content of all files. Two changes with the same tree are the same |
| Evidence | What a person sees before the decision: the change, gates, review, refused tool calls, cost |
| Forge, change request | GitHub or GitLab; a pull request or a merge request |

The full list is in [Concepts](concepts.md#vocabulary).

## Parts

```mermaid
flowchart TB
  B[Browser] ---|HTTP and WebSocket| O[Orchestrator: pipeline, queue, SQLite]
  O ---|WebSocket, opened by the runner| R[Runner, one on each worker]
  R --> S[Sessions and gates, in the clone of a run]
  R --> F[Forge and tracker]
```

| Part | In `packages/` | Does |
|---|---|---|
| Protocol | `protocol` | The schemas of every event, command and frame, and the pure rules that server, runner and web share. **This is the contract** |
| Orchestrator | `server` | Stores events, moves runs through the pipeline, places them on machines, checks the login |
| Runner | `runner` | Clones, drives sessions, applies the policy and the sandbox, runs gates, talks to the forge |
| Web UI | `web` | Shows runs and sends decisions of a person |
| Test kit | `testkit` | Recorded sessions, so that tests need no model and cost nothing |

Three facts about these parts explain much of the design:

- **The runner dials out.** A worker needs no open port. When the connection drops, sessions go on, and the events wait on the disk of the worker.
- **The server has no login for a forge** and no copy of the code. It holds events, among them the captured patches.
- **There is no build step** for server and runner. Node runs the TypeScript files.

More: [Protocol](architecture/protocol.md), [Machines and the queue](architecture/fleet.md), [Forge and tracker](architecture/forge-and-tracker.md), [Web UI](architecture/web-ui.md).

## How a run goes through

As an example, a person starts a run for issue 12 of the repo `solar`.

```mermaid
sequenceDiagram
  participant P as Person
  participant O as Orchestrator
  participant R as Runner
  participant F as Forge
  P->>O: start issue 12 of solar
  O->>O: queue, choose a machine
  O->>R: prepare
  R->>F: read the issue, fetch the base
  O->>R: baseline, then implement
  R-->>O: events of the session
  O->>R: gates
  R-->>O: results and the captured change
  O->>O: verdict, against the baseline
  O->>R: review in a new session
  P->>O: approve this tree
  O->>R: deliver exactly this tree
  R->>F: push, open the pull request
```

1. **Queue.** The server chooses a machine that has the repo, the needed abilities and a free slot. If there is none, the run waits, and the page says why.
2. **Prepare.** The runner makes a folder for the run with a clone of its own. Your checkout is never changed. The setup commands of the repo run.
3. **Baseline.** All gates run once on the unchanged code.
4. **Implement.** A Claude Code session gets the ticket and works in the clone. It can edit files there. In the session sandbox, which is the default, it can run any command. Without the sandbox it can run only a fixed list of commands. It cannot commit or push.
5. **Gates.** The runner captures the change as a git tree and runs the gates on it. **The server judges the results.** A test that was red before does not count against the change. A gate without a clear result does.
6. **Fix.** When a gate fails, the session gets the failures, at most three times. Then a person has to look.
7. **Review.** A second session reads the change with fresh eyes. It cannot write. A blocker goes back once.
8. **Evaluate.** The run gives its slot back and waits. A person approves, asks for changes or discards.
9. **Deliver.** The runner commits exactly the approved tree, pushes a branch and opens a pull request. **The run ends here, and a person merges on the forge.**

**One tree goes through steps 5 to 9.** The gates judged it, the person saw it, and the runner delivers it. If anything changes in between, the approval is refused.

When something goes wrong, the run goes to "needs attention" with a reason, and never on by itself.

Variants:

| Variant | Difference |
|---|---|
| [Plan step](architecture/run-pipeline.md#plan-step) | A person approves a plan before any code is written |
| [Typed task](architecture/run-pipeline.md#typed-task) | No forge: the ticket is text, and the result is a patch file |
| [Workspace run](architecture/workspace-runs.md) | One ticket over several repos, with one approval |
| [Terminal session](architecture/terminal-sessions.md) | BRT only watches a session of a person |
| [Automatic delivery](architecture/automatic-delivery.md) | **Experimental, off by default.** Code decides whether a run needs no person, and the runner merges the change request |

More: [Pipeline of a ticket run](architecture/run-pipeline.md), [Claude Code sessions](architecture/sessions.md).

## Where trust ends

This is the most important section for a check of BRT.

**The server never sees code run. It knows what it decided itself, and it believes what a runner reports.**

| The server knows | It is only a claim of the runner |
|---|---|
| Who logged in and what that login did | That a gate ran, and its result |
| The state of a run, and the verdict over the results | That the captured patch is the pushed change |
| Which tree a person approved | Cost and tokens |
| Which machine a connection belongs to | That a sandbox is on |
| The settings, and their log | What the forge says: checks, protection, merged or not |

What follows:

- **A malicious or wrong runner can report green gates that never ran.** BRT cannot find that out. Enrol only machines that you control.
- **The one independent control is on the forge:** branch protection with a required check that the login of the runner cannot skip. BRT cannot replace it.
- **The review is a model and not a control.** It finds things, and it can be misled.
- **An agent can weaken a test.** The gates then pass. The diff shows it, when somebody looks.

### What holds an agent back

The agent is treated as a program that can do harm, because a ticket can contain text from a stranger.

| Layer | Stops | Needs |
|---|---|---|
| Policy of the runner | File tools outside the clone. In a review, a read-only session or without the session sandbox, also every shell command that is not on the list | Always on |
| Session sandbox | The Bash tool: files outside the run, the network | `bwrap` and `socat` on the worker |
| Gate sandbox | Code of the change during setup and gates: the home folder, services of the worker, private networks | `bwrap` |
| Cut environment | Tokens and logins in variables | Always on. Without the sandbox it is **no boundary** |
| Guard | Changes to git settings, hooks and agent files in the clone | Always on, checked after each step |

**By default a runner does not start without a working sandbox.** An operator can switch that off. Then code of the agent runs as the Unix user of the runner and can read what that user can read. The page names such a machine.

**The gate sandbox leaves the public internet open** by default, because gates install packages. A gate could send the code of the clone away. An operator can close it.

### Persons

One login can do everything. There are users, so that BRT knows who did what, but **no roles**. Do not give a login to somebody whom you would not let start code on your workers.

More: [What the server knows](architecture/trust.md), [Sandbox and policy](architecture/sandbox.md), [Environment of commands](architecture/environment.md) with the full lists of variables and the reasons, [Login and users](architecture/users.md), [Security model](reference/security.md).

## Data and events

**Everything that happens to a run is an event** in one table that only grows. The state of a run, the evidence, the transcript, the costs and the replay are all computed from it.

- An event says who wrote it: the runner or the orchestrator. For each type there is a list of who may write it. A runner cannot write a decision.
- The runner writes each event to its disk before it sends it, and deletes it only after the server confirmed it. A number for each run removes duplicates.
- The server stores an event and the new state of the run in one transaction, and only then sends the next command. After a restart it sends those without an answer again, with the same id, and the runner does not do them twice.
- When a server is restored from a backup, events can be missing. The server notices the gap and marks the run, and then a person decides.

| Data | Where |
|---|---|
| Runs, events, users, settings, memory | One SQLite database on the server. **It holds every prompt and patch in plain text** |
| Clones, output of gates, events that are not sent yet | State folder of the runner. Folders of finished runs are deleted after some days |
| Lists of gates, repos and agent rules | `agent-docs/` in the workspace of the worker |
| Logins of the forge and of Claude Code | On the worker only. Which Claude login you may use is in [Install with Docker](guides/docker.md#which-claude-login-you-may-use) |

The events are listed in [Events](reference/events.md), and what leaves your machines in [What goes out](reference/security.md#what-goes-out).

## Design rules

Each change of BRT keeps these rules. The full text for contributors is in [AGENTS.md](../AGENTS.md).

1. **The pipeline is code.** A model works inside a stage. It never decides that a stage or a gate passed. *Why:* a model can be talked into something, and a function cannot.
2. **Text of an agent can stop things and never allow them.** *Why:* the agent reads text of strangers.
3. **When in doubt, a person decides.** An unknown state, a missing answer or a setting that cannot be read never means "go on".
4. **Judge, show and deliver the same tree.** *Why:* otherwise a person approves something else than what is pushed.
5. **Save before you act** on the outside world. Before a push, a new change request or a merge, the runner saves that it starts. *Why:* after a crash it must know that it may have happened, and must not do it twice.
6. **The runner acts outside the clone only for the orchestrator,** and only in named steps: push a run branch and open its change request, comment on a ticket, merge and revert in an automatic delivery. It never pushes with force.
7. **Never touch the checkout of a person.** A run works in its own clone.
8. **Events are history.** New fields and types can be added. Nothing is renamed or removed, so old runs stay readable.
9. **Old and new versions work together.** A runner says what it can do, and the server sends nothing else. Upgrade the server first.
10. **Say what is not known.** A page shows "not known" and never a guess. A cost is called an estimate.
11. **Tests cost nothing.** Everything that talks to Claude Code is behind an interface and is tested with recorded sessions.

## Known limits

- BRT is made for one person or a team whose members trust each other: there are no roles.
- One server process and one SQLite file. There is no second server that takes over.
- Runners are made for Linux. The sandboxes need `bwrap`.
- **Tickets and merge requests on GitLab are not ready.** They were never tried on a real GitLab.
- The cost limit uses numbers that Claude Code estimates and the runner reports. A turn can go over it.
- Automatic delivery is experimental and off by default. Its [risks](architecture/automatic-delivery.md#risks) are on its page.

## All topics

| Page | Read it when you change or check |
|---|---|
| [Protocol](architecture/protocol.md) | Frames, events, commands, versions, lost connections |
| [Claude Code sessions](architecture/sessions.md) | How sessions start, stop, go on and count cost |
| [Other coding agents](architecture/coding-agents.md) | How Grok Build and opencode run, and how to add an agent |
| [Machines and the queue](architecture/fleet.md) | Enrolment, placement, limits, preflight, restarts |
| [Pipeline of a ticket run](architecture/run-pipeline.md) | Stages, verdict, evaluation, delivery, plan, cost limit |
| [What the server knows](architecture/trust.md) | Which claim of a runner is used for what |
| [Sandbox and policy](architecture/sandbox.md) | What an agent and a gate can reach |
| [Environment of commands](architecture/environment.md) | Variables for setup steps, gates, git and `gh` |
| [Forge and tracker](architecture/forge-and-tracker.md) | GitHub, GitLab, Jira, comments, follow-up runs |
| [Workspace runs](architecture/workspace-runs.md) | One ticket over several repos |
| [Automatic delivery](architecture/automatic-delivery.md) | The decision, its levels and its risks |
| [Merge step and revert](architecture/merge-and-revert.md) | What the runner checks before and after a merge |
| [Projects and presets](architecture/projects.md) | Groups, slot limits, how much checking a run gets |
| [Login and users](architecture/users.md) | Tokens, logins, access log, transport |
| [Terminal sessions](architecture/terminal-sessions.md) | Hooks and the socket on the worker |
| [Web UI, automation and interfaces](architecture/web-ui.md) | Feed, scenes, suggestions, schedules, MCP, memory, metrics |

To change the code, go on with [Contributing](development/contributing.md).
