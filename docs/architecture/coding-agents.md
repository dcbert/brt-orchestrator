# Other coding agents

Claude Code is the default agent and can do every kind of run. **Grok Build and opencode are experimental and can only do [typed tasks](run-pipeline.md#typed-task).** A run names its agent when it is made and keeps it: the build, the fixes and the review use the same one. A run without a name uses Claude.

The code is in [`packages/runner/src/agents/`](../../packages/runner/src/agents/). How Claude Code runs is in [Claude Code sessions](sessions.md).

## The layer

BRT talks to such an agent with the [Agent Client Protocol](https://agentclientprotocol.com) (ACP): JSON-RPC, one message per line, over the standard streams of the program.

| Part | Does |
|---|---|
| `profiles.ts` | What is special to one agent: arguments, environment, login method |
| `agent-process.ts` | The contract between the driver and the sandbox |
| `acp-connection.ts` | JSON-RPC. It ends the session after a line that it cannot read or handle, and after the exit of the program. A request that it does not know gets an error |
| `acp-driver.ts` | The session: start, messages, interrupt, stop, limits. It has the same interface as the driver of Claude Code |
| `opencode.ts`, `chat-completions.ts` | Only for opencode: the settings of the owner, its configuration, and the cost of an answer |
| `acp-mapper.ts` | Turns the messages of the agent into the events of BRT |

The server and the pages see the same events for every agent. `session.started` names the agent and its version.

## A session

```mermaid
sequenceDiagram
  participant R as Runner
  participant A as Agent in its sandbox
  R->>A: start, initialize, authenticate
  R->>A: session/new, or session/resume
  R->>A: session/prompt
  A-->>R: text, tool calls, tokens
  A-->>R: result with the cost
  R->>A: end the process
  R->>R: check the guarded files
  R->>R: turn.ended
```

**The agent runs only during a turn.** The runner ends its process before it reports the end of the turn, and starts it again for the next message with `session/resume`. So no command that the agent left in the background can change the clone while the gates read it. And a run that waits for a person uses no memory for the agent.

- **Messages** that come during a turn wait. Each gets a turn of its own.
- **Interrupt** is `session/cancel`. When the agent does not end its turn in 15 seconds, the runner ends the process. The session stays usable.
- **Going on with an earlier session** keeps the conversation of the agent. See the ids below. When the conversation cannot be opened, a new one starts with the full instruction, and the run gets a warning in its log.
- **Ids.** The id of a session in BRT is the agent's id of the conversation, `~` and a random name. A session that goes on with an earlier one gets one more `~` and mark. The random name is also the name of the home folder that holds the conversation: every session has its own, and only a session that goes on with the conversation gets it again. So an agent cannot take the id or the notes of another session. The runner refuses an id that the run already has.
- **The model** is given when the program starts, and the runner compares it with what the agent says. A model that the agent does not have ends the session with the list of its models.
- **Time limits:** 60 seconds for the start and for each call of the handshake, 20 seconds for the end of the process. When a process is left and has to be killed, the turn ends as an error. A stop during the start waits up to 20 seconds until the program that is starting is ended too. When the runner itself ends, it waits at most 10 seconds for these sessions. A turn has only the time limit of the session.

## Instruction files

Grok loads more instruction files from the top folder of the clone than Claude Code: also `Agents.md`, `Claude.md`, `AGENT.md`, `.grok/rules` and `.claude/rules`. A build that makes or changes one of them could steer its own review. So the runner treats them like `AGENTS.md` in a run with Grok: those of the repo are read-only, and a new one ends the run. The rules of Cursor (`.cursor`, `.cursorrules`) are switched off. Files in other folders are not loaded at the start.

opencode loads no instruction file of the project by itself, because its project configuration is off. The runner names `AGENTS.md` of the top folder in its configuration, or `CLAUDE.md` when there is none. Both are guarded in every run. One thing cannot be switched off in opencode 2.7.0: when it reads a file, it also loads the `AGENTS.md` of that folder and of the folders above. So in a session that only reads, each such file below the top that is new or changed since the first start of the agent in the run is empty. A link that was there before is compared by where it leads and by the file there, and that file is empty when it changed; for a new or changed link the session does not start. The same for a new `.opencode`, `opencode.json` and `opencode.jsonc`, although opencode does not load them.

When the sandbox hides something from a session, the log of the run says it, and the agent is asked to say it in its answer.

## What the runner does not trust

Every message of the agent can be made by a hostile command in its sandbox. An error while the runner reads one ends that session, never the runner. The session also ends above these limits:

| Limit | Value |
|---|---|
| One line | 16 MiB |
| All output of one turn | 2 GiB |
| Updates in one turn that become events. Pieces of text and the progress of a tool call do not count | 20,000 |
| Open tool calls | 1,000 |
| Answers that the agent does not read | 4 MiB |
| Id of a request | A number, or 200 characters |

The runner writes each event to the disk before it goes on. So it reads no more from an agent whose last messages are not written yet, and other runs get their turn in between.

A message of the agent is cut at 100,000 characters, the limit of an event. A number of tokens that is not possible counts as not reported.

## Cost and limits

Grok Build reports the cost with the result of a turn, also of a cancelled one. BRT has no price table and does not guess: the cost of a turn is the higher number of the agent and of the login proxy, which reads the usage in the answers of the model. The proxy reads an answer to its end also when the agent is gone. A request that the host refused costs nothing. When an answer did not tell a cost that can be true (missing, negative, or zero), the cost is not fully known and the usage is marked `incomplete`, whatever the agent says. After the end of a turn the proxy passes no more requests to the model on. The proxy limits the requests of a turn too, see [Sandbox and policy](sandbox.md#agent-sandbox). During a turn there are only tokens.

**opencode tells no cost**, and neither does the service that it asks. The owner of the worker gives the prices, and the proxy computes the cost of each answer from the tokens in it: new input, cached input and output with the thoughts. The rules of the table below are then the same. With `free` each answer costs nothing, with or without a number of tokens, and the proxy ends a request when the agent is gone. The event `session.started` then has `free_model`, so the server assumes no cost for a session that ended in the middle of a turn, such as after a restart of the worker.

| Limit | What happens |
|---|---|
| `max_cost_usd` | The login proxy keeps it during the turn: when the answers so far cost what is left, it refuses the next call, and the turn ends with `budget_exceeded`. As with Claude, the last model call can go above the limit, and so can calls that run at the same time. An answer without a cost counts as much as the dearest one so far; after more than three of them the proxy refuses too. An answer that was still open when a person interrupted the turn is read to its end, for up to 10 minutes, and the session total is then corrected. Until then it counts as much as the dearest answer of the session, and the next message goes out at once with what is left. Without a dearest answer it counts $0.10, and at most half of what is left. The next message is not sent when more than three such answers are open, when this amount reaches the limit, or when an earlier answer ended without telling its cost |
| `max_turns` | The runner counts the model calls of a turn and cancels the turn when the agent wants to go on after the last one. For opencode, which does not report its model calls, it counts the requests that the login proxy saw |
| `max_wall_ms` | As for Claude: the runner interrupts and stops the session |

## Differences from Claude

| | Claude Code | Another agent |
|---|---|---|
| What limits it | A policy for each tool call, and a sandbox around its commands | One sandbox around the whole agent. The runner answers no tool call |
| Commands | By the policy and the sandbox | Any command, in the sandbox |
| `git add`, `git stash` | Work | Fail: `.git` is read-only |
| Time limit of one command | Set by the runner | The agent's own |
| Check of the guarded files | After each command, before the session goes on | After a command, at most once per second, while the agent goes on. Always again after the turn |
| Memory nodes | Yes, when they are on | No |
| Subagents | Shown as a tree | Off |

The agent asks for no permission. When a request still comes, the runner allows it in a session that may write. In a review it refuses it, which ends the turn of Grok. Such a turn counts as failed, never as done.

## Sandbox and login

The whole agent runs in a sandbox and never sees the login of the worker; see [Sandbox and policy](sandbox.md).

## Add an agent

1. Add its name and title to `packages/protocol/src/runs/agents.ts`. `agentRefusal` there decides which runs it can do.
2. Add its profile to `profiles.ts`. The type check fails until it is there. Turn off what runs out of sight: updates, shared processes, subagents, its own memory, questions to a person.
3. Give the sandbox its program (`agent-check.ts`), its host and its login (`agent-sandbox.ts`).
4. Name the instruction files that it loads by itself in `instructions` of the profile, and switch off those that it need not read.
5. Record a real session: a tool call, an interrupt, and a resumed conversation. Remove accounts and ids, and add it to the fixtures of the test kit.
6. Check the parts that ACP does not fix: where the cost is, whether cached tokens count as input, and what the agent does after a refused permission.

The tests use a small program in the place of the agent (`packages/runner/src/testing/fake-acp-agent.ts`), so they need no model and cost nothing.
