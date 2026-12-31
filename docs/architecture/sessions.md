# Claude Code sessions

The runner is the only part of BRT that talks to Claude Code. It uses the Claude Agent SDK with streaming input, so a session stays open and can get more messages. The code is in [`packages/runner/src/session/`](../../packages/runner/src/session/). What a session may read, write and run is in [Sandbox and policy](sandbox.md).

## What BRT takes from Claude Code

| Claude Code gives | BRT uses it for |
|---|---|
| `query()` with an async generator as prompt, and `interrupt()` | Messages into a live session, and the Interrupt button |
| `parent_tool_use_id` on messages, `SubagentStart` and `SubagentStop` hooks | The tree of agents of a run |
| A `PreToolUse` hook | The deny rules of BRT. `canUseTool` fires only when a prompt would be shown, so it cannot hold a rule |
| `resume` and `forkSession` | A new session that goes on with an earlier conversation |
| `total_cost_usd` and `modelUsage` in a result | Cost and tokens. The cost is an estimate that Claude Code makes on the worker, so BRT always calls it "estimate". BRT has no price table |
| The default setting sources | `CLAUDE.md`, skills and agent definitions in the folder of the run are loaded without extra work |

BRT never reads the transcript files of Claude Code, because their format is internal.

Sessions never show a prompt, because nobody sits at the worker. When an agent asks a question with `AskUserQuestion`, the runner answers: choose your recommended option and record it as an open decision. The person sees open decisions in the evaluation.

## Turns

A turn starts with a message and ends with a result. The session stays usable after it. Claude Code can put several messages into one turn, so the runner cannot count one result for each message:

- The runner gives each message a uuid and keeps the uuids whose turn has not ended.
- A result names the messages it consumed. The runner closes those and every older one. A result without known uuids closes one message.
- A message that is sent while a tool runs joins the running turn. A message that is sent during the final answer gets a turn of its own.
- An interrupt marks a turn as interrupted only when one is open. The session stays usable.

A subagent that works in the background goes on after the turn of its parent ended. So an agent node ends with its own `agent.ended`, never with `turn.ended`.

## A stop with a turn open

`run.stop` interrupts the open turn first and waits at most 4 seconds for its result, because that result has the cost. The runner reports the usage of this result, but not the end of the turn: the turn is not finished work, and the pipeline must start no gates on it. Then the session ends. A message that is sent during this wait is refused.

## Usage and cost

- The figures of a session are running totals with all its subagents. The figures of a run are the sum over its sessions.
- Claude Code gives no token total for one subagent. BRT shows the number of its tools, its time and the size of its context.
- When a session ends in the middle of a turn without a result, its totals are too low. The usage then carries `incomplete: true`, and the page says "at least" before the tokens and the cost. The cost of the cut turn is not known, so the cost limit cannot count it.
- After a restart of the runner, its earlier sessions end with the reason "the runner restarted". When one had a turn open, its usage is marked `incomplete` too.

## Going on with a conversation

The pipeline sometimes needs a new session for the same work, for example after a change of the cost limit. The new implement session takes over the conversation of the one before it.

- `session.start` then carries `resume` with the earlier session and the short message that a live session would have got. The command also has the full instruction (ticket, last report, task).
- The runner resumes only an implement session that this run had, and only in the clone of this run.
- The new session has its own id. BRT counts its usage apart: it asks the SDK what the new session carried over and takes that off. **This question uses an experimental call of the SDK. Check it at every upgrade of the SDK.**
- When that question fails, or Claude Code ends with an error before the model answered, the runner starts a session without the conversation and with the full instruction. The run gets a warning in its log.
- The conversation is a file of Claude Code on the worker. It survives a restart of the runner. It does not exist on another machine.

A runner without the capability `resume_session` always gets the full instruction, and the run says so in its log.

## Budget of a session

The [cost limit](run-pipeline.md#cost-limit) belongs to the run. A session gets only what is left:

- the limit of the run, minus the cost so far,
- minus what another session with an open turn may still spend,
- minus the whole budget of an earlier session whose cost is not known. This last part does not apply to an implement session that the server closed itself, and not to workspace runs, whose limit nobody can raise.

When less than $0.25 is left after something was spent, no session starts, and the run stops at its limit. When a usage report passes the limit, the server interrupts the session. A run can still pass its limit by the cost of the model call that is under way when the budget ends.

Claude Code keeps the budget that a session started with. So when another session has spent money since then, the next instruction goes to a new session with what is left.

## The live line of a working run

The board does not load the events of every run. Instead, the feed sends a light `activity` frame: the name of the last tool of each working run and, for a tool that works on one file, the file name without its folder. It never holds a command or a text.

- The server sends it at most once every 2 seconds for each run, and keeps it only in memory.
- A tool call that is more than 10 seconds old when it arrives is marked as late. An older call never replaces a newer one.
- The page moves something only for a new call on a live connection. The switch "Calm mode" and the reduced motion setting of the browser stop all movement and keep the same words.

## Tests without cost

The fake driver of the test kit answers as Claude Code does, from recorded streams in `packages/testkit/fixtures/`. So no test calls a model. When you upgrade the SDK or Claude Code, check with a real session: an interrupt while a subagent works, a message during a tool call, a stop with an open turn, and a resumed conversation. These four depend on behaviour that Claude Code does not document.
