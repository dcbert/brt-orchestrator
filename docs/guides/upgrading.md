# Upgrade

The first version with a number is 0.1.0. A new install has nothing to do here. From 0.1.0 to 0.2.0 only the [steps](#steps) are needed. The sections after [Steps](#steps) are for an install from the time before 0.1.0; what a later version needs will stand above them.

Upgrade the orchestrator first, then the runners. A newer server can send a command that an older runner does not know, such as `pr.status`. The old runner drops it and writes this line to its log for each command:

```
bad frame from server: <the reason>
```

The runner stays connected and the run does not stop, but the command has no effect (for `pr.status`, the pull request state of a run is not updated). The other order fails harder: a newer runner can send an event type that an older server does not know. The server then closes the connection with `bad frame: unknown event type <type>; upgrade the orchestrator`, and the runner reconnects. Upgrading the orchestrator first avoids both.

## Steps

**Make a backup of the database first.** [What is new](../whats-new.md) has the changes in short, the newest first; the sections below have the details.

With `compose.yaml`, see [Upgrade](docker.md#upgrade). For an install with Node:

1. On the orchestrator: stop the server, copy the database file (`BRT_DB`), pull the new version, `npm ci`, `npm run build -w @brt/web`, start the server.
2. On each worker: pull the new version in the runner's checkout (for the system unit, in `/opt/brt-orchestrator`, as described by `install-runner.sh --system`), `npm ci`, restart the runner (`systemctl --user restart brt-runner.service`). For the [runner image](runner-image.md), rebuild the image and replace the container. The home volume keeps the state and the logins you mounted.
3. Reload each browser tab that was open. A page of this version or newer says "BRT changed" and offers **Reload** when the server has another page; an older page says nothing, so after the first upgrade to this version you must think of it yourself.
4. Check the Fleet page: each machine shows its runner version.

Stored runs stay readable across versions: events are append-only, and a change that would break them raises `PROTOCOL_VERSION`. `GET /api/health` reports the protocol version of the server.

## `gates-init <repo>` proposes gates and can write them

Without a template name, `gates-init <repo>` listed the templates and wrote nothing. In a terminal it now tries a proposal and asks what to keep. Without a terminal it still writes nothing.

The worker image has Python now, and [`BRT_WORKER_TOOLS`](docker.md#tools-of-your-repos) adds other languages. A worker with an own image or `compose.override.yaml` for them can go on as before, or drop it.

An entry of `gates.json` that makes a `.venv` can need one more command: Python 3.11 does not hide the folder from git, so a repo that does not ignore `.venv/` gets it into its change. Use `python3 -m venv .venv && echo '*' > .venv/.gitignore`, as the template now does.

A worker that was set up without a GitHub login shows "Tracker" as failed until you run its setup step once more and answer no again.

## "Nothing was checked" in place of "Check passed"

A run whose required gates all failed before the change too, or that has no gates, said "Check passed". It now says "Nothing was checked", also on open runs that the older version stored. Approving works as before.

- `get_run` of the MCP server answers `gates_passed: false` for such a run, and has the new field `gates_checked` (`all`, `part`, `none` or `unknown`). `Run.gates_checked` and `Run.only_too_large` are new in the REST API.
- **Update the workers too.** A worker of an older version does not say how many tests passed. The pages then say "Check did not fail" and not "Check passed", also for stored rounds, and automatic delivery waits for a person.
- A change above 5,000 lines is no longer sent back to the session. It waits for you after the review.
- A fix round that changed nothing is the last one.
- Automatic delivery: the rules of the decision have version 21 now. A change that was too large and got smaller, and a required gate in which every test was skipped, go to a person. An approval by hand asks first and names such a gate.
- Since version 22 of the rules, clearly fewer passed tests in a required gate and a changed Python environment of the gates go to a person too: [What Check compares](evaluate-a-run.md#what-check-compares).
- **Update the server first.** An older server does not know the warning about a changed Python environment of the gates, and an updated worker no longer lists that folder as hidden. With such a pair nothing says that it changed.
- The setup of a repo can run more than once in a run now: again before the gates when a session changed the installed packages. A setup command that fails the second time stops the gates of that round.
- A prompt run that had answered shows "Ended", not "Failed", when its worker restarts.
- The caches of the gates (for example `.pytest_cache`) are removed before each gate round, except folders that the base commit ignores already and Python environments. This needs an updated worker, and holds for runs that start after it.

## Approve a plan first in presets, templates and schedules

A saved preset, a template and a schedule can now hold [a plan step](plan-first.md). Nothing has one until a person ticks the box, so scripts and schedules are as before.

**If you go back to an older version,** the older server reads all presets, templates and schedules, but starts their runs **without a plan step**:

- Presets keep the box in a table of its own. It counts again after the next upgrade, also when the preset was changed on the older server. Its change log shows such a change without values.
- A template loses its box when somebody saves the settings on the older server.
- A schedule loses its box when somebody changes it on the older server. Switching it on or off keeps it.
- Runs that wait for a plan: decide or stop them before you go back.

## A kept patch of an approved plan needs an updated worker

A run with a [plan step](plan-first.md) and a [typed task](typed-task.md) keeps its change as a patch, and the commit has the line "A person approved a plan before the code was written." A worker that knows the plan step but is older than this line keeps the patch without it, and says nothing. Update the workers together with the orchestrator.

## A plan over several repositories needs an updated worker

A [workspace run](workspace-runs.md) with a plan step goes only to a worker of this version or newer. With older workers it waits in the queue, so no person approves a plan that the worker could not build.

## New runs on the page have a cost limit

**New run** now fills in a limit of $10 for a ticket run on one repo, also on an existing installation. You see it in the form before you start. Change it or switch it off in **Settings** > **Cost limit**, see [The default limit](ticket-runs.md#the-default-limit).

- Runs that exist, saved templates without a limit, presets, schedules, and requests to the API and MCP are as before.
- A run with a limit also stops when a session ended without a report of its cost (its runner restarted during a turn): that session counts with all the money it was given. **Raise and continue** goes on.
- With a limit, a fix after a paid review starts a new implement session that goes on with the conversation. Claude Code reads the conversation again, which costs extra. This is now normal for runs from the page.
- An older server on the same database keeps your default in **Settings**, also "off". It drops from a saved template that it held the default or had its limit removed when somebody saves the settings: that template then gets the limit of its preset and no default.
- Reload browser tabs that were open during the upgrade: the old page fills in no limit.

## A credential in a changed line waits for a person

The rules of the decision have had version 20 since then, because a run with what looks like a [credential in a changed line](evaluate-a-run.md#a-credential-in-a-changed-line) is never automatic: a run that was on its way to an automatic merge during the upgrade waits for a person.

## A pushed branch waits for a person

The rules of the decision have version 18 now, because a run whose [branch was pushed before the approval](evaluate-a-run.md#try-it-before-you-decide) is never automatic: a run that was on its way to an automatic merge during the upgrade waits for a person.

## A run started through MCP waits for a person

A Claude Code session can now [start runs](claude-code.md#start-a-run). Automatic delivery never delivers such a run. The rules of the decision have a new version: a run that was on its way to an automatic merge during the upgrade waits for a person, and `npm run delivery-numbers` counts the decisions of each version apart. **If you go back to an older version,** the older server does not know the mark: turn automatic delivery off while such runs are open.

## Docker is the main way to install

`compose.yaml` in the repository root starts the orchestrator and one worker: [Install with Docker](docker.md). Nothing changes for a systemd runner or for the two compose files in `deploy/`. The runner image now also has `gh` and `jq`, and its entrypoint takes `setup` as a command. Its entrypoint sets `BRT_WORKSPACE_ROOT` to `~/workspace` of the container only when that folder has `agent-docs/workflow.env` and neither the environment nor the env file name a workspace or repos. A derived image that already installs `gh` keeps working.

## The systemd unit of the runner changed

The units no longer have `RestrictSUIDSGID=yes`: with bubblewrap 0.13.1 it stops the gate sandbox. With `BRT_SANDBOX=require` (the default) the runner does not start; with `auto` it starts, and setup and gates run **without a sandbox**. If you set `auto` or `off` because of this error, remove that line from `runner.env` after the steps below.

A pull does not change a unit that is installed. On a worker with the user service, run these commands in the shell you use for the installation, because the unit takes `PATH` and the path of node from it. No other option is needed when `runner.env` exists; the file stays as it is.

```sh
deploy/install-runner.sh --apply
systemctl --user daemon-reload
systemctl --user restart brt-runner.service
```

The installer writes the whole unit again, so your own edits in it are lost: put them in a drop-in (`systemctl --user edit brt-runner.service`). For the system unit, copy the text that `install-runner.sh --system` prints, put your own changes back (for example `PATH`), then `sudo systemctl daemon-reload` and restart it. If you made an override with `RestrictSUIDSGID=no`, you can remove it after that.

## The first start makes two indexes

This version adds two indexes to the database for the [suggestions on the pages](suggestions.md). The first start makes them, and the server answers after that. This can take some seconds with a large database: 2.4 s with 2.17 GB that was already in the memory of the machine. A file that must first be read from a disk was not measured and takes longer. No row changes, and an older server keeps working with the indexes.

## Before you upgrade: `BRT_AUTO_DELIVERY=on` now merges

In earlier versions `BRT_AUTO_DELIVERY=on` was the default and meant only "not stopped". Now `on` ends shadow mode: the server delivers **and merges without a person** each ticket run that passes every check, for every repo that a person switched on and bound.

1. Look for `BRT_AUTO_DELIVERY` where you set the server's variables (the systemd unit or its environment file, the compose file).
2. If it is `on` and you do not want automatic merges, remove the line or set `BRT_AUTO_DELIVERY=shadow`. An older server does not know `shadow` and does not start with it, so set that value together with the upgrade.
3. If you want automatic merges, first open Settings and check which repos are switched on. Read [Automatic delivery](automatic-delivery.md).
4. `off` keeps its meaning: everything is stopped.

After the start, the server's log has one line when it runs with `on`, and Settings says which mode it is in. Upgrade the runners too: a runner that does not know how to write the comment of a merged run writes none.

## A repo in a project needs the switch of the project

Since the project level of automatic delivery, a run started for a [project](projects.md) is delivered automatically only when automatic delivery is on for that project too; a run for no project needs every project that holds its repo. After the upgrade no project is on, so **automatic delivery of every repo that is in a project stops**. It starts again for the runs of a project when a person switches that project on in **Settings > Automatic delivery > Projects**. A run that was already on its way to an automatic merge waits for a person after the upgrade, whatever its repo, because its decision used the older rules. New runs of repos in no project are as before.

The first start makes two tables of the database again (the automatic delivery setting and its log), in one transaction; no row is lost. With 200,000 lines in the log this took about 8 seconds; the server answers after it. The server's log then has one line about it. When the start is interrupted, the tables are as before and the next start does it again. Copy the database file while the server is stopped if you may want to go back.

**If you go back to an older version:** the older server opens the database and keeps every row. But it does not know the project level:

- It ignores the switch of a project. A repo that is on is delivered automatically also when its project is off. Before you go back, press **Stop all** or switch off the repos that a project holds back.
- It lets a plain save remove a repo from a project or delete a project, without a confirmation.
- It shows the switch of a project as a workspace named like the id of the project (`alpha-k3f9`), on but "not bound". It counts as off. You cannot switch it off there: the older server knows no workspace of that name and refuses the change.

After the next upgrade the switches of the projects count again. A repo that is gone from a project by then is taken off its confirmed members. **A repo that was removed and put back while the older version ran stays confirmed**, because the older version records nothing about it. If that happened, switch the project off and on again after the upgrade.

## Automatic delivery needs updated runners

The runner now checks, before each automatic delivery, that nobody closed or changed the change request. It says so with the capability `change_request_check`. **Until the runner of a machine is updated, no run on that machine is delivered automatically**, also not for the first time: the run waits in **To evaluate**, and the page says that the runner is too old. Nothing else changes for such a runner. Update the runners (step 2 above) and automatic delivery works again; no setting changes.

A workspace run can now be delivered automatically too, when every changed repo and its workspace are switched on. Its runner needs `workspace_merge` as well; a runner of this version has both. A workspace that you switched on before this version counts from the upgrade on: switch it off first when you do not want that.

The rules of the decision have a new version. A run that was on its way to an automatic merge during the upgrade waits for a person.

## A run where you stepped in needs your approval

After a request for changes, a message or an answer to an open decision, a run is no longer delivered automatically: a person approves it. This also counts for runs that are stored already, also where the text of an old message was not stored. The rules of the decision have a new version (16), so a run that was on its way to an automatic merge during the upgrade waits for a person. No setting changes. See [Automatic delivery](automatic-delivery.md).

## A delivery without a known result needs a person

When the server stopped to wait for a delivery and its result never came, no later delivery of that run is automatic any more. This also counts for runs that are stored already. The rules of the decision have a new version (9), so a run that was on its way to an automatic merge during the upgrade waits for a person. Upgrade the runners too: a late result counts only when it names its command, and an older runner may not send that. No setting changes. See [Automatic delivery](automatic-delivery.md).

## A review blocker that went to a fix round needs a confirmation

When a review blocker went to a fix round, the run is no longer delivered automatically, whatever the fix round changed, and an approval must confirm the blockers of that review. This also counts for runs that are stored already, so fewer runs qualify for automatic delivery than before. The rules of the decision have a new version (12; version 11 asked only when the fix round left the change as it was), so a run that was on its way to an automatic merge during the upgrade waits for a person. Reload browser tabs that were open during the upgrade: the old page does not send the confirmation, and the server refuses its approval of such a run. A script that approves runs must send `confirmed_disputes` for them. No setting changes. See [Evaluate a run](evaluate-a-run.md#a-blocker-that-may-still-be-open).

## A blocker of a review that was not used needs a confirmation

A review can be skipped (the implement session worked during it), stopped at the cost limit, interrupted, lost with its session, or end with a message that is no valid report. What it had found was thrown away then, and a clean review after it could deliver the run. Now the report is stored. When it has a blocker, or cannot be read, the run is no longer delivered automatically, and an approval must confirm it like a blocker that went to a fix round. The same counts for a blocker that stopped the run for a person (after the last fix round, or after a merge of a new base), once the person sent the run on. This also counts for runs that are stored already: the server reads their reviews when the machine connects. The rules of the decision have a new version (13), so a run that was on its way to an automatic merge during the upgrade waits for a person. Reload browser tabs that were open during the upgrade. No setting changes. See [Evaluate a run](evaluate-a-run.md#a-review-that-was-not-used).

## A preset can lower the checking of a run

A ticket run can have a [preset](presets.md). After the upgrade nothing changes by itself: a run without a preset has the checks it had, and a stored run counts as "Full". The rules of the decision have a new version (14), so a run that was on its way to an automatic merge during the upgrade waits for a person. Reload browser tabs that were open during the upgrade.

A browser tab from before the upgrade does not know the preset of a saved template. When it saves the settings, the server keeps the preset that the template has. A script that wants to remove it sends `"preset": null` in the template; leaving the field out keeps it.

An older server on the same database keeps the saved presets, their change log and the default of each project, but it does not know them. **It reviews every run, also a "Quick" one**, and it does not know that a run with instructions for the reviewer needs a person: before you go back, press **Stop all** if such runs are open and automatic delivery is on. It also drops the preset from the saved templates when somebody saves the settings.

## A run on another branch than expected waits for a person

The server now compares the branch that a machine prepared with the one it sent, or with the one the ticket gives (`<type>/<KEY>-<n>`). When they differ, the run is not delivered automatically, and the Evaluate page names both branches. Runners of every version make that name, so normal runs go on as before; a runner that ignores the name of a follow-up run is caught. This also counts for runs that are stored already. The rules of the decision have a new version (15), so a run that was on its way to an automatic merge during the upgrade waits for a person.

## A gate that cannot run on the base commit no longer excuses a failure

A gate that ends with `error` on the base commit (it timed out, its folder is not there, or a junit gate wrote no report) excused a later failure of that gate. Now the failure counts: the run gets its fix rounds and then waits for a person, who can use **Approve anyway…**. A gate that passes after the change is not affected. If a gate of a repo can never run on the base commit, correct its entry in `gates.json`, or give it `"required": false`. Stored runs keep their verdicts.

## A gate command that is not found or not executable is an error

A gate without a junit parser that ends with exit code 126 (not executable) or 127 (command not found) now has the status `error`, not `failed`. On the base commit it no longer excuses a later failure of that gate. It also counts as `error` elsewhere: automatic delivery stops for it, also when the gate is not required, and after a base merge the run waits for a person when the gate cannot run on the new base. A script that returns 126 or 127 as its own failure code is treated the same: give it another code. The new rule is in the runner, so upgrade the runners. Stored runs keep their results and verdicts.

## The runner now checks the gates of its repos

After the upgrade a runner runs the setup and the gates of each of its repos that has gates, one by one, while it is idle. This happens once per repo, and again when its entry in `gates.json` changes. It can take minutes per repo and uses the processor, the network (setup steps) and disk space under `<state>/runs`, but no slot, and it stops when a run arrives. The Fleet page and the New run page show the result; see [the gates check](gates-from-a-template.md#the-runner-checks-the-gates-by-itself). To switch it off, set `BRT_IDLE_DOCTOR=off` in the runner's environment before you restart it.

## The server container has a user id of its own

In both compose files the server now runs as user id 61000 and no longer as 1000, a number that accounts of a host also have. With `docker compose up -d --build` the new service `volume-owner` gives the database and the token file to it, and nothing is lost. See [Upgrade](docker.md#upgrade) and, for the way back, [Go back to an older version](docker.md#go-back-to-an-older-version).

**When your `compose.override.yaml`, or your changed `deploy/docker-compose.yml`, mounts a folder or volume at `/data` or `/enrol` for `orchestrator`, add the same mount for `volume-owner` before the upgrade:** see [A folder or volume of your own](docker.md#a-folder-or-volume-of-your-own). Without it the server does not start.

Do this only when you run the server image **without** these compose files, with `docker run` or a compose file of your own. Stop the server and change the owner once, with the same mounts as the server:

```sh
docker run --rm --user 0 --entrypoint chown -v <your database volume>:/data brt-orchestrator:local -R 61000:61000 /data
```

An install with Node and systemd does not change.

## The database files are readable only by the server's user

The server now sets its database file and the `-wal` and `-shm` files to mode 600 when it opens them. **A backup job, or `delivery-numbers-main.ts`, that runs as another Unix user can no longer read the database.** Run it as the user of the server or as root. The mode of the folder does not change. The start log warns when another Unix user can write that folder.

## The server records who changed what

New tables and columns are made at the start. `access-log` starts empty. For a machine that was enrolled before, it is "not recorded" who got its token until it gets a new one. A name typed for automatic delivery now shows as "shared login, typed “Ana”, not checked". To give each person a login: [users.md](users.md).

Nothing else changes for an installation without users: the same token works, and open logins stay. Over https a new login gets a cookie with another name.

## Going back to an older server

With Docker, first read [Go back to an older version](docker.md#go-back-to-an-older-version): the owner of the database can have to change.

The server keeps at most about 100 refused events per run as rows and then stores one mark in their place (table `runner_marks`). A server from before this table does not know the marks. When you go back to one, it never acknowledges new events of the runs with about 100 or more refused events. Nothing is lost: it stores the events, the runner keeps them in its spool and sends them again at each reconnect. The spool empties after you upgrade the server again. Other runs are not affected.

An older server does not know users or `shared-login off`. While it runs, users cannot log in, the shared token works even when it was switched off, and a user whose login is open stays in. So before you go back, make a new shared token (`ui-token`), or change `BRT_UI_TOKEN` when it is set. After the next upgrade, logins that the older server made do not count: log in again. It also writes no access log, and a machine token that it made is "not recorded" afterwards. It keeps the names that are stored on runs, writes none itself, and does not end a claim: after the next upgrade a run that waits can still show an old one until somebody takes it over or evaluates it.

A server from before [schedules](schedules.md) does not know that a schedule started a run. With automatic delivery on, it can deliver a scheduled run that reaches its decision there without a person. **Finish or discard the scheduled runs before you go back**, or press **Stop all** first.

A server from before the [plan step](../architecture/run-pipeline.md#plan-step) does not know that a run has one, and builds it without asking a person: a run that is still in the queue is started, and a run that the cost limit stopped while it was planned goes to implement when the limit is raised. **Stop every run with a plan step that is not finished before you go back.** After the next upgrade such a run that an older server built is held: nothing of it is checked or delivered, it goes to `needs_attention` with the reason, and you stop it.

A server from before the [other coding agents](coding-agents.md) has Claude only. It does not read the agent of a run, so it starts a queued run of Grok Build or opencode with Claude. A server or worker that knows Grok Build and not yet opencode does not take a run with opencode. **Finish or stop the runs with another agent first, above all the ones in the queue.** Saved templates lose their agent and start runs with Claude. A template that also has a model of the other agent then asks Claude for that model: remove the model or delete the template. The default agent stays stored and counts again after the next upgrade.

## After a restore from a backup

**First, before you start the server:** `node packages/server/src/main.ts after-restore` with the `BRT_DB` of the restored file. A copy brings back old logins, tokens, machines and switches. The command ends every login, stops all automatic delivery, and prints the users and machines with the time of their tokens, the state of the shared login and of its token, and the last change of the webhook URL. Compare that with what you know, and do again what was replaced or disabled since the copy: `ui-token` (or another `BRT_UI_TOKEN`), `shared-login off`, `user token`, `user disable`, `machine-token`, `machine-disable`. Do not give the id of a user who was added after the copy to another person. Then start the server; a person starts automatic delivery again on the Settings page. Nothing notices a restore without this command.

A restored database does not know what the runners did after the copy was made. For a run that was delivered again since, the runner has seen later delivery commands than the server.

- **The run says that events are missing.** When a runner connects, the server compares its events with what the runner can still send. What was made after the copy and is gone is said once, in the transcript and as a warning on the Evaluate page. A gate result, a refused command or a commit can be among it. A person decides about every later delivery of that run and every later merge into the base branch, also of a revert. A base merge (the new base into the run branch) that was already open goes on, as it works in the run workspace only: the checks run again, and then the delivery waits for a person. No new one starts.
- **A session that ended since** is closed on the server. A run that waited for it needs attention, and one request for changes starts the new work.

- **You approve the same change that was delivered since, and it was the only delivery command since the copy:** the runner looks at the pull request and its branch. Open and unchanged, or merged: the run says delivered, and nothing is pushed. Closed, or its branch deleted: a new pull request is opened. A commit of somebody else on the branch: the push is refused, and the run needs attention.
- In every other case the next delivery of such a run is refused at once: nothing is pushed and the forge is not called. The run needs attention, and the reason says that the server may have been restored from a backup.
- Look on the forge for what was delivered or merged since the copy, then approve. One approval is enough, and BRT does not merge what it opens. No later delivery of that run is automatic.
- **A merge or a revert** that was done since the copy is found: the run or the revert says merged, and nothing is merged twice. One that the runner has seen and did not finish goes to a person.
- **The merge of a new base into the run branch** is found too. The gates then run again on the clone. The review is not started again by itself, so the run needs attention.
- **A session** (implement, fix, review) that the runner has already started is not started again for the same command. The run needs attention, and the reason says that the runner has already seen the command. Look at the change, then request changes or approve.
- **A pull request that somebody closed since the copy**, or whose branch is deleted: the approval opens a new one.
- This needs a runner of this version. With an older one the server does not say what is missing, and that runner sends the later events of the run again at every reconnect. An older one also leaves a merge, a revert, the gates or a session waiting for an answer that never comes. It can also answer with the result of the earlier change, so the run can say delivered for a change that is not on the forge.

## Older terminal-session hooks

Installs from before the command hooks used HTTP hooks on `127.0.0.1:7411` with `BRT_HOOK_SECRET`. After you upgrade the runner, run `deploy/install-runner.sh --hooks --apply` again to replace them; see [terminal-sessions.md](terminal-sessions.md).
