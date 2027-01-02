# Command line

BRT has no build step and no installed binary. Each command runs a TypeScript file with Node 22.18 or newer, from the root of a checkout where `npm ci` was run.

## Orchestrator: `packages/server/src/main.ts`

Every command opens the database in `BRT_DB`. Set it to the same absolute path in every shell, or a command reads another, empty database (see [configuration.md](configuration.md#orchestrator-server)).

| Command | What it does |
|---|---|
| `node packages/server/src/main.ts` | Start the orchestrator. `npm start -w @brt/server` does the same from `packages/server`. It serves the web UI from `packages/web/dist` when that folder exists (`npm run build -w @brt/web`). |
| `node packages/server/src/main.ts enrol <machine-id> [--labels a,b]` | Enrol a machine and print its token once, with the address and the id for its env file and the command of the installer. The address is the public URL of the settings when that is `https`, else the first name of `BRT_ALLOWED_HOSTS`, without a port. The server keeps only a hash. Exit code 1 when the id exists: make a new token with `machine-token`, on the Fleet page or with `POST /api/machines/:id/token`. Exit code 2 for a wrong command line. |
| `node packages/server/src/main.ts enrol-local <machine-id> <file> [--labels a,b] [--again]` | Enrol a worker that shares the folder of `<file>`, and write `BRT_RUNNER_TOKEN` and `BRT_MACHINE_ID` to that file (mode 0444). It never prints the token. `compose.yaml` runs it before each start of the server. Without `--again` it changes nothing when the machine or the file is there already: a removed machine stays removed. `--again` makes a new token, and enrols the machine when it was removed; restart the worker then. A disabled machine stays disabled. Exit code 2 for a wrong command line. See [How the worker is enrolled](../guides/docker.md#how-the-worker-is-enrolled). |
| `node packages/server/src/main.ts machines` | List the enrolled machines: id, enabled or disabled, draining, own token or shared dev token, labels, enrolment time. |
| `node packages/server/src/main.ts machine-token <id>` | Make a new token for a machine and print it once. The old one stops working, and a running server closes the connection of the machine within 5 seconds. Exit code 1 for an unknown id. |
| `node packages/server/src/main.ts machine-disable <id>` | Refuse a machine, as **Disable** on the Fleet page. A running server closes its connection within 5 seconds. Exit code 1 for an unknown id. |
| `node packages/server/src/main.ts ui-token` | Make a new shared login token for the web UI and print it once. The old token and every open shared login stop working at once, also in a running server; the logins of users stay. Has no effect while the server runs with `BRT_UI_TOKEN`, and the token is refused while the shared login is off. |
| `node packages/server/src/main.ts user add <id> <name>` | Add a user and print the login token of that user once. An id has 1 to 40 of `a-z`, `0-9` and `-`, does not start with `-`, and is never used again; `shared`, `unknown`, `orchestrator`, `no-login`, `auto` and `server` are refused. A name with a space needs quotes. A name that another user has, also in other upper and lower case, is refused. |
| `node packages/server/src/main.ts user list` | Say whether the shared login is on, then list the users: id, name, enabled or disabled, time of the token, time added. No token or hash. |
| `node packages/server/src/main.ts user token <id>` | Make a new login token for a user and print it once. The old token and every open login of that user stop working at once. A disabled user gets no new token. |
| `node packages/server/src/main.ts user disable <id>` | End the token and every open login of a user, for good. Nothing else is stopped: the command lists the machines, settings, switches and runs of that person that go on. Memory notes, templates and presets are not on the list. |
| `node packages/server/src/main.ts shared-login on`, `... shared-login off` | Accept or refuse the shared token, also the one of `BRT_UI_TOKEN`. Both end every open shared login. `on` is the way back when nobody can log in. |
| `node packages/server/src/main.ts access-log [--user <id>]` | Print who changed what, oldest first, one line each: time, who, action, target, details. `--user`: only the lines of that user; exit code 1 for an unknown id. |
| `node packages/server/src/main.ts after-restore` | Run it after a restore from a backup, before the server starts. It ends every login, stops all automatic delivery, switches off every schedule, and prints what the copy holds and which commands to run again. See [After a restore from a backup](../guides/upgrading.md#after-a-restore-from-a-backup). Exit code 1 when there is no database at `BRT_DB`. |

A machine id is 1 to 60 letters, digits, `_`, `.` or `-`. A label is 1 to 40 of those characters or `:`; a machine has at most 20.

At its first start the server makes a shared login token and prints it once. Lost it? Run `ui-token`.

The commands for users and machines work while the server runs. Exit code 1 when an id or a name is refused, 2 for a wrong command line. `user token` and `user disable` warn while the shared login is on, because the person can still get in with the shared token, and list what goes on after the end of the logins: [Give each person a login](../guides/users.md#when-somebody-leaves-or-a-token-leaked). In every printed value a control or an invisible character is shown as `\u{...}`, so a value stays on its line.

## Numbers of automatic delivery: `packages/server/src/delivery-numbers-main.ts`

`node packages/server/src/delivery-numbers-main.ts --db <file> --repo <alias> --from <day> [--to <day>]` counts the decisions, the choices of the person, the reverts, the merges and the cost of the runs of one repo, and prints them as Markdown. It opens the file read-only, also while a server uses it, and starts no server. What each number counts: [Numbers of a trial](../guides/automatic-delivery.md#numbers-of-a-trial).

| Option | Meaning |
|---|---|
| `--db <file>` | The database file, or a copy of it. Default: `BRT_DB`. |
| `--repo <alias>` | The alias of the repo, as in the runs. |
| `--from <day>` | First day of the period (`YYYY-MM-DD`, UTC), or a time with its zone. A run counts by the time it was created. |
| `--to <day>` | Last day, included; or a time, not included. Default: now. |

Exit codes: 0 when the numbers were printed, 1 when the file cannot be read for sure or has no run of the repo, 2 for a wrong command line.

## Runner: `packages/runner/src/main.ts`

| Command | What it does |
|---|---|
| `node packages/runner/src/main.ts` | Start the runner. `npm start -w @brt/runner` does the same. It reads its env file (`BRT_ENV_FILE`, else `~/.config/brt/runner.env`). |
| `node packages/runner/src/main.ts doctor` | Run the preflight that the runner runs at its start (Claude Code login, git version, git identity, tracker login, `REPOS`, fetch, `origin/HEAD` and gates of each repo) and print one line per check. Exit code 1 when a check failed. |
| `node packages/runner/src/main.ts doctor <repo>` | Run the setup and the gates of `<repo>` (an alias) on a new clone in the gate sandbox, as the baseline of a run does, and print each result with its output and the [sandbox hints](workspace-kit.md#sandbox-hints). The result, without the output, replaces the one the runner shows as the [gates check](../guides/gates-from-a-template.md#the-runner-checks-the-gates-by-itself). |
| `node packages/runner/src/main.ts gates-init <repo>` | Propose gates from the files of the checkout and name the programs that the worker does not have. In a terminal it then tries them as `doctor <repo>` does and asks which ones to keep in `gates.json`. Without a terminal it only prints them. See [Let the worker propose them](../guides/gates-from-a-template.md#let-the-worker-propose-them). |
| `node packages/runner/src/main.ts gates-init <repo> --yes` | The same without a question. The gates are kept only when the setup and all required gates passed; else exit code 1 and nothing is written. Without the gate sandbox it runs nothing. |
| `node packages/runner/src/main.ts gates-init <repo> <template>` | Add the entry of `<repo>` to `agent-docs/gates.json` of the workspace from the template, then run `doctor <repo>`. Refused, with exit code 1 and no change, when the repo has an entry already or the file is not valid. See [Add gates from a template](../guides/gates-from-a-template.md). |
| `node packages/runner/src/main.ts sample-repo [<folder>]` | Make the sample repo `brt-sample` for a [typed task](../guides/typed-task.md), in `<folder>` or in the workspace folder, with one commit and its entry in `agent-docs/gates.json`. A sample and an entry that are there stay. It makes no remote and calls no forge. It is refused without a git identity, and when a folder `brt-sample` is there that is not the sample (no commit, other content or an `origin` remote). Exit code 1 when it is refused. |
| `node packages/runner/src/main.ts new-repo <alias> --project <owner/name>` | List the starters for a new application. Writes nothing. |
| `node packages/runner/src/main.ts new-repo <alias> --project <owner/name> --template <name>` | Make the local repo `<alias>` in the workspace folder from a starter, with one commit and its entry in `agent-docs/gates.json`, and print the steps that are left for you. It makes no remote, pushes nothing, calls no forge and deletes nothing. Exit code 1 when it is refused (then nothing was written) or stops half way (then it names what it left). See [Start a new application](../guides/new-application.md). |

`doctor` without a repo resolves the sandbox as the runner start does, so its `gates` check refuses the same sandbox settings as the runner's preflight, and it stops with the same error when the sandbox cannot start. **doctor**, **gates-init** and **new-repo** need no server, no runner token and no Claude Code login, and it starts no session. Without a repo it only reads: one `git ls-remote` per repo and one tracker call, each with a timeout of at most 15 s. Run it on the worker as the runner's user with the runner's environment (for the systemd unit: `BRT_ENV_FILE=~/.config/brt/runner.env`). It clones the repo's checkout into a new run directory under the state folder, never writes into your checkout, and removes the run directory at the end. Exit codes: 0 when everything passed, 1 when a setup step or a required gate failed, 2 for a wrong command line.

At start the runner prints `[warn]` lines for every setting it ignores or that weakens a layer (dropped `GIT_*`, `GH_*` and glab variables, `BRT_SANDBOX=auto` fallbacks, `BRT_SANDBOX_GATE_ALLOW`, plaintext `ws://`) and `[error] brt runner cannot start: <reason>` when it refuses to start. See [troubleshooting.md](../guides/troubleshooting.md). The [runner image](../guides/runner-image.md) runs these same commands (`doctor` with no token is the preflight).

## Runner installer: `deploy/install-runner.sh`

Installs the runner on a worker as a systemd user service. **It is a dry run by default**: it prints the plan and changes nothing until you add `--apply`.

| Usage | What it does |
|---|---|
| `install-runner.sh --server URL --token T --machine-id ID [--workspace-root DIR]` | Show the plan. |
| `... --apply` | Write `~/.config/brt/runner.env` (mode 600, from `deploy/runner.env.example`) and `~/.config/systemd/user/brt-runner.service`. An existing env file is never overwritten. |
| `... --apply --start` | Also reload systemd, and enable and start the service. |
| `install-runner.sh --hooks [--apply]` | Add the terminal-session command hooks to `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`. |
| `install-runner.sh --http-hooks [--apply]` | Add the older HTTP hooks instead, for a runner that runs as another user. |
| `install-runner.sh --remove-hooks [--apply]` | Take the BRT hooks (command and HTTP) out again. |
| `install-runner.sh --system` | Print, never run, the steps for a runner as its own system user `brt` with the unit `deploy/brt-runner-system.service`. |
| `install-runner.sh --help` | Print the help. |

| Option | Meaning |
|---|---|
| `--server URL` | The orchestrator hub. `wss://` for a host that is not this machine; `ws://` only for loopback. |
| `--token T` | The machine token from enrolment. `-` reads it from stdin, which keeps it out of the shell history and the process list. |
| `--machine-id ID` | The machine id the token was issued for. |
| `--workspace-root DIR` | The workspace with `agent-docs/workflow.env`. Ticket runs need it. |
| `--replace-token` | With an existing env file, replace only its `BRT_RUNNER_TOKEN` line (after "New token" in the Fleet page). |
| `--allow-insecure-ws` | Write `BRT_ALLOW_INSECURE_WS=1`, so a plaintext `ws://` to another host is kept. |
| `--hook-port N` | Port of the runner's HTTP hook listener, for `--http-hooks`. Default: `$BRT_HOOK_PORT` or `7411`. |
| `--state-dir DIR` | The runner's state folder. Default: `$BRT_STATE_DIR` or `~/.local/share/brt`. |

Only one of `--hooks`, `--http-hooks`, `--remove-hooks` and `--system` at a time; `--start` needs `--apply`.

The script checks Node 22.18 or newer, `git` 2.41 or later, and that `claude` is installed and logged in (`claude auth status`, no tokens used). It warns, but goes on, when `gh` is missing or not logged in, or when the version of `git` cannot be read. The hook commands write a timestamped backup of `settings.json` first, keep your other hooks, and change nothing when run twice.

Logs of the user service: `journalctl --user -u brt-runner.service -f`. Of the system unit: `journalctl -u brt-runner.service -f`.

## Docker: the scripts of `compose.yaml` and the setup step of the image

| Command | What it does |
|---|---|
| `deploy/check-host.sh` | Name what this host is missing for `compose.yaml`, with the command that fixes it. It checks Docker Engine, Compose and Buildx, user namespaces and the port, then builds the worker image and starts its `doctor` once to test the sandbox. It changes nothing on the host; the test creates the volumes of the worker. `COMPOSE_FILE`, `COMPOSE_PROJECT_NAME` and `BRT_PUBLISH` count as for `docker compose`. Exit code 1 when something is missing. |
| `deploy/database.sh backup <file>` | Stop the orchestrator, copy its database to `<file>` as a tar, check the copy, start the orchestrator again. The file gets its name only when the copy is good. Both commands need an orchestrator image that was built from this version or a later one. |
| `docker compose run --rm --no-deps volume-owner [id]` | Give the volumes of the server to user id 61000, or to `id` to [go back to an older version](../guides/docker.md#go-back-to-an-older-version). `docker compose up` runs it without an id before each start of the server. |
| `deploy/database.sh restore <file>` | Stop the containers, check the copy, run `after-restore` on it and then replace the database with it. A failure leaves the database as it was, and it refuses while a server uses the database. It never starts the server. See [Restore the database](../guides/docker.md#restore-the-database). |
| `docker compose run --rm --no-deps worker setup [owner/name \| https address \| folder ...]` | The setup step of the runner image (`deploy/worker-setup.sh`): git identity, the logins of Claude Code, GitHub and, when the image has it, Grok Build, the key of opencode, and the repos, all kept in the volume of the worker. It installs the workspace kit (the pinned commit of v0.4.0) for the first repo, and adds later repos to `REPOS`. With repos as arguments it does not ask for them. Exit code 1 when something is still missing. See [Install with Docker](../guides/docker.md#logins-and-repos-of-the-worker). |

## Other scripts

| Command | What it does |
|---|---|
| `deploy/worker-agents.sh <folder> grok opencode` | Install the pinned versions of Grok Build and opencode in `<folder>`, after a check of the checksum. Name only those that you want. The build of the worker image uses it too. See [Other coding agents](../guides/coding-agents.md). |
| `node packages/testkit/scripts/record.ts --cwd <dir> --out <file.jsonl> --prompt <text> [--followup <text>]` | Record one real Claude Code session as scrubbed JSONL for the test kit. **It costs tokens.** See [contributing.md](../development/contributing.md#recorded-streams). |
| `node packages/web/dev/mock-server.ts` | A mock orchestrator with sample data for UI work. See [web-ui-dev.md](../development/web-ui-dev.md). |
| `bash scripts/ci-debian-git.sh` | Run the test suite with Debian 13's git (2.47.3), the version of the runner image, as CI does. The `.deb` is extracted, not installed; no root. |
| `node scripts/gate-tests.ts [--sandbox] [vitest filter...]` | Run this repo's tests the way a gate of a ticket run runs them, optionally inside the gate sandbox with the gate network of a runner with default settings. Clones the committed `HEAD` into `BRT_GATE_TESTS_DIR` (default `~/.cache/brt-gate-tests`). No session, no tokens. |
| `scripts/brand/` | Makes the screenshots and the demo animation; see [scripts/brand/README.md](../../scripts/brand/README.md). |
