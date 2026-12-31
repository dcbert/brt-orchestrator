# Troubleshooting

Start with the logs. The server logs to its standard output. The runner logs to its standard error: `journalctl --user -u brt-runner.service -f` for the user service, `journalctl -u brt-runner.service -f` for the system unit, `docker logs -f brt-runner` for the [runner image](runner-image.md). A runner that refuses to start prints one line that begins with `[error] brt runner cannot start:` and names the cause; `[warn]` lines name every setting that weakens a layer. Runtime lines of the runner and the server begin with the time in UTC (ISO 8601), the level, and `run=<first 8 characters of the run id>` where a run is known. Start-up and command line output (for example the `[warn]` lines at start and `[error] brt runner cannot start:`) has no time prefix. A server line for a missed heartbeat names the machine and how long it was silent.

Each log line is one call of the log, on one line: `<time> [<level>] run=<id> <message>`. Characters that could break a line or change how it reads (control characters, line and paragraph separators, bidirectional and zero-width marks, tag characters, and the backslash itself) are written as `\uXXXX` (`\u{XXXXX}` above U+FFFF), so a backslash in the text shows as `\u005c`. A message longer than 2,000 characters after this escaping is cut and ends with ` ... (N more characters)`. A stack trace of the server is one line too, with `\u000a` between its frames. To read it as lines, pipe the log through `sed 's/\\u000a/\n/g'`, for example `npm start -w @brt/server 2>&1 | sed 's/\\u000a/\n/g'` or `journalctl --user -u brt-runner.service | sed 's/\\u000a/\n/g'` (GNU sed). A `\u000a` that someone typed in a message stays as it is, because its backslash is shown as `\u005c`.

## The runner does not start

