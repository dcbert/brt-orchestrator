/* global process, console, window, document, localStorage, setTimeout, fetch */
// Makes the screenshots and the frames of the demo animation in docs/assets.
// See scripts/brand/README.md. Uses only the mock orchestrator and the fleet lab: no real server, no real data.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const env = process.env;
const need = (name) => {
  if (!env[name]) {
    console.error(`Set ${name}. See scripts/brand/README.md.`);
    process.exit(2);
  }
  return env[name];
};
const pwPath = need("PLAYWRIGHT_CORE");
const chromeBin = need("CHROME_BIN");
const OUT = resolve(env.BRAND_OUT ?? join(ROOT, "docs/assets"));
const LANDING = env.BRAND_OUT ? join(OUT, "landing") : join(ROOT, "docs/public/landing");
const TMP = resolve(env.BRAND_TMP ?? join(ROOT, ".brt/brand"));
const MOCK_PORT = Number(env.MOCK_PORT ?? 7491);
const WEB_PORT = Number(env.WEB_PORT ?? 5287);
const ONLY = env.ONLY ? new Set(env.ONLY.split(",")) : null;
const want = (name) => !ONLY || ONLY.has(name);
// "dark" is Night. The 3D scenes and so the animation are on Night in both.
const THEME = env.BRAND_THEME === "light" ? "light" : "dark";
// Real GPU rendering looks better in the 3D views; BRAND_GL=swiftshader works on a machine without one.
const GL_ARGS =
  env.BRAND_GL === "swiftshader" ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : ["--use-angle=gl", "--enable-gpu", "--ignore-gpu-blocklist"];
const MAX_PNG_BYTES = 340_000;

const pwEntry = existsSync(join(pwPath, "index.mjs")) ? join(pwPath, "index.mjs") : pwPath;
const { chromium } = await import(pathToFileURL(pwEntry).href);

const VIEW = { width: 1600, height: 1000 };
const BASE = `http://localhost:${WEB_PORT}`;
const children = [];
let stopping = false;

function start(name, cmd, args, options) {
  const child = spawn(cmd, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  child.on("exit", (code) => {
    if (!stopping && code !== 0) console.error(`${name} exited with ${code}:\n${log}`);
  });
  children.push(child);
  return child;
}

async function waitFor(url, what) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${what} did not answer on ${url}`);
}

function stopAll() {
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
}
process.on("exit", stopAll);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

// A server that already listens would be pictured in place of the one started here.
async function serve(mockPort, webPort, mockEnv) {
  const base = `http://localhost:${webPort}`;
  const health = `http://127.0.0.1:${mockPort}/api/health`;
  for (const [url, name] of [
    [health, "MOCK_PORT"],
    [`${base}/`, "WEB_PORT"],
  ]) {
    if (await fetch(url).then(() => true, () => false)) {
      console.error(`Something already answers on ${url}. Set ${name} to a free port.`);
      process.exit(2);
    }
  }
  // MOCK_AUTO_DELIVER_MS=0 and MOCK_PR_MS=0 keep the seeded states still while the pictures are taken.
  start("mock", process.execPath, ["packages/web/dev/mock-server.ts"], {
    cwd: ROOT,
    env: { ...env, PORT: String(mockPort), MOCK_SEED: "1", MOCK_AUTH: "1", MOCK_AUTO_DELIVER_MS: "0", MOCK_PR_MS: "0", ...mockEnv },
  });
  start("vite", process.execPath, [join(ROOT, "node_modules/vite/bin/vite.js"), "--port", String(webPort), "--strictPort", "--bypass-lock"], {
    cwd: join(ROOT, "packages/web"),
    env: { ...env, BRT_SERVER: `http://127.0.0.1:${mockPort}` },
  });
  await waitFor(health, "the mock server");
  await waitFor(`${base}/`, "vite");
}

