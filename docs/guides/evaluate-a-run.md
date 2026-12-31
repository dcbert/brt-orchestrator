# Evaluate a run

A ticket run asks for you once, at the end. You look at one evidence pack and approve, ask for changes, or discard. This is the only human step of the pipeline, so the page is built to make it quick and safe.

## When a run needs you

A run needs you in two states, shown under **need you** on the Board, with a beam in the 3D fleet scene, a browser notification and the webhook:

| State | Meaning |
|---|---|
| `to_evaluate` | The gates passed and the review is done. Look at the change and decide. Also when the session changed nothing and ended its turn with a valid report: see "Nothing to change" below. |
| `needs_attention` | Something stopped the run: the gates still fail after 3 fix rounds, the delivery failed, the cost limit was reached, or a session failed. The reason is on the run. |

On the Board the runs that need you stand in two groups: **Stopped** first, then **Ready to evaluate**, the longest waiting first in each. One run is open: the first one that nobody else looks at. It shows why it waits, the sentence of the agent, up to four open points (blockers, open decisions, major findings), the size of the change and the cost. **Evaluate** or **Decide what happens** opens the run; nothing is decided on the Board.

A **prompt run** has no evidence and no approval. It says **Answer ready**: the station **You** shows the last answer, a field for a follow-up message, and **End the run…**. A prompt run that you end is called **Ended** on every page; in the API its state is `discarded`.

A run that waits for you holds no slot of its machine.

