# Machines and the queue

A machine is a host with one runner. This page explains how a machine joins, how a run gets a machine, and what happens when a machine stops, restarts or floods the server. To set a worker up, read [Add a worker](../guides/add-a-worker.md).

## Enrolment

A person creates a machine on the Fleet page, with `POST /api/machines` or on the command line. The server returns a token once and stores only a hash of it. The hub accepts a token only for the machine it was made for.

There is also one shared token for a development setup, `BRT_RUNNER_TOKEN`. A machine that connects with it gets a record without a token of its own. Such a machine can take runs, but it can never be bound for [automatic delivery](automatic-delivery.md#binding), because every holder of the shared token can say any machine id. To give it its own token, delete the record while the machine is offline and enrol it.

The server closes a connection with one of these codes:

| Code | Meaning | What the runner does |
|---|---|---|
| 4000 | A newer connection of the same machine took over | Connects again |
| 4001 | Another protocol version | Tries again, with waits up to 5 minutes |
| 4003 | No heartbeat | Connects again |
| 4004 | The token is for another machine | Waits up to 5 minutes |
| 4005 | The machine is disabled | Waits up to 5 minutes |
| 4006 | The token was replaced | Waits up to 5 minutes |
| 4100 | [Too many events](#a-machine-that-sends-too-much) | Connects again. The server refuses it until its wait is over |

A runner reports its repos and may add labels to those that a person set. So a worker can attract runs by claiming a repo or a label. BRT accepts this: a machine is enrolled only by a person who trusts it. See [Trust](trust.md).

A machine can be removed only when it is offline and has no run that is not final.

## How a run gets a machine

A new run is `queued` without a machine. The scheduler takes the queued runs by priority (higher first), then by age, and puts each on a machine that

- is online, enabled and not draining,
- has the repo, or the workspace and all its picked repos,
- has every label of the run,
- says the [capabilities](protocol.md#capabilities) that this kind of run needs,
- has the coding agent of the run, ready to start (each runner lists its agents when it connects; an older one has Claude only),
- has a free slot.

When several machines fit, the one with the lowest share of used slots wins. A run that cannot be placed holds back nobody: later runs that fit go first. A run that a person pinned to a machine waits for that machine. The reason why a run waits is in `queued_reason`.

The rule is one function in [`placement.ts`](../../packages/protocol/src/runs/placement.ts). The server places with it, and the New run page guesses with it, so the two agree.

**Draining** stops new placements and lets present runs finish.

### Limits

Three limits apply when a run is placed, in this order:

| Limit | Set in | Counts |
|---|---|---|
| Runs of a project | the project | runs of that project, on all machines |
| Runs of a repo | the settings (`repo_limits`) | runs of that repo, on all machines. A workspace run counts for each of its repos |
| Slots of a machine | the smaller of the runner's `BRT_CAPACITY` and the limit that a person set | runs on that machine |

Only a run that works holds a slot: `queued` with a machine, `preparing`, `running` and `delivering`. A run that waits for a person (`needs_input`, `needs_attention`, `to_evaluate`) or for the forge (`merging`) holds none. A terminal session never counts.

**A person is never blocked by a limit.** A request for changes on a waiting run starts work at once, also when that takes a machine or a repo over its limit for a while.

The runner counts too. When a `run.start` comes and it has no free slot, it refuses with `at_capacity`, and the run goes back to the queue. The two counts can differ for a short time, for example while an interrupted turn ends. The server then gives that machine no new run until one of its runs changes state, it reconnects, or 60 seconds pass.

The runner also refuses a `run.start` when the coding agent of the run is not ready there, with `agent_not_ready`. The run goes back to the queue in the same way, and the runner connects again to say which agents it has. Until then the server gives that machine no run of this agent.

## Preflight

The runner checks its setup when it starts, then every `BRT_PREFLIGHT_INTERVAL_MIN` minutes, and when a person asks on the Fleet page:

| Check | Question |
|---|---|
| git | Is git 2.41 or newer? |
| Git identity | Can the runner commit? |
| Forge and tracker login | Does the login work? BRT writes nothing for this check |
| `REPOS` | Is the list valid, with no alias, project or path twice? |
| Each repo | Can `origin` be read, and does it name the branch that a run starts from? |
| Gates of each repo | Is there an entry in `gates.json`, and is it valid? |

- The preflight only reports. It never stops the runner, and a run does not wait for it. A run makes the checks that it needs again, in its own clone.
- The server gets short fixed texts, with no login, path or command output. The full text is in the log of the runner and in `doctor`.
- A repo without gates is marked on the Fleet page and on the New run page, because nothing will check its runs. When a machine did not report about gates, the page says "unknown", never "no gates".
- BRT never writes `gates.json` from the web page. A person does that on the worker, with `gates-init` or by hand.

## Doctor

`doctor <repo>` runs the setup and the gates of a repo as the baseline of a run does: in a clone of its own, with the same sandbox and the same variables. So a wrong setting shows without a run and without cost. It starts no session and talks to no forge.

**The idle doctor** does the same by itself for each repo with gates: once when the runner first sees the entry, and again when the entry, the sandbox settings or the path of the checkout changed.

- It starts only when the runner is connected and no run works on it. Every new command stops it at once.
- It holds no slot and is in no count.
- The result is a warning on the Fleet page. No placement and no delivery reads it.
- A check that ended the runner itself, for example by using all memory, is tried once more and then marked as "could not run".
- `BRT_IDLE_DOCTOR=off` switches it off.

## The machine goes away

| Situation | What happens |
|---|---|
| The link drops | Sessions go on. The machine shows as offline. Events come later |
| A person needs the runner: message, interrupt, approve, request changes | The server refuses with 409 while the machine is offline |
| A person stops a run of an offline machine | The run is `discarded` at once. When the machine comes back and still has the run, the server sends `run.stop` |
| A person discards a run | Works without the machine |

### The runner stops

A runner that shuts down waits at most 5 seconds for the work it cuts. It refuses every new command with `shutting_down`.

- A run that was being prepared goes back to the queue, when the server has no event of it from the runner. With an event it stays on its machine, because another machine would count the events from 0 again.
- Gate rounds, deliveries and merge steps are sent again when the machine reconnects, with the same command id.
- A message or an interrupt of a person is not repeated. The run says that it failed.
- A stop by a person holds, also over a restart of the server, until a person sends the run on.

### The runner restarts

- Sessions that were alive end with "the runner restarted". The run needs attention or gets a new session.
- A gate round that was cut starts again from its first gate.
- **When the runner was killed,** the processes of its gates can survive, if nothing else ends them. A service of systemd or a container does end them. Without that, the new round runs beside the old one.
- A delivery and a merge step go on from the run record. The record is written before each step that cannot be repeated.

### The folder of a run

The folder of a run is removed `BRT_WORKSPACE_TTL_DAYS` days (7) after the last activity of the run, never while something works in it. A run that waits for a person longer than that loses its folder. Its next action then ends in `needs_attention`. What was delivered or stored on the server stays.

## Bad events

An event that the server cannot accept, because it is too large or has a body that it cannot read, is recorded as rejected and acknowledged. So one bad event cannot block a run. An unknown event type is different: the server closes the connection, because it means that the runner is newer than the server.

The server keeps the numbers of rejected events. When about 100 of them come before the first gap, it stores only that every number up to that point is settled. Above a gap it keeps at most 1,000 for each run. It does not record more until the gap is closed.

## A machine that sends too much

One broken or hostile worker must not stop the server for the others. The limits are fixed in [`runner-traffic.ts`](../../packages/server/src/http/runner-traffic.ts):

| Limit | Value | Effect |
|---|---|---|
| One slice of work | 10 ms, at least one event | The machines take turns |
| Rest after a slice | as long as the slice, at most 20 ms, only while an HTTP request is open | The page stays fast |
| Busy | in 10 seconds: events left over for 90 % of the time, or more than 500 events or 4 MB per second | Not shown |
| Slowed | busy, and it waited for other machines for 25 % of the time | Shown on the Fleet page |
| Disconnected | more than 100,000 events or 512 MB since it was slowed, or 500,000 events or 2 GB in busy windows in a row | Close code 4100. Kept away for 1 minute, then 2, 4, 8 and at most 10 |

- Nothing is lost. What the server did not read stays in the spool of the runner.
- While the server is behind, the heartbeat limit is twice as long, so a busy machine does not look dead.
- **What this does not limit:** how much a machine may store. A machine that stays below the limits can still fill the database. Disable such a machine.
- The write of one event cannot be split. When the disk of the server stands still, every request waits for it.
- The counts are in memory. A restart of the server forgets them.