| Message (start) | Cause and fix |
|---|---|
| `BRT_RUNNER_TOKEN is required` | No token in the env file or the environment. Check `BRT_ENV_FILE` and `~/.config/brt/runner.env`. |
| `... holds the runner token and can be read by group or others (mode ...)` | Run `chmod 600` on the env file, as the message says. In the [runner image](runner-image.md#credentials) the file must also be owned by uid 10001. A mode 600 file owned by another user is not readable by `brt`; chmod does not fix that. |
| `BRT_ENV_FILE ... does not exist` | The path in `BRT_ENV_FILE` is wrong. |
| `...: expected KEY=value` | A line of the env file is not `KEY=value`. The file has no shell syntax: no `export`, no `~`, no `$HOME`. |
| `BRT_SERVER_URL is ws://... A plaintext ws:// hub URL is refused when the host is not loopback` | Use `wss://` behind TLS ([deploy-orchestrator.md](deploy-orchestrator.md#tls)), or set `BRT_ALLOW_INSECURE_WS=1` knowing that the token travels in clear. |
| `... the gate sandbox does not work on this host: bwrap exited with 1: bwrap: Can't open source /: Function not implemented` | The systemd unit of an older version has `RestrictSUIDSGID=yes`, which blocks a system call that bubblewrap needs. `doctor` in a shell passes, because it does not run in the unit. Pull the new version, replace the unit as described in [upgrading.md](upgrading.md#the-systemd-unit-of-the-runner-changed), and keep `BRT_SANDBOX=require` (the default): `auto` would run setup and gates without a sandbox. |
| `BRT_SANDBOX=require, but the gate sandbox does not work on this host: ...` (another reason) | Install bubblewrap and allow unprivileged user namespaces. In the [runner image](runner-image.md) the tools are already installed; the message quotes bubblewrap (`Can't mount proc`, `Creating new namespace failed`, `No permissions to create a new namespace`, `mount_setattr`). Start the container with the host options in [runner-image.md](runner-image.md#what-the-host-must-allow). Do not add `--privileged`. Or set `BRT_SANDBOX=auto` or `off` on purpose; see [security.md](../reference/security.md). `did not run its command within 10 s` means the sandbox hangs. `ran its command but did not return within 300 s` means the sandbox works but could not close, mostly because the disk is still writing data; start the runner again when the disk is calm. |
| `BRT_SANDBOX=require, but the sandbox of sessions does not work on this host ...`, or a message that names `AppArmor of this Ubuntu` | Follow the message, then start the runner again. [Ubuntu](add-a-worker.md#ubuntu) says what its commands open. |
| `the sandbox check is still running; on a busy disk it can take some minutes` | Wait. The runner starts when the check has ended. If it fails, the log gives the reason. |
| `BRT_SANDBOX=require needs both sandbox layers, but socat is not installed ...` | Install `socat`. |
| `the gate proxy could not start: ...` or `... gate commands cannot get the network without the worker's loopback: ...` | Fix the cause the message names. `BRT_SANDBOX_NET=host` uses the worker's network instead (loopback and private addresses included). |
| `the runner has HTTPS_PROXY set, but the gate proxy connects directly and does not use it ...` | Nothing to do when setup and gates reach the internet without the proxy of your company. When they need it, set `BRT_SANDBOX_NET=host`. Setup and gates can then also reach the local services of the worker and private addresses. |
| A message about the socket path in `BRT_STATE_DIR` being too long | Unix socket paths are short. Use a shorter `BRT_STATE_DIR`. |
| `BRT_SANDBOX_HOME_RW: "..." holds credentials and cannot be bound into the sandbox` (and similar) | A folder in `BRT_SANDBOX_HOME_RW` or `BRT_SANDBOX_HOME_RO` is refused. Name a narrower folder. |
| `BRT_REPOS entry "..." is not alias=/abs/path` | Fix `BRT_REPOS`, or use `BRT_WORKSPACE_ROOT`. |
| `... unknown key 'TRACKER'` | The kit's `workflow.env` loader does not know the key `TRACKER`. Take the line away and set `BRT_TRACKER` in the env file of the runner; see [gitlab-jira.md](gitlab-jira.md#1-tell-the-runner-that-the-tickets-are-in-jira). |

## The runner starts but the machine stays offline

- **401 or a closed connection at the hub.** The token does not belong to `BRT_MACHINE_ID`, or the machine was given a new token or disabled. Make a new token on the Fleet page and run `install-runner.sh --replace-token --apply`, then restart.
- **The server refuses the upgrade.** The server only accepts plaintext connections from loopback unless it runs with `BRT_ALLOW_INSECURE_WS=1`. Put TLS in front of it.
- **`bad frame: unknown event type <type>; upgrade the orchestrator`** in the runner's log: the runner is newer than the server. Upgrade the orchestrator; the runner keeps the events in its spool meanwhile. See [upgrading.md](upgrading.md).
- **`bad frame from server: <reason>`**: the server is newer than the runner and sent a command the runner does not know. The command has no effect. Upgrade the runner.

## The Fleet page says "Slowed" or "Disconnected: too many events"

The machine sends events faster than the server takes them while other machines need the server too, or it sent a very large number without a pause. The machine's panel says since when and how many. No event is lost: what the server has not taken waits in the runner's spool.

- **After a long time offline** this is normal. The runner sends its spool, the marker goes away by itself, and the runs show their events with a delay. A spool of more than 100,000 events (500,000 when no other machine sends) is sent in parts, with a wait of 1 to 10 minutes between them. The runner's log then says `the hub closed the connection: 4100 too many events without a pause; ...`.
- **Without such a reason**, look at the runs of the machine: a session or a program on it writes events in a loop. Stop the run, or disable the machine on the Fleet page.
- **A stop has no answer**: the run's history says that the stop was sent and that its answer waits behind events of the machine. The run ends when the server has taken those events.
- **On several machines at once**, the disk of the server is slow: each event is written to disk before it is acknowledged.

## The runner cannot read the event numbers of a run

The run is `failed` with the reason `machine <id> cannot go on with this run: it cannot read the event numbers of the run on its disk`, and the runner's log names a file `<BRT_STATE_DIR>/spool/<run>.ack.json`. The file is damaged: by a power cut while an older runner version ran, or by the disk. The runner does not guess, because the server would drop new events that have a number it already knows. Its workspace stays on the machine in `<BRT_STATE_DIR>/runs/<run>` for the retention time, so you can copy the work from it. If a delivery had begun, look on the forge first. Then start a new run. Other runs are not affected.

The log line `... cannot be read; the runner takes the event numbers of the run from its spool file` needs no action.

## A run says that Claude Code on the worker has no login

A session could not use Claude: the worker has no login, or Claude did not accept it. The reason of the run names the fix, the same as for the failed check `Claude Code` [below](#the-fleet-page-shows-a-preflight-problem). After the fix, start a new run.

## The server or the runner stops with `Unknown file extension ".ts"`

This Node cannot run TypeScript (`node -p process.features.typescript` prints `false`), as the `nodejs` package of Ubuntu 26.04. `npm start` and the installer say so. Install Node from [nodejs.org](https://nodejs.org/en/download).

## The Fleet page shows a preflight problem

The runner checks its setup at its start and then every hour (`BRT_PREFLIGHT_INTERVAL_MIN`). It only reports: a failed check does not stop the runner or a run. Run `node packages/runner/src/main.ts doctor` on the worker, as the runner's user, to see the same checks at once. After a fix, open the machine on the Fleet page and press **Run preflight now** to see the new result without a restart. If it says "did not finish", the runner's log names the check that stopped.

| Check | Cause and fix |
|---|---|
| Claude Code failed | The worker has no Claude Code login (`claude auth status` says `loggedIn: false`), so every run would fail at its first session. In the Docker install: `docker compose run --rm --no-deps worker setup`, then `docker compose restart worker`. Without Docker: as the runner's user, run `claude auth login`, or set `ANTHROPIC_API_KEY` for the runner and restart it. The check calls no model. "binary of the Agent SDK is missing" means `npm ci` did not install the SDK's binary for this platform: run it again in the runner's checkout. |
| Git version failed | The `git` that the runner finds in its `PATH` is older than 2.41, or cannot start. The runner uses `git check-attr --source` (git 2.40) and `git --attr-source` (git 2.41) to capture the changes of a run, so a run would fail there; with git 2.40, a run in a repo whose `.gitattributes` has a rule such as `text`, `eol` or `filter`. Install git 2.41 or later (Debian 12 has 2.39: use the [runner image](runner-image.md), or a newer Debian). When the new git is in another folder, add that folder to the `PATH` of the runner's unit and restart the runner. |
| Git version warning | `git --version` answered with a text the runner does not know. `doctor` prints the text. Check by hand that it is git 2.41 or later. |
| Git identity failed | The runner's user has no `user.name` or `user.email`. A delivery could not commit, so a ticket run stops in prepare with this reason. Set both in the git config of the runner's user (`git config --global user.name ...`, or the file of `GIT_CONFIG_GLOBAL`). |
| Tracker failed | `gh` (or `twg`) has no working login as the runner's user, or the ticket of `BRT_PREFLIGHT_TICKET` cannot be read. Log in as that user. With several `gh` accounts for one host, only the active one counts (a gh without `--active` in `gh auth status --help` fails when any of them is invalid). |
| Jira tracker failed | `twg` is missing or not logged in, Jira is not reachable, or `BRT_TRACKER` and `TRACKER` name two trackers. The line says which. |
| Jira tracker warning | The line says "could not be checked": Jira did not answer the check, and the end of the line says why; run the preflight again. The line says "it sees no project": the login works, and the project `TICKET_KEY` of `workflow.env` is not there or not visible. Runs that you start by key work; [schedules](schedules.md#jira-tickets) find no tickets, and Jira gives no error for that. Set `TICKET_KEY` to a Jira project key that the account can see. |
| REPOS failed | `workflow.env` names a project or a path twice, or a repo this runner does not have. A workspace run is refused until it is fixed. |
| Fetch failed | `git ls-remote` of the repo's origin failed (network, login, or a wrong URL). A run of that repo would stop with "The default branch could not be fetched". |
| origin/HEAD warning | The remote's `HEAD` names another branch than the checkout's `origin/HEAD`, so runs start from an old default branch. Run `git remote set-head origin --auto` in the checkout. |
| PR checks warning | The login of the worker may not read the checks of the repo, as with every fine-grained GitHub token. Ticket runs work; the pages show "checks not known" and BRT never merges a pull request there automatically. To change that, log `gh` in as the runner's user in the browser (`gh auth login`), or with a classic token with the scope `repo`. In the Docker install: `docker compose run --rm --no-deps --entrypoint gh worker auth login`, then `docker compose restart worker`. |
| Gates warning | "no gates defined: runs will not be verified": `agent-docs/gates.json` has no entry with a gate for the repo, so no build, test or lint checks its runs. Add one from a template: see [Add gates from a template](gates-from-a-template.md). |
| Gates failed | `agent-docs/gates.json` is not valid, or the gate sandbox refuses the repo's sandbox settings. A run of the repo stops in prepare. `doctor` without a repo prints the reason. |

## The Docker install

Where this page has a command that starts with `node packages/runner/src/main.ts`, use `docker compose run --rm --no-deps worker` in its place. For `node packages/server/src/main.ts`, put `docker compose run --rm --no-deps orchestrator` before it.

| What you see | What to do |
|---|---|
| Something fails at the start | Run `deploy/check-host.sh`. It names the missing host option and the command that fixes it. |
| The worker is offline and its log says `unable to get local issuer certificate` or `unable to verify the first certificate` | The server has a certificate of your company, which the container does not know: [A certificate of your company](runner-image.md#a-certificate-of-your-company). |
| The build of the worker image says `DOWNLOAD FAILED` | The host in that line did not answer. The build tried it three times. Check that the machine reaches it, then try again: it is often back after some minutes. |
| The worker is offline and its log says HTTP 401 | The token file does not fit: the machine was removed or got a new token on the server, or the database is another one. See [How the worker is enrolled](docker.md#how-the-worker-is-enrolled). |
| The worker is offline and its log says HTTP 403 | `BRT_ALLOW_INSECURE_WS` was removed from `compose.yaml`, so the server refuses the plain connection of the local worker. Put it back, see [Behind a TLS proxy or a VPN](docker.md#behind-a-tls-proxy-or-a-vpn). |
| The worker restarts and says `BRT_RUNNER_TOKEN is required` | There is no token file. Run `enrol-local` with `--again`, see [How the worker is enrolled](docker.md#how-the-worker-is-enrolled), then `docker compose restart worker`. |
| A gate or a setup step says `command not found` | The worker does not have that program. The doctor names it and the command that installs it: [Tools of your repos](docker.md#tools-of-your-repos). |
| The preflight says that Claude Code or GitHub has no login, or the worker has no repo | `docker compose run --rm --no-deps worker setup`, then `docker compose restart worker`. |
| The access token of the web UI is not in the log | `docker compose exec orchestrator node packages/server/src/main.ts ui-token` |

## The web UI

| Symptom | Cause and fix |
|---|---|
| 403 `this host name is not allowed (see BRT_ALLOWED_HOSTS)` | You opened the UI under a name the server does not know. Add it to `BRT_ALLOWED_HOSTS` and restart. |
| Lost the access token | `node packages/server/src/main.ts ui-token` with the server's `BRT_DB`. While `BRT_UI_TOKEN` is set, only that shared token works. A user gets a new token with `user token <id>`. When nobody can log in: `shared-login on`. |
| 429 `too many wrong tokens` | Wait for the time in `retry-after`. Behind a proxy without `BRT_TRUST_PROXY=1`, all users share the proxy's address. |
| The server says no machine is enrolled, though you enrolled one | The command and the server use different databases. Set `BRT_DB` to the same absolute path everywhere. |
| "BRT changed. This page is from another version than the server." | The server has another version than the page in this tab: a newer one, or an older one after you went back. Press **Reload**. |
| "The reload did not help: the server still names another version than this page" | A proxy or a cache in front gives an old page, two servers with different versions share one address, or the web UI was built again just now. Check that one server answers and that the proxy does not keep `index.html`. |
| "This page stopped because of an error" | An error in the page, not in your runs. Press **Reload the page**, or **Open the Board** when the same address fails again, and look what the last action did before you repeat it. If it comes again, report the text below the message. |
| The UI stays empty behind a proxy, and the console of the browser names `Content-Security-Policy` | The proxy adds a script or loads something from another host. Switch that off for this name; see [Headers](../reference/security.md#login-and-the-web-ui). |
| Most words stay English while the browser translates the page | On purpose. Only the login page and some fixed explanations are translated. Texts of agents, reviewers and tickets, states, numbers, buttons, dialogs and the whole evaluation stay as they are, so that you decide on the real text. |
| Words of an agent or a button are translated, a text looks old, or the page stops while it is translated | An extension translates the page and ignores that rule. Switch it off for BRT and reload the page before you approve something. |
| Opening the UI gives 404 while `/api/health` answers | `packages/web/dist` is missing. Run `npm run build -w @brt/web` and restart. |

## A run waits in the queue

The Board shows with every queued run the reason why it waits. Typical reasons: no online machine has the repo, a label is missing on every machine, every machine is at its slot limit, the repo is at its limit in **Settings**, or the run needs a capability no machine has (ticket runs need a worker with a workspace kit; a ticket key needs a Jira worker (`BRT_TRACKER=jira`), and an issue number needs a worker that is not one; a workspace run needs a worker with that workspace).

## A ticket run needs attention

The run shows its reason. The most common ones:

| Reason | What to do |
|---|---|
| The gates still fail after 3 fix rounds | Look at the gates (the station **Check** of the run). Request changes with a hint, approve anyway if you checked the change, or discard. |
| The gates still fail, and the last fix round changed nothing | The session found nothing more to do, so no further round starts. Read the output of the gate: the cause is often the gate itself. Request changes with a hint, approve anyway, or discard. |
| The last fix round changed nothing, and gates that did not fail before fail now | The same change passed one round earlier, so the gate itself is not stable. Read its output, then approve anyway, request changes, or discard. |
| Large change: N changed lines | The change is above the limit of 5,000 lines, or its patch is too large to show. Is the size right for the task? Then approve anyway. Else request changes and say what to leave out. |
| A setup step failed | The repo's `setup` commands do not work in the run workspace. Reproduce with `node packages/runner/src/main.ts doctor <repo>` on the worker. |
| A gate fails only in the sandbox | Read the sandbox hints on the gate. They name the setting that would allow what was denied (`sandbox.home_ro`, `sandbox.home_rw`, `sandbox.network`, `BRT_SANDBOX_GATE_NET`). See [workspace-kit.md](../reference/workspace-kit.md#sandbox-hints). |
| The default branch could not be fetched | The reason names the repo, the branch (for example `origin/main`) and the git error. The run did not start and has no workspace. Fix the remote (network, login, or a default branch that moved: check `origin/HEAD` of the checkout on the worker), then start the run again. To work from the machine's local copy anyway, click **Continue from the local copy** on the stopped run (the runner must be of this version or newer), or start a new run with "Use the local copy if origin cannot be fetched" (under **Options** in the new-run form). That copy may be far behind origin and its distance is unknown. The evaluation screen then says so, and the run log has a warning. |
| The runner's user has no git identity | The run stopped in prepare, before any session, because the delivery could not commit. Set `user.name` and `user.email` for the runner's user and start the run again. The Fleet page shows this in the preflight. |
| The cost limit was reached | Raise the limit on the run page; the run goes on in a new implement session with the same conversation. |
| The delivery failed | The reason names the step: `commit_msg` (the kit's commit-msg hook refused the title), `commit`, `push` or `pr`. Fix the cause (forge login, push rights, branch protection) and approve again. |
| A workspace delivery says "nothing was pushed by this try" | The check before the push failed for one repo (no git identity, no push rights, or the branch on the remote holds other commits). No repo was pushed. Fix that repo and approve again. |
| A workspace delivery left draft change requests | A push failed after the check, or marking a draft ready failed. Approve again: pushed repos are not pushed again, and the drafts are marked ready once every repo is delivered. Nothing is closed. |
| The ticket branch already exists on the remote | The reason names the branch, its commit, its open PR or MR, and whether it holds commits that the default branch does not have. No session started. On the run page choose **Continue from the remote branch** (the run builds on its commits and the delivery pushes on top of them, without force; the earlier commits of that branch are part of the PR or MR but not of the diff you approve, and an open PR or MR gets the title and body of the run in place of its own: the evaluation screen says how many commits and which PR or MR), type another branch name and click **Use this name**, or **Stop the run**. The runner must be of this version or newer. Workspace runs and verify-only runs are not asked: they start from the default branch, as before. |
| The push is refused because the branch already exists | The run branch was already on the remote when the run was prepared. The evaluation screen says so at the top, with the open PR or MR, and the run log has a warning from the prepare stage. The note also says whether the push would move that branch forward (a branch made from the issue, with no own commits) or be refused because the branch holds other commits. This happens for a workspace run or a run on an older runner, which start from the default branch without asking. It also happens when you chose to continue the branch and it moved on the remote after the run was prepared: the error then says so. Discard the run and start it again. The run never forces a push, so in the second case approving again fails the same way. Keep what you need from the old branch, then delete or rename it on the remote and approve again, or discard the run. |
| The forge host was refused | The host came from an `origin` URL with an ssh alias. Set `FORGE_HOST` in `workflow.env`; see [ticket-runs.md](ticket-runs.md#forge-and-tracker). |
| "not delivered: the runner has already seen a later delivery command of this run", or this one "for another change" | The database of the server is older than the work of the runner, usually because it was restored from a backup. Look on the forge, then approve. See [After a restore from a backup](upgrading.md#after-a-restore-from-a-backup) |
| "the runner has already seen this command for a session", "... this merge command" or "... this command for another base merge" | The runner has done this work, or began it before it stopped, and the server does not have the result. The usual cause is a database that was restored from a backup. Nothing was done twice. Look at the forge and at the change, then approve or request changes. See [After a restore from a backup](upgrading.md#after-a-restore-from-a-backup) |
| "the server lost the end of the turn of the implement session" (or review session) | The database was restored from a backup that was made while the session worked. Look at the change, then request changes: a new session starts. |
| "the server lost events of the run", or a line in the transcript that says events of the runner are missing | The same cause. BRT does not deliver or merge this run by itself any more. Look at the change and at the forge, then approve or request changes. |
| "the runner has no result of this delivery command" | The same cause, for an automatic delivery that the runner did not finish. Look on the forge for a branch or a pull request of the run, then approve or request changes. |

**Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab.** The messages of Jira and GitLab workers are listed in [gitlab-jira.md](gitlab-jira.md#what-the-first-failure-messages-mean).

## A session cannot do something

A refused tool call shows in the run's **denials** view with the reason. Sessions write only inside the run's clone, and Bash runs only read-only commands (the implement session may also use the exact gate commands of `gates.json`, `git add`, `git restore` and `git stash`, and any command on a worker with the session sandbox). A repo whose `.claude/settings.json` sets `enabledPlugins`, `extraKnownMarketplaces`, `env` or another command key that cannot be turned off cannot start run sessions. See [security.md](../reference/security.md).

## The transcript shows a line of the runner or a refusal

- **"Runner warning: ..." or "Runner: ..."** is a line the runner wrote. The server's own warnings sit in a framed box with "Warning:". A runner's line can copy the words of a server line; the shape tells you who wrote it.
- **"The server refused events from the runner: a runner may not write ..."** with a count and the first and last time: the runner sent events that only the server may write (a stage, a verdict, an evaluation). The server stored none of them and changed nothing. A count above a few means a broken or hostile runner: check its version and the machine, and disable the machine on the Fleet page if in doubt.
- **"The runner reported a delivery ... outside the deliver stage"**: the runner sent a delivery result when the server had not asked for one. It is not a delivery: the run shows no PR link from it. The first result of the last delivery is an exception: when it comes after the server had stopped to wait for it, the page says "The runner answered later" and shows the link.