// MOCK_SEED=1: runs at every station on seven machines. MOCK_AUTH=1: the login page, token "mock-token".
await serve(MOCK_PORT, WEB_PORT, {});

mkdirSync(join(OUT, "screenshots"), { recursive: true });
mkdirSync(TMP, { recursive: true });

// Full colour when it is small enough, else 256 colours. No dithering: on the dark background it shows as noise.
function savePng(raw, file, width, height) {
  const resize = ["-filter", "Lanczos", "-resize", `${width}x${height}!`];
  execFileSync("magick", [raw, ...resize, "-strip", "-define", "png:compression-level=9", file]);
  if (statSync(file).size > MAX_PNG_BYTES) {
    execFileSync("magick", [raw, ...resize, "-strip", "-dither", "None", "-colors", "256", "-define", "png:compression-level=9", `PNG8:${file}`]);
  }
  console.log(`${file.slice(ROOT.length + 1)}  ${width}x${height}  ${statSync(file).size} bytes`);
}

const browser = await chromium.launch({ executablePath: chromeBin, args: GL_ARGS });
const t0 = Date.now();
try {
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 2, colorScheme: THEME });
  await ctx.addInitScript((theme) => localStorage.setItem("brt.theme", theme), THEME);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.error("page error:", String(e)));
  const wait = (ms) => page.waitForTimeout(ms);
  const shot = async (name, clip) => {
    const raw = join(TMP, `${name}.raw.png`);
    // The pointer of the last click would light a row.
    await page.mouse.move(2, 2);
    await wait(300);
    await page.screenshot({ path: raw, ...(clip ? { clip } : {}) });
    const w = clip ? clip.width : VIEW.width;
    const h = clip ? clip.height : VIEW.height;
    // Shots are taken at device scale 2 and saved at 1600 px wide: sharper text than a scale 1 shot.
    const scale = 1600 / w;
    savePng(raw, join(OUT, "screenshots", `${name}.png`), Math.round(w * scale), Math.round(h * scale));
  };
  const open = async (hash, selector, settle = 1200) => {
    await page.goto(`${BASE}/#/${hash}`);
    await page.waitForSelector(selector);
    await wait(settle);
  };

  await page.goto(`${BASE}/#/board`);
  await page.waitForSelector("#access-token");
  if (want("login")) {
    await page.fill("#access-token", "mock-token");
    await page.locator("#access-token").blur();
    await wait(300);
    await shot("login", { x: 240, y: 150, width: 1120, height: 700 });
  }
  await page.fill("#access-token", "mock-token");
  await page.click("button:has-text('Log in')");
  await page.waitForSelector("[data-testid=board]");

  if (want("board")) {
    await open("board", "[data-testid=board]");
    await shot("board");
  }

  if (want("fleet-scene")) {
    await open("scene", ".brt-fleet-legend", 4500);
    await shot("fleet-scene");
  }

  if (want("fleet")) {
    await open("fleet", "[data-machine-id]", 1000);
    await shot("fleet");
  }

  // The steps below show the run page.

  // A prompt run with subagents; the drill-down shows the Explore agent that started its own subagent.
  if (want("run-graph")) {
    await open("runs/run-005?tab=graph&node=run-005-a2", "[data-testid=graph] .react-flow__node", 1500);
    await page.getByRole("button", { name: "Zoom in" }).click();
    // The panel follows its last line, which would cut the first one.
    await page.getByText("Entry point:").last().evaluate((el) => {
      let box = el;
      while (box.parentElement && !(box.scrollTop > 0)) box = box.parentElement;
      box.scrollTop -= 14;
    });
    await page.mouse.move(VIEW.width / 2, VIEW.height - 4);
    await wait(600);
    await shot("run-graph");
  }

  // A run that is still at work: rings on the working agents.
  if (want("run-scene")) {
    await open("runs/run-032?tab=scene", ".brt-scene canvas", 4000);
    await shot("run-scene");
  }

  // The evaluation of a ticket run in a narrow window, cut below the top bar, so the question stays readable in the README
  // and in the picture for posts.
  if (want("post-evaluate")) {
    await page.setViewportSize({ width: 880, height: 560 });
    await open("runs/run-020?tab=evaluate", "[data-testid=evaluation]", 1500);
    await page.mouse.move(876, 556);
    await wait(400);
    const top = await page.evaluate(() => document.querySelector("#root header").getBoundingClientRect().bottom);
    const raw = join(TMP, "post-evaluate.raw.png");
    await page.screenshot({ path: raw, clip: { x: 0, y: top, width: 880, height: 380 } });
    savePng(raw, join(OUT, "screenshots", "post-evaluate.png"), 1760, 760);
    await page.setViewportSize(VIEW);
  }

  if (want("terminal-run")) {
    await open("runs/term-21bd04", "[data-testid=read-only-line]", 1500);
    await shot("terminal-run");
  }

  if (["automatic-board", "automatic-evidence", "automatic-settings"].some(want)) await automatic(browser);

  if (want("landing")) await landing(browser);

  if (want("example")) await example(browser);

  if (want("share")) await share(browser);

  if (want("demo")) await demo(browser);
} finally {
  await browser.close();
  stopAll();
}
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s (browser part)`);

// The pictures of the automatic delivery guide need a second mock with automatic delivery on, so that the other
// pictures have no strip about it.
async function automatic(browser) {
  await serve(MOCK_PORT + 1, WEB_PORT + 1, { MOCK_AUTO_ON: "1" });
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 2, colorScheme: THEME });
  await ctx.addInitScript((theme) => localStorage.setItem("brt.theme", theme), THEME);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.error("page error:", String(e)));
  const base = `http://localhost:${WEB_PORT + 1}`;
  const shot = async (name) => {
    await page.mouse.move(VIEW.width - 4, VIEW.height - 4);
    await page.waitForTimeout(800);
    const raw = join(TMP, `${name}.raw.png`);
    await page.screenshot({ path: raw });
    savePng(raw, join(OUT, "screenshots", `${name}.png`), VIEW.width, VIEW.height);
  };
  await page.goto(`${base}/#/board`);
  // A named user, so that the mark "looked at" has a name.
  await page.fill("#access-token", "mock-user");
  await page.click("button:has-text('Log in')");
  await page.waitForSelector("[data-testid=board]");

  if (want("automatic-board")) {
    await page.goto(`${base}/#/board?automatic=all`);
    await page.waitForSelector("[data-testid=board]");
    await shot("automatic-board");
  }

  if (want("automatic-evidence")) {
    await page.goto(`${base}/#/runs/auto-1?tab=evaluate`);
    await page.click("[data-testid=mark-looked-at]");
    await page.waitForSelector("[data-testid=looked-at-by]");
    await page.locator("[data-testid=automatic-evidence]").evaluate((el) => {
      // So that the sentence after the list is not cut at the end of the picture.
      el.style.scrollMarginTop = "14px";
      el.scrollIntoView({ block: "start" });
    });
    await shot("automatic-evidence");
  }

  if (want("automatic-settings")) {
    await page.goto(`${base}/#/settings?section=auto-delivery`);
    const row = page.locator('[data-testid="auto-row-repo:billing"]');
    await row.getByRole("button", { name: /Conditions, deliveries, machines and log/ }).click();
    const list = page.locator("[data-testid=auto-deliveries]");
    await list.waitFor();
    await list.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shot("automatic-settings");
  }
  await ctx.close();
}

