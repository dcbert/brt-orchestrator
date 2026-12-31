# The website

The website has two parts. The start page presents the product. All other pages are the documentation, made from the Markdown files in `docs/`. How to build and preview both is in [Contributing](contributing.md#documentation-website). This page is about the start page.

## Where each part is

| File | What it holds |
|---|---|
| `docs/index.md` | The headline, the links of the page, "What leaves your machine?", the short "Is BRT for you?" and "Start with one ticket." |
| `docs/.vitepress/theme/landing/` | One component for each other part, and `landing.css` for all of them |
| `run.ts` in that folder | The facts of the two recorded runs: ticket, tests, code, times, quotes |
| `Picture.vue`, `Change.vue`, `Tests.vue` in that folder | A picture in each theme and size, a piece of code and a table of tests with the place where the agent decided. Any recorded run can use them |
| `flight.ts` in that folder | The way of the half cent from the sum to the line |
| `docs/public/landing/` and `docs/public/share.png` | The pictures, made by `scripts/brand/capture.mjs` |

## The idea

The page follows half a cent through one real run. The ticket does not say how to round 112.5 cents. The agent decides it, the tests pass, and only the last station asks a person.

Right after the first screen the visitor sees the real evaluation page with that question. The line goes past it, and the story then tells how the change got there.

After "You" comes a second real run, where it is no longer about half a cent: all tests pass, and a customer would pay twice. Two orders of one customer run to one sum, as in the first screen. The words of the agent stand over the line that should stay empty, and the yellow runs along it. The part must be clear in 20 seconds to a person who knows nothing about payments, so it has no name of a column or a function. The whole run, with its limits, is on [its own page](../examples/retry-failed-payments.md).

The parts behind it answer questions: why a reviewer alone is not enough, where a person can stand, what leaves the machine, and who BRT is for.

- **Yellow is what a person has to look at.** In the first run that is the half cent, then the person. In the second run it is the charge that should never happen. After the visitor approves the first change, the half cent loses its yellow, because nobody has to look any more.
- **Green means approved by a person.** It appears after the click on "Approve and keep", and in the logo.
- **Cobalt is where the run is now.** Pale blue is what is done.

## What must stay true

Every fact in the two stories comes from a recorded run: `scripts/brand/recorded-run.json` on the sample repo, and `scripts/brand/stopped-run.json` on `examples/shop-orders`. `packages/testkit/src/landing.test.ts` compares `run.ts` with them. Do not change a number, a quote or a line of code by hand: record another run and replace both files.

The other statements repeat the guides. When a guide changes, look at the page too:

| Part of the page | Source |
|---|---|
| Prepare, Build, Check, Review | [Ticket runs](../guides/ticket-runs.md) |
| You, and the pictures of the evaluation page | [Evaluate a run](../guides/evaluate-a-run.md) |
| Why not just use an AI reviewer | [Ticket runs](../guides/ticket-runs.md), [Evaluate a run](../guides/evaluate-a-run.md) and the note of the recorded review. The first line shows a common setup without BRT, no product |
| 41 of 41 tests pass | [A harder example](../examples/retry-failed-payments.md). That Kim pays twice comes from our own check after the run, `examples/shop-orders-check/extra/replaced-order.js` |
| The order of the runs on the Board | [Evaluate a run](../guides/evaluate-a-run.md), at the top |
| Also before the code | [Approve a plan first](../guides/plan-first.md) |
| Only when a rule stops it | [Automatic delivery](../guides/automatic-delivery.md) |
| What leaves your machine? | [Security model](../reference/security.md), [Compared with other tools](../comparison.md) |
| Is BRT for you? | A short form of [Is BRT for you?](../is-brt-for-you.md). `docs.test.ts` keeps that page and `README.md` the same |
| Start with one ticket | [Quick start](../guides/quick-start.md), and the commands of `README.md`. The cost of the discount run is in its recording, the cost of the payment run in the table of [A harder example](../examples/retry-failed-payments.md#the-run) |

The page has no users, quotes, logos or numbers that we did not measure, and it names no other product.

The second story must never say that BRT finds every mistake or prevents a double payment. The review found this one, and in another run it missed the same one: the page says both.

Say each thing once. The page has about 1,050 visible words, and a new part should replace another one.

## Another recorded run

To replace one of the two runs, or to add one, you need:

1. Its recording, as `scripts/brand/<name>.json`, in the form of the two that are there. Remove `agent_context` when it holds the files of a real team, and look for names, addresses and paths before you commit it.
2. Its facts in `run.ts`: a `RecordedRun` for a run that ended as planned, a `StoppedRun` for one that BRT stopped. `landing.test.ts` compares both with the recording, and a `RecordedRun` must have no blocker.
3. Its pictures in `landing()` of `capture.mjs`, made with `recorded("<name>.json", ...)`.
4. A component for its part of the page.

## Rules for the look

- All styles stand under `.ld`. VitePress puts the styles of the whole site into one file, so a rule outside `.ld` changes the documentation too.
- The colours, marks and proportions are those of the web app, see [Design of the web UI](ui-design.md).
- The small bar with "Quick start" comes when the buttons of the first screen have left the window. It has a place of its own at the top, takes the ground of the part under it, and never takes the focus. Headings and buttons keep its height free when they are scrolled into view.
- An animation shows something that happens in BRT. It follows the scrollbar or a click, it ends, and the page is complete without it. No text waits for an animation to become readable, apart from the questions of "You", which open together with their ground.
- No gradient, no blur, no soft shadow, no text in capitals, no movement that follows the pointer, nothing that changes the scrolling, no loop.
- Plain words. `check-landing.mjs` has a list of words that say nothing.

The page must also work with the keyboard alone, with reduced motion, without JavaScript, at 320 pixels, with 200 % zoom, and on paper, where it has no pictures. In a browser without `animation-timeline: view()` everything is shown in its last state.

## Limits

`npm run check` in `docs/` tests the built page, and CI runs it after the build.

| What | Limit |
|---|---|
| First load, compressed, without the pictures | 200 KB |
| The script of the page, compressed | 13 KB |
| The pictures that one visitor loads | 250 KB |
| Requests to other servers | 0 |

It also looks for dead links, a missing size or text of a picture, rules outside `.ld`, and the points of the list above that a program can find.

## The public address

`DOCS_ADDRESS` is the full address of the website, with a slash at the end. The default is the address on GitHub Pages. Only the tags for search engines and for shared links use it. `DOCS_BASE` is the folder on that address:

```sh
DOCS_ADDRESS=https://docs.example.com/ DOCS_BASE=/ npm run build
```

`docs.yml` builds the public site with `DOCS_BASE=/brt-orchestrator/`.

## New pictures

Make the pictures again when the evaluation page or the Board looks different:

```sh
ONLY=landing,example,share node scripts/brand/capture.mjs
```

[`scripts/brand/README.md`](../../scripts/brand/README.md) lists what this needs. The evaluation page and the Board show the recorded runs in the real web app. Each picture has a file for phones and one for larger windows, the question also one for tablets and for each theme. A browser loads only the one it shows.
