# Runner image

One container image for a worker. To run it next to the orchestrator on one machine, take [Install with Docker](docker.md); this page is about the image and about workers on other machines. It carries the runner, bubblewrap and socat, and it runs the same preflight as a machine install. It is a seatbelt, not a kitchen: the same sandbox and the same checks on every machine, and no language stack.

Build it from the repository root:

```sh
docker build -f deploy/Dockerfile.runner -t brt-runner:local .
```

## What is in the image

The build downloads git, bubblewrap and `gh` (and Grok Build and opencode, when you name them) and checks each one against a fixed checksum. It tries three times, and git has a second address. When it still fails, the last line starts with `DOWNLOAD FAILED` and names the hosts.

| Piece | Version |
|---|---|
| Node | 26.15.1 (`node:26.15.1-bookworm-slim`, Debian 12, digest pinned) |
| git | 2.47.3, built from the pinned tarball. Debian 12's package is 2.39, and the runner needs 2.41 or later: it uses `check-attr --source` and `--attr-source` to capture a diff. |
| socat, curl | Debian 12's current packages (measured: socat 1.7, curl 7.88). The patch level is whatever bookworm serves that day; it is not pinned. |
| Python | Debian 12's Python 3.11 with `venv` and `pip`. `python` and `python3` are the same. For gates and setup steps |
| gh, jq | `gh` 2.108.0 from its release tarball, checked by sha256; Debian 12's `jq`. For the setup step, ticket runs on GitHub and the workspace kit |
| bubblewrap | 0.13.1, built from the release tarball, checked by sha256, not setuid |

bubblewrap 0.13.1 is the one with `--overlay-src`. Debian 12 and Ubuntu 24.04 ship 0.8 or 0.9, which do not have it, so the image does not use the distro package.

The image also has the runner and the npm packages it needs, including the Claude Agent SDK. That SDK brings its own Claude Code binary (about 292 MB). It is how the runner starts a session. It is not a compiler, and the `claude` command is not on `PATH`.

The process user is `brt`, uid 10001, home `/var/lib/brt`. Do not run the container as root. As root, bubblewrap does not open a user namespace, and the sandboxed command keeps the capabilities of the container.

`docker image ls` shows 1.28 GB for the image, of which 360 MB are the compressed layers (measured on amd64). Python is about 0.1 GB of it; most of the rest is Node and the SDK binary.

## What the image does not do

