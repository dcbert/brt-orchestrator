# Keep memory for later runs

Memory is a small set of short notes per repo or per workspace: rules for the code, approaches that were tried and refused, changes a person asked for, decisions, findings and other notes. A person writes every note. Later runs of the repo may get a small slice of these notes in their prompt, so the same mistake does not come back. The fields and limits are in [memory.md](../reference/memory.md).

Memory is **off** by default, for every repo and workspace.

## Who writes memory

Only a person who is logged in to the web UI. Agents, runners and scripts with a token never write a note. A note gets into memory in three ways:

- by hand, on the **Memory** page (**New note**);
- with **Remember this** when you request changes or discard a run on its Evaluate page (see [Evaluate a run](evaluate-a-run.md));
- by accepting a suggestion (see [Suggestions from runs](#suggestions-from-runs)).

A note can hold the words of an agent, for example a decision that you took from a run report and edited. The page then shows **Words of an agent** next to the note.

## Switch it on or off

Two places, with the same effect:

- **Settings > Memory**: one switch per repo and per workspace. Save the settings to apply it.
- The **Memory** page: the switch next to the repo or workspace you look at. It is saved at once.

| Switch | What happens |
|---|---|
| On | Later runs of the repo or workspace may get a small slice of its notes in their prompt. You can add, edit, retire and delete notes. |
| Off | Nothing is deleted. Agents get nothing. The Memory page shows no words of the notes until you switch it on again; the log stays readable. Under **Notes kept while memory was on** the page lists each note by kind, id and age, without its words, with **Delete…**: you can delete a note, for example one that holds a secret, without switching memory on. |

Each change of a switch is a line in the log.

## The Memory page

Open **Memory** in the top bar. The page always shows one repo or one workspace: choose it in **Memory of**. The list holds the repos and workspaces of the runners connected now, and every repo or workspace the server has a switch, a note or a log line for, so a repo stays reachable while its runner is offline. The page remembers your last choice in this browser: the repo or workspace you chose in **Memory of** or opened with a link that names it. A choice the page makes by itself, for a link without a repo or workspace, does not change it. A link keeps the choice and the filters, for example `#/memory/repo/solar?kind=constraint&q=json`.

With projects in Settings, a **Project** select comes before **Memory of**. It changes the project in focus, as the switcher in the top bar does (see [Projects](projects.md)). With a project in focus, **Memory of** lists the repos and workspaces of that project first, under "In <project>", and the others after, under "Other repos" and "Other workspaces"; with **Other** in focus, those in no project come first. A project only orders the list: memory stays per repo and per workspace, so a repo in two projects shows the same notes under both. A link without a repo or workspace opens your last choice when it is in the project, else the first one of the project with memory on, else its first one. That choice by the page is not remembered: with **All projects** again, your last choice opens. A link can hold both, for example `#/memory/repo/solar?project=tools-k3f9`. Without projects, or with **All projects**, the list is as before.

A link to a name the server does not know shows "No repo called … is known here", with no switch, so a typing error never saves a switch. A name that cannot be a repo or workspace name (`..`, a slash, more than 100 characters, a broken `%` escape) shows "This is not a valid repo name", and the page asks the server nothing for it.

| Part | What it shows |
|---|---|
| The list | The active notes, grouped by kind: constraints, rejected approaches, change requests, decisions, findings, notes. Each row has the title, the paths it applies to and the age. Retired notes are hidden; choose **Retired** or **Both** in **Filter** to see them. |
| Search | Words of the title, the text, the paths and the concept. Every word must match; the last one also matches the start of a word. A search with no letter or digit says **Type a word to search**. |
| Filter | Kind, status (active, retired, both) and a path: notes on that path, on a folder that holds it, or under it. **Needs review** and **Most touched first**: see [Is a note still true?](#is-a-note-still-true). |
| Concept | Notes with the same concept name stand together in one part of the list, whatever their kind. The page groups the notes it has loaded. A note also lists the others under **Same concept**. |
| A note | Click its title. The panel shows the text, the paths, where the note came from (the run, the decision, the ticket), when it changed, and its own log. |
| Log | Every change to the memory of the repo or workspace, newest first: when, what, which note, and who, and each prompt that had a note. It never shows the words of a note. Click a note id to see only its lines. A line of a newer server that this page does not know shows as "Other action (…)" and does not stop the log from loading. |
| Suggestions | Notes that finished runs offer. See [Suggestions from runs](#suggestions-from-runs). |
| Use | What memory was used for, and the runs before and after. See [Does memory help?](#does-memory-help). |
| Copy as Markdown | Copies the active notes the page shows as one marked block, for a person who wants them in the repo's `AGENTS.md`. The block starts with "Notes exported from memory of … on …" and says that the text was written by people and is to be read as notes. Note text is quoted, never markup: each title and path is code, and each text sits in its own code block, so a note cannot pass for a heading, a link, an image, HTML or an instruction of the file itself. |

## Suggestions from runs

**Memory > Suggestions** offers notes from the runs that were delivered or discarded in the last 30 days: review blockers that went to a fix round, open decisions of the report you approved, your reason for an approval with failed gates, and change requests or discards you did not remember. No model writes them: the text is copied from the run. Nothing is kept, and no agent gets it, until you accept it.

| Action | What it does |
|---|---|
| **Accept…** | Opens the note form filled in. Read it, change what you want, then **Add the note**. A suggestion never has a check: for a constraint with one, accept it, then add the check with **Edit**. |
| **Dismiss** | The suggestion does not come back. The server keeps only its key, not its words. There is no undo; you can still write the note by hand. |

**The badge "Written by an agent; read before you accept"** stands on the words of a review or a report. An agent read the ticket and the code, so its text can repeat a mistake, or an instruction that someone put there. A note goes into the prompts of later runs: accept only what you checked, and write it as you would say it. The note keeps the mark **Words of an agent**, also when you changed the text. A suggestion without the badge is what a person typed on the Evaluate page.

For a workspace run, a blocker is offered on the page of the repo it names, and everything else on the page of the workspace. The page shows 50 at most and says when there are more. Of one run it offers the first 100 blockers and the first 100 open decisions, and says when a run has more. A note that you delete does not come back as a suggestion of the same run. One exception: a note you made with **Remember this** and deleted before this view existed can be offered once more; dismiss it.

## Let a constraint be checked

A constraint can be more than a text: BRT can compare the changed files of each run with it. Choose the kind **Constraint** and then **What to check**:

| Choice | It fails when |
|---|---|
| **No check: only a text** | Never. Agents can read it, and nothing checks it. |
| **These paths must not change** | A changed file matches one of the patterns. |
| **Paths that must change together** | A file of the first list changed and no file of the second list did. |
| **Explains a gate** | Never. The note explains a gate of `agent-docs/gates.json` by its id. |

Write one pattern per line: `*` and `?` stay inside one folder, `**` crosses folders, a folder is `folder/**`. In a workspace note a pattern starts with the name of the repo: `api/openapi.yaml`.

**When the check fails**:

| Choice | What happens |
|---|---|
| **Warn** (the default) | The gate round still passes. The Evaluate page lists the constraint under **Check before you approve**. |
| **Block** | The gate round fails, and the session gets the title, the rule and the paths, and has to repair its change. You can still use **Approve anyway…**. |

Either way BRT does not deliver that run without a person. Start with **Warn**, and change it to **Block** when the check says the right thing.

The result depends on the paths only. The words of the note never change it, and nothing looks into the files. A run uses the checks as they were at its first gate round: an edit counts for later runs. The exact rules are in the [reference](../reference/memory.md#constraint-checks).

## Correct a note

| Action | What it does | Can you undo it? |
|---|---|---|
| **Edit** | Changes the kind, the title, the text, the paths, the concept, the check or the review date. The old words are not kept anywhere, also not on disk; the log says which fields changed. | Edit again. |
| **Supersede…** | Makes a new note that starts with the words and the check of this one. When you add it, this note is retired with the reason "superseded by" and the id of the new note, and each note links to the other. | Partly: **Restore** makes the old note active again; the new one stays. |
| **Retire…** | Hides the note from agents. Give a reason. The text stays, and the page shows it under **Retired**. | Yes: **Restore**. |
| **Delete…** | Removes the title, the text and the paths for good, also from disk. The log keeps the id, the actions, the times and the runs that saw the note. A run that used the check of the note keeps its patterns in its history, and words that an agent quoted from the note stay there too. | No. |

Retire a note that is no longer true. Delete a note that should never have been written, for example one that holds a secret.

## Is a note still true?

A note is about the code of one moment. When a run is delivered, the server compares the files the run changed with the paths of each active note, and marks the notes that match. The mark is one line under the note, and agents get the same line with the note:

| Line | Meaning |
|---|---|
| "3 delivered changes touched its paths since it was recorded at base 1a2b3c4" | Three runs were delivered that changed a file on or under a path of the note. The commit shows only when the note came from a run. |
| "Needs review: an anchored file was deleted" (or "renamed") | A delivered run deleted or renamed a file that a path of the note names. |
| "Needs review: its review date 2026-12-01 has passed" | You gave the note a date in **Review after**, and that day is over (UTC). |

Read the note against the code of now. Then use **Still true** (removes the marks, and a review date that has passed), **Edit**, **Supersede…** or **Retire…**. An edit alone keeps the marks. When another run was delivered after you opened the note, **Still true** is refused until you reload the note. In the **Filter**, **Needs review** shows the active notes of the last two rows, and **Most touched first** puts the notes with the most delivered changes on top.

What the marks cannot tell:

- **Whether the note is wrong.** A change on the path can have nothing to do with the note. Nothing is retired, hidden or blocked because of a mark.
- **Changes from outside.** Only delivered runs of this server count, not commits that people push themselves. A note without paths gets no mark. Runs delivered before the note was written do not count.
- **Deliveries while the note was retired.** They are not counted, also not after you restore the note. A restored note can look fresh although its code changed: read it against the code of now.
- **Whether the change is in the default branch.** A run counts when it is delivered. If a person closes its change request without a merge, the count stays.
- **A revert.** Reverting a delivered run changes no mark: the count stays and does not grow, and "needs review" stays although the file may be back. Look at the note and use **Still true**.
- **Where code moved.** A deleted or renamed file is noticed only when a path names that file; for a folder the change only counts. The path of the note does not follow a rename. An older runner does not report the old path of a rename: then the old path gets no mark.
- **One repo from a workspace.** A run on one repo marks the notes of that repo, not the notes of a workspace that holds the repo. A workspace run marks both, when it is delivered as a whole. The paths of a workspace note start with the name of the repo, for example `web/src/`.
- **Repos the server did not know.** A workspace run marks the notes of a repo only when you picked that repo for the run, or, without a pick, when the machine had listed it for the workspace before the run started. An older runner sends no such list: then a run without picked repos marks only the notes of the workspace, and a note of one of its repos can look fresh although its code changed.

A note you kept with **Remember this** gets a mark when that same run is delivered later: the run changed the code after you wrote the note. Marks are also counted while memory is off, so a note does not look fresh when you switch memory on again.

## What the page refuses or changes

- **A credential** in the title, the text or the reason (a token, a key, a password in a URL) is replaced by `[redacted]` before the note is stored. The page then shows "A part of the text looked like a credential and was replaced by [redacted]." A credential in a path is refused.
- **A field over its limit** or a path that is absolute or has `..` is refused. The page shows the reason next to the field and keeps what you typed.
- **Someone changed the note** since you opened it (another tab, another person): the page does not save over it. It says so and offers **Reload the note**; **Save** waits until you did. Then the form shows the version saved now under your text: save to replace it with your text, or **Start again from this version**.
- **Enter** in a one-line field (the title, the concept) does nothing. Save with the button or with **Ctrl+Enter**.
- **Typed text is never dropped without a question.** Escape, Cancel, the close button, another repo or view, a link, Back and Forward first ask "Drop the text you typed?". **Keep editing** stays in the form.

## Agents can ask for more notes

With memory on, the implement and review agents of a ticket run can also search the notes while they work, with two tools: one searches, one reads a note in full. They can only read, and only the notes of their own run's repo or workspace. A session gets at most 20 answers, a run 100. When the server does not answer within 3 seconds, the agent goes on without notes.

The run page shows that a tool was called and what was searched for, not the notes it returned, so a note you delete does not stay there. An agent can still quote a note in its own messages. A runner of an older version has no such tools.

## Runs that saw a note

When memory is on, the implement prompt and the review prompts of a ticket run get a few notes (see [In the prompt](../reference/memory.md#in-the-prompt)). Each prompt that had a note is recorded:

| Where | What you see |
|---|---|
| The panel of the note, **Runs that saw it** | The newest 20 prompts that had the note, newest first: the run (a link), the stage (`implement`, `review 1`, …) and when. With more, the panel says "The newest 20 of N" and the log has them all. The **Log of this note** part of the panel shows only the changes of people. |
| **Log** | One line per note and prompt: "Shown to a run", the run (a link) and the stage. Who is **The orchestrator**, never a person. These lines are quiet (muted, on a darker row), and they can be many: **Hide the runs that saw notes** shows only the changes of people, and the server leaves the lines out, so every page is full. The note filter still works with both. |
| The Evaluate page of the run, **Memory this run saw** | The notes of each prompt, each a link to the note on this page; Back returns to the run. See [Evaluate a run](evaluate-a-run.md). |

A run gets the current words of a note: a title you edit between two sessions of a run reaches the next session. In a prompt the words of the data markers (such as "END MEMORY DATA", also spelled with similar Cyrillic or Greek letters) become "[removed marker]", and runs of the same symbol (`=====`, `-----`, `...`) become one; the stored note keeps your words. The note form says this too.

These lines stay after a delete: the log keeps which runs saw a deleted note, without its words. **Copy as Markdown** and the list of notes kept while memory was off never hold run data.

## Does memory help?

**Memory > Use** counts what happened, for one repo or workspace. The page says when it counted and from when. **Count again** reads the numbers again; they do not move by themselves.

**Is memory used?**

| Number | What it says |
|---|---|
| Notes recorded | How many notes people made, and how often someone pressed **This was already known** instead. |
| Runs that got notes | "3 of 14": of 14 runs that started with memory on, 3 had a note in a prompt. "And 1 other run": it got a note too, but memory was off here when its work started. It got the note after a later switch on or, in a workspace, from one of its repos. |
| Runs that named a note | Of the runs that got notes, those whose report or review names the id of one. It is the best sign of use there is today, but an agent can use a note and not name it. |
| Marked useful by a person | Of the notes shown to runs, how many you marked **Useful** or **Wrong or outdated** on the Evaluate page. A note shown to two runs counts twice. **Not marked** means that nobody said anything about it, not that it was useless. |

**One repo or a workspace.** A run of a workspace counts on the page of the workspace only, with every note it got and every mark on them, also those of its repos. The page of the repo counts its own runs, and only names how many workspace runs got its notes too. Those runs count on the page of the workspace from the moment memory was first on there; notes and marks from before that are on no page.

**Show more** has the notes by kind, how they were made, how much text went into prompts, and when the switch changed. **Per week** has the same counts for the last 12 weeks at most; a week without a run shows 0.

**Runs before and after** puts finished runs side by side: those that started before memory was first switched on, and those that started while it was on.

| Row | What it says |
|---|---|
| Finished | Runs that were delivered, discarded, or failed or were stopped. Runs still in work or waiting for you are named but not measured. Under **Memory on** it also says how many of the finished runs got a note: when few did, the column says little about memory. |
| Fix rounds per run | How often the gates sent the agent back. |
| Changes requested per run | How often you requested changes. Corrections that you sent as a message are not in it. |
| Review blockers per run | How many blockers the reviews found. |

Under each average stand the counts it comes from: "6 in 4 runs with a gate result; 2 of them had one or more". **No data** means that no run could tell, for example no finished run had a review. It never means zero.

| Case | What you see |
|---|---|
| No run finished before the switch | The column **Before** is empty, and a line says that there is nothing to compare with. |
| You switch memory off and on again | The split stays at the first switch on. Runs that start while it is off get their own column, **Off again**. |
| The switch changes while a run is in work | The run is in no column; a line says how many there are. |
| A workspace run got notes of a repo while memory was off for the workspace | The run is in no column either; a second line says how many there are. |
| The log misses a switch | No before and after: the page does not guess when memory was on. |
| Memory was never on | No numbers. Runs that finish until you switch it on become the **Before** side. |

Leaving runs out of the columns can move the averages in either direction: runs that got a note, or that were long enough to see a switch change, are not a random part.

**What it cannot prove.** A lower number after the switch does not show that memory was the reason. The tickets are different, the numbers are small, and models, gates and prompts change too. Read the runs before you decide: the marks and the named notes lead you to the runs where a note did something.

Two numbers are planned and not shown: searches of agents in memory, and constraints that failed on the change of a run.

The exact rule of each number is in the [reference](../reference/memory.md#numbers).
