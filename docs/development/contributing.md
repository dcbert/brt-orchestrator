# Contributing

The rules that every change follows are in [AGENTS.md](../../AGENTS.md). This page explains how to work with them. Read [architecture.md](../architecture.md) before a change and use its vocabulary (run, stage, session, agent node, gate, evidence pack).

## Set up

```sh
npm ci
npm run check   # lint, typecheck, tests: run it before every PR
```

| Task | Command |
|---|---|
| Everything before a PR | `npm run check` |
| Tests only | `npm test` |
| One test file | `npx vitest run <path>` |
| Lint | `npm run lint` |
| Types | `npm run typecheck` |
| Tests with Debian's git, as CI | `bash scripts/ci-debian-git.sh` |
| Template tests that need the network | `bash scripts/template-tests.sh` |

CI runs on every push to `main` and every pull request ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)). The job `check` runs the parts of `npm run check` side by side, with the versions of the images: Node 26.15.1 and git 2.47.3 (`scripts/ci-debian-git.sh`). The job `runner-image` builds and starts both images. Which machine runs a job, and why, is in [CI and settings of the public repository](public-repo.md). A new commit on a pull request cancels the run of the commit before it.

**One Node version.** Both Dockerfiles and CI name the same version, and `packages/testkit/src/versions.test.ts` fails when they differ. Change it in all places in one PR, with the new digests: `docker buildx imagetools inspect node:<tag>` prints them. A pinned image gets no updates of Node or Debian by itself, so look for a new version before each release. `engines` in `package.json` still allows Node 22.18, but no automatic run tests it. To test it, start the workflow by hand (`gh workflow run ci.yml --ref <branch>`): the job `node-lowest` then runs the full suite on Node 22.18.0.

**Test files run side by side, the tests of one file one after the other.** So the slowest file sets the time of the whole run. Split a file by subject when it takes more than about 90 seconds in a full run (`npx vitest run --reporter=json --outputFile=<file>` has the times).

## Packages

| Path | What it holds |
|---|---|
| `packages/protocol` | The contract: events, commands, frames and API bodies as zod schemas. Server, runner and web import it. |
| `packages/server` | Orchestrator: HTTP API, live feed, pipeline engine, scheduler, event store, runner hub. |
| `packages/runner` | Runner daemon: session driver, policy, gate executor, sandbox, workspace manager, spool, forge and tracker adapters. |
| `packages/web` | Web UI (React, three.js). `dev/` holds the mock server and the scene test pages. |
| `packages/testkit` | Fake session driver and recorded Claude Code streams, so tests need no tokens. |
| `deploy` | Container, systemd units, runner installer. |
| `examples` | Projects of the examples in the docs, as the agents found them, and the checks for them. ESLint, the type check, the tests of this repo and the Docker images leave them out. |
| `scripts` | CI git script, gate-test runner, and `brand/` for the screenshots. |
| `docs` | These docs, with the design in `architecture.md` and `architecture/`, and the pictures. `docs/.vitepress` holds the website, with its own `package.json`. |

### Folders inside a package

| Package | Folder | What it holds |
|---|---|---|
| `server/src` | `http` | The server, the routes (`routes-*.ts`), the login check of a request, and the sockets of the runners and the pages |
| | `access` | Logins, users, machines, the access log |
| | `store` | The database |
| | `runs` | Facts and evidence of a run. The lowest folder: it imports no other one |
| | `pipeline` | The stages and gates of a run |
| | `delivery` | Merge, revert, automatic delivery and its numbers |
| | `memory` | Memory of the projects |
| | `orchestrator` | The orchestrator, the scheduler, and what they start |
| `runner/src` | `hub` | The connection to the server and the spool |
| | `forge` | GitHub, GitLab, Jira |
| | `workspace` | Clones, diffs, and the guard of the run workspace |
| | `sandbox`, `gates` | The gate sandbox; the gates and their reports |
| | `session` | The Claude Code session: driver, policy, tools |
| | `delivery` | Push, merge, revert |
| | `setup` | Doctor, preflight, installers, starter files |
| | `runs` | The runner itself: it joins the other folders to one run |
| `protocol/src` | `wire` | Events, commands, frames, API bodies |
| | `runs`, `delivery`, `projects`, `memory`, `advice` | Schemas and rules of each subject |
| `web/src/ui` | One folder per page | `board`, `fleet`, `new-run`, `run`, `evaluate`, `settings`, `memory`, `auto-delivery`, `graph`; `shell` is the frame around them |
| | `shared` | Parts that two or more pages use |

`testing` holds the helpers of the tests of a package. In `web/src`, the folders beside `ui` hold the logic without pages.

