# HTTP API

The web UI uses this API, and so can your scripts. The schemas are zod objects in [`packages/protocol/src/wire/api.ts`](../../packages/protocol/src/wire/api.ts); they are the source of truth for every field named here.

- Bodies are JSON. A `POST` or `PUT` with a body needs `content-type: application/json` (415 otherwise).
- Errors have the body `{ "error": "<text>" }` with a 4xx or 5xx status. 400 is also the answer to a request target that is not a valid URL and to a path with an invalid percent code. 503 means that another program held the lock of the database for more than 2 s, or that the login could not be read from the database: read the state again, then retry. A 500 says only "internal error"; the server log has the cause.
- A body over 1 MiB gets 413 and changes nothing, also on a route that needs no body.
- Every `/api` request and the feed upgrade answer 403 when the `Host` is not an allowed name (`BRT_HOST`, loopback names and `BRT_ALLOWED_HOSTS`) or the `Origin` is another site.

## Login

With login on (the default), every route except `GET /api/health`, `GET /api/session`, `POST /api/login` and `POST /api/logout` needs the login cookie, and answers 401 without it. A request that is not a `GET` is checked twice: before its body is read, and again when the whole body is there. So a request that is open while its login ends (logout, `ui-token`, or a disabled user) gets 401 and changes nothing.

| Route | Answer | Notes |
|---|---|---|
| `GET /api/session` | `{ required, authenticated, user? }` | Always open. `required` is false only when the server runs with `BRT_AUTH=off`. `user` is `{ id, name }` when the login belongs to a user, and absent for the shared login. |
| `POST /api/login` `{ token }` | 204 and a cookie | The token of a user or the shared token. 401 for a wrong one, with the same text for an old or a disabled one. 429 with `retry-after` after too many wrong tokens from one address. The cookie lasts 30 days. It is `brt_session`, and `__Host-brt_session` over https; there the answer also clears `brt_session`. The login of the cookie that came with the request ends. |
| `POST /api/logout` | 204 | The cookie stops working. Over https both cookies do. |

No route adds, changes or lists users: that is done with [commands on the server](cli.md).

A script can log in once and keep the cookie:

```sh
curl -c jar -H 'content-type: application/json' -d '{"token":"<access token>"}' http://127.0.0.1:7400/api/login
curl -b jar http://127.0.0.1:7400/api/runs
```

## MCP

For [Claude Code](../guides/claude-code.md) and other MCP clients.

