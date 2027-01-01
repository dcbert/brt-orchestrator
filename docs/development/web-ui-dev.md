# Work on the web UI

The UI is React with Vite, three.js for the scenes, Tailwind for styles and [shadcn/ui](https://ui.shadcn.com) for the controls (see [Contributing](contributing.md#web-ui-components-shadcnui)). It talks to the orchestrator only through the HTTP API and the live feed.

## Without a server

```sh
node packages/web/dev/mock-server.ts     # a mock orchestrator on 127.0.0.1:7400 (or PORT)
npm run dev -w @brt/web                  # Vite on http://127.0.0.1:5273
```

The Vite dev server sends `/api` to `BRT_SERVER` (default `http://127.0.0.1:7400`), so the same command works against a real orchestrator.

| Variable of the mock server | Effect |
|---|---|
| `MOCK_SEED=1` | Fills every part of the Board. **Memory > Use** has fixed examples (`dev/mock-memory-stats.ts`): numbers on both sides for billing, switched off again for design-system, a workspace that got notes of its repos (work). Grok Build is ready on vega and not logged in on orion, and the older runner of lynx lists no agents. Two typed tasks of brt-sample run with Grok Build. |
| `MOCK_AUTO_ON=1` | With `MOCK_SEED=1`: as with `BRT_AUTO_DELIVERY=on`. One run is merged after 20 s and one merge is refused; `dev/mock-automatic.ts` adds automatic deliveries with and without the mark, and the cases that must not look like one: merged on the forge after a refused merge, may be merged, merged not as expected, an earlier change merged. They replay a recorded real run (`packages/testkit/fixtures/automatic-delivery.*`). Use `MOCK_AUTH=1` too; `MOCK_PR_MS=0` keeps the change request states still. |
| `MOCK_AUTO_MANY=5000` | With the two above: that many more stored runs, a third of them automatic, to check the speed of the Board filter. |
| `MOCK_PROJECTS=1` | With `MOCK_SEED=1`: six projects in Settings (billing in two of them; 13 repos and 3 workspaces), automatic delivery on for the project Tools with two members not confirmed, two runs of a repo in no project ("Other"), the project Mobile at its slot limit of 4 with one of its runs on the offline machine forge (the Fleet page says "Mobile at its limit of 4 runs (1 on a machine that is offline or disabled)"; queued Mobile runs wait for the limit), and a memory switch (off) for every project member that has no other memory seed, so the Memory page lists every member. Eight finished runs with a cost over the last 40 days give the cost lines in Settings > Projects: the 7 and 30 day sums differ, Mobile has an incomplete usage ("at least"), and Archive has only a run of 35 days ago, so its row has no cost line. These runs are also on the Board (behind "ended") and in the runs panel; Archive is in the project switcher, and its repo landing-page gets a memory switch, so the Memory page lists one more scope. |
| `MOCK_BIG=1` | Adds a finished run with about 300 agents. |
| `MOCK_MARKDOWN=1` | With `MOCK_SEED=1`: a run to evaluate whose task is rich in Markdown, with links, pictures and HTML that must not work (`dev/mock-markdown.ts`). |
| `MOCK_ADVICE=1` | With `MOCK_SEED=1`: the queued runs have waited for 10 minutes, so the Board and the Fleet page show the [suggestion](../guides/suggestions.md) about the slot limit of atlas at once. Without `MOCK_SEED`: a free machine (raven) that does not confine and where runs could not fetch, six finished prompt runs of billing, and five finished runs of its ticket 12. Every [suggestion](../guides/suggestions.md) of New run can be seen (dismiss one to see the next), and the one of Fleet about the preflight. |
| `MOCK_FLEET=1` | 8 machines and about 200 runs. |
| `MOCK_MCP_PLAIN=1` | With `MOCK_AUTH=1`: **Settings > Claude Code** as over plain HTTP from another machine: the reason, the tokens, no form. |
| `MOCK_EMPTY=1` | No machine and no run, as a new installation. |
| `MOCK_NO_MACHINES=1` | Every machine offline. |

## Scene and UI test pages

They run without a server, in the Vite dev server:

- `/dev/scene-lab.html?nodes=300&live=1`: the run scene with sample data and a frame-time readout.
- `/dev/ui-lab.html`: a theme switch, the logo, the marks, the line and the shared page parts of `src/components/app` at the top, then every shadcn primitive in every state (variants, disabled, invalid, checked, selected) on canvas, surface and raised. `?open=dialog|alert|dropdown|select|tooltip|panel` opens that overlay on load.
- `/dev/fleet-lab.html`: the fleet scene. Query parameters: `machines`, `runs`, `needs`, `queued`, `seed`, `live=1`, `speed`, `replay=1`, `history`, `tools`, `reduced=1`, `variety=0`, `width`. The comment at the top of `packages/web/dev/fleet-lab.tsx` explains each.

## Check for content wider than a phone

A test cannot measure a width. This script opens every view of every run in a window of 390 px and names what is wider, and text that has so little room that it stands in a column of letters. It needs `playwright-core`, installed anywhere outside this repo, and a Chromium. Start the mock server with `MOCK_SEED=1`: it has a run in every state.

```sh
export PLAYWRIGHT_CORE=<path>/node_modules/playwright-core CHROME_BIN=<path>/chrome
node packages/web/dev/overflow-check.ts http://127.0.0.1:5273
```

`WIDTH=820` checks another width, `TABS=,evaluate` only some views (the empty one is the view a run opens on), and `LOGIN=<token>` logs in to a mock server with `MOCK_AUTH=1`. Exit code 1 means that it found something. All runs take about ten minutes.

## Build

```sh
npm run build -w @brt/web    # writes packages/web/dist, which the server serves
```

## Pictures for the README and docs

The screenshots and the demo animation in `docs/assets` are made from the mock server and the fleet lab: see [scripts/brand/README.md](../../scripts/brand/README.md).

## Where things are

| Path | What it holds |
|---|---|
| `src/ui/` | Pages and panels: run page, evaluate, fleet, settings, new run, login; the Board is `Board.tsx` with `board/`. |
| `src/components/ui/` | The shadcn/ui primitives: button, input, dialog, tooltip and the others. |
| `src/components/app/` | Shared page parts built from the primitives: page header, section, list, mark, the line, logo, fact list, status badge, toolbar, detail panel, empty state. See [ui-design.md](ui-design.md). |
| `src/line/` | The stations of a run: which of them it has, the state of each and the words under it. |
| `src/theme.ts`, `public/theme.js` | Light, dark or the system: the choice, and the class set before the first paint. |
| `src/lib/utils.ts` | `cn()`, which joins class names and lets a later Tailwind class win. |
| `src/board/` | The board model: in which group of the Board a run is. |
| `src/graph/` | `RunGraph`, built from a run's events by a pure function; the graph and the scene read it. |
| `src/scene/` | The 3D run and fleet scenes. |
| `src/replay/` | The replay clock behind the replay bar and the time scrubber. |
| `src/feed/` | The live feed client and its store. |
| `src/pipeline/` | The pipeline view and the evidence pack model. |
| `src/fleet/` | Fleet filters, the queue view, the sandbox layer labels and the health of a machine (`health.ts`). |
| `src/transcript/` | The transcript model, the denials list and diffs of a run. |

The design of the views is in [Web UI, automation and interfaces](../architecture/web-ui.md).