- **One level of folders.** Add a folder when three files or more share one job. Only the files that start or export a package, and small files that all folders use, stay at the top.
- **A file name is unique in its package** (server, runner, protocol). The tests that guard the source find a file by its name.
- **A test is beside its source.** A test of several files goes to the folder of what it checks.
- **No `index.ts` in a folder and no path alias.** Without a build step, Node would load every file behind such an index.
- **Split a file by its jobs, not by its length.**

ESLint checks these directions, not in tests: `runs/` of the server imports no other folder; `delivery/` and `memory/` take only types from `orchestrator/` and `http/`; the folders of `web/src` with the logic of one subject (such as `board`, `feed` and `pipeline`; `eslint.config.js` has the list) do not import `ui/`; and the code in `src` of a package does not import another package by a path. ESLint does not see `import()` and `vi.mock`.

## Rules in practice

- **No build step.** Packages export `./src/index.ts`, and Node runs TypeScript directly. Relative imports carry the `.ts` extension. Only erasable TypeScript: no `enum`, no parameter properties. `tsconfig.json` enforces it with `erasableSyntaxOnly`.
- **`packages/protocol` is the contract.** A change there is a change for the server, the runner and the web at once. Update every consumer and the recorded streams of the test kit in the same PR.
- **Events are append-only history.** Add a new event type or an optional field; never rename or remove a field of an existing event. A breaking change raises `PROTOCOL_VERSION`. See [events.md](../reference/events.md).
- **The pipeline is code.** An LLM works inside a stage. It never decides that a stage or a gate passed. The decision to deliver without a person is code over stored facts; text an agent wrote can stop it and can never allow it.
- **Tests need no tokens.** Anything that talks to Claude Code goes behind the session driver interface (`packages/testkit/src/driver.ts`) and is tested with recorded streams.
- **The runner never pushes, merges or deletes outside a run workspace**, with these exceptions, which only the orchestrator can start. (a) It pushes the run branch and opens the change request when the orchestrator sends the deliver step, after a person approved the run or after the orchestrator recorded a decision with the result automatic under a setting that a person switched on. (b) It merges that change request, through the forge and only at the commit it delivered, when the orchestrator sends the merge step after that decision with the result automatic. (c) It pushes a revert branch and opens its change request when the orchestrator sends the revert step after a person asked for it; when the change request it reverts was merged under (b), it then merges that revert change request, through the forge and only at the commit it pushed for the revert, when the orchestrator sends the merge step after at least one check of the forge ran on that commit and every check passed. (d) It pushes the run branch before an approval, and opens no change request, when the orchestrator sends the push step after a person with a login asked for it: only the tree the gates judged, and not while the branch has an open change request. So nothing is pushed before a person asks for it, and no change request is opened before the approval. It never merges locally, except the base commit into the run's delivered commit inside the run workspace when the orchestrator sends the base merge step, never pushes to a default branch, never forces, never uses administrator rights or bypasses a rule of the forge, and never deletes a branch. No session, gate or text of a run can start any of these steps. (a) to (d) are for ticket runs, on one repo and on a workspace; the base merge step is for runs on one repo only. The server acts on a decision only when it runs with `BRT_AUTO_DELIVERY=on` and a person switched on and bound every level that applies (each changed repo, the workspace, the project). Without that variable it runs in shadow mode: it records the decision, and every delivery waits for a person. See [Automatic delivery](../architecture/automatic-delivery.md).
- **Docs stay true.** A new `BRT_*` variable, `/api` route or event type must appear in its page under `docs/reference/`; `packages/testkit/src/docs.test.ts` fails otherwise.

## Web UI components (shadcn/ui)

