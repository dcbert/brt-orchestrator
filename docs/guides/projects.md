# Work on one project at a time

A project is a named group of repos and workspaces. With projects, the Board and the runs panel can show one project at a time, so you see less. The design is in [Projects and presets](../architecture/projects.md).

Projects are a view. They grant nothing: everyone who can log in sees every project. They restrict one thing: a run started for a project is delivered automatically only when automatic delivery is on for that project too (see [below](#a-project-and-automatic-delivery)).

## Make a project

Open **Settings > Projects** and choose **New project**. Give it a name, one of eight colours, and its repos and workspaces. Save the settings.

- A repo or workspace can be in several projects. The New run form then asks which project the run is for (see below). A run started without that choice (a script, or a run from before projects) belongs to the first of them in the list order. The row of the project says "Default for solar" when it is that first project. Use **Move up** and **Move down** to change the order.
- A run whose repo and workspace are in no project is in **Other**.
- Without any project, the UI looks the same as before: nothing in this guide shows.

## Give a project a default preset

In **Settings > Projects**, open the project and choose a **Default preset**. The New run form then starts with it for ticket runs of that project; a person can still choose another one. See [presets](presets.md#give-a-project-a-default).

## Limit how many runs of a project work at once

A busy project can take every free slot of the fleet. To stop that, give it a **slot limit**: in **Settings > Projects**, open the project and write a number in **Slot limit** (1 to 1000; empty means no limit). Save the settings. The row of the project then says how many of its runs work now: "2 of 3 runs working", and "at the limit" when it is full.

What the limit does:

- At most that many runs of the project hold a slot at the same time, on all machines. A run holds a slot while it prepares, works or delivers; a run that waits for you (a question, an evaluation) holds none.
- A run belongs to the project that the Board shows for it (its stored project, else the first project that holds its workspace or repo). A workspace run counts once, for its own project, also when it changes repos of another project.
- A run that waits for the limit says so on the Board and in the New run form: "The project Alpha is at its limit of 3 runs". When the project limit, a repo limit and a busy machine all hold a run, the Board names the project limit.
- When a run of the project ends, the next run of the project starts at once.
- Runs in **Other** and terminal sessions have no project limit.
- The Fleet page says when a project is at its limit: "Alpha at its limit of 3 runs" under the page title (see below).

What it does not do:

- It is no fair share. The queue stays: higher priority first, then the oldest. A project without a limit can still take every free slot, and its runs with a higher priority always go first; the runs of other projects then wait for as long as new such runs come. The fix is a limit on the busy project.
- A full project never blocks the others: the runs after its waiting runs still start.
- A project with a limit whose runs work for hours also waits for hours: that is the limit working.
- A lower limit, a new order or a change of members can put a project over its limit at once. No run is stopped or put back in the queue; new runs of the project wait until it is under its limit.
- Your own actions are never held: when you answer a question or ask for changes, the run goes back to work, also when its project is full.
- The limit is a plain setting, like the limits per repo. It changes no automatic delivery.

## A project and automatic delivery

When [automatic delivery](automatic-delivery.md) is on for a repo, putting that repo in a project makes a person approve some of its runs until the project's own switch is on: the runs started for this project, and the runs for no project. A run started for another project follows that project. This is so also when you make a project only to group runs. The form says it before you save: "Automatic delivery is on for solar. Runs started for the project Alpha, or for no project, wait for a person until the project's own switch is on too." When the repo is also in a project that is on, the form adds: "Runs of solar started for the project Tools follow that project, which is on." The switch is in **Settings > Automatic delivery > Projects**; see [Projects](automatic-delivery.md#projects) in that guide.

Taking a repo that is on out of a project, or deleting such a project, can make delivery less strict. The general save does not do it. The Projects section lists such a change with two buttons: **Keep it** takes it back, and **Confirm…** asks for the name typed again and your name. A confirmed change is stored at once; your other changes in the form stay unsaved. To avoid the confirmation, switch automatic delivery off for the repo first.

## Start a run in a project

The New run form shows the project of the run in its summary, next to the start button.

| The repo or workspace of the run is in | The form |
|---|---|
| No project | Asks nothing. The run is in **Other** until a project takes its repo. |
| One project | Asks nothing. The run belongs to that project. |
| Several projects | Shows a select **Project** under the repository. It starts with the project in focus when that project holds the repo, else with the first of them in the list order. Pick another to change it. |
| A workspace in no project, with a picked repo in a project | Shows the select with those projects and **No project (Other)**, which it starts with (unless the project in focus is one of them). Without a choice the run is in **Other**. |

- With a project in focus, the repository list shows the repos and workspaces of that project first, and the form starts on the first of them.
- When you picked a project and then pick another repository that this project does not hold, the form keeps your choice, says that the project does not hold the repository, and does not start the run until you pick again.
- **Save as template** keeps the project you picked. A template that names a project that no longer holds its repository, or a deleted project, shows the same message when you apply it.
- The run keeps its project. When the repo later leaves that project, the run stays in it; runs that were started without a choice follow the projects of now. When the project is deleted, the run moves to the first project that holds its repo, else to **Other**.
- A script can send `project` with `POST /api/runs` ([REST reference](../reference/rest-api.md#create-a-run)). Without it, the run is stored in a project only when exactly one project holds its workspace, or, for a workspace in no project (or a run without a workspace), exactly one holds its repo. Picked repos never choose a project for you.

## Choose the project in focus

The project switcher is in the top bar, next to the logo. It shows the colour mark and the name of the project in focus. When runs of other projects wait for you, "+2 elsewhere" stands next to it: a link to the Needs you list (from a window width of 768 px).

Open it with a click, or with Tab and Enter. Move with the arrow keys, or type the first letters of a name. The list has:

| Row | What it does |
|---|---|
| Needs you everywhere | Opens the Needs you list (below). The number is every run that waits for you. The focus does not change. |
| All projects | Every run, as without projects. Each run on the Board and in the runs panel then shows the colour mark and the project name. In a narrow row the name is cut; the full name is in this list and in the run header. |
| One row per project | Only the runs of that project. The number is the runs of that project that wait for you. |
| Other | Only the runs in no project. Shown when it has runs. |
| Mute notifications… | Opens a dialog with a check box for each project. A checked project gives no browser notification in this browser (see below). |

## What the focus changes

| Part | With a project in focus |
|---|---|
| Run list of the runs panel (**Runs** in the top bar), its count and its filter | Runs of the project. The repo list of the filter offers the repos of the project. |
| Count after "Board" | Runs of the project that wait for you. |
| Board | Runs of the project. A queued run keeps its place in the queue of all projects, and the heading says "Places in the whole queue". |
| What the system does now, at the top of the runs panel | "working", "need you", "queued" and the cost count the project. One more part, "2 need you in other projects", follows "need you". It is a link to the Needs you list. It is not there when the number is 0. |
| Memory page | The repos and workspaces of the project come first in **Memory of**; a **Project** select there changes the focus too. The notes do not change: memory is per repo and per workspace. See [Memory](memory.md). |
| Slots in the runs panel, the Fleet page, the scene, the Settings page | Not changed: machines are shared. The Fleet page always shows every machine and every run that holds a slot. |
| Browser notifications, the number in the browser tab title | Not changed: they count and notify every run that needs you, in any project, except the browser notifications of a muted project (see below). |

## Mute the notifications of a project

Browser notifications come for every project, also for the projects that are not in focus. When one project is too noisy, open the switcher, choose **Mute notifications…**, check the project and choose **Done**. Uncheck it to unmute it.

- When browser notifications are off in this browser, the dialog says so, with a link to **Settings > Browser notifications**. A mute then changes nothing until you turn them on.
- When the browser blocks its storage (some private modes), the dialog says "The mute could not be saved in this browser" and the box stays unchecked.

- It is for this browser only. It is stored in the browser (`brt.mute` in `localStorage`), not on the server. Other browsers and other people still get the notifications.
- A muted project gives no browser notification. Nothing else changes: its runs still count in the switcher, the runs panel ("need you", "N need you in other projects"), the count after "Board", the number in the browser tab title and the Needs you list. So you still see inside the app that a run waits for you.
- In the switcher, a muted project has a crossed-out bell after its name; a screen reader reads "notifications muted".
- The webhook does not change: the server still sends every notification to the webhook URL, for every project.
- A run belongs to the project the Board shows for it: a run started for Beta in a repo of Alpha and Beta is muted with Beta.
- **Other** cannot be muted. A new repo that is in no project would else be silent without anyone choosing it.
- When you unmute a project, the changes that came while it was muted are not announced late.
- When a project is deleted, its mute does nothing any more; its runs follow their project of now. The mute is removed from the browser at your next change of a mute.

## The project in the webhook

When a run is in a project, the webhook body has `project` with its `id` and `name`; a run in **Other** has no `project`. The name is the name of the project when the notification is sent: a run of a renamed project gets the new name, and a run of a deleted project gets the project it belongs to now. One webhook URL serves all projects: the receiver can route by `project.id`. See the [REST reference](../reference/rest-api.md#notifications).

## What each project cost

In **Settings > Projects**, the row of a project says what its runs cost in the last 7 and the last 30 days:

"Cost: ~$12.00 last 7 days, ~$40.00 last 30 days"

The help text of the section then says once: "Costs are estimates, counted by the day a run started."

- The number is the sum of the cost estimates that Claude Code reports for each run. It is an estimate, not a bill.
- **By the day a run started.** A run counts on the day it was created, in the time zone of your browser, with all its cost, also the cost of later days. "Last 7 days" is today and the 6 days before, from midnight; "last 30 days" is today and the 29 days before.
- A run that still works counts with its cost so far. The number grows while it works.
- **at least**: a run of that period has an incomplete usage (a session ended before Claude Code reported a turn, as in the runs panel), or a cost that is not a number of dollars. The real cost is higher.
- **<$0.01**: the runs of that period cost less than one cent, or reported no cost yet (for example, runs that wait in the queue). **no runs**: no run of the project was created in that period.
- A project with no run in the last 30 days shows no cost line.
- One more line under the list, "Other (runs in no project): cost …", shows the runs in no project. It is not there when Other has no run in the last 30 days.
- A run counts for one project only, the one the Board shows for it, so the lines of all projects and Other add up to the cost of all runs.
- The numbers follow the saved projects. A change in the form (a new project, a repo added) changes them after you save.
- The browser has every run: the server sends all runs when the page connects and never deletes one. Before the page has received all runs once, no cost line shows. While the page reconnects to the server, the lines stay and the help text says "Reconnecting. Costs as of 14:02.": runs started since then are not counted yet.

Without any project, Settings shows no cost.

## Which projects fill the machines

The Fleet page shows every machine, whatever the focus. With projects in Settings it adds these lines, each only when it has something to say:

| Where | Line | When |
|---|---|---|
| Under the page title | "Slots by project: Tools 4 · Mobile 3 · Data 3" | When runs of more than one project (or of a project and **Other**) hold a slot. A run "not known yet" alone does not show the line. The numbers add up to "Slots in use": the slots of online, enabled machines. The project with the most slots comes first. |
| Under the page title | "Mobile at its limit of 3 runs", or "Mobile over its limit: 4 working, limit 3" after a person lowered the limit | When a project reached its slot limit. It counts as the queue does, on every machine. When some of those runs are on machines that "Slots in use" does not count, it says so: "Mobile at its limit of 3 runs (1 on a machine that is offline or disabled)". |
| Detail panel of a machine, "Work now" | "Working now: Tools 2, Mobile 1" | When runs hold a slot on the machine. |

A run in no project is named **Other**. A run that a machine reports and the page has not received yet is named "not known yet". With more than four projects in a line, the line shows three and a button "and 3 more"; it opens the whole list (Tab reaches it, Enter opens it, and it says whether it is open).

## The Needs you list

One page, `#/needs-you`, with every run that waits for you in every project: the runs under "need you" on the Board (a question, an evaluation, a stop). Open it with "Needs you everywhere" in the switcher, or with "+N elsewhere" next to the switcher.

- The runs are grouped by project, in the order of Settings; "Other" is last. Each heading has the colour mark, the name and the count.
- Inside a project, the run that has waited longest is first.
- Each row: the run, its repo, why it needs you (the words of the Board) and how long it waits.
- Select a row to open the run. This moves the focus to the run's project, as a step in the browser history: Back returns to the list and to the focus before. A run to evaluate opens on its Evaluate page.
- The list has no buttons to approve or discard: open the run for that.
- Keyboard: Tab reaches the list after the page header; the arrow keys, Home and End move between rows; Enter opens one.
- The list follows the runs live. While your pointer or keyboard focus is in the list, no row moves: a run that no longer waits stays and says "No longer needs you", and a new run is held. A bar at the bottom of the list says what changed ("1 more run needs you, 1 no longer does"); **Show changes** applies it at once, and Tab reaches it right after the rows. Otherwise the list changes when the pointer leaves it and the keyboard is not in it. A row you selected with the mouse (for example with Ctrl to open a new tab) does not count as keyboard focus.
- When a project is deleted while you look at the list, its runs move to their project of now at once.

## Links, Back and Forward

- The focus is in the address: `#/board?project=alpha-k3f9`. `project=all` and `project=other` are the two other choices. Share such a link to open the same focus.
- A change of focus is a step in the browser history. Back returns to the project before, Forward goes on again.
- A link inside the app keeps the focus.
- A link to a run of another project opens the run and keeps the focus. Only the Needs you list moves the focus when it opens a run. The run header says "In project Beta"; select it to move the focus to Beta.
- The browser remembers the last focus. A bare address opens with it.
- A link that names a project that does not exist (for example a deleted one) opens all projects, with one line that says "The project … does not exist". **Dismiss** removes the line. Such a link does not change the focus the browser remembers. When the page knew the project before it was deleted, the line gives its name.
- When the last project is deleted, the address and the browser forget the focus.
