# Choose how much checking a run gets

A **preset** is a named set of values for a ticket run: how often failed gates go back to the session, whether a review runs, a cost limit, models, and extra instructions. Use a lighter one for a small change, or save your own for a kind of work that comes back. Prompt runs have no preset.

A saved preset can also ask you to [approve a plan first](plan-first.md): its box **Approve a plan first** ticks the same box of the New run form, where you have the last word. A request to the API that names the preset and says nothing about `plan` gets the plan step too.

A preset never turns off a gate, the baseline or your evaluation, and it never allows more rounds than a run without a preset.

## Start a run with a preset

In the New run form choose **Ticket**. The **Preset** field is under the instructions, and the line below it says what the choice does.

| Preset | What it does |
|---|---|
| Full | A review, at most 3 fix rounds for failed gates and 1 for blockers of the reviewer. This is a run without a preset. |
| Quick | No review. The gates run as always. **You are the only one who reads the change**, and you must approve it, also when automatic delivery is on. |
| Verify only | The session is read-only and answers with a report. Nothing is changed or delivered. See [Verify only](ticket-runs.md#verify-only). |
| Saved ones | What the person who saved it chose. |

The first value of the field is the default: the one of the run's project, else "Full". It follows the project until you choose something else.

A cost limit or a model that you write in the form wins over the one of the preset, and **Remove limit** starts the run with none. The cost limit of the preset wins over the [default limit](ticket-runs.md#the-default-limit); a preset without one gets the default in the form. The models of a preset are for Claude: a run with another agent does not use them, and the form says so.

The run keeps a copy of the preset. When somebody changes or deletes the preset later, the run does not change. The Board and the header of the run name a preset that is not "Full", and the Evaluate page shows its values and instructions.

## Save your own preset

Open **Settings > Presets** and choose **New preset**, or copy an existing one. Then save the settings.

- **Everybody shares the saved presets.** Each person who can open Settings sees them, and can change and delete them. There are at most 20.
- **0 fix rounds** means that the first failed gate round sends the run to you. **0 review rounds** means that the first blocker of the reviewer does. If you then send the run on with a message, it always waits for you, and the approval asks you to confirm that blocker.
- **Instructions for the implement session** and **for the reviewer** come after the rules of BRT and cannot change them. They are not copied into the pull request, and the session is told not to quote them.
- **With instructions for the reviewer, a person must always approve**, because such a text can make the review less careful.
- **Change log** shows each change with the old and the new values. It does not say who made it; `access-log` on the server says who saved the settings and when ([Give each person a login](users.md#see-who-did-what)).

## Give a project a default

In **Settings > Projects**, open the project and choose its **Default preset**. The New run form starts with it for ticket runs of that project.

- Only the form uses the default. A run started over the API without a `preset` is "Full", so scripts do not change.
- A [follow-up run](ticket-runs.md#follow-up-run) changes code. When the default is "Verify only", its form uses "Full" and says so.
- When you delete a preset that is the default of a project, the question before it says so, and the project goes back to "Full".
- A template that holds a deleted preset does not start a run by itself: the form asks you to pick another preset.

The values, their limits and the change log over the API are in [rest-api.md](../reference/rest-api.md#presets). What a preset cannot do is in [security.md](../reference/security.md#workflow-presets).
