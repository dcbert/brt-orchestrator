# Protocol between server and runner

The runner opens one WebSocket to the orchestrator. Everything between them goes through it: events, commands, questions and heartbeats. The zod schemas in [`packages/protocol/src/wire/`](../../packages/protocol/src/wire/) are the contract. This page explains the rules behind them. The fields of each event are in [Events](../reference/events.md).

## The connection

1. The runner connects to `/hub` with its token and sends `hello`: machine id, protocol version, repos, labels, slots, [capabilities](#capabilities), and what is in its [spool](#delivery-of-events).
2. The server answers `welcome`, with the capabilities of the server.
3. From then on both sides send frames until the link drops. The runner then connects again, forever.

A dropped link stops nothing. Sessions and gates go on, and events wait on the runner's disk.

| Frame from the runner | Meaning |
|---|---|
| `hello` | First frame of a connection |
| `events` | A batch of events, at most 200 events or 1 MB |
| `heartbeat` | Every 15 seconds: the runs the runner has, what it delivers now, sometimes a new [preflight](fleet.md#preflight) |
| `command.result` | The answer to a command |
| `ticket.lookup`, `ticket.list`, `preflight.run`, `protection.read`, `file.content`, `change.content`, `pr.status` | What the server asked for: a ticket, a list of tickets, a preflight, a branch protection, a file, a kept patch, the state of a change request |
| `memory.query` | A session asks the shared memory |
| `terminal.session` | A Claude Code session that a person started in a terminal |

| Frame from the server | Meaning |
|---|---|
| `welcome` | First answer |
| `ack` | "I have stored the events of this run up to this number" |
| `command` | Work for the runner |
| `ticket.lookup`, `ticket.list`, `preflight.run`, `forge.protection`, `file.read`, `change.read` | Questions. They are not recorded, use no slot and get no `command.result` |
| `memory.result`, `terminal.refused` | Answers to frames of the runner |

One frame can have 16 MB at most.

## Event envelope

Every event travels in an envelope with its origin, machine, run, session, agent, time and number. Two fields matter for the rules below:

- **`seq`** counts from 0 for each pair of run and origin (`runner` or `orchestrator`). It is the only key that finds duplicates.
- **`run_kind`** (`prompt`, `ticket` or `terminal`) is set by the server from its own run record, whatever the runner wrote.

The time in an envelope is the clock of the sender. No rule that protects something compares the clocks of two machines. Such rules use the order in which the server stored the events.

## Delivery of events

Delivery is "at least once", and `seq` makes it exact:

1. The runner writes the event to its spool, a file per run, and forces it to the disk (`fsync`).
2. It sends the event.
3. The server stores it, ignores a number it already has, and answers `ack` with the highest number up to which it has everything.
4. The runner drops what is acknowledged. After a reconnect it sends the rest again.

When a run has had nothing left to send for 2 seconds, its spool file is deleted. A small file `<run>.ack.json` with the last acknowledged number stays, so that a number is never used twice.

### Power cut on the runner's machine

The runner must never use a number again that the server may know. Otherwise the server would drop a new event as a duplicate.

- An event has its `fsync` before it is sent. So every number that left the machine is in the spool file.
- Before the spool file is deleted, the ack file and the folder get their `fsync`.
- At its start the runner forces every spool file to the disk before it sends anything. When the disk gives an error, the runner does not start.
- When an append fails, for example on a full disk, the runner writes the file again without that event before it takes the next one.
- **When the ack file cannot be read and no spool file has the numbers,** the runner does not start at 0. It names the run as `unreadable` in every heartbeat and refuses its commands, except `run.stop` and `pr.status`. The server ends the run as `failed` with this cause. A normal power cut does not cause this. A damaged disk can.

The cost is one `fsync` for each event. The runner does nothing else in that time.

### Events that the server lost

A server that was restored from an older backup misses events that it once acknowledged. The runner no longer has them.

- **How the server knows.** In `hello`, the runner says for each run the lowest number that it can still send. A number below it that the server does not have can never come. It is lost. A number from there up is only late. The runner names every run with waiting events, and the 1,000 last used runs without any.
- **What the server writes.** One `log` event with `lost` in the run, before any other step of that run.
- **Automatic delivery stops.** One of the lost events could have been the reason to stop. So a person decides about every later delivery of the run and every later merge into the base branch, also the merge of a revert. An approval that a person gave before still counts.
- **Commands that were sent already** go out again with `result_only: true`. The runner then answers with the result it has, or with what the forge shows. It pushes, opens and merges nothing. A runner that does not know `result_only` does not get the command, and a person takes over.
- **Sessions.** `hello` also says which sessions of ticket runs exist and which of them work. A session that the runner does not name is closed on the server. A turn whose end is lost counts as ended, and the run needs attention.
- **An older runner** does not send this list. The server then waits for the missing numbers.

## Commands

The server sends `command` with an id. The runner answers `command.result` with the same id: `ok`, or a refusal with a text and sometimes a `code`. The codes are in [Refused commands](../reference/events.md#refused-commands).

| Command | Work |
|---|---|
| `run.start` | Prepare the folder of a run. For a prompt run, also start its session |
| `session.start`, `session.send`, `session.interrupt`, `session.end` | Work with one Claude Code session |
| `gates.run` | One round of gates, or the baseline |
| `run.deliver`, `workspace.deliver` | Commit, push and open the change request |
| `run.push_branch` | Push the branch before the approval, without a change request |
| `run.keep` | Keep the change of a [typed task](run-pipeline.md#typed-task) as a commit and a patch file |
| `run.merge_base` | Merge the new base into the run branch, inside the folder of the run |
| `change_request.merge`, `change_request.revert` | The [merge step and the revert](merge-and-revert.md) |
| `ticket.comment` | One comment on a Jira ticket after the delivery |
| `pr.status` | Read the state of a change request |
| `run.stop` | Stop everything of the run |

**A command id is used once.** The runner keeps the ids it has seen in a file. The same id again does not do the work twice: the runner gives the result it kept, or goes on with work that a restart cut. Three answers are never kept, because the same id must be able to come again: "no free slot" (`at_capacity`), "the agent of the run is not ready here" (`agent_not_ready`) and "I am shutting down" (`shutting_down`).

**An `ok` is not always the end.** `gates.run`, the deliveries, `ticket.comment` and the merge step answer at once and work afterwards. Their result is an event.

## Capabilities

Server and runners can have different versions. So the runner says in `hello` what it can do, as a list of words, and the server sends a command, a field or a question only to a runner that says the word for it. A runner without the word is not an error: the feature is off for that machine, and the page says why.

| Group | Words |
|---|---|
| Which runs it can take | `ticket`, `ticket_key`, `typed_task`, `workspace`, `workspace_pick`, `read_only_prompt`, `plan_step`, `plan_workspace` |
| A second start of a refused run | `local_copy_start`, `remote_branch_start` |
| Work after the evaluation | `push_branch`, `ticket_comment`, `ticket_comment_retry`, `ticket_comment_merge` |
| Automatic delivery and revert | `merge`, `workspace_merge`, `base_merge`, `change_request_check`, `forge_protection`, `revert` |
| Questions of the server | `ticket_lookup`, `ticket_list` or `ticket_list_keys`, `preflight_run`, `file_read` |
| Sessions | `memory`, `resume_session` |
| After lost events | `result_only` |
| Only for the help texts of the page | `compose`, `compose_runner`, `container` |

The list is made in [`capabilities.ts`](../../packages/runner/src/runs/capabilities.ts). Three things to know:

- `ticket` means that the worker has a `workflow.env` whose forge and tracker the runner can use together. Most other words come only with it.
- Every runner with `ticket` also says `merge`. No setting on the worker switches it off. Whether BRT merges is decided on the server: see [Automatic delivery](automatic-delivery.md).
- A capability is the word of the runner. It is not proof.

The server also names its capabilities, in `welcome`. A runner sends `memory.query` and other newer frames only on a connection whose `welcome` names them. So a server that was rolled back never gets a frame it does not know.

## Compatibility

| Change | Allowed? |
|---|---|
| New optional field | Yes. A receiver drops fields it does not know |
| New command, or new frame | Yes, behind a capability |
| New event type | Only when the server is upgraded first. An older server refuses a frame with an unknown event type and closes the connection |
| New value of an existing enum in an event | As a new event type: an older server rejects the event for good |
| Field renamed or removed | Raises `PROTOCOL_VERSION`. A runner with another version gets close code 4001 |

So the rule for operators is short: **upgrade the orchestrator before the runners.** See [Upgrade](../guides/upgrading.md). The web page shows an event type that it does not know as a placeholder.