async function login(page) {
  await page.goto(`${BASE}/#/board`);
  await page.fill("#access-token", "mock-token");
  await page.click("button:has-text('Log in')");
  await page.waitForSelector("[data-testid=board]");
}

function saveWebp(raw, file, quality) {
  execFileSync("magick", [raw, "-strip", "-quality", quality, "-define", "webp:method=6", "-define", "webp:use-sharp-yuv=true", file]);
  console.log(`${file.slice(ROOT.length + 1)}  ${statSync(file).size} bytes`);
}

function shown(page, name) {
  return page.getByRole("button", { name }).filter({ visible: true }).first();
}

// The real pages with one recorded run: only the feed and the evidence come from its file.
function recorded(file, address, ready) {
  return async (page) => {
    const { run, evidence, capabilities, stage_events } = JSON.parse(readFileSync(join(ROOT, "scripts/brand", file), "utf8"));
    // 14 seconds after the end of the run, so that "Waits" does not count from the day of the recording.
    await page.clock.setSystemTime(new Date(Date.parse(run.waits_since ?? run.updated_at) + 14_000));
    await page.routeWebSocket(/./, (ws) => {
      const server = ws.connectToServer();
      let machine;
      ws.onMessage((text) => {
        const frame = JSON.parse(text);
        if (stage_events === undefined || frame.type !== "subscribe" || frame.run_id !== run.id) return server.send(text);
        for (const event of stage_events) ws.send(JSON.stringify({ type: "event", event }));
        ws.send(JSON.stringify({ type: "subscribed", run_id: run.id }));
      });
      server.onMessage((text) => {
        const frame = JSON.parse(text);
        if (frame.type === "machine") machine ??= { ...frame, machine: { ...frame.machine, id: run.machine_id, hostname: run.machine_id, doctor: undefined, ...(capabilities && { capabilities }) } };
        if (frame.type === "ready") for (const f of [machine, { type: "run", run }]) ws.send(JSON.stringify(f));
        if (frame.type === "ready" || frame.type === "settings") ws.send(text);
      });
    });
    await page.route(`**/api/runs/${run.id}/evidence*`, (r) => r.fulfill({ json: evidence }));
    await login(page);
    await page.goto(`${BASE}/#/${address(run)}`);
    await ready(page);
  };
}

