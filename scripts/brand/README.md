# Brand pictures

These scripts make the pictures in `docs/assets`: the logo files, the social preview, the screenshots and the demo animation. They also make the pictures of the start page of the website, in `docs/public`. They use only the mock orchestrator (`packages/web/dev/mock-server.ts`) and the fleet lab (`packages/web/dev/fleet-lab.html`), so the pictures hold made-up machines and runs and no data from a real server. The exceptions are `recorded-run.json`, `stopped-run.json` and `kept-run.json`, see below.

## Logo, social preview, favicon

`brand.py` makes `logo.svg`, `logo-dark.svg`, `logo-stacked.svg`, `logo-stacked-dark.svg`, `symbol-black.svg`, `symbol-white.svg`, `app-icon.svg`, `social-preview.png` and `packages/web/public/favicon.svg`. The symbol ("The line") and the colours are those of `packages/web/src/styles.css`. All text is set as paths in Figtree (SIL Open Font License 1.1), so the pictures look the same everywhere and need no font. The sentence on the social preview is `SENTENCE` in the script.

The social preview also shows the evaluation page. `brand.py` takes it from `docs/assets/screenshots/post-evaluate.png`, so make that picture first (`ONLY=post-evaluate node scripts/brand/capture.mjs`, see below) when the page changed. GitHub does not read the file: a person uploads it in the settings of the repository.

It needs Python with `fonttools` and `uharfbuzz`, `rsvg-convert`, and the variable font file `Figtree[wght].ttf` from the Figtree project; none of them is a dependency of the repo.

```sh
FIGTREE_TTF=<path>/Figtree.ttf python3 scripts/brand/brand.py
```

The documentation website reads the logo and the favicon from these files. The logo in the web UI is its own component (`components/app/logo.tsx`).

The rest of this page is about the screenshots and the animation.

## What you need

The repo gets no new dependency. Bring these yourself:

- `playwright-core` installed anywhere outside this repo, and a Chromium for it.
- `magick` (ImageMagick 7) and `ffmpeg`.
- `npm ci` done in this repo (the scripts start the mock server and Vite from it).

| Variable | Meaning | Default |
|---|---|---|
| `PLAYWRIGHT_CORE` | Folder of the `playwright-core` package, or its `index.mjs` | required |
| `CHROME_BIN` | Chromium executable | required |
| `BRAND_OUT` | Where the pictures go | `docs/assets`, and `docs/public` for `landing` and `share` |
| `BRAND_TMP` | Raw shots and the frames of the animation | `.brt/brand` (ignored by git) |
| `MOCK_PORT`, `WEB_PORT` | Ports of the mock server and of Vite | `7491`, `5287` |
| `BRAND_GL` | `swiftshader` on a machine without a GPU; the 3D views look better with a GPU | GPU |
| `BRAND_THEME` | `dark` (Night) or `light` | `dark` |
| `ONLY` | Comma list of pictures to make: `login`, `board`, `fleet-scene`, `fleet`, `run-graph`, `run-scene`, `post-evaluate`, `terminal-run`, `automatic-board`, `automatic-evidence`, `automatic-settings`, `landing`, `example`, `share`, `demo` | all |

## Run

From the repository root:

```sh
export PLAYWRIGHT_CORE=<path>/node_modules/playwright-core CHROME_BIN=<path>/chrome
node scripts/brand/capture.mjs    # screenshots and frames of the animation
scripts/brand/gif.sh              # frames to docs/assets/demo.gif
```

`capture.mjs` starts the mock server and Vite as child processes and stops them at the end. The mock runs with:

| Switch | Why |
|---|---|
| `MOCK_SEED=1` | Runs at every station of the Board on seven machines, a terminal session, repo limits |
| `MOCK_AUTH=1` | The login page (token `mock-token`) |
| `MOCK_AUTO_DELIVER_MS=0`, `MOCK_PR_MS=0` | Nothing changes state while the pictures are taken |

The three `automatic-*` pictures of the automatic delivery guide come from a second mock with `MOCK_AUTO_ON=1`, on the two ports after `MOCK_PORT` and `WEB_PORT`.

Screenshots are taken at 1600 x 1000 with device scale 2 and saved at 1600 px wide. A file over 340 kB is saved with 256 colours.

## Pictures of the start page

`landing` makes the pictures in `docs/public/landing`, for phones and for larger windows:

- **The first question on the evaluation page** (`cent-question`), light and dark, with the run of `recorded-run.json`: a real run on the sample repo.
- **The Board with a run that BRT stopped** (`payments-board`), with `stopped-run.json`: a real run on `examples/shop-orders`, at the moment when it stopped. The other rounds of this run are in `examples/shop-orders-check/changes`.

Both files come from the API of BRT, and they are the source of the facts on the start page, see [The website](../../docs/development/website.md). The pages are the real ones: only the feed and the evidence come from the file. The windows are small, so that the text is easy to read on the page and no part is empty. The phone pictures leave out the menu.

`share` makes `docs/public/share.png`, the picture that other sites show next to a link to the start page. It takes the headline from `docs/index.md`.

## Pictures of the harder example

`example` makes the four `example-*` pictures of [A harder example](../../docs/examples/retry-failed-payments.md): the stop, with `stopped-run.json`, and the end after the approval, with `kept-run.json`. Both hold the same real run at two moments. `stage_events` are the starts and ends of its stations, which give the marks in the line of the run. `capabilities` says that the worker ran with Docker Compose, which gives the commands on the page.

## The animation

The animation comes from the fleet lab with a fake clock (Playwright `page.clock`), so every run gives the same frames: the fleet at work, a run starts to need you and its beam appears, a click flies to its machine, "Whole fleet" flies back. `gif.sh` fades the end into the first frame, so the loop does not jump, and makes one 128-colour palette for the whole clip. If a change to the sample data moves the moment a run starts to need you, `capture.mjs` stops with a message: change the seed in it.

Look at every picture before you commit it.
