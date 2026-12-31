# Approve a plan first

A ticket run can stop once before any code is written. The agent reads the ticket and the code and writes a short plan. You read it, answer its questions and approve it, or ask for another one. It is off by default.

**Use it** when the task leaves choices open and a wrong choice costs a whole run. **Leave it off** when the ticket already says what to do: a ticket that holds a plan of its own does not need a second one.

## Start

In the new-run form tick **Approve a plan first**, under **Preset**. It works for an issue and for a [typed task](typed-task.md), also for a follow-up run. A prompt run and a verify-only run cannot have it.

Under the box the page can say how long the text of the ticket is and whether it holds a list. It is a count and no advice, and it never ticks the box. When the worker is not sure of a list (Jira wiki marks, indented lines) or the text is too long to count, that part is left out. An older runner does not report it. The worker must be of this version or newer; with an older one the run waits in the queue.

The run now waits for you two times: for the plan, and for the change. It is never delivered automatically.

## Where else the box is

| Place | What it does |
|---|---|
| [Preset](presets.md) | **Approve a plan first** of a saved preset ticks the box of New run. You can clear it for one run. The built-in presets leave it off. |
| Template | Keeps what you did with the box: ticked, cleared, or nothing. With nothing, the preset fills it. |
| [Schedule](schedules.md) | A box of its own, off, also when its preset has a plan step. Plans are written at the planned time and wait for you. |
| [API](../reference/rest-api.md#create-a-run) | `plan` in the request; absent takes the value of the named preset, else off. |
| [MCP](claude-code.md#start-a-run) | `start_run` can ask for a plan. It cannot turn off the plan of a preset, approve it or answer it. |

## A run over several repositories

A [workspace run](workspace-runs.md) gets **one plan for all repositories**. The session that writes it reads every clone and can write in none. The worker must be of this version or newer; with an older one the run waits in the queue. Each path in the plan starts with the alias of its repository, such as `web/index.html`, also when the folder of the clone has another name; a plan with a path that names no repository is asked for once more. On the evaluation page BRT compares the file names repository by repository, so the same name in two repositories is two files; a repository whose change could not be captured is named and not compared.

A workspace run cannot raise its [cost limit](ticket-runs.md#the-cost-limit). When too little is left to go on, stop it and start a new one with a higher limit.

## Read the plan

When the plan is there, the run shows as **Plan to approve** and counts under "need you". Open it with **Read the plan**. The page shows, in this order:

1. The goal, the files with what changes in them, how it is tested and what it will not do.
2. The questions of the agent, each with its suggestion. **Take the suggestion**, or choose **Answer…** and write your own. A question that you leave open takes the suggestion when you approve.

The agent wrote this text and nothing in it was checked. It read the ticket, so it can repeat orders that somebody else wrote there. Characters that are hidden show as their code, and links are plain text. Lists, code and bold words are formatted; **Show as written** gives the text to the letter.

## Decide

| Action | What happens |
|---|---|
| **Approve the plan** or **Approve with …** | The words of the button say what you approve. It is **Approve the plan** when the plan has no questions. The agent writes the code from this plan and your answers. |
| **Correct the plan…** | You say what must be different, and the agent writes a new plan. Your answers to the old one are not sent. |
| **Stop** | The run ends. No code was written. The plan stays readable. This button is at the top of the run page, beside the title, not in the bar with the other two buttons. |

When the agent gives no plan that can be read, you can ask again, go on without a plan, or stop.

You can also decide with the [API](../reference/rest-api.md#decide-a-plan), with the login of a person. API tokens, schedules and MCP tools cannot approve a plan.

## After the build

The reviewer gets the approved plan and the answers. A difference from the plan is a normal finding with its own severity, and the plan is no reason for the reviewer to leave a finding out.

The [evaluation](evaluate-a-run.md) has one more item in step 2, **Plan and change**:

| Part | What it is |
|---|---|
| **BRT compared the file names** | Code, not a model: paths of the plan with no changed file, and changed files that the plan does not name. It reads nothing inside a file. A folder or a pattern such as `src/**/*.ts` covers every changed file under it, and the page says how many. A renamed file has two names, and the plan must name both: the name that the plan leaves out is listed. Names in braces such as `src/{a,b}.ts` are read one by one. A bare file name does not match a file in a folder. An entry that is not a file name is listed as not read. |
| **The agent says** | Where the last report says the change leaves the plan. |
| **The reviewer says** | The findings that the reviewer marked as a difference from the plan. |

Then come the plan and the answers. The item has no green mark and no verdict: **that nobody reports a difference does not prove that there is none.** The mark in the step list only says that you opened the item. The approval of the plan was no approval of the change.

A decision that the agent lists about a question answered in the plan stays open, so that you can check it. The page shows the answer beside it, when the agent names the question. BRT does not check that the agent named the right one, and an agent that names none gives you a normal open decision.

The pull request, or the commit of a kept patch, has one line: "A person approved a plan before the code was written." It holds no text of the plan. The agent is told not to quote the plan in its summary, its commit subject and its open decisions, and the reviewer not in its findings. These texts are copied into the pull request, and no code checks them: read the title and the description before you merge.

After **go on without a plan** the item says so, and nothing of the above applies.

## While it waits

- A waiting run holds no slot and no session. The cost so far is on the page.
- When too little of the cost limit is left to go on, the page asks you to raise it first (not for a workspace run, see above).
- You can decide while the worker is away. The run goes on when it is back.
- The worker removes the workspace of a run after some days without activity (7 by default, `BRT_WORKSPACE_TTL_DAYS`). After that, start the run again.
- The run keeps the text of the ticket as it was read. To use a changed ticket, stop the run and start it again, or write the change as a correction.
- Closing the correction form does not delete what you wrote. **Undo** on an answer keeps it too: **Answer…** brings it back.
- When a new plan takes the place of the one you were reading, the page says so, and you choose **Read plan …** before you can approve.
- What you typed stays in this browser tab through a reload. When the plan was decided or replaced somewhere else, the page says so and still shows your text.