With [users](users.md#say-that-you-look-at-a-run), a line under the steps says when somebody else looks at the run; on a phone step 3 says it too. That stops nothing: you can still decide.

## What the evidence pack shows

Open the run: it opens on the station **You**, the Evaluate page. The page leads you through the decision: first what needs an answer or a look, then what to read, then the decision. On the left are one sentence about the change and three steps. On the right is one item. **Next: name** always goes forward through the list and ends at the decision. It passes a question that you did not answer; the question stays marked, and step 3 names it again. **Go to the decision** is always there: no step is locked.

The head of the run is small here: the title, the marks of the stations and the state, in one row or on a phone in two. The arrow at its end shows the stations with their names and facts.

| Step | What it holds |
|---|---|
| 1. Answer and check | Each [problem](#look-at-the-problems) by name (a failed or missing gate, a blocker or major finding, content the page cannot show, a push that would be refused, a gate round that did not report its sandbox, gates that reached the worker's network because the proxy was not available, and every other point to check), each [open decision](#answer-the-open-decisions), and each [earlier blocker that may still be open](#a-blocker-that-may-still-be-open). |
| 2. Read the change | "Ticket and what the agent did", for a run with a [plan step](plan-first.md#after-the-build) "Plan and change", then one item per changed file: source, tests, the rest. **All files on one page** shows them together. After 30 files, **Show N more files** lists the rest; a file with a problem is always listed. |
| 3. Decide | What is still open, what you marked as seen, what you did not open, the commit and PR title with its type and where the type comes from (chosen at the start, the label `bug` of the issue, or `feat` because nothing said another; the title is in English), and **Approve**, **Request changes** and **Discard**. |

BRT asks the agent for an English title and refuses one that is clearly in another language. A title with only the letters a to z, or with one word such as "für", is not found: read it before you approve. A longer title than 72 characters ends with "…", and the whole one stands in the commit and in the change request.

One count names what is open: problems, questions, texts you did not send, and remarks. Step 1, step 3, the bar and the question before an approval all show that count.

In a window of 1680 px or more a panel beside the item shows what belongs to it: the changed files that a choice names itself, the place of a problem in the code, the output of a failed gate, the report and the task. When a choice names no file, the panel says so and lists all changed files.

Under the steps one line says what Check found and what is still open, for example "Check passed, 4 earlier blockers to confirm, 1 remark". It says "no problem found", with a tick, only when the gates ended and passed for this change, the change has its review, the run no longer works, and nothing waits for you: no problem, no earlier blocker to confirm, no decision to answer or read, and no change that you did not send. When every required gate failed before the change too, it says "Nothing was checked" and names the gates; when only some did, or a required gate skipped every test, "Check passed in part". With an older worker that does not count skipped tests it says "Check did not fail". Else it says what is missing or still running. Calls the policy refused show as "2 refused actions". Small remarks are sandbox settings that an operator chose, files changed while the gates ran, and minor findings and notes. Once the run has a change request, this line, the verdict and the words beside the decision begin with "BRT's gates:", so that they do not read as the result of the checks on the forge. When the run changed, every step says that the new evidence is loading. Click the line to see the verdict, every warning, the review, the gates and the run details. A run you already decided opens on step 3, the [result](#after-the-delivery).

Only a step that waits for you has the yellow mark. Its rows have an open square until they are settled, and a red one for a failure. A remark has no mark.

Up to 820 px wide the steps show alone, an item opens over them, and **Back to the list** returns to the item you left. **Skip to the decision**, the first control of the item, moves the focus to the buttons.

For an earlier blocker, **It is solved** confirms it for this change, and **Still a problem…** takes your text, which goes to the agent with the other changes. A new change of the run asks you again.

An answer button and **Next** work only after the item was on screen for half a second, so a double click does not answer the next item or skip it. A new report of the run counts as not opened. The page remembers where you were only for the same round: after a new round it opens on the first open question.

### Look at the problems

A problem says what it means and what you can do about it. It has two answers:

- **Seen** makes its mark calm and goes on to the next item. It is a note for you: it is kept in this browser tab, for this change, this report and this round of the checks only, and it is not sent. After a new round the problem asks again. It is no approval and no answer. The question before an approval still names every problem, seen or not.
- **Ask for a change…** opens a text field, as for an [open decision](#answer-the-open-decisions). The text goes to the agent with your other changes. It is there only where the agent can do something about the problem.

### The details

"Check, review and run details", "Ticket and what the agent did" and step 3 hold these parts.

| Part | What it tells you |
|---|---|
| Verdict ("Check, review and run details") | One sentence: did Check pass, did the reviewer find blockers, and how many problems and items to check. Under it one line each: check, review, open decisions, change size, fix rounds, policy denials and the cost estimate. |
| Check before you approve | Every warning, each one once and in full, before the decision: each blocker and major finding by name, each earlier blocker that [may still be open](#a-blocker-that-may-still-be-open), each open decision, a missing or invalid review, no gates configured, gates broken on the base commit, files changed while the gates ran, files whose content the patch does not show or a patch cut at the size limit, report problems and paths that new ignore rules hide, a base taken from the local copy, a branch that already existed on the remote (with its earlier commits and the open PR that gets the title and body of this run), what the sandbox let gate code reach, and the tool calls the policy refused. Problems (a blocker, a file whose content is missing, a push that would be refused) come first, then the warnings, then the notes. **Show** jumps to the item; a finding with a line opens its file in the change and jumps to that line when the change shows it. The section is absent when there is nothing to list. It is in "Check, review and run details". |
| What changed | Each changed file as its own item of step 2. **All files on one page** lists them, where each file opens its diff; **Show every diff** opens them all. A file that shows fewer lines than the file list says is marked as a problem: "not shown: patch cut", "not shown: content not in the patch", or "cut: N of M lines shown". The harmless labels (binary, "renamed, no line changed", "empty file", "no line changed") appear only when the file list agrees and the patch was not cut in that file. In a workspace run, one list per repo. |
| Review | While the run still works, "Running" or "Not yet"; a missing review becomes a warning only when the run waits for you or is over. Blocker and major findings of the last review, always. Minor findings and notes are behind **Show N more**. A finding's `file:line` opens that file in the change. Under them, **Blockers of earlier reviews**: see [Blockers that went to a fix round](#blockers-that-went-to-a-fix-round). |
| Gates | The result of the last round against the base commit, and each failed gate with its new failures. **Show the gate table** opens every gate (passed, failed, or `baseline_broken`: it failed on the base commit too, or no test passes with or without the change, so it cannot block and proves nothing) and the earlier rounds. A gate that could not run on the base commit (`error` there) excuses nothing: when it fails later it is failed, the page and the change request say that there is nothing to compare the failure with, and **Approve anyway…** is the way to deliver when you checked it yourself. Under the result stand the constraints of the memory that were checked on the changed files: the title (a link to the note), whether it blocks or only warns, and the paths that broke it (see [Let a constraint be checked](memory.md#let-a-constraint-be-checked)). A broken one is also in **Check before you approve**. The table is open when the round did not pass. |
| What the agent says it did | The report of the implement session, its headline and its open decisions. The agent is told that the headline, the summary and the commit title are about the whole change of the run, also after a later round, and that the summary then adds one sentence on what that round changed. Open decisions are choices that change what you get, where the issue left room and it would have asked a person. You can [answer each one](#answer-the-open-decisions). The agent is told to leave out routine steps and notes on the sandbox, and to list a choice when in doubt. An empty list is normal, and nothing checks that it is complete. |
| Ticket and instructions | The issue, and the instructions given when the run started. |
| Facts | The cost estimate and the fix rounds used, those for gate failures and those after a review; the tokens behind **Show 4 more**. |
| What the agent was told | Folded, at the end. The instruction files, skills and agent definitions the sessions had, as the runner found them when it prepared the run. Each has its source (the repo, the worker kit, or a list of `agent-docs/skills.json`), its hash, and its text when you open it. Skills that were not loaded because another source has one of the same name are listed with the reason. See [workspace-kit.md](../reference/workspace-kit.md#agent-docsskillsjson). |
| Memory this run saw | Folded, after what the agent was told, only when memory is on and the run got notes. The summary says how many notes and how many were retired or deleted since. Open it for one line per note: its title (a link to the note on the Memory page, where **Runs that saw it** lists this run; Back returns here), its kind, the prompts that had it (implement, review 1, ...) and the sessions that asked for it. A note deleted since shows as "Deleted node <id>"; a note the server could not read now shows as "Note <id>, could not be read now", and the rest of the evidence and the decision work as usual. A line says when more notes matched than fit in a prompt (at most 5 notes and 600 characters). The notes were context for the agent, not rules: the ticket and your instructions win, and the agent records an open decision when a note changed its work. Under each note you can say **Useful** or **Wrong or outdated**; press the same button again to take the mark away. A mark changes nothing in the note or the run: it is a line in the memory log, and [Memory > Use](memory.md#does-memory-help) counts it. To take a wrong note out of later runs, open it and retire it. See [memory.md](../reference/memory.md#in-the-prompt). |

The gate verdicts are computed by the orchestrator from the gate results; no LLM decides them. How a round is judged is in [workspace-kit.md](../reference/workspace-kit.md#how-a-gate-round-is-judged).

### What Check compares

A green gate can still have tested less than before. BRT looks at two things and names them:

- **Fewer tests passed.** BRT compares the number of passed tests of each required gate with the base commit: "unit 1 of 10, before 10 of 10". It names a gate when at least 2 fewer tests passed, and that is more than a tenth of them or more than 10 tests. When fewer than half still pass, BRT asks before you approve. The change can be right: tests that were removed on purpose count as well. Look in the change for the reason. The gate must write a JUnit report.
- **The Python environment of the gates changed.** When a gate makes a folder such as `.venv`, BRT keeps it between the rounds. A file that changed there between two rounds is named, and also one that changed during the gates and does not come from a normal install. The folder is not part of the change, so a gate can pass here and fail on another computer. Something that the project needs belongs in its dependency files. When BRT cannot compare the folder, it says why.

Both stop automatic delivery.

The packages that your **setup** installed (`node_modules`, or a Python environment such as `.venv`) need no warning. When a file there changed since the last setup, BRT removes them and runs the setup again before the gates. A new dependency must therefore be in the manifest and the lockfile.

This does not find everything. BRT does not compare shared package caches, other folders of a setup such as `vendor/` or `target/`, or other files that the repo already ignores, and the gates run the code of the agent. More in [What gates cannot see](../architecture/trust.md#what-gates-cannot-see).

### Read the whole file

Open a file of the change. For a modified or renamed file the page asks the machine of the run for the two versions and shows the patch with the rest of the file around it, unchanged parts folded. **Show N unchanged lines** opens one part, **Show whole file** opens all, **Show the patch only** goes back to the patch. On a wide screen you can choose **One column** or **Side by side**; the choice stays in this browser. From 1680 px a diff starts side by side.

The text comes from the captured tree, so it is what the gates checked, not the files on the machine now. It is only for reading: the gates, the warnings and automatic delivery read the patch. The changed lines, and the lines next to them, are those of the patch. The unchanged lines outside it come from the machine; credentials in them are replaced by `[redacted]`, and the patch is shown as it is.

When the page shows only the patch, it says why: the machine is offline, its runner is older, the workspace was removed, the run is from before this view, the file is binary, a link, a submodule, over 1 MiB or 20,000 lines, or has a line over 5,000 characters, hiding its credentials took too long, or the patch was cut. When the file does not match the patch, the page says that too and shows the patch. An added or a deleted file needs no request: the patch holds all of it.

A changed or new notebook (`.ipynb`) shows its cells as plain text above the patch. One line says when something else changed too, or is in a new notebook: outputs, run numbers, settings, attachments. These are only in the patch. A notebook with the same key twice, over 2 million characters or 5,000 lines of cells shows only the patch.

### A credential in a changed line

"Credential in a changed line (GitHub token): src/config.ts, line 12" means that an added line has the shape of a known credential. **Show** jumps to the line. The warning never repeats the text; the patch below shows it as it is.

1. Change the credential where it was made. BRT's database and backups already hold it, whatever you decide here.
2. **Request changes** and say that the code must read it from the environment or a secret store.

When it is only test data, approve: the dialog names the warning once more. "In gate round 1, not in the change now" means that a later round took it out; the patch of that round stays stored. An approval of such a change never happens automatically. What is checked and what is not: [security.md](../reference/security.md#a-credential-in-a-change).

## Blockers that went to a fix round

A blocker of the review goes back to the implement session once, then the gates and the review run again. The page keeps such a blocker in view for the whole run: in the verdict, in the Review number, and in the Review part with its text. The place it names is that of the change the earlier review read, so it is no link.

The page never says that the blocker is fixed, because nothing proves it. The agent may leave the code as it is when it is sure that the finding is wrong, and the next review is not told about the earlier blocker. Read the blocker and the change yourself.

| The page says | When |
|---|---|
| **No blocker after review fix round n** | Every valid review after that fix round reported no blocker, and the last one read this change. |
| **Sent to review fix round n**, "After this fix round, review m reported ..." | A later review reported a blocker. BRT does not compare the texts, so it can be the same blocker or another one. |
| **Sent to review fix round n**, "... no valid review read this change" | The later review reported no blocker, and then a session worked again or a new base came in. |
| **Sent to review fix round n**, "No valid review ran after this fix round ..." | The later review did not run yet, or it gave no valid report. |

The page also says what the fix round did to the change, to help you judge:

| The page adds | When |
|---|---|
| "After this fix round, the change was the same as before it" | A gate round after it captured the tree that the review read: the fix round changed nothing, or later work of the run took its change back. A workspace run is compared as a whole. |
| "This fix round changed something, but that is no proof that it answered the review" | The change was another one after it. It can be a change in another file, or in only one repo of a workspace run. |
| "It is not known whether this fix round changed anything" | For example when a person sent the run on after a failed fix round. |

In all three cases the blocker [may still be open](#a-blocker-that-may-still-be-open).

The fix rounds after a review are counted over the whole run and apart from the 3 fix rounds for gate failures. Runs stored before this part existed show it too.

### A review that was not used

A review decides nothing when the implement session worked during it, when the run stopped at its cost limit, when its turn was interrupted or ended with an error, when its session was lost, or when its last message was no valid report. BRT still reads what it reported. When it found a blocker, the page lists it here as **Review n not used**. No session was told of that blocker, and a clean review after it does not take it away. When its report cannot be read, the page says so, because nobody knows whether it found a blocker: read its messages in the transcript. In both cases you must confirm it, as described below. A review that was stopped before it reported anything is not listed.

### A review that was sent to a person

After the last fix round, and after a merge of a new base, a review with a blocker stops the run for you. When you send the run on with a message or a request for changes, its blockers stay in this list as **Review n sent to a person**, and a clean review after it does not take them away: BRT does not know whether your message answered them. You must confirm them, as described below.

### A blocker that may still be open

The agent may have disputed a blocker that went to a fix round, and no later review is told about it. So a person must confirm every such blocker, whatever the fix round changed:

- The run is never delivered automatically. See [Automatic delivery](automatic-delivery.md#the-conditions).
- **Check before you approve** names each such blocker with its file and line, one item per fix round, unused review or review that was sent to a person. **Show** jumps to its full text in the Review part.
- **Approve and deliver**, **Approve anyway…** and **Retry the delivery** list the same blockers and ask before they send anything. A blocker that you marked **It is solved** counts as confirmed for **Approve and deliver**, which then does not list it. The server refuses an approval without this confirmation (409), also from an old browser tab. It stores what you confirmed with your decision; the transcript and the text of the pull request say so.

This counts for the rest of the run, also after a request for changes, a new session, a restart of the server or a new base commit. A confirmation covers the blockers you saw, for that one approval. A new blocker that goes to a fix round later needs a new confirmation, and so does each later approval. A major finding, a minor finding or a note never goes to a fix round and needs no confirmation of this kind.

## Read what was written

Texts of the agent, the reviewer and the ticket are shown with their headings, lists, tables and code. **Show as written** under a text gives it to the letter; in the transcript the switch is at the top. A text with its own headings has a frame that says who wrote it. These texts are not from BRT, so nothing in them can act: HTML stays visible as text, a picture is not loaded, and a link always shows the whole address that it opens.

The station **Review** shows all findings of the last review, a serious one with the lines of the change that it is about, and what became of earlier blockers. The station **Build** has one part per station and round, with result, time and cost. What BRT sent to a session and the JSON of a report are one click away there.

## Where the run spent its tokens and time

The button **Stats** at the top of the page of a run (every kind of run; in the small header, press **Show the stations** first) shows where the run spent its tokens and its time. It works for a live run, a finished run and a run stored before this view existed.

| Part | What it tells you |
|---|---|
| Totals, one sentence | Tokens, cost estimate, cache hits, turns, turn time and tool calls (failed and denied) of the whole run. |
| Per station | For each part of a station: the time from its start to its end (all rounds together, "so far" while it runs), the turn time that Claude Code reports, the turns, the tokens, the cost estimate, the cache hits and the number of tool calls. A fix round counts under "Build (fix)", not under "Build", although the same session does the work. A prompt run has one row, Session. |
| Tools | Every tool the sessions and their subagents called, with the calls, the failed calls and the calls the policy denied. |

Cache hits is the part of the input tokens that Claude Code read from the prompt cache. "at least" before tokens or cost means that a turn was cut and Claude Code gave no total for it (the interrupt before a stop got no answer in a few seconds, Claude Code failed, or the runner crashed), so the real figures are higher; the cost of the cut turn is not known. A normal stop waits a few seconds for that total, so its cost is counted. The cost is the estimate of Claude Code, not a billing figure. The same numbers are at `GET /api/runs/:id/stats` (see [rest-api.md](../reference/rest-api.md#statistics-of-a-run)).

## A run you did not approve

Only when the server runs with `BRT_AUTO_DELIVERY=on` and the repo is switched on. See [Automatic delivery](automatic-delivery.md#what-happens-when-the-server-merges).

- **Waiting for the merge**: every check passed, the change request is open, and the server asks for the merge. There is nothing to decide.
- **Delivered automatically**: the change is merged. The banner shows the merge commit and says that no person approved it.
- **Needs attention** after a merge that did not happen, or that nobody can confirm: read the reason and look at the change request on the forge first. **Approve** then ends the run as delivered and merges nothing. When BRT stopped a second delivery because the change request was closed, merged or changed, **Approve** delivers the new commit instead, still without a merge. **Request changes** starts new work; after somebody closed, merged or changed the change request, a person approves that work too. **Discard** closes nothing on the forge.

## Answer the open decisions

Each open decision is an item of step 1. Where the agent gave a short sentence for it, that is its title, and the full text stands below. The buttons work while the run is in **To evaluate** or **Needs attention**.

- **Accept** is stored at once and the page goes on, unless you went to another item in the meantime. No turn starts, and the machine does not need to be online.
- **Change…** opens a text field. Write what you want instead, or press **Cancel the change**. Your changes wait in the page until you press **Send N changes to the agent** in step 3. All of them go to the agent together, in one round: then Check and Review run again.

When you also said that an earlier blocker is still a problem, one request for changes carries everything, with each decision named in its text. BRT then does not store these changes as answers, so a new report can list the decisions again. The same is true when you write a request under **Request changes** and send your changes with it.

An answered decision shows as **Decided by a person**, on its item and under "Ticket and what the agent did", with the name (when it is known) and the text. Only decisions without an answer count as open on this page. The next prompts give the agent your answers and ask it to list only new choices. The reviewer gets them too. An agent cannot mark a decision as answered. An answer cannot be changed; to correct one, use **Request changes**.

**When the agent worked again** and its new report lists a choice that you accepted before:

- **With exactly the same text** the answer stays: the item says **Accepted in the round before**, with "by you" or the name when the login says who it was, and asks for nothing. The answer is from an earlier change, so the code can be different now; **Open it again** makes it a question again, in this browser tab.
- **With any other text** it is a question. New and changed choices come first, marked **New** or **Changed after your request**.
- **A choice about which you asked for a change** is always a question again, also with the same text. The same is true when the agent says that the choice is about your request.
- **A text that stands twice in one report** is always a question again: an answer to one of them does not say which one it was.

BRT compares the full text and the short sentence, and a text with hidden characters never keeps an answer. A choice that you named only in your own words in a request is asked again only when the agent says that it is about the request.

**After the last answer** the page says that your answers are saved and that the agent waits for your decision, with a button to it. A change that you wrote and did not send is named as not sent.

A run with an answer is never delivered automatically: you approve it. An answer that stays from an earlier round does not change that. The change request lists the decisions a person answered. It does not copy the text of your change.

When the run got a newer report, or somebody else answered first, the server refuses your answer (409). The page says so and keeps your text; press **Load the evaluation again**. A text that fits no open decision any more stays in step 3 under **Not sent, written for an earlier version**, where you can copy or remove it.

With a server that takes no answers, the page shows each decision to read; use **Request changes**.

## Try it before you decide

The step **Decide** has the part **Try it on your machine**. It is optional: you can approve without it.

- **How to try it.** The steps the agent wrote, when it could name some. It is only text of the agent: it decides nothing.
- **Commands.** `setup` and `start` of `gates.json`, written by the operator. BRT never runs `start`. Without `start` nothing is shown: `setup` alone only prepares the worker.
- **Push the branch to test it.** The runner pushes exactly the change that the gates judged to the run branch and opens no change request. The page then shows the branch, the commit and the commands: `git fetch origin <branch>`, `git switch <branch>`, and `git pull --ff-only` after a later push.

A run with a [typed task](typed-task.md) pushes nothing and opens no pull request: **Approve and keep** makes the commit on the worker, and you download the change as a file.

Before you push, know what it does:

- Everybody with access to the repo can see code that no person has approved. A secret in it would be on the remote.
- A push publishes a [credential in a changed line](#a-credential-in-a-changed-line). The question names the file and the line; change the credential before you push.
- A push of a branch can start CI or a deployment in a repo that is set up that way.
- A discarded run leaves its branch on the remote. The next run of that ticket stops and asks what to do with it.
- The pull request can have one commit per pushed version.
- Do not commit on the run branch while the run can still deliver: the delivery never forces a push, so it would fail. When the run has ended, the page says what a commit of yours does then.
- You approve this run yourself: it is never delivered automatically afterwards.

The push is not an approval. **Approve and deliver** asks the same as without it. After **Request changes** the page says that the pushed version is old; **Push the new version** adds it as a commit on top. While a push runs, **Request changes** is refused; try again when the result is there. The button is not there for a follow-up run, a run that already has a change request, an empty change, or a run that started from the machine's local copy of the default branch (that copy can hold commits you never pushed), and the page says why. When you discard the run, the question names the branch that stays on the remote, or says that it may be there when a push ended without a clear answer. A runner from before this feature cannot push: update it.

## Decide

| Button | Effect |
|---|---|
| **Send N changes to the agent** | Shown when you chose a change in step 1. It is the main button then. See [Answer the open decisions](#answer-the-open-decisions). |
| **Approve and deliver** | The runner commits exactly the tree you saw, pushes the branch without force and opens the PR. The run goes to `delivering`, then `delivered`. If the delivery fails, the run needs attention again; approve again to retry, from the bar or with **Retry the delivery** in the message about the failure. When something is still open (a warning, a remark, or something you typed and did not send, also a request for changes), the first click shows each item, as many as the bar counts, and **Yes, approve and deliver** confirms. **Retry the delivery** asks in the same way, also when you confirmed the items before. The server itself checks one of these confirmations: that of a [blocker that may still be open](#a-blocker-that-may-still-be-open). A note, such as the branch choice you made yourself, is not counted and needs no confirmation. A run with nothing open is approved with one click. A decision you answered and a blocker you marked as solved are not open. |
| **Approve anyway…** | Only when Check did not pass. The confirmation names the failed gates and lists the same open items. The override is recorded in the evaluation event. Approve only if you checked the change yourself. |
| **Request changes** | Write what to change. The text goes to the agent, then Check and Review run again, and the run comes back to you. The reviewer reads all your requests and messages of the run too, and reviews the whole change: a request adds to the ticket and to your earlier requests unless it says that something must go or be different, so "and nothing else" limits only what the agent does for that request. Where the texts differ from the ticket, the newest one wins. It can still report a security problem or a loss of data. A run that you send back is never delivered automatically. When the rest of the cost limit is too small for another round (the agent needs $0.25 to start), or smaller than the last round cost, a line beside the buttons says so and lets you raise the limit there. **Save the limit** starts nothing. |
| **Discard** | Stops the run. Nothing is delivered. The confirmation names what you typed and did not send. When memory is on for the repo, you can say why; the reason is recorded in the evaluation. |

A button that is off says why in a line under it. The confirmation of an approval, a retry of a failed delivery or a discard opens as a dialog over the page, at every window size; when its list is long, the list scrolls and the question and the buttons stay in view. A double click or Enter pressed twice never confirms: the confirm control is shown as not available for the first half second and until the key that opened the confirmation is released, so holding Enter does not confirm. One decision sends one request; a change request you typed is sent at once. **Request changes** opens its form in the bar when the window is at least 1200 px wide and 750 px high and the page has the room for it (a run with several change requests leaves less), so you can read the evidence while you write. Else the form is a dialog at the top of the window; close it to look at the evidence, your text stays. New evidence does not close the form. Every confirmation starts with the focus on **Cancel**. **Cancel** or Escape closes it and puts the focus back on the button that opened it, so you can look at the evidence again. When the server refuses the decision, the dialog stays open and shows why.

A question belongs to the change it was opened for, and **Yes** sends exactly that change. While newer evidence loads, the buttons that approve are off; **Yes, discard** stays on. When the change (or the change of one repo of a workspace run) is a new one, or the question does not apply any more, the dialog stays open and says so. The same happens when the server answers that it cannot take the decision now (409); the dialog then shows the server's text. Nothing can be sent from such a dialog: press **Close**, look at the evidence, and start again from the bar. **Retry the delivery** follows the same rules; it asks when the gates did not pass or when there are open items. **Approve and deliver** and **Retry the delivery** without a question are shown as not available, and do nothing, in the first half second after new evidence appears or a dialog closes, so a double click cannot approve a change you did not see. When the new evidence does not load, the page keeps the last evidence it had, a line under the buttons says so, and the buttons that approve stay off.

The text you type for a change in step 1, **Request changes** or **Discard**, with the title and the paths of its note, is kept for that run in this browser tab until it is sent or you decide: also when you look at another view of the run or another page, when the evidence does not load, and when you reload the page. **Log out** removes it. Closing the browser tab removes it too, unless the browser opens that tab again.

**Remember this.** When memory is on for the repo (or a repo of the workspace) of the run, **Request changes** and **Discard** have a box "Remember this for later runs of <repo>" under the reason. It is ticked by default for a discard and not ticked for a request changes; once you tick or untick it, your choice stays when you switch between the two. The note keeps only your words: the reason as the text, its first line as the title unless you give one, and the changed paths, which you can remove, edit or add to under **Edit title and paths**. On a workspace run each repo that a path names gets its own note; a line says before you save which repos keep it and which have memory off. One line says how many notes (at most three) may already say the same, for example "2 notes may already say this"; **Show them** opens the list, and **This was already known** counts your decision as a repeat of that note and makes no new one. The decision is recorded first; when a note cannot be kept, a line under the bar says why and **Try again…** lets you fix the title, the text or the paths, and one evaluation never makes two notes for the same repo. The memory part is under the reason; **Edit title and paths** and **Show them** open over it. When space is short in the form in the bar, the reason box gets smaller and scrolls by itself, so the evidence keeps at least 40% of the window and the buttons do not move. When memory is off, one line says so, with a link to the Memory page of the repo or workspace, where you can switch it on. See [memory.md](../reference/memory.md#from-the-evaluate-page).

**Nothing to change.** Sometimes the right answer is no change, for example when you asked the run to verify whether the ticket is done. When the session changed no file and ended its turn with a valid report, the run gets no fix round and no review and comes to you. Approve is not possible: there is nothing to deliver. Read the report, then choose **Accept, nothing to change** (the run ends as discarded with the note "Nothing to change.", and nothing is delivered; a branch you had pushed before stays on the remote) or **Request changes** to ask for the change.

What you approve is what is delivered: the commit is exactly the git tree that the last gate round judged. Files written later, also by a gate, are not in it. An approval names the tree of the evidence you looked at: if the run captured a newer tree in the meantime (an old browser tab), the approval is refused.

**Verify-only run.** A run started with **Verify only** delivers nothing, so the Evaluate page offers no approve and shows no commit title. Read the report. **Ask a follow-up question** sends a question to the same read-only session. **Close the run** ends it, with the note "Closed after verify." The line under the steps says "Verify only: no check and no review". See [ticket-runs.md](ticket-runs.md#verify-only).

## After the delivery

The page stays on the station **You**. It says **Approved. Opening the pull request**, then it shows the pull request with its link and its state. **Next run that needs you (N)** is the main button: it leads to the first run that nobody else looks at, in the order of the Board. When the delivery fails, the reason and **Retry the delivery** stand in the same place. A delivered run opens on this result later too. When nobody approved the change here, the last station is called **Merged** instead of **You**.

When what you do gives the run back to the agent (**Request changes**, changes to decisions, a message, an approved plan, a raised cost limit that lets a stopped run go on), the page goes with it to the station where the work happens, for example **Build**, and back to **You** when the run waits for you again. The transcript shows what you sent. The page stays where it is when you accept a decision, when you tick **Remember this** with a request (the page shows what became of the note), when the action is refused, or when you opened another view in the meantime.

The Board lists the run under **delivered**, below the runs that need you, with the state of its PR (open, merged or closed) and its checks, which the server reads from the forge every few minutes. The run does not merge anything. To go on with the change, click **Start a follow-up run**; see [ticket-runs.md](ticket-runs.md#follow-up-run). On a Jira worker, the runner adds one fixed comment with the PR link to the ticket; see [ticket-runs.md](ticket-runs.md#jira-tickets).

A pull request can show **checks not known**. BRT read its state but not its checks: the login of the worker may not read them (see [A fine-grained token](docker.md#a-fine-grained-token)), or the forge did not answer. Such checks never count as passed or as failed. The run page says which of the two it is.

## When the change request needs a look

While the pull request (or merge request) of a delivered run is open, BRT reads it every 3 minutes, for 14 days. When it needs work, the Board and the run page show **The pull request needs a look** and why:

| Reason | What to do |
|---|---|
| Checks fail | The run page names up to 20 failing checks. Open the link to see their logs on the forge. |
| It conflicts with its base branch | Solve the conflict on the forge; the run page has the link. A follow-up run cannot merge the default branch into the branch. "When the forge last said so" means that the forge is looking again. |
| A review asks for changes | Read it on the forge: BRT shows only how many there are, never the text. To have a run make the changes, start a [follow-up run](ticket-runs.md#follow-up-run). |

"Checked 2 min ago" is the time of the read. The run page also shows the number of comments, and says which facts are not known. The run stays **Delivered** and is not counted under **needs you**; BRT changes nothing on the forge. A machine with an older runner reports only failing checks, without their names. When a follow-up run was delivered to the same pull request, only one of the runs has the mark: the newest one whose machine is online. A problem that lasts gives no second notice when the mark goes to another run.

To hear about it, switch on **Also when a delivered change needs a look** in **Settings**: once under **Webhook** (for the server) and once under **Browser notifications** (for this browser). Both are off by default. You get one notice when the mark appears, and the next one only after it was gone.
