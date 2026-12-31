# Set up BRT for a team

This page sets up the server on one machine and a worker on another, with TLS and a login for each person. For one person on one machine, take the [quick start](quick-start.md).

It uses Docker on both machines and [Caddy](https://caddyserver.com) as the TLS proxy on the server machine. Write your own names in place of `brt.example.com` and `worker-1`.

**Before you give access to a team, know two things:**

- **There are no roles.** Every person with a login can see every run, approve and stop runs, enrol machines, make MCP tokens and change the settings. Projects are views and protect nothing.
- **The server trusts the worker.** The results of the checks, the change that you see and the costs are what the worker reports. Whoever controls the worker machine can fake them. Read [what the server takes from a worker](../reference/security.md#layers).

## What you need

| Machine | Needs |
|---|---|
| Server | Linux, [Docker](docker.md#what-you-need), `git`, a DNS name that the persons and the worker can reach, and the ports 443 and 80 for Caddy. |
| Worker | Linux, Docker, `git`, and a way out to the server on port 443. The worker opens the connection, so it needs no open port. |

Get the code on both machines, in the same version:

```sh
git clone https://github.com/dcbert/brt-orchestrator
cd brt-orchestrator
```

## On the server machine

**1. Build the server, and read the address of its Docker network.** The proxy reaches the container from this address.

```sh
docker compose -f deploy/docker-compose.yml up --build --no-start
docker network inspect brt_default --format '{{(index .IPAM.Config 0).Gateway}}'
```

**2. Write `deploy/.env`** before the first start, with the address that the command printed:

```sh
BRT_ALLOWED_HOSTS=brt.example.com
BRT_TRUST_PROXY=1
BRT_TRUST_PROXY_FROM=172.18.0.1
BRT_ALLOW_INSECURE_WS=0
```

The last line makes the server refuse a connection that did not come through TLS. The port 7400 stays on `127.0.0.1`: do not publish it. After `docker compose down` the address of the network can change; then correct it here.

**3. Start it, and keep the login token.** The log shows the token once. A later change in `deploy/.env` makes a new container, and the log of the old one is gone.

```sh
docker compose -f deploy/docker-compose.yml up -d
docker compose -f deploy/docker-compose.yml logs orchestrator
```

**4. Put Caddy in front of it.** This is the whole `Caddyfile`:

```
brt.example.com {
	reverse_proxy 127.0.0.1:7400
}
```

Caddy gets a public certificate by itself when the name is public. For a name inside your company, use a certificate of your company, or `tls internal`, and [let the worker trust it](runner-image.md#a-certificate-of-your-company). Another proxy must pass the `Host` header and WebSocket connections, and set `X-Forwarded-For` and `X-Forwarded-Proto`.

Open `https://brt.example.com` and log in with the token. In **Settings**, set the public URL to this address.

**5. Give each person a login, then switch the shared token off.** `user add` prints the token of that person once. Send it over a safe channel.

```sh
docker compose -f deploy/docker-compose.yml run --rm --no-deps orchestrator node packages/server/src/main.ts user add ana "Ana Rossi"
```

When one person has logged in with an own token:

```sh
docker compose -f deploy/docker-compose.yml run --rm --no-deps orchestrator node packages/server/src/main.ts shared-login off
```

More: [Give each person a login](users.md).

**6. Enrol the worker.** The command prints a token for this machine and the address for the worker.

```sh
docker compose -f deploy/docker-compose.yml run --rm --no-deps orchestrator node packages/server/src/main.ts enrol worker-1
```

When your proxy does not listen on 443, add its port to the address.

## On the worker machine

**1. Write the env file of the worker,** outside the clone. The user id 10001 is the user inside the container.

```sh
sudo install -d -m 755 /etc/brt
sudo install -o 10001 -g 10001 -m 600 deploy/runner.env.example /etc/brt/runner.env
sudoedit /etc/brt/runner.env
```

Fill in the three values that `enrol` printed: `BRT_SERVER_URL`, `BRT_RUNNER_TOKEN` and `BRT_MACHINE_ID`. Then tell Compose where the file is, so that you need not write it before each command:

```sh
echo BRT_ENV_FILE=/etc/brt/runner.env >> deploy/.env
```

**2. Build the worker and check it.** On a host with AppArmor, such as Ubuntu, load [the profile](runner-image.md#start-a-worker) first.

```sh
docker compose -f deploy/docker-compose.runner.yml build
docker compose -f deploy/docker-compose.runner.yml run --rm runner setup
docker compose -f deploy/docker-compose.runner.yml run --rm runner doctor
```

**With a certificate of your company,** make [your own worker image](runner-image.md#a-certificate-of-your-company) before these commands. Then set `COMPOSE_FILE` as that section says and leave out `-f deploy/docker-compose.runner.yml` in every command here: with it, the worker starts without the certificate.

The setup step asks for the git name, the logins and the repos. They belong to the worker, not to a person: every run on this worker uses them. The commits have this git name, and the pull requests come from this GitHub login. Give the worker [a token for only its repos](docker.md#a-fine-grained-token).

**3. Start it.**

```sh
docker compose -f deploy/docker-compose.runner.yml up -d
docker compose -f deploy/docker-compose.runner.yml logs runner
```

The log says `connected to wss://brt.example.com/hub`. **Fleet** shows `worker-1` as online. Then add [gates](gates-from-a-template.md) for the repos and start a run.

## Who can see and approve what

| | Every person with a login |
|---|---|
| See | All runs of all repos, with their changes and transcripts |
| Start, stop, request changes, approve | Any run, also one that another person started |
| Enrol and remove machines, change settings | Yes |
| Read the logins of the worker | Not on the page. They stay on the worker machine |

BRT does not ask for a second person: who started a run can approve it. When your team needs that, set it as a rule of the branch on GitHub. The page and the access log show who started, approved and stopped a run: [See who did what](users.md#see-who-did-what).

## When the worker is offline

The server shows a worker as offline at once when the connection closes, and after about 45 seconds when it only goes silent.

| | What happens |
|---|---|
| A run that is working | The connection is lost, but the worker is running: it goes on, stores its events and sends them when it is connected again. The page shows the old state until then. |
| A new run | It waits in the queue and says `machine worker-1 is offline`. It starts by itself later, or on another worker that has the repo. |
| Approve, request changes, a message | Refused with the same words. The change is on that worker, so another worker cannot take over. |
| The worker was stopped or restarted | Its sessions end. A ticket run whose session ended needs attention and can go on. A prompt run is discarded. |
| The machine is lost | Runs that were not delivered are lost with it. What was pushed is on GitHub, and the history of the runs is on the server. |

## Tested

On 28 December 2026: these files as two Compose projects on separate Docker networks of one machine, with Caddy between them, a certificate of its own authority, two users, a typed task that one person started and the other approved, and a worker whose network was cut for 55 seconds during a run. The model was scripted. Not tested: two real machines, a public certificate, and a real Claude or GitHub login in this setup.

## Next

- [Back up the database](docker.md#back-up-the-database). `deploy/database.sh` uses `compose.yaml`; for this install, set `COMPOSE_FILE=deploy/docker-compose.yml` before it.
- [Upgrade](upgrading.md): the server first, then the workers.
- [What goes out](../reference/security.md#what-goes-out): the hosts that BRT talks to.
