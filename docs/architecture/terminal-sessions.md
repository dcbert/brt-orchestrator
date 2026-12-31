# Terminal sessions

A person who starts Claude Code by hand on a worker can let BRT watch. How to set it up is in the [guide](../guides/terminal-sessions.md).

**BRT only reads.** The server refuses messages, interrupt, stop, evaluate and priority for such a run. The runner has no hold on the session. The run needs no slot and counts for no limit.

## Path of an event

```mermaid
flowchart LR
  CC[Claude Code of the person] -->|command hook, curl| S[Unix socket of the runner]
  S --> R[Runner: redact and cut]
  R --> O[Orchestrator: run of the kind terminal]
```

`install-runner.sh --hooks` writes hooks into the Claude Code settings of the person. Each one posts its input with `curl`, writes nothing and always ends with 0. **When the runner is down, the hook does nothing and the session goes on.** Sessions that the runner started carry `BRT_RUN_ID`, so they are not reported twice.

| Hook | Becomes |
|---|---|
| The first hook of a session | A new run, and `session.started` |
| `UserPromptSubmit` | `message.user` |
| `PreToolUse`, `PostToolUse`, `PostToolUseFailure` | `tool.started`, `tool.finished` |
| `SubagentStart`, `SubagentStop` | `agent.started`, `agent.ended` |
| `Stop` | `turn.ended` |
| `SessionEnd` | `session.ended`, and the run goes to `ended` |

## The socket

It is `hooks/hook.sock` in the state folder of the runner.

- The folders have mode 700 and the socket has mode 600. Only the Unix user of the runner and root can reach it, so it needs no secret.
- The runner refuses to open it when the folder belongs to somebody else or the path is too long for a socket.
- The sandboxes hide the state folder, and with it the socket.
- A lock file and a rename make sure that two runners that start together do not remove each other's socket.
- `BRT_HOOK_SOCKET=off` closes it.

**Limit:** Node cannot ask who connected. Any process of the same Unix user can post, also under the session id of another watched session.

**Hooks over HTTP** are for a runner with a Unix user of its own, whose socket other users cannot reach. They go to `127.0.0.1:7411` with a secret. While the runner does not hold that port, **another local process can take it**. It then receives prompts, tool outputs and the secret, and it can answer the hooks with decisions. The command hooks do not have this problem. `BRT_HOOK_PORT=off` closes the port.

## What leaves the worker

- **Only sessions in a repo of the runner.** With `BRT_HOOK_ALL=1` sessions in other folders are reported too, with the folder name only and not the full path. It is off by default.
- **Secrets are replaced with `[redacted]`** before the text leaves the runner: known shapes of tokens, passwords in addresses, values on `KEY=value` lines that look like secrets, and values from known credential files and `.env` files.
- **This is a filter and not a guarantee.** A secret in another shape is stored.
- Tool output is cut at 20,000 characters, and prompts, answers and tool input at 100,000.

## Parts and limits

Claude Code keeps the session id when a person continues a session. An ended run takes no more events, so each later part is a run of its own, with a link to the one before. Hooks that arrive while the runner looks for the next free part are lost.

| Limit | Value |
|---|---|
| Open terminal runs of a machine | 20 |
| New ones of a machine in an hour | 30. A restart of the server starts a new count |
| Time without an event until the run ends | 12 hours. A later event opens it again |
| Sessions whose parts the runner remembers | 1,000 |

Over a limit the server says so once, and the runner ignores that session until its end.
