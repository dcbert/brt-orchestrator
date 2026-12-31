# Login and users

How to set users up is in [Give each person a login](../guides/users.md). The commands are in [Command line](../reference/cli.md).

**There are no roles.** Every person who can log in can see, start, approve and stop everything, and can change every setting and machine. A user tells BRT **who** did something. It gives or takes no right.

## Kinds of access

| Access | For | Made by |
|---|---|---|
| User token | A person. The login names the user | `user add`, a command on the server |
| Shared token | Everybody who knows it. The login names nobody | The first start of the server, or `BRT_UI_TOKEN` |
| Machine token | A runner. Works only on `/hub` | Enrolment, see [Fleet](fleet.md) |
| MCP token | A Claude Code session of a person. Works only on `/mcp` | The person, in the Settings |
| Metrics token | `GET /metrics` only | `BRT_METRICS_TOKEN` |

BRT stores only hashes of tokens that it makes. A token is shown once. Users can be managed only with commands on the server. **No route adds, changes or lists them,** so a browser login cannot give itself more access.

## Login

- `POST /api/login` compares the hash and sets a cookie with a random id: `HttpOnly`, `SameSite=Strict`, 30 days. Over https it has the name `__Host-brt_session` and is `Secure`.
- The server stores only a hash of the id, so a copy of the database gives nobody a login. The exception is a short `BRT_UI_TOKEN`: it can be guessed from its hash.
- After 10 wrong tokens in 10 minutes, an address is blocked for 10 minutes. Behind a proxy that the server does not trust, all people have one address.
- A login counts only while the token that made it is still the current one and the user is not disabled. A new shared token ends the shared logins only.
- The check has one place, [`request-login.ts`](../../packages/server/src/http/request-login.ts). It runs before the body of a request is read, **and again after that**, because a login can end in between. Open feeds are checked every 5 seconds.
- If the database cannot be read, a request gets 503 and not a login.

**`BRT_AUTH=off`** switches the login off, for one person on one machine. The server does not start with it while an enabled user exists. Automatic delivery is then never on.

**The shared login stays on** after users were added, until somebody runs `shared-login off`. While it is on, a disabled user who knows the shared token still gets in.

## Who did it

The server takes the actor from the login of the request, **never from the body**. The run keeps who started it. Evaluations, stops, messages, cost limits and reverts keep who did them. Pages show the id next to the name. A runner cannot write an actor.

For the shared login a name that a person typed is shown as "shared login, typed '...', not checked".

**A claim** ("Ana is looking at this") is a sign and **not a lock**. Everybody can take it over or approve. It ends when the run no longer waits.

## Access log

Most actions of a person that change something write a line: time, actor, action, target. It covers machines, settings, automatic delivery, projects, runs, schedules, users and tokens. The table only grows.

- For machines, settings, automatic delivery, projects and the start of a run, the login check, the change and the line are **one transaction**. No line means no action. Three actions go on when their line cannot be written: "Stop all", and the stop and the interrupt of a run.
- It never holds a token, the webhook URL or the text of a message. No route reads it. `access-log` on the server prints it.
- It is a record and not a proof. Whoever can write the database can change it.
- Changes of the memory have a log of their own.
- **No line:** a new priority, a claim, the "Looked at" mark, and a ticket comment that is sent again.

## When a person leaves

`user disable` ends the logins and MCP tokens of the user. A schedule that runs for the user is switched off. **It does not stop runs, machines or automatic delivery,** because work of other people can run there.

A login can make access that lasts longer than itself. So the command prints what the user leaves behind, each with the next step:

1. the shared login, while it is on,
2. machines whose token the user got or that the user enabled,
3. the webhook URL and the public URL. **Set the webhook URL again,** because the page shows it masked and two addresses can look the same,
4. switches and bindings of automatic delivery,
5. runs that are not finished, and reverts.

Not on the list: memory notes, templates and presets of the user. A run on a worker without the sandbox can also have read the token of the runner, and no list shows that.

**After a restore** of the database, run `after-restore` before the server starts. A backup brings back old logins, tokens and switches. The command ends every login, stops automatic delivery, switches schedules off, and prints what must be done again. Without it, nothing notices that old logins, tokens and switches came back.

## Transport

The server and the runner speak plain HTTP and WebSocket. TLS ends in a proxy in front, or in Tailscale. See [Deploy the orchestrator](../guides/deploy-orchestrator.md).

- A runner refuses to start with a `ws://` address that is not loopback. The check looks up no DNS name, so only `127.0.0.0/8`, `::1` and `localhost` count.
- The server refuses a feed or a runner from another machine without TLS.
- `BRT_ALLOW_INSECURE_WS=1` allows both, with a warning in the log. It does not count for an MCP token.
- Headers of a proxy count only with `BRT_TRUST_PROXY`, and only from the addresses in `BRT_TRUST_PROXY_FROM` when it is set.
- `Host` and `Origin` are checked on every `/api` route and on the feed.
- A login from another machine over plain HTTP gives a warning and is **not** refused.

## What stays open

| Threat | What remains |
|---|---|
| A user token leaks | Until somebody replaces it, the thief is that user. There is no second factor |
| A disabled user has a page open | Up to about 5 seconds of the feed, or 15 when the database cannot be read |
| Two people share a token | They are one user |
| A program under the same host name, on another port | A cookie belongs to a host and not to a port. Use a host name only for BRT |
| A run on the machine of the server, same Unix user, no sandbox | It can read and change the database, and so controls the login. Use two Unix users |
| A copy of the database | It holds every prompt, the webhook URL and who did what. A short `BRT_UI_TOKEN` can be guessed from its hash |
| An older server on a newer database | Users cannot log in. The shared token works again, even when it was switched off, and nothing is logged |
