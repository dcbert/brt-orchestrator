# Start ticket runs on a schedule

A schedule starts ticket runs by itself: for example, each night it takes the open issues with the label `brt`. It looks for new tickets first, and it stops starting runs when the limit of the day is reached. You find it in **Settings**, **Schedules**.

**A person approves every run of a schedule.** It is never delivered automatically, also when [automatic delivery](automatic-delivery.md) is on for the repo.

## What you need

- A worker that runs [ticket runs](ticket-runs.md) on the repo, with a runner of this version.
- GitHub issues or Jira as the tracker: `BRT_TRACKER` of the worker decides (see [gitlab-jira.md](gitlab-jira.md)). The list of [Jira tickets](#jira-tickets) was tried on Jira Cloud only.
- A label that only people you trust can set on a ticket. **Everybody who can set the label can start a run and spend money.** This matters most on a public repo.

## Make a schedule

Press **New schedule** and answer the three steps.

| Step | Fields |
|---|---|
| Which tickets | A name, the repo, the label, and the project (optional). |
| When | The days, the time and the time zone. |
| How much | A preset (without one, the [default preset of the project](projects.md#give-a-project-a-default-preset) at the time of the start), the cost limit per run, the most runs per time, and the limit per day. |

**Approve a plan first** (in **How much**) is off, also when the preset has a [plan step](plan-first.md). With it, plans are written at the planned time and wait for you; no code is written before you approve. The list of schedules says which plans wait. A waiting plan holds no slot, and it does not stop the next time: that one starts runs for other tickets as usual, so plans add up until you decide. An approval you give later is not held by the limit per day; the run has its own cost limit.

Each run of a schedule has a cost limit. The runs of a night wait for you in the morning, so set the most runs per time to what one person can review.

## What happens at the set time

1. The server asks one online machine with the repo for the open issues with the label, or for the [Jira tickets](#jira-tickets). This is a read: no session starts and no tokens are used. Pull requests are left out.
2. A ticket is left out when it has a run that did not end yet, or when this schedule started a run for it before. You can always start such a ticket by hand.
   **A ticket can start again** when its run is final (delivered, failed or discarded) and the issue is still open with the label: another schedule with the same label starts it, and so does this one when the earlier run was started by hand. Close the issue or take the label away when the work is done.
3. The others become ticket runs in the queue, the oldest first, up to the most runs per time. The limits per machine, repo and project apply as for every run.

**Run now** does the same at once, also for a schedule that is off. **History** shows what each time did: started, nothing new, skipped and why, failed. The run page and the Board say "Started by schedule" and its name.

One check reads at most 200 open issues with the label. Keep the list short: close an issue or take its label away when it is done.

## Jira tickets

On a Jira worker the runner searches Jira with `twg`, with the [same login](ticket-runs.md#jira-tickets) as it reads one ticket:

```
project = "PROJ" AND labels = "brt" AND statusCategory != Done ORDER BY created ASC
```

- **Project:** `TICKET_KEY` of the worker's `workflow.env`. Give every worker of one repo the same one.
- **Open:** every status that is not in the status category **Done**. Status names differ per project; the three categories (To Do, In Progress, Done) are the same everywhere. A ticket that somebody works on is in the list too.
- **Label:** no space, quote or backslash.
- All repos of a worker search the same Jira project. **Give the schedule of each repo its own label.** With one label for two repos, the schedule that checks first takes the ticket for its repo and the other never starts it, also when the change belongs there.
- A ticket is named by its key, such as `PROJ-12`, and it is one ticket in every repo. BRT changes no status in Jira, so a delivered ticket stays open. **A key that a schedule started, no schedule starts again**, also for another repo, until you delete that schedule. Move the ticket to Done or take the label away when the work is done. A ticket whose only run was started by hand can be started by a schedule.
- A ticket that somebody moves to another Jira project gets a new key (`OTHER-5` becomes `PROJ-9`). BRT knows tickets by key only, so it counts as a new ticket and can start again.

The page says why a worker cannot be asked: an older runner, or a label that Jira cannot have. It also shows a problem that the last [preflight](troubleshooting.md) of the worker found, with its time: the preflight reads the project once, so a missing login or project shows before the first time. Look there when a schedule never finds a ticket: Jira answers the search of a project that does not exist with an empty list and no error. The check can be old, so the schedule still tries. With `BRT_PREFLIGHT_TICKET` set, the preflight reads that ticket and does not check the project. A label that no ticket has gives **Nothing new**: Jira does not say that it does not know the label.

## GitHub and Jira on one repo

A schedule belongs to the tracker of its first check that read a list, also a check with **Nothing new**. It asks a machine with that tracker, and its runs go only to such machines, also when a machine with the other tracker comes online. A new schedule does not know yet which list you mean: with both trackers online it starts nothing and says so. Drain the machines of the other tracker, press **Run now** once, and take the drain away; or keep one tracker per repo. Another repo in the schedule makes it choose again. When a repo changes its tracker, make a new schedule.

## Times

- The time is the wall clock time of the time zone of the schedule.
- When the clock jumps forward and skips the time, the run starts that much later: 02:30 becomes 03:30 on that day.
- When the clock goes back and the time comes twice, the schedule runs at the first one only.
- A time that passed more than 10 minutes ago (the server was down, or its clock jumped) is **not made up**. The history says that it was missed, and the webhook gets one message, not one for every missed time.
- A check that a restart of the server cut off is not done again. What it did not start is found at the next time. The webhook gets the same one message.
- When the clock of the server jumped forward and back, the next time is counted again.

## The limit per day

The amounts are the estimates of Claude Code, not a bill.

Before each start the server adds what counts for today, in the time zone of the schedule:

| Run of the schedule | Counts |
|---|---|
| Queued, preparing, running or delivering, whenever it started | Its cost limit, or its cost when that is higher. A limit that you raise counts at once. |
| It works no more (also waiting for you, also with a plan to approve) | What it cost since the day began, also when it started on an earlier day. |
| The same, but a session did not report its cost | All of its cost limit that was not spent before today. |
| No session ran | Nothing. |

A run starts only when its cost limit still fits. Running work is not stopped: its own [cost limit](ticket-runs.md#the-cost-limit) does that.

**What a day can cost at most:** the limit per day, plus the last model call of each run. With $5 per run and $20 per day that is about $20 and a few model calls. What a person does adds to it: a raised limit, or a run that is sent back for changes, also when the limit per day is reached.

Cost that a runner reports after midnight counts on the new day. Until then the run counted with its whole limit.

**Delete** a schedule and what its runs cost today still counts for a schedule with the same repo and label (capitals in the label make no difference).

## When a schedule starts nothing

The history says why, and the [webhook](../reference/rest-api.md#notifications) gets one message, not one at every time.

- No online machine with the repo takes new work, or its runner cannot list tickets.
- The machines of the repo use different trackers and the schedule has not listed tickets yet, or no machine has the tracker that it lists.
- A Jira worker gets a label with a space, quote or backslash.
- A check reads only the oldest tickets with the label, and none of those can start, or the part it reads has no ticket (pull requests with the label can fill it): newer tickets are not reached.
- The machines report different projects for the same repo name. With one known project, a run goes only to the machines with that project; with no known project, only to the machine that listed the ticket.
- The server does not know the time zone of the schedule any more. Switch it off, or edit it.
- The limit per day is reached.
- The preset or the project of the schedule does not exist any more.
- Somebody pressed **Stop all** of automatic delivery. Schedules start again after somebody starts automatic delivery again. `BRT_AUTO_DELIVERY=off` does not stop schedules.

## Who can change a schedule

A person with a login in the web page. An MCP token, a runner and a request with an `Authorization` header cannot. Each change and each **Run now** has a line in the access log.

A schedule runs for the person who saved it or switched it on last. **When that user is disabled, the schedule is switched off** and says why; another person can switch it on. A schedule made with the shared login stays on when the shared login is switched off: switch it off yourself.

After a [restore](../reference/cli.md) of the database (`after-restore`) every schedule is off, because the copy does not know which tickets ran since it was made.
