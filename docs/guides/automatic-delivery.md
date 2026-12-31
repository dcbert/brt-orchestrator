# Automatic delivery

**Shadow mode is the default.** The server then records what it would decide for each run, and **every run waits for you**, whatever the setting says. The operator ends shadow mode with `BRT_AUTO_DELIVERY=on`. From then on, a run that passes every check is delivered **and merged without a person**. This guide describes the Settings section, the mark under the top bar, the block "Why this run waits for you" on the Evaluate page, and what happens when the server merges. The design is in [Automatic delivery](../architecture/automatic-delivery.md); the routes are in [rest-api.md](../reference/rest-api.md#automatic-delivery).

## What it is

Automatic delivery is a setting per repo, per workspace and per project. Off by default. A merge without a person needs all of these: the server runs with `BRT_AUTO_DELIVERY=on`, a person switched the repo on, and, for a repo in a project, a person switched the project on too.

| `BRT_AUTO_DELIVERY` | What the server does |
|---|---|
| not set, empty or `shadow` | Records the decision. Every run waits for you. The Evaluate page shows whether the run would have qualified, and why not. |
| `on` | Delivers and merges a ticket run when every level is switched on and it passes every check. A [workspace run](workspace-runs.md#delivery-without-a-person) needs every changed repo, the workspace and the project on. Every other run waits for you. |
| `off` | Everything is stopped, and no person can start it again from the page. |

**Before you upgrade:** in earlier versions `on` meant only "not stopped". Remove `BRT_AUTO_DELIVERY=on` from your configuration unless you want automatic merges.

Any person who can open the page can switch it. There are no roles yet.

## Where to find it

- **Settings, section "Automatic delivery"** (`#/settings?section=auto-delivery`). One sentence about the mode, the stop, then a count ("2 on · 13 off"), then one row per repo and per workspace that a machine reports; the rows that are on come first. A row that is off is one line: its name, "Conditions, deliveries, machines and log" and the switch. A row that is on shows its state in words, what it is bound to, and one line that always stays: the server does not know whether the default branch is protected with a required check (see [What stays a risk](#what-stays-a-risk)).
- **The strip under the top bar.** It stands on every page while the server runs with `BRT_AUTO_DELIVERY=on` and something is switched on ("Automatic delivery: on for 1 repo", "Merges without a person", **Stop all**), while everything is stopped ("Automatic delivery stopped"), after a stop that failed, and while the page cannot know the state because it reconnects. In shadow mode, without a login, or while nothing that is switched on counts, nothing can merge and the pages show no strip. The runs panel then still says it in one sentence, with **Stop all**, for example "Automatic delivery is on for 2 repos in shadow mode: every run waits for you." While nothing is switched on and nothing is stopped, there is no mark at all. The mark is never folded and never moves.
- **New run, Summary.** For a ticket run, one line says what the levels of the target say, for example "On for repo billing, but workspace work requires a person. A person approves this run." It is absent while nothing is on anywhere. The project of the run is a level too: "On for repo billing, but project Beta requires a person." The line changes when you pick another project.
- **Evaluate page, "Why this run waits for you".** Under the warnings of a run that waits, when the server recorded a decision for the change on screen.

## Switch a repo on

1. In Settings, turn on the switch of the repo. A confirmation opens. It does not switch anything on by itself.
2. Read **what will be bound**: the forge project (for example `github.com/acme/billing`) and each online machine that reports the repo. A machine marked "can be bound" counts. Names that a runner reports are shown cut, with the full value one step away, and the machine id stays apart from them. A machine that cannot be bound says why and what to do:

   | Reason | What to do |
   |---|---|
   | It connects with the shared runner token | Enrol it with a token of its own (Fleet page). |
   | Its report of the repo cannot be read for sure | Check the origin URL of the repo and `project` in its `workflow.env`. |
   | Its git pushes origin to another address than it fetches from | Remove the `pushurl` or `pushInsteadOf` rule, or the second push URL, from its git config. |
   | The machines report different forge projects | Make the origin URLs of the machines agree. Until then nothing can be bound. |

3. Read the four conditions with this repo's values, and the effect: in shadow mode nothing changes for a run. With `BRT_AUTO_DELIVERY=on`, a change that passes every check is merged without a person, and a merge may start a deployment. Under the conditions, the dialog says that the server does not know whether the default branch is protected.
4. Type the repo name again and your name, then press **Switch on**. Enter in a field does nothing; only the button confirms. When you logged in as a user, no name is asked: the log takes it from your login.

The server binds exactly what you saw. If something changed in the meantime (another machine, another project, a machine enrolled again), the server refuses. The confirmation then lists what changed and shows the new state. Check it and confirm again; the page never tries again by itself.

A row that is "switched on, but not bound" was switched on before bindings existed. It counts as off. Press **Bind…** to see what would be bound and confirm.

A workspace is switched on the same way. A workspace run also needs the setting of each changed repo on.

## Projects

A run started for a [project](projects.md) needs the switch of that project on too. A run for no project needs the switch of every project that holds its repo. A project that nobody switched on is off. A project never lets more through than the repo's own switch.

| Run | Projects that must be on |
|---|---|
| Started for a project | That project only, also when the repo is in others too |
| Started without a project, repo in one or more projects | Every project that holds the repo |
| Workspace run, every changed repo in the project of the run | That project; without a stored project also every other project that holds the workspace or a changed repo |
| Workspace run that changes a repo outside its project | Never automatic |
| Started for a project that was deleted | Never automatic |
| In no project | None |

Under the repos and workspaces, the section lists each project with its switch. Switching on shows the members that will count; type the project name and your name. **A repo or workspace that joins the project later is not confirmed**, also one that left and came back: its runs for this project, or for no project, wait for a person. The row then says "Not confirmed: web", and **Confirm members…** shows the members of now and asks again. Switching off needs one click.

A repo row that is on says when a project does not let it through: "The project Alpha does not allow it: runs started for it, or for no project, wait for a person." When another project of the repo is on, the row names it: "Runs started for the project Tools follow that project, which is on."

Switching a project off, removing the repo from it or deleting it ends the automatic delivery of every run of it that is on its way, also when you take the change back. Such a removal needs a confirmation while the repo is on; see [Work on one project at a time](projects.md#a-project-and-automatic-delivery).

## Switch off, tighten, stop

These need one click and nothing else:

- **Switch off** a repo, a workspace or a project: turn off its switch. The binding is removed.
- **Tighten** a condition: a lower line or file limit, or one more protected path.
- **Remove a machine** from a binding. A row with no machine left counts as off.
- **Stop all automatic deliveries**: the button in Settings, or **Stop all** under the top bar on any page. Every run then waits for a person, everywhere. The mark says "stopped" only after the server answered. If the stop fails, the mark says "Stop failed: automatic delivery is still on" with the reason and **Try the stop again**; it stays until the stop works or you dismiss it.

**Start again** (after a stop) asks you to type `start` and your name. The repos and workspaces are then as they were before the stop.

## Loosen a condition

Loosening asks as switching on does (the repo name typed again and your name):

- a higher line limit or file limit,
- removing a protected path,
- another merge method.

After the server refused a switch-on or an added machine because something changed, type the name again: the confirmation shows the new state, and your own name stays.

## The conditions

The decision also looks at what you did on the run. **A run where you had to step in is never delivered automatically.** After a request for changes, a message or an [answer to an open decision](evaluate-a-run.md#answer-the-open-decisions) (Accept or Change), a person approves the run, also after later rounds that pass. An accepted choice that a later report repeats keeps your answer on the page, and still counts as an open decision here. **A run started [through MCP](claude-code.md#start-a-run) is never delivered automatically** ("the run was started through MCP"): a session of a terminal may have written its instructions. A raised cost limit does not stop it by itself: the run can qualify once its checks pass on a gate round that started after that action. An action of this kind during the round makes a person approve that round; the next round can qualify. Other actions that make a person approve the run for the rest of its life: an approval (also with override), a discard, a stop, and a choice of branch when the run branch was already on the remote. The server orders your actions and the rounds by the order in which it stored them, never by a clock.

Besides passing gates, a run must meet four conditions:

1. **Real gates.** A required gate of the repo's own passed in the last round and ran on the base commit too, and no required gate skipped every test. A gate that always skips every test (for example because it needs a service that the worker does not have) so stops every automatic delivery of the repo: set `"required": false` for it in `agent-docs/gates.json`. Another required gate must then pass. Clearly [fewer passed tests](evaluate-a-run.md#what-check-compares) than on the base commit, and a changed Python environment of the gates, stop it too. The server cannot see what a gate runs: a gate `true` passes. The gates file of each worker is the duty of its operator.
2. **No open warnings.** Every warning of the Evaluate page stops, also the sandbox notes (an opened gate sandbox, host network, a shared cache). A review blocker that went to a fix round is such a warning for the rest of the run, whatever the fix round changed: a person reads it and confirms it with an approval. The same counts for a blocker that stopped the run for a person, once the person sent the run on, for a blocker of a review that was skipped, stopped or lost, and for such a review whose report cannot be read. So a run can be delivered automatically only when it has no such blocker and no such report. See [A blocker that may still be open](evaluate-a-run.md#a-blocker-that-may-still-be-open).
3. **Size.** At most 400 changed lines and 15 files by default; set per repo (up to 5,000 lines and 1,000 files).
4. **Protected paths.** No changed file matches a protected path. The built-in list is always on (`.github/**`, `.gitlab-ci.yml`, `agent-docs/**`, `AGENTS.md`, `CLAUDE.md` and more; Settings shows it). Each repo can add up to 50 paths of its own. `*` stays inside one folder, `**` is any number of folders.

**Merge method** (`merge`, `squash` or `rebase`) is how the forge merges. Nothing merges in shadow mode. With `rebase` a person approves every run: the runner does not merge that way yet. The default is `merge` (a merge commit). Another method asks first, and the log keeps every change.

Before, the default was `squash`, and switching a repo on wrote it into the repo's entry. When the server starts with this version, it changes such an entry to `merge` once, only when the log has no choice of a merge method for that repo. A method a person chose and the log shows stays. The log gets one line "by the server (orchestrator)" with the reason. If you chose `squash` while the entry already held `squash`, the log has no line for it, so it changed to `merge` too. The repo row says "Merge method changed by the server from squash to merge", and the merge method shows a note, until a person sets the method: choose `squash` again, or press "Keep merge".

## Why a run waits

The block "Why this run waits for you" shows the recorded result:

- "A person approves: 3 of 8 checks stop automatic delivery."

The check "Runner online and able to merge" passes when the runner of the machine is online and says that it can merge: every runner of this version does. It stops for a repo on GitLab (merging there is not verified yet) and for the merge method `rebase`.

- "Would qualify for automatic delivery. Shadow mode: it was not delivered. It waits for you."
- "Every check passed, but a check right before the delivery stopped it." Only when the server runs with `on`: something changed after the decision, for example a person pressed stop. The transcript has the reason.

"Show the 8 checks" lists every check, the ones that stop first, each with its reason in words ("Size: 612 changed lines, limit 400."). A reason that this page does not know shows as "Other reason (code)". Checks marked "the runner's report" rest on what the runner of the machine reported: gate results, the change and the gate sandbox report. The decision is shown only for the change on screen: after a request for changes the block is gone until the next decision. The buttons of the decision bar are the same as for every run.

## What happens when the server merges

Only with `BRT_AUTO_DELIVERY=on`, for a ticket run on one repo.

1. The run passes every check. The server checks the setting, the binding, the stop and the machine again, and starts the delivery. The change request says "No person approved this change." at its top.
2. The run shows **Merging**. It holds no slot. After one minute, and then every minute, the server checks everything again and asks the runner to merge. The runner merges only when the forge reports at least one check and all of them passed, only the commit it delivered, and never with administrator rights.
   **One change at a time.** For one repo BRT merges one change at a time. A run whose turn has not come says **Waits for another merge**, and its page links the run that goes first. The checks of the forge have 60 minutes each time the run waits for its merge; the time behind another merge does not count. The first merge moves the base branch, so the next run normally takes the new base in and is checked again before its merge (see below). It keeps its turn during that check, so the runs after it need one such check each. A run holds its turn for 60 minutes at most; after that the others go first. A revert goes before every delivery. In a workspace run BRT cannot do that: the run needs attention as soon as the merge before it is done. When the preflight of the machine has the warning **PR checks** for a repo, BRT does not let the run wait: it asks for no merge and the run needs attention, with the reason. When that answer is older than 5 minutes, BRT first runs the preflight of the machine once more, so a login that you repaired counts. A runner that cannot run the preflight on demand keeps its old answer until its next one.
   While the run waits, and after it stopped there, the page shows the change request and its checks as the merge step last read them, for example **Open, checks failing, checked 2 min ago**. BRT does not read it again after the stop, so open the change request on the forge to see it now; in a workspace run the change requests are read again. Before the first answer the page says **state not read yet**. It says the same when BRT does not know whether the change is merged: an earlier read may be older than the merge, so the page shows none. After another commit reached the change request, it says **checks not known**. Beside a change request, what the page says of BRT's own checks begins with **BRT's gates**: it is not the result of the checks on the forge.
3. **Merged:** the run is **Delivered automatically**. The run page, the notification and the comment on a ticket named by a key say that no person approved it. A runner too old to write that comment writes none.
4. **Not merged:** the run needs attention, with the reason. This happens after 60 minutes without passed checks, when the base branch moved and BRT could not bring it in (see below), on a conflict, when a person stopped automatic delivery, and in every case the server cannot read. The server does not try again by itself. The change request stays open: merge it on the forge yourself and approve, request changes, or discard.
   When you merge the change request on the forge yourself while the run waits, the run is **Delivered** within about a minute. It says "merged on the forge, not by BRT", and it is not an automatic delivery. If the merge has another commit than the delivered one, or went into another branch, the run needs attention and names both. When you close the change request, the run needs attention with "closed on the forge without a merge". When you merge it in the same moment as BRT, or BRT's own call got no clear answer, BRT compares who merged with the login of the runner. When that is the same login, the run says that it is not known whether BRT or a person merged it. BRT then offers no revert: revert on the forge. In a workspace run BRT does not merge the repos after that one: a person finishes by hand (see [workspace-runs.md](workspace-runs.md)). This needs an up-to-date runner; with an older one the run needs attention.
5. **Not known:** the runner asked the forge to merge and cannot tell whether it did. The run needs attention and says so. Look at the change request on the forge first. **Request changes** starts new work and does not take back a change that is already merged; the page warns about it.

**When the base branch moved.** Somebody else merged something while the run waited. The runner then merges the new base into the run branch, in its own workspace. This puts nothing on the base branch and pushes nothing. The run shows **Base moved: taking it in**, then **Base moved: checking again**: the gates run on the new base alone and on the merged change, the review runs again, and the server takes a new decision. When that decision is automatic too, the runner pushes the new commit to the same change request, and the run waits for its merge again. A person decides instead when

- the merge has a conflict (the run names the files), a gate or the review does not pass, or the change now touches a file it did not touch before;
- the base moved a third time in one run;
- somebody pressed **Stop all**, switched the repo or its project off, or removed the machine since the first decision, also when it is on again;
- the machine did not answer in 60 minutes;
- you closed the change request, changed its base branch, set it back to draft, deleted its branch or pushed a commit to it in that time;
- the runner is too old for this step or for the check of the change request, or the base branch was rewritten with a forced push.

**When you close or merge the change request while the checks run again.** BRT stops: it pushes nothing more, opens no other change request and merges nothing. Closed: the run needs attention and says so. Merged: the run is **Delivered**, "merged on the forge, not by BRT". What is live is then the commit that BRT delivered before the base moved, and the page names it. In the short moment of the push itself BRT can be too late: the new commit is then on the run branch, and the page says so.

After that, **Approve** delivers the new commit: BRT opens a new change request when the earlier one is closed or merged, and does not merge it. When somebody added a commit before the change request was merged or closed, the push is refused as long as the run branch has that commit: delete the run branch on the forge first, or take the commit off it. **Request changes** and a message start new work, and a person decides about it.

**After you closed, merged or changed the change request of an automatic delivery, no later delivery of that run is automatic.** The same when it was set back to draft or to merge by itself, got another base branch or a commit that BRT did not make, or lost its branch. New work on the run, also after a higher cost limit, ends in **To evaluate**, and the page gives the reason. **Approve** opens a new change request when the earlier one is closed or merged; BRT does not merge it. When the branch has a commit that BRT did not make, the push of an approval is refused, because BRT never pushes with force: take that commit off the branch first, or go on in the change request yourself.

**When BRT does not know how a delivery ended.** The server can stop to wait for a delivery that the runner is still working on, for example when automatic delivery is stopped and the server restarts. The run needs attention, and the change request can exist all the same.

- **The result comes later:** the page says "The runner answered later", with the link. The run does not go on, and BRT merges nothing. **Request changes** or a message starts new work, and a person approves it.
- **The result never comes:** no later delivery of that run is automatic. New work ends in **To evaluate**, with "the result of an earlier delivery of this run is not known". Look on the forge for a change request of the run branch before you approve. BRT does not merge what your approval opens. A runner from before this version cannot give a late result that counts.

**After a stop during the base merge** BRT starts no check by itself. The new base can be in the run branch already, in the run workspace only, and that change is not checked. So **Approve** is refused. Press **Request changes**: the implement session works on your text, then the gates run on the new base alone and on the change, and the review runs again. A text such as "Nothing to change, run the checks again" is enough; it uses one turn of the session. When the gates could not run on the new base alone, they do not run there again: a gate that gave no result there counts as failed when it fails, and **Approve** then needs "Approve anyway". **Discard** ends the run.

The evidence page and the change request list each base merge: the old and the new base commit, the new commit, whether the gates ran on the new base alone, the gate rounds after it, and the last decision. They also say when a person sent the run on after it. The page says when the runner never answered.

To prevent a merge that waits, stop the run, switch the repo off, or press **Stop all**. A merge call that already runs cannot be taken back. The run then says that the change may be merged. When the runner answers later, the page says what became of the merge. The run does not go on, and a discarded run stays discarded. If BRT did merge the change, you can [take it back](#take-a-delivery-back) there.

While a run is being delivered, before it waits for its merge, Stop on the run is refused. Press **Stop all**, or switch the repo or its project off: then the change request opens and nothing is merged. Removing the machine of the run from the repo does the same. **Start again**, switching the repo on again, or adding the machine again does not bring the automatic delivery of that run back: a person decides about its merge. If you request changes or send a message instead, the run works again, and a person approves its new result.

A condition you tighten also counts for a run that waits for its merge. A condition you loosen does not. For conditions the values of now count: a limit that you tighten and then set back before the server looks again changes nothing for the run.

After a refused merge that you approve, the text of the change request on the forge still says that no person approved it: the runner does not write it again.

## Look at what was delivered

An automatic delivery is merged before a person saw it. These places help you to look at it afterwards:

- **Board.** The filter **Delivered automatically** shows only these runs, and **Not looked at yet** only those without a mark. The filter works with the repo, machine and project you chose, and it is in the link of the page, so you can keep or send it. It stands over the delivered runs after the first automatic delivery, and "2 deliveries to look at" next to "need you" opens the same list; **Show the whole board** goes back. A run says "Delivered automatically", and "Not looked at yet" or "Looked at". A run that was stopped while BRT merged its change is there too, under its state, with "Merged by BRT".
- **Run page, station You.** The banner says "No person approved this run", the setting that allowed it, and who changed that setting last. Below it: when the server decided, how long after that the merge came, the merge commit, the size and the limits, what the runner had said about the branch protection and how old that was, and the eight checks. There are no decision buttons: the change is merged. **Start a follow-up run** opens New run with the repo and the ticket filled in; see [ticket-runs.md](ticket-runs.md#follow-up-run).
- **Settings.** "Not looked at yet: N" stands above the section and opens the Board with that filter, over all projects. Under "Conditions, deliveries, machines and log", each repo lists its last 10 automatic deliveries: every change that BRT merged without an approval. An entry says when the run was stopped or is not delivered, when the merge was of an earlier change of the run, and when it went into another branch or was not as expected. A merge command without a clear answer is not in the list: nobody knows whether BRT merged anything. The run itself says "May be merged", and it comes into the list when the runner proves the merge.

![The Board with the filter "Delivered automatically"](../assets/screenshots/automatic-board.png)

![The evidence of an automatic delivery that a person looked at](../assets/screenshots/automatic-evidence.png)

![The last automatic deliveries of a repo in Settings](../assets/screenshots/automatic-settings.png)

**Mark as looked at** records that you looked, when, and an optional note (at most 300 characters). A credential in the note or the name is replaced by `[redacted]` before it is stored, and the page says so. It approves nothing and changes nothing on the forge. A run gets one mark, and nobody can change or remove it. Only a person with the browser login can set it, never a runner or a script with a token. The name is what you typed; nobody checks it.

These words mean different things:

| Words | What the server knows |
|---|---|
| Delivered automatically | BRT merged the change, and no person approved it. |
| Delivered, "BRT did not merge this change" | The change request was merged on the forge: while the run waited for BRT's merge, or after BRT's merge was refused or stopped and a person approved the run. |
| Merge refused, Merge stopped | BRT merged nothing. |
| May be merged | BRT asked for the merge and got no clear answer, and the forge was not read since. Check the forge. Once the forge says that the change request is open, closed or merged, that state shows instead. |
| Merged, not as expected | BRT merged the change request, but the merge commit is not the expected one or could not be read. It is not known whether the change is on the default branch. The run waits for you. |
| Merged into another branch | The base branch of the change request was changed just before BRT merged it. The change is in the branch that the run names, which is not the base branch that the run started from. The same shows when the default branch got a new name. The run waits for you. |
| Earlier change merged | BRT merged an earlier change of this run. What you see now is newer work. |

## Numbers of a trial

One command counts what happened to the runs of one repo and prints it as Markdown. It starts no server, asks no forge and writes to no database.

```bash
node packages/server/src/delivery-numbers-main.ts --db /path/to/orchestrator.sqlite --repo billing --from 2026-12-20 --to 2026-12-27 > numbers.md
```

`--from` and `--to` are days in UTC, and both days are included. Without `--to` the period ends now. A run belongs to the period in which it was **created**; everything that happened to it later counts too, so the numbers can change while runs are still in work. For the cost before the trial, run it again with an earlier period.

| Part | What it counts |
|---|---|
| Runs | Ticket runs on this repo alone. Workspace runs, prompt runs, terminal runs and verify-only runs are left out and counted apart. |
| Decisions | Every stored decision, in shadow mode and with automatic delivery on. A run decided twice has two. |
| Checks | How often each check failed, in decisions and in runs, and how often it was the **only** failed check. A check that the stored decision does not have is "not known", not failed. |
| Decision against the person's choice | One row per decision, with what a person did after it and before the next one. |
| Automatic, and the person did not approve or took it back | The stop rule of a trial in shadow mode: one line per automatic decision after which the first action was a request for changes, a discard, a stop, more work, or an approval of another change. The same when the change request was closed on the forge while the run waited, or merged there at another commit or into another branch, or when BRT stopped before it delivered again because the change request was closed or changed (another commit, another base branch, back to draft, the branch deleted); the file does not say who did it. A change request that was merged on the forge at the delivered commit is no line and has its own count. A later approval does not remove the line. A run is also listed when somebody stopped all automatic deliveries, or switched off its repo, its machine or its project, while the server delivered or merged it: look at that one yourself. A delivery can also end on the way without a line in the log (a restart in shadow mode, stricter limits, another merge method): the report then says only that the server started the delivery. An automatic delivery that a person asked to take back is a line too, also when the revert is not merged or was not made. It still counts as an automatic delivery. A **Change** to an open decision counts as a request for changes. An **Accept** is named as a choice of its own only when the person did nothing else; otherwise what the person did next counts. |
| Reverts | One row per time a person pressed **Revert…**: the result, the reason or the failed step, and the time from the delivery to the request and to the merge of the revert. |
| Merges | The result and the code of each wait for a merge, and the waiting time (median and longest). A change request that was merged on the forge while the run waited has a row of its own. |
| Base merges | How often the server asked to merge a moved base into the run branch, how it ended, and the new decisions after it. |
| Estimated cost | Each run, and the median and range over the runs that ended. |

The output has counts and no percentages: a trial has few runs. It holds run ids, ticket keys, titles and the created time of each run, and no text of a prompt, a report, a change or a person. In a title, `|` and the backtick are replaced, so it stays in its table cell. Read the titles before you publish the output.

**On the live file.** You can run it while the server works, as a user that can read and write the folder of the database. The database and its `-wal` file are not changed; only the lock table in the `-shm` file is used, as every reader does. Do not stop or start the server in the seconds it takes.

**On a copy.** Make the copy with `sqlite3 orchestrator.sqlite "VACUUM INTO 'copy.sqlite'"`, or copy the file while the server is stopped. A plain copy of only the main file, while a server has it open, misses the newest runs and events, and the command cannot see that. Compare the time of the newest event at the top of the output. The command leaves no file beside the copy.

**"Not known"** means that the stored events do not say it. For example, a run can have ended without a stored action of a person. The command cannot know whether you agree with a delivery that the server made without you. A file with a database or protocol version it does not know is refused. Decisions of a newer server are counted as they are stored, and the last part of the output names their version and every type of event the command does not know: use the command of the same BRT version as the server.

**A stop during a merge.** When the answer of the runner came after the stop, the table of merges shows what became of the merge, without a waiting time. The choice stays "stop the run" or the switch-off, and the line of the stop rule stays.

**Reverts.** The result is the one of the run page (see [Take a delivery back](#take-a-delivery-back)). Some things are not in the file, and the output says so:

- why the person asked, and whether the delivery had a defect: look at each line yourself;
- a delivery that somebody reverted by hand on the forge, without the button;
- who merged or closed the change request of a revert on the forge, and the exact time: only when the server learned of it;
- the time of a merge by BRT on the clock of the server: the number uses the clock of the runner;
- what happened on the forge after the server last looked. It looks only while the machine is connected and for 14 days after the request, so check a revert that is shown as open.

## Take a delivery back

On the Evaluate page of an automatic delivery, or of a stopped run whose change BRT had merged, **Take this delivery back** has the button **Revert…**. The confirmation shows the merge commit, the new branch and the title, and says whether BRT or you will merge it. One confirmation is enough.

1. The runner that delivered the run makes a new commit that undoes the merge, pushes it to a new branch and opens a change request. No session takes part. Nothing is rewritten or deleted, and your own checkout is not touched.
2. BRT merges that change request when at least one check of the forge ran and all of them passed. This takes at least a minute.
3. The page, the notification and the webhook say how it ended.

**In an incident:** press **Stop all** first, then **Revert…**. The change request is still made. BRT does not merge it, because a stop stops every merge: merge it on the forge yourself. The same is true with `BRT_AUTO_DELIVERY=off`, in shadow mode, and when the repo or a project of the run is switched off. If you stop while the revert waits, BRT does not merge it later either, also not after **Start again**.

| The page says | What it means |
|---|---|
| Revert in progress, Revert waits for the checks | The delivery is **still on the default branch**. |
| Revert not merged | The change request is open, with the reason. Merge or fix it on the forge. A failed check, a conflict, a moved base branch and 60 minutes without a result end here. So does an error of the runner after it opened the change request, and a change request that was closed without a merge. |
| Revert not made | No change request is known. The reason is there, for example later changes that conflict (also where `.gitattributes` says `merge=union`), or a delivery that was already taken back by hand. Revert by hand, or ask again. |
| Revert not confirmed | BRT asked for the merge and got no clear answer, or the change request was not open any more and the forge did not say why. Look at the forge. |
| Reverted | The revert is merged. The page says whether BRT merged it, a person did, or that this is not known. |

When a revert is not possible, the page says why and shows the merge commit, so that you can revert by hand: the login is off, the machine that delivered it is offline, is not bound to the repo any more, or has a runner that is too old. On GitLab the change request is made, and you merge it. A run whose change BRT did not merge has no such button. A run that works again has it only after it ends or waits for you.

In a workspace run each repo that BRT merged has its own **Revert**, also when only some repos were merged.

The run keeps its state (**Delivered**, or for example **Discarded**), with its evidence. A run gets one revert (a workspace run one per repo), and a revert cannot be reverted here.

## The log

Every change of a switch, a condition, a binding and the stop switch is in the log of its row (newest first, under "Conditions, deliveries, machines and log"): when, who, what, the old and the new value. "Who" is a short id made from the browser login, plus the name the person typed. **Nobody checks that name.** It is what someone typed. A line of the server itself, such as a start with `BRT_AUTO_DELIVERY=off`, has `orchestrator` there.

## When switching on is refused

- **Without login** (`BRT_AUTH=off`): every entry counts as off. Switching on, loosening and starting again are refused. Switching off, tightening, removing a machine and the stop still work.
- **`BRT_AUTO_DELIVERY=off`** on the server: everything is stopped, and only the operator can start it again, by removing the variable and restarting the server. Settings says so. Each start with `off` leaves a line in the log, so a run that was already being delivered needs a person, also when the server is `on` again before the run's machine was connected. Shadow mode leaves no line: to pause, use `off` or **Stop all**, not `shadow`.

## What stays a risk

- Gate results, the change and the sandbox report are the runner's claim. The server cannot check them.
- A repo without branch protection and a required check on the forge has no independent check: the runner's word is the only check before a merge. The change request, the run page and the notification of such a run always say so. Every row that is on shows one of three lines, never folded:
  - **Protected on the forge with a required check**, with the names of the checks. Quiet.
  - **Not protected on the forge with a required check**, with the reason (no required check, checks not enforced, this login can skip them). A permanent warning.
  - **Not known whether the default branch is protected with a required check**, with the reason in words (for example: the branch rules could not be read, because a private repo on a free GitHub plan answers "Upgrade to GitHub Pro"), and the same warning.

  A protected row keeps to one line; **Who said it** next to it shows the machine and the age. On a warning row both stay visible. Every bound machine counts, because each runner has its own forge login: a machine that has not answered yet makes the row "not known", and the row lists each machine with its answer. A "protected" answer older than one day counts as "not known" ("This answer is old: check again."). When the bound machines do not agree, the strictest answer counts. **Check now** reads once a minute at most; the button counts down. The answer is the **runner's claim**: the runner asks the forge with its own forge login, with read requests only. It asks when you open the switch-on confirmation (the dialog shows the answer), when you switch on, and when you press **Check now** on the row. A runner too old to read it gives "not known". GitLab repos are always "not known" for now: the GitLab reader was written from GitLab's docs and is switched off until it is measured on a real GitLab. When the answer is "protected", the runner merges only while the branch is still protected: it reads the protection again right before each merge.
- **There was no long trial on a real repo.** Until now there were 10 ticket runs on one real repo in shadow mode, and 24 sample tickets, where BRT merged 10 without a person. In shadow mode 7 of the 10 runs had open warnings, so they needed a person in any case; the setting itself also stopped 9. No merged change of the sample tickets failed a hidden test, but the numbers are small. Start with one repo that you can repair easily, and in shadow mode.
- "Protected" on GitHub was read once on a real repo with two required checks, in shadow mode. A merge without a person into such a protected repo was not tested.
- A repo without CI is never merged automatically: the forge must report at least one check. The runner cannot see CI that has not started yet, so one fast check can pass before the slow ones begin. Only a required check of the branch protection closes this.
- Every upgraded runner can merge; there is no opt-in per worker.
- A person who confirms a switch-on by mistake. The mark on every page and the stop are there for that.
