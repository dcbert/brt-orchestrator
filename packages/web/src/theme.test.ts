// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DARK_SYSTEM, setTheme, THEME_KEY, themeChoice, themeOf, watchTheme } from "./theme.ts";

const firstPaint = readFileSync(join(import.meta.dirname, "../public/theme.js"), "utf8");
const page = readFileSync(join(import.meta.dirname, "../index.html"), "utf8");

let systemDark = false;
let onSystem: (() => void)[] = [];
let stop: (() => void) | null = null;
const isDark = () => document.documentElement.classList.contains("dark");

beforeEach(() => {
  systemDark = false;
  onSystem = [];
  localStorage.clear();
  document.documentElement.className = "";
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === DARK_SYSTEM && systemDark;
    },
    addEventListener: (_: string, f: () => void) => onSystem.push(f),
    removeEventListener: (_: string, f: () => void) => (onSystem = onSystem.filter((x) => x !== f)),
  }));
  setTheme("system");
});
afterEach(() => {
  stop?.();
  stop = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the theme", () => {
  it("follows the system until the person chooses, also when the system changes while the page is open", () => {
    stop = watchTheme();
    expect(themeChoice()).toBe("system");
    expect(isDark()).toBe(false);
    systemDark = true;
    for (const f of onSystem) f();
    expect(isDark()).toBe(true);
  });

  it("keeps the choice of the person in this browser, whatever the system says", () => {
    stop = watchTheme();
    setTheme("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(isDark()).toBe(true);
    setTheme("light");
    systemDark = true;
    for (const f of onSystem) f();
    expect(isDark()).toBe(false);
    setTheme("system");
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    expect(isDark()).toBe(true);
  });

  it("follows a choice made in another tab", () => {
    stop = watchTheme();
    localStorage.setItem(THEME_KEY, "dark");
    window.dispatchEvent(new StorageEvent("storage", { key: THEME_KEY }));
    expect(isDark()).toBe(true);
  });

  it("works for the open page when the browser blocks its storage", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    setTheme("dark");
    expect(isDark()).toBe(true);
  });
});

describe("the first paint", () => {
  const run = () => (0, eval)(firstPaint) as unknown;

  it.each([
    [null, false],
    [null, true],
    ["light", true],
    ["dark", false],
    ["other", true],
  ])("sets the same theme as the app for the stored choice %s and a dark system %s", (stored, dark) => {
    systemDark = dark;
    if (stored !== null) localStorage.setItem(THEME_KEY, stored);
    document.documentElement.className = "";
    run();
    expect(isDark()).toBe(themeOf(themeChoice()) === "dark");
  });

  it("runs before the page is drawn, from a file: the page has no inline script", () => {
    const scripts = [...page.matchAll(/<script([^>]*)>([^<]*)<\/script>/g)];
    expect(scripts[0]?.[1]).toContain('src="/theme.js"');
    expect(scripts[0]?.[1]).not.toMatch(/defer|async|module/);
    expect(page.indexOf("/theme.js")).toBeLessThan(page.indexOf("</head>"));
    for (const s of scripts) expect(s[2]?.trim()).toBe("");
  });
});
