# Concepts

The words below are used the same way in the code, the UI and every page of these docs.

## The parts

```mermaid
flowchart LR
  browser["Browser<br/>board, scenes, evaluation"]
  subgraph orch["Orchestrator (Node)"]
    api["REST API and live feed"]
    engine["Pipeline engine"]
    sched["Scheduler<br/>queue, machine choice, limits"]
    store[("Event store<br/>SQLite, append-only")]
    hub["Runner hub"]
  end
  subgraph workerB["Worker machine"]
    runnerB["Runner"]
    s1["Claude Code session"]
    s2["Claude Code session"]
  end
  subgraph workerC["Worker machine"]
    runnerC["Runner"]
    s3["Claude Code session"]
  end
  browser <-- "HTTP + WebSocket" --> api
  hub <-- "WebSocket dialled by the runner,<br/>machine token" --> runnerB
  hub <-- "WebSocket dialled by the runner,<br/>machine token" --> runnerC
  runnerB --> s1
  runnerB --> s2
  runnerC --> s3
```

- **Orchestrator.** The central server and web UI. It owns the state, the queue and the pipeline. It never runs an LLM itself.
- **Runner.** A daemon on each worker. It starts, feeds and stops Claude Code sessions, runs the gates and streams typed events. It dials out to the orchestrator, keeps working when the link drops, and sends the stored events again after a reconnect.
- **Events.** The server appends every event and builds every view from them, so any run can be replayed.
- **Run workspace.** Each run works in its own clone on a worker. Your own checkout is never changed.

## Vocabulary

| Term | Meaning |
|---|---|
| Orchestrator | The central server and web UI. Owns the state, the queue and the pipeline. Never runs an LLM itself. |
| Runner | The daemon on a worker machine. Starts, feeds and stops Claude Code sessions, runs the gates, streams events. |
| Machine | A host with one runner. Has labels, slots and a list of repos. |
| Repo | A repository the runner knows, by its alias from `workflow.env` or `BRT_REPOS`. |
| Run | One unit of work: a ticket, a free prompt, or a terminal session you watch. Lives in its own run workspace. |
| Run workspace | The run's own clone under `<state>/runs/<run_id>/`. Your checkout is never changed. |
| Stage | A step of a ticket run: prepare, baseline, implement, gates, fix, review, evaluate, deliver. |
| Session | One Claude Code session. A ticket run has several (implement, review). |
| Agent node | A session or a subagent inside it. The nodes form the tree of the agent graph. |
| Gate | A deterministic check from `gates.json`, with an exit code and captured output. |
| Baseline | Round 0: the gates on the base commit, so later rounds can tell new failures from old ones. |
| Evidence pack | What you evaluate: the diff, gate results against the baseline, review findings, policy denials, cost. |
| Slot | A place on a machine for one working run. A run that waits for you holds none. |
| Workspace kit | The folder with `agent-docs/workflow.env`, `gates.json` and the agent rules that the runner reads. |
| Automatic delivery | A setting per repo, workspace and project, off by default. When the server runs with `BRT_AUTO_DELIVERY=on`, a ticket run for which every level is switched on (each changed repo, the workspace, the project) and that passes every check is delivered and merged without a person. In shadow mode, the default, the server only records the decision and every delivery waits for you. See [Automatic delivery](architecture/automatic-delivery.md). |
| Delivery decision | The stored result of the automatic delivery decision function, with every check and its value. It is stored for every ticket run that reaches the evaluate stage after a review without blockers, with the result "automatic" or "a person approves". Only the result "automatic" lets the deliver and merge steps start without a person. Code over stored facts; text an agent wrote can stop it and never allow it. Not the same as your decisions on a run (approve, request changes, discard). |
| Merge step | The command that makes the runner merge a change request through the forge, only at the commit it delivered, after a delivery decision with the result automatic. The server sends it only with `BRT_AUTO_DELIVERY=on`. |
| Project | A named set of repos and workspaces, set in Settings. A view and a limit, never a permission. A repo may be in several projects; each run has exactly one project, or "Other": the first project in the Settings order that holds its workspace, else its repo (`projectOf`). See [Projects and presets](architecture/projects.md). |
| Project focus | The one project the runs panel and the Board show. It is in the page address (`project=`) and the browser remembers it. |

## Kinds of runs

| Kind | Started by | What it does |
|---|---|---|
| `prompt` | you, with a prompt | One session in a clone of the repo. No gates, no evaluation, nothing delivered. |
| `ticket` | you, with an issue number or a ticket key | The full pipeline to a pull request, with gates and one evaluation. See [ticket-runs.md](guides/ticket-runs.md). |
| `terminal` | a Claude Code session you start in a terminal on a worker | A read-only view of that session. See [terminal-sessions.md](guides/terminal-sessions.md). |

## States of a run

| State | Meaning | Holds a slot |
|---|---|---|
| `queued` | Waits for a machine. `queued_reason` says why. | no (yes once a machine took it) |
| `preparing` | Clone, branch, setup, baseline. | yes |
| `running` | A session works. | yes |
| `needs_input` | A [plan](architecture/run-pipeline.md#plan-step) waits for your decision. | no |
| `to_evaluate` | A ticket run waits for your decision. | no |
| `needs_attention` | Something stopped the run; the reason says what. | no |
| `delivering` | The runner commits, pushes and opens the PR. | yes |
| `merging` | Automatic delivery only: the PR is open, and the server asks the runner to merge it until the forge's checks pass, for at most 60 minutes. | no |
| `delivered` | The PR is open. Final. | no |
| `discarded` | You discarded or stopped the run. Final. | no |
| `failed` | The run failed for good. Final. | no |
| `ended` | A terminal session is over. Final. | no |

## The ticket pipeline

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

The pipeline is code. An LLM works inside a stage; it never decides that a stage or a gate passed. Details: [ticket-runs.md](guides/ticket-runs.md) and [Pipeline of a ticket run](architecture/run-pipeline.md).