// The pictures of docs/examples/retry-failed-payments.md: the stop and the end of the recorded run of that page.
async function example(browser) {
  const evaluation = (run) => `runs/${run.id}?tab=evaluate`;
  const pages = {
    stopped: recorded("stopped-run.json", evaluation, async (page) => {
      await shown(page, /Blocker finding: /).click();
      await shown(page, "Seen").waitFor();
      // The last line of the list would be cut.
      await shown(page, /^3\. Decide/).evaluate((el) => el.scrollIntoView({ block: "nearest" }));
    }),
    kept: recorded("kept-run.json", evaluation, (page) => shown(page, "Download the change").waitFor()),
  };
  for (const theme of ["light", "dark"])
    for (const [name, prepare] of Object.entries(pages)) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme, reducedMotion: "reduce" });
      await ctx.addInitScript((t) => localStorage.setItem("brt.theme", t), theme);
      const page = await ctx.newPage();
      page.on("pageerror", (e) => console.error("page error:", String(e)));
      await prepare(page);
      await page.mouse.move(2, 300);
      await page.waitForTimeout(800);
      const raw = join(TMP, `example-${name}-${theme}.raw.png`);
      await page.screenshot({ path: raw });
      saveWebp(raw, join(OUT, "screenshots", `example-${name}-${theme}.webp`), "82");
      await ctx.close();
    }
}

