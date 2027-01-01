# Ask BRT from Claude Code

A Claude Code session in your terminal can answer "what waits for me in BRT?" and, when you allow it, "start a BRT run for issue 123". The orchestrator is an MCP server: you add one address and one token, and install nothing.

**The session can never decide.** A run it starts runs at once; nothing of it is delivered until a person approves it. No tool and no route of its token can approve, request changes, discard, stop, revert, push a branch, answer a session, raise a limit, or change settings, memory, machines, users or automatic delivery. The server enforces this, not the list of tools: the token works on `POST /mcp` only, and every other route refuses a request that carries it.

## What you need

- A login as a [user](users.md). The shared token and a server with `BRT_AUTH=off` have no MCP tokens. In the Docker install, make a user from the folder of `compose.yaml`, then log out and log in with the token that it prints:

  ```sh
  docker compose run --rm --no-deps orchestrator node packages/server/src/main.ts user add ana "Ana Rossi"
  ```
- TLS to the server, or the server on your own machine, opened as `http://localhost`, `http://127.0.0.1` or `http://[::1]`. That covers the Docker install on its own host. Over plain HTTP from anywhere else the token is refused, also when `BRT_ALLOW_INSECURE_WS=1` is set, and the page says so before the form. Behind a proxy or Tailscale, set `BRT_TRUST_PROXY=1` ([Deploy the orchestrator](deploy-orchestrator.md#tls)): a request with proxy headers that the server does not trust is refused.

## Add it

1. In the web page, open **Settings**, **Claude Code**. Give the token a name, for example the name of this machine, and make it. It is shown once.
   **May start runs** is off: the token only reads. Turn it on to allow `start_run`, with a number of runs per hour and a cost limit per run.
2. In a terminal, in the folder where you want to ask:

   ```sh
   claude mcp add --transport http --scope local brt https://brt.example/mcp \
     --header "Authorization: Bearer <token>"
   ```

   The page shows this command with your address and your token filled in. In the Docker install on its own host the address is `http://127.0.0.1:7400/mcp`. `--scope user` adds it for every folder of your machine. Do not use `--scope project`: it writes the token into `.mcp.json` of the repo.

   This command puts the token into the history of your shell and, while it runs, into the process list. To keep it out of both and out of the files of Claude Code, give the name of a variable instead. The single quotes matter: Claude Code then keeps `${BRT_MCP_TOKEN}` and reads it when it connects.

   ```sh
   claude mcp add --transport http --scope local brt https://brt.example/mcp \
     --header 'Authorization: Bearer ${BRT_MCP_TOKEN}'
   ```

   Set the variable from a safe place, such as your password manager, before you start `claude`. A shell of that session can read it.
3. Start `claude` there and ask: `What waits for me in BRT?`

## The tools

| Tool | What it gives |
|---|---|
| `list_runs` | Runs, newest first; by state, repo or project. `needs_me` keeps the runs that wait for a person |
| `get_run` | State, stage, why it waits, gate results, how much the gates checked (`gates_checked`: `all`, `part`, `none`, or `unknown` with an older worker), cost estimate, the coding agent, pull request links or the patch file of a typed task, the link to the run page and, when it waits, the link to its Evaluate page |
| `list_targets` | Repos, workspaces, presets, projects and coding agents (which is the default, how many machines have it ready, and what it `can_run`), and what the token may still start. `local_repos` are the repos without a forge: a run on one takes a typed task or a prompt, not a ticket |
| `start_run` | Only for a token that may start runs, see [Start a run](#start-a-run) |

An answer has facts first. Every text that an agent, a ticket or a worker wrote is under `untrusted_text`, on one line, cut, and without known credential shapes. That includes the address of a pull request, and a repo whose name does not look like a name. Of a very long text only the start is read. There is no transcript and no diff: that text would go into the prompt of your session. Credentials of a shape the server does not know are not found.

## Start a run

Say for example `Start a BRT run for issue 123 of web-shop`, or `Start a BRT run with Grok on web-shop: add a dark mode switch`. The second one is a [typed task](typed-task.md): the session writes the title and the text. The run starts at once, without a question to anybody, and the tool answers with the run id and the link, for a ticket run also the link to the Evaluate page. It does not wait: ask later, or open the link. The run is a run like one from **New run**, with the same checks. The run page says "Started by" you, "through MCP".

**What it costs you.** An agent with such a token can start runs and spend money, also when a ticket or a page it read told it to. These limits are in the server:

- **Runs per hour** of the token. The count is stored: a restart does not reset it, and requests at the same moment cannot pass it. A refused request does not count.
- **Cost limit per run.** A run gets the limit of the call, at most the one of the token. Without one it gets the limit of its preset or of the token, the lower one.
- **Preset.** A ticket run without one takes the default preset of its project, as **New run** offers it; `list_targets` names it. Its model and its choices count, its cost limit only below the one of the token.
- **Nothing is delivered until a person approves it.** [Automatic delivery](automatic-delivery.md) never delivers such a run.
- **A prompt run has no approval.** It ends with an answer. Unless it has `mode: verify`, its session may change files in its own clone and runs only commands that read; it has no web and no MCP access, and BRT never commits, pushes or delivers from a prompt run.

The most one token can start in an hour is therefore runs per hour times the cost limit. **This is not exact for Grok Build:** its limit is checked only after each turn, so one long turn can cost more than the limit. The answer of `start_run` says it for such a run. A run stops at its cost limit as every run does; a person can raise the limit in the page, the session cannot.

**A typed task.** `start_run` takes `task`, `{ title, text? }`, in place of a ticket: a title of one line, at most 200 characters, and a text of at most 20,000. It runs on one repo, not on a workspace, and the limits above count for it too. Nothing is pushed. A person approves the change on the Evaluate page and downloads it on the run page as a patch file. `get_run` says when the file is there; no tool gives the file. The agent of the run is told that another AI session wrote the task, and gets it as data, as the text of an issue.

**The coding agent.** `agent` is an id of `list_targets`. Without it a run with a `model` uses Claude, and every other run uses the default agent of the settings when that one can do the run, else Claude. Grok Build (experimental) does only typed tasks: with a ticket or a prompt, `agent: "grok"` is refused.

**Plan first.** `start_run` takes `plan: true` for a ticket run: a person then approves [a plan](plan-first.md) before code is written. The run also gets a plan step when the named preset has one, or when the default preset of any project that holds the repo, the workspace or a picked repo has one (a workspace run that picks no repo counts every repo of the workspace). No argument turns it off: not `preset`, not `project`, and `plan: false` is refused. A verify-only run (`mode: "verify"` or the preset `verify`) writes no code, so it never has a plan step. No tool approves a plan or answers its questions. `get_run` and `list_runs` say `plan_waits` while one waits.

`start_run` takes `kind` (`ticket` or `prompt`), `repo` or `workspace` with `picked_repos`, `project`, exactly one of `ticket_number`, `ticket_key`, `task` and `prompt`, `change_type`, `instructions`, `mode`, `verify_gates`, `preset`, `model`, `agent` and `limits`. `repo` is a name of at most 100 letters, digits, `_ . / -`, and `prompt` at most 20,000 characters. The other fields of the web page are refused, not ignored: the machine, labels, priority, the branch, a follow-up and the start from a local copy.

A server older than this version, on the same database, does not know the mark "through MCP" and would treat such a run as any other. After a rollback, turn automatic delivery off while such runs are open.

## Where the token is kept, and why it matters

With the first command, Claude Code stores the server and its header in `~/.claude.json` as plain text (with `CLAUDE_CONFIG_DIR`, in that folder). Whoever can read that file can use the token until you end it.

**A run must not reach the token:** with it a run could start other runs. Do not add the server on a worker. Where a machine is both your computer and a worker:

| What runs | Can it read `~/.claude.json`? |
|---|---|
| File tools of a run session | No: they read inside the run folder only |
| Bash of a run session, in the session sandbox | No: the home folder and every `.claude*` entry are denied |
| A gate or setup command, in the gate sandbox | No: the home folder is replaced, and no `.claude*` name can be bound back |
| A gate or setup command without `bwrap` (`BRT_SANDBOX=off`, or `auto` on a worker without it) | **Yes** |

Also keep the token out of a repo (`.mcp.json`), out of the environment of the runner, and do not set `CLAUDE_CONFIG_DIR` to a folder outside your home folder on a worker: the sandboxes hide the home folder, not that folder. A run session never gets your MCP servers: the runner starts it without them.

## End a token

**Settings**, **Claude Code**, **End**. It stops at once. Then remove the entry in Claude Code too, or it goes on trying the old token: `claude mcp remove brt`, in the folder where you added it. A token also ends when your user is disabled, when you get a new login token (`user token`), and after `after-restore`. You can have 10.

After ten wrong tokens from one address within ten minutes, further wrong ones from it get 429 for ten minutes. A valid token still works, so nobody else behind that address can lock you out. Logins are counted apart.

## The protocol

Streamable HTTP with the revisions `2025-11-25` and `2025-06-18`: one JSON answer per `POST`, no session, no stream; `GET` and `DELETE` answer 405. A client of the revision `2026-07-28` first gets 400 and then starts with `initialize`, as that revision describes for such a server.
