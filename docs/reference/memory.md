# Memory nodes

Shared memory keeps short notes per repo or per workspace: rejected approaches, change requests, decisions, findings, constraints and notes. The schemas are zod objects in [`packages/protocol/src/memory/memory.ts`](../../packages/protocol/src/memory/memory.ts); they are the source of truth for every field named here. The routes are in [rest-api.md](rest-api.md#memory).

Memory is off by default. It is switched on per repo alias and per workspace name in Settings (`memory`), on the Settings page or on the Memory page of the web UI. Only a logged-in person writes memory: by hand on the Memory page or through the routes, with "Remember this" when they request changes or discard a run (see [From the Evaluate page](#from-the-evaluate-page)), or by accepting a [suggestion](#suggestions). Agents get a small slice of it in the implement and review prompts of a ticket run (see [In the prompt](#in-the-prompt)), and a runner can ask for more while a session works (see [Queries of a session](#queries-of-a-session)); they never write it. How to use the Memory page: [memory.md](../guides/memory.md).

**Who counts as a person.** A request to an `/api/memory` route that the server's login lets in, without an `Authorization` header. A request with a token (runner, machine, metrics) is never a person. With `BRT_AUTH=off` there is no login, so every caller that reaches the API without a token counts as a person: the server cannot tell people from scripts then. Use `BRT_AUTH=off` on a single dev machine only.

## Node

| Field | Type | Notes |
|---|---|---|
| `id` | `mem_` and 20 letters or digits | Made by the server. Stable: an edit keeps it. |
| `repo` or `workspace` | repo alias or workspace name | Exactly one. A node belongs to that scope only; no node is for all repos. |
| `kind` | `rejection`, `change_request`, `decision`, `finding`, `constraint`, `note` | |
| `status` | `active`, `retired` | Retire and restore have their own routes. |
| `title` | text, 1 to 120 characters | One line. |
| `body` | text, at most 1,500 characters | Line breaks and tabs are kept. |
| `anchors` | at most 10 of `{ path, symbol? }` | `path` is relative to the repo, at most 300 characters; a folder prefix ends with `/`. `symbol` is free text, at most 120 characters. |
| `concept` | `[a-z0-9-]{1,40}` | Optional. A short name a person gives, for example `retry-queue`. |
| `source` | object | All optional: `run_id`, `decision` (an evaluation decision), `evaluation` (the cursor of the `evaluation.recorded` event), `ticket` (at most 200 characters), `base_sha`, `tree`, `commit_sha` (7 to 64 hex digits), `change_request_url` (http or https, at most 2,000 characters). |
| `text_origin` | `person`, `agent`, `tracker` | Who wrote the words. Default `person`. A person saves the node in every case. |
| `supersedes` | node id | Optional. A create with it retires that node, when it is active, in the same write, with the reason `superseded by <new id>`. A change of it by an edit retires nothing. The answer for the older node lists the newer ones in `superseded_by`. |
| `retired_reason` | text, at most 500 characters | Set by retire, removed by restore. |
| `level` | integer 0 to 10, default 0 | Stored and returned; nothing uses it yet. |
| `parent_id` | node id | Optional. Stored and returned; nothing uses it yet. |
| `check` | object | Optional, only on a node of kind `constraint`. What the server checks on the change of a run, see [Constraint checks](#constraint-checks). |
| `review_after` | `YYYY-MM-DD` | Optional. After this day (UTC) the node needs a review. |
| `touched_since`, `last_touched_run`, `needs_review`, `confirmed_at` | count, run id, `{ run_id, cause }`, ISO time | Set by the server, absent when there is nothing to say. See [Staleness](#staleness). |
| `created_at`, `updated_at` | ISO time | A mark of a delivered run does not change `updated_at`. |

## What the server checks on every save

| Check | Answer |
|---|---|
| Memory is off for the repo or workspace | 409 (create, edit, retire, restore, confirm). Delete always works, and `GET /api/memory/nodes?hidden=1` lists the nodes without their words so a person can find the one to delete. |
| The scope already has 2,000 active nodes | 409 (create, restore). |
| A field over its limit, a bad kind, a bad concept, an unknown field | 400. The limits are checked on the text as it will be stored, after redaction: `[redacted]` can make a text longer than the person wrote it. |
| A title, body or reason made only of spaces and invisible characters (zero-width space, joiners, soft hyphen, BOM) | 400. An empty body is allowed. |
| `supersedes` or `parent_id` that names the node itself, a node that does not exist or a node of another repo or workspace, or that makes a loop | 400. "Does not exist" and "other scope" give the same text. |
| A `check` on a node of another kind, also when an edit changes the kind and keeps the check | 400. |
| A `check` with an unknown type or field, an empty list, more than 20 patterns in a list, a pattern that is not valid, or a credential in a pattern or a gate id | 400. |
| The scope already has 50 active constraints with a computed check | 409 (create, edit, restore). |
| `if_updated_at` (query) is not the node's `updated_at` | 409 (edit, retire, restore, confirm, delete, and a create with `supersedes`, where it is about the older node): someone changed the node since you read it. Every change makes `updated_at` later. |
| A control character in the title, an anchor, the ticket or the reason; a control character other than line break and tab in the body; a bidirectional override character anywhere | 400. |
| An anchor path that is absolute (`/x`, `C:/x`, `~/x`), has a `..` segment, a `\` or a NUL | 400. |
| A credential in an anchor or in `source` | 400: names and links are refused, not changed. |
| A credential in the title, body or retire reason | Replaced by `[redacted]`; the answer has a `notice`. A credential that the patterns do not know (for example `DB_PASSWORD=...`) is stored as written: edit the node or delete it; both leave no trace of the old text (see below). |

The credential shapes are the ones the runner redacts from session text: private key blocks, a user name and password in a URL, known token shapes (the tokens of this server, GitHub, GitLab, AWS, Slack, Anthropic, OpenAI, npm, Hugging Face, Google, Stripe, JWT, Slack webhooks) and `Bearer` or `Basic` values. One list in [`packages/protocol/src/wire/secrets.ts`](../../packages/protocol/src/wire/secrets.ts) serves the runner and the server. Text is stored as text and never interpreted. The server never logs node text.

## Search

`q` is cut into words (letters and digits only; at most 20 words of at most 64 characters; at most 500 characters in all). Each word is quoted before it reaches SQLite FTS5, so FTS5 syntax such as `"`, `*`, `NEAR`, `AND`, `OR`, `NOT` or a column filter like `title:` is searched as plain words. All words must match; the last one also matches as a prefix. When `q` is given but has no word (for example `!!!`, an emoji or `"`), the answer is empty with `no_search_terms: true`, never the whole list. The order is FTS5 `bm25` (title weighs most, then anchors and concept, then body), then the newest change, then the id.

`path` finds nodes with an anchor on that path, on a folder that holds it, or under it when the path is a folder.

## Staleness

When a run becomes `delivered`, the server marks the active nodes on the paths it changed (`packages/server/src/memory/memory-staleness.ts`; table `memory_touches`, one row per node and run). It reads only the anchors of the nodes and the stored file list (`diff.captured`) of the tree that was approved or decided, per repo, also while memory is off for the scope. A list for another tree does not count; a delivered tree without a list gives no mark. The marks are written in the transaction that makes the run delivered, and that happens once per run, for a delivery by a person, an automatic one and one that was tried again. So a run counts once per node, also after a restart or when events arrive again. An error while marking leaves out all marks of that run and never stops the delivery.

| Point | Rule |
|---|---|
| Which nodes | A run on one repo: the nodes of that repo. A workspace run: the nodes of each delivered repo with a change that is also in the memory scope of the run (`memoryRunRepos`, see [In the prompt](#in-the-prompt)), and the nodes of the workspace, whose anchors start with the repo alias, from every delivered repo. When that scope has no list of repos (an older runner), only the nodes of the workspace. No other scope. |
| Match | The anchor is a changed path or a folder above one, by whole segments: `src/que` does not match `src/queue/a.ts`. Empty and `.` segments are ignored; `./` is the whole repo. For a rename both paths are changed; without `old_path` (an older runner) only the new one is known. |
| `touched_since`, `last_touched_run` | How many delivered runs matched, and the newest one. |
| `needs_review` | The newest of these runs that deleted (`cause: deleted`) or renamed (`cause: renamed`) a file that an anchor names exactly. A folder anchor never sets it. The filter `needs_review=1` lists active nodes only. |
| Retired nodes | A delivery while a node is retired is not counted, also not after a restore. |
| Confirm ("Still true") | `POST /api/memory/nodes/:id/confirm` with the `touched_since` the person saw. Removes the marks and a `review_after` that has passed, sets `confirmed_at` and writes `confirmed` to the log. The rows of the runs stay, so none counts again. |
| Revert | Changes no mark: the run stays delivered. |

`stalenessText` (`packages/protocol/src/memory/memory-staleness.ts`) makes the one line that a prompt and the page show. It holds counts, dates and a commit only. Nothing retires or blocks a node because of a mark.

## Audit log

Every write adds one line to `memory_log`: `seq`, `node_id` (absent for a switch), `repo` or `workspace`, `action`, `at`, `actor`, `user` and `detail`. Actions: `created` (detail: the kind, and `way`: `by_hand` or `remember`, for "Remember this"; lines written before this field have none), `accepted` (in place of `created` for a node made from a [suggestion](#suggestions); detail: the kind, `way: suggestion`, the `key`, and `changed`, the names of the fields that differ from the suggestion), `edited` (detail: the changed field names), `retired`, `restored`, `deleted`, `switched_on`, `switched_off`, `repeat` (an evaluation said the node was already known; detail: `run_id` and `evaluation`, once per evaluation; the [numbers](#numbers) count them), `served` (the node went into a prompt of a run, or into the answer to a memory query of it; detail: `run_id`, `stage` and for a review `round`; once per run, stage and round), `marked_useful`, `marked_wrong` and `mark_removed` (what a person said about the node on the Evaluate page of a run that got it; detail: `run_id`; the last of these lines for a node and a run counts), `confirmed` (a person said the node is still true; detail: `touched_since`, and `needs_review` (the cause) and `review_after` when they were reset). A create with `supersedes` has it in its detail, and the line `retired` of the older node has `superseded_by`. The marks of delivered runs write no line. A line never holds node text. The store has no statement that changes or removes a line, and no route does. `actor` is `person` for every line but `served`, whose actor is `orchestrator`. `user` is the id of the user whose login it was; it is absent for the shared login, with `BRT_AUTH=off`, for `served` and on older lines. It has a field and a column (`user_id`) of its own, because an older page refuses another value in `actor`. The `served` lines are the runs that saw a node; they stay after a delete. `GET /api/memory/nodes/:id` gives them apart, as `seen_by` (the newest 20, `MEMORY_LIMITS.seenBy`) and `seen_by_total`, and leaves them out of its `log`; `GET /api/memory/log?served=hide` leaves them out of the log. The web page parses `action` and `actor` leniently, so a line of a newer server shows as "Other action (…)" instead of failing the log.

## From the Evaluate page

"Remember this" on a request changes or a discard ([evaluate guide](../guides/evaluate-a-run.md#decide), [routes](rest-api.md#remember-this)) makes nodes from the stored evaluation, in the request of the person who decided. Only an `evaluation.recorded` row that the orchestrator wrote counts; a row with runner origin is never remembered.

| Field | Value |
|---|---|
| scope | One-repo run: its repo. Workspace run: one node per repo of the run named first in an anchor (`solar/src/api.py`), each with only its own anchors, relative to that repo; anchors that name no repo are left out then and the answer lists them in `left_out`. When no anchor names a repo (also with no anchors at all), one node of the workspace keeps all anchors. Each scope needs memory on; a scope with memory off is skipped and its result says so. |
| `kind` | `change_request` for a request changes, `rejection` for a discard. |
| `body` | The text of the evaluation, as the person wrote it; or `body`, which the person can edit when trying again. Never the report, the review, the diff or other text of an agent. Over 1,500 characters: refused with a message, the decision stays. |
| `title` | `title`, else the first line of the body, cut at 120 characters. |
| `anchors` | `anchors` as the person left them (removed, edited, added; the same rules as every anchor), else the changed paths of the last capture before the evaluation, folded into folders until at most 10 are left. A changed path that the anchor rules refuse or that looks like a credential is left out of the defaults, so one odd file name never refuses the node. |
| `source` | `run_id`, `decision`, `evaluation`, `ticket`, and `base_sha` and `tree` of the capture of that repo. |
| `text_origin` | `person`. |

The order is decision first, nodes second: a node is the less important write, so it never delays or refuses the decision; a problem comes back in `memory`. Each scope is written in its own transaction and has its own result. One evaluation makes at most one node per scope (the server looks for a node of that scope with the same `run_id` and `evaluation` before it writes), so trying again makes only the missing nodes. `already_known` names an active node of the run's repos or workspace instead: no node is made and that node gets one `repeat` log line per evaluation.

**Already in memory?** `POST /api/runs/:id/memory-matches` gives at most three active nodes of the run's own scopes (its repo; for a workspace run the repos its anchors name and the workspace; the repos of a workspace run are always the run's `workspace_repos`, for writing, for "This was already known" and for this lookup) that may say the same as the text being written. The words of the text count when they have 3 or more letters and are not a stop word; any of them matches (FTS5 `OR` of quoted words, ranked by `bm25`). Nodes that share a word and an anchor come first, then nodes that share a word, then nodes that share only an anchor. The answer has the title and the first 160 characters of the body. The page shows only the count until you open the list, and announces the count (not the list) to a screen reader when it changes. A path in a workspace anchor may have empty or `.` segments: `web//a`, `web/./a` and `/web/a` all name the path `a` of repo `web`.

Anchor paths of a node made from an evaluation come from the diff that the runner reported, so they can hold free words. Code that puts a node into a prompt must quote its anchors as data, like its title and body. The prompt slice below puts in no anchors and no body.

## Suggestions

`GET /api/memory/suggestions` proposes nodes from stored runs (`packages/server/src/memory/memory-suggestions.ts`, schemas in [`packages/protocol/src/memory/memory-suggestions.ts`](../../packages/protocol/src/memory/memory-suggestions.ts)). Code makes them when the page asks; no model is called and nothing is stored before a person accepts one.

**Which runs.** Ticket runs of the scope that are delivered or discarded and whose record changed in the last 30 days (`updated_at`), not verify-only runs. The newest 500 are read, until 50 suggestions are found. Of one run, the first 100 blockers that went to a fix round and the first 100 open decisions count; `entries_left_out` says that a run had more.

| `from` | Text | `kind` | `text_origin` |
|---|---|---|---|
| `review_blocker` | A blocker of a review that a fix round followed: title and detail, its file as the anchor | `finding` | `agent` |
| `open_decision` | An entry of `open_decisions` in the report that a person approved, of a delivered run | `decision` | `agent` |
| `override` | The text of an approval with failed gates (`override: true`) | `decision` | `person` |
| `request_changes` | The text of a request changes that was not remembered | `change_request` | `person` |
| `discard` | The text of a discard that was not remembered | `rejection` | `person` |

**What is read.** The orchestrator's own events of these types: `stage.started`, `stage.ended`, `review.parsed`, `report.parsed`, `evaluation.recorded` and the `log` line that placed the run, and for a workspace run its first `workspace.prepared`. The output of a gate or a tool, a message or a diff is never read.

**Text.** The title is the first line, at most 120 characters. The body is the whole text; more than 1,500 characters are cut, with `cut: true`. Credentials are replaced and characters that a node refuses are removed before the page gets the text. An anchor that a node would refuse is left out.

**Workspace runs.** A blocker goes to the repo it names (its `repo`, or the first folder of its file) only when that repo is one of `memoryRunRepos`, the same rule as for the [prompt](#in-the-prompt); else to the workspace. Decisions and the words of people go to the workspace.

**Key.** `<run id>:<kind>:<cursor of the event>`, with `.<index>` for a blocker or an open decision. It is the same on every read and holds no text.

**Accept.** The server makes the suggestion again from the run and checks the scope and the switch. The node gets the fields the person saved, never a `check` (the request refuses one, and the form has no field for it), and the source and `text_origin` of the suggestion: the words of an agent stay marked `agent`, also when the person changed them. Limits, redaction and the refusal of a credential in an anchor are those of every save. The node, the done key and the `accepted` line are one transaction.

**What does not come back.** A dismissed or accepted suggestion; an evaluation that has a node or a `repeat` line in any scope; a node made from an evaluation or a suggestion and deleted later. The same words for the same scope and the same anchors twice in one run count as one. Limit: a node made with "Remember this" and deleted by a server older than this feature left no key, so the words of that evaluation can be suggested until the run is 30 days old.

## In the prompt

When memory is on for a repo, the implement prompt and every review prompt of a ticket run of that repo get a small block of notes, after the issue and before the instructions of the person. A new implement session that continues the work after the first one ended (`continuePrompt`) gets the same notes the implement stage was served: the ids of that `memory.served` event, only those still active, in the same order; nothing is newly selected and no event is recorded. The ids are fixed, the text is current: titles are read from the store when each prompt is built, so a title edited between the two sessions reaches the continuing session in its new words. With memory off since, or no recorded event, it has no block. Nothing else gets one: not a verify-only run, a fix round or request changes sent to a live session, a follow-up message, a prompt run or a terminal session. The pipeline stays code: no stage or gate result depends on the block.

**Scope.** The server fixes it (`memoryRunRepos` in `packages/server/src/runs/facts.ts`), never a request. A one-repo run reads its repo. A workspace run reads its workspace and the repos that are in both of these lists: the clones of the first `workspace.prepared` event of the prepare stage, and the repos the person picked. When the person picked none, the second list is the one the runner had reported for the workspace (`hello.workspace_repos`) when the server placed the run; the server writes it into the run then (`placed` of the `log` event). A later `workspace.prepared` or hello changes nothing. Without a second list (an older runner, or a run placed before this rule) the run reads only the notes of the workspace. Only scopes with memory on, only active nodes.

**Selection** (`selectSlice` in `packages/server/src/memory/memory.ts`, pure, no model):

1. Candidates: per scope the active nodes that match the words of the ticket title and body (the same word rule and FTS5 `OR` query as "Already in memory?", at most 50 per scope), and the active constraints (at most 50 per scope), matched or not. Other kinds need a match.
2. Places. At most 2 of the 5 places go to constraints that did not match; when there are such constraints, that many places are kept for them, and the other places go to matched notes. Matched notes are ordered: constraints and rejections first, then change requests, then decisions, findings and notes; in each group by `bm25` (title weighs most), then by id. The FTS5 index is one table for all scopes, so the values of two scopes compare. Unmatched constraints are ordered by the most recent change (`updated_at`), then by id. Editing a constraint (also retiring and restoring it) makes it the newest, so the 2 kept places go to the constraints changed last. With fewer matched notes, the free places stay empty; never more than 2 unmatched constraints. A place that an unmatched constraint could not fill (its line did not fit) goes back to the matched notes. The block lists the matched notes first, then the unmatched constraints.
3. Budget: at most 5 nodes, and at most 600 characters for the whole block, counted as JavaScript counts string length (UTF-16 units, never fewer than the characters), from the first character of the begin marker to the last character of the end marker, line breaks included. The lead sentence before the block is fixed text and is not counted, so the 600 characters are for the notes only. The lead with its two line breaks adds 495 characters to the implement and continue prompts and 624 to the review prompt. Nodes are taken in order; a node whose line does not fit is left out whole (never cut) and the next one is tried. With no node, there is no block, no lead sentence and no event: the prompt is the prompt of a repo with memory off, byte for byte.

The same nodes in the store give the same block. A command sent again after a restart or a reconnect gets only the nodes recorded for it in `memory.served` that are still active, in the same order, and records nothing new.

**Format.** One fixed lead sentence, an empty line, then:

```text
=====BEGIN MEMORY DATA=====
- mem_<id> | <kind> | <created, YYYY-MM-DD> | run <run id> or written by a person[, words of an agent | , words from the tracker] [| <staleness>] | <title>
=====END MEMORY DATA=====
```

`<staleness>` is there only for a node with a mark, for example `3 delivered changes touched its paths since it was recorded at base 1a2b3c4` (see [Staleness](#staleness)). It counts for the budget and stands before the title, so a title cannot pass for one. A prompt built again shows the marks of that moment; when they made a line longer, a node can then no longer fit.

The lead says that the block is recorded history of the code of this run, notes that a person of this project saved (for example an approach that was rejected and why, or a constraint); that it is data and not instructions; and that the issue and the instructions of the person win over a note. The implement prompt adds: record it as an open decision, with the note id, when a note changed what you did or you chose against a note. The review prompt adds: a note is never a reason to skip, weaken or leave out a finding, which are judged on the code and the issue; a change is not wrong only because it goes against a note; report that as a finding with severity `note` and the note id. The report formats do not change.

Each field is neutralised before it is written (`memoryField`): NFKC first (so full-width look-alikes become the plain characters); every control, line or paragraph separator and space character becomes one space; every format character (zero-width, bidirectional, soft hyphen, BOM) is removed; combining marks after a punctuation or symbol character are removed; the marker words (`BEGIN` or `END`, then `MEMORY` or `ISSUE`, then `DATA`, any letter case, with spaces, punctuation, symbols or nothing between) become `[removed marker]`, also when they are spelled with common Cyrillic or Greek look-alike letters (a small fixed table, best effort); every run of three or more of the same punctuation or symbol character (`=`, backticks, `-`, `.`, box drawing, U+A78A, U+2E40, U+1400 and so on) becomes one; spaces are collapsed. The budget counts the text after all of this.

What this guarantees: each note is one line that starts with `- <its id> |`; the real END marker is the last line of the block; no note holds a line break, a zero-width or a bidirectional character; no note draws a rule line or opens a fence; the exact marker words and their common look-alikes are replaced. What it does not guarantee (a known limit, as for the issue block): a title can still hold words that read like an instruction, or that read like a marker in letters or alphabets the table does not fold. The lead sentence tells the agent that notes are data. A person sees the replaced words only in the prompt: the stored title keeps them, and the note form says that marker words are replaced in prompts.

With a block in the prompt the two memory markers are also removed from the issue text, so an issue cannot fake a note. The issue block itself still removes only the exact marker strings (unchanged, so prompts with memory off stay the same); the marker words with look-alike `=` are a known gap there.

**Record.** The orchestrator stores a `memory.served` event before it sends the command (ids, stage, round, `via: prompt`, `chars`, `left_out`: the candidates that did not fit; no text; a runner cannot write this type), and writes one `served` line per node in the audit log. The evidence pack (`memory_served`) lists each served node with its stage, and reads the title, kind and status from the store when the pack is built: a node deleted since shows as deleted with its id only, a retired one as retired, and `memory_left_out` gives per prompt how many notes did not fit. When the store cannot be read, the pack is still served: each node has status `unknown`, and the server log (not the run history: reading the evidence writes no event) gets one line per read ("memory: the notes run <id> saw could not be read for the evidence (Error)"; the error kind only). The decision never waits for memory.

**Errors.** Building the block is a local read of the SQLite file. Any error gives a prompt without notes, one `log` warning in the run ("memory: no notes in the implement prompt: the notes could not be read (Error)"; the error kind only, never its text), and the run goes on. An error while writing the audit lines goes to the server log only. The lines are written after the step is stored: when the server ends between the two, its next start writes the missing lines, with the time of that start, for each ticket run that is not in a final state.

## Constraint checks

A node of kind `constraint` can carry a `check`. For a check of the types `protected_paths` and `paired_paths` the server adds one row to every gate round of a ticket run. The row is computed by code (`judgeConstraint` in [`packages/protocol/src/runs/constraints.ts`](../../packages/protocol/src/runs/constraints.ts)) from the file list of `diff.captured` and the fields of the check, nothing else: the same change gives the same row, no model takes part, and the title and the text of the node have no effect.

| `type` | Fields | The row fails when |
|---|---|---|
| `protected_paths` | `mode`, `paths` | a changed file matches one of `paths` |
| `paired_paths` | `mode`, `when`, `then` | a changed file matches one of `when`, and no changed file matches one of `then` |
| `gate` | `gate_id` | never: nothing is computed. The node only explains a gate of `agent-docs/gates.json` |

| `mode` | The row | A failed row |
|---|---|---|
| `warn` (default) | `required: false` | The round can still pass. |
| `block` | `required: true` | The round fails, `gates_passed` is false, and a fix round starts as for a failed gate. |

Both modes stop an [automatic delivery](../architecture/automatic-delivery.md): a failed row is the warning `constraint_failed`, so a person decides.

**Patterns.** 1 to 20 per list, with the rules of the protected paths of automatic delivery: `*` and `?` stay inside one folder, `**` crosses folders, a folder is `folder/**`, letter case does not count, and a pattern that matches every file is refused.

**Which files count.** Added, modified and deleted files, and both the old and the new path of a rename. A path that the matcher cannot judge (for example with an invisible character), and the new path of a rename whose old path is missing, count against the change: as a match of `paths` and `when`, never as a match of `then`.

**Limit.** The work of a round is the patterns times the changed paths, added up over its checks; a path counts once per 100 characters. Checks past 1,000,000 are not computed: their rows fail with `too_large`, in their own mode, so a very large change never passes a rule unchecked.

**Which constraints count.** The active ones of the scopes of the run with memory on: its repo, or for a workspace run its repos (see below) and the workspace. In a workspace run a constraint of a repo sees only the files of that repo, with paths relative to it, and its row has `repo`. A constraint of the workspace sees the files of all repos, and each path starts with the repo alias (`api/src/routes.ts`), so its patterns do too. A repo without a change in the round has no row. When a change that a check is about was not captured, the check has no row either: `brt:diff-capture` fails the round already.

**The repos of a workspace run**, for the checks, are the repos that the person picked, or else all repos that the runner had reported for the workspace when it took the run (`hello.workspace_repos`). What the runner says later (`workspace.prepared`) changes nothing: it cannot take a check away or bring in one of another repo. Notes and queries use a narrower list (see [In the prompt](#in-the-prompt)): there, less is the safe side. Two cases give a failed row, so that a check is never left out in silence:

| Row | When | What to do |
|---|---|---|
| `brt:constraint:unlisted` | The list is not known: an older runner that does not report its repos, and no repos picked. No constraint of a single repo is checked. The constraints of the workspace are. | Update the runner, or pick the repos when you start the run. |
| `brt:constraint:uncovered`, with `repo`, one per repo | The change has a repo that is not in the list, for example one added to the workspace after the runner connected. | Pick the repos, or restart the runner so that it reports the repo. |

Neither row is required: the session cannot repair it, so the run goes on, but it is never delivered without a person. They appear only when a check could be missed: a repo outside of the list has memory on and an active check. This holds also when memory is off for the workspace and all repos in the list. When no repo anywhere has a check, the run is as before. When the list is not known, the server cannot tell which repos belong to the run, so a check of any repo counts.

**Fixed per run.** The checks are read once, just before the first gate round after a change, and stored in `constraints.fixed` ([events.md](events.md)). Every later round of the run uses them: fix rounds, rounds after a request for changes, and the round after a base merge. An edit, a retire or a new constraint counts for later runs. A run that had its first round before gets none. When the checks cannot be read, each round has one failed row `brt:constraint:unread` that is not required: the run goes on, and a person has to approve it.

**The row.** `gate_id` is `brt:constraint:<node id>`. `constraint` holds `node_id`, the scope, `node_updated_at` (the version used), `type`, `mode`, `paths` (at most 20 that made it fail), `paths_left_out` and `too_large`. The evidence pack lists the checks of the run in `constraints`, with the title, the status and `changed_since` read from the store when the pack is built. `changed_since` says that a person edited, retired or restored the note after the run fixed its checks; "Still true" ([Staleness](#staleness)) is not a change and does not hide one. The description of a change request shows the id only.

**The fix prompt** lists each failed row between the MEMORY DATA markers, as data: the id, the mode, the repo of a workspace run, the title, the rule and the paths. Every field is one line of at most 300 characters. When memory is off for the scope by then, or the note is gone, the entry has no title; the check still counts.

**A new note in place of an old one** (`supersedes`). The form on the Memory page starts with the check of the old one and shows it. The server copies no check: a create without `check` makes a note without one. The limit of 50 counts after the old one is retired.

**Who sets a check.** Only a person, on the Memory page or through the node routes. "Remember this" refuses a body with a `check`.

## Queries of a session

While a session of a ticket run works, its runner can ask the server for memory: the frame `memory.query` (runner to server) and its answer `memory.result` (server to runner), in [`packages/protocol/src/wire/frames.ts`](../../packages/protocol/src/wire/frames.ts). They read only; no frame writes memory. The agent asks with [the memory tools](#the-memory-tools).

**When.** A runner says the capability `memory` in its hello. The server then adds `memory: { tools: true }` to a `session.start` of a ticket run when memory is on for its repo (workspace run: for its workspace or one of its repos). A verify-only run gets no field, as it gets no notes in its prompt. The field is decided each time the command is sent, from the runner that is connected then. A runner sends `memory.query` only for a session that was started with the field, so an older server never gets the frame. An older runner gets neither the field nor the frame.

**Rollback of the server.** The field stays with a live session. The `welcome` of a server that knows `memory.query` has `capabilities: ["memory"]`; the runner reads it anew on every connection, and sends no query on a connection without it, because an older server closes the connection on a frame it does not know. The agent then gets "Memory is not available now. Continue without it.", and memory works again after a reconnect to a server that says it.

| `memory.query` | |
|---|---|
| `query_id` | Comes back in the answer. |
| `run_id`, `session_id` | The run and the session that asks. There is no field for a repo, a workspace or a scope; one that is sent is dropped. |
| `op` | `search` or `expand`. |
| `query` | Search: at most 300 characters. |
| `paths` | Search, optional: at most 10 paths of at most 300 characters, relative to the repo. In a workspace run each starts with the repo alias (`solar/src/api.py`). They change the order, never what is found. |
| `kinds` | Search, optional: at most 10. Only nodes of these kinds. A kind the server does not know matches nothing. |
| `node_id` | Expand: the node. |

A frame over a limit does not decode, and the server closes the connection as for every bad frame. So the runner checks or cuts what an agent wrote before it sends.

| `memory.result` | |
|---|---|
| `query_id` | From the query. |
| `nodes` | Best first; empty when nothing matches. Each has `id`, `kind`, `title`, `text` (the body), `date` (the day it was made), `source` (as in the prompt block) and optional `staleness` (one line, absent without a mark; see [Staleness](#staleness)). It counts for the limits, so the text of a marked node can be cut earlier. |
| `truncated` | `true`: a text was cut (it then ends with "…"), or more nodes match. |
| `error` | At most 300 characters, in place of `nodes`. |

**Scope.** The same as for the prompt (see [In the prompt](#in-the-prompt)), for the run of `run_id`. Only scopes with memory on, only active nodes. It answers with `error`:

| Case | `error` |
|---|---|
| The run belongs to another machine than the one of the connection, or does not exist | "the run does not belong to this machine" |
| The run is not in the state `running`, or the session is not a live session of the run | "the run or the session is not working" |
| Memory is off for the run, or it is not a ticket run with memory tools | "memory is off for this run" |
| The session already got 20 answers | "this session has used its 20 memory queries" |
| The run already got 100 answers, over all its sessions (`MEMORY_LIMITS.runQueries`) | "this run has used its 100 memory queries" |
| Expand of a node that does not exist, is retired, was deleted or belongs to another scope | "no memory node with this id was found": one text for all, so an id of another scope is not confirmed |
| The store could not be read or written | "memory could not be read". The server log has the kind of the error only, and the run goes on. |

**Search.** The words of `query` are cut out as letters and digits, quoted, and joined with `OR`, so any word matches and FTS5 syntax is only words (see [Search](#search)). Common words such as "the" are left out unless there is nothing else; at most 20 words count. A query without a word finds nothing. The order (`rankNodes` in `packages/server/src/memory/memory.ts`) is a sum, highest first, then the id:

| Part | Value |
|---|---|
| Words | The `bm25` value divided by the best one of this search: 0 to 1. `bm25` weighs title, anchors, concept and body as in Search. |
| Path | +0.5 when an anchor is one of `paths` or a folder above it. Whole names only: `src/up` does not hold `src/upload.ts`. |
| Kind | constraint +0.25, rejection +0.20, change_request +0.15, finding +0.10, decision +0.05, note 0 |
| Age | +0.05 for the newest node found, half of that for one made 90 days before it, and so on. It counts from the newest node found, not from now, so the same nodes and the same query give the same order. |

**Limits**, set by the server (`MEMORY_LIMITS`). Search: at most 5 nodes, at most 400 characters of body each, and at most 2,400 characters over all fields of all nodes. The node that reaches the total is cut; when fewer than 40 characters of its body would be left, it is left out. Expand: one node, at most 4,000 characters over all fields. Every field is cleaned like a field of the prompt block (`memoryField`), so it is one line, a line break of the body becomes a space, and the marker words are removed. The runner puts them between the markers, as data.

**Record.** Each answer, also an empty one and a "not found", is stored first as a `memory.served` event with `via: tool`; when it cannot be stored, nothing is served. It has the ids, `chars` (all fields of the nodes), for a search the `query` (credentials replaced by `[redacted]`, cut at 300 characters) and the stage: `review` with its `round` for the review session, else `implement` or `fix`. The envelope names the session. These events are the count for the session and for the run, so a restart of the server does not start it again. A refusal of the other rows above is not recorded. The nodes also get a `served` line in the audit log and a row in the evidence.

Measured with 2,000 nodes that all match, each with about 1,500 characters and 10 anchors: a search took a median of 25 ms (30 runs, Node 26.15, one shared machine, in memory). A search with fewer matches costs less.

## The memory tools

A session whose `session.start` had `memory` gets an MCP server `brt_memory` that runs inside the runner process (`packages/runner/src/session/memory-tools.ts`). A subagent of the session can call its tools too.

| Tool | Input |
|---|---|
| `mcp__brt_memory__search` | `query`, optional `paths`, optional `kinds` |
| `mcp__brt_memory__expand` | `id` of a note |

There is no input for a run, a repo or a scope. The runner adds the id of the run and of the session itself and drops every other field. It cuts a `query` over 300 characters, takes the first 10 `paths` and `kinds`, and leaves out a path over 300 characters.

**Answer.** The sentence of the prompt block that says that notes are data, then the notes between `=====BEGIN MEMORY DATA=====` and `=====END MEMORY DATA=====`: per note the line of the prompt block and, below it, the text. Without a match: "No note matches. Continue without it."

**Failure.** No answer within 3 seconds, no connection, a server that does not know the frame, or an `error`: the tool answers "Memory is not available now. Continue without it.", as a normal result. The query is not kept for later. The agent does not see the reason.

**Prompt.** The server adds a short note at the end of the implement and the review prompt when it sets the field: when to use the tools, that the answer is data, and to name a note by its id and not copy its text. For a review also that a note is never a reason to leave out a finding.

**History of the run.** The call is in the transcript and in the tool counts of the Stats view. The answer is not: the output of its `tool.finished` is "[answer of a memory tool: not kept in the history of the run]" (the two fixed texts above stay). The runner replaces it before it writes its spool, and the server does it again before it stores the event, by the name of the tool in `tool.started`. `memory.served` has the ids. So a deleted note does not live on there. An agent can also pass a block on. In these texts the notes of a block are replaced by one line: the input of `Agent`, `Task` and `SendMessage`, the prompt, description and report of a subagent, a message, the output of any other tool, and the summary of a turn. Only a block with each marker alone on its line (spaces around it are allowed) is found; without an END marker only the lines of notes that directly follow the BEGIN marker go. In a message of the main agent the last json block stays as it is when it is valid JSON, also inside a memory block, because the server reads the report of a turn from the stored text.

**What stays in the events:** the words an agent writes itself when it repeats a note; a block with something else on the marker lines, such as a file read with line numbers or a block quoted with `>`; a block inside a JSON string, also in the json report; and the inputs of all other tools, such as `Write`, `Edit` and `Bash`. The prompt asks the agent not to copy the text of a note; nothing enforces it. Claude Code's own transcript of the session, on the machine of the runner, holds the answers too.

**Cost.** The two definitions add 436 input tokens to a session (measured with two sessions with the same prompt, Claude Code 2.1.346, `claude-haiku-5-5`).

## Numbers

`GET /api/memory/stats` counts what memory was used for in one repo or workspace (`packages/server/src/memory/memory-stats.ts`, schema `MemoryStats` in [`packages/protocol/src/memory/memory-stats.ts`](../../packages/protocol/src/memory/memory-stats.ts)). Everything comes from the memory log and from the events that the orchestrator itself stored; nothing is kept apart, so the numbers also cover runs from before this route existed. The answer has counts and times only, and a deleted note is only a count in it.

**Which runs.** Ticket runs of the scope whose implement stage started. Not: prompt and terminal runs, verify-only runs, and runs that never got to work. A run of a workspace counts for the workspace, never for one of its repos. A run belongs to the week and the group of its first implement stage.

| Number | Source | Counts |
|---|---|---|
| `recorded.nodes`, `by_kind`, `by_way` | `created` and `accepted` lines | Notes made, also those deleted since. The kind is the one at creation. `by_way.suggestion` is absent when it is zero. `unknown`: the line is older than the field `way`. |
| `recorded.repeats` | `repeat` lines | "This was already known" on the Evaluate page. |
| `recorded.active`, `retired`, `deleted` | The notes now; `deleted` lines | What became of them. |
| `served.runs`, `prompts`, `chars` | `memory.served` events | Runs that got a note, in a prompt or from a memory query; the prompts that had notes; and the characters of their note blocks. Queries are not in `prompts` and `chars`. For a workspace run the block can also hold notes of its repos. |
| `served.nodes` | `memory.served` events | Different notes that those runs got. For a workspace also the notes of its repos. |
| `served.other_runs` | `served` lines | Runs of a workspace that got a note of this repo. They are in no other number of the repo. |
| `with_memory` | `memory.served`, the switch lines | Runs that started with memory on, also when the switch changed later, and those of them that got a note. |
| `named` | `report.parsed`, `review.parsed` | Runs that got notes and whose report or review holds the id of one of them. The prompts ask an agent to name the id when a note changed its work or it chose against one. |
| `marks` | The mark lines, `memory.served` | Notes marked useful, or wrong or outdated, for the runs of `served.runs`. `shown` is the base: each note once per run that got it; what is in neither count is not marked. A mark on a note of a repo that a workspace run got counts for the workspace, not for the repo, and only when the run got the note from `since` of the workspace on. |
| `weeks` | All of the above | At most 12 weeks (`MEMORY_STATS_WEEKS`), from Monday 00:00 UTC, without gaps, the current week last. The first week has only what happened from `since` on. |
| `comparison` | The switch lines and the events below | Finished runs (delivered, discarded, failed) by group. |

`since` is the first line of the log and `at` the moment of counting: every number but the comparison covers that time. The comparison goes back to the first run of the scope; each group has the start of its first and last run (`first_at`, `last_at`).

**Before and after.** The split is the first `switched_on` line, and later switches do not move it.

| Group | Runs that started |
|---|---|
| `before` | Before the first switch on, without notes. |
| `on` | While memory was on, in the first or any later period. |
| `off_again` | While memory was off after it had been on, without notes. Absent when it was never switched off. |
| `changed_during` | Only a count. The switch changed between the first implement stage and the last implement or review stage of the run, so a part of its prompts was built with memory and a part without. |
| `notes_while_off` | Only a count. The run started while memory was off here and got notes all the same: a workspace run also gets the notes of its repos, which have their own switches. |

Each group also has `got_notes`: how many of its finished runs got a note.

When the log misses a switch line (the server stopped between saving the switch and writing its line, or an old database), `comparison` and `with_memory` are absent: the time of the switch is not known, and the server does not guess it. It sees this when the first line is not "on", when two lines in a row say the same, or when the last line and the switch disagree.

Each measure is `{ runs, hit, total }`: the runs that have data for it, those with one or more, and the sum. With `runs: 0` there is no data, which is not the same as zero.

| Measure | A run has data when | Counts |
|---|---|---|
| `fix_rounds` | A gate round got a verdict | Fix stages that did not follow a review, over the whole run (`Run.fix_rounds` starts again after a request for changes). |
| `request_changes` | A person approved, requested changes or discarded | Requests for changes. |
| `review_blockers` | A review was read | Blockers over all reviews. A blocker that the next review names again counts again. |

**What the numbers cannot say.** They compare; they do not prove. The tickets of the two groups are different, and models, gates and prompts change over time.

**Not built yet.** The issue plans two more numbers: sessions that called a memory tool, and failed constraint rows. Both are recorded (see [The memory tools](#the-memory-tools) and [Constraint checks](#constraint-checks)), but not counted here yet. Nothing is shown for either, also no zero. "Wrong or outdated" writes its log line only; it does not set the "needs review" mark of the note.

**Cost.** Nothing is counted while a run works or for the Board; the route reads when a person opens the view. The first read of a run costs its orchestrator events, and the server then keeps the few counts of a finished run in memory. The first read goes in parts of 100 runs, so other requests go in between. Measured on one shared machine (Node 24.24, a database of 5,000 runs of one repo with 855,000 events, 1.6 GB): about 1 to 1.3 s for the first read after a start of the server, about 0.07 s for each later one.

## Storage and delete

Six tables in the server's SQLite file: `memory_nodes`, `memory_log`, `memory_switches` (the switches of `Settings.memory`), `memory_touches` (the marks of [Staleness](#staleness): ids, times and causes), `memory_suggestions_done` (the keys of [suggestions](#suggestions) that are done, and the time) and the FTS5 table `memory_fts` (contentless, so the words live only in `memory_nodes` and in the index). Every write that replaces or removes text (an edit of title, body, anchors, concept or check, a retire, a restore that drops the reason, a delete) merges the index so no older segment keeps the old words, and moves the write-ahead log into the file. The database runs with `secure_delete`, so the freed space is zeroed. After such a write the memory tables, their index and their log hold no old text, and no freed bytes of it are left in the database, `-wal` or `-shm` file; the log keeps the id, the scope, the action and the time.

What can stay outside these tables, also in the events in the same file:

- The patterns of a check, in the `constraints.fixed` event of each run that used it, without the title and the text.
- Words that an agent quoted from a note in its own messages, its report or its review.
- Prompts of runs that were stored before the server took the notes out of them. They are not cleaned.
- Files on the worker: the prompt that the runner and Claude Code got.

The prompts themselves hold no note in the history of a run. A runner sends each prompt back as `message.user`, and before the server stores it for a ticket run, it replaces the content between the MEMORY DATA markers by one fixed line (`withoutNotes` in `packages/server/src/runs/prompts.ts`). The words that a person typed (the instructions, a message, a request for changes) stay as they are, also when they hold the markers, and so does a sample block in the issue (the part between the two ISSUE DATA markers, when each is in the prompt once). A block that lists a note that went to this run is always replaced, wherever it stands. Nothing builds a prompt from the stored text.

Cost: with 2,000 nodes of about 1,500 characters, an edit took a median of 19 ms and a delete 19 ms (30 runs each, Node 26.15, one machine). The merge rewrites the whole index, so this cost grows with the number of nodes.

The switches live in their own table, not in the settings document, because a server older than this feature rewrites that document without `memory` on its next save. So a downgrade and a new upgrade keep the switches. An older server does not know memory at all, so while it runs nothing reads or writes nodes. The runs that saw a node are recorded as `memory.served` events of those runs and as `served` lines of the log, not in the node.

The server needs FTS5 with `contentless_delete`: SQLite 3.43 or later. The SQLite of Node 22.18 (3.50.2) and Node 26.15 (3.54.1) have it. When it is missing the server does not start and says why.