// The pictures of the start page of the website. The evaluation shows the recorded run of scripts/brand/recorded-run.json:
// the page is the real one, and the feed and the evidence come from the file. The Board shows the seven runs of the mock
// that the page draws above the picture.
async function landing(browser) {
  mkdirSync(LANDING, { recursive: true });

  // `clip`: only the part from this line down, so that a small window shows the question and not the menu.
  const picture = async (theme, view, name, prepare) => {
    const ctx = await browser.newContext({ viewport: { width: view.width, height: view.height }, deviceScaleFactor: 2, colorScheme: theme, reducedMotion: "reduce" });
    await ctx.addInitScript((t) => localStorage.setItem("brt.theme", t), theme);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => console.error("page error:", String(e)));
    await prepare(page);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(800);
    const raw = join(TMP, `landing-${name}.raw.png`);
    const top = view.clip === undefined ? 0 : Math.round((await page.locator(view.clip).boundingBox()).y);
    await page.screenshot({ path: raw, clip: { x: 0, y: top, width: view.width, height: view.height - top } });
    const file = join(LANDING, `${name}.webp`);
    console.log(`${view.width * 2}x${(view.height - top) * 2}`);
    saveWebp(raw, file, "60");
    await ctx.close();
  };
  // The first question of the run with the half cent.
  const question = recorded("recorded-run.json", (run) => `runs/${run.id}?tab=evaluate`, async (page) => {
    const start = shown(page, /^Start: /);
    await page.waitForTimeout(1500);
    if (await start.isVisible()) await start.click();
    await shown(page, "Accept").waitFor();
  });
  const PHONE = { size: "-phone", width: 340, clip: "main" };
  for (const theme of ["light", "dark"])
    for (const view of [{ size: "", width: 940, height: 560 }, { size: "-tablet", width: 680, height: 580 }, { ...PHONE, height: 720 }]) await picture(theme, view, `cent-question-${theme}${view.size}`, question);

  // The Board when BRT had stopped the other run. That part of the page is on Night in both themes.
  const board = recorded("stopped-run.json", () => "board", (page) => page.getByText("Decide what happens").filter({ visible: true }).first().waitFor());
  for (const view of [{ size: "", width: 680, height: 610 }, { ...PHONE, height: 846 }]) await picture("dark", view, `payments-board${view.size}`, board);
}

// The picture for shared links of the start page, 1200x630. It borrows the fonts of the web app.
async function share(browser) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 2 });
  await page.goto(`${BASE}/`);
  const logo = readFileSync(join(ROOT, "docs/assets/logo.svg"), "utf8");
  const headline = /^ {2}text: "(.+)"$/m.exec(readFileSync(join(ROOT, "docs/index.md"), "utf8"))?.[1] ?? "";
  const [first, second] = headline.split(/(?<=\.) /).map((text) => text.replace(/(?<= it| is) /g, "\u00a0"));
  await page.evaluate(
    async ([logo, first, second]) => {
      document.head.insertAdjacentHTML(
        "beforeend",
        `<style>
          body { margin: 0; overflow: hidden; color: #14206b; background: #edf0fa; }
          #share { position: relative; width: 1200px; height: 630px; font: 800 84px/0.98 "Figtree Variable"; letter-spacing: -0.042em; }
          #share > * { position: absolute; }
          .logo { top: 52px; left: 60px; }
          .logo svg { width: 270px; height: auto; }
          h1 { top: 142px; left: 60px; width: 680px; margin: 0; font: inherit; }
          h1 span { display: block; }
          .sum { top: 303px; right: 60px; display: flex; align-items: center; font: 650 132px/1 "Red Hat Mono Variable"; letter-spacing: -0.075em; }
          .sum b { display: flex; align-items: center; justify-content: center; box-sizing: border-box; width: 153px; height: 153px; padding-right: 38px; margin-left: 16px; font-weight: 650; letter-spacing: -0.12em; background: #ffb81f; border-radius: 25%; }
          .rule { top: 280px; right: 60px; width: 396px; height: 4px; background: #14206b; }
          .band { top: 530px; right: 0; bottom: -40px; left: 74px; border: solid #b3bdea; border-width: 28px 0 0 28px; border-top-left-radius: 84px; }
        </style>`,
      );
      document.body.innerHTML = `<div id="share"><div class="logo">${logo}</div><h1><span>${first}</span><span>${second}</span></h1><i class="rule"></i><div class="sum">112<b>.5</b></div><i class="band"></i></div>`;
      await Promise.all([document.fonts.load('800 84px "Figtree Variable"'), document.fonts.load('650 132px "Red Hat Mono Variable"')]);
    },
    [logo, first, second],
  );
  await page.waitForTimeout(300);
  const raw = join(TMP, "share.raw.png");
  await page.screenshot({ path: raw });
  savePng(raw, env.BRAND_OUT ? join(OUT, "share.png") : join(ROOT, "docs/public/share.png"), 1200, 630);
  await page.close();
}

