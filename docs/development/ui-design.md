# Design of the web UI

The rules every page of the web UI follows. The controls come from shadcn/ui (see [contributing.md](contributing.md#web-ui-components-shadcnui)); the shared page parts are in `packages/web/src/components/app/`. Open `/dev/ui-lab.html` in the Vite dev server to see all of them in both themes (see [web-ui-dev.md](web-ui-dev.md)). `packages/web/src/design-rules.test.ts` and `components/ui/theme.test.ts` check what a test can check; this page has the rest.

## Sections, dialogs and waiting runs

- **Settings shows one section at a time.** The list beside it is the navigation: each section has its address (`#/settings?section=<key>`), the open one has `aria-current="page"`, Back goes to the one before. All sections stay mounted and hidden, so a change that is not saved and a typed value are kept; the save bar lists the changes on every section.
- **A dialog keeps its buttons in view.** `Dialog` has a `footer`; a form that owns its buttons puts `DIALOG_ACTIONS` on their row. While the body has more below, the header says "More below".
- **A waiting run gets one sentence and one action** (`fleet/queue-action.ts`): change the limit that holds it, resume the machine that drains, or see what runs there. The link opens the place itself: the field of the limit, the button **Resume** in the panel of the machine, or the Fleet page with only the machines that have the repo (`#/fleet?with_repo=<repo>`, `with_workspace`, `resume`, `slot_limit`). How the scheduler works is behind "How the queue works". More runs than slots is said as "over the limit", never as more slots used than there are.

## What a page shows first

A person opens a page to answer one question: what needs me now, and what can I do next. The one human step of this product is the evaluation of a run, so the facts that decide an evaluation have the first place.

1. **Visible by default:** the state, what needs a person, the next action, and the numbers that answer the question of the page (how many need you, how full the fleet is).
2. **One step away:** setup and history: ids, versions, labels, sandbox layers, preflight checks that passed, cost details, the full list of anything long. One step is one click or one key: a detail panel, a "Show N more" button, a tab, a popover.
3. **Never hover only.** A fact that is not on screen is reachable by keyboard and touch. A tooltip (`ui/shared/Hint.tsx`) may repeat or explain a fact; it is never the only place of a fact a person needs.
4. **A fact needed for the evaluation is at most one step away** from the run view. Nothing about a run is removed from the UI without a reason in the inventory.
5. **Problems are summarised where the item is listed, and explained where it is opened.** A list row says "Preflight: 1 failed"; the detail panel says which check and why.
6. **Fewer words on screen, the same words in the product.** Use the vocabulary of [architecture.md](../architecture.md): run, stage, gate, slot, machine, evidence.

## Warnings before a decision

The page of a decision does not list every safety warning in full on its first view: a long list hides the point that matters.

- **A problem stays visible by name.** A failed or missing gate, a blocker, a major finding, content that the page cannot show, a refused push, gates that ran without the gate sandbox, a gate round that did not report its sandbox, gates that reached the worker's network because the proxy was not available (nobody chose that), and every other point to check has its own item with its own name. It is never folded into a count. The item says what the problem means and what a person can do, not its title again.
- **"Seen" is no approval.** It makes the mark of a problem calm and moves on. It stays in this browser tab, for this change, this report and this round of the checks, and is never sent. The question before an approval names every problem, seen or not. Step 3 puts what is seen under its own heading ("2 problems, all seen"); "Still open" is only for what is not settled.
- **One count.** What is open is counted in one place (`openItems` in `ui/evaluate/warnings.tsx`): problems, questions, texts that were not sent, remarks. The step, step 3, the bar and the dialog show that count and never one of their own.
- **A small remark is a count.** Sandbox settings that an operator chose (opened paths, host network, shared cache), files changed while the gates ran, and minor findings and notes show as "2 remarks". One step opens them in full.
- **A refused action is named in its own words.** Calls that the policy refused are not problems and not remarks: the line under the steps says "2 refused actions".
- **Nothing is called fine without proof.** The words "No problem found" need gates that ended and passed for this change and a review of it, on a run that no longer works. Else the page says what is missing or still running. While new evidence loads, the page says so in every step and states no result.
- **The approval still names everything.** The question before an approval lists every open item, the remarks too, and every answer that was not sent.
- A warning kind that the page does not know as a remark is a problem.

## The path of the Evaluate view

A person is led through a decision: first what needs an answer, then what to read, then the decision. The steps stand beside one item; only the step of the open item is unfolded. One main button, **Next: name**, always goes forward: through the questions, the problems and the files to the decision, also past a question without an answer, which stays marked and is named again in step 3. **Go to the decision** is always there: the path never locks. **Approve**, **Request changes** and **Discard** are only in the last step. The text of a change request opens inside the bar when the page has the room for it under a readable part of the evidence, else in a dialog. The place is chosen when the form opens and does not change while it is open. An open decision is accepted at once; a change waits until it is sent with the others. What a person typed is never dropped without a question: an approval and a discard name it. Up to 820 px the list shows alone, an item opens over it, and **Back to the list** returns. A new item takes the focus on its title. A short text of the agent stands above its full text and never replaces it. The headline says that the agent wrote it. An action of the person that gives the run back to the agent takes the page to the station where the work happens (`ui/run/follow-work.ts`); the address then names no view. After an approval or a discard the page stays: the same place shows what happens now, the change request with its state, a failure with its action, and one main button, **Next run that needs you (N)**. Nothing above it moves, and the focus goes to the new title. An answer and **Next** count only after the item was on screen for half a second, so a double click answers or skips nothing twice. A place in the path is kept only for the round, change and report it was chosen on. What a request sent leaves the draft; what was typed or edited after the send stays. File names, branches, commit titles, gate names and texts of the agent are isolated from the words around them, and characters that are hidden or turn the direction show as their code.

## The language in one page

The product is a line: a run goes from station to station, and the last station is a person. The logo, the state marks and the loading sign are the same squares.

1. **A normal state is quiet.** No colour, no mark, no box: only its word. "Online", "Queued" and "Check passed" look like text.
2. **Four meanings have a colour**, and nothing else has one: it works, it needs you, it failed, it is approved or merged.
3. **Colour is never alone.** Each meaning has a mark with its own shape and a word next to it.
4. **Structure is space and lines.** A group is a title, some space and a line between rows. A frame is for something that lies on the page (a dialog, a field), for a table and a log that scroll in their own box, and for a result a person looks for in a long page (`Panel`). Never a box in a box. The one item that a person decides on in Evaluate is a white sheet on `bg-floor`; it counts as the page.
5. **Text says it once.** No sentence that repeats the title, no label that repeats the value.

### What we do not use

Each of these makes a page look like every generated page, and none of them says anything:

| Not this | But this |
|---|---|
| A row of tiles with a big number and a small label | One sentence or a list with the numbers in it |
| A coloured stripe at the left side of a card or a warning | The mark of the meaning before the first word |
| A pill for every state | The word; the mark only for the four meanings |
| A pale fill or border in the colour of a meaning | `bg-surface` with `border-line-strong`, and the mark |
| An icon in a tinted square before a title | The title |
| A gradient, a glow, blur behind a bar | A plain surface (one listed exception: the stage light, see Motion) |
| Small capitals with wide letters | `text-body` with weight 600 |
| A card in a card in a column with a fill | One list |
| Yellow, green or cobalt because the place looked empty | Ink and space |

## Name and logo

- Name in texts a person reads: **BRT Orchestrator**, short **BRT**. Commands, packages, variables, paths, events and API fields stay `brt`.
- `Logo` (symbol and lettering) and `LogoSymbol` in `components/app/logo.tsx`. The colours are the tokens `--color-logo-first`, `--color-logo-second` and `--color-logo-last`, so the logo follows the theme. Keep the height of one station free around it. Do not write the name next to the symbol in another font.
- `public/favicon.svg` is the symbol on a cobalt tile, so it reads on a light and on a dark tab bar.
- Title of the tab: `BRT Orchestrator`, and `(3) BRT Orchestrator` when three runs need a person.

The files for use outside the web UI are in `docs/assets`, made by `scripts/brand/brand.py`:

| File | Use | Smallest height |
|---|---|---|
| `logo.svg`, `logo-dark.svg` | The usual logo, on a light or a dark ground | 24 px |
| `logo-stacked.svg`, `logo-stacked-dark.svg` | A narrow or nearly square place | 32 px |
| `symbol-black.svg`, `symbol-white.svg` | One colour: print, engraving, a busy ground | 24 px |
| `app-icon.svg` | The icon of an app or an account | 32 px; below that the favicon |
| `packages/web/public/favicon.svg` | The simpler drawing, for every place under 32 px | 16 px |

Clear space: keep the height of one station (a quarter of the height of the symbol) free on every side. The app icon and the favicon already have it inside their tile.

## Themes

Light and dark ("Night") have the same quality; a page is checked in both. `<html class="dark">` switches every colour token.

- The page follows the system. **Settings, Theme** offers *Follow the system*, *Light* and *Dark*. The choice is kept in this browser (`brt.theme` in `localStorage`; no entry means the system) and other tabs follow it (`src/theme.ts`).
- `public/theme.js` sets the class before the first paint, so the page does not flash in the other theme. It is a blocking file in `<head>` and not an inline script: a content security policy with `script-src 'self'` allows it. The server sends no such header today.
- The two 3D scenes carry the class `dark` themselves: their light and glow need a dark ground in both themes. Everything around them follows the theme.
- Write a colour by its token and never with a `dark:` class: a token has its value for both themes.

## Layout

| Part | Rule |
|---|---|
| Top bar (`ui/shell/TopBar.tsx`) | On `bg-floor`, on every page. From the left: the logo (link to the start page), the project switcher when Settings has projects, the pages Board, Scene, Fleet, Memory and Settings, the connection state when it is not live, **Runs**, **New run**, the account menu when a login is required. The open page is bold and has `aria-current`. |
| Counts | The person mark and a number after "Board" (runs of the project in focus that wait for a person) and after "Fleet" (machines that need a look). Absent at zero. For a screen reader the link also says how many machines are online. |
| Narrower | The page links keep their words at every width. Below 1280 px (1024 px without projects) they take a second row. Below 768 px with projects the lettering of the logo goes and the symbol stays. Nothing moves into a hidden menu. The connection state stands at the end of the row with the links and takes a row of its own on a phone, so it pushes nothing away. |
| Automatic delivery (`ui/auto-delivery/Mark.tsx`) | A strip under the top bar, on every page and at every width, only while the server acts (`BRT_AUTO_DELIVERY=on`) and something is switched on, while everything is stopped, after a failed stop, and while the state is not known (`inShell` in `auto-delivery/model.ts`): what is on (link to Settings), the mode, and **Stop all**: one click, no question. A stop that failed stays with **Try the stop again** until it works or the person dismisses it. The runs panel shows the mark in every state while something is on or stopped, as one sentence, because it covers a phone screen. |
| Runs panel (`ui/shell/RunsPanel.tsx`) | **Runs** opens it on the right over the page. At its head what the whole system does now (`ui/shell/StatusLine.tsx`), then the filter and the list of every run with its line. A link inside closes it and moves the focus to the page; Escape gives the focus back to **Runs**; a filter leaves it open. |
| Project switcher | Only with projects in Settings. A quiet button after the logo with the project mark and name. It opens a `dropdown-menu`: "Needs you everywhere" with its count (it opens the Needs you list), then radio items "All projects", each project with its "needs you" count, and "Other" when it has runs, then one item "Mute notifications…". The item only opens; it never mutes. It opens the shared `Dialog`: a title, one line on what a mute does, a line with a link to Settings when browser notifications are off in this browser, one `Checkbox` with a `Label` per project, an error `Notice` when the browser's storage is blocked, and **Done**. Closing it returns the focus to the switcher. A mute is per browser (`localStorage`); a muted project's item has a `BellOffIcon` and the screen-reader text "notifications muted". The run list, its count and the Board count then count the focused project; the document title counts every run that needs the person, as the notifications. From 768 px "+2 elsewhere" stands next to the switcher when runs of other projects need the person; below that the runs panel and the switcher say it. With a project in focus a queue position reads "#6 overall" (the whole queue). A focus that names no project shows one `role="status"` line above the page with **Dismiss**. Blocks: `ProjectSwitcher`, `ProjectMark`, `ProjectName`, `RunProject` in `ui/shell/ProjectSwitcher.tsx`; counts from `focusScope` (`projects/focus.ts`). |
| What the system does (`ui/shell/StatusLine.tsx`, words from `status/line.ts`) | In this order: runs working (a session in a terminal is counted apart: "10 runs working, 1 in a terminal"), runs that need you (a link to the run when it is one), queued runs, slots in use, and the sum of the cost estimates of the working runs ("~$1.40 est. in working runs", "at least" when a usage is incomplete). "Slots in use" has one meaning here and on the Fleet page (`fleetSlots`): the slots of the online, enabled machines and the runs that hold one; with one such machine it says "atlas at 2 of 3 slots"; a draining machine adds ", 1 draining". A load above the limit is said in words: "lynx over its limit: 2 working, limit 1", or "Over the slot limit: 12 working, limit 10". Counts and cost use the separators of `format.ts`. A part with a zero count is left out. Nothing works, needs you or is queued: "Nothing is running" and "2 machines online, 5 slots free". No machine: "No machine yet"; none online: "No machine online"; none online and enabled: "No machine takes work". It wraps and drops nothing. With a project in focus, working, need you, queued and the cost count that project, and "2 need you in other projects" follows; slots stay of the whole fleet. It is a region named "System status" and not a live region. It never shows a warning of a run or a machine. |
| Run view | Below the header each station uses the window for what it holds, at the left edge of the header: a table up to `max-w-[100rem]`, two columns where there are two things to read (task and setup, findings and what became of the earlier ones, stations and tools). Text that a person reads stays at `max-w-prose`, about 70 to 80 characters. The result stands first, in `text-lead`. |
| Page | `Page` > `PageHeader` > `PageBody`. Content is at most `max-w-6xl` (72rem) wide and centred, with `px-6` (`px-4` below 640 px). Full-bleed pages (Board, Scene, run view) keep their own layout but start with a header of the same style. |
| Below 768 px | A page does not scroll sideways because of a row of controls: the stations of a run share the width at every size, and the words that have no room there stand next to the state. A wide table, diff or log scrolls inside its own box. The Board puts the runs that need a person first, then the line, then the delivered runs. |
| Skip link | "Skip to the page" is the first Tab stop and moves the focus to `<main>`. |

### Wide windows

These rules are for the views of a run, under its header. They begin at 1680 px (`useWide` in `ui/shared/wide.ts`, and `min-[1680px]:` in classes): a full HD window, or a 4K screen at 200 % or less. Under that width nothing changes.

- **The room holds what a person would else open or scroll to**, beside the text that it belongs to. Longer lines and empty columns are no use of it: a text keeps its reading width.
- **Only real data makes a connection.** A choice of the agent stands beside a changed file only when its text names that file (`namedFiles`): by the whole path, or by a file name that only one changed file has. Else the panel says that no file is named and lists all of them.
- **A detail opens at the side, not in the text**, so nothing moves where a person reads. The pressed line stays marked and keeps the focus; `aria-expanded` and `aria-controls` name the panel. **Close** goes back to the overview and to the line, and so does Escape inside the panel. The panel comes after the text in the DOM.
- **The panel scrolls by itself** and stays in the window (`sticky`, a height in `cqh`). It is an `aside` with a name.
- **The content stands at the left**, under the left edge of the header. A view has a largest width, about 170rem; only code (the Build view, one file, all files) takes the whole window.
- **From 3600 px the text is one step larger** (`.brt-content` in `styles.css`): 16 px for controls and small text, 18 px for reading. A 4K screen of 32 inch at 100 % has pixels of about 0.18 mm, so 14 px is small there. Only the variables of the scale change, and only under the header of a run.

| View | From 1680 px |
|---|---|
| Prepare | The setup, and what the setup commands and the checks of the base commit wrote, beside the ticket. The task stands open beside a plan. |
| Build | Chapters, text, and a panel (`BuildSide`) that follows the chapter: what came of a build, the output of each gate, minor findings, calls that failed, the changed files with their lines. It shows the chosen line instead: its input, diff and output. |
| Check | The table, and beside it the details of one gate. From 2400 px the output on the base commit stands beside that of the round. The gate that opens by itself gives way only to the first gate that failed. A gate that the person opened stays. |
| Review | Each finding beside its lines of the change, 12 before and after; the blockers of earlier reviews in their own column. |
| You | The item, and beside it what belongs to it (`ItemSide`): code, the report, the task, the failed output, the findings on a file. A diff is side by side until the person chooses; a new or deleted file stays in one column. |
| Stats | Tokens by kind and tools per station are open. |

A page is checked at 1440, 820 and 390 px, light and dark. A view of a run is also checked at 1920, 2560 and 3840 px. `packages/web/dev/overflow-check.ts` opens every view of every run in a narrow window and names what is wider or squeezed (see [web-ui-dev.md](web-ui-dev.md#check-for-content-wider-than-a-phone)).

## Type

Two fonts, bundled with the app (no request to a font server): **Figtree** (`@fontsource-variable/figtree`) for text and **Red Hat Mono** (`@fontsource-variable/red-hat-mono`) for code and ids. Both are under the SIL Open Font License 1.1; the licence texts ship with the built app in `packages/web/public/licenses/`. The browser downloads only the latin files it needs (19 KB and 22 KB).

Six sizes, set in `@theme` of `src/styles.css`. Do not use other sizes on a page.

| Token | Size / line | Use |
|---|---|---|
| `text-count` | 12 / 16 px | Only times and counts: "4m ago", "#3", "7". Never a sentence, a label or a value. |
| `text-body` | 14 / 20 px | All running text, labels, values, rows, buttons. |
| `text-read` | 16 / 26 px | Text of several sentences that an agent, a ticket or a person wrote, where reading it is the reason to be on the page: the messages of the agent, the task, a serious finding, the item to decide on. Never a label, a row or a control. |
| `text-title` | 16 / 22 px | The title of a section, a dialog, a station. |
| `text-lead` | 20 / 26 px | The title of a panel, the sentence a page is about. |
| `text-page` | 28 / 34 px | The page title. Once per page; the Board has two, one for its line and one for the person. |

`text-read` is the newest. With 14 px for everything, a finding that stops a delivery and a line of bookkeeping looked the same, and the pages of a run looked flat.

Weights: 400 for text, 500 and 600 for labels, links, buttons and the first line of a row, 700 and 800 for titles. The titles `h1` to `h4` are ink without a class. A repo, a branch, a path, a command, an id: `font-mono`.

## Spacing and corners

A 4 px grid with six steps: `1` (4 px), `2` (8), `3` (12), `4` (16), `6` (24), `8` (32).

| Between | Step |
|---|---|
| Sections of a page | `space-y-8` |
| Title and content of a section | `space-y-3` |
| Columns of a list row | `gap-4` |
| Mark or icon and its text | `gap-1.5` (inside a row), `gap-2` (in a button) |
| Page padding | `px-6`; the page header `pt-6 pb-4` |

Three corners, by the size of the thing: `rounded-sm` (4 px) for a mark, a chip and a row inside a control, `rounded-md` (8 px) for a control, `rounded-lg` (12 px) for a dialog, a panel and a group. A page, a list and a list row have none. Round is only the mark of a project (so nobody takes it for the square of a state), a switch and a scrollbar.

One shadow, `shadow-pop`, for what lies over the page: menu, popover, dialog, panel. Nothing on the page has a shadow.

## Density

| Level | Where | Row | Controls |
|---|---|---|---|
| Comfortable | Page lists, detail panel | `py-3`, about 56 to 72 px | `h-9` buttons and fields (forms, page header) |
| Compact | Runs panel, tables, menus, filter popovers | `py-2` to `py-2.5` | `h-8` buttons and fields, `icon-sm` (32 px) or `icon-xs` (24 px) icon buttons |

A hit area is never smaller than 24 px.

## Colour

All colours are tokens in `src/styles.css`: `@theme static` holds the light values and all names, `.dark` the values of Night. Do not write a colour value in a page.

| Use | Token | Rule |
|---|---|---|
| Ground | `bg-floor`, `bg-canvas` | `floor` lies around the page (top bar, login), `canvas` is the page. |
| Surfaces | `bg-surface`, `bg-raised`, `bg-hover`, `bg-pop` | A group, a selected row, a row under the pointer, a thing over the page. |
| Lines | `border-line`, `border-line-strong`, `border-control` | Between rows; around a group that matters; around a field or an outline button (3:1). |
| Text | `text-ink`, `text-fg`, `text-muted` | `ink` for titles and the name of a thing, `fg` for text, `muted` for the second line. There is no third grey. |
| The main action | `bg-primary` (`Button` default) | Ink, one per view: Enrol a machine, Approve and deliver. **New run** in the top bar is an outline, so a page keeps its own main action. |
| Links | the `link` utility | Ink and always underlined, so the colour is not the only sign. |
| Project marks | `bg-project-<colour>` (8 tokens, `PROJECT_COLOURS` of the protocol) | A small dot next to the project name, never alone and never a state. |
| Destructive actions | `Button variant="destructive"` or the `destructive` menu item | Only in a confirmation, a menu, or the Stop of a run. An outline that fills under the pointer. |

### The four meanings

| Meaning | Mark | Word | Only when |
|---|---|---|---|
| `works` | cobalt square | `text-works` | A machine or an agent works on it now. |
| `need` | yellow square with a person | `text-need` | It waits for a person, or a person must look before a decision. Never for "attention, new", a tip, a number or a view of the past. |
| `failed` | red square with a cross | `text-failed` | It ended without its result, or something refused it. |
| `approved` | green square with a tick, or with two lines that become one (mark `merged`) | `text-approved` | The tick: a person approved it. The two lines: it is merged, and nobody approved it in BRT. A passed check is not green: it is normal. |

**One yellow mark per group.** A heading, a step or a panel says once that it needs a person; its rows have an open square until they are settled, and a red one for a failure. A remark, a refused action and a gate that is broken on the base commit too are not yellow. In the question before an approval only the problems have a mark. **The past has no mark:** in a transcript only the last event may have one, while the run works or waits; what a mark said before is in the words of the line. On a run that ended nothing waits for a person, so its warnings are plain text (`SettledMarks` in `components/app/mark.tsx`). Two things still ask for one there: a change request that needs a look (also the one of a revert), and an automatic delivery that nobody looked at.

`need` and `approved` have a darker value for words on a light page than for their mark. A page takes them from `StatusBadge`, `StatusMark` or `Mark` and does not choose a colour. `design-rules.test.ts` has the list of the files that may use green, and refuses a pale fill or border of a meaning.

### Contrast

The lowest value over floor, canvas, surface, raised, hover and pop, computed from the tokens. `theme.test.ts` checks every pair in both themes.

| Text or line | Light | Night | Needs |
|---|---|---|---|
| `ink` | 11.74 | 11.82 | 4.5 |
| `fg` | 12.55 | 9.80 | 4.5 |
| `muted` | 5.24 | 5.69 | 4.5 |
| `text-works` | 7.17 | 5.30 | 4.5 |
| `text-need` | 6.06 | 7.34 | 4.5 |
| `text-failed` | 5.57 | 5.91 | 4.5 |
| `text-approved` | 5.67 | 6.76 | 4.5 |
| `control`, `idle` (lines of controls and open stations) | 3.46 | 3.88 | 3 |
| Marks of projects | 3.43 | 4.52 | 3 |
| Square of `need` / of `approved` | 1.40 / 2.07 | 7.34 / 6.31 | the glyph on it carries the shape: 8.37 / 6.39 light, 11.52 / 8.72 Night |
| `past` (a station that is done) | 1.49 | 1.56 | a normal state: its word or its place in the line says it |

Text of every size in this app is small text and needs 4.5:1. Opacity never dims a text; take `muted`. A control that is off may fade.

## The line

`line/model.ts` turns a run into stations: **Prepare, Build, Check, Review, You**. A prompt run has no Check and no Review, a preset without a review leaves Review out, a terminal session has no line. A repo without gates keeps Check, which then says so. These names are the words for the parts of a run everywhere on screen (`STATION_LABEL`, `stationName`, `STAGE_LABEL`): the runs panel, the lists, the transcript, the stats and the notifications. "Gate" is the word for a single check, inside the view of Check and in the text of a warning. A reason that the server wrote is shown as it is. The last station is called **Merged** when nobody approved the change here, and **Deliver** while the change is merged without a person.

| State | Looks like | Means |
|---|---|---|
| `past` | pale square, tick when large | the run went past it; "done" only where the events say so |
| `works` | cobalt | busy now |
| `need` | yellow with a person | waits for a person |
| `failed` | red with a cross | the run ended here, or went on without this result: gates that failed, a baseline that failed, no valid report |
| `approved` | green with a tick | a person approved it |
| `merged` | green with two lines that become one | merged automatically, or by a person on the forge |
| `hold` | pale with a pause | the run stopped here; a person decides at the last station |
| `back` | pale with an arrow back | done before, and a fix round went back to Build |
| `none` | open square, with words | the run went past it and there is no result: no gates, no review |
| `todo` | open square | not reached |

- **A line never says more than is known.** A failed check stays failed in every later state, also after "Approve anyway". A row of a list has no events, so it says "reached", "did not fail" and "not passed", where the run page (`seenStations` in `line/facts.ts`) says "done", "passed" and "no gates". A delivered run where nobody is known to have approved says "delivered", without a green mark. On a phone, the stations that failed or have no result stand in words under the line.

- `Line` is the small one in a row of a list (8 px squares, the current one 14 px). It is one thing for a screen reader: "Build: working". With `label={false}` the row says the state in words itself.
- `BigLine` shows all stations with a name and a note each: the first start of the Board, and what a run does.
- The line of the Board (`ui/board/Lanes.tsx`) carries every working run. The axis has the number of runs at each station. Up to three runs at a station have a line each; more of them share one line, and each has one row of text next to its mark. A fifth station, **Deliver**, is there while runs are on their way out. The number over the line is the sum of the stations; a session in a terminal is counted apart.
- The line of a run (`ui/run/RunLine.tsx`) is also its navigation: a station is the tab of the view with what happened there, and its result and time stand under its name (`line/facts.ts`). A view of the whole run (Denials, Stats, Graph, Scene) is not a station: the four are one group of outline buttons at the right of the facts, each with an icon, a word and a tooltip that says what it shows. All of them open in this page, so none has a sign for another page. The open one is filled, and a link leads back to the station that the person left. Denials has its number only when there is one. In the small header they are not there: **Show the stations** brings them back. On the station You, and after a person scrolled a view down, the header is small (`ui/run/useHeaderSize.ts`): the title, the marks, the state and **Stop** in one row, on a phone in two, where Stop shows only while the run works, is delivered or merges. The marks are the same links. Why a run needs a person, why it failed, and that no person approved it stay under it as one line, which can be cut. At the top of the view, or with one press, the whole line is back. The size changes only by an act of the person, and the text that they read stays where it is. On a phone a transcript that opens at its end starts with the small header.
- The loop from Check back to Build is there only after a fix round.
- `LineLoading` is the sign that a page or a connection loads: the stations fill one after the other. For a list that loads, `ListSkeleton` keeps the shape of the rows.

## Words

- A prompt run that a person ends is called **Ended**, not "Discarded", because it had nothing to deliver (`stateLabel` in `ui/shared/state.tsx`). Its state on the server is `discarded`, as for a ticket run.
- The mark says the meaning, the sentence stays in the colour of text. One mark per line: not a triangle next to the person mark.
- A reason of the server starts with a small letter, because it stands inside a sentence. Where it stands alone, `sentence()` of `format.ts` gives it a capital letter.
- Facts in a line are separated by space or a comma, not by a dot in the middle.
- A row of figures is one sentence ("3 turns in 36s, with 10 tool calls: 1 failed, 2 denied."), not a row of tiles.

## Numbers, ids and time

| Kind | How |
|---|---|
| Ids, hashes, branches, paths, commands, repo names | `font-mono`. Hashes show 7 characters. A run id shows only in the run header and the detail of a run. |
| Ticket labels | `ticketLabel()`: `#12`, `SOL-214`, never `GH-12` for a GitHub issue. |
| Counts | `tabular-nums`, with the noun: "3 of 11", "2 machines", "1 queued run". |
| Durations | `12m 41s`, `3h 2m`; `relativeTime()` for "5m ago". The exact time is one step away. |
| Cost | "~$0.60" with the word "estimate" near it once per view; "at least" when the usage is incomplete. |
| A value that is not known | Hide the label and value, or say "not known yet". Never "–", "0ms", "Base @" or an empty pair. |

## Health of a machine

`fleet/health.ts` turns the last report of a machine into markers. Two kinds:

| Kind | Markers | In the Fleet row |
|---|---|---|
| Safety: something can let unverified or unconfined code through | Gates refused, Preflight: N failed, Not confined, Sandbox not reported, No gates | Always named, each with a mark and a word, danger first. Never folded. |
| Note: something keeps work from running here | No repo, Preflight warnings, queued runs only this machine can take | Every one is named under the safety markers, in quiet text. |

Stale data is not an alarm. Only a machine that is **online and enabled** is judged:

- Only such a machine counts in "Need a look" and in the count after "Fleet" in the top bar.
- A machine that is offline or disabled shows "Last report:" and its markers in a calm grey, with the state badge ("Offline", "Disabled") and "last seen …" next to the name. It counts in no alarm.
- An offline machine is named apart, in the sentence under the title ("forge is offline.").
- A runner that reports no sandbox (an older runner sends no field) is treated as not confined (`confines()` in `fleet/sandbox.ts`). The row shows "Sandbox not reported" with the mark of "needs you", the same as "Not confined", and the panel shows the full warning "Nothing confines the code that runs here…". Offline or disabled, it shows the same words in grey under "Last report:".
- A machine that never connected shows "Waits for the runner to connect" and no marker.

The Fleet page says the numbers in words, not in tiles: the heading is "N of M slots in use", the line under it counts the machines online and names those that need a look or are offline. A machine is one row: its name, state, slots and labels, then one card per slot with the run that holds it and its small line (free slots are dashed places), then the problems. Below a list width of 48rem (`@3xl`, a container query) the parts stack in the same order; the order in the DOM does not change. The runs that wait for a slot stand in their own column with the reason of each, and above the machines in a narrow window.

## The transcript

`transcript/chapters.ts` cuts the events into chapters, one per station and round, and one **You** for what people did between two stations. The head of a chapter says the station, its result in words, its time and its cost, and stays at the top while its chapter is read. From 1100 px a list of the chapters stands at the left; it marks where the reader is and leads to each. A prompt run has one chapter and no list.

Weight says what matters: the words of the agent have the reading size, a report and a review are a `Panel` with their result as title, tool calls are one quiet group. What BRT itself sent to a session is one line that opens. A report is shown once, and the JSON it came from is behind **Show the raw JSON**. It is taken out of the message only when it is the text that the runner read; if not, it stays in the message.

## Text that somebody wrote

`Markdown` and `MarkdownLine` (`ui/shared/Markdown.tsx`) show every text of an agent, a ticket or a person. The parser is our own (`src/markdown/parse.ts`), because nothing may get lost: a library drops comments, reference definitions, titles and surplus cells, and the common ones fail or slow down on hostile nesting.

- HTML is never an element. It stays on the page as text, also a comment that a forge hides.
- A link opens only `http` and `https`, without a user name in it. Its label is text, and the whole address stands after it as the link, in mono and muted, so it does not look like a control. Anything else stays as it is written.
- A picture is not loaded: its description and address are text.
- Hidden and turning characters show as their code (`visible`).
- A text over 256 KB, over 20,000 parts or over 8 levels goes on as plain text. It is never cut.
- After each text the reader compares every letter, digit and sign that is no Markdown with the source (`sameWords`). When one is missing, the whole text shows as it is written. A test does the same with 20,000 random texts.
- **A backslash stays when in doubt**, because a changed path, pattern or command is worse than a backslash too many. It goes only where nothing but Markdown writes it: at the start of a line before `#`, `>`, `-`, `+` or `*` and a space, in `1\. ` there, and before `|` in a table. The sign after a backslash that stays is still text.
- Long code (over 24 lines) and a text of over 250 parts fold and say how much is left. Nothing folds where a person decides or judges (inside `AsWritten`, or with `whole`), and a block of code without an end never folds. JSON gets one entry per line and changes in nothing else.
- `AsWritten` stands around a text that a person decides on. When the formatted text differs from what is written, also in spaces or line breaks, it offers **Show as written**. `lines` are the texts that stand in one line. The transcript has one switch for all its texts, beside **Fold all**.
- `by` says who wrote the text. A heading in it is muted and never larger than the text, so it does not look like a title of BRT. A text with a heading, a paragraph whose first line has only bold words (also with a sign beside them), a rule or a table gets a frame that begins with its author, as "Written by the agent".
- In a title, a row or a step use `MarkdownLine`: code, bold and italic, no link and no block, so it can stand in a button.

## The page of a plan

The same human step before any code (`ui/plan/`). What the agent will do stands before its questions, on every screen size, so nobody approves without seeing it. One main button names what is approved. The plan is text of an agent: it says so, it shows hidden characters as their code, and its Markdown is formatted without links or pictures: an address is only text. **Show as written** gives the plan to the letter. Typed text is kept per plan number and is shown, not dropped, when that plan is no longer the one to decide. Closing the correction form keeps its text. A plan that takes the place of the one being read is not approved by the next press: the person says to read it first. When what the page shows changes, the focus goes to its heading if nothing else has it, and one sentence is announced.

## Building blocks

`packages/web/src/components/app/`. They are made of the shadcn primitives; a page uses them before it builds its own.

| Block | Use it for |
|---|---|
| `Page`, `PageHeader`, `PageBody` (`page.tsx`) | Every page: title, one line of summary when it adds something, the actions on the right, an optional toolbar row. The header stays at the top while the body scrolls; the scroll padding follows its height, so a control focused by Tab is never under it. |
| `Section` (`section.tsx`) | A titled part of a page (`level={2}`) or of a panel (`level={3}`). The title is a heading and names the region. |
| `List`, `ListRow` (`list.tsx`) | Rows of one kind with a line between them. The row is the link; its first line is the thing and a time, the lines under it say what is going on. `action` stands beside the link, never in it. |
| `Panel` (`panel.tsx`) | A result or a table with a title on `bg-surface`: the report, the review, the gates, the numbers of Stats. One level only, and not for plain text. |
| `Mark`, `MarkCount` (`mark.tsx`) | The square of a meaning before a word, or before a count in a link. |
| `Line`, `BigLine`, `LineLoading` (`line.tsx`) | See "The line". |
| `Logo`, `LogoSymbol` (`logo.tsx`) | See "Name and logo". |
| `FactList` (`fact-list.tsx`) | Label and value rows. `facts` are shown; `more` are behind "Show N more". Put a fact that has a problem in `facts`, the same fact without a problem in `more`. |
| `StatusBadge`, `StatusMark`, `Tone` (`status-badge.tsx`) | A state in words with its tone: `ok` and `neutral` (normal: only the word), `active` (works), `attention` and `waiting` (need), `danger` (failed), `approved`. The only place that maps a tone to a colour. |
| `Toolbar`, `FilterChip` (`toolbar.tsx`) | Filters above a list. A filter control (popover or select) sets the filter; each active filter shows as a chip that removes it. |
| `DetailPanel` (`detail-panel.tsx`) | The detail of one item of a list, on the right over the page. The panel takes the focus, Escape closes it, the focus returns to the control that opened it. Actions of the item are in its footer. |
| `EmptyState`, `ListSkeleton` (`empty-state.tsx`) | An empty list (what will appear here, the next step) and a list that is loading. |
| `Unreachable` (`unreachable.tsx`) | The page before the first connection: connecting, or the server cannot be reached. |
| `UntrustedText`, `MachineName` (`untrusted.tsx`) | A value a runner or a person supplied (a hostname, a typed name, a project name): cleaned of control and bidi characters, cut, isolated in a `bdi`, the full value one step away. |
| `IsolatedText` (`untrusted.tsx`) | Text a runner, a gate or a session wrote inside a line the page vouches for (the reason of a run on the Board, the run page and the Needs you list): cleaned and isolated in a `bdi`, not cut and with no button, so it can sit inside a link or a card that cuts it by width. A fixed note of the server next to it is an element of its own. |
| `Disclosure` (`disclosure.tsx`) | A part of a form or a section that opens on demand ("Options" of New run, the longer explanations of Settings). Its summary stays visible while it is closed and names what the hidden part holds when it is not the default. |
| `Suggestion` (`suggestion.tsx`) | The one suggestion of a page (`useAdvice` picks it and keeps its log). It stands under every warning, where its late arrival moves nothing. With `line` it is one line under the header (Board, Fleet), where nothing else is free. It has no state colour, no icon and no live region; only the error of "Not useful" is announced. Its button fills a field or opens a control and moves the focus there; it never saves. Never on Evaluate or in the runs panel. |
| `MarkedLine` (`ui/shared/MarkedLine.tsx`) | A warning, a failure or a note in the page: the mark, then the sentence in the colour of text. No frame, no fill, no coloured words. |
| `LeaveGuard` (`leave-guard.tsx`) | A page with typed text that leaving would lose (Settings, New run): the question before leaving. See "Leaving a page with typed text". |

Which container for which kind of "more":

| Need | Take |
|---|---|
| All facts of one item of a list | `DetailPanel` |
| A few more facts of the same kind | `FactList` with `more` |
| Actions of a row | a `dropdown-menu` behind an `Actions for <name>` button, and the same actions in the detail panel footer |
| Filters | a `popover` behind one button, plus `FilterChip`s |
| Why a control is off | visible muted text next to it, plus `Hint` |
| Every run, from any page | the runs panel ("Runs" in the top bar) |
| Long text in a row | two-line clamp (`line-clamp-2`), full text in the detail |
| A change that is hard to undo | `alert-dialog` (see contributing.md) |

## Empty, loading and error states

- **Empty:** `EmptyState` with what fills the list and the next step as a button. One sentence, no blame.
- **Loading:** `ListSkeleton` or `skeleton` shapes of the real rows, with `aria-busy`; `LineLoading` for a whole page whose shape is not known.
- **Error of a request:** `ui/shared/Notice.tsx` at the top of the page body, with the server's text. An error of one item shows in its detail panel or its confirmation.
- **No connection:** the top bar shows "Reconnecting, as of 14:02" on every page, where 14:02 is the time of the last frame the page received; the page keeps the last data. A screen reader hears the state also when it is live.
- **The runs panel while the feed is not live** (or the snapshot of the new connection is not complete): what the system does starts with "Reconnecting. As of 14:02:", and the marks of its parts go. A figure that arrives in the snapshot after a reconnect changes at once, never with a count.
- **Before the first connection** the page says "Connecting" or "Cannot reach the server" (`Unreachable`).

## What a screen reader hears

- News of a run goes through `announce` (`announce.ts`), one short sentence: the open run waits for a person or has ended, another run waits. Do not make a block with commands or buttons a live region, and do not announce counts that change by themselves.
- Put a space between two texts in one line, also when a margin separates them for the eye. Without it a name is read as one word.

## A page that the browser translates

The app and everything that opens above it (dialogs, menus, popovers, tooltips) have `translate="no"`. So a text of an agent, a reviewer, a ticket, a repo or a person, a state, a count, an amount and the name of a button stay as they are, also in a new place that nobody thought about. This is what protects a decision.

- `Sentence` (`components/app/sentence.tsx`) is the one exception: a fixed text of BRT, a whole sentence that explains something. It takes no value. The evaluation, the plan, the gates, the transcript, automatic delivery and every dialog do not use it: where a person reads the evidence, decides or deletes, everything stays in English.
- The login page, `Unreachable` and `PageBoundary` are outside the app, and a browser may translate all of their fixed text.
- **A translator replaces a text by an element, and React then fails when it changes something beside that text.** So where translation is allowed, a text is the only child of its element (`<span>Log in</span>` beside a spinner), and an element whose text can change has a `key` with the text. `design-rules.test.ts` checks the first rule for these files.
- Nothing in the code repairs a translated page. An extension that ignores `translate="no"` can show an old text or stop the page. `ui/shell/PageBoundary.tsx` is the net: it shows a message with a reload instead of an empty page.

## Leaving a page with typed text

A page that holds typed text that is not saved or sent uses `LeaveGuard`. The Memory page has its own guard (`ui/memory/unsaved.tsx`) for its forms. Both hold the hash change through `navigation-guard.ts`.

The message "BRT changed" asks before a reload when a field on the page has typed text, and on a page with a guard when the guard says so. A component that keeps typed text while its field is hidden, such as `Composer`, calls `useUnsentText`.

- Every way to another page asks first: a link, Back, Forward, a notification, a menu item, a hash typed by hand. Closing or reloading the tab asks with the browser's own question. A click that opens a new tab or downloads a file asks nothing.
- The question names what is lost. The button that stays has the first focus; Escape stays too.
- After "stay", the focus returns to what had it before the question, also when a second navigation came while the question was open. When that control is gone (a menu item), the menu button of the project takes it, else the page.
- After "leave", the focus goes to the page (`main`), or stays where the next page put it.
- New run counts the issue, prompt, instructions, model, machine labels, cost limit and priority. What a template or a suggestion filled in is not typed text. Starting the run asks nothing.
- Known limit: a hash typed by hand while an entry is ahead in the history drops that entry before the page can ask.

## Motion

- Short and only for a change of place: a panel slides in (200 ms), a menu or popover fades (Radix defaults, about 150 ms). No motion on hover except colour.
- Nothing moves forever except the spinner of work in progress, the pulse of the mark of a running run and the line that loads (`LineLoading`). Two more motions show work that just happened, and each one stops by itself: the stage light (one soft pass behind the name of the current station when the run reported a tool call) and the count of the cost in the run header and in the runs panel (old to new figure in 600 ms when a new figure arrived).
- **Motion means work.** Nothing moves unless the feed is live and the run works. The stage light passes once per reported activity, at most once per 2.5 s on one run (far below three flashes per second) and on at most 6 runs at once; a figure moves only when a new figure arrived. A replay (the frames after connect or after a reconnect, the events of an opened run) never moves anything. While the feed is not live, the pulse of a running state and the spinners stop too (`data-feed-stale` on `<html>`).
- **Safety facts never animate.** Warnings, notes with a warning icon, denial counts, "fix round 3 of 3", the cost limit, a failed gate, and everything on the Evaluate page stay still and plain. The light sits behind the name of the station only. The automatic delivery strip under the top bar is a safety fact too: still, never folded, and on every page while something is on or stopped.
- **Reduced motion and calm mode give the same facts.** Calm mode is a switch in Settings, kept in this browser (`motion.ts`, `data-calm` on `<html>`). With it or with reduced motion: no light, no count, no pulse, no moving line, no movement in the fleet scene, the run scene and the graph; the station, the figures and the activity line are the same. The activity line is the still form of the light: it names the last tool call and adds its age after a minute.
- The light and the count move only `opacity` and `transform` (the count keeps the width of the final figure), so nothing next to them moves. The moving figure is `aria-hidden` with the final figure for screen readers; no live region gets the light, the count or the activity line.
- Under `prefers-reduced-motion: reduce` every animation inside a primitive (`[data-slot]`) and every transition is off (`styles.css`, checked by `theme.test.ts`); calm mode turns off the same ones. The detail panel then opens without a slide.

## Keyboard and focus

- Tab order: skip link, logo, project switcher, pages, Runs, New run, account, the automatic delivery strip, then the page. On a narrow window the page links stand in a second row and keep this order in the DOM.
- Every overlay closes on Escape and gives the focus back to its opener (the detail panel, the runs panel, menus, popovers, dialogs).
- One Escape closes one layer. A `Hint` does not open from the focus an overlay gives back right after Escape, so the next Escape reaches the next layer. After a link in the runs panel, the focus goes to the page (`main`).
- A list row opens with Enter on its name; its menu opens with Enter or the arrow keys.
- When the control that led to another page is gone, the focus goes to the `h1` of the new page (`ui/shell/useFocusOnNewPage.ts`), also after the login. A button that works on something keeps the focus: use `aria-disabled`, not `disabled`, when it stays on the page.
- One focus mark for everything: a 2 px outline in ink, 2 px outside the control, on the border for a field and inside for a row (`styles.css`). Do not draw a ring of your own and do not remove the outline from a control.

## Icons

One icon set: `lucide-react`, imported one by one (`import { ClockIcon } from "lucide-react"`). `ui/shared/icons.tsx` keeps only `SpinnerIcon` (a lucide icon with the `brt-spin` class, which stops under reduced motion). An icon helps to find an action or a kind of thing again; a title, a page link and a fact have none. An icon that shows a state has its own shape for each state, so the state reads without colour.

## The guard

`src/design-rules.test.ts` reads every file under `src/ui`, `src/components/app` and `src/components/ui`, the shell and the styles of the scenes. It refuses:

- a text size outside the scale, a corner outside the three, `rounded-full`;
- a colour value or a colour of the Tailwind palette, a pale tint of a meaning, green outside its list;
- a stripe at the side, a gradient, blur, decorative capitals, a row of tiles with a number;
- opacity on text, a focus ring of its own, the `title` attribute on an element (a tooltip by hover only; use `Hint`).

