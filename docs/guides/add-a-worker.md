# Add a worker

A worker is a machine with a runner. The runner dials out to the orchestrator, starts and stops Claude Code sessions in its own clones, runs the gates, and sends every event back. It keeps working when the link drops and sends the stored events again after a reconnect.

## What the worker needs

- Node 22.18 or newer, `git` 2.41 or later, and a checkout of this repo with `npm ci` done. With an older git (Debian 12 has 2.39) the runner cannot capture the changes of a run: the installer refuses it, and the preflight says so. The [runner image](runner-image.md) has its own git.
- A Node that runs TypeScript. The `nodejs` package of Ubuntu 26.04 (22.22.1) cannot: take Node from [nodejs.org](https://nodejs.org/en/download). The installer checks this.
- Claude Code, installed and logged in as the user that runs the runner. The runner uses that login, or an API key when `ANTHROPIC_API_KEY` is set in its environment. **You are responsible for the login you use:** see [Which Claude login you may use](docker.md#which-claude-login-you-may-use).
- Only if you want another agent, Grok Build or opencode: see [Other coding agents](coding-agents.md#add-grok-build-to-a-worker-without-docker).
- `bwrap` (bubblewrap) and `socat`. With the default `BRT_SANDBOX=require` the runner refuses to start without them. Ubuntu needs [one step more](#ubuntu).
- When the worker reaches the internet only through a proxy of your company: `BRT_SANDBOX_NET=host` in the env file of the runner. The gate sandbox does not use your proxy, so without this setting setup and gates cannot download anything. With it they can also reach the local services of the worker and private addresses. See [Environment of commands](../architecture/environment.md#setup-steps-and-gates).
- For ticket runs: a workspace kit folder (see [workspace-kit.md](../reference/workspace-kit.md)) and the forge CLI, logged in as the runner's user: `gh` for GitHub, `glab` for GitLab, and `twg` for Jira. Give the forge login the rights to push branches and open change requests, and no administrator rights on the repos: a runner of this version also says the capability `merge` and can merge a change request it delivered when the orchestrator sends the merge step (only a server with `BRT_AUTO_DELIVERY=on` does). Branch protection on the default branch applies to a login that is not an administrator, so the forge's own rules stay a control the worker cannot switch off. See [Merge step and revert](../architecture/merge-and-revert.md). For Jira also set `BRT_TRACKER=jira`; see [gitlab-jira.md](gitlab-jira.md). **Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab.**

## 1. Enrol the machine

On the orchestrator, with the same `BRT_DB` as the server:

```sh
node packages/server/src/main.ts enrol worker-1 --labels linux,gpu
```

It prints the machine token once, and the address for the worker. The address is the public URL of **Settings** when that is `https`, else the first name of `BRT_ALLOWED_HOSTS`. It must be the address of your [TLS proxy](deploy-orchestrator.md#tls), as the worker reaches it: add the port of the proxy when it is not 443. The port 7400 of BRT itself has no TLS. You can also enrol from the Fleet page (**Enrol a machine**) or with `POST /api/machines`. The Fleet form asks for the workspace folder on the worker (optional) and puts it in the install command as `--workspace-root`; without it, the panel with the token says the runner gets no repo yet. The server keeps only a hash of the token, and a token works for one machine id only. Choose neutral ids such as `worker-1` if host names should not appear in `/metrics`.

## 2. Install the runner

`<workspace>` is the folder of the workspace kit on the worker. The [quick start](quick-start.md#with-node-and-systemd) shows how to make it (its step 3).

On the worker:

```sh
deploy/install-runner.sh --server wss://<orchestrator> --token - --machine-id worker-1 --workspace-root <workspace>            # dry run
deploy/install-runner.sh --server wss://<orchestrator> --token - --machine-id worker-1 --workspace-root <workspace> --apply --start
```

`--token -` reads the token from stdin, so it stays out of the shell history and the process list: paste the token, then press Enter (the dry run waits for it too). The script writes `~/.config/brt/runner.env` (mode 600) and a systemd user unit. The install folder, the node path and your `PATH` are escaped for systemd (`%` becomes `%%`, and the node path and the `PATH` value are quoted, with `\` and `"` escaped in `PATH`), so a space or a `%` in them is safe. A line break in one of them stops the script, and so does a quote, a backslash or an apostrophe in the node path, which systemd cannot take in an executable path. The runner refuses `ws://` unless the host is loopback (`127.0.0.0/8`, `::1`, `localhost`); use `wss://` as above. After "New token" in the Fleet page, run the installer again with `--replace-token`; without it an existing env file keeps its token. Without systemd: `BRT_ENV_FILE=<file> npm start -w @brt/runner`.

### Give it repos

A runner takes a run only in a repo it reports. It reads them from `REPOS` in `agent-docs/workflow.env` of its workspace folder (`--workspace-root`, also needed for ticket runs), or from `BRT_REPOS=alias=/path,alias2=/path2` in `~/.config/brt/runner.env`. Restart the runner after a change. A machine that is online with no repo shows "none: this machine takes no run" in its row on the Fleet page, its preflight fails the `repos` check, and the New run page says that the machines that are online have no repository.

All options are in [cli.md](../reference/cli.md#runner-installer-deployinstall-runnersh), all variables of `runner.env` in [configuration.md](../reference/configuration.md#runner).

### Ubuntu

AppArmor of Ubuntu 24.04 and later stops the sandbox of sessions, so every command of a run would fail. The installer and the runner check this, refuse to go on and print the commands that fit your machine. On a computer that you also work on, give the runner [a user of its own](#run-it-as-its-own-user) first. For that user `brt` and its checkout in `/opt/brt-orchestrator` the commands are:

```sh
sudo install -o root -g brt -m 750 /opt/brt-orchestrator/deploy/brt-bwrap /usr/local/bin/bwrap
sudo install -m 644 /opt/brt-orchestrator/deploy/brt-bwrap.apparmor /etc/apparmor.d/brt-bwrap
sudo apparmor_parser -r -W /etc/apparmor.d/brt-bwrap
```

The first file is a small script that starts the bubblewrap of Ubuntu, so updates of that package count. The profile belongs to this path only.

- **What this opens:** every program of the runner's user, and of everybody else in the group of the script, can start `/usr/local/bin/bwrap` and make user namespaces with all rights inside them, as before Ubuntu had this rule. A program that starts `bwrap` by its name, such as Flatpak, gets it without asking. Do not add other people to the group. When the main group of the runner's user can have other people in it (such as `users`), the printed commands make a group `brt-bwrap`. After that, log out everywhere and in again; with linger on, restart the machine, because the service keeps its old groups until then.
- **Other users:** on Ubuntu 26.04 the rule stays on for them. On Ubuntu 24.04 it does not hold against a user who wants to pass it: `aa-exec` can take this profile, and also the ones that Ubuntu brings for Chrome and Flatpak. Never switch the rule off for the whole machine.
- **Another `/usr/local/bin/bwrap` is there already:** move it away before you load the profile. Otherwise every user of the machine gets what is described above.
- **One user for the runner on each machine:** a second user cannot read the script. Use the [worker in Docker](docker.md) for a second runner.
- **`/usr/local/bin` must belong to root, and only root may write there.** Otherwise Claude Code passes over the script without a word. Unpacking Node there with `sudo tar` can change the owner. The printed commands repair this too.

To undo it (and `sudo groupdel brt-bwrap`, if the commands made that group):

```sh
sudo rm /usr/local/bin/bwrap && sudo apparmor_parser -R /etc/apparmor.d/brt-bwrap && sudo rm /etc/apparmor.d/brt-bwrap
```

A `bwrap` of your own that you moved away does not come back by itself: move it back, for example with `sudo mv /usr/local/bin/bwrap.old /usr/local/bin/bwrap`.

| Tested without Docker | Before these commands | After them |
|---|---|---|
| Ubuntu 26.04.1, bubblewrap 0.11.1 | The runner refuses to start | Both sandboxes work, also after a restart of the machine |
| Ubuntu 24.04.5, bubblewrap 0.9.0 | The runner refuses to start | Both sandboxes work. This bubblewrap cannot overlay folders, so each run starts with empty caches; the start log says so |

The tests used scripted sessions, not a real Claude login. The [worker in Docker](docker.md) has its own profile and does not need this.

## 3. Check it on the Fleet page

The machine shows as online, with its host name, labels, repos, slots and runner and Claude Code versions. Its panel (select its row) lists which sandbox layers confine the runs there: gate sandbox, session sandbox, dedicated user, and how gates reach the network. Read the runner's start log for every `[warn]` line:

```sh
journalctl --user -u brt-runner.service -f
```

The panel also shows the runner's preflight: whether Claude Code has a login for the runner's user (and its version, also before the first run), whether git is 2.41 or later, whether git has an identity for the commits of a delivery, whether the runner has any repo, whether the tracker login works, whether `REPOS` names a project twice, and for each repo whether origin can be read, whether its `origin/HEAD` names the branch a run starts from, whether `agent-docs/gates.json` gives it gates, and whether it has submodules or Git LFS files, which a run does not get. A repo without gates has a warning mark: its runs are not verified (see [Add gates from a template](gates-from-a-template.md)). Problems come first; **show all** lists every check. The same checks print with `node packages/runner/src/main.ts doctor`. After you fix a problem, press **Run preflight now** under the checks: the runner runs them at once, and the panel shows the new time ("checked just now") and whether anything changed. The button is off, with the reason next to it, while a preflight runs, for 30 s after the last one, and for a machine that is offline, disabled or draining or whose runner is older than this action.

To check the setup and gates of one repo without a run, use `node packages/runner/src/main.ts doctor <repo>` (see [workspace-kit.md](../reference/workspace-kit.md#test-the-settings-doctor)).

## Run it as its own user

Code that a gate runs is code an agent wrote. On a machine that also holds your own logins and files, run the runner as a dedicated Unix user:

```sh
deploy/install-runner.sh --system
```

It prints, and never runs, the steps for a system user `brt` with its own copy of this code in `/opt/brt-orchestrator`, its own workspace in `/var/lib/brt`, its own Claude Code login, a GitHub token that reaches only the repos it works on, and the hardened unit `deploy/brt-runner-system.service`. The clone uses a temporary `safe.directory` (git otherwise refuses a checkout owned by another user; a `-c` on the clone command is applied too late) and `--no-hardlinks`, so the later `chown` does not change the checkout you cloned from. The Fleet page then shows "Dedicated user".

## Run it in a container

The first worker on the machine of the orchestrator needs none of these steps: [Install with Docker](docker.md) enrols it. For another machine, a worker can also run from the runner image: the runner, bubblewrap 0.13.1 and the preflight, with no language stack and no credentials in the image. One `docker run` or one Compose command starts it, and the preflight is green or names what is missing. The host options, the derived image for a language stack, and how git identity and logins get in are in [runner-image.md](runner-image.md).

## Slots, labels and limits

**What a run can touch.** The runner clones the repo into `<state>/runs/<run_id>/<repo>`, copies the kit files there, and starts the session in that clone. The clone's remote URL has no user name and no password, also when the URL in your checkout holds a token (`https://user:token@host/group/repo.git`); the runner still uses that token for its own fetch and for the push of the delivery. Run clones made by an older runner keep the URL as it was until they are removed. File tools may write only inside it. Bash is limited to read-only commands, except in the implement session: there it may also run the exact gate commands of the repo, `git add`, `git restore` and `git stash`, and on a worker with the session sandbox it may run any command, and the sandbox keeps the writes inside the clone. What the session stages does not change what is delivered: the runner takes the change from the files of the clone. Your own checkout is never changed. A stopped run is removed at once; other run folders are removed after `BRT_WORKSPACE_TTL_DAYS`.

**Slots.** A run holds a slot of its machine while it prepares, works or delivers. A run that waits for you holds none. Queued runs are placed by priority, then by age, on a machine that is online, has the repo, every label of the run and a free slot. You can limit the slots of a machine and the runs of a repo; a queued run shows the reason it waits.

- `BRT_CAPACITY` (default 2) is the number of slots the runner offers. On the Fleet page you can set a lower slot limit for the machine.
- Labels come from enrolment plus `BRT_LABELS`. A run with labels goes only to a machine with every one of them.
- Per-repo limits are in **Settings**.

## Manage a machine

| Action | Where | Effect |
|---|---|---|
| Drain | Fleet page or `PATCH /api/machines/:id` | The machine finishes its runs and takes no new one. |
| Disable | Fleet page or `PATCH` | The runner cannot connect. |
| New token | Fleet page or `POST /api/machines/:id/token` | The old token stops working. On the worker run the installer again with `--replace-token`, then restart the service. |
| Remove | Fleet page or `DELETE /api/machines/:id` | Refused while the machine is online or has runs that are not final. |