// Frames of the demo animation, from the fleet lab with a fake clock: the same frames on every run.
// Story: the fleet at work; a run starts to need you and its beam appears; a click flies to its machine; back.
async function demo(browser) {
  const FPS = 12;
  const frameMs = 1000 / FPS;
  const dir = join(TMP, "demo-frames");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1200, height: 750 }, deviceScaleFactor: 1 });
  await page.emulateMedia({ colorScheme: THEME });
  await page.clock.install();
  // seed 3 at 8x: a run moves to "to evaluate" about 2 s into the clip.
  await page.goto(`${BASE}/dev/fleet-lab.html?live=1&machines=7&runs=36&needs=2&seed=3&speed=8`);
  await page.addStyleTag({ content: "#root > div > header { display: none !important; }" });
  await page.clock.runFor(6500);
  // Some layout work runs on real frames, not on the fake clock: let both move on until the camera is still,
  // so the first frame matches the last one.
  for (let i = 0; i < 20; i++) {
    await page.clock.runFor(frameMs);
    await page.waitForTimeout(40);
  }
  const needs = () =>
    page.evaluate(() =>
      (window.__brtFleetDebug?.state?.clusters ?? []).filter((c) => c.state === "to_evaluate" || c.state === "needs_attention").map((c) => ({ run: c.runId, machine: c.machineId })),
    );
  const before = new Set((await needs()).map((n) => n.run));
  let n = 0;
  const frames = async (count) => {
    for (let i = 0; i < count; i++) {
      await page.clock.runFor(frameMs);
      await page.screenshot({ path: join(dir, `f${String(n++).padStart(4, "0")}.png`) });
    }
  };
  // Until the new beam shows, at most 5 s, then hold it a moment.
  let target = null;
  for (let i = 0; i < 5 * FPS && !target; i++) {
    await frames(1);
    target = (await needs()).find((x) => !before.has(x.run)) ?? null;
  }
  if (!target) throw new Error("no run started to need the user; change the seed of the demo");
  await frames(Math.round(1.3 * FPS));
  // Click the platform of that machine, at a point where the click hits the machine and not a run.
  const point = await page.evaluate((id) => {
    const hook = window.__brtFleetDebug;
    const canvas = document.querySelector("canvas");
    const p = hook?.project?.(`machine:${id}`);
    if (!hook?.pick || !canvas || !p) return null;
    const r = canvas.getBoundingClientRect();
    for (let radius = 0; radius < 140; radius += 8) {
      for (let a = 0; a < 16; a++) {
        const x = p[0] + radius * Math.cos((a / 16) * 2 * Math.PI);
        const y = p[1] + radius * 0.5 * Math.sin((a / 16) * 2 * Math.PI);
        if (hook.pick(x, y) === `machine:${id}`) return [r.left + x, r.top + y];
      }
    }
    return null;
  }, target.machine);
  if (!point) throw new Error(`no free point on machine ${target.machine}`);
  await page.mouse.move(point[0], point[1]);
  await frames(Math.round(0.4 * FPS));
  await page.mouse.click(point[0], point[1]);
  // Onto the bar below the canvas, so no hover card covers the machine.
  await page.mouse.move(1100, 740);
  await frames(Math.round(2.8 * FPS));
  await page.click("button:has-text('Whole fleet')");
  await frames(Math.round(2.6 * FPS));
  await page.close();
  console.log(`demo: ${n} frames at ${FPS} fps in ${dir}; run scripts/brand/gif.sh next`);
}
