# Deploy the orchestrator

For a server and workers on different machines, follow [Set up BRT for a team](team.md) step by step; this page has the details.

The orchestrator is one Node process with one SQLite file. It serves the web UI, the HTTP API, the live feed for browsers and the hub that runners dial. It never runs an LLM itself.

## With Node

```sh
npm ci
npm run build -w @brt/web
export BRT_DB=/var/lib/brt-orchestrator/orchestrator.sqlite
npm start -w @brt/server
```

- Set `BRT_DB` to an absolute path in every shell that runs a server command; its default is relative to the folder a command runs in.
- The server listens on `127.0.0.1:7400`. For workers on other machines set `BRT_HOST=0.0.0.0` (or the address of your private network), and for a browser on another machine list the name or address you type in `BRT_ALLOWED_HOSTS`.
- Without `packages/web/dist` the server runs the API only; build the web UI first.
- The database holds every event of every run. Back up that one file to keep the history. Only the Unix user of the server can read it (mode 600), so run the backup as that user or as root.

## Docker

For the orchestrator and one worker on the same machine, take [Install with Docker](docker.md). To run only the orchestrator in a container:

```sh
docker compose -f deploy/docker-compose.yml up --build -d
docker compose -f deploy/docker-compose.yml logs orchestrator      # the access token, at the first start
docker compose -f deploy/docker-compose.yml exec orchestrator node packages/server/src/main.ts enrol worker-1 --labels gpu
```

The server runs in the container as user id 61000. The service `volume-owner` gives the database volume to it before each start, also after an upgrade: see [The user of the server](docker.md#the-user-of-the-server).

By default the container publishes the port on `127.0.0.1` only. To reach it from a VPN, set `BRT_PUBLISH` to the VPN address with the port (for example `100.64.0.5:7400`) and list the name you type in the browser in `BRT_ALLOWED_HOSTS` (see the comments in `deploy/docker-compose.yml`).

Messages of the server name commands that start with `node packages/server/src/main.ts`. Here, run them in the container: put `docker compose -f deploy/docker-compose.yml run --rm --no-deps orchestrator` before the command. It also works when the server does not start. This file does not set `BRT_COMPOSE`, because the commands of `compose.yaml` would not work with it.

The compose file mounts a volume for the database, binds `0.0.0.0` inside the container and sets `BRT_ALLOW_INSECURE_WS=1`, because the process sees the Docker bridge, not loopback. Read the comments in [`deploy/docker-compose.yml`](../../deploy/docker-compose.yml) before you publish the port wider.

## Login

At its first start the server makes an access token for the web UI and prints it once in its log. Keep it: you log in with it. **With Docker, write `.env` before the first start.** A change in it makes a new container, and the log with the token is gone with the old one; the token itself goes on working. The server keeps only a hash. The browser keeps a login cookie for 30 days.

- Lost the token, or it may have leaked: `node packages/server/src/main.ts ui-token` makes a new one and ends every shared login. With `deploy/docker-compose.yml`: `docker compose -f deploy/docker-compose.yml run --rm --no-deps orchestrator node packages/server/src/main.ts ui-token`.
- `BRT_UI_TOKEN` sets the shared token from the environment instead.
- `BRT_AUTH=off` turns the login off. Only on a single dev machine, and not possible while there are users.
- The server can know several users, each with a token of their own and then knows who did what: [Give each person a login](users.md).

**Server and runner on one machine.** Run them as two Unix users: a run then cannot reach the database, which decides who can log in. One Unix user for both is allowed. Then keep the sandbox on, give the database a folder of its own, and set `BRT_DB` in the environment of the runner too, so that sessions and gates do not see that folder. A run without the sandbox controls the login and can read `BRT_UI_TOKEN`.

The full rules (proxies, per-address login limit, metrics token) are in [security.md](../reference/security.md#login-and-the-web-ui).

## TLS

The orchestrator speaks HTTP. TLS stops in front of it, and the runner and the browser then use `wss://`.

- **Reverse proxy.** Caddy or nginx terminates TLS and forwards to `127.0.0.1:7400`. Set `BRT_TRUST_PROXY=1` and `BRT_TRUST_PROXY_FROM` to the proxy (`127.0.0.1,::1` when it runs on the same machine). Open the UI at `https://orchestrator.example`. The feed follows the page, so it is `wss://`. Point the runner at `wss://orchestrator.example`. A direct client cannot claim to be https once `BRT_TRUST_PROXY_FROM` is set.

  ```
  orchestrator.example {
    reverse_proxy 127.0.0.1:7400
  }
  ```

- **Tailscale.** `tailscale serve --bg https / http://127.0.0.1:7400` (or `tailscale cert`) gives a name such as `https://machine.tailnet.ts.net`. Use that name as the runner's `wss://` hub URL. Tailscale encrypts the path and terminates TLS on the machine, again forwarding to loopback.

`ws://127.0.0.1:7400` on one machine stays allowed. A name that only looks local (`localhost.localdomain`, `127.0.0.1.example`) is refused: the check does not resolve DNS. `BRT_ALLOW_INSECURE_WS=1` allows plaintext beyond loopback; the runner and the server log it at start. Docker sets that opt-in because the process binds `0.0.0.0` and sees the docker bridge, not loopback, even when the published port is `127.0.0.1`. Do not publish that port on a wider address without the proxy or Tailscale above; then set `BRT_ALLOW_INSECURE_WS=0` in `deploy/.env` so a direct plaintext client is refused. With `compose.yaml`, which also runs a worker, keep the opt-in: see [Behind a TLS proxy or a VPN](docker.md#behind-a-tls-proxy-or-a-vpn).

## Health check and metrics

`GET /api/health` answers 200 with `{ "ok": true, "protocol": <PROTOCOL_VERSION> }`. It does not touch the database and follows the same Host and Origin rules as the other `/api` routes, so a check from another host name needs that name in `BRT_ALLOWED_HOSTS`.

`GET /metrics` gives Prometheus metrics with the login cookie or with `Authorization: Bearer $BRT_METRICS_TOKEN`. The list of metrics is in [rest-api.md](../reference/rest-api.md#health-and-metrics).

## Notifications

In **Settings** set a webhook URL to get a `POST` when a run starts to wait for you or ends, and the public URL of the UI so the notification links to the run. The body is in [rest-api.md](../reference/rest-api.md#notifications).

## Next

- [Add a worker](add-a-worker.md).
- A worker in a container: [runner-image.md](runner-image.md).
- Upgrading: [upgrading.md](upgrading.md). Upgrade the orchestrator before the runners.