The controls of the web UI come from [shadcn/ui](https://ui.shadcn.com): Radix primitives styled with Tailwind, copied into `packages/web/src/components/ui`. They are our code: change them like any other file. Do not build a new hand-made button, field, menu or dialog; take the primitive.

Add a component with the script, not with the shadcn CLI alone:

```sh
node packages/web/dev/shadcn-add.ts popover        # one or more names from https://ui.shadcn.com/docs/components
npm run check
```

The script runs `shadcn add`, then rewrites the new files to the rules of this repo:

- Imports become relative with the extension (`../../lib/utils.ts`, `./button.tsx`). The `@/` alias in `packages/web/tsconfig.json` and `components.json` exists only so that the CLI knows where to write; code never imports from `@/`.
- `bg-accent` becomes `bg-hover` and `bg-muted` becomes `bg-raised`. In this UI `muted` is the colour of secondary text (`text-muted`) and there is no accent colour, so the shadcn background classes with those names would paint the wrong colour.
- It removes the npm packages `cn` and `next-themes` if the CLI added them, and formats the new files with Prettier.

The script pins the versions of `shadcn` and Prettier. It rewrites only the files the CLI created in this run. It stops with an error, and leaves the files for you to look at, when the CLI overwrote an existing primitive (they hold changes of this repo), changed `src/styles.css`, or changed `package.json` in another way than adding a dependency.

Then read the new file. Before you build a page, read [ui-design.md](ui-design.md): it says what a page shows first, what this UI does not use, the four meanings that have a colour, the five text sizes, the three corners, the spacing steps, and the shared page parts in `src/components/app` (page header, section, list, mark, the line, fact list, status badge, toolbar, detail panel, empty state). Take those before you write your own. Take the pale fills, rings, large corners and shadows of the new file away until `src/design-rules.test.ts` passes. The UI has a light and a dark theme: a component that asks `next-themes` for the theme reads the class `dark` of `<html>` instead (`src/theme.ts` sets it).

Colours: the tokens in `packages/web/src/styles.css` are the only values: `@theme static` has every name with its light value, `.dark` the values of the dark theme (`--color-canvas`, `--color-surface`, `--color-raised`, `--color-line`, `--color-ink`, `--color-fg`, `--color-muted`, and the four meanings `--color-works`, `--color-need`, `--color-failed`, `--color-approved`). A new token needs both values and a line in `theme.test.ts`. The shadcn variables (`--background`, `--card`, `--primary`, `--border`, `--ring`, `--destructive` and the others) point at them. Change a colour in these two blocks, never in the shadcn block. The border of a form control (`--input`) is `--color-control`, chosen for 3:1 contrast or more against canvas, surface and raised, as WCAG 1.4.11 asks; `--color-line` and `--color-line-strong` are for separators and cards only. The primary button is ink (`--primary`); a primary button is the one main action of a page.

Field height: `h-9` (36 px) for every input, select and button in a form, `h-8` (32 px) for compact controls in a card row or a table (Fleet actions, Settings rows). Do not set other heights on a page.

Motion: under `prefers-reduced-motion: reduce`, `styles.css` turns off every animation inside an element with `data-slot` (all primitives), and all transitions.

To see every primitive in every state on the three surfaces, open `/dev/ui-lab.html` in the Vite dev server (see [web-ui-dev.md](web-ui-dev.md)). `src/components/ui/theme.test.ts` checks the contrast of text, marks, the primary button and control borders in both themes, that both themes have the same tokens, the type scale, the corners, the font licences and the reduced-motion rule. `src/design-rules.test.ts` checks the files of the pages against the rules of ui-design.md.

Which control to take:

| Need | Primitive |
|---|---|
| A choice in a form (repo, template, change type) | `native-select`: a real `<select>`, so keyboard, phone pickers and tests work as with a plain select |
| A menu with icons, groups or actions | `dropdown-menu`, or `select` when it sets a value |
| A confirmation before a change that is hard to undo | `alert-dialog`; the safe button keeps the focus when the action breaks something |
| Any other modal | `ui/shared/Dialog.tsx`, a wrapper of `dialog` that is open while it is rendered and gives the focus back to its opener. Its title and its `footer` (the buttons) stay in view; only the body scrolls |
| Text that explains a control or why it is off | `ui/shared/Hint.tsx` (a `tooltip`), never the `title` attribute: a tooltip opens on keyboard focus too |
| An error or warning next to a form | `ui/shared/Notice.tsx` (an `alert`) |
| Content that is still loading | `skeleton`, or `ListSkeleton` of `components/app` for a list |
| The detail of one item of a list | `DetailPanel` of `components/app` (a `sheet`) |
| A filter or a small form next to its button | `popover` |
| One choice out of two to four, shown side by side | `toggle-group` with `type="single"` (arrow keys move between the items) |

Tests: Radix controls are buttons with ARIA roles, not native inputs. Read a checkbox or switch with `getAttribute("aria-checked")`, not `.checked`. `packages/web/src/testing/dom-setup.ts` gives jsdom the `ResizeObserver` that Radix needs, and `renderWithFeed` wraps the page in the `TooltipProvider`.

## What is new

[What is new](../whats-new.md) is for people who use or operate BRT. Add a line in the same pull request when they notice your change: a new page or control, another default, another output of a command, or something they must do.

- One sentence for each change, under the day of the merge, the newest day first. Put it under "You may have to do something", "New" or "Better", and link to the guide.
- Leave out tests, refactors and changes of these development pages.
- Long upgrade steps go into [Upgrade](../guides/upgrading.md), with a link from here.
- New entries stand above the newest version. A release puts its number above the entries that it contains; do not write a number before that.
- The version stands in every `package.json` of the app, in `package-lock.json`, in `RUNNER_VERSION`, and in the pages that name it. `packages/testkit/src/versions.test.ts` compares them.

**Dockerfiles.** Every stage name starts with `brt-` and every `RUN` ends with `# brt-image`, so that a person can remove the build cache of BRT by name ([Remove](../guides/docker.md#remove)). A test checks it.

## Licence of a contribution

BRT is under the [Apache License 2.0](../../LICENSE). What you send for inclusion is under the same licence (its section 5), unless you say otherwise. Add a part made by others only when its licence allows it, and name it in [THIRD-PARTY.md](../../THIRD-PARTY.md). `packages/testkit/src/licences.test.ts` fails for a new npm package of the app with a licence that nobody looked at.

## Documentation website

The pages in `docs/` are also a website, made with [VitePress](https://vitepress.dev). The Markdown files are the only source and must stay correct on GitHub. The website has its own packages in `docs/package.json`, so `npm ci` in the repo root does not install them. The start page is different: it presents the product and has its own components, see [The website](website.md).

```sh
cd docs
npm ci
npm run dev       # preview that follows each change, http://localhost:5173
npm run build     # writes docs/.vitepress/dist and fails on a dead link
npm run check     # tests the built start page
npm run preview   # serves the built site, http://localhost:4173
```

- **A new page** needs an entry in `docs/.vitepress/menu.ts`; `docs.test.ts` fails without it. A page that must stay out of the website goes into `docs/reports/`.
- **A link to a file that is not on the website** (source code) becomes a link to GitHub.
- **HTML in a page is shown as text**, so `<name>` needs no escape. Headings get the same anchors as on GitHub.
- **A `mermaid` block** is drawn in the browser by the bundled package. The site loads nothing from another server.
- **Keep `npm run dev` on this machine**: never start it with `--host`. The Vite version that VitePress 1 needs has a known hole that lets others on the network run code through the development server.
- **`DOCS_BASE`** sets the folder the site is served from, with a slash at both ends: `DOCS_BASE=/docs/ npm run build`. The default is `/`.
- **`DOCS_ADDRESS`** is the full public address, for search engines and shared links, see [The website](website.md#the-public-address).

CI builds the site and tests its start page on every pull request and every push to `main` ([`.github/workflows/docs.yml`](../../.github/workflows/docs.yml)). After a push to `main` it publishes the site on GitHub Pages, at <https://dcbert.github.io/brt-orchestrator/>. A pull request never publishes.

To see the site as it is on GitHub Pages, build and preview it with `DOCS_BASE=/brt-orchestrator/`. For a copy on a server of your own, build it with the address of that server and serve `docs/.vitepress/dist` as files.

## Recorded streams

`packages/testkit/fixtures/*.jsonl` are real Claude Code sessions, one raw SDK message per line, scrubbed of secrets. `createFakeDriver` plays them back in tests. To record a new one:

```sh
node packages/testkit/scripts/record.ts --cwd <dir> --out packages/testkit/fixtures/<name>.jsonl --prompt "<text>" [--followup "<text>"]
```

It costs tokens and needs a Claude Code login. The session runs with the runner's read-only policy. Read the output before you commit it.

## Tests that run real processes

Files named `*.exec.test.ts` start real `git`, `bwrap` or shell processes.

`packages/runner/src/setup/gate-templates.test.ts` runs the doctor on a sample repo per `gates.json` template, when the toolchain is installed (`command -v`). The samples whose setup downloads (Python, Maven, Gradle) run only with `BRT_TEMPLATE_NETWORK_TESTS=1`; without it they are skipped with the reason. This variable is for tests only; the runner does not read it. Run them with one command, `bash scripts/template-tests.sh`, after a change to a template or to the doctor. CI does not run them. The tests of the real gate sandbox are skipped with the reason where its check fails; with `BRT_TEST_REQUIRE_SANDBOX=1`, which the `runner-image` job in CI sets for the ticket tests, they fail instead. `node scripts/gate-tests.ts --sandbox` runs this repo's own tests inside the gate sandbox with the gate network of a runner, the way a ticket run on this repo would.

`scripts/template-tests.sh` needs docker or podman on x86_64, and the network. It builds the runner image, adds pinned versions of OpenJDK 17, Maven and Gradle (each download is checked against a checksum, `scripts/template-tests.Dockerfile`), takes the Python of the image, and runs those three tests in the gate sandbox. It fails when one of them fails, is skipped or does not run. The container gets a copy of the sources, no mount of the checkout and no variables of the host, and it is removed at the end. The images `brt-template-tests:local` and `brt-template-tests-base:local` stay as a cache; remove them with `docker image rm brt-template-tests:local brt-template-tests-base:local`. The container runs with the seccomp profile of the runner image, `systempaths=unconfined` and SELinux labels off (`label=disable`): without the last one bubblewrap does not start on Fedora. On a host with AppArmor, load the profile first ([Runner image](../guides/runner-image.md)); that case is not verified.

A ticket run on this repo runs these tests in that sandbox: no address but loopback, root's folders owned by `nobody`, a `HOME` without a default toolchain, and the hook manager switches set. A test that needs what is missing there checks that one condition, not whether it is in a sandbox, and either gets it another way or is skipped with a printed reason.
