# Projects and presets

Both are sets of values that a person makes in the Settings. How to use them is in [Projects](../guides/projects.md) and [Presets](../guides/presets.md).

## What a project is

A **project** is a named set of repo aliases and workspace names. **It is a view and a limit, never a permission.** Everybody who can log in sees every project.

The word is also used by forges. In code, `Project` is always the set in the Settings, and `ForgeProject` is `owner/repo` on the forge.

| Field | Rule |
|---|---|
| `id` | Made once from the name and four random characters. Never changed and **never used again**, also not after a delete |
| `name`, `colour`, order | Only for display. The order also sets the default project of a shared repo |
| `repos`, `workspaces` | A repo can be in several projects. A name that no machine reports is allowed |
| `slot_limit` | Optional: how many runs of the project may hold a slot |
| `default_preset` | Optional: the [preset](#presets) of new runs |

Projects have a table of their own. An older server that rewrites the settings document cannot drop them, and a save without the field keeps the stored ones.

## The project of a run

Each run has exactly one project, or "Other". One function decides, [`projectOf`](../../packages/protocol/src/projects/projects.ts), and every view, count and limit uses it:

1. the project that is stored on the run, when it still exists,
2. else the first project in the order of the Settings that holds the workspace of the run,
3. else the first one that holds its repo,
4. else "Other".

`Run.project` is stored once, at the start. The form asks when the target is in several projects. A script that names no project gets one only when exactly one fits.

| Change | Runs with a stored project | Runs without |
|---|---|---|
| Rename | Stay | Stay |
| A repo leaves a project | Stay, because they were started there | Follow the members of now |
| A repo joins a project | Stay | Follow at once |
| A project is deleted | Are sorted again by steps 2 to 4 | The same |

So counts and costs are right for the projects of now. They are **no history**.

## Slot limit

The scheduler asks for the project limit first, then the repo limit, then a free machine. Nothing is stored as a counter.

- A workspace run over two projects counts for its one project only. The other project does not see it.
- A lower limit stops no run. New ones wait.
- An action of a person on a waiting run is never blocked.
- **There is no fair share.** A project without a limit can take every free slot, and another project can wait for a long time. The remedy is a limit on the busy project.

## Projects and automatic delivery

Automatic delivery is **experimental and off by default**. A project adds a level to [its rules](automatic-delivery.md#levels). A project that is not switched on means "a person approves". So a project that you make only to group runs also stops automatic delivery of these runs.

| Run | Projects that must be on |
|---|---|
| With a stored project | That one |
| Without one | Every project that holds the repo |
| Workspace run inside its project | That one. If it is not stored, also every other project that holds the workspace or a changed repo |
| Workspace run with a changed repo **outside** its project | Never automatic |
| In no project | None |

- **The switch binds the members** that the person saw. A repo that joins later is not automatic until a person switches the project on again.
- A stored project that was deleted means "a person approves".
- When the list of projects cannot be read, every automatic delivery stops.
- The projects are read again before the delivery and before each merge.

### Changes that make delivery less strict

To remove a member from a project, or to delete a project, can take a control away. When automatic delivery is on for that member, the normal save is refused with 409. The person must use a dialog that asks for the name again. The change goes into the log together with the actor. The check is inside the transaction that writes the projects, so no order of requests goes around it.

**Not covered on purpose:** a person who switches the repo off, removes it and switches it on again. Each of these steps is stricter or asks for its own confirmation.

An older server does not know the project level. While it runs, its decisions are less strict. A member that it removed and added again is not noticed later.

## Projects in the web UI

- One project is in focus. The focus is in the address (`project=<id>`) and is remembered in the browser. A link to a run of another project opens the run and does not change the focus.
- The status line says how many runs need you in other projects. The "Needs you" page lists them all, the oldest first in each project. While you use the list, no row moves.
- Slots are always counted for the whole fleet, because machines are shared.
- Colour is never the only sign. The name of the project stands next to it.
- The webhook carries the project, for one URL that a receiver can route. A project can be muted in one browser. The counts still show it.
- The cost of a project is the sum of the estimates of its runs, by the day on which each run started. **It is not a bill.**

Shared memory stays with a repo or a workspace. A project only filters the page.

## Presets

A **preset** is a named set of values for the stages that exist. It cannot add a stage or change the order.

| Value | Range |
|---|---|
| Review | on or off |
| Fix rounds | 0 to 3 |
| Review rounds | 0 or 1 |
| Cost limit, model, model of the review | as in the form |
| Extra instructions for the implement session and for the review | up to 2,000 characters each |

"Full", "Quick" and "Verify only" are built in. Up to 20 more can be saved, and everybody can change them. Each change is logged.

**Rules:**

- **A preset can never switch the gates off,** raise a limit above the normal one, or approve.
- The run keeps a copy of the values from its start. A later change of the preset changes no run.
- The default preset of a project is only what the form offers first. The server never applies it: a request to the API without a preset is always "Full".
- Extra instructions get a block of their own in the prompt, with a sentence that they cannot change the rules. They never go into the change request.
- A run without a review shows "No review" as an open point at the approval.
- **Never delivered automatically:** a run without a review, a run with extra instructions for the review, and a run whose copy cannot be read. Instructions could steer the reviewer.
