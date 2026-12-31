// Opens every run of a running web UI in a narrow window and names what is wider than the window, and text that has so
// little room that it stands in a column of single letters.
//
//   PLAYWRIGHT_CORE=<path>/playwright-core CHROME_BIN=<path>/chrome node packages/web/dev/overflow-check.ts http://127.0.0.1:5273
//
// The mock server has a run in every state. WIDTH is 390 if not set; LOGIN is the token of a mock with a login; TABS is a
// comma-separated list of views, "" is the view a run opens on.
import { createRequire } from "node:module";
import { RUN_TABS } from "../src/route.ts";

interface Page {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goto(url: string): Promise<unknown>;
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(fn: () => T): Promise<T>;
  close(): Promise<void>;
}
interface Browser {
  newContext(): Promise<{ request: { post(url: string, options: object): Promise<{ ok(): boolean }>; get(url: string): Promise<{ json(): Promise<unknown> }> }; newPage(): Promise<Page> }>;
  close(): Promise<void>;
}

const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. See the first lines of this file.`);
  return value;
};

const base = (process.argv[2] ?? "http://127.0.0.1:5273").replace(/\/$/, "");
const width = Number(process.env.WIDTH ?? 390);
const tabs = process.env.TABS === undefined ? ["", ...RUN_TABS.filter((t) => t !== "scene")] : process.env.TABS.split(",");
const { chromium } = createRequire(import.meta.url)(need("PLAYWRIGHT_CORE")) as { chromium: { launch(options: object): Promise<Browser> } };

// Text that a scroll box or a cut line holds is not wider than the window.
const tooWide = (): string[] => {
  const held = (e: Element): boolean => {
    for (let x = e.parentElement; x && x !== document.body; x = x.parentElement) {
      const { overflowX } = getComputedStyle(x);
      if (overflowX !== "visible" && x.getBoundingClientRect().right <= innerWidth + 1 && !(overflowX === "auto" && x.scrollWidth > x.clientWidth && x.clientHeight > innerHeight / 3)) return true;
    }
    return false;
  };
  return [...document.querySelectorAll("body *")]
    .filter((e) => e.checkVisibility() && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().right > innerWidth + 1 && !held(e))
    .slice(0, 3)
    .map((e) => `${e.tagName.toLowerCase()} ${Math.round(e.getBoundingClientRect().right)} px "${(e.textContent ?? "").slice(0, 50)}"`);
};

const squeezed = (): string[] =>
  [...document.querySelectorAll("main *")]
    .filter((e) => {
      const own = [...e.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("").trim();
      if (own.length < 4 || !e.checkVisibility()) return false;
      const range = document.createRange();
      range.selectNodeContents(e);
      const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      return lines >= 3 && range.getBoundingClientRect().width < 40 && !e.classList.contains("sr-only");
    })
    .slice(0, 3)
    .map((e) => `${e.tagName.toLowerCase()} squeezed to ${Math.round(e.getBoundingClientRect().width)} px "${(e.textContent ?? "").slice(0, 50)}"`);

const browser = await chromium.launch({ executablePath: need("CHROME_BIN") });
let bad = 0;
let seen = 0;
try {
  const context = await browser.newContext();
  if (process.env.LOGIN) await context.request.post(`${base}/api/login`, { data: { token: process.env.LOGIN }, headers: { origin: base } });
  const listed = (await (await context.request.get(`${base}/api/runs`)).json()) as { runs?: { id: string; state: string }[] } | { id: string; state: string }[];
  const runs = Array.isArray(listed) ? listed : (listed.runs ?? []);
  for (const run of runs) {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 844 });
    for (const tab of tabs) {
      await page.goto(`${base}/#/runs/${run.id}${tab === "" ? "" : `?tab=${tab}`}`);
      const open = await page.waitForSelector("main h1", { timeout: 20_000 }).then(() => true, () => false);
      await page.waitForTimeout(350);
      const wide = open ? [...(await page.evaluate(tooWide)), ...(await page.evaluate(squeezed))] : ["the page did not open"];
      seen += 1;
      if (wide.length === 0) continue;
      bad += 1;
      console.log(`${run.id} (${run.state}) ${tab || "first view"}: ${wide.join("; ")}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`${seen} views at ${width} px, ${bad} wider than the window or squeezed`);
process.exitCode = bad === 0 && seen > 0 ? 0 : 1;
