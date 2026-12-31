# Suggestions on the pages

A page can show one block with the word **Suggestion**: something the server already knows that can help with the choice in front of you. Fixed rules in code make it from the runs and machines of this server. No model is asked, and it costs no tokens.

These are not the notes of **Memory > Suggestions**, which offers texts from finished runs to keep as memory; see [Keep memory for later runs](memory.md#suggestions-from-runs).

## What you can see

| Page | Suggestion | When | The button |
|---|---|---|---|
| New run | A machine that confines the run is free | The run would start on a machine that does not confine the code (or does not report its sandbox), you did not choose a machine, and another machine that confines it can take the run now. A machine with a failed preflight check for this run is not offered, nor one where a ticket run would not be verified or would stop because the gates of the repo are missing or refused. | Pins the run to that machine. |
| New run | The run has no cost limit | The cost limit is empty, the run is not verify-only, and 5 or more finished runs of the same repo (or workspace) and kind from the last 30 days have a complete cost. Verify-only runs do not count. The text shows the lowest and the highest cost. Costs are estimates. With the [default limit](ticket-runs.md#the-default-limit) the field is not empty, so this shows when the default is off or removed, and for prompt and workspace runs; for those the text says that the run cannot raise a limit. | Sets the limit to 2 times the highest cost, rounded up to a whole dollar. |
| New run | The cost limit stopped many earlier runs | The limit stopped 3 or more of the last 10 finished ticket runs of the same sort (see below), it was raised each time, and the limit in the form is not above the median limit these runs started with. | Sets the limit to the median of the raised limits, rounded up to a whole dollar. |
| New run | A gate fails on the base commit | The same gate failed also on the base commit in 3 or more of the last 5 ticket runs that ran gates, the newest included. | Opens the gates of the newest run in a new tab. |
| New run | Earlier runs of this ticket were discarded | A person discarded 2 or more runs of this ticket after they had started, and the instructions are empty. | Goes to the instructions field. |
| New run | The policy refuses the same tool | The policy refused calls of one tool in 3 or more of the last 5 runs, 10 times or more. | Opens the list of refused calls of the newest such run in a new tab. It does not change the policy, and no suggestion does. |
| Board, Fleet | The slot limit of a machine holds a run | A run has waited in the queue for 5 minutes or more, and the only reason is that a machine is at its [slot limit](add-a-worker.md#slots-labels-and-limits) while its runner offers more slots. | Opens the slot limit of that machine on the Fleet page. |
| Board | The limit of a repo holds a run | A run has waited in the queue for 5 minutes or more, and the only reason is the limit of one repo ("Runs per repo" in Settings) while a machine has a free slot for the run. | Opens the limit of that repo in Settings. |
| Fleet | A machine could not fetch | 2 or more ticket runs stopped on the machine in the last 7 days because the base branch could not be fetched, no preflight has ended there since, and a preflight can start now. A run that was created more than 30 days ago does not count, also when it stopped this week. | Opens the panel of the machine at **Run preflight now**. |
| Fleet | A machine has an older runner | A machine that takes work lacks a function that the runner of another online machine has. What a worker does not do because of its configuration, such as ticket runs or workspace runs, does not count. | Opens the [upgrade guide](upgrading.md#steps). |

A page shows one suggestion at a time, the first of this list that applies. After **Not useful** the next one can show, also from the same rule for another machine, repo, gate or tool. A rule without enough data says nothing.

"Last runs" are finished runs of the same repo (or workspace) and kind that were created in the last 30 days, without verify-only runs. For the rules about earlier runs the page asks the server for a short summary of them. It holds states, amounts, whether the run had a review or was a follow-up run, and names of gates and tools: no output of a gate, no diff, no prompt and no text of an agent.

Not every earlier run says something about the next one:

| Suggestions about | Runs that count |
|---|---|
| Cost and cost limit | Only runs of the same sort: with or without a review ([preset](presets.md) such as "Quick"), and [follow-up runs](ticket-runs.md#follow-up-run) only with follow-up runs. They cost different amounts. |
| A gate on the base commit | Runs with and without a review, but no follow-up runs: these can start from the branch of the earlier run and not from the default branch. A follow-up run does not get this suggestion. |
| Discarded runs, refused calls, failed fetches | All of them. |

The form uses the values the run will really have. A cost limit of the preset counts as the limit of the run, and the button writes in the **Max cost** field, which wins over the preset. When the preset has instructions for the implement session, or the run is a follow-up run, no suggestion asks you for instructions. A run with **Verify only** gets no suggestion about costs, limits, instructions or refused calls, and one about gates only when its gates are on. A follow-up run is never offered a machine whose runner cannot take it.

On the Board and the Fleet page the suggestion is one line at the top of the page. On the Fleet page it is also in the panel of the machine it names. A run that waits for two reasons gives no suggestion, because one change would not start it. A limit is often there on purpose: then press **Not useful**. No suggestion asks you to raise a limit when the run would start on a machine that is not safe for it: one that does not confine, has a problem with its traffic or a failed preflight check for this run, or, for a run that uses gates, has no valid gates for its repo. Gates and checks of other repos do not count. A run that was on a machine before gives no suggestion about a limit either, because it may have to go back to that machine.

## What to do with it

- **The button** fills in a field, or opens the control or the guide. Nothing is saved or started; you still start the run or save the limit.
- **Not useful** hides this suggestion for this repo, workspace or machine, in every browser, until you press **Show again** in Settings.
- **Ignore it.** It blocks nothing. The warnings of the page stay as they are, above it: a suggestion never replaces one.

The Evaluate page never shows a suggestion.

## Switch them off

**Settings > Suggestions** has one switch for all suggestions. **Choose** below it opens one switch per rule and the hidden suggestions. They are on by default and apply to every user of this server. Press **Save settings** after a change.

The same section shows, per rule, how many different suggestions were shown, used, marked as not useful, or went away without an answer. The same suggestion for the same repo or machine counts once. Use the counts to switch off a rule that nobody uses. The server keeps only the rule, the repo, workspace or machine it was about, what happened, and the time: no text of a run and no person. It keeps the newest 500 hidden suggestions and the newest 5,000 other entries; an older hidden suggestion can show again.

If the page cannot read this list from the server, it shows no suggestion, because it cannot know which ones you hid.
