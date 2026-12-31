# Watch terminal sessions

A Claude Code session that you start by hand in a terminal on a worker can appear in the web UI as a read-only run, next to the runs the orchestrator started. You see its transcript, agent graph and scene live. The orchestrator cannot write to it or stop it.

## Set it up

On the worker, as the user who starts Claude Code, with the runner running:

```sh
deploy/install-runner.sh --hooks            # dry run: shows the change to your Claude Code settings
deploy/install-runner.sh --hooks --apply
```

Remove them again with `deploy/install-runner.sh --remove-hooks --apply`.

## How it works

`deploy/install-runner.sh --hooks` (dry run; `--apply` writes) adds command hooks to your Claude Code settings. They post each hook with `curl` to the runner's socket `~/.local/share/brt/hooks/hook.sock` (in `BRT_STATE_DIR`), which only your user can reach, so no secret is needed. A session you start by hand in one of the runner's repos then appears in the UI as a read-only run from its start. The orchestrator cannot write to it or stop it. When the runner is down, the hooks do nothing and the session goes on. Sessions in other folders are not reported unless the runner has `BRT_HOOK_ALL=1` (the runner logs that at start; only the folder name is sent). Prompts, tool inputs, tool outputs and the assistant text are sent to the orchestrator and stored there after secret redaction: known token shapes, passwords in URLs, high-entropy and secret-named `KEY=value` lines, and values read from credential files in the home folder and from `.env` files in the session folder are replaced with `[redacted]`. Tool output is stored at most 20,000 characters per event. This catches common tokens and a `.env` dump; it is not a guarantee that every secret is removed. Any process of your user can add events to a watched session or start new terminal runs (at most 30 per machine per hour). A session that you continue after its end (`claude --continue` or `--resume`) appears as a new run that links to the earlier one. **Older installs** used HTTP hooks to `127.0.0.1:7411` with `BRT_HOOK_SECRET`. The runner still accepts them, but while the runner is not running another local process could take that port and read what they send. Restart the runner after the update, then run `install-runner.sh --hooks --apply` again: it replaces them with the command hooks (it changes nothing while no runner answers on the socket). Then you can remove the `BRT_HOOK_SECRET` export and set `BRT_HOOK_PORT=off`. The installer changes nothing when the runner's state folder is missing or is not yours. A runner that runs as its own user (`brt`, see `--system`) has a socket you cannot reach: there, `install-runner.sh --http-hooks --apply` writes the HTTP hooks, with their limit.

## Limits

- Terminal runs hold no slot and have no limits. They go from `running` to `ended` when the session ends, or when the machine reports nothing about it for a long time.
- A machine can start at most 30 terminal runs per hour; more are refused and counted in `brt_terminal_sessions_refused_total`.
- The runner variables are `BRT_HOOK_SOCKET`, `BRT_HOOK_PORT`, `BRT_HOOK_ALL` and `BRT_HOOK_SECRET`; see [configuration.md](../reference/configuration.md#terminal-sessions).
