# Web UI, automation and interfaces

This page is about the web page and the smaller parts around it. The rules for its look are in [Design of the web UI](../development/ui-design.md).

## Rule for every view

**A view only reads.** No picture, count, suggestion or mark moves a run, judges a gate or reaches a decision. An approval, a refusal and a stop always come from a person who presses a button, and the server checks them again.

## Feed

The browser holds one WebSocket, `/api/feed`. It gets every run and every machine, then each change. Events of a run come only after the page asks for that run, from the last cursor that it has. After a lost connection it goes on from there. The frames are in [HTTP API](../reference/rest-api.md#live-feed-apifeed).

- **Everything on the page is computed from the same runs,** so counts on two pages cannot differ.
- While the feed is not connected, the page says so and shows the last state.
- **Text from outside has no power on the page.** Text of agents and tickets can be formatted, but it is never HTML, loads no picture, and hides no address behind another name. A button shows it as it was written. Characters that change the direction of the text are made harmless.

## Pages

| Page | Shows |
|---|---|
| Board | A line of stations: Prepare, Build, Check, Review. Below it the queue with the reason for each wait, and the ended runs. Beside it the runs that need you |
| Run | The same line. Each station opens its view. Denials, statistics, graph and scene belong to the whole run |
| Evaluate | The evidence, the open points and the decision. This is the only place to approve a change |
| Fleet | Machines, their slots, sandbox, preflight and gates |
| Needs you | Every run that waits for a person, in all projects |
| Memory, Settings | See [Memory nodes](../reference/memory.md) and [Configuration](../reference/configuration.md) |

In the transcript a failed or refused tool call is never folded away.

The graph and the 3D scene of a run read one model, a pure function over its events ([`graph/`](../../packages/web/src/graph)). The replay builds the same model up to an earlier moment. While it shows the past, the page says "not live".

## 3D scenes

Both scenes are a second view of the same data, never the only one. Without WebGL 2 the page names the view that shows the same. Colour is never the only sign.

| In the fleet scene | Means |
|---|---|
| Platform with a ring | A machine and its used slots |
| Cluster on a platform | A run at work |
| Cluster beside a platform, with a beam | A run that waits for a person |
| A cluster that moves | A stored event moved the run: it started, waits, or was delivered |

- **A movement always means an event.** After a reconnect, a pause or a jump in time, every place is set at once. At most five runs move at a time.
- The list "Recent changes" says the same in words. It is complete also in calm mode.
- With reduced motion or calm mode nothing moves by itself.
- Facts about safety, such as "not confined", always stand in text outside the picture.
- **Budget:** below 30 frames per second for two seconds, the scene drops its effects and movements. The number lies between a desktop with a graphics card (60) and drawing in software (11 to 16). **The rate on a laptop was not measured.**
- The scene subscribes to the events of at most 32 runs at work. Others show less detail.

## Suggestions

A page can show one suggestion, for example that runs of this repo usually cost less than the limit. See the [guide](../guides/suggestions.md).

- A suggestion is a **fixed rule in code** over stored facts. No model is called.
- With too little data a rule is silent.
- Its button fills a field or opens a control. The person saves. **No suggestion can weaken a safety setting.**
- No stage, gate, scheduler or decision reads suggestions, and a test checks the imports.
- The Evaluate page never shows one.
- "Not useful" hides one rule for one subject. The log counts how often each rule was shown and used, without run text and without a person.

## Notifications

The server posts a small JSON document to the webhook when a run starts to wait or ends. The body is in [HTTP API](../reference/rest-api.md#notifications).

- The body is a fixed list of fields. It **never holds a prompt, instructions or the transcript**. A reason can quote an error, cut at 300 characters.
- One try with a time limit of 5 seconds. A second one could deliver twice. A failure never holds a run up.
- The URL can hold a secret, so every answer shows it masked. Everybody who can log in can set it, and so can make the server post to any address. The answer of that address is never shown.
- The browser has notifications of its own.

## Settings

The settings are one document with a version. A save with an old version gets 409, so two open pages cannot undo each other. Things that must survive an older server, or that need a log, have tables of their own: projects, presets, memory switches, schedules and automatic delivery. A normal save never changes automatic delivery.

## Schedules

A schedule starts ticket runs for tickets with a label. See the [guide](../guides/schedules.md).

- **The label is the permission.** Everybody who can set it on a ticket can start a run and spend money, up to the limit of the day.
- **Code picks the tickets.** The runner only lists numbers or keys. No title and no session takes part.
- **At most once:** a due time and a ticket are each taken in the transaction that stores the result. Two timers or a restart cannot take one twice. A missed time is not made up.
- **Money of a day:** a finished run counts what it cost, and a run at work counts its whole limit. A session that reported no cost counts as the limit.
- Such a run is never delivered automatically. "Stop all" also holds the schedules.
- **What is trusted:** a runner that lies can name tickets without the label. Those runs stay under the limits and wait for a person.

## MCP

A Claude Code session of a person can read runs, and start them when its token allows it, through `POST /mcp`. See the [guide](../guides/claude-code.md).

- It is a route of the server, so there is nothing to install and the limits stay in one place.
- **No tool decides anything.** There is no tool to approve, stop or change a setting.
- The token is refused on every other path. A smaller login would have to be checked on each route, and a new route would be open by default.
- A run that was started this way is never delivered automatically, because a text that the session read may have written its instructions.
- A run must not reach the token, or runs could start runs. The sandboxes hide the home folder. **A gate on a worker without the sandbox can read it.**

## Shared memory

Memory nodes are short notes for a repo or a workspace. The format and the limits are in [Memory nodes](../reference/memory.md).

- **Only a person writes,** through a route behind the login. A session can only read.
- Every read names one repo or one workspace. Nothing is shared between them.
- The prompt gets at most 5 notes, as quoted data. The run keeps their ids, so a restart sends the same ones.
- Memory is off until a person switches it on. Without it, a prompt has no trace of it.
- **A note can never allow a delivery.** A constraint with a check on paths is judged like a gate and can only stop one.
- An error in the memory gives a prompt without notes and a line in the log, not a failed run.

## New application

`new-repo` is a command that a person types on the worker. It makes a folder with starter files, gates and a first commit. See the [guide](../guides/new-application.md).

- The page only writes the command. **No frame, route, session or gate can start it.**
- It never makes a repo on the forge and never pushes. It prints these steps, and the person does them with their own login.
- All refusals come before the first write. It overwrites and deletes nothing.

## Metrics

`GET /metrics` gives counts in the Prometheus format: runs by state, queue, machines, slots, events, cost estimate, failed webhooks. The id of a machine is a label. No label holds a prompt, a title or a path. It needs the login or `BRT_METRICS_TOKEN`.
