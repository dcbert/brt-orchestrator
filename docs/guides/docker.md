# Install with Docker

Docker is the main way to install BRT. One compose file, [`compose.yaml`](../../compose.yaml), starts the orchestrator and one worker on the same machine. The [quick start](quick-start.md) has the steps to a first run. This page says what the install holds and how to operate it.

No image is published yet: Docker builds both images from your checkout.

## What you need

| Need | Detail |
|---|---|
| Linux | amd64. `compose.yaml` was tested on Arch Linux with Docker Engine 29.10 and Compose 5.8. On 30 December 2026 a person installed a release candidate of 0.1.0 on a clean Ubuntu 26.04 virtual machine, logged in to Claude for real, and took a typed task from the plan to the approval; a real GitHub login with a pull request was not tested there. On Fedora 44 it was tested only up to a first prompt run, with a scripted model in place of Claude. The sandbox of the worker image alone was also tested on Ubuntu 26.04 and on a host without AppArmor, see [runner-image.md](runner-image.md#what-the-host-must-allow). arm64 was tried only on a Mac, see [below](#docker-desktop-on-a-mac-or-on-windows). |
| [Docker Engine](https://docs.docker.com/engine/install/) 24.0 or later, Compose 2.20 or later, Buildx | These are the oldest versions that the host check accepts. Older versions than the tested ones above were not tried. |
| [`git`](https://git-scm.com/downloads/linux) | To get the code. Node is not needed. |
| Disk | About 5 GB for the images and the build cache, plus your repos and run folders. |

Rootless Docker was not tested. With SELinux in enforcing mode, Docker's own packages on Fedora 44 work as they are. Fedora's package `moby-engine` labels containers: the worker then needs `label=disable`, see [quick start](quick-start.md#with-docker) and [runner-image.md](runner-image.md#what-the-host-must-allow).

### Docker Desktop on a Mac or on Windows

This is experimental. It was tried once on each system, on 31 December 2026, with a typed task on the sample repo:

| System | What was tried |
|---|---|
| Mac with Apple Silicon (arm64), macOS 27.3, Docker Desktop 4.56 | Works: the build of both images, both sandboxes, and the task from the plan to the approval and the download of the change |
| Windows 11 (amd64), Docker Desktop 4.103 with WSL 2, code in a Windows folder | Works: the host check in Git Bash, the build of both images, both sandboxes, and the task from the plan to the approval and the download of the change. The commands on the page that copy the sample repo out of the worker fail: use [these commands](typed-task.md#the-sample-repo-on-windows) |
| Windows 11 (amd64), Docker Engine inside Ubuntu 26.04 on WSL 2, without Docker Desktop | Works: the host check, the build, both sandboxes, and the task up to the evaluation page. The page opens in the browser of Windows |

Not tried: issues and pull requests on GitHub, repos other than the sample, Macs with Intel, and Docker Desktop with Hyper-V. A worker directly on macOS or Windows, without Docker, does not work: its sandbox needs Linux.

On Windows, run `deploy/check-host.sh` in Git Bash, which comes with [Git for Windows](https://git-scm.com/downloads/win). The `docker compose` commands work in PowerShell too. The code must have the line endings of Linux. The repo sets this since 31 December 2026. If the build says `./download.sh: not found`, your copy is older: clone it again.

## The host check

```sh
deploy/check-host.sh
```

It names what is missing and prints the command that fixes it: Docker, Compose or Buildx too old, a taken port, user namespaces that are off, and the three options of the sandbox. To test the sandbox it builds the worker image and starts it once. The first build takes some minutes; the check then says once a minute that it is still working. The output of the build goes to a file, which the check names. It changes nothing else on the host.

On a host with AppArmor, such as Ubuntu, the profile of the worker must be loaded once, as root. These two commands also keep it after a restart of the host:

```sh
sudo install -m 644 deploy/brt-runner.apparmor /etc/apparmor.d/brt-runner
sudo apparmor_parser -r -W /etc/apparmor.d/brt-runner
```

The sandbox is required. Do not answer a failed check with `--privileged`, `BRT_SANDBOX=off` or a mounted Docker socket.

## Logins and repos of the worker

```sh
docker compose run --rm --no-deps worker setup
```

The setup step asks for:

1. the name and e-mail of git, for the commits of a delivery;
2. the Claude Code login. It prints a link; open it in a browser and paste the code back. When a login is there already, the step says where it found it. It makes no request with it, so a login that is not valid shows at the first run. **You are responsible for the login you use:** [read this first](#which-claude-login-you-may-use);
3. the Grok Build login and the key of opencode, each only when you [added this agent](coding-agents.md) to the worker. You can answer no;
4. the GitHub login, with `gh auth login`. You can answer no: prompt runs and [typed tasks](typed-task.md) work without it. The Fleet page then lists the tracker as "not set up", which is no problem, the New run page starts with **Type the task**, and only a run with an issue number warns. To limit what the worker can reach, see [A fine-grained token](#a-fine-grained-token);
5. the repos: `owner/name` for GitHub, or [an address or a folder](#a-repo-that-is-not-on-github). It clones them into the volume of the worker and installs the [workspace kit](https://github.com/dcbert/prime-directive-workflow) there, which ticket runs need. For each new repo it then [proposes gates](gates-from-a-template.md#let-the-worker-propose-them), tries them and asks which ones to keep.

### Which Claude login you may use

> **Warning:** you choose the login that your worker uses, and you are responsible for it. BRT is an independent project. It does not decide which login or plan Anthropic allows for your use, and it takes no responsibility for that.

- Read Anthropic's current rules before you start: [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance). For products that use the Agent SDK, as BRT does, that page names an API key or a supported cloud provider.
- All runs of a worker use the login of that worker, also the runs that other people start. Before you share an install, check that your agreement with Anthropic allows this.
- BRT does not check your plan or your agreement. If you are not sure, ask Anthropic.

### A repo that is not on GitHub

A repo of another git host, or a folder of your computer, takes [typed tasks](typed-task.md) and prompt runs. You take the change of a typed task home as a file. Issues, pull requests and pushes do not work for it.

| Your repo | Command |
|---|---|
| Public, on any git host | `docker compose run --rm --no-deps worker setup https://host.example/group/repo` |
| Private, or only on your computer | `docker compose run --rm --no-deps -v "$HOME/churn-model:/import$HOME/churn-model:ro" worker setup "/import$HOME/churn-model"` |

The second command shows one folder to the setup step, read-only and only while the step runs. When you type the path of the folder into the step, it prints this command for you.

- **Only commits come along**, from `main`, else `master`, else the branch that is checked out. Files that you did not commit, other branches and hooks do not. The worker never writes into your folder.
- **New commits**: run the same command again. A typed task starts from the copy of the worker.
- **One name, one folder.** The last part of the path is the name of the repo. A second folder with the same name is refused. When you moved the folder, the step prints the command that tells the worker the new place.
- The name of the default branch may have letters, digits and `. _ / -` only.
- **No login.** BRT asks for no login of another host and stores none. An address with a password or a token in it is refused. An `https` address is not followed to `http`.
- Only `https`, `http` and `ssh` addresses are taken. The worker image has no `ssh`, so there use `https` or a folder.
- The files of the folder must be readable for other users. A linked worktree does not work: give the main checkout.

### A fine-grained token

Choose "Paste an authentication token" and give a [fine-grained token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) for only the repos of the worker, with these repository permissions:

| Permission | Level |
|---|---|
| Contents | Read and write |
| Pull requests | Read and write |
| Issues | Read and write |
| Commit statuses | Read-only |
| Actions | Read-only |
| Metadata | Read-only (GitHub adds it) |

Measured with a real fine-grained token: reading the issue, cloning, pushing and opening the pull request work. **Such a token cannot read checks**: [GitHub has no permission for it](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#fine-grained-personal-access-tokens-limitations). The pages then show open, merged or closed with "checks not known", and BRT never merges a pull request automatically. The Fleet page says so as the preflight warning "PR checks", before the first run. If you need checks, use the browser login of `gh`, which reaches every repo of your account, or a classic token with the scope `repo`.

The rest of GitHub's limits comes from its docs and was not tried: one token reaches the repos of one owner only, and not repos where you are only an outside collaborator. A push that changes `.github/workflows` needs the permission Workflows too; leave it out and a run cannot change your CI.

### The workspace kit

The workspace kit runs outside the sandbox, so the setup step takes one fixed commit of it (version v0.4.0), fetched anew into `~/prime-directive-workflow`. A repo whose name starts with a dot, or would take the folder `agent-docs`, is not added: the kit uses that folder.

The logins and the clones stay in the volume `brt_worker-home`, readable by root on the host (and see [security.md](../reference/security.md#layers) on user ids). Nothing of it goes to the orchestrator, into an image or into a compose file. `gh` stores its token as plain text in that volume, as on a machine without a keyring.

**In a script, without a terminal,** the step starts no login, and a question without an answer counts as no. Name the repos in the command. It ends with exit code 1 and the list of what is missing, for example the Claude Code login.

Run the step again to add a repo (`... worker setup owner/name`) or to log in again. It keeps what is there. When the worker is running, restart it so that it reads the change: `docker compose restart worker`.

The step keeps a GitHub login that is there. To replace it, for example a fine-grained token by a browser login, run `docker compose run --rm --no-deps --entrypoint gh worker auth login`, then restart the worker.

The setup step logs in to GitHub only. For Jira tickets you add `twg`, its login and one setting yourself: see [A Jira worker in Docker](gitlab-jira.md#a-jira-worker-in-docker). Tickets and merge requests on GitLab are [not ready](gitlab-jira.md).

## Try it without a GitHub login

Skip the GitHub login and run `docker compose run --rm --no-deps worker setup sample`. It adds the sample repo `brt-sample`, for a ticket run with a [typed task](typed-task.md).

## Commands of the worker

Use `docker compose run --rm --no-deps worker <command>` for the commands of the runner. `docker compose exec` does not set the workspace folder.

| Command | What it does |
|---|---|
| `doctor` | The preflight: logins, git, repos, gates. |
| `doctor <repo>` | Runs the setup and the gates of one repo in the gate sandbox. |
| `gates-init <repo> <template>` | Adds gates for a repo from a [template](gates-from-a-template.md), then tests them. |

To read or replace `gates.json` with your own editor:

```sh
docker compose exec -T worker cat /var/lib/brt/workspace/agent-docs/gates.json > gates.json
docker compose exec -T worker sh -c 'cat > /var/lib/brt/workspace/agent-docs/gates.json' < gates.json
```

## Tools of your repos

Gates and setup steps run in the worker container. It has Node 26 with npm, Python 3.11 with `venv` and `pip`, git, `gh`, `jq` and `curl`. A repo with one of these languages needs nothing more. When a repo needs another one, the setup step says so. Name the languages in `.env`, next to `compose.yaml`, and build the worker again:

```sh
printf '\n%s\n' 'BRT_WORKER_TOOLS="go"' >> .env
docker compose up -d --build
```

Give several names in one line: `BRT_WORKER_TOOLS="go php"`. When the line is there already, change it. The names are kept at every upgrade. Before the first start, use `docker compose build worker` in place of the second command.

| Name | What it installs | Adds to the image, which has 1.28 GB without it | Tried with a small project |
|---|---|---|---|
| `php` | PHP 8.2 with common extensions, Composer | about 0.1 GB | yes, PHPUnit |
| `go` | Go 1.27 | about 0.4 GB | yes, `go test` |
| `ruby` | Ruby 3.1, Bundler and a C compiler | about 0.5 GB | yes, `rake test` |
| `c` | GCC, Make, CMake, Ninja | about 0.5 GB | yes, CTest |
| `java`, `java17` or `java25` | JDK 21, 17 or 25, and Maven 3.9 | about 0.6 GB | `java` only: a Maven build in the container, not in the gate sandbox |
| `rust` | Rust 1.101 with Cargo, rustfmt, Clippy, and a C compiler | about 1.1 GB | yes, `cargo test` |

Measured on amd64. The image is built on your machine: BRT offers none to download. For another version or another tool, such as .NET, `pnpm` or a newer Python, build your own image: [Language stacks](runner-image.md#language-stacks).

## Other coding agents

The worker has Claude. `BRT_AGENTS="claude grok"` in `.env` adds Grok Build, and `opencode` in the list adds opencode. Both are experimental and do typed tasks only: [Other coding agents](coding-agents.md).

## How the worker is enrolled

Nobody copies a machine token. The pages and the logs call this machine `local-worker`. Each time the `orchestrator` container starts, it first runs [`enrol-local`](../reference/cli.md#orchestrator-packagesserversrcmaints):

- At the first start it enrols the machine `local-worker` and writes its token to the volume `brt_worker-enrol`. It never prints the token.
- At a later start, also after `docker compose down`, it changes nothing.
- When you removed the machine on the Fleet page, it stays removed. When you made a new token for it there, the old file is left as it is. The log of the orchestrator says so.

The token file is readable by every process of the two containers that mount the volume, and by root on the host ([security.md](../reference/security.md#layers)). In the worker it is under `/run/secrets`, which the sandboxes of a run hide, and the file tools of a session read only inside the run folder.

To enrol the worker again, or to give it a new token:

```sh
docker compose exec orchestrator node packages/server/src/main.ts enrol-local local-worker /enrol/brt-runner.env --again
docker compose restart worker
```

The two containers talk over a private Docker network without TLS. Both logs warn about that. For a worker on another machine use TLS, see [More workers](#more-workers).

## The user of the server

The server runs as user id 61000, not as root and not as a user of your machine. Before each start, the service `volume-owner` gives the volumes of the server, `/data` and `/enrol`, to this user. It changes only files that have another owner, then it ends, so `docker compose ps -a` shows it as `Exited (0)`.

### A folder or volume of your own

`volume-owner` changes only what is mounted **for it**. When your `compose.override.yaml`, or your changed compose file, mounts a folder or another volume at `/data` or `/enrol` for `orchestrator`, mount the same source for `volume-owner` too. Without it the server does not start, and its log says that it may not read and write the database. No data is lost. For a folder `./brt-data`:

```yaml
services:
  orchestrator:
    volumes:
      - ./brt-data:/data
  volume-owner:
    volumes:
      - ./brt-data:/data
```

Then run `docker compose up -d --build --force-recreate`. Without `--force-recreate`, Compose can report the server that was failing as unhealthy and not start the worker. The folder gets the owner 61000, so you need no `chown` by hand, and your own user can then not read the files in it. A folder at `/enrol` must also be what `worker` mounts at `/run/secrets`.

With SELinux in enforcing mode and Docker that labels containers (Fedora's `moby-engine`), add `:z` to these mounts, for example `./brt-data:/data:z`. Do not use `:Z`: the folder gets a label of one container, `volume-owner` changes it at the next `docker compose up -d`, and the running server then cannot use its files until `docker compose restart`.

### The volume-owner step failed

The server does not start then, and nothing is lost. Read the reason:

```sh
docker compose logs volume-owner
```

`Permission denied` for a folder of the host on SELinux, as in `chown: changing ownership of '/data': Permission denied`, means that the mount has no label: see [A folder or volume of your own](#a-folder-or-volume-of-your-own). `Operation not permitted` or `Read-only file system` means that Docker may not change the owner where the volume is, for example on a network share, or that your `compose.override.yaml` changes the capabilities or mounts of this service. Fix that and run `docker compose up -d` again.

## Port and address

The web UI is on `http://127.0.0.1:7400`, only for this machine. For another port, or for a VPN address, put it in a file `.env` next to `compose.yaml`:

```sh
BRT_PUBLISH=127.0.0.1:7401
```

### Behind a TLS proxy or a VPN

The server speaks plain HTTP. For one person, an [SSH tunnel](quick-start.md#from-a-mac-or-another-computer) is enough, with nothing to configure. Otherwise, keep the port on `127.0.0.1` and put a TLS proxy on this machine in front of it: Caddy, nginx, or `tailscale serve`.

Keep `BRT_ALLOW_INSECURE_WS` in `compose.yaml`. [deploy-orchestrator.md](deploy-orchestrator.md#tls) says to set it to `0`, but not for this file: the local worker connects over the Docker network without TLS. Without the line the server answers it with HTTP 403. The log of the worker then speaks of the token, but the reason is in the log of the orchestrator.

For a server and workers on several machines, with a login for each person, follow [Set up BRT for a team](team.md).

Tell the server about the proxy, in `.env` next to `compose.yaml`:

```sh
BRT_ALLOWED_HOSTS=brt.example.com
BRT_TRUST_PROXY=1
BRT_TRUST_PROXY_FROM=172.18.0.1
```

- `BRT_ALLOWED_HOSTS` is the name that you type in the browser. The proxy must send it as `Host`. Caddy does this; for nginx set `proxy_set_header Host $host;`.
- `BRT_TRUST_PROXY=1` lets the server read `X-Forwarded-For` and `X-Forwarded-Proto` of the proxy. The proxy must set both.
- `BRT_TRUST_PROXY_FROM` is the address that the proxy has, seen from the container. For a proxy on this machine it is the gateway of the Docker network, which this command prints:

  ```sh
  docker network inspect brt_default --format '{{(index .IPAM.Config 0).Gateway}}'
  ```

  It can change after `docker compose down`. Without this line every client of the port can send the two headers, also the worker.

Then run `docker compose up -d`, and open `https://brt.example.com`.

What the server still accepts without TLS in this setup: everything that can reach port 7400 inside this machine. That is the programs on this machine, through `127.0.0.1` or the address of the container, and the containers on the network `brt_default`, such as the worker. A login or a machine token is still needed. Other machines cannot reach the port, with one exception: with a Docker Engine older than 28.0, machines on the same network segment can reach a port that is published on `127.0.0.1`. Use 28.0 or later there.

Do not publish the port on a VPN or network address when you can use a proxy. With `BRT_PUBLISH` on such an address the server takes plain connections from everyone who reaches it, and the login cookie is not marked as secure. A worker on another machine needs `wss://`, so it needs the proxy too.

## More workers

A worker on another machine uses [`deploy/docker-compose.runner.yml`](../../deploy/docker-compose.runner.yml), with a token from the Fleet page and a TLS address of the orchestrator: [runner-image.md](runner-image.md#start-a-worker). A worker without Docker, for example one with a GPU, uses [Node and systemd](add-a-worker.md).

## Upgrade

A restart of the worker ends its sessions. Wait until no run is working. A prompt run that is still open is discarded; a ticket run whose session ends needs attention and can go on.

```sh
deploy/database.sh backup "brt-backup-$(date +%F-%H%M).tar" &&
  git pull &&
  docker compose up -d --build
```

**Reload the pages that were open.** A browser tab keeps the old page until you reload it. When the connection comes back, the tab shows "BRT changed. This page is from another version than the server." with the button **Reload**. It never reloads by itself, and it asks first when you typed something that a reload could lose. A tab of a version older than this message cannot show it: after the first upgrade to a version with it, reload each open tab yourself.

**Make the backup first.** Without it there is no way back when a new version changes the database. [What is new](../whats-new.md) says what changed. If the first line says that there is no such file, or that the image is older than the script, see [Back up the database](#back-up-the-database).

The first start of a version with the service `volume-owner` gives the database and the token file to the [user of the server](#the-user-of-the-server), which takes a moment. **With a folder or volume of your own at `/data`, first read [A folder or volume of your own](#a-folder-or-volume-of-your-own):** you have to add one mount.

Between `git pull` and `docker compose up -d --build`, `deploy/database.sh backup` still works: the old server is started again as it was. After a restore in this state, start with `docker compose up -d --build`, not without `--build`: the old image cannot run the new compose file.

The orchestrator starts before the worker, which is the right order. The volumes keep the database, the logins and the repos. With your own worker image, build the base image first: `docker build -f deploy/Dockerfile.runner -t brt-runner:local .`. Read [upgrading.md](upgrading.md) for what changed.

**An install with `deploy/docker-compose.yml` (orchestrator only).** It keeps working. `compose.yaml` has the same project name and database volume, so it can take over your database and add the local worker. It does not read your changes in the other file or in `deploy/.env`, so move them first:

1. Copy the lines of `deploy/.env` into `.env` next to `compose.yaml`.
2. Put what you changed in `deploy/docker-compose.yml`, for example `BRT_UI_TOKEN`, `BRT_METRICS_TOKEN` or more ports, into `compose.override.yaml` next to `compose.yaml`. Keep `BRT_ALLOW_INSECURE_WS`, also if you removed it there: see [Behind a TLS proxy or a VPN](#behind-a-tls-proxy-or-a-vpn).
3. Compare the result with `docker compose config`, then run `docker compose up -d --build` from the repository root.

### Go back to an older version

A version without the service `volume-owner` in `compose.yaml` runs the server as user id 1000, which cannot open the files of user id 61000. Give them back **before** you check out the old version:

```sh
docker compose down
docker compose run --rm --no-deps volume-owner 1000
git checkout <old version>
docker compose up -d --build
```

When you checked out the old version already, run `docker compose down --remove-orphans`, then this in place of the second command, then start it:

```sh
docker compose run --rm --no-deps --user 0 --entrypoint chown orchestrator -R 1000:1000 /data /enrol
```

For an install with `deploy/docker-compose.yml`, add `-f deploy/docker-compose.yml` after `docker compose` in these commands, and leave out `/enrol`. Read [Going back to an older server](upgrading.md#going-back-to-an-older-server) too.

## Back up the database

The database holds every run and the hashes of the logins. Keep the copy private. From the repository root:

```sh
deploy/database.sh backup brt-backup.tar
```

The script stops the orchestrator, copies the database, checks that the copy can be read, and starts the orchestrator again. The file gets its name only when all of this worked, so a failed backup does not harm the one from before.

The script needs an orchestrator image that has its part of the script. After `git pull` on an older install, run `docker compose build orchestrator` first; the script says so when the image is too old.

**The volume of the worker is not in this copy.** It holds the logins and the repos, which you can make again with the setup step, the run folders with work that was not delivered yet, and your gates. Keep a copy of the gates too:

```sh
docker compose exec -T worker cat /var/lib/brt/workspace/agent-docs/gates.json > gates.json
```

## Restore the database

This replaces the database in the volume `brt_orchestrator-data`. On a new machine, install first, as above.

**1. Put the copy in place.**

```sh
deploy/database.sh restore brt-backup.tar
```

The script stops the containers. It unpacks the copy beside the database, checks it, and runs `after-restore` on it, which ends every login and stops automatic delivery. A copy that is cut, empty or damaged is refused. Only then does it put the new database in place, as the last step, and keeps the one from before in a folder `before-restore-...` in the volume. It does not start the server. Go on only when it did not report an error.

You can stop the script with Ctrl+C. It removes its containers and then says whether the database was replaced. If the script was killed in another way (`kill -9`, a lost connection), run the restore again before you start the server.

**2. Give the local worker a new token.** The token in its volume can be from another time than the database, or from another machine. Skip this if you removed the machine `local-worker`.

```sh
docker compose run --rm --no-deps orchestrator node packages/server/src/main.ts enrol-local local-worker /enrol/brt-runner.env --again
```

**3. Do again what the copy does not know.** Read what step 1 printed and [After a restore from a backup](upgrading.md#after-a-restore-from-a-backup). Run the commands for what was replaced or disabled since the copy, each after `docker compose run --rm --no-deps orchestrator node packages/server/src/main.ts`:

| Command | When |
|---|---|
| `ui-token` | the shared token was replaced |
| `shared-login off` | the shared login was turned off |
| `user token <id>` | a user got a new token |
| `user disable <id>` | a user was disabled |
| `machine-token <id>` | a machine got a new token |
| `machine-disable <id>` | a machine was disabled |

A token of the web UI from the time of the copy works again until you replace it.

**4. Start.**

```sh
docker compose up -d --build
```

**5. When the volume of the worker is gone too** (a new machine, or after `docker compose down -v`), the log of the worker says `the runner has no repo`. Set the worker up again, put your copy of the gates back, and restart it:

```sh
docker compose run --rm --no-deps worker setup
docker compose exec -T worker sh -c 'cat > /var/lib/brt/workspace/agent-docs/gates.json' < gates.json
docker compose restart worker
```

Runs that were not delivered cannot go on then: their files were in that volume.

The database from before stays in the volume. When you do not need it any more, delete it: `docker compose exec orchestrator sh -c 'rm -r /data/before-restore-*'`.

## Remove

Log the worker out at GitHub first if its token must not stay valid: `docker compose run --rm --no-deps --entrypoint gh worker auth logout`, and revoke the token in your GitHub settings.

```sh
docker compose down        # stops and removes the containers. The database, logins and repos stay
docker compose down -v     # also deletes the database, the logins of the worker, its repos and run folders
docker image rm brt-orchestrator:local brt-runner:local
```

**This stays on the disk after it.** Remove what you do not need:

| What | Size | Command |
|---|---|---|
| The build cache of the two images | about 3.5 GB | `docker buildx prune --filter 'description~=brt-'` |
| The Node images that BRT is built on, in the build cache | about 0.7 GB | `docker buildx prune --filter 'description~=node:26.15.1-'` Another project with the same Node image downloads it again |
| An image of your own, such as `brt-worker:local` | its own layers | `docker image rm brt-worker:local` |
| The AppArmor profile, if you loaded it | small | `sudo apparmor_parser -R /etc/apparmor.d/brt-runner && sudo rm /etc/apparmor.d/brt-runner` |
| The compiled copy of that profile | small | `sudo find /var/cache/apparmor -name brt-runner -type f -delete` |
| The folder of the clone, with `.env`, `compose.override.yaml` and backups that you made there | | Delete the folder when you do not need the backups any more |

The first two commands remove only entries with these words in their description. They do not touch the cache of other projects. `docker system prune` and `docker builder prune` without a filter do. An image that was built before 28 December 2026 has no such words in its cache: build it once more before you remove it, or find the entries with `docker buildx du --verbose`.

The sizes are of a build on 28 December 2026.
