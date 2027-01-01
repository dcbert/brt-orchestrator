# Quick start

This sets up one orchestrator and one worker, and starts a first run. For a production setup read [deploy-orchestrator.md](deploy-orchestrator.md) and [add-a-worker.md](add-a-worker.md) next.

There are two ways. **Docker** is the main one: it needs no Node on the machine. [Node and systemd](#with-node-and-systemd) is the second one, for example for a GPU worker.

## With Docker

You need Linux with [Docker Engine](https://docs.docker.com/engine/install/), its Compose and Buildx plugins, and [`git`](https://git-scm.com/downloads/linux) (`sudo apt install git` on Debian and Ubuntu, `sudo dnf install git` on Fedora). On a Mac or on Windows, Docker Desktop is experimental: read [what was tried](docker.md#docker-desktop-on-a-mac-or-on-windows) first. The other way is to install on a Linux server and [open the page through SSH](#from-a-mac-or-another-computer). Versions, limits and everything about operating this install are in [Install with Docker](docker.md).

**1. Get the code.**

```sh
git clone https://github.com/dcbert/brt-orchestrator
cd brt-orchestrator
```

**2. Check the host.** It builds the worker image, which takes some minutes the first time. The check shows only its result; the output of the build goes to a file.

```sh
deploy/check-host.sh
```

For each missing item it prints the command that fixes it. After `sudo usermod -aG docker "$USER"`, log out and log in again (or run `newgrp docker` to go on in the same shell). On Ubuntu this is normally the AppArmor profile, which needs `sudo` once. Run the check again until it says that the host is ready.

**Fedora's own Docker package** (`sudo dnf install moby-engine docker-compose docker-buildx`, then `sudo systemctl enable --now docker`) labels containers for SELinux, and the worker then needs one more option. The check says so. Put it in `compose.override.yaml` next to `compose.yaml`, or add it to the one you have:

```yaml
services:
  worker:
    security_opt:
      - label=disable
```

Docker's own packages do not need it. [What the option opens](runner-image.md#what-the-host-must-allow).

**3. Set up the worker.** It asks for your git name and e-mail, logs in Claude Code and GitHub, and clones the repos you name. The logins stay in a volume of the worker.

```sh
docker compose run --rm --no-deps worker setup
```

The step prints a `[warn] BRT_ALLOW_INSECURE_WS=1` line twice. This is normal here: the worker reaches the server over a Docker network, without TLS (see the table in step 4).

**No GitHub login?** You can still see a whole ticket run and its evaluation page. Answer `n` to the GitHub question, name no repository and accept the sample repo of BRT. At step 6 you type the task.

**4. Start.**

```sh
docker compose up -d --build
docker compose logs orchestrator
```

The log has the access token of the web UI, printed once at the first start. The log line calls it `login token for the web UI`. Keep it now: after a change in `.env` Docker makes a new container, and this log is gone. The worker is enrolled already: there is no machine token to copy. If you lost the access token, make a new one: `docker compose exec orchestrator node packages/server/src/main.ts ui-token`. The log prints a form with `docker compose run --rm --no-deps`: both do the same, but `exec` needs the running container.

These lines in the same log are normal here:

| The log says | What it means in this install |
|---|---|
| `enrolled the local worker local-worker and wrote its token file` | The worker of this install has its machine token. At later starts the line is `the local worker local-worker is enrolled already`. |
| `listening on http://0.0.0.0:7400` | This is the address inside the container. Docker publishes the port on `127.0.0.1` of your machine only, so other machines do not reach it (see `BRT_PUBLISH` in [docker.md](docker.md)). |
| a warning about `BRT_ALLOW_INSECURE_WS` | The browser and the worker may connect without TLS, because they arrive over Docker networks. Keep the port on `127.0.0.1`. |
| `login is on. Lost the token? Make a new one with: ...` | The page asks for the access token. The line is there at every start, also when you did not lose the token. |
| `the shared login is on` | The access token above logs in without a name. To give each person an own login, see [users.md](users.md). |

**5. Open http://127.0.0.1:7400** and log in with the access token.

A number next to **Fleet** means that a machine needs a look. Open the page to see why. The worker checks itself when it starts and then every hour; BRT calls this the **preflight**: the logins, git, the repos and their gates. The **tracker** is the place where your issues are, for example GitHub. Each failed check says what to do, see [Troubleshooting](troubleshooting.md#the-fleet-page-shows-a-preflight-problem). When you skipped the GitHub login, Fleet lists the tracker as "not set up", without a warning. Prompt runs and typed tasks work; only a ticket run with an issue number warns.

**6. Start a first run.** With the sample repo, and without a GitHub login: open **New run**, keep the kind **ticket**, pick `brt-sample`, choose **Type the task** and take one of the example tasks. The run ends on the evaluation page. Approve it and download the change, see [A typed task](typed-task.md).

**A prompt run.** On the board, start a new run of kind **prompt**, pick a repo of the worker and write a prompt such as "List the TODOs in src/ and say which are stale". The Fleet page may say "No gates" for the repo. This does not matter for a prompt run: gates check the change of a ticket run.

**A first ticket run.** Pick a repo you set up, choose kind **ticket** and give an issue number. A repo without gates runs, but nothing checks the change, so add them first: see below. Read [ticket-runs.md](ticket-runs.md).

### From a Mac or another computer

You can use the page of a BRT on a Linux server from any computer with `ssh`. Install it on a Linux server as above. Then run this on your computer, and keep it running:

```sh
ssh -N -L 7400:127.0.0.1:7400 you@your-server
```

Open http://127.0.0.1:7400 and log in with the access token from the log on the server. The port of BRT stays closed to the network, and there is nothing to configure. When 7400 is taken on your computer, use `-L 7401:127.0.0.1:7400` and open http://127.0.0.1:7401. Runs go on when you close the connection. This was tried from a Linux computer, not from a Mac. For a team, see [Set up BRT for a team](team.md).

### What a run uses

A run calls Claude with the Claude Code login of the worker. You are responsible for that login: see [Which Claude login you may use](docker.md#which-claude-login-you-may-use). **A ticket run on one repo that you start on the page has a cost limit of $10 by default.** The form shows it, you can change or remove it for each run, and [Settings](ticket-runs.md#the-default-limit) changes it for all. Prompt runs and runs on a whole workspace have no default, because they cannot raise a limit after a stop. A run from an [MCP token](claude-code.md) has the limit of the token ($5 by default), and a run from a [schedule](schedules.md) the limit of the schedule. Amounts are estimates of Claude Code, not a bill.

| You want to | Where |
|---|---|
| See what a run used | The run page shows the estimate at its top; on the evaluation view, after **Show the stations**. The button **Stats** has tokens and the estimate per station, **Details** the tokens and the model. The Board shows the estimate of the runs that need you. |
| Change the cost limit | **New run** > **Options** > **Max cost in USD**, or **Remove limit** under it. A [preset](presets.md) can set one too. |
| Choose the model | **New run** > **Options** > **Model**, for example `sonnet` or `haiku`. Empty means the default of Claude Code on the worker. |
| Choose the agent | **New run** > **Agent**, for a [typed task](typed-task.md#start-the-run). The field is there when a worker has another agent than Claude. **Settings** > **Default agent** sets the one of runs that name none. |

A ticket run is several sessions: the build, the review and the fix rounds. Its limit counts all of them, see [The cost limit](ticket-runs.md#the-cost-limit).

### Gates for your repo

Gates are the commands that must pass after a change, such as your lint and your tests. In the commands below, `<repo>` is the name of the repo without the owner, in lower case: `web-shop` for `my-org/web-shop`. The setup step turns other characters than letters, digits and `-` into `-`.

**Let the worker propose them.** The setup step does it for each new repo; this is the same later. It reads the files of the repo, such as the scripts of `package.json`, tries the commands on a new clone and asks which ones to keep. It knows Node, Python, Go, Rust and Java ([details](gates-from-a-template.md)):

```sh
docker compose run --rm --no-deps worker gates-init <repo>
```

**With your own commands**, write the file yourself. Copy it out of the running worker. Before the first gates there is no file: `cat` then says `No such file or directory`, and you start with an empty `gates.json`.

```sh
docker compose exec -T worker cat /var/lib/brt/workspace/agent-docs/gates.json > gates.json
```

This is a complete file for a repo `web-shop` with two commands. Put your repo name and your commands in it. When the file has entries of other repos already, add yours next to them.

```json
{
  "web-shop": {
    "setup": [{ "cmd": "npm ci" }],
    "gates": [
      { "id": "lint", "cmd": "npm run lint" },
      { "id": "test", "cmd": "npm test" }
    ]
  }
}
```

The gates run on what is in the default branch of the repo on GitHub, so what they need (here `package.json` and `package-lock.json`) must be pushed there. For a repo that came from another address or a folder, run its setup command again after new commits. `setup` runs once in each new run folder, with the network; leave it out when there is nothing to install. Each gate has a short `id` and a command `cmd`, and passes with exit code 0. Then copy the file back and try the gates. No restart is needed:

```sh
docker compose exec -T worker sh -c 'cat > /var/lib/brt/workspace/agent-docs/gates.json' < gates.json
docker compose run --rm --no-deps worker doctor <repo>
```

The worker has Node and Python; for other languages see [Tools of your repos](docker.md#tools-of-your-repos).

## With Node and systemd

### Before you start

Needs Node 22.18 or newer; the images and the tests use Node 26.15.1. There is no build step for the server and the runner: packages export TypeScript source and Node runs it directly. Every worker machine needs `git` 2.41 or later, and [Claude Code installed and logged in](https://code.claude.com/docs/en/setup). The runner uses that login and never handles a key.

**On Ubuntu, do not take Node from `apt`.** The `nodejs` package of Ubuntu 26.04 (22.22.1) is built without TypeScript support: the server and the runner do not start with it. Take Node from [nodejs.org](https://nodejs.org/en/download). `node -p process.features.typescript` must not print `false`.

**On Ubuntu 24.04 or later, the runner also needs AppArmor commands**, which you run once with `sudo`: see [Ubuntu](add-a-worker.md#ubuntu). The installer stops until then and prints them.

Each worker also needs `git`, and `bwrap` (bubblewrap) and `socat` for the sandboxes: by default the runner refuses to start without them (see [security.md](../reference/security.md)). Ticket runs on GitHub need `gh`, installed and logged in as the runner's user.

### Steps

**1. Start the orchestrator.**

```sh
npm ci
npm run build -w @brt/web
export BRT_DB="$PWD/.brt/orchestrator.sqlite"   # one database for the server and for the commands below
npm start -w @brt/server     # http://127.0.0.1:7400
```

At its first start the server makes an access token for the web UI and prints it once in its log. Keep it: you log in with it. The default of `BRT_DB` is relative to the folder a command runs in, and `npm start` runs in `packages/server`, so set it as above in every shell that runs a server command (`enrol`, `ui-token`). The server listens on `127.0.0.1` only. For workers on other machines start it with `BRT_HOST=0.0.0.0` (or the address of your private network), and for a browser on another machine also list the name or address you type in `BRT_ALLOWED_HOSTS`.

**2. Enrol a worker.** In a second shell in the repo root, with the same `BRT_DB`. This prints the machine token once:

```sh
export BRT_DB="$PWD/.brt/orchestrator.sqlite"
node packages/server/src/main.ts enrol worker-1 --labels linux,gpu
```

A machine can also be enrolled from the Fleet page. The server keeps only a hash of the token, and a token works for one machine id only.

**3. Make the workspace on the worker.** The runner reads its repos and their gates from one folder, the *workspace*. It is the `<workspace>` in the commands below. The [workspace kit](https://github.com/dcbert/prime-directive-workflow) makes it; the kit needs `bash` 4 or newer, `git` and `jq`. Do this as the runner's user. Here the folder is `~/workspace`, with a clone of your repo in it:

```sh
git clone --branch v0.4.0 https://github.com/dcbert/prime-directive-workflow ~/prime-directive-workflow
mkdir -p ~/workspace
git clone https://github.com/my-org/web-shop ~/workspace/web-shop
cp ~/prime-directive-workflow/workflow.env.example ~/prime-directive-workflow/workflow.env
```

Edit `~/prime-directive-workflow/workflow.env`. Set the folder and your repos, one line each as `"folder|short name|owner/name"`:

```sh
WORKSPACE_ROOT="$HOME/workspace"
REPOS=(
  "web-shop|web-shop|my-org/web-shop"
)
```

The other values of the example describe a product that is not yours, and the sessions read them: change them too. Then look at what the kit writes, and let it write:

```sh
~/prime-directive-workflow/bin/install.sh            # dry run
~/prime-directive-workflow/bin/install.sh --apply
```

The kit writes `agent-docs/` and `AGENTS.md` into the workspace, and memory files for Claude Code in the home folder of this user. It asks you to fill the `AGENT:FILL` blocks of `~/workspace/AGENTS.md`: the runs read that file.

**No GitHub login?** Use the sample repo of BRT in place of your repo. In the checkout of BRT, run `node packages/runner/src/main.ts sample-repo ~/workspace` (it needs your git name and e-mail: set them with `git config --global user.name "..."` and `git config --global user.email "..."`). Use `"brt-sample|brt-sample|local/brt-sample"` as the line in `REPOS`, run the two `install.sh` commands, and then run the `sample-repo` command once more: it adds the gates of the sample. Without a GitHub login the Fleet page shows a failed tracker, `gh has no working login for github.com`, and the `doctor` command of the runner shows a failed `tracker` check too. This is normal for typed tasks: they work without it.

**4. Start the runner on the worker**, from a checkout of this repo with `npm ci` done. For `<workspace>`, type `~/workspace`:

```sh
deploy/install-runner.sh --server wss://<orchestrator> --token - --machine-id worker-1 --workspace-root <workspace>            # dry run
deploy/install-runner.sh --server wss://<orchestrator> --token - --machine-id worker-1 --workspace-root <workspace> --apply --start
```

`<orchestrator>` is the name of the [TLS proxy](deploy-orchestrator.md#tls) in front of the server. On the machine of the server itself, use `ws://127.0.0.1:7400`.

`--token -` reads the token from stdin, so it stays out of the shell history and the process list: paste the token, then press Enter (the dry run waits for it too). The script writes `~/.config/brt/runner.env` (mode 600) and a systemd user unit. The install folder, the node path and your `PATH` are escaped for systemd (`%` becomes `%%`, and the node path and the `PATH` value are quoted, with `\` and `"` escaped in `PATH`), so a space or a `%` in them is safe. A line break in one of them stops the script, and so does a quote, a backslash or an apostrophe in the node path, which systemd cannot take in an executable path. The runner refuses `ws://` unless the host is loopback (`127.0.0.0/8`, `::1`, `localhost`); use `wss://` as above. After "New token" in the Fleet page, run the installer again with `--replace-token`; without it an existing env file keeps its token. Without systemd: `BRT_ENV_FILE=<file> npm start -w @brt/runner`.

**5. Open http://127.0.0.1:7400** and log in with the access token. The page follows the light or dark theme of your system; **Settings > Theme** keeps another choice for this browser.

**6. Start a first run.** On the board, start a new run of kind **prompt**, pick a repo of the worker and write a prompt such as "List the TODOs in src/ and say which are stale". The run is queued, placed on the worker, and its transcript, agent graph and scene fill live. A prompt run has no gates and no evaluation.

For a ticket run with gates, a review and one evaluation, see [ticket-runs.md](ticket-runs.md), and [Gates for your repo](#gates-for-your-repo) for the file of the gates.

### Try it on one machine

For a quick test on one machine, start the server and the runner with the same `BRT_RUNNER_TOKEN`. That shared token lets any runner enrol itself, so the server prints a warning; do not use it on a network.

```sh
export BRT_DB="$PWD/.brt/orchestrator.sqlite"
export BRT_RUNNER_TOKEN="$(openssl rand -hex 24)"
npm start -w @brt/server &
BRT_WORKSPACE_ROOT=<workspace> npm start -w @brt/runner
```

The runner then uses its host name as machine id and the default `ws://127.0.0.1:7400`.
