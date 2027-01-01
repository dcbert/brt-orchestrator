# Other coding agents

BRT works with Claude, through Claude Code. A worker can also have a second agent: **Grok Build**, the coding agent of xAI. You choose the agent for each run.

**Grok Build in BRT is experimental.** This is the first version: it does fewer kinds of runs than Claude, and it had no long trial.

| | Claude | Grok Build (experimental) |
|---|---|---|
| Runs | All | [Typed tasks](typed-task.md) only. No issues or tickets, prompt runs, workspace runs or schedules |
| On a worker | Always | Only when you add it, see below |
| Login | Claude Code login or API key | Your own account at xAI |
| Cost limit | [Cost limit](../architecture/run-pipeline.md#cost-limit) | The same, see [Limits](#limits) |

Your gates, the evaluation and the approval are the same for both.

## Add Grok Build to a Docker worker

The images of BRT have Claude only. BRT does not pass on the program of another company, so you build the image on your machine, and the build downloads Grok Build from xAI.

Name the agents in `.env`, next to `compose.yaml`, build the worker again and log in:

```sh
printf '\n%s\n' 'BRT_AGENTS="claude grok"' >> .env
docker compose build worker
docker compose run --rm --no-deps worker setup
docker compose up -d
```

- When the line is there already, change it. It is kept at every upgrade.
- For `deploy/docker-compose.runner.yml` the file is `deploy/.env`. Without Compose: `docker build -f deploy/Dockerfile.runner --build-arg BRT_AGENTS="claude grok" -t brt-runner:local .`
- Claude is always in the image, also when you leave it out of the list. An unknown name stops the build.
- The image shows about 0.3 GB more in `docker image ls`, measured on amd64. The image for arm64 was not tried.
- The version is fixed, 1.0.122, and the build checks it against a fixed checksum. It does not update itself: a new version comes with an upgrade of BRT.

To remove it, delete the line and build again. The login stays in the volume of the worker until you delete it: `docker compose run --rm --no-deps --entrypoint rm worker -rf /var/lib/brt/.grok`.

## Log in

The setup step asks for the Grok Build login after the one of Claude Code. It prints a link and a code: open the link in a browser on any device and type the code. You can answer no and run the step again later; Claude runs do not need it.

The login is in the folder `~/.grok` of the worker, in Docker in the volume `brt_worker-home`. It is never copied into an image and never sent to the orchestrator. Access to xAI lasts some hours at a time, and the worker renews it. When it cannot, for example after you ended the login at xAI, log in again:

```sh
docker compose run --rm --no-deps --entrypoint grok worker login --device-auth
docker compose restart worker
```

> **Warning:** you choose the login that your worker uses, and you are responsible for it. Read the current terms of xAI before you start. All typed tasks with Grok Build on this worker use this login, also the ones that other people start.

## Add Grok Build to a worker without Docker

For a worker that runs [as its own user](add-a-worker.md#run-it-as-its-own-user), with its code in `/opt/brt-orchestrator`:

```sh
sudo /opt/brt-orchestrator/deploy/worker-agents.sh /usr/local/bin grok
sudo -u brt -H env GROK_DISABLE_AUTOUPDATER=1 grok login --device-auth
sudo systemctl restart brt-runner.service
```

For a worker that runs as you, from your checkout of BRT:

```sh
sudo deploy/worker-agents.sh /usr/local/bin grok
grok login
systemctl --user restart brt-runner.service
```

The script installs the version that BRT was tried with, after a check of its checksum. The runner looks for `grok` on the `PATH` of the service, then for `~/.grok/bin/grok`, where the installer of xAI puts it. For another place set `BRT_GROK_BIN` to the absolute path of the program. An install of your own can also be newer than the one BRT was tried with.

## Choose the agent

- **For one run:** open **New run**, choose **Type the task**, then pick the agent in the field **Agent**.
- **For all runs:** in **Settings**, **Default agent**. A run that names no agent takes it; one that names a model and no agent uses Claude. When the default is Grok Build, a run that it cannot do takes Claude.

A run with Grok Build starts only on a worker that has it and is logged in. Without such a worker the run waits in the queue.

## Limits

- **The cost limit holds during a turn.** The runner adds up the cost that xAI tells with each answer, and stops the turn at the limit. As with Claude, the last model call can go above it. When xAI does not tell the cost of an answer, a run with a limit stops at the latest before the next message. **Raise and continue** goes on in a new session, and the old one counts with all the money it was given.
- **After an interrupt** xAI can go on with the answer for some minutes. Until its cost is known, it counts as much as the dearest answer of the session.
- **A restart of the worker during a review** leaves the run in **Needs attention**. Open the run and decide there how it goes on.
- **Typed tasks only**, as in the table above.
- **Your prompts and code go to xAI**, not to Anthropic: see [What goes out](../reference/security.md#what-goes-out).