| Route | Answer | Notes |
|---|---|---|
| `POST /mcp` | One JSON-RPC answer, or 202 for a notification | Needs `Authorization: Bearer <MCP token>`. Only over TLS or to the machine itself ([transport](security.md#mcp-tokens)). Tools: `list_runs`, `get_run`, `list_targets`, and `start_run` for a token that may start runs; it creates a run as `POST /api/runs` does, with fewer [fields](../guides/claude-code.md#start-a-run). 401 for a wrong or ended token, 429 for a wrong one after too many of them; a valid token is never held back. `GET` and `DELETE` answer 405. |
| `GET /api/mcp-tokens` | `{ available, reason?, tokens }` | The tokens of the logged-in user: `{ id, name, created_at, start? }`, never the token. `start` is `{ runs_per_hour, max_cost_usd }` of a token that may start runs. `available` is false, with a `reason`, for the shared login, with `BRT_AUTH=off`, and where no token could be made on this connection; `tokens` are listed also in the last case. |
| `POST /api/mcp-tokens` `{ name, start? }` | 201 `{ record, token }` | The token is shown once. 403 without a user, or over plain HTTP other than to the machine itself. 409 with 10 tokens. |
| `DELETE /api/mcp-tokens/:id` | 204 | 404 for a token that is not yours or is ended. |

The three `/api/mcp-tokens` routes need the login cookie and refuse a request with an `Authorization` header.

**An MCP token works on `/mcp` only.** Any other request that carries one in `Authorization`, also the upgrade of `/api/feed` and `/hub`, gets 403, before any route.

## Health and metrics

| Route | Answer | Notes |
|---|---|---|
| `GET /api/health` | `{ "ok": true, "protocol": <PROTOCOL_VERSION> }` | Open. Does not touch the database. Follows the same Host and Origin rules, so a check from another host name needs that name in `BRT_ALLOWED_HOSTS`. |
| `GET /metrics` | Prometheus text | Needs the login cookie or `Authorization: Bearer $BRT_METRICS_TOKEN`. |

Metrics:

| Name | Type | Meaning |
|---|---|---|
| `brt_runs` | gauge | Stored runs by kind and state. |
| `brt_queue_length` | gauge | Runs waiting in the queue for a machine. |
| `brt_machines_enrolled` | gauge | Enrolled machines. |
| `brt_machines_online` | gauge | Enrolled machines with a runner connected. |
| `brt_machines_draining` | gauge | Machines that finish their runs and take no new one. |
| `brt_slots_offered`, `brt_slots_used` | gauge | Slots per machine, with the machine id as label `machine`. Enrol machines with neutral ids (`worker-1`) if host names should not appear here. |
| `brt_events_stored` | gauge | Events in the store. |
| `brt_cost_estimate_usd` | gauge | Sum of the cost estimates of all stored runs. Not a billing figure. |
| `brt_hub_connections` | gauge | Open runner connections. |
| `brt_notifications_failed_total` | counter | Webhook notifications that could not be sent since the server started. |
| `brt_terminal_sessions_refused_total` | counter | Terminal sessions not watched because their machine hit a limit. |
| `brt_logins_failed_total` | counter | Login attempts with a wrong token. |

## Machines

| Route | Answer | Notes |
|---|---|---|
| `GET /api/machines` | `Machine[]` | `traffic` is there when the server held the machine back for its events since the server started: `{ state, since, until?, ended_at?, reason }` with `state` `slowed` or `disconnected`. It is over when `ended_at` is set. |
| `POST /api/machines` `{ id, labels? }` | 201 `{ machine, token }` | Enrols a machine. The token is shown once. 409 when the id exists. |
| `PATCH /api/machines/:id` `{ enabled?, draining?, labels?, slot_limit? }` | `Machine` | `slot_limit: null` removes the limit. A disabled machine cannot connect; a draining one finishes its runs and takes no new one. |
| `POST /api/machines/:id/token` | `{ machine, token }` | A new token; the old one stops working. On the worker, run `install-runner.sh --replace-token` and restart the runner. |
| `DELETE /api/machines/:id` | 204 | 409 while the machine is online or has runs that are not final. |
| Fields of `Machine` for repos without a forge | | `local_repos?`: the repos that `REPOS` names `local/...`, which take only typed tasks and prompt runs; absent when there is none. A check of `preflight.checks` with `left_out: true` (its status is `skipped`) is a login that a person left out in the setup step: no problem of the machine, but a run that needs it fails. |
| `POST /api/machines/:id/preflight` | 202 `Machine` | Runs the preflight of the machine now, with the same checks as its interval. `machine.preflight_run` is `{ started_at }` while it runs; at the end it gets `finished_at`, and `changed` (the checks differ from the preflight before) or `error` (at most 500 characters; it names the machine by its host name, cut to 60 characters, and quotes only the fixed reasons of `PREFLIGHT_RUN_ERRORS`; an answer `ok` without a new preflight ends with "the runner answered but sent no new result"). `wait_ms` is the time from when the server sent the machine until it takes the next request, so the page does not depend on the browser's clock. The new preflight comes in `machine.preflight` with a new `finished_at`. Refused, and nothing is queued: 409 when the machine is disabled, offline or draining, when its runner does not say the capability `preflight_run` (an older runner), or while a preflight asked for this way runs; 429 with `Retry-After` within 30 s of the start of the last one. The texts are in `preflightRunRefusal` of [`api.ts`](../../packages/protocol/src/wire/api.ts). The server waits 180 s at most, then ends the run with an error. |

## Runs

| Route | Answer | Notes |
|---|---|---|
| `GET /api/runs` | `Run[]` | Newest first. |
| `POST /api/runs` `CreateRunRequest` | 201 `Run` | See below. 409 when `machine_id` is unknown or disabled. |
| `GET /api/runs/:id` | `Run` | |
| `PATCH /api/runs/:id` `{ priority }` | `Run` | Priority from -100 to 100. 409 unless the run is queued. |
| `GET /api/runs/:id/events?after=<cursor>` | `StoredEvent[]` | The events of one run, ascending cursor. |
| `POST /api/runs/:id/messages` `{ text }` | 202 `{}` | Send a message to the session. For a ticket run it goes to the implement session, and the gates run again when its turn ends. |
| `POST /api/runs/:id/interrupt` | 202 `{}` | Interrupt the current turn. 409 while the run is delivered or waits for its merge: no session works then. |
| `POST /api/runs/:id/stop` | 202 `{}` | Stop the run. Also works for a queued run (discarded at once) and a preparing run. 409 while the run is being delivered. A ticket run whose merge the server waits for asks for no merge from this moment, also when the runner never answers. |
| `POST /api/runs/:id/cost-limit` `{ max_cost_usd }` | `Run` | Ticket runs that do no work at the moment (queued, preparing before implement, `needs_input`, `needs_attention`, `to_evaluate`). The new limit must be above what the run has spent and at most $10,000. A run that the limit stopped goes back to work in a new implement session that goes on with the conversation. |
| `POST /api/runs/:id/plan` `PlanDecisionRequest` | 202 `Run` | Decide the [plan](#decide-a-plan) of a run. Only for a person: the login cookie. 401 with any `Authorization` header, also with a valid cookie. |
| `GET /api/runs/:id/evidence` | `EvidencePack` | Ticket runs. Built from the stored events. A run with a [plan step](#decide-a-plan) has `plan_step` once a person decided: `number`, `decision` (`approve` or `without`), `plan` and `answers` of an approval, `by` and `at`. `delivery_decision` is the last `delivery.decided` of the run while its `round` and `tree` (or `trees`) are those of the run now, and no request for changes came after it; `delivery_decided_at` is when the server stored it. `delivered_by`, `merge` and `looked_at` are those of the run. `blockers_sent_to_fix` has one entry per fix round that answered the blockers of a review: `{ fix, review, blockers, later_reviews: [{ review, blockers }], same_tree? }`, where `later_reviews` counts the blockers of every valid review after that fix round and `same_tree` is `true` when a capture after it has the tree (or trees) that the review read, also when later work brought that tree back (absent: not known); absent when there was none. 404 for a prompt run. `credentials` names added lines of the captured patches that have the shape of a [known credential](security.md#a-credential-in-a-change): `found: [{ repo?, path, line, kind, earlier_round? }]`, at most 20, and `left_out`; never the text. Absent: none was found, which does not say there is none. A `Run` has `credential_found: true` then. An entry of `decisions` can have `kept: { report, by?, at? }`: the person accepted exactly this text in that earlier report; it stays `open: true`, so nothing that counts open decisions for an automatic delivery changes. `since` (`new`, `changed` or `unchanged`) says how an entry relates to the last request. `next_round: { left_usd, min_usd, enough_usd, last_round_usd? }` is what is left of the cost limit, only for a run with one. |
| `GET /api/runs/:id/file?path=&tree=`, for a workspace run also `repo=` | `FileReadResult` | Ticket runs. One file of the change, whole, at the base commit and in the captured tree. See [Read a file of the change](#read-a-file-of-the-change). |
| `GET /api/runs/:id/change` | a patch file | A run with a typed task that is approved and kept. The server asks the runner of the run for the file, checks its size and SHA-256 against the ones of the approval, and sends it as a download (`Content-Disposition: attachment`, `Cache-Control: no-store`). Nothing of it is stored. The worker removes the file after a time (`kept.expires_at` in the evidence). The server asks the runner for every request, also after that time, and stores nothing of the answer. The server waits up to 5 minutes for the runner; downloads of one run at the same time share one question. 404 for a run without a typed task, 409 when the run is not kept yet or when the file cannot be read now (the machine is offline or too old, the file is gone or changed, too many downloads at once, no answer in time). |
| `GET /api/runs/:id/stats` | `RunStats` | All run kinds. Numbers only, built from the stored events: per stage the time, turns, turn time, tokens, cost estimate, cache hit rate and tool calls, and the tools of the whole run. See below. |
| `POST /api/runs/:id/evaluate` `EvaluateRequest` | 202 `Run`, with `memory` when the request had `remember` | Ticket runs in `to_evaluate` or `needs_attention`. See below. |
| `POST /api/runs/:id/push-branch` `{ round, tree }` or `{ round, trees }` | 202 `Run` | Ticket runs in `to_evaluate`, with the same permissions as `evaluate`. The runner of the run pushes the run branch with exactly that tree and opens no change request ([Push before the approval](../architecture/run-pipeline.md#push-before-the-approval)). `round`, `tree` and `trees` are those of the evidence you looked at. The result is the event `branch.pushed`, and `branch_push` of the evidence. 409: the run has a newer capture, a push still waits for its result, the run has a change request or is a follow-up or verify-only run, or the connected runner has no capability `push_branch`. For a machine that is offline the request is taken and goes out when it connects again. |
| `POST /api/runs/:id/answers` `{ report, answers: [{ entry, decision, answer, text? }] }` | 202 `Run` | Ticket runs in `to_evaluate` or `needs_attention`, with the same permissions as `evaluate`. Answers open decisions of the latest report: `report` is its number and `decision` the text of the entry as the page showed it; `answer` is `accept` or `change`, and a change needs `text` (else 400). Accepts alone are stored and start no turn, so the machine can be offline. With at least one change, all answers are stored and one implement round gets all changes together, as `request_changes` does. 409, and nothing is stored: there is a newer report, the text differs, the decision has an answer already, the run does not wait for a person, or (for a change) the machine is offline. |
| `POST /api/runs/:id/remember` `RememberEvaluationRequest` | 200 `EvaluationMemory` | Try again to keep a request changes or a discard as memory nodes. See [Remember this](#remember-this). |
| `POST /api/runs/:id/memory-matches` `MemoryMatchRequest` | `{ matches }` | Up to three notes that may already say the same. See [Remember this](#remember-this). |
| `GET /api/runs/:id/memory-marks` | `{ marks }` | What a person said about the notes the run got: `{ <node id>: "useful" \| "wrong" }`; a note without a mark is not listed. 404 for a run that is not a ticket run. |
| `POST /api/runs/:id/memory-marks` `MemoryMarkRequest` | `{ marks }` | `{ node_id, mark }`, `mark` is `useful`, `wrong` or `null` (takes the mark away). Writes one line to the memory log per change; the mark the note already has writes nothing. Needs the login cookie (401 with a token). 404 when the run did not get the note or the note was deleted, 409 when memory is off for the repo or workspace of the note. |
| `POST /api/runs/:id/retry-comment` | 202 | Ask the runner to write the Jira comment of a delivered run again, when BRT knows that nothing reached Jira. |
| `POST /api/runs/:id/looked-at` `{ name?, note? }` | 200 `Run` | A person marks a run of which BRT merged a change without an approval as looked at: `delivered_by: "auto"`, or a merge with the state `merged` in `merge`, `earlier_merge` or a repo of `change_requests`. It approves nothing and changes no state: it writes one `delivery.reviewed` event and `looked_at` on the run. `name` as in the settings log (not verified); `note` at most 300 characters, no control character except a new line and a tab. Credentials in both are replaced by `[redacted]` before they are stored; 400 when the text is too long after that. Only a person, as for [automatic delivery](#automatic-delivery): 401 for every request with an `Authorization` header, also with a valid cookie. 404 for an unknown run; 409 for a run of which BRT merged nothing, and when the mark exists already. |
| `POST /api/runs/:id/claim` `{ take_over? }` | 200 `Run` | The user of the login says that they look at this run: `claimed_by` on the run. When another user has it: 409, unless `take_over` is the id of that user, as the page showed it. A claim that is yours already stays as it is. 403 for the shared login and with `BRT_AUTH=off`; 409 for a run that does not wait for a person (`to_evaluate`, `needs_attention`, `needs_input`); 404 for an unknown run. A user or a name in the body is ignored. |
| `DELETE /api/runs/:id/claim` | 200 `Run` | Ends your own claim. 409 when it is of another user, also for the shared login and with `BRT_AUTH=off`; 200 without a claim. |
| `GET /api/runs/:id/revert`, for a workspace run with `?repo=<alias>` | 200 `{ allowed, reason?, merge_commit?, branch?, title?, person_merges? }` | What a revert of this automatic delivery would do now. `reason`: why it is not allowed. `person_merges`: why the server would not merge the revert change request, so a person does. Reads only. |
| `POST /api/runs/:id/revert` `{ name?, repo? }` | 202 `Run` | For a workspace run `repo` (the alias) is needed: each repo that BRT merged has its own revert; for a run on one repo it is refused. A person asks to [revert an automatic delivery](../architecture/merge-and-revert.md#revert). The runner makes the revert and opens its change request; the server asks for the merge after the checks of the forge pass, unless automatic delivery is stopped or off. It works after "Stop all" too, and for a stopped or discarded run whose merge by BRT became known late. The state of the run stays; the progress is in `Run.revert`. Only a person, as for `looked-at`: 401 for every request with an `Authorization` header. 409 with the reason: `BRT_AUTH=off`, a run without an automatic merge, a run that is at work again, a merge commit that is not known, a revert that exists already (one that failed can be asked for again), or no bound machine that is online and new enough. 404 for an unknown run. |
| `POST /api/tickets/lookup` `{ repo?, workspace?, ticket_number? \| ticket_key? }` | `TicketLookupResult` | The title of a ticket before a run is created, for the new-run form. The fields name the target as in `CreateRunRequest`. See below. |

`messages`, `interrupt` and `stop` answer 202 when the command is sent to the runner, before the runner confirms it. A command that fails later appears as a `log` event of the run. They answer 409 when the run is in a final state or its machine is offline; `messages` and `interrupt` also when the run has no session yet.

Terminal runs (kind `terminal`) are read-only: `messages`, `interrupt`, `stop`, `evaluate` and `PATCH` answer 409. A runner creates them; `POST /api/runs` refuses the kind with 400.

### Look up a ticket

The server has no tracker login, so it asks one online, enabled machine that has the target (the repo, or the workspace) and a runner that says the capability `ticket_lookup` (and `ticket_key` for a key). It prefers a machine that is not draining and has the fewest runs. The runner reads the ticket with the same checks and the same tracker as the prepare stage of a ticket run; it clones nothing and records nothing, and the lookup uses no slot. The title comes from one machine that can reach the repo, which may not be the machine that later runs the ticket. The answer is always 200 with one of:

| `status` | Fields | When |
|---|---|---|
| `found` | `title`, `url?`, `machine_id`, `body_chars?`, `body_list?` | The tracker has the ticket. `body_chars`: characters of its text without HTML comments, `body_list`: whether the text holds a list. Both only from a runner that reports them, and each is left out when the runner is not sure of it (a mark that may be a list or not, a text that was cut); the text itself is not sent. |
| `not_found` | `message`, `machine_id` | The tracker was read and has no such ticket. |
| `unavailable` | `message` | No online machine can look it up. The run can still be created. |
| `failed` | `message`, `machine_id?` | The machine could not read the tracker, went offline, or did not answer in 15 seconds. At most 20 lookups wait at once. |

400 when neither `repo` nor `workspace` is given, or not exactly one of `ticket_number` and `ticket_key`.

### Read a file of the change

The review page asks for the whole file behind a diff. `path` must be in the file list of the capture that the evidence shows (404 else), and `tree` must be the tree of that capture (409 when the change was captured again). The server asks the runner of the run; it stores, logs and broadcasts nothing of the answer, and sends `cache-control: no-store`. The answer is 200 with one of:

| `status` | Fields | When |
|---|---|---|
| `ok` | `tree`, `old?`, `new?`, `redacted` | `old` is absent for an added file, `new` for a deleted one. Credentials are replaced by `[redacted]`; `redacted` counts the lines. |
| `unavailable` | `reason`, `message` | `offline`, `too_old`, `machine_gone`, `gone` (the workspace was removed), `not_captured`, `not_listed`, `path`, `special` (symbolic link or submodule), `binary`, `too_large`, `long_line` (over 5,000 characters), `slow` (the redaction was stopped), `tampered`, `working`, `busy`, `timeout` or `failed`. `message` is a fixed text of the server; no text of a runner is shown. |

The limit is 1 MiB and 20,000 lines for each of the two versions. The machine has 20 seconds. A line may have 5,000 characters. At most 3 reads of one login on one machine, 4 of one login and 16 in total wait at once; a runner reads at most 4 at once.

### Create a run

A prompt run:

```json
{ "kind": "prompt", "repo": "solar", "prompt": "List the TODOs in src/", "labels": ["linux"], "priority": 0 }
```

A ticket run:

```json
{ "kind": "ticket", "repo": "solar", "ticket_number": 42, "change_type": "fix", "instructions": "Keep the old flag name." }
```

| Field | Kinds | Meaning |
|---|---|---|
| `repo` | both | The repo alias. For a workspace run, see [workspace-runs.md](../guides/workspace-runs.md). |
| `prompt` | prompt | The text of the session. |
| `ticket_number`, `ticket_key` or `task` | ticket | Exactly one. A number is a GitHub issue. A key such as `PROJ-123` needs a worker whose tracker reads keys. `task` is a [typed task](../guides/typed-task.md), `{ title, text? }`: a title of one line, at most 200 characters, and a text of at most 20000. No tracker and no forge is called. Not with `workspace` or `follow_up_of`; needs a runner with the capability `typed_task`. |
| `workspace` | ticket | Target the whole workspace of this name. With `ticket_number`, `repo` is the repo whose tracker has the issue; with `ticket_key`, give no `repo`. |
| `picked_repos` | ticket | Only with `workspace`. The aliases of the repos the run may use: at least one, none twice, each one path segment. Only these are cloned, checked and delivered. Without it the run takes every repo of `REPOS`. 400 for a repo that no machine of the workspace reports in its `workspace_repos` (the `REPOS` aliases; `repos` for an older runner), once one has connected since the server started. The run goes only to a runner that says the capability `workspace_pick`; the runner refuses a name that is not in its `REPOS`. |
| `change_type` | ticket | `feat`, `fix`, `refactor`, `test`, `docs`, `chore` or `ci`. Sets the branch prefix (`feature/` for `feat`) and the commit title. |
| `allow_unfetched_base` | ticket | Only `true`. Start from the machine's local copy of the default branch when origin cannot be fetched. Without it the run stops in `needs_attention` in prepare. The evidence pack lists such repos in `unfetched_bases`. |
| `mode` | both | `full` (the default) or `verify`. A verify-only run has a read-only session. A ticket run then runs no fix round, no review and no delivery, and goes to `to_evaluate` with the report of its session; approve answers 409. A prompt run with `verify` is placed only on a runner with the capability `read_only_prompt`. Kept on the `Run`; absent means `full`. |
| `verify_gates` | ticket | Only `true`, only with `mode: "verify"`, and not with `workspace`. The gates run once on the base (the baseline) before the session. Without it a verify-only run runs no gate. Kept on the `Run`. |
| `preset` | ticket | The id of a [preset](#presets): `full`, `quick`, `verify` or a saved one. The `Run` keeps a copy of its values in `preset`, written once; a later change or deletion of the preset changes no run. Without the field the run works as "Full" and has no `preset`. 400 for an id that does not exist (`preset: no preset has the id …`), and on a prompt run. `verify` sets `mode: "verify"`; a `mode` that says something else is 400. A `model` or `limits.max_cost_usd` in the request wins over the one of the preset. |
| `follow_up_of` | ticket | The id of a delivered ticket run on one repo: this run goes on with it. 400 when there is no such run, when `instructions` is empty, or with `mode: "verify"` or `preset: "verify"`; 409 when that run is not delivered, is a workspace run, is about another `repo` or ticket, or has a branch name that cannot be used. The server stores the run branch of the delivered run on the new `Run` as `follow_up_branch`, next to `follow_up_of`, and sends it in every `run.start` (unless the person picks another name with `use_other_branch`). Only a runner with the capability `remote_branch_start` gets such a run. See [ticket-runs.md](../guides/ticket-runs.md#follow-up-run). |
| `branch` | ticket | Refused with 400: a request cannot name the branch of a run. |
| `instructions` | ticket | At most 4,000 characters. Given to the implement and review sessions and shown in the evidence pack; not copied into the PR. |
| `plan` | ticket | `true`: a person approves a [plan](#decide-a-plan) before code is written. `false`: no plan step, also when the preset has one. Absent: the value of the named [preset](#presets), else off. A request without `preset` never gets a plan step this way (the server does not apply the default preset of a project), and `mode: "verify"` takes none from a preset. The `Run` has `plan: true` or no `plan`. 400 on a prompt run, with `mode: "verify"` (or `preset: "verify"`) and `plan: true`. A workspace run gets [one plan for all its repos](../guides/plan-first.md#a-run-over-several-repositories). The run goes only to a runner that says the capability `plan_step`, and is never delivered automatically. |
| `priority` | both | -100 to 100, default 0. Higher is placed first. |
| `machine_id` | both | Pin the run to one machine. Without it the scheduler chooses. |
| `labels` | both | Labels a machine must have. |
| `model` | both | The Claude model of the sessions. |
| `project` | both | The id of the [project](#projects) the run is for, stored on the `Run` as `project` and never changed. It must name a project now that holds the run's `repo`, its `workspace` or one of its `picked_repos`; else 400 (`project: the project “Alpha” does not hold the repo recipe.`, `project: the project gamma-q8w2 was deleted.`, `project: no project has the id …`). `other` and `all` are not projects (400), and a value that is not an id (1 to 40 of `a-z`, `0-9` and `-`) is 400. Without it the server stores a project only when exactly one project holds the run's `workspace` or, when no project holds the workspace, exactly one holds its `repo` (the order of `projectOf`); `picked_repos` never store a project nobody chose. Else nothing is stored, and the run belongs to the project `projectOf` derives at each read (the first in Settings order, or "other"). |
| `limits` | both | `max_cost_usd` (at most 10,000), `max_turns`, `max_wall_ms`. Without `max_cost_usd` and without a preset that has one, the run has no cost limit: the [default limit](../guides/ticket-runs.md#the-default-limit) is a value of the page, and the server never adds it. |
| `no_cost_limit` | both | `true`: the cost limit of the preset is not applied. A `max_cost_usd` in `limits` still counts. Absent: nothing was said, so the preset decides. |

**`started_through`** (optional on a `Run`): `"mcp"` when an [MCP token](#mcp) started it, `"schedule"` when a [schedule](#schedules) did; then `schedule` is `{ id, name, forge? }`, with the name of that time and, when known, the forge project (`host/path`) its ticket is of: the run goes only to machines that report it. A request cannot set either, and such a run is never delivered automatically.

**People on a `Run`** (both optional). `started_by`: `{ login, name?, user? }`, who started it, from the login of the request; absent for older runs and terminal sessions. `claimed_by`: `{ user, name, at }`, the user who looks at a run that waits. It is a sign and not a lock: no route refuses anything because of it. The server removes it with an evaluation and when the run no longer waits, and leaves it out when the user is disabled. It writes no event and no line in the access log, and does not change `updated_at`. A request cannot set either of them.

**Automatic delivery on a `Run`** (all optional). `automatic_delivery: true` while a delivery that the server started is in progress (`delivering` or `merging`). `delivered_by: "auto"` when the run was delivered and merged without a person. `merge` when the server opened a merge step: `{ state, delivered_commit, method, since, code?, commit?, at?, no_independent_check?, merged_by?, other_base? }`. Its `state` is `waiting`, `merged`, `refused`, `unknown` (nobody knows whether the merge happened: check the change request on the forge) or `stopped`; `code` is the last code of `merge.finished`; `commit` is the merge commit; `at` is when the merge became known (for an answer that came after the run was stopped, the time the runner gave); `merged` without `code` and without `delivered_by` is such a late answer; `waits_for` while the state is `waiting` and the merge of another run for the same forge project goes first (a `revert` in `waiting` has it too); `no_independent_check: true` when no required check of the forge was known when the server asked; `merged_by`, with the state `refused` and the code `not_open`: the change request is merged on the forge, not by BRT (`forge`), or nobody knows by whom (`not_known`). Such a run can be `delivered`, without `delivered_by`. `late_delivery: { at, ok, text, links }` when the result of the last delivery came after the server had stopped to wait for it: `text` is one sentence for the page (it can hold error text of the runner), `links` are its change requests (`{ repo?, url }`), and the run did not go on with it; it is gone when the next delivery starts. `earlier_merge` has the same fields for a merge step before the last new work on the run (request changes, a message); with several, the one that says most (`merged`, `unknown`, `refused`, `stopped`). The last merge step is there too, and `merge` is absent, once a later delivery has another commit or another change request; a clean merge is there also while the newer work is not delivered yet. `pr_url` in it is the change request that it is about. In a workspace run each entry `change_requests[].merge` says this for its repo: `earlier: true` with its `pr_url`. `base_merge`: `{ count, now?, unchecked? }` when the base branch moved during the delivery: how often BRT merged the new base into the run branch (never the other way round), and `now` while it is at work: `merging` (the base merge itself) or `checking` (every check runs again). `unchecked: true`: the new base came in and no gate round has captured the change since, so an approve is refused with 409; request changes runs the gates and the review on it. The evidence has the details in `base_merges`. `delivery_stopped`: `{ commit, merged?, pushed?, other_commit? }` when the runner stopped a second automatic delivery because of what became of the change request: `commit` is the delivered one, and the new commit of the run is not delivered; `merged: true` when `commit` is merged on the forge; `pushed: true` when the new commit is on the run branch already; `other_commit: true` when the change request is at another commit than `commit`: one of a person, or one that BRT pushed in a try that failed. The change request of a run with `merge` or `earlier_merge` can be open, merged by a person, or closed. `looked_at`: `{ at, actor, note? }`, only with `delivered_by: "auto"`, once a person marked the delivery as looked at; it is no approval, and it does not change `updated_at`.

**What the merge step read** (optional). `merge.forge_read`, and in a workspace run `merge.repos[].forge_read` and `change_requests[].merge.forge_read`, is `{ state, checks?, checked_at }`: the change request as the answers to the merge command last showed it. `state` is `open`, `merged` or `closed`; `checks` is `none`, `pending`, `passing` or `failing`, and is absent when the merge step stopped before it read them, which means neither passed nor failed. `checked_at` is when the server sent the merge command that the answer is for, so the forge was read at that time or later; it is the server's clock, as for `pr_checked_at`, and never the runner's. `head_moved: true`: the change request has another commit than the delivered one, so `checks` is absent. An answer that could not read the forge keeps the earlier value. `forge_read` is absent while the server does not know whether the change is merged (`state` `unknown`, or `not_known` for a repo). It is for people: no stage, gate or delivery decision reads it, and it costs no extra call to the forge. A run stored before this field has it from its next event on.

**Checks that are not known.** When the runner read the state of a change request and not its checks, the run has no `pr_checks` and has `pr_checks_unknown`: `no_access` (the login of the worker may not read checks) or `not_read`. An entry of `change_requests` has `checks_unknown` in the same way. Neither means passed or failed.

**A workspace run** has in each entry of `change_requests` the last answer of the forge: `state`, and whether the change request targets, or was merged into, the base branch of the run (`on_base: true`) or another one (`other_base`, untrusted text); neither when the runner did not say. It has `merge.state` `partial` too (BRT merged some repos, not all; there is no `delivered_by`, and the run is in `needs_attention` unless a person merged the others or approved), and `merge.repos`: `{ repo, state, delivered_commit, method, code?, change_request?, merged_by?, other_change?, other_base?, commit?, at?, no_independent_check? }` per repo, in the order of the merge. `state` per repo is `waiting`, `merged` (by BRT), `not_merged`, `not_tried` or `not_known`. `change_request: "merged"` with `not_merged` means that it was merged on the forge; `other_change: true` then means that it is not proven to be the delivered change. `other_base` (untrusted text of the forge, also on the `merge` of a run on one repo) is the branch it was merged into when that is not the base branch of the run: the default branch may have been renamed since, so it is not known whether the change is on the default branch. `merged` with a `code` and without `other_base`: not known whether it is on the default branch. `merge.delivered_commit` is empty. The same object is in `change_requests[].merge`, and `change_requests[].revert` is the revert of that repo, as `revert` below.

**The open change request of a delivered `Run`** (all optional), from the last read of the forge: `pr_facts` is `{ failing_checks?, mergeable?, changes_requested?, comments? }`. `failing_checks` has at most 20 names of at most 100 characters, untrusted text of the forge; `mergeable` is `yes`, `conflict` or `unknown` (the forge has not computed it yet); the other two are numbers (reviewers that ask for changes now, comments). An absent field is not known, and an older runner sends none. `pr_look` lists why the change request needs a look: `checks`, `conflict`, `changes_requested`; absent when nothing does. A workspace run has them as `facts` and `look` in each entry of `change_requests`. When several delivered runs on one repo have the same `pr_url` (a follow-up run), only the newest has these fields. They are for people: no stage, gate or delivery decision reads them, and `state` stays `delivered`.

**`revert` on a `Run`** (optional), once a person asked for a revert: `{ state, attempt, requested_at, requested_by, merge_commit, branch, pr_url?, pr_state?, pr_checks?, pr_checks_unknown?, pr_checked_at?, commit?, failed_step?, reason?, held?, code?, merged_by?, merged_commit?, merged_at? }`. `state` is `making`, `failed` (no change request is known), `waiting` (for the checks of the forge), `merged`, `open` (a person merges or fixes it) or `unknown` (a merge command may have merged it). `merged_by` is `brt`, `forge` or `not_known`. `held: true`: the server stopped the automatic merge, not the forge. Only `merged` means that the delivery is taken back. It changes no other field of the run, also not `updated_at`.

A new run is `queued` with no machine. The `Run` keeps `project` when the server stored one (see `project` above); a terminal session stores the one project that holds its repo, else nothing. Runs stored before this field have none. `projectOf(run, projects)` gives the project of any run.

The scheduler places queued runs by priority, then by age, on a machine that is online, enabled, not draining, has the repo and every label of the run, and has a free slot, while the project of the run is under its [slot limit](#projects) and the repo is under its limit. Until then `queued_reason` says what the run waits for.

### Decide a plan

A run with `plan: true` first asks a read-only session for a plan, then waits in `needs_input`: it holds no slot and no session, and the worker keeps its clone. Nothing that writes, checks or delivers runs before the decision. The plan is in the newest `plan.proposed` event of the run.

```json
{ "number": 1, "hash": "…", "decision": "approve", "answers": [{ "question": 0, "answer": "Plain text" }] }
```

| Field | Meaning |
|---|---|
| `number`, `hash` | Of the `plan.proposed` event that you read. |
| `decision` | `approve`: build from this plan. `change`: ask for a new plan. `without`: build without a plan. |
| `answers` | Only with `approve`: your own answers, `question` is the index in `plan.questions`, each answer at most 2000 characters. A question without one is answered by the suggestion of the agent. |
| `text` | Only with `change`: the correction, at most 2000 characters. Needed when there is a plan. 400 with another decision. |

The answer is the `Run`: `preparing` after `approve` and `without` (the baseline runs next), `running` after `change`. While the runner is offline the decision is stored and its command is sent when it is back.

While no plan was approved, `evaluate` (other than `discard` and the decisions about where the run starts), `messages`, `answers` and `push` answer 409 also in `needs_attention`.

409 when the run has no plan step, when this plan was decided already, when there is a newer plan, when the hash is not the one of the plan, and when the cost limit leaves too little for the next session: raise the limit or stop the run. 400 for an answer to a question that the plan does not have, an answer or a text with nothing to see, `change` without a text when there is a plan, and `text` with another decision.

The plan holds `goal`, `changes` (`{ paths, what }`, at most 8, each with at most 10 paths), `checks` (at most 6), `not_doing` (at most 5) and `questions` (`{ question, suggestion, why }`, at most 5). A text has at most 300 characters and the plan 3000 in total; every text but `why` must hold something to see. The server asks once more for a plan that is missing, over a limit, of another shape or empty. After that `plan.proposed` has `problem` and `text` instead of `plan`: then only `change`, `without` and stop are possible.

### Evaluate a ticket run

```json
{ "decision": "approve", "tree": "<tree from the evidence pack>" }
```

| Decision | Effect |
|---|---|
| `approve` | Needs `tree` (or `trees` for a workspace run): the tree of the evidence you looked at. 409 when the run has a newer capture, so an old tab cannot approve a change it never showed. 409 unless the gates passed or `override` is true. 409 unless `confirmed_disputes` (a list of `fix` numbers) names every entry of `blockers_sent_to_fix`: its blockers [may still be open](../guides/evaluate-a-run.md#a-blocker-that-may-still-be-open); also with `override`, and each time you approve again. The run goes to `delivering`, then `delivered` with `pr_url`, or back to `needs_attention` when the delivery failed (approve again to retry). |
| `request_changes` | Needs `text`, which goes to the implement session; then gates and review run again. 400 without text. In a verify-only run the text is a follow-up question to the read-only session, and the run comes back to `to_evaluate` after its turn. |
| `discard` | Stops the run. This is how a verify-only run is closed. |
| `use_local_copy` | Only for a run with `base_not_fetched` (prepare stopped because the default branch could not be fetched), and only when its machine is online and its runner says `local_copy_start`; 409 otherwise. The run goes back to `queued` on its machine, and the server sends `run.start` again with `allow_unfetched_base: true` under a new command id. The run then has `allow_unfetched_base`, and its evidence pack lists the repos in `unfetched_bases`. |
| `use_remote_branch` | Only for a run with `remote_branch_found` (prepare stopped because the run branch is already on the remote), and only when its machine is online and its runner says `remote_branch_start`; 409 otherwise. The run goes back to `queued` on its machine and starts again from the commits of that branch; the delivery pushes on top of them. The evidence pack lists the choice in `branch_choices`. |
| `use_other_branch` | Needs `branch`, the new name of the run branch (400 without it, or when it is not a valid name or is a protected name such as `main`). Same conditions as `use_remote_branch`. The run starts again from the default branch on that branch; when that name is also on the remote, the run stops again and asks. |

### Remember this

`request_changes` and `discard` with a `text` can carry `remember: { title?, body?, anchors?, already_known? }` (`RememberRequest` in [`memory.ts`](../../packages/protocol/src/memory/memory.ts)). The server first records the decision exactly as without it, then makes the memory nodes in the same request; the answer is the run with `memory: EvaluationMemory`: `{ evaluation, results: [{ repo | workspace, node_id?, repeated?, notice?, error? }], error?, left_out? }`. One result per repo or workspace the note goes to (see [memory.md](memory.md#from-the-evaluate-page)). The decision is never refused or undone because of `remember`: any value of it is accepted by the decision, and memory off, a field of the wrong type, a credential in an anchor, a request with a token or an error of the store come back as `memory.error` or a result's `error`, with the status 202 of the decision. `remember` is ignored for the other decisions and for a discard without text.

`POST /api/runs/:id/remember` `{ evaluation, title?, body?, anchors?, already_known? }` tries again, with `evaluation` from `memory.evaluation`, and answers 200 `EvaluationMemory`. It needs the login cookie (401 with a token, also with `BRT_AUTH=off`), 404 when the run has no request changes or discard with a text at that evaluation, 400 for a field of the wrong type. One evaluation makes at most one node per scope: a node that exists is named and not written again.

`POST /api/runs/:id/memory-matches` `{ text, anchors? }` answers `{ matches: [{ id, repo | workspace, kind, title, excerpt }] }`, at most three, for "Already in memory?". Only active nodes of the run's own scopes with memory on; 404 for a run that is not a ticket run.

### Statistics of a run

`GET /api/runs/:id/stats` answers `RunStats` (`packages/protocol/src/runs/stats.ts`). It holds numbers only, never text of a session. The server builds it from the stored events each time; nothing is stored, so runs stored before this route have statistics too.

| Field | Meaning |
|---|---|
| `stages[]` | One entry per stage, in the order the stages first started. `stage` is null for work outside a stage (prompt and terminal runs). |
| `stages[].rounds` | How often the stage started. Each gate round and fix round counts one. |
| `stages[].wall_ms` | From `stage.started` to `stage.ended`, all rounds together. A stage that is still open (`open: true`) counts up to the time of the answer while the run is not final. Absent for work outside a stage. |
| `stages[].turns`, `turn_ms` | The turns that ended in the stage, and the sum of their `duration_ms` as Claude Code reports it. |
| `stages[].usage` | Tokens and cost estimate of the sessions while they worked in the stage, subagents included: the growth of each session's `usage.updated` total. `incomplete: true` when a turn was cut (see `usage.updated` in [events.md](events.md)). |
| `stages[].cache_hit_rate` | `cache_read_tokens` / (`input_tokens` + `cache_read_tokens` + `cache_creation_tokens`), from 0 to 1. Absent without input tokens. |
| `stages[].tools[]`, `tools[]` | `{ name, calls, errors, denied }` per tool, the most called first: in the stage, and for the whole run. `errors` counts the calls that failed, without the ones the policy denied. Calls of subagents count too. |
| `usage`, `cache_hit_rate`, `turns`, `turn_ms` | The same for the whole run. `usage` is the sum of the last total of each session, as the `usage` of the run. |

A runner event goes to the stage that was open when it was stored, if its session works in that stage: the implement session in implement and fix, a review session in review, a session without a stage in any stage. Else it goes to the last stage of its session: the implement session can work while the gates or the review run (a message of a person), and a stopped run can have its stage closed before the runner's last total arrives. An open stage of a final run ends at the last event of the orchestrator, because runner events carry the clock of another machine.

## All events

`GET /api/events?after=<cursor>&limit=<n>` returns the events of all runs in cursor order. `limit` is 1 to 2000, default 500.

- `since` and `until` (ISO times such as `2026-03-01T12:00:00Z`, both inclusive) keep only events whose time is in the window. A bad time, or `since` later than `until`, gives 400.
- `carry=state` (needs `since`) also returns the older state, stage, gate, title and prompt events of every run with an event in the window, so a run keeps its place on the board.

The cursor is the server's own order over all stored events; it only grows. Page by passing the last cursor you got as `after`. Each item is `{ cursor, envelope }`; the envelope is described in [events.md](events.md).

## Settings

`GET /api/settings` and `PUT /api/settings` read and replace one JSON document:

| Field | Meaning |
|---|---|
| `version` | Made by the server; grows by one on every save. Send it back on `PUT` to get 409 when another save came first. |
| `repo_limits` | Per repo alias: at most this many runs that hold a slot at the same time, over all machines. |
| `webhook_url` | Where notifications go. Shown masked on read. On `PUT`, absent or the masked value keeps the stored URL, and `""` removes it. A URL with a user name or password is refused: put the secret in the path or the query. |
| `change_request_notice` | `true`: also send a notification of the type `run.change_request` (see [Notifications](#notifications)). Absent or `false`: off. A `PUT` without it keeps the stored value. |
| `public_url` | The address of this UI, for the link in a notification. |
| `templates` | At most 50 saved sets of values for the new-run form. A template may carry `project`, the project chosen in the form for a target in several projects (an id; a value that is not an id is 400). It is checked when a run is started from it, not when it is saved. A ticket template may carry `preset` in the same way: the id of the chosen [preset](#presets). `cost_limit`: `"default"` (the form held the default limit) or `"none"` (the person removed the limit, that of a preset too). A limit of its own is in `limits.max_cost_usd`, and then `cost_limit` is dropped. A template with neither gets the limit of its preset and no default. A `PUT` without it keeps the stored value; `null` removes it. `plan`: `true` or `false` is what the box **Approve a plan first** holds; absent says nothing, and the preset fills the box. A `PUT` without it keeps the stored value; `null` removes it. |
| `memory` | `{ repos: { <alias>: { enabled } }, workspaces: { <name>: { enabled } } }`. Shared memory per repo and per workspace; absent or not listed means off. A `PUT` without `memory` keeps the stored value. Each change of a switch adds a `switched_on` or `switched_off` line to the memory log. At most 500 entries. |
| `projects` | `[{ id, name, colour, repos: [alias], workspaces: [name], slot_limit? }]`, in the order of the UI; see [Projects](#projects) below. Absent until the first project is made; `[]` once every project is deleted. A `PUT` without `projects` keeps the stored ones; `[]` deletes them all. A `PUT` with `projects` needs `version` (400 without it), because the list replaces the stored one. |
| `advice` | `{ enabled, rules: { <rule id>: true or false } }`. The switches of the [suggestions on the pages](#suggestions-on-the-pages): `enabled` for all, `rules` per rule. Absent, or a rule that is not listed: on. A `PUT` without `advice` keeps the stored value, and a rule that the body does not name keeps its switch. At most 500 rules, the stored ones included. |
| `presets` | The saved [presets](#presets), in the order of the UI. Absent when there is none. A `PUT` without `presets` keeps the stored ones; `[]` deletes them all. A `PUT` with `presets` needs `version` (400 without it), because the list replaces the stored one. |
| `new_run_cost_limit_usd` | The [default limit](../guides/ticket-runs.md#the-default-limit) that the New run form fills in. Absent: 10. `null`: switched off. A number above 0, at most 10,000. A `PUT` without it keeps the stored value, and so does an older server that rewrites the settings. The server applies it to no request. |
| `auto_delivery` | Read only here: the [automatic delivery](#automatic-delivery) setting, as `GET /api/auto-delivery` gives it in `auto_delivery`. A `PUT` never changes it, whatever the body holds (also with an old or no `version`): the server keeps the stored value and writes no log line. Absent means off everywhere. |

### Projects

A project is a named set of repo aliases and workspace names. It groups, a new run stores the project it was started for (`Run.project`, see [Create a run](#create-a-run)), the scheduler reads its optional `slot_limit`, the webhook body names it (see [Notifications](#notifications)), and the delivery decision needs its switch ([Automatic delivery](#automatic-delivery)); no memory slice reads it. The project of a run is `projectOf(run, projects)` in `packages/protocol/src/projects/projects.ts`: the stored `run.project` when it names a project now, else the first project in list order that holds the run's workspace, else the first that holds its repo, else `"other"`.

| Field | Rule on a save |
|---|---|
| `id` | 1 to 40 of `a-z`, `0-9` and `-`, set once and never changed. `all` and `other` are reserved. The server keeps the row of a deleted project, and a new project with the id of any row, deleted or not, gets 400 "projects: the id alpha-k3f9 was used by a deleted project; a new project needs a new id." |
| `name` | 1 to 60 characters after trimming (the server stores it trimmed), unique without regard to case, no control, bidi, zero-width or line separator character. "Other" and "All projects" are reserved. |
| `colour` | One of `blue`, `teal`, `green`, `yellow`, `orange`, `rose`, `pink`, `violet`. |
| `repos` | At most 500 repo aliases, each at most 200 characters, no control, bidi or zero-width character, none twice. A name that no machine reports is allowed. |
| `workspaces` | At most 50 workspace names (letters, digits, `_`, `.`, `-`), none twice. |
| `slot_limit` | Optional. A whole number from 1 to 1000 (the bounds of `repo_limits`); 0 is refused, there is no "paused". `null` removes the limit. A project sent **without** `slot_limit` keeps its stored limit, so a page or script that does not know the field cannot remove it by a save. Refused: 400 "projects: the project “Alpha”: its slot limit must be a whole number from 1 to 1000, or none." |
| `default_preset` | Optional. The id of the [preset](#presets) that the New run form offers first for ticket runs of the project. A new value must name a preset that exists after the save, else 400. `null` removes it, and a project sent **without** it keeps the stored one. A save that deletes the preset removes it too. An id that names no preset counts as `full`. |
| the list | At most 50 projects, ids unique. A repo or workspace may be in several projects. |

Only new or changed values are checked, so a stored value from before a limit still saves unchanged. Names are compared after NFKC and case folding, so "Ａlpha" and "alpha" are the same name and "Ｏther" is reserved; a name that is empty after removing blank and invisible characters is refused. The name is stored as typed, trimmed and in NFC. A body with `projects` and without `version` gets 400 ("projects: send the version of the settings you read…"): a script that read the list long ago would otherwise delete the projects added since. A refusal is 400 with a text that starts with `projects:` and names the project and the field. The settings `version` (409) covers projects like every other part of the document.

**Changes that can make delivery less strict.** A `PUT /api/settings` that takes a repo or workspace out of a project, or deletes the project, while automatic delivery is on for that repo or workspace, changes nothing and answers 409 `{ error, code: "project_guard" }`. `error` has one sentence per change, at most five. `code` tells it from the 409 of an old `version`. These two routes make such a change, with the confirmation of a person; each is stored at once, writes its lines to the settings log in the same transaction, and raises `version`:

| Route | Answer | Notes |
|---|---|---|
| `POST /api/projects/:id/members/remove` `{ repo or workspace, confirm, name, version }` | 200 `Settings` | Exactly one of `repo` and `workspace`. `confirm`: that name typed again. `name`: the person's name. `version`: the settings version you read. The member also leaves the binding of the project. 404 for an unknown project or member. |
| `DELETE /api/projects/:id` `{ confirm, name, version }` | 200 `Settings` | `confirm`: the name of the project typed again. The project's automatic delivery entry goes with it, on or off. |

Both need the login cookie of a person: 401 with an `Authorization` header, and 409 with `BRT_AUTH=off`. 400 for a missing or wrong `confirm`, `name` or `version`; 409 when another save came first.

**Slot limit.** At most `slot_limit` runs of the project hold a slot at the same time, over all machines. A run counts when `projectOf(run, projects)` gives the project at the moment the scheduler plans, and it holds a slot by the rule of `repo_limits`: it has a machine and is `queued`, `preparing`, `running` or `delivering`. A terminal session never counts. A run in "other" has no project limit. A workspace run counts once, for its one project; its repos still count for `repo_limits`. The scheduler checks the project limit, then the repo limit, then a free machine; the first that does not allow is the `queued_reason`: "the project Alpha is at its limit of 3 runs". The order stays priority, then age, and a run that waits does not hold back the runs after it. Lowering a limit, a reorder or a change of members can put a project over its limit: nothing is stopped, and new runs of the project wait until it is under. A person who sends a waiting run back to work (an answer, a request for changes) is never held by the limit. An older server ignores `slot_limit` and keeps it in its table.

### Presets

A preset is a named set of values for the stages of a ticket run. `full`, `quick` and `verify` are built in: they are code, are not in `Settings.presets` and cannot be changed. At most 20 more are saved.

| Field | Rule on a save |
|---|---|
| `id` | 1 to 40 of `a-z`, `0-9` and `-`. `full`, `quick`, `verify` and `unreadable` are reserved. |
| `name` | 1 to 60 characters, unique without regard to case, with the character rules of a project name. The names of the built-in presets are reserved. |
| `review` | `true` or `false`. With `false`, green gates lead to `to_evaluate` without a review and without a `delivery.decided`; `review_rounds` must then be 0, and `review_model` and `review_instructions` must be absent. |
| `fix_rounds` | 0 to 3: how often failed gates go back to the session. 3 is the limit of a run without a preset. |
| `review_rounds` | 0 or 1: how often blockers of a review go back to the session. With 0 the first blocker sends the run to `needs_attention`; when a person sends the run on, the approval must confirm that blocker. |
| `max_cost_usd`, `model` | Optional. Used when the request gives none, and stored in `limits` and `model` of the run. |
| `review_model` | Optional. The model of the review session; without it the model of the run. |
| `plan` | Optional, `true`: a ticket run with this preset asks a person to [approve a plan](#decide-a-plan), unless the request says `plan: false`. A preset **sent without it keeps the stored value**, so a script or page that does not know the field cannot remove it; `null` removes it. It is stored apart from the other values and is not in the copy a `Run` keeps: the run says `plan` itself. The built-in presets have none. |
| `implement_instructions`, `review_instructions` | Optional, at most 2,000 characters each. Given to that session in a block after the rules and the ticket and before the instructions of the run. In the evidence pack, not in the change request. |

A value outside its range or a field the server does not know is 400: nothing is cut or ignored. A preset cannot turn off a gate, the baseline or the evaluation, and it says nothing about delivery ([security.md](security.md#workflow-presets)).

The presets have a table of their own, so an older server on the same database keeps them. A stored preset that cannot be read is left out of the answer and written to the log of the server; its row stays. A template of `PUT /api/settings` without `preset` keeps the preset stored for the same template `id`; `null` removes it. Each saved change adds a line to the append-only table `preset_log`.

`GET /api/presets/log?limit=50&before=<seq>` reads it, newest first: `{ entries: [{ seq, at, action, preset_id, name, old?, new? }], next_before }`. `action` is `added`, `changed`, `deleted` or `default`. `default` is a changed default preset of a project, also when the deletion of the preset cleared it: the entry has `project` (`id`, `name`), `old_default` and `new_default` (`id`, `name`; absent when there is none), and no `old` or `new`. A deleted project has no line. `old` and `new` are the presets before and after, absent when there is none or when the logged values cannot be read. `limit` is 1 to 200. `next_before` is the `before` of the next page, or `null`. The log does not say who made the change.

A schedule does not take over the `plan` of its preset: it has a box of its own. The [MCP tool](../guides/claude-code.md#start-a-run) `start_run` takes it over and cannot turn it off.

The server never picks a preset by itself: a request without `preset` gives a "Full" run, also when the project of the run has a `default_preset`. The New run form reads that default and sends it.

A copy on a run that cannot be read counts as the preset "Unreadable preset": the review runs, nothing goes to a fix round, and a person decides about the delivery.

## Schedules

[Schedules](../guides/schedules.md) start ticket runs at set times. A change needs the login cookie of a person: 401 for every request with an `Authorization` header, also with a valid cookie and with `BRT_AUTH=off`. An MCP token gets 403, as on every route. Changes and **Run now** are in the access log as `schedule.add`, `schedule.change`, `schedule.on`, `schedule.off`, `schedule.delete` and `schedule.run-now`.

| Route | Answer | Notes |
|---|---|---|
| `GET /api/schedules` | `{ schedules: Schedule[] }` | Each with `next_at` (absent while off), `spent_today_usd`, `checking`, `last` (the newest history entry), `unavailable` (why no runner can be asked now) and `plans_waiting?` (`[{ ticket, key?, run_id }]`: runs of the schedule whose plan waits for a person), `tracker_check?` (`{ machine_id, at, message }`: a problem that the last preflight of the Jira worker found; it holds nothing back). A stored time zone that the server does not know is said in `unavailable`; such a schedule can be edited, switched off (switching it on is 409) and deleted. |
| `POST /api/schedules` `ScheduleInput` | 201 `Schedule` | `{ name, repo, project?, label, days, time, time_zone, preset?, plan?, cost_limit_usd, max_runs, daily_limit_usd, enabled }`. `plan`: `true` starts every run with a [plan step](#decide-a-plan); absent or `false` is off, also when the preset has one. 400 with `preset: "verify"`. A `PUT` without it keeps the stored value. `name`: at most 60 characters, at least one visible, no control, bidirectional or zero-width character; `days`: 1 (Monday) to 7; `time`: `HH:MM`; `time_zone`: an IANA name or `UTC`; `label` at most 50 characters, no comma; `max_runs` 1 to 10. 400 when `daily_limit_usd` is under `cost_limit_usd`, for a preset that does not exist and a project that does not hold the repo. 409 at 20 schedules. |
| `PUT /api/schedules/:id` `ScheduleInput` + `rev` | `Schedule` | Replaces it. 409 when `rev` is not the one of the schedule now. |
| `PATCH /api/schedules/:id` `{ enabled }` | `Schedule` | Switches it on or off. |
| `DELETE /api/schedules/:id` | 204 | Deletes it, its history and its list of started tickets. Its runs stay, and what they cost today still counts for a schedule with the same repo and label. |
| `GET /api/schedules/:id/history` | `{ entries }` | The last 20, newest first: `{ at, trigger?, outcome, reason?, runs: [{ ticket, key?, run_id }] }` (`key`: a Jira ticket; `ticket` is then its number part). `trigger`: `time` or `run_now`. `outcome`: `checking`, `started`, `nothing_new`, `skipped`, `missed`, `failed`, `paused`, `interrupted`. |
| `POST /api/schedules/:id/run` | `ScheduleHistoryEntry` | **Run now**: answers when the check ended. Checks that ask the same machine wait for each other; the limit of 60 s starts when the question is sent. 409 while a check of this schedule is at work. |

The server lists the tickets with the frame `ticket.list { list_id, repo, label }` to one machine with the capability `ticket_list` (GitHub issues) or `ticket_list_keys` (Jira tickets); the runner answers `ticket.list { list_id, tickets: [{ number, url?, key? }], truncated?, error? }` with at most 200 tickets. A runner with `ticket_list_keys` sends `key` for every ticket and no `url`.

## Suggestions on the pages

The log of the suggestions that a page shows (the guide is [suggestions.md](../guides/suggestions.md)). The rules run in the browser ([`packages/protocol/src/advice/advisor.ts`](../../packages/protocol/src/advice/advisor.ts)); the server keeps what happened, and reads for the rules what earlier runs did. This has nothing to do with `/api/memory/suggestions`. Every route needs the login like the other routes.

| Route | Answer | What it does |
|---|---|---|
| `GET /api/advice` | `{ dismissed: [{ rule, subject, at }], counts: { <rule>: { shown, accepted, dismissed, expired } } }` | The suggestions that stay hidden, newest first, and per rule how many subjects have each entry. |
| `GET /api/advice/runs?repo=<alias>` | `{ runs: RunDigest[] }` | At most 10 finished runs created in the last 30 days, newest first, without verify-only runs. `workspace=<name>` instead of `repo`; `kind`: `ticket` (default) or `prompt`. The runs of one ticket: `repo` and `ticket=<number>`, or `ticket=<KEY-n>` alone. `review=true` or `false` and `follow_up=true` or `false` keep only runs of that sort, so the 10 can be compared; an older server answers 400 to them, and the page then asks without. 400 for any other mix. |
| `GET /api/advice/fetch-failures` | `{ machines: [{ machine_id, runs, last_at }] }` | Per machine, how many ticket runs, created in the last 30 days, stopped with `base_not_fetched` in the last 7 days, and when the last time was. The Fleet page asks at most once in 5 minutes. |
| `POST /api/advice/log` `{ rule, subject, entry }` | 204 | `entry`: `shown`, `accepted`, `dismissed` or `expired` (it went away without an answer). Each is stored once per rule and subject. An accepted or dismissed suggestion is not expired, in whatever order the entries arrive. `rule`: an id such as `cost.no_limit`; a rule this server does not know is stored too. `subject`: 1 to 300 characters, such as `repo solar`, without control or invisible characters. The server keeps the newest 500 dismissed entries and the newest 5000 others. |
| `POST /api/advice/show-again` `{ rule, subject }` | 204 | Takes the dismissal back. Twice is fine. |

A `RunDigest` is made from the events at each request and is not stored:

| Field | Meaning |
|---|---|
| `run_id`, `state`, `created_at` | As in the run. |
| `started` | The run left the queue. `false` also for a run stored before the server kept that time. |
| `cost_usd`, `cost_complete` | The estimate of the run. `cost_complete: false`: not known, or only a part. |
| `cost_limit` | `first` and `last` limit in dollars (absent: none), `stops` by the limit, and `not_raised`: the stops that no raise followed. |
| `gates` | `{ repo?, gate_id, verdict }` of the last gate round, without the checks of the orchestrator itself. |
| `denials` | `{ tool, count }`: the calls the policy refused. |
| `review`, `follow_up` | The [preset](#presets) of the run has a review; the run continues a delivered one (`follow_up_of`). |
| `ended_by` | `person` or `server`; absent when the server does not know it. |

It has no gate output, test name, diff, prompt or text of an agent. A gate or tool with an unusual name is left out, because an agent can invent the name of a tool.

The entries are in the table `advice_log` and the switches in `advice_switches`, apart from the settings document, so both stay when an older server ran in between.

## Memory

Shared memory nodes, kept per repo or per workspace. The node schema, the limits and the search rules are in [memory.md](memory.md). Every route needs the login cookie like the other routes, and names its scope in the query: `repo=<alias>` or `workspace=<name>`, exactly one (400 otherwise). A route never reads or changes a node of another scope: a node id of another scope answers 404. The runner hub has no memory frames. A request with an `Authorization` header cannot write memory (401), also with `BRT_AUTH=off`; a `PUT /api/settings` that turns memory on or off follows the same rule. Edit, retire, restore, confirm and delete take an optional `if_updated_at=<updated_at you read>` in the query and answer 409 when the node changed since.

| Route | Answer | Notes |
|---|---|---|
| `GET /api/memory/scopes` | `{ repos, workspaces }` | Every repo alias and workspace name with a memory switch, a node or a log line, sorted by name (code point order): at most 1,000 repos and 1,000 workspaces (`MEMORY_LIMITS.scopes`), the first by that order. The Memory page adds the repos of the connected runners. |
| `GET /api/memory/nodes?repo=…` | `{ enabled, no_search_terms?, nodes, hidden?, total, next_offset }` | Filters: `kind` (repeat it or give a comma list), `status` (`active` by default, `retired`, `all`), `q` (search text, at most 500 characters), `path` (repo-relative), `needs_review=1` (active nodes only, whatever `status` says: a file an anchor names is gone, or the review date has passed). `sort=touched` puts the nodes with the most delivered changes first. `limit` 1 to 100 (default 50), `offset` 0 to 10,000. With memory off: `enabled: false` and no nodes. A `q` with no word gives no nodes and `no_search_terms: true`. `hidden=1` with memory off: `hidden` lists the nodes without their words (`id`, `kind`, `status`, `created_at`, `updated_at`), filtered by `kind` and `status` only, and `total` counts them; a person uses it to delete a node without switching memory on. 401 with a token. |
| `POST /api/memory/nodes` `CreateMemoryNodeRequest` | 201 `{ node, log, notice? }` | The body names `repo` or `workspace`. `check` (optional, only for `constraint`): see [memory.md](memory.md#constraint-checks). 409 when memory is off there, the scope has 2,000 active nodes, or it has 50 active constraints with a computed check. `notice` says when a credential was replaced by `[redacted]`. With `supersedes`, the node it names is retired in the same write when it is active; `if_updated_at` is then about that node, and the limits are counted after it is retired. The check of the older node is not copied: the body has to hold it. |
| `GET /api/memory/nodes/:id?repo=…` | `{ node, log, seen_by, seen_by_total, superseded_by? }` | `log`: the newest 100 lines of the node without its `served` lines. `seen_by`: the newest 20 prompts that had the node (`run_id`, `stage`, `round` for a review, `at`), newest first; `seen_by_total` counts them all. `superseded_by`: the ids of the newest 20 nodes that name this one in `supersedes`. 404 when memory is off. |
| `PATCH /api/memory/nodes/:id?repo=…` `UpdateMemoryNodeRequest` | `{ node, log, notice? }` | Only the fields given change; `null` removes `concept`, `supersedes`, `parent_id`, `review_after` or `check`. 409 at 50 active constraints with a computed check. The scope, the source and the status do not change here. |
| `POST /api/memory/nodes/:id/retire?repo=…` `{ reason }` | `{ node, log }` | 409 when already retired. |
| `POST /api/memory/nodes/:id/restore?repo=…` | `{ node, log }` | 409 when already active, at 2,000 active nodes, or at 50 active constraints with a computed check. |
| `POST /api/memory/nodes/:id/confirm?repo=…` `{ touched_since }` | `{ node, log }` | "Still true": resets the marks. `touched_since` is the count you saw, 0 for none; 409 when it is another one now, or when the node is retired. See [Staleness](memory.md#staleness). |
| `DELETE /api/memory/nodes/:id?repo=…` | 204 | Removes the text everywhere; the log keeps the id, the scope and the time. Works also when memory is off. |
| `GET /api/memory/log?repo=…` | `{ entries, next_before }` | Newest first. `node=<id>` keeps the lines of one node; `before=<seq>` pages back; `limit` 1 to 100; `served=hide` leaves out the `served` lines (`show`, the default, keeps them). Readable when memory is off: it holds no node text. No route changes or removes a line. |
| `GET /api/memory/stats?repo=…` | `MemoryStats`: `{ enabled, at, switches, numbers? }` | What memory was used for, and the finished runs before and after the switch. Counts, times and nothing else: no text of a note, a ticket or a report. `numbers` is absent when the memory log of the scope has no line. Readable when memory is off. How each number is counted: [memory.md](memory.md#numbers). |
| `GET /api/memory/suggestions?repo=…` | `{ enabled, suggestions, more, runs_left_out?, entries_left_out? }` | Notes that code proposes from the runs of the last 30 days, newest run first, at most 50 (`more: true` when there are more). Nothing is stored by the read. With memory off: `enabled: false` and an empty list. `runs_left_out: true` when more than 500 runs ended in that time; `entries_left_out: true` when a run has more than 100 blockers or 100 open decisions, of which only the first 100 are suggested. See [Suggestions](memory.md#suggestions). |
| `POST /api/memory/suggestions/accept?repo=…` `AcceptMemorySuggestionRequest` | 201 `{ node, log, notice? }` | `{ key, kind, title, body?, anchors?, concept?, review_after? }`: what the person saved. The server takes the source and `text_origin` from the run, so the request refuses these fields, `supersedes` and any unknown one (400). 404 when no run gives this key in this scope; 409 when it was accepted, dismissed or remembered before, when memory is off, or at 2,000 active nodes. |
| `POST /api/memory/suggestions/dismiss?repo=…` `{ key }` | 204 | The suggestion does not come back. Only the key is stored. Twice is fine. 404 and 409 (memory off) as above. |

## Automatic delivery

The delivery decision reads the setting and records its result in `delivery.decided`. What the server does with it depends on `BRT_AUTO_DELIVERY` ([configuration.md](configuration.md)): in `shadow` mode, the default, every run still waits for a person, whatever the setting says; with `on`, a ticket run, on one repo or on a workspace, with the result "automatic" is delivered and merged without a person. See [The decision](../architecture/automatic-delivery.md#the-decision). The web UI uses only the routes below: the section "Automatic delivery" in Settings, the mark with the stop in the sidebar, and "Why this run waits for you" on the Evaluate page ([guide](../guides/automatic-delivery.md)).

The setting is kept per repo alias, per workspace name and per project id, off by default, and each entry is **bound** to what a person confirmed: the forge project and the machines. A forge project is `{ forge, host, path }`, made by the server from what a runner reports (`hello.repo_remotes`): the origin URL without its login must be `https` or ssh (also the scp form `user@host:path`), in printable ASCII only, without `%`, `?`, `#` or a backslash, with a host that has a dot; the default port is dropped and another port stays part of the host; the path loses `.git` and slashes at the end and must equal the `project` of `workflow.env` (on `github` exactly `owner/name`; `gitlab` keeps its subgroups); origin must push where it fetches from (see `origin_pushes_elsewhere` below); `FORGE_HOST`, when set, must be the origin's host. For `github` and `gitlab` the path is compared in lower case, for any other forge as written. Anything else is unknown, and unknown never binds or matches. A missing or unreadable entry means off; an unreadable stop switch means stopped. Schemas are in [`auto-delivery.ts`](../../packages/protocol/src/delivery/auto-delivery.ts).

| Field | Meaning |
|---|---|
| `stopped` | `{ at, by, unreadable? }` while all automatic delivery is stopped. `by` is the person, or `{ env: "BRT_AUTO_DELIVERY" }` when the server runs with `BRT_AUTO_DELIVERY=off`. `unreadable: true`: the stored stop cannot be read (then `at` is 1970-01-01 and `by.login` is `unknown`); it still stops. The stop wins over every entry below. |
| `repos.<alias>` | `{ enabled, max_changed_lines, max_files, protected_paths, merge_method, changed_at, changed_by, binding?, merge_method_changed_by_server?, protection? }`. Defaults: 400 changed lines, 15 files, no own protected paths, `merge`. `merge_method_changed_by_server`: `{ at, from, reason }` while the method is the one the server set when the default changed from `squash` to `merge` and no person has set it since (see the log below). |
| `protection` | Repos only: the runner's claims about the default branch, one per bound machine that answered: `{ state, required_checks, checks_left_out?, reason?, detail?, branch?, read_at, machine_id, enrolled_at, project, by_server? }`. `state` is `protected`, `unprotected` or `unknown`; `required_checks` at most 20 names (empty unless protected). `read_at` is the server's receive time. `reason` is a code (`no_required_check`, `checks_not_enforced`, `login_can_skip`, `pipeline_not_required`, `skipped_pipeline_allowed`, `forge_refused`, `not_found`, `unreadable`, `answer_changed_project`, `branch_unknown`, `rules_unreadable`, `too_many_rules`, `skip_unknown`, `failed`, `other_forge`, `project_differs`, `not_this_repo`, `busy`, `too_old`, `no_answer`, `offline`, `answer_invalid`, `timed_out`, `gitlab_not_verified`; and, made by readers of the entry, `not_asked` for a bound machine without a claim and `old` for a "protected" claim older than a day); `detail` is the forge's own message, at most 300 characters, the runner's text: show it as plain text. `by_server: true`: the server made the claim because no answer came. Only claims of machines bound now with the same `enrolled_at` and the bound project are served. Dropped when the entry is switched off. Read only by the page and `delivery.decided`. |
| `workspaces.<name>` | `{ enabled, changed_at, changed_by, binding? }`. |
| `projects.<id>` | `{ enabled, changed_at, changed_by, binding? }`, only of projects that exist; absent when no project has an entry. A project only restricts: a run needs the switch of its stored project, or, with none stored, of every project that holds its repo. A project without an entry counts as off. `binding` is `{ repos, workspaces }`, the members a person confirmed; a member that joined later or came back is not in it, and the project does not let its runs through. |
| `binding` | What a person saw and confirmed when switching on: `{ project, machines }` for a repo, `{ machines }` for a workspace. `project` is `{ forge, host, path }` (see below); `machines` are `{ id, enrolled_at }`, at most 50. Absent: the entry was stored before bindings, was switched off, or was changed by an older server since; it counts as off until a person switches it on again. An entry with no machine left counts as off too. |

`changed_by` and the actor of a log line are `{ login, name?, user? }`. `user` is the id of the user the login belongs to; `name` is then the name of that user, and a `name` in the request is ignored. Without `user`: `login` is 8 hex characters made from the hash of the browser login (`no-login` with `BRT_AUTH=off`, `unknown` for a stored value that cannot be read; in a log line also `orchestrator`, a change the server made itself, never a person); `name` is what the person typed, **not verified**: NFKC, trimmed, 1 to 60 characters, no control, format, line or paragraph separator character. Clients must show it as plain text, never as markup.

Who may call: only a person with the login cookie. A request with an `Authorization` header (runner token, machine token, metrics token, UI token) answers 401 on every write, also with a valid cookie and also with `BRT_AUTH=off`; another Origin or Host answers 403 as on every route. No runner frame and no run event changes the setting or the log. With `BRT_AUTH=off`, every caller without a token counts as a person (as for memory), but only "switch off" and "stop" work: switch on, a condition and release answer 409 "automatic delivery needs the login".

| Route | Answer | Notes |
|---|---|---|
| `GET /api/auto-delivery` | `{ auto_delivery, builtin_protected_paths, login_required, mode }` | `mode`: `shadow`, `on` or `off`, from `BRT_AUTO_DELIVERY`; an older server does not send it (read it as `shadow`). `builtin_protected_paths`: the paths that are always protected (`.github/**`, `.gitlab-ci.yml`, `.gitlab/**`, `.circleci/**`, `agent-docs/**`, `**/.claude/**`, `**/AGENTS.md`, `**/CLAUDE.md`, `**/CODEOWNERS`, `.gitmodules`, `**/.gitattributes`). |
| `PUT /api/auto-delivery/repos/:alias/enabled` `{ enabled, confirm?, name?, if_changed_at?, bind? }` | 200, same as `GET` | Switch on needs `confirm` (the alias typed again), `name` (at most 60 characters), `if_changed_at` (the `changed_at` you read, or `null` when the repo had no entry; 409 when it changed) and `bind`: the `bind` of `GET .../binding`, sent back as read (400 without it). 409 when nothing can be bound, or when what would be bound now differs in any part (another project, another machine, a machine enrolled again): the server never binds what the person did not see. Switch on stores the binding and logs it (field `binding`); switching on an entry that is on but not bound binds it. Switch off removes the binding. Switch off needs none of these and is never refused for a conflict. 404 when no machine reports the repo since the server started (switch off of a stored entry still works). |
| `PUT /api/auto-delivery/workspaces/:name/enabled` | 200, same as `GET` | As for a repo, with the workspace name. |
| `PUT /api/auto-delivery/projects/:id/enabled` `{ enabled, confirm?, name?, if_changed_at?, bind? }` | 200, same as `GET` | As for a repo. `confirm` is the name of the project; `bind` is the `{ repos, workspaces }` of `GET .../binding`, and 409 when the members changed since. Sent for a project that is on, it confirms the members of now. 404 for an unknown project. |
| `GET /api/auto-delivery/projects/:id/binding` | `{ scope: "project", id, name, bind, problem? }` | The members switching on would confirm now; `bind` is `null` for an empty project. |
| `PUT /api/auto-delivery/repos/:alias/condition` `{ <one condition>, confirm?, name?, if_changed_at }` | 200, same as `GET` | Exactly one of `max_changed_lines` (1 to 5,000, the `brt:diff-size` limit), `max_files` (1 to 1,000), `protected_paths` (at most 50, each at most 200 characters), `merge_method` (`squash`, `merge`, `rebase`). `if_changed_at` is required. Any other field answers 400. A change that **loosens** (a higher limit, a list of paths that is not the old list plus new paths, another merge method) needs what switching on needs: `confirm` (the alias typed again) and `name`, also while the repo is off. A change that tightens (a lower limit, paths only added) needs neither. |
| `POST /api/auto-delivery/stop` `{ name? }` | 200, same as `GET` | Stops all automatic delivery. Needs nothing else: no precondition, no known repo, works with `BRT_AUTH=off`. Stopping again changes nothing and writes no line. 503: the database is locked, and automatic delivery may still be on; send the stop again. |
| `POST /api/auto-delivery/release` `{ confirm: "start", name, if_stopped_at }` | 200, same as `GET` | Starts again: the entries are as they were. For a stop with `unreadable: true`, `if_stopped_at` is the word `unreadable`. 409 when not stopped, when `if_stopped_at` is not the stored `stopped.at` (or `unreadable` for a readable stop), with `BRT_AUTH=off`, and always while the server runs with `BRT_AUTO_DELIVERY=off`. |
| `GET /api/auto-delivery/repos/:alias/binding`, `GET /api/auto-delivery/workspaces/:name/binding` | `{ scope, name, machines, bind, problem? }` | What switching on would bind now, for the confirmation. `machines`: every enabled machine that is online and reports the repo or workspace, `{ id, hostname, enrolled_at, bindable, reason?, project? }`; `reason` is `shared_token` (it connects with the shared `BRT_RUNNER_TOKEN`), `project_unknown` (its report of the repo cannot be read for sure), `origin_pushes_elsewhere` (its git pushes origin to another address than it fetches from: a `pushurl`, a `pushInsteadOf` rule, or more than one push URL) or `project_differs` (machines report different projects for the alias: then none is bindable). `bind`: `{ project?, machines }`, the bindable machines and their one project; `null` with `problem` when nothing can be bound. Needs the login cookie. |
| `POST /api/auto-delivery/repos/:alias/machines`, `POST /api/auto-delivery/workspaces/:name/machines` `{ machine: { id, enrolled_at }, confirm, name, if_changed_at }` | 200, same as `GET` | Adds one machine to a bound entry. As deliberate as switching on: `confirm` (the alias or name typed again), `name`, `if_changed_at` (409 when it changed), and the machine exactly as `GET .../binding` lists it: online, bindable, enrolled at that time (409 otherwise), and for a repo reporting the bound project. 409 for an entry with no binding ("switch it on again"), a machine bound already, more than 50 machines, and with `BRT_AUTH=off`. One log line, field `binding`. |
| `DELETE /api/auto-delivery/repos/:alias/machines/:id`, `DELETE /api/auto-delivery/workspaces/:name/machines/:id` | 200, same as `GET` | Removes one bound machine. Needs nothing else, also with `BRT_AUTH=off`: it only narrows. 404 when the machine is not bound. One log line, field `binding`. |
| `POST /api/auto-delivery/repos/:alias/protection` `{}` | `{ stored, claims, state }` | Asks the runner whether the repo's default branch is protected with a required check on the forge: a read through the runner's forge login, GET requests only; it changes no setting. For a repo that is on and bound: every bound machine that is online, for the bound project; the answers are stored in the entry's `protection` (`stored: true`) and each runner answer writes a log line with the field `protection`. Otherwise (the switch-on confirmation): one machine that `GET .../binding` would bind, for that project; nothing is stored (`stored: false`), and switching on within 10 minutes stores that answer if its machine is bound. `claims`: see `protection` above. Waits up to 60 s per machine; a machine that does not answer, is offline or has a runner without the capability `forge_protection` gives `unknown` with the reason `no_answer`, `offline` or `too_old`. 409 when no online machine reports the repo, when the bound machines are all offline, or while a read of the same repo runs. 429 within a minute of the last read of the repo, with the seconds to wait in `error` (the confirmation opened again gets the answer it read instead). Switching on and adding a machine also ask the bound machines that are online, in the background. |
| `GET /api/auto-delivery/log` | `{ entries, next_before }` | Newest first. One line per changed value: `{ seq, at, actor, scope, name?, field, old_value, new_value, reason? }`; `reason` only on a line of the actor `orchestrator`: at each start of the server with `BRT_AUTO_DELIVERY=off` (scope `stop`, field `stopped`), and once per repo, when the server moved a stored `squash` that no logged line of a person chose to the new default `merge`. Setting the method of such a repo to the same value writes a line of the person, so the choice is logged; `scope` is `repo`, `workspace`, `project` (`name` is the project id) or `stop`; for a project, `field` `members` has one removed member (`{ repo }` or `{ workspace }`) as `old_value`, `deleted` has the deleted project, and a plain save that changes a binding writes a line of `orchestrator` with its `reason`; `field` `binding` has the binding before and after (or `null`), so switching on writes two lines with the same `at`; `field` `protection` has one runner answer of one machine as `new_value` (the claim stored before for that machine, or `null`, as `old_value`), written only when the machine's state changes; a claim the server made because no answer came writes no line; `old_value` is `null` for a repo or workspace that had no entry. Filters: `repo=<alias>`, `workspace=<name>`, `project=<id>` (also of a deleted project) or `scope=<repo\|workspace\|project\|stop>` (at most one), `before=<seq>`, `limit` 1 to 200 (default 50). No route changes or removes a line, and the table refuses an update or a delete. |
| `GET /api/auto-delivery/repos/:alias/deliveries` | `{ deliveries, not_looked_at }` | The last 10 automatic deliveries of the repo, newest merge first: `{ run_id, ticket?, ticket_title?, forge?, pr_url?, merged_at?, changed_lines?, files?, looked_at?, state?, earlier?, on_default?, other_base?, workspace?, repos? }`; the size is the one the decision measured. In the list is each run of which BRT merged a change of the repo without an approval, also without `delivered_by` (the runner said so after the run was stopped, or the merge is not as expected); a merge that is `unknown` is not. Then `state` is the state of the run now. `earlier: true`: the merge is of an earlier change of the run; `pr_url` is always the change request of the merge. `on_default` (`no` or `unknown`) and `other_base` for a run on one repo whose merge is not known to be on the default branch. For a workspace run, `repos` is `{ repo, state, on_default, other_base? }` per repo: `on_default` is `yes`, `no` or `unknown` (whether the change is on the default branch, as far as the server knows). `not_looked_at` counts all of the repo without the mark. An unknown repo has an empty list. |

A change, its `changed_at` and `changed_by`, and its log line are written in one transaction. Open pages get the new settings on the feed (`settings` frame).

**Protected paths.** A pattern is matched against the whole repo-relative path. `*` and `?` stay inside one folder name; `**` as a whole segment is any number of folders, also none. So `*.md` is the top folder only, and `**/*.md` is every folder. Refused with 400: an absolute path, `~`, a backslash, a `.` or `..` folder, an empty folder name (`src/` or `a//b`: write `src/**`), `**` inside a name, `[ ] { } !`, a control character or NUL, a space at either end, a pattern made only of `*` and `**` (it matches every file), a pattern listed twice, and a pattern of the built-in list.

## Notifications

When a run starts to wait for you (`to_evaluate`, `needs_attention`, `needs_input`) or ends (`delivered`, `failed`), the server sends a `POST` to `webhook_url`, once per state change, with a 5 s timeout, on a new connection each time, and no retry. So a receiver can restart between two notifications and gets both, and none arrives twice; one sent while the receiver is down is lost. A failure is logged and counted in `brt_notifications_failed_total`; it never blocks the run. The browser gets its own notification from the feed.

```json
{
  "type": "run.state",
  "run": {
    "id": "…", "kind": "ticket", "repo": "solar", "state": "to_evaluate",
    "title": "Fix the login timeout", "ticket": { "number": 42 },
    "updated_at": "2026-12-15T10:00:00.000Z"
  },
  "project": { "id": "alpha-k3f9", "name": "Alpha" },
  "reason": "…",
  "url": "https://orchestrator.example/…"
}
```

The body never carries the prompt, the instructions or the transcript. `run.pr_url` is set once delivered, `run.delivered_by` is `"auto"` when no person approved the change and it is merged, `run.no_independent_check` is `true` when no required check of the forge was known for an automatic merge, `run.forge` is `"gitlab"` for a merge request, and a workspace run has `workspace` and `change_requests` instead of `pr_url`; each of them has `merge` (the state per repo above) after an automatic merge step, and `revert` once a person asked for one. `reason` (at most 300 characters) can quote an error of the runner, git, the forge or a setup command. `url` is set when `public_url` is.

A second `type`, `run.revert`, has the same body with `run.revert`: `{ state, merged_by?, pr_url? }`. It is sent when a [revert](../architecture/merge-and-revert.md#revert) was merged by BRT, could not be made, is left to a person, or cannot be confirmed. `run.state` stays `delivered`. `reason` says it in words, for example "Revert merged automatically". A merge of the revert by a person is not announced, unless it corrects an earlier "not confirmed".

A third `type`, `run.change_request`, has the same body and is sent only with `change_request_notice` on: when the open change request of a delivered run starts to need a look, once until that is gone and comes back. `run.state` stays `delivered`. `reason` says why in fixed words, for example "The pull request needs a look: checks fail, it conflicts with its base branch."; for a workspace run it starts with "Repo web: ", and each change request has its own notification. No name of a check and no text of a comment or review is in it.

A [schedule](../guides/schedules.md) that starts to be held back sends another body, with no `run`: `{ "type": "schedule", "schedule": { "id", "name" }, "outcome", "reason", "url"? }`. It is sent once, not at every time, until a check goes well again (for the limit per day: once per day). A missed or interrupted time sends one too. A receiver that reads `run` of every message must look at `type` first.

`project` (optional) is the project of the run, by `projectOf` with the projects of the moment the notification is sent: its `id` and its `name` of now (a rename is seen, a deleted project is replaced by the project the run belongs to now). It is absent for a run in "Other" and when no project is defined; the rest of the body is then the same as before, byte for byte. `name` is the text a person typed in Settings: at most 60 characters (a longer stored one is cut, with `…`), without control, bidirectional or zero-width characters (refused on save), escaped as JSON like every string of the body. Treat it as text, not as markup. A browser that muted a project (switcher, "Mute notifications") changes nothing here: the webhook gets every run.

## Live feed: `/api/feed`

A WebSocket for the browser, with the same login as the API.

- After connect the server sends one `run` frame per run, one `machine` frame per machine, one `settings` frame (with `auto_delivery_mode`, the `mode` of `GET /api/auto-delivery`), then `ready`. After that it sends a new `run`, `machine` or `settings` frame on every change, and `machine_removed` when a machine is deleted.
- A `machine` frame that only follows a heartbeat of the runner leaves out `machine.preflight` when the preflight did not change, and carries `"preflight_unchanged": true`: the client keeps the preflight it has. The frames after connect always carry the preflight. `machine.preflight_run` is always in the frame, and so is `machine.doctor`: `{ enabled, repos }` with the result of the [gates check](../guides/gates-from-a-template.md#the-runner-checks-the-gates-by-itself) per repo (`state`: `passed`, `failed` or `could_not_run`; `failing_gates`, `reason`, `finished_at`). It is absent for an older runner, and a repo with gates that is not in `repos` was not checked yet.
- `{ "type": "activity", "run_id", "at", "tool", "target"?, "ended_at"?, "end_unknown"?, "late"? }` names the last tool call of a working run (states `preparing`, `running`, `delivering`), for every client, also one that did not subscribe to the run. It comes at most once per run every 2 s; the last change of a burst is always sent. `at` is when the server received the `tool.started`, by the server's clock. `tool` is the tool name (at most 64 characters). `target` is only set for `Read`, `Edit`, `MultiEdit`, `Write` and `NotebookEdit`: the file name without its folder, with control characters, bidirectional marks, zero-width characters and line separators removed, tokens redacted, at most 80 characters. No command, prompt, URL or other tool input is ever sent. `ended_at` is set when that call reported its end (`tool.finished`, or `policy.denied` with its `tool_use_id`); with `end_unknown: true` the turn or the session ended first. `late: true` marks a call that happened more than 10 s before it reached the server, by the runner's clock corrected with the offset of its last heartbeat (a backlog after a reconnect); `at` is then that corrected time. A client shows a late call but does not treat it as news. A client reads this frame leniently: it cuts longer values to the limits, ignores unknown fields, and drops a frame that still does not fit without an error. The frames after connect carry the known activities after the `run` frames. Nothing is stored: a server restart forgets them, and a run that leaves the working states has none. An older client ignores the frame.
- The client sends `{ "type": "subscribe", "run_id": "…", "after": <cursor> }` to get the stored events of a run with a larger cursor, then `subscribed` with its `run_id` when those are all sent, and then every new one as `event` frames, and `unsubscribe` to stop.

## Runner hub: `/hub`

The WebSocket that runners dial. A runner proves itself with `Authorization: Bearer <machine token>`; the token belongs to one machine, and events are accepted only for that machine's runs. The frames are in [`packages/protocol/src/wire/frames.ts`](../../packages/protocol/src/wire/frames.ts) and the commands in [`commands.ts`](../../packages/protocol/src/wire/commands.ts). This is internal to BRT; see [Protocol between server and runner](../architecture/protocol.md).
