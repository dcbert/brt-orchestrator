# Configuration

Every setting of BRT is an environment variable whose name starts with `BRT_`. The server reads them from its process environment. The runner reads them from its env file and from its process environment; a variable set in the process environment wins over the file.

The files that describe what a worker works on (`agent-docs/workflow.env` and `agent-docs/gates.json`) are in [workspace-kit.md](workspace-kit.md). Settings that you change in the web UI (repo limits, memory switches, webhook, templates) are in [rest-api.md](rest-api.md#settings).

## Orchestrator (server)

| Variable | Default | What it does |
|---|---|---|
| `BRT_HOST` | `127.0.0.1` | Address the server binds to. Use `0.0.0.0` or the address of your private network when workers or browsers are on other machines. |
| `BRT_PORT` | `7400` | Port of the web UI, the API, the live feed and the runner hub. |
| `BRT_COMPOSE` | off | `1`: this is the Docker install of `compose.yaml`, which sets it for the server and for the worker. Messages and pages then name `docker compose` commands. `runner`: the worker of `deploy/docker-compose.runner.yml`, which sets it; only the commands that copy a kept change out of the worker then name that file. It changes no other behaviour. |
| `BRT_DB` | `./.brt/orchestrator.sqlite` | SQLite database. The default is relative to the folder the command runs in, and `npm start -w @brt/server` runs in `packages/server`, so set an absolute path in every shell that runs a server command (`enrol`, `machines`, `ui-token`, `user`, `shared-login`). The server makes the three files (`-wal` and `-shm` next to it) with mode 600 and corrects the mode when it opens them. It makes a missing folder with mode 700, leaves the mode of a folder that exists, and warns at start when another Unix user can read a file or write the folder. The runner reads this variable too, see [Sandbox](#sandbox). |
| `BRT_ALLOWED_HOSTS` | none | Comma list of extra host names (or addresses) that a browser may use to reach the server, for example a VPN name. Requests with another `Host` are refused with 403. |
| `BRT_AUTH` | `on` | `off` turns the login off. Anyone who can reach the server can then use the UI and the API. Single dev machine only. The server does not start with `off` while there is a user who is not disabled. |
| `BRT_UI_TOKEN` | made at first start | Sets the shared login token from the environment (at least 16 characters). While it is set, the stored shared token is ignored. A start with another value ends the shared logins. `shared-login off` refuses this token too. |
| `BRT_METRICS_TOKEN` | none | Lets a scraper read `/metrics` with `Authorization: Bearer <token>`. |
| `BRT_TRUST_PROXY` | off | `1`: believe the `X-Forwarded-For` and `X-Forwarded-Proto` headers. Use only behind a reverse proxy. |
| `BRT_TRUST_PROXY_FROM` | none | Comma list of IP addresses or CIDR ranges of the proxy. With it, the headers count only for connections from these addresses. A host name is refused and the server does not start. |
| `BRT_ALLOW_INSECURE_WS` | off | `1` accepts a plaintext feed or hub connection from a client that is not on loopback. Logged at start. Both compose files set it to `1`; with `deploy/docker-compose.yml` you can set `0` in `deploy/.env`. See [deploy-orchestrator.md](../guides/deploy-orchestrator.md#docker). |
| `BRT_AUTO_DELIVERY` | `shadow` | What the server does with a delivery decision. `shadow`, empty or not set: it records the decision, and every run waits for a person. **`on`: it delivers and merges without a person** a ticket run of a repo that a person switched on and bound, when every check passes; the server says so in its log at the start. **Upgrade note:** before this version `on` was the default and meant only "not stopped". If your configuration has `BRT_AUTO_DELIVERY=on`, remove it before you upgrade, unless you want automatic merges. `off` stops all automatic delivery on this server, for an operator who cannot reach the UI. The setting then reads as stopped by `BRT_AUTO_DELIVERY`, and no person can start it again from the UI or the API; remove the variable and restart to undo. Other values: the server does not start. See [rest-api.md](rest-api.md#automatic-delivery). |
| `BRT_RUNNER_TOKEN` | none | A shared token that lets **any** runner connect and enrol itself. For a single dev machine only; the server prints a warning. Enrol machines with their own token instead. |

`BRT_MCP_TOKEN` is not read by BRT: it is the name the [Claude Code guide](../guides/claude-code.md#add-it) uses for a variable that Claude Code reads on the machine of a person.

## Runner

The runner reads `~/.config/brt/runner.env`, or the file in `BRT_ENV_FILE`. The file holds the machine token, so the runner refuses to start when group or others can read it (use mode 600). Format: `KEY=value` lines and `#` comments, no shell expansion, so write absolute paths, not `~` or `$HOME`. [`deploy/runner.env.example`](../../deploy/runner.env.example) is a commented template; `deploy/install-runner.sh` writes the file from it. The [runner image](../guides/runner-image.md) reads the same variables. It does not set a token or a login; those are passed in when the container starts.

### Connection

| Variable | Default | What it does |
|---|---|---|
| `BRT_ENV_FILE` | `~/.config/brt/runner.env` if it exists | The env file to read. |
| `BRT_SERVER_URL` | `ws://127.0.0.1:7400` | The orchestrator hub. Use `wss://` for a host that is not this machine: `ws://` is refused unless the host is loopback (`127.0.0.0/8`, `::1`, `localhost`). |
| `BRT_ALLOW_INSECURE_WS` | off | `1` allows plaintext `ws://` to a host that is not loopback. The machine token and terminal-session traffic then travel in clear. Logged at start. |
| `BRT_RUNNER_TOKEN` | required | The machine token from enrolment. |
| `BRT_MACHINE_ID` | hostname | Must be the machine id the token was issued for. |
| `BRT_LABELS` | none | Comma list of labels this runner reports, added to the labels given at enrolment. |
| `BRT_CAPACITY` | `2` | Slots: how many runs may hold a slot on this machine at once. |

### Repos and workspaces

| Variable | Default | What it does |
|---|---|---|
| `BRT_WORKSPACE_ROOT` | nearest parent folder with `agent-docs/workflow.env` | The workspace folder. The runner takes its repo list from `workflow.env`, and copies `.claude/agents`, `.claude/skills`, `AGENTS.md` and `CLAUDE.md` into every run workspace. Ticket runs need it. In the [runner image](../guides/runner-image.md) it is `~/workspace` once the setup step made that folder, unless the environment or the env file name a workspace or repos. |
| `BRT_REPOS` | none | `alias=/abs/path,alias2=/abs/path2`: the repos, named directly. No kit files are copied unless `BRT_WORKSPACE_ROOT` is set too. |
| `BRT_WORKSPACE_NAME` | name of the workspace folder | How the server names this worker's workspace for [workspace runs](../guides/workspace-runs.md). |
| `BRT_STATE_DIR` | `~/.local/share/brt` | State folder. Run workspaces live in `<state>/runs`, the spool and the hook socket here too. Keep the path short: the runner refuses to start when the gate proxy's socket path would be too long. |
| `BRT_WORKSPACE_TTL_DAYS` | `7` | A run workspace is removed this many days after the last activity of its run. A run with a live session or a running gate is never removed; a stopped run is removed at once. |
| `BRT_KEPT_CHANGE_DAYS` | `90` | The file of a kept change of a [typed task](../guides/typed-task.md) is removed this many days after it was made (a whole number, 1 to 36500). `0` or `off`: no file is removed. A file keeps the date it got: a later value counts only for files without one. |
| `BRT_FETCH_TIMEOUT_MS` | `60000` | Timeout of the runner's `git fetch`. |
| `BRT_PREFLIGHT_INTERVAL_MIN` | `60` | The runner runs its [preflight](../guides/troubleshooting.md#the-fleet-page-shows-a-preflight-problem) at its start and then every this many minutes. `0` or `off`: only at the start. |
| `BRT_IDLE_DOCTOR` | `on` | The runner runs the setup and the gates of a repo once on a new clone when the repo's entry in `gates.json` is new or changed ([the gates check](../guides/gates-from-a-template.md#the-runner-checks-the-gates-by-itself)). It does this only while no run is at work, one repo at a time, and stops when a run arrives. `off` or `0`: never. |
| `BRT_WORKER_TOOLS` | none | Read when the worker image is **built**: the languages to install in it next to Node and Python, separated by spaces, from `go rust java java17 java25 php ruby c`. In `.env` next to the Compose file. See [Tools of your repos](../guides/docker.md#tools-of-your-repos). |
| `BRT_AGENTS` | `claude` | Read when the worker image is **built**: the coding agents in it, separated by spaces, from `claude grok opencode`. Claude is always in. In `.env` next to the Compose file. See [Other coding agents](../guides/coding-agents.md). |
| `BRT_GROK_BIN` | not set | The absolute path of the program of Grok Build. Without it the runner looks for `grok` in the folders of its `PATH`, then for `~/.grok/bin/grok`. See [Other coding agents](../guides/coding-agents.md). |
| `BRT_OPENCODE_BIN` | not set | The absolute path of the program of opencode. Without it the runner looks for `opencode` in the folders of its `PATH`, then for `~/.opencode/bin/opencode`. See [opencode](../guides/coding-agents.md#opencode). |
| `BRT_OPENCODE_URL` | not set | The service that opencode asks, such as `http://127.0.0.1:8080/v1`. `http` only for an address of this machine or of a private network; a public one needs `https`. It must speak the chat completions of OpenAI. Without this, the model and the prices, opencode is not ready. See [opencode](../guides/coding-agents.md#opencode). |
| `BRT_OPENCODE_MODEL` | not set | The one model that opencode gets, by its name at that service. |
| `BRT_OPENCODE_PRICES` | not set | `free`, or USD per million tokens as `input,cached,output`. The cost of a run and its limit are computed from it. |
| `BRT_OPENCODE_KEY_FILE` | not set | The full path of a file with the key of that service, mode 600, below the home folder of the worker or its state folder. It is read at each request, hidden from sessions and gates, and never sent to the orchestrator. Absent: the service wants no key. |
| `BRT_TRACKER` | none | Where the tickets of this worker are: `github` (issue numbers, through `gh`) or `jira` (ticket keys, through `twg`). Without it `TRACKER` of `agent-docs/workflow.env` counts, else GitHub. With both, they must be the same: a contradiction fails the preflight and the worker takes no ticket runs. Another value stops the runner at start. See [gitlab-jira.md](../guides/gitlab-jira.md). |
| `BRT_PREFLIGHT_TICKET` | none | A ticket that the tracker can read (`PROJ-123`, or an issue number of the first repo of `REPOS`). The preflight reads it to check the tracker login. Without it the preflight checks the `gh` login with `gh auth status`, or reads the Jira project `TICKET_KEY` once (a project that the login does not see is a warning; with the variable set, the project is not checked). |

### Sandbox

See [security.md](security.md) for what each layer confines.

| Variable | Default | What it does |
|---|---|---|
| `BRT_SANDBOX` | `require` | `require`: refuse to start unless `bwrap` and `socat` work and the gate proxy can start. `auto`: start anyway and use what works; the start log warns. `off`: no sandbox; the start log warns. |
| `BRT_SANDBOX_HOME_RW` | `.npm,.cache` | Folders under the home folder that setup and gate commands may write (tool caches). Relative, no `..`, nothing that holds credentials. |
| `BRT_SANDBOX_HOME_RO` | `.nvm,.volta,.bun,.deno,.local/share/pnpm,.local/share/fnm,.local/bin,.local/lib,.cargo,.rustup,.pyenv,.sdkman,go` | Folders under the home folder that commands may read (tool installs). Only those that exist are used. |
| `BRT_DB` | not set | Set it for a runner on the machine of the server, to the same absolute path. Sessions and gates then do not see the folder of the database. When that folder also holds something a run needs, for example a tool folder (a database directly in `~/.cache`), only the three database files are hidden, and the runner warns at start: give the database a folder of its own. A `-wal` or `-shm` file that appears while a command of a gate or of an agent session runs, for example at a start of the server, is not hidden from that command. |
| `BRT_SANDBOX_CACHE` | `run` | `run`: each run writes to its own overlay copy of the writable folders. `shared`: runs write to the worker's folders. |
| `BRT_SANDBOX_GATE_NET` | `1` | `0`: gates run without network. Setup always has it. |
| `BRT_SANDBOX_NET` | `proxy` | `proxy`: commands with the network get their own network namespace and reach only public internet addresses through the runner's gate proxy. `host`: they share the worker's network, loopback and private addresses included; the start log warns. |
| `BRT_SANDBOX_GATE_ALLOW` | none | Exceptions to the proxy's refusal: comma list of CIDRs (any port), bare addresses (any port), `host:port` or `[ipv6]:port`, and `local=host:port`. The first three are for programs that use the HTTP proxy, for example a package registry on the LAN: `10.1.2.3:8443,192.168.1.0/24`. A database driver uses no proxy: `15432=10.1.2.3:5432` offers that one target to gates and setup as `127.0.0.1:15432` (local port from 1024), see [Tests that need a database](../guides/gates-from-a-template.md#tests-that-need-a-database). Prefer an IP address: a name that leads to the worker itself, a link-local or a cloud metadata address is refused. It holds for every repo of the worker. The start log warns with the list, and the Fleet page shows it. |
| `BRT_SETUP_ENV` | none | Comma list of variable names that setup steps (not gates) also get from the runner's process environment, for example `NPM_TOKEN`. Login and runner secrets are refused. Names set only in the env file do not reach setup. |
| `BRT_DEDICATED_USER` | off | Set to `1` by the system unit of `install-runner.sh --system`. Shown as "Dedicated user" in the panel of the machine. Do not set it by hand. |

### Terminal sessions

See [terminal-sessions.md](../guides/terminal-sessions.md).

| Variable | Default | What it does |
|---|---|---|
| `BRT_HOOK_SOCKET` | `on` | The Unix socket `hooks/hook.sock` in the state folder that the command hooks post to. `off`: no socket. |
| `BRT_HOOK_PORT` | `7411` | The HTTP hook listener of older installs, on `127.0.0.1` only. `0` or `off`: no listener. |
| `BRT_HOOK_ALL` | `0` | `1`: also report sessions whose folder is not one of the runner's repos. Their prompts, tool inputs and outputs are sent in full; only the folder path is shortened. |
| `BRT_HOOK_SECRET` | none | Set in the shell that starts Claude Code, only for the HTTP hooks of older installs. |

### Merge step

No variable. Every runner of this version that runs ticket runs says the capability `merge` and runs the merge step when the orchestrator sends it (only a server with `BRT_AUTO_DELIVERY=on` does). It uses the forge login it already uses for the change request (`gh`, `glab`). There is no `BRT_ALLOW_MERGE` or other opt-in on the worker: to keep a repo from being merged automatically, leave automatic delivery off for it on the server, or switch the stop on. See [The merge step](../architecture/merge-and-revert.md).

### Set by the runner

The runner sets these for the commands it starts. Do not set them.

| Variable | Meaning |
|---|---|
| `BRT_OUT` | Output folder of a setup step or gate. A gate with `"parser": "junit"` writes `$BRT_OUT/junit.xml`. |
| `BRT_RUN_ID` | The run id, for the hooks of the runner's own sessions. |

### Other variables the runner reads

| Variable | Default | What it does |
|---|---|---|
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `1` in the two compose files of a worker, else not set | Read by Claude Code. Every value that is not empty, also `0`, switches off its telemetry, error reports and update checks. In the compose files, an empty value in `.env` switches them on. See [What goes out](security.md#what-goes-out). |
| `GH_TELEMETRY` | `0` in the two compose files of a worker, else not set | Read by `gh`. `0` switches off its telemetry. |
| `NODE_EXTRA_CA_CERTS` | none | Read by Node. A file with the certificate authority of your company, for the connection to the server and for `npm` and Node in setup steps and gates. See [A certificate of your company](../guides/runner-image.md#a-certificate-of-your-company). |

They count only in the process environment of the runner, not in `runner.env`.

The runner calls `gh`, `glab`, `twg` and `git`, and passes only some of their variables on. The rules are in [workspace-kit.md](workspace-kit.md#environment-of-setup-steps-gates-and-sessions). In short: put forge tokens (`GH_TOKEN`, `GH_ENTERPRISE_TOKEN` and the like) in the runner's process environment, not in `runner.env`, because lines in the env file do not reach `gh`.

## Docker and development

| Variable | Used by | Default | What it does |
|---|---|---|---|
| `BRT_PUBLISH` | `compose.yaml`, `deploy/docker-compose.yml`, `deploy/check-host.sh` | `127.0.0.1:7400` | Address and port the container publishes. |
| `BRT_SERVER` | web dev server (`npm run dev -w @brt/web`) | `http://127.0.0.1:7400` | Where the dev server sends `/api`. |
| `BRT_GATE_TESTS_DIR` | `scripts/gate-tests.ts` | `~/.cache/brt-gate-tests` | Where the script clones this repo to run its tests as a gate. |
| `BRT_TEMPLATE_NETWORK_TESTS`, `BRT_TEST_REQUIRE_SANDBOX` | the tests; `scripts/template-tests.sh` sets both | off | Run the template tests that download; fail instead of skip where the gate sandbox does not work. The runner reads neither. |
| `MOCK_SEED`, `MOCK_BIG`, `MOCK_FLEET` | `packages/web/dev/mock-server.ts` | off | Sample data for UI work, see [web-ui-dev.md](../development/web-ui-dev.md). |
