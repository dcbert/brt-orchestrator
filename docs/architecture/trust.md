# What the server knows and what it believes

The server never sees the code run. It sees what a runner tells it. This page says where the line is. The list of attackers, defences and settings is in the [Security model](../reference/security.md).

## The rule

| The server decides | The runner only reports |
|---|---|
| The state and the stage of a run | What a session did: messages, tools, cost |
| The verdict of a gate round | Exit codes and failing tests of the gates |
| The report and review that count, read by the server from the text of a session | That text |
| Approvals, requests, answers and cost limits of persons | The captured change and its tree |
| Whether a run may be delivered without a person | Commit, push, change request, merge |

Three checks hold this line:

- Each event type has a list of who may write it (`EVENT_WRITERS`, see [Who may write which event](../reference/events.md#who-may-write-which-event)). An event that only the server may write is refused from a runner.
- A runner can only write into runs of its own machine. The server stores the machine of the connection, not the one in the event.
- The decision types count only with the origin `orchestrator`, also when old events are read again.

A refused event is counted, and the history of the run gets one warning, not one for each.

**A malicious runner stays a problem.** It does the work, so nothing on the worker can prove its words. Enrol only machines that you control. The one check that does not depend on the worker is on the forge: branch protection with a required check, which the login of the runner cannot bypass.

## What a lying runner can gain

| Claim | Used for | What a false claim does | What limits it |
|---|---|---|---|
| Tokens and cost | The cost limit | The run works on after its limit | Nothing. The limit is not made against a hostile runner |
| Gate results, "this repo has gates" | The verdict and the automatic decision | Bad code gets a green verdict | A required check on the forge |
| The captured change and its tree | What the person sees, size and protected paths | The page shows another change than the one that is pushed | The diff on the forge. The required check runs on the pushed commit |
| Delivery finished | The state `delivered` | A false delivery or a false failure | It counts only while the server has a delivery open |
| Merge finished | The state after an automatic delivery | A false "merged" or "refused" | It counts only for the last merge command of the run, the bound project and the delivered commit. The server does not ask the forge itself |
| Result of a base merge | The new tree of the run | A tree that is not what git would make | The gates run on the same worker. Only a required check on the forge is independent |
| Text of a session | The report and the findings of the review | A clean review that no session wrote | Nothing |
| State of a change request | The page and notices | A wrong state on the page | No decision reads it |
| Forge project of a repo | The binding check of an automatic delivery | On a bound machine: another repo looks like the bound one | A required check on the forge |
| Protection of a branch | A warning on the page | The warning is missing | Read again before each merge, also by the runner |
| "I run in a sandbox" | The Fleet page and warnings | A worker without a sandbox looks safe | Nothing |
| Labels, repos, capabilities | Which runs it gets | It gets runs of other repos | A person enrols the machine. An automatic delivery needs a machine that a person bound |
| Things it leaves out: a refused tool call, a failed setup step | Warnings | A warning that should stop an automatic delivery is missing | Nothing |

**Without a hostile worker the same table matters less, but it does not vanish.** An agent runs on the worker too. The [sandbox](sandbox.md) keeps its commands away from the runner. Without the sandbox, code of the agent runs as the same Unix user as the runner, and could speak in its name.

## What gates cannot see

Gates are the repo's own tests, and the agent can change them. A gate does not notice a session that deletes a test, weakens a check, or writes a test that always passes. The diff and the review show it, when somebody looks. BRT has a few mechanical guards: a JUnit gate that ran no test, or fewer than half of the tests of the baseline, fails. A gate in which [clearly fewer tests passed](run-pipeline.md#gate-verdict) is named.

**A file that the base commit ignores is in no list.** Example: the repo ignores `.npmrc`, and a session writes one with `script-shell=/bin/true`. Then `npm test` runs nothing and is green, and neither the diff nor a warning shows the file. BRT has no defence for this. What it compares in installed packages is in [Git in the clone](sandbox.md#git-in-the-clone).

## The link of a change request

The runner reports the link after a delivery. The page, the webhook and the notifications show it, so a false link could send a person to a wrong place. The server accepts it only when it is the `https` web address of one change request in the project of the run. That project is, in this order:

1. The project that a person [bound](automatic-delivery.md#binding) to the repo, when a decision of this run recorded the binding.
2. Else what the runner reported first while it prepared the run. A later claim changes nothing.

A link that does not fit is not shown. The delivery itself still counts, and the evaluation says that a link was refused. What stays open:

- Without a binding, the project is the word of the runner.
- A runner of an old version reports no address of the repo. Then only the project path is checked, on any host.
- An SSH address whose host is another one than the web host is refused when BRT cannot know the web host. Bind the repo, or use an `origin` on the web host.

This link is only for reading. The merge step never takes its target from it.

## Text of an agent

Everything that a session writes is untrusted: reports, findings, commit subjects, file names. The rules:

- **Text can stop an automatic delivery. It can never allow one.** The decision reads typed facts, not the meaning of a text.
- The page shows it as plain text and marks control characters.
- In a change request it stands in code fences.
- The server reads the JSON block of a report. A block that is not valid is recorded as a problem, never repaired.
- Texts of BRT's own prompts do not tell the agent what a list is used for, so it has no reason to hide an entry.

Other text that comes from outside is data in the same way: ticket titles and bodies, errors of the forge, output of a git hook on the remote, and names in terminal sessions.
