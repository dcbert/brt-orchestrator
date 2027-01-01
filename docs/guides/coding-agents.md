# Other coding agents

BRT works with Claude, through Claude Code. A worker can also have other agents: **Grok Build**, the coding agent of xAI, and **opencode**, an open source agent that works with a model of your choice, also one on your own machine. You choose the agent for each run.

**Grok Build and opencode in BRT are experimental.** This is the first version: they do fewer kinds of runs than Claude, and they had no long trial.

| | Claude | Grok Build (experimental) | opencode (experimental) |
|---|---|---|---|
| Runs | All | [Typed tasks](typed-task.md) only. No issues or tickets, prompt runs, workspace runs or schedules | The same as Grok Build |
| On a worker | Always | Only when you add it, see below | Only when you add it, see [opencode](#opencode) |
| Login | Claude Code login or API key | Your own account at xAI | None. You name one model service, with a key when it wants one |
| Cost limit | [Cost limit](../architecture/run-pipeline.md#cost-limit) | The same, see [Limits](#limits) | The same, with the prices that you set |

Your gates, the evaluation and the approval are the same for all.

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

## opencode

opencode asks one model of one service, which you set for the worker. The service must speak the chat completions of OpenAI with tool calls: a local server such as llama.cpp, vLLM, Ollama or Strata, or a hosted one.

| Variable of the worker | Value |
|---|---|
| `BRT_OPENCODE_URL` | The address up to the part before `/chat/completions`, such as `http://127.0.0.1:8080/v1`. `http` works only for this machine and private networks, also Tailscale: with `http` to a public address your code and the key could be read on the way, so the runner refuses it. Use `https` there |
| `BRT_OPENCODE_MODEL` | The name of the model, as the service lists it |
| `BRT_OPENCODE_PRICES` | `free`, or three prices in USD per million tokens: `input,cached,output`, such as `2.5,0.25,10` |
| `BRT_OPENCODE_KEY_FILE` | Only when the service wants a key: the full path of a file that holds just the key, with mode 600. It must be below the home folder of the worker or its state folder, which no run can see, and not in a folder that runs can read, such as `~/.cache` or the run folders |

**Look up the prices yourself and keep them up to date.** The service does not tell the cost of an answer, so the runner computes it from the tokens and these prices. **A wrong price makes the cost limit wrong:** with a price that is ten times too low, a run can spend ten times its limit. BRT cannot notice that. With `free` every run costs $0 and the limit never stops one.

**In a Docker worker**, in `.env` next to `compose.yaml`:

```sh
BRT_AGENTS="claude opencode"
BRT_OPENCODE_URL=http://192.168.1.20:8080/v1
BRT_OPENCODE_MODEL=my-model
BRT_OPENCODE_PRICES=free
BRT_OPENCODE_KEY_FILE=/var/lib/brt/.config/brt/opencode.key
```

Then build the worker again and run the setup step. It asks for the key and stores it in the volume of the worker:

```sh
docker compose build worker
docker compose run --rm --no-deps worker setup
docker compose up -d
```

Inside a container `127.0.0.1` is the container itself. Give the address of the machine in your network, and let the service listen there. The image gets larger: opencode adds about 0.3 GB, and with Grok Build too it has 2.02 GB in `docker image ls` (measured on amd64). In that image the check of the worker found opencode 2.7.0 ready; a whole run was tried only in a worker without Docker. An image for arm64 was not built.

**In a worker without Docker**, put the variables in the env file of the worker, install the program and restart the worker:

```sh
sudo deploy/worker-agents.sh /usr/local/bin opencode
systemctl --user restart brt-runner.service
```

The script installs version 2.7.0, which BRT was tried with, after a check of its checksum. The runner looks for `opencode` on the `PATH` of the service, then for `~/.opencode/bin/opencode`, where its own installer puts it. For another place set `BRT_OPENCODE_BIN` to the absolute path. Another version can read its configuration in another way, and then the limits below are not certain.

**What of opencode is off.** The runner writes the configuration for each session. Your own configuration, logins and plugins of opencode are not read. In the repo, `.opencode`, `opencode.json` and `opencode.jsonc` are not loaded, since plugins there are programs. Also off: MCP servers, skills, subagents, web tools, sharing, updates and the download of the list of models. From the repo it loads `AGENTS.md`, or `CLAUDE.md` when there is no `AGENTS.md`, and the `AGENTS.md` of a folder in which it reads a file.

**The worker is ready** when the service answers `GET <address>/models`, takes the key and lists the model. The runner asks this every minute. When your local server is off, runs with opencode wait in the queue.

## Choose the agent

- **For one run:** open **New run**, choose **Type the task**, then pick the agent in the field **Agent**.
- **For all runs:** in **Settings**, **Default agent**. A run that names no agent takes it; one that names a model and no agent uses Claude. When the default is another agent, a run that it cannot do takes Claude.

A run with Grok Build or opencode starts only on a worker that has it and where it is ready. Without such a worker the run waits in the queue. A run with opencode can name only the model that its worker has.

## Limits

For Grok Build; what is different for opencode is at the end.

- **The cost limit holds during a turn.** The runner adds up the cost that xAI tells with each answer, and stops the turn at the limit. As with Claude, the last model call can go above it. When xAI does not tell the cost of an answer, a run with a limit stops at the latest before the next message. **Raise and continue** goes on in a new session, and the old one counts with all the money it was given.
- **After an interrupt** xAI can go on with the answer for some minutes. Until its cost is known, it counts as much as the dearest answer of the session.
- **A restart of the worker during a review** leaves the run in **Needs attention**. Open the run and decide there how it goes on.
- **Typed tasks only**, as in the table above.
- **Your prompts and code go to xAI**, not to Anthropic: see [What goes out](../reference/security.md#what-goes-out).

For opencode:

- **The cost** comes from your prices. An answer without a number of tokens counts as one whose cost is not known, as above.
- **After an interrupt** the runner ends the request to a `free` model, so that the model has time for your next message. An answer that costs money is read to its end, to know its cost. A service that answers one request at a time then lets your next message wait.
- **A service that fails** is asked five times in a row, in about half a minute. Then the turn ends with an error.
- **The size of the context** comes from the list of models, when the service tells it there. Without it opencode does not know when to shorten a long conversation, and asks for answers of at most 32,000 tokens, which a service with a lower limit can refuse.
- **Images** that opencode reads go to the service inside the request. BRT refuses a request with the address of an image or a video, since the service would load that address itself.
- **A change that adds or changes an `AGENTS.md` below the top folder**, or a new `.opencode`, `opencode.json` or `opencode.jsonc`: the review does not load it. The log of the run names it. When the change makes such a file as a link, the review does not start. Links that the repo had before are fine.
- **Your prompts and code go to the service that you set.**