- It has Node and Python, and no other language unless you name it at the build ([Language stacks](#language-stacks)): no Go, Rust, JDK, C compiler, or the rest. A Python package without a ready-made wheel can need the C compiler.
- It has no coding agent other than Claude. `BRT_AGENTS` adds Grok Build or opencode when you build the image yourself ([Other agents](#other-agents)). A published image never has it: BRT does not pass on the program of another company.
- It does not contain `glab` or `twg`. A worker that reads Jira tickets needs `twg` in an image built `FROM` this one, and `BRT_TRACKER=jira`; see [A Jira worker in Docker](gitlab-jira.md#a-jira-worker-in-docker). Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab.
- It does not contain a git identity, a forge login, a tracker login, a Claude login, or a machine token. Those are passed in when the container starts.
- It does not enrol a machine, and it does not push or merge. Delivery is still the runner's (and, before it, the push of the run branch that a person asked for), after a human approval, or after a decision with the result automatic when automatic delivery is on for the repo (off by default; see [Automatic delivery](../architecture/automatic-delivery.md)).
- It does not turn the sandbox on by itself if the host blocks user namespaces. The runner then refuses to start and the log says why. The host options below are part of starting it.
- It does not set `BRT_DEDICATED_USER`. That flag is the systemd system user. The Fleet page will not say "Dedicated user" for this container. The container is the boundary.

## Start a worker

From the repository root, with `BRT_ENV_FILE` an absolute path of an env file that is not in the image (copy [`deploy/runner.env.example`](../../deploy/runner.env.example) and fill in the token):

On a host that has AppArmor, load the profile once before the first start:

```sh
sudo install -m 644 deploy/brt-runner.apparmor /etc/apparmor.d/brt-runner
sudo apparmor_parser -r -W /etc/apparmor.d/brt-runner
```

The first command keeps the profile after a restart of the host.

The logins, the git identity and the repos can be made in the volume of the worker with the setup step, in place of the variables and mounts below: `BRT_ENV_FILE=/absolute/path/runner.env docker compose -f deploy/docker-compose.runner.yml run --rm runner setup`, then start the worker.

The env file is owned by uid 10001 and mode 600. A mode 600 file owned by your own user is not readable by `brt`.

```sh
install -o 10001 -g 10001 -m 600 deploy/runner.env.example "$BRT_ENV_FILE"
# edit the token into that file, still as uid 10001

docker run -d --name brt-runner \
  --security-opt seccomp=./deploy/runner.seccomp.json \
  --security-opt systempaths=unconfined \
  --security-opt apparmor=brt-runner \
  -v brt-runner-home:/var/lib/brt \
  -v "$BRT_ENV_FILE":/var/lib/brt/.config/brt/runner.env:ro \
  -e GIT_AUTHOR_NAME -e GIT_AUTHOR_EMAIL \
  -e GIT_COMMITTER_NAME -e GIT_COMMITTER_EMAIL \
  -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 -e GH_TELEMETRY=0 \
  -v "$BRT_WORKSPACE_ROOT":/workspace \
  -e BRT_WORKSPACE_ROOT=/workspace \
  brt-runner:local
```

Leave off the workspace two lines for a worker that only takes prompt runs. `GH_TOKEN` (or `GITHUB_TOKEN`) goes on the same command with `-e` when this worker uses GitHub. The variables must already be in your shell; `-e NAME` copies them in and does not write them into the image.

The same container with Compose, from the repository root. `doctor` needs `BRT_ENV_FILE` too: Compose reads the file before it starts the container, and the mount is on the service.

```sh
BRT_ENV_FILE=/absolute/path/runner.env docker compose -f deploy/docker-compose.runner.yml up --build -d
BRT_ENV_FILE=/absolute/path/runner.env docker compose -f deploy/docker-compose.runner.yml run --rm runner doctor
```

Messages and pages name commands that start with `node packages/runner/src/main.ts` for this worker. Run them in its container: replace that start with `BRT_ENV_FILE=/absolute/path/runner.env docker compose -f deploy/docker-compose.runner.yml run --rm runner`, as for `doctor` above. This file sets `BRT_COMPOSE: runner`: only the commands that [take a change home](typed-task.md#approve-and-keep) then name this file. It does not set `1`, because the commands of `compose.yaml` name another file and service.

`deploy/docker-compose.runner.yml` has the security options, the home volume and the env file mount. Add the workspace and the identity variables there when you need them:

```yaml
environment:
  GIT_AUTHOR_NAME: ${GIT_AUTHOR_NAME}
  GIT_AUTHOR_EMAIL: ${GIT_AUTHOR_EMAIL}
  GIT_COMMITTER_NAME: ${GIT_COMMITTER_NAME}
  GIT_COMMITTER_EMAIL: ${GIT_COMMITTER_EMAIL}
  GH_TOKEN: ${GH_TOKEN}
  BRT_WORKSPACE_ROOT: /workspace
volumes:
  - runner-home:/var/lib/brt
  - /absolute/path/workspace:/workspace
```

Do not set a git variable to an empty string. An empty `GIT_COMMITTER_EMAIL` is not an identity.

The workspace clones must be owned by uid 10001. Git 2.39 refuses a checkout owned by another user (`safe.directory`) even when the mode is world-writable. Give the worker its own clones, not your personal checkout.

Logs: `docker logs -f brt-runner`, or `docker compose -f deploy/docker-compose.runner.yml logs -f runner`.

## Preflight

`doctor` is the preflight the runner runs at start. It needs no token and no server. Exit code 1 when a check failed.

```sh
docker run --rm \
  --security-opt seccomp=./deploy/runner.seccomp.json \
  --security-opt systempaths=unconfined \
  --security-opt apparmor=brt-runner \
  brt-runner:local doctor
```

With no git identity, no Claude Code login and no workspace, doctor exits 1. The tracker line is skipped. The repos line fails, because a worker with no repo takes no run:

```
FAILED  Claude Code: Claude Code has no login for the runner's user: ...
ok      git version: git 2.47.3 is new enough
FAILED  git identity: the runner's user has no git identity (set user.name and user.email in its git config): ...
SKIPPED tracker: no agent-docs/workflow.env (BRT_WORKSPACE_ROOT): this worker takes prompt runs only
FAILED  REPOS: the runner has no repo, so it takes no run; set REPOS in agent-docs/workflow.env of BRT_WORKSPACE_ROOT, or BRT_REPOS, then restart it
```

Pass the four `GIT_*` variables, or mount a git config (see [Credentials](#credentials)), and the git identity line is `ok`. A missing `gh` shows up when a workspace names the GitHub tracker: the check says `gh` is not installed. `doctor` tests the sandbox first, as a start does, and stops with the same error when it cannot start. The process still comes up when those checks fail; the log names them (`preflight claude_code`, `preflight repos`). When every check passed it reads:

```
[info] BRT runner sandbox: gates on (gate network on, no loopback, caches per run), sessions on, dedicated user no
[info] preflight: … checks, no problem found
```

If the host options are missing, the process exits and the line begins with `[error] BRT runner cannot start:` and quotes bubblewrap. The checks and their fixes are in [troubleshooting.md](troubleshooting.md#the-fleet-page-shows-a-preflight-problem).

## What the host must allow

bubblewrap builds a user namespace and then mounts a new proc, a new mount namespace and, for the gate proxy, a network namespace. Docker's defaults block that. Checked on a host with no AppArmor (kernel 6.12, Docker 29.1.3), as uid 10001, with no capabilities added: the seccomp profile and `systempaths=unconfined` are enough for bubblewrap to start. `--privileged` is not used. `CAP_SYS_ADMIN` and `CAP_NET_ADMIN` are not added. Do not run the container as root: bubblewrap then skips the user namespace unless `--unshare-user` is passed, and a root sandbox keeps the container's capabilities. The image passes `--unshare-user` and `--disable-userns` on every gate command.

Checked with AppArmor on Ubuntu 26.04.1 (kernel 7.0, AppArmor parser 5.0.2, Docker 29.1.3), a virtual machine where the kernel restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`), with the three options of the table below:

- The profile loads, the runner starts with `gates on` and `sessions on`, and the ticket tests pass inside the image.
- With `docker-default` in place of `brt-runner` the runner refuses to start: `bwrap: Failed to make / slave: Permission denied`.
- Ubuntu 24.04 was not tested.

**SELinux.** When `docker info` lists `selinux` under its security options, or with Podman, the runner needs one more option: `--security-opt label=disable`. Without it bubblewrap is denied and the runner refuses to start. Measured on Fedora 44 with SELinux enforcing:

| Container engine | Needs `label=disable` |
|---|---|
| Docker's own packages (Engine 29.10) | No: Docker does not label its containers, and `docker info` lists no `selinux`. |
| Fedora's `moby-engine` 29.10.2 | Yes: the error is `bwrap: Can't mount devpts on /dev/pts: Permission denied`. |
| Rootless Podman 5.8.11 (kernel 6.19) | Yes. |

With Compose, put the option in `compose.override.yaml` ([quick start](quick-start.md#with-docker)). With Podman, `label=nested` and the types `container_engine_t` and `container_userns_t` were not enough either, and `label = false` in the section `[containers]` of the user's `containers.conf` sets the option for every container of that user. With the option, the runner starts with `gates on` and `sessions on`; with Podman, the ticket tests also pass inside the image.

What the option opens: SELinux no longer separates this container from the host (its processes run as `spc_t` in place of `container_t`). The seccomp profile and file ownership are not changed by it, nor is the user namespace of rootless Podman. Set it for this container only, and do not turn SELinux off for the host. An own SELinux policy and rootful Podman were not tested.

| Option | Why it is there | What it opens |
|---|---|---|
| `seccomp=deploy/runner.seccomp.json` | Docker's default profile allows `clone`, `unshare`, `mount`, `umount2`, `pivot_root` and `mount_setattr` only for a process that already has `CAP_SYS_ADMIN`. The runner is not root, so those rules never match and bubblewrap cannot start. | The file is Docker's default profile from [moby/profiles](https://github.com/moby/profiles) `seccomp/default.json` at `8c7b0d245fcc96dcb12ded02e1c2a976933cda90`, plus one allow, and that allow is the first syscall rule (a later unconditional rule for the same syscall is dropped). The allow is `clone`, `unshare`, `mount`, `umount2`, `pivot_root` and `mount_setattr`: the calls bubblewrap 0.13.1 makes. `clone3` stays on the default rule, which returns `ENOSYS`, and glibc falls back to `clone`. The allow applies to every process in the container, including a command inside the sandbox. Empty capabilities do not stop that command calling `unshare` and getting a full capability set in a new user namespace. `--disable-userns` does: bubblewrap sets `user.max_user_namespaces` to 1 and nests one more user namespace, so a further `unshare` fails. The mount namespace and the pid namespace are the rest of the boundary. This is not `seccomp=unconfined`. |
| `systempaths=unconfined` | Docker masks and write-protects parts of `/proc` and `/sys`. With those masks, mounting the sandbox's own proc fails with `Operation not permitted`. | World-readable files Docker had masked (`/proc/sched_debug`, `/proc/timer_list`, `/sys/firmware`) become readable. `/proc/sys` is no longer a read-only mount; the files on it stay root-owned. It does not add a capability. `--disable-userns` writes one sysctl under `/proc/sys/user`, which needs that mount to be writable. |
| `apparmor=brt-runner` | On Ubuntu 24.04, Docker's `docker-default` profile denies `mount`, and the kernel refuses an unprivileged user namespace unless the profile allows `userns`. | [`deploy/brt-runner.apparmor`](../../deploy/brt-runner.apparmor) is docker-default plus `mount`, `umount`, `pivot_root` and `userns`, and it leaves `/proc/sys/user/max_user_namespaces` writable for `--disable-userns`. Load it with `apparmor_parser` before `docker run`. For root in the container it denied writes to `kernel/hostname`, `vm/swappiness` and `user/max_pid_namespaces` under `/proc/sys` and to `/proc/sysrq-trigger`, and reads of `/proc/kcore` (tested). Its rules, taken from docker-default, do not cover every file of `/proc/sys/kernel`, for example `sysrq`; the runner is not root, so file ownership protects those. On a host with no AppArmor, Docker ignores the name. |

Do not pass `apparmor=unconfined`. That turns AppArmor off for the whole container, including implement Bash, which is wider than `mount`, `umount`, `pivot_root` and `userns`.

The kernel must allow unprivileged user namespaces (`user.max_user_namespaces` above zero, which it is on current kernels). On Ubuntu 24.04 the restriction is AppArmor. The profile above is what allows this container, not a sysctl you turn off for the whole machine.

## Language stacks

Gates and setup steps run in this container. They see the programs installed in it.

The short way is the build argument `BRT_WORKER_TOOLS`, with one or more of `go rust java java17 java25 php ruby c` ([what each installs](docker.md#tools-of-your-repos)). Write it in the file `.env` next to the Compose file: the one of the repository root for `compose.yaml`, and `deploy/.env` for `deploy/docker-compose.runner.yml`. Without Compose:

```sh
docker build -f deploy/Dockerfile.runner --build-arg BRT_WORKER_TOOLS="go php" -t brt-runner:local .
```

`deploy/worker-tools.sh` does the installing. The archives that are not from Debian have a fixed version and checksum there. An unknown name stops the build.

For anything else, build your own image `FROM` this one and install only what that worker's gates run. An example with ShellCheck:

```dockerfile
FROM brt-runner:local
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends shellcheck \
 && rm -rf /var/lib/apt/lists/*
USER brt
```

With `compose.yaml`, save it as `my-worker.Dockerfile` and write a `compose.override.yaml`, which Compose reads too:

```yaml
services:
  worker:
    image: brt-worker:local
    build:
      context: .
      dockerfile: my-worker.Dockerfile
```

Then `docker build -f deploy/Dockerfile.runner -t brt-runner:local .` and `docker compose up -d --build`, also after each upgrade.

Install `glab` or `twg` in that same image when the worker's forge or tracker needs it. Keep the last user as `brt`.

Mounting tools from the host is the other way, and it is the worse one. The gate sandbox bind-mounts `/` read-only, so a path you mount into the container is visible, except under the home folder. The home folder is hidden except `~/.npm`, `~/.cache` and the names in `BRT_SANDBOX_HOME_RO`.

- Mount a prefix such as `/opt/host-tools` read-only, and put it on `PATH`. Do not mount over `/usr`, `/bin` or `/usr/local/bin`: that hides node, git and bubblewrap.
- The binary has to load with Debian 12's glibc. One built for a newer glibc fails with a missing version. Shared libraries it needs must be in the image or on that mount.
- A toolchain under `~/.nvm` or `~/.cargo` on the host is visible only when that directory exists in the container home and the sandbox is allowed to show it. Prefer a path outside the home folder.
- Do not mount a home directory that holds `.ssh`, `.claude` or `.config/gh` into a path the sandbox opens for writing.

## Other agents

The build argument `BRT_AGENTS` is a list of coding agents, `claude` by default. With `claude grok` the image also has Grok Build 1.0.122 at `/usr/local/bin/grok`, owned by root. With `opencode` in the list it has opencode 2.7.0 at `/usr/local/bin/opencode`. `deploy/worker-agents.sh` downloads the first from xAI and the second from its releases on GitHub, and checks each against the checksum in that script. Write the variable in the same `.env` file as `BRT_WORKER_TOOLS`. Without Compose:

```sh
docker build -f deploy/Dockerfile.runner --build-arg BRT_AGENTS="claude grok" -t brt-runner:local .
```

Claude is always in, and an unknown name stops the build. What these agents can do and how to set them up is in [Other coding agents](coding-agents.md).

## A certificate of your company

When your server has a certificate of your company, or a proxy of your company opens TLS connections, the worker does not trust it. Its log then says `hub connection error: unable to get local issuer certificate`. The container does not read the certificates of the host. Do not switch a check off; put the certificate authority into the worker image. This one image covers git, curl, `gh`, Node, npm, Claude Code and the commands in the gate sandbox.

Put the certificate as `company-ca.crt` (text form, `-----BEGIN CERTIFICATE-----`) next to `my-worker.Dockerfile`:

```dockerfile
FROM brt-runner:local
USER root
COPY --chmod=644 company-ca.crt /usr/local/share/ca-certificates/company-ca.crt
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/company-ca.crt
USER brt
```

Without `--chmod=644`, a file that only you can read stays so in the image: Node then says `Ignoring extra certs` and goes on without it. With `compose.yaml`, use this file as in [Tools of your repos](docker.md#tools-of-your-repos). With `docker-compose.runner.yml`:

write `deploy/my-worker.yml`:

```yaml
services:
  runner:
    image: brt-worker:local
    build:
      context: ..
      dockerfile: my-worker.Dockerfile
```

Build the base image, then your own. Set `COMPOSE_FILE` in every shell where you run a command for this worker:

```sh
docker build -f deploy/Dockerfile.runner -t brt-runner:local .
export COMPOSE_FILE=deploy/docker-compose.runner.yml:deploy/my-worker.yml
docker compose build
```

With `COMPOSE_FILE` set, leave out `-f deploy/docker-compose.runner.yml` in the commands of the pages: a `-f` in a command replaces the variable.

Tested on 28 December 2026 with a certificate authority of our own: the connection to the server, `git ls-remote`, `curl`, `npm view`, `gh api` and `fetch` in Node, all but `gh` also as gates in the sandbox, and a whole run where Claude Code reached a scripted model through such a certificate. Not covered:

- **Python and Java** bring certificates of their own. For `pip`, set `PIP_CERT=/etc/ssl/certs/ca-certificates.crt` in the image, and for Java use `keytool`. Neither was tested.
- **The build of the BRT images.** When a proxy opens the connections of the build too, the downloads fail there. Build the images on a machine without such a proxy.
- **A gate that calls a host inside your network** also needs [`BRT_SANDBOX_GATE_ALLOW`](../reference/configuration.md#sandbox).

A worker without Docker trusts what the machine trusts, except Node: it needs `NODE_EXTRA_CA_CERTS=<file>` in the environment of the service (`systemctl --user edit brt-runner.service`), not in `runner.env`, because Node reads it once when it starts.

## Credentials

Nothing in the Dockerfile writes a token, a login or a git identity. Do not `COPY` one in, and do not set one with `ENV`.

**Machine token.** Put `BRT_SERVER_URL`, `BRT_RUNNER_TOKEN` and `BRT_MACHINE_ID` in a file outside the image, owned by uid 10001, mode 600, and mount it at `/var/lib/brt/.config/brt/runner.env`. That is the path the runner already reads. The home directory is hidden from the gate sandbox and from the session sandbox, and this file sits in it. A mode 600 file owned by another user is not readable by `brt`; the entrypoint says so and exits. chmod on the host does not make that file readable.

A Docker secret mounted at `/run/secrets/brt-runner.env` is mode 0444, so uid 10001 can read it. The entrypoint copies it to a mode 600 file under the home directory and removes any symlink at the destination first, so the token is not written through a link. The mode 0444 source stays mounted for the life of the container. The gate sandbox hides `/run`. The session sandbox denies `/run/secrets`, so an implement session cannot `cat` it. Prefer the mode 600 mount owned by uid 10001, and do not bind-mount your own mode 600 file at `/run/secrets`: the copy then fails because this user cannot read it.

`BRT_RUNNER_TOKEN` in the process environment also works, and it wins over the file. Prefer the file: the token is then not in the environment of the runner process.

**Git identity.** The preflight reads the committer identity (`git var GIT_COMMITTER_IDENT` with `user.useConfigOnly`). `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` alone are not enough. Set all four of `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` in the process environment, or mount a git config and point `GIT_CONFIG_GLOBAL` at it (or leave `user.name` and `user.email` in `/var/lib/brt/.gitconfig` on the home volume). The runner keeps those four variables and `GIT_CONFIG_GLOBAL`. Do not put them in the env file: git never sees that file, and the runner warns.

**Forge, tracker and Claude.** `GH_TOKEN` or `GITHUB_TOKEN` in the process environment logs `gh` in. A `GH_TOKEN` line in the env file does not: the runner warns and git and `gh` never see it. The same for a mounted `gh` config directory in `GH_CONFIG_DIR`. GitLab and Jira use their own config directories on the home volume (`~/.config/glab-cli`, `~/.config/twg`), created at run time. The Claude login goes in `/var/lib/brt/.claude` on the home volume, or in the directory `CLAUDE_CONFIG_DIR` names. The gate sandbox hides those directories from setup and gates. The login of [Grok Build](coding-agents.md#log-in) goes in `/var/lib/brt/.grok` on the home volume.

## Caches

With `BRT_SANDBOX_CACHE=run` (the default) each run gets an overlay of `~/.npm` and `~/.cache`. bubblewrap cannot put the overlay's upper directory on overlayfs, and the container's writable layer is overlayfs. Keep the home directory on a volume or on a bind mount of a normal filesystem (ext4, xfs). The Compose file mounts a named volume at `/var/lib/brt`. If the overlay cannot be made, the runner still starts and each run gets empty cache folders; the start log says so.

A workspace on one filesystem and the state directory on another is fine. The local clone falls back to `--no-hardlinks` when a hard link crosses devices.

## Upgrade

Rebuild the image and replace the container. The home volume keeps the state, the copied env file and any login you put there. Upgrade the orchestrator first, as in [upgrading.md](upgrading.md).
