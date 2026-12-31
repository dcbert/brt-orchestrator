import { PROJECT_COLOURS } from "@brt/protocol";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buttonVariants } from "./button.tsx";

// The browser check of every state is dev/ui-lab.html. These tests keep the parts that a rename, a new value or a
// copied upstream class can break without anyone looking.

const css = readFileSync(new URL("../../styles.css", import.meta.url), "utf8");
const block = (start: string) => {
  const from = css.indexOf(start);
  if (from < 0) throw new Error(`no ${start} in styles.css`);
  return css.slice(from, css.indexOf("\n}", from));
};
const BLOCK = { light: block("@theme static {"), dark: block("\n.dark {") } as const;
type Theme = keyof typeof BLOCK;
const THEMES = Object.keys(BLOCK) as Theme[];

function token(theme: Theme, name: string, prefix = "color"): string {
  const m = new RegExp(`--${prefix}-${name}:\\s*(#[0-9a-f]{6});`).exec(BLOCK[theme]);
  if (!m?.[1]) throw new Error(`no --${prefix}-${name} in the ${theme} theme`);
  return m[1];
}
// need and approved have a darker value for words than for their mark.
const textToken = (theme: Theme, name: string) => token(theme, name, name === "need" || name === "approved" ? "text-color" : "color");

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};
const mix = (a: string, b: string, share: number) => {
  const [x, y] = [channels(a), channels(b)];
  return `#${x.map((v, i) => Math.round(v * share + (y[i] ?? 0) * (1 - share)).toString(16).padStart(2, "0")).join("")}`;
};

const SURFACES = ["floor", "canvas", "surface", "raised", "hover", "pop"] as const;

describe.each(THEMES)("the %s theme", (theme) => {
  // WCAG 1.4.3: 4.5:1 for small text, on every surface it may sit on. 3:1 is only for large text and for non-text.
  it.each(["ink", "fg", "muted", "works", "need", "failed", "approved"])("draws %s text at 4.5:1 or more on every surface", (name) => {
    for (const bg of SURFACES) expect(contrast(textToken(theme, name), token(theme, bg)), bg).toBeGreaterThanOrEqual(4.5);
  });

  // WCAG 1.4.11. idle draws the stations that are not reached.
  it.each(["control", "idle"])("draws the lines of controls and open stations (%s) at 3:1 or more on every surface", (name) => {
    for (const bg of SURFACES) expect(contrast(token(theme, name), token(theme, bg)), bg).toBeGreaterThanOrEqual(3);
  });

  it.each(["works", "failed"])("draws the square of %s at 3:1 or more on every surface", (name) => {
    for (const bg of SURFACES) expect(contrast(token(theme, name), token(theme, bg)), bg).toBeGreaterThanOrEqual(3);
  });

  // The yellow and the green square are lighter than that on a light page, so their glyph carries the shape.
  it.each(["works", "need", "failed", "approved"])("draws the glyph of the %s mark at 4.5:1 or more", (name) => {
    expect(contrast(token(theme, `on-${name}`), token(theme, name))).toBeGreaterThanOrEqual(4.5);
  });

  it("draws the glyph of a passed station at 4.5:1 or more", () => {
    expect(contrast(token(theme, "ink"), token(theme, "past"))).toBeGreaterThanOrEqual(4.5);
  });

  // A project mark is non-text: 3:1 on every surface it sits on, including a hovered row.
  it.each(PROJECT_COLOURS)("draws the project mark %s at 3:1 or more", (colour) => {
    for (const bg of SURFACES) expect(contrast(token(theme, `project-${colour}`), token(theme, bg)), bg).toBeGreaterThanOrEqual(3);
  });

  it("writes the button text at 4.5:1 or more, also on hover", () => {
    const share = Number(/--color-primary-hover:\s*color-mix\(in srgb, var\(--color-ink\) (\d+)%, var\(--color-canvas\)\)/.exec(css)?.[1]) / 100;
    expect(contrast(token(theme, "canvas"), token(theme, "ink"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(theme, "canvas"), mix(token(theme, "ink"), token(theme, "canvas"), share))).toBeGreaterThanOrEqual(4.5);
  });

  it("writes the code colours of a diff at 4.5:1 or more, also on added and removed lines", () => {
    const names = ["foreground", "token-constant", "token-string", "token-comment", "token-keyword", "token-parameter", "token-function", "token-string-expression", "token-punctuation", "token-link"];
    for (const bg of ["canvas", "diff-add", "diff-del"]) for (const name of names) expect(contrast(token(theme, `code-${name}`), token(theme, bg)), `code-${name} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it("writes added and removed lines of a diff at 4.5:1 or more", () => {
    for (const bg of ["diff-add", "diff-del"]) for (const name of ["fg", "ink", "failed", "muted"]) expect(contrast(token(theme, name), token(theme, bg)), `${name} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  // The light is a tint of works behind the stage on bg-raised; at its brightest the text on it (the stage name in fg,
  // the status in works) keeps 4.5:1. Mixed in sRGB here; the browser mixes in oklab.
  it("keeps the text of the current stage at 4.5:1 under the brightest part of the stage light", () => {
    const share = Number(/linear-gradient\(90deg, transparent, color-mix\(in oklab, var\(--color-works\) (\d+)%, transparent\)/.exec(css)?.[1]) / 100;
    const lit = mix(token(theme, "works"), token(theme, "raised"), share);
    expect(contrast(token(theme, "fg"), lit)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(theme, "works"), lit)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("the tokens", () => {
  it("have a value for the dark theme for every colour of the light one", () => {
    const names = (s: string) => [...s.matchAll(/^\s*(--(?:text-)?color-[\w-]+|--shadow-[\w-]+):/gm)].map((m) => m[1] ?? "").sort();
    expect(names(BLOCK.dark)).toEqual(names(BLOCK.light));
  });

  it("are the only place with a colour value: the shadcn/ui names point to them", () => {
    const rest = css.replace(BLOCK.light, "").replace(BLOCK.dark, "");
    expect(rest.replace(/\/\*[\s\S]*?\*\//g, "").match(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(/gi) ?? []).toEqual([]);
  });

  it("have six sizes and three corners", () => {
    const names = (re: RegExp) => [...BLOCK.light.matchAll(re)].map((m) => `${m[1]} ${m[2]}`);
    expect(names(/--text-([a-z]+):\s*([\d.]+rem);/g)).toEqual(["count 0.75rem", "body 0.875rem", "read 1rem", "title 1rem", "lead 1.25rem", "page 1.75rem"]);
    expect(names(/--radius-([a-z]+):\s*([\d.]+rem);/g)).toEqual(["sm 0.25rem", "md 0.5rem", "lg 0.75rem"]);
  });
});

describe("the primitives", () => {
  it("draw a form control with the control line, and the main button in ink", () => {
    expect(css).toMatch(/--input:\s*var\(--color-control\);/);
    expect(css).toMatch(/--primary:\s*var\(--color-ink\);/);
    expect(css).toMatch(/--primary-foreground:\s*var\(--color-canvas\);/);
    const cls = buttonVariants({ variant: "default" });
    expect(cls).toContain("hover:bg-primary-hover");
    expect(cls).not.toMatch(/hover:bg-(hover|raised)\b/);
  });

  it("show the focus with one outline in ink", () => {
    expect(css).toMatch(/:focus-visible\s*\{\s*outline: 2px solid var\(--color-ink\);\s*outline-offset: 2px;/);
  });
});

describe("the fonts", () => {
  it("come from the app with their licence, not from a font server", () => {
    const fonts = [...css.matchAll(/@import "@fontsource-variable\/([\w-]+)";/g)].map((m) => m[1] ?? "");
    expect(fonts).toEqual(["figtree", "red-hat-mono"]);
    for (const font of fonts) {
      expect(existsSync(new URL(`../../../public/licenses/${font}-OFL.txt`, import.meta.url)), font).toBe(true);
      const family = font.replace(/(^|-)([a-z])/g, (_, dash: string, c: string) => (dash ? " " : "") + c.toUpperCase());
      expect(css).toContain(`"${family} Variable"`);
    }
    expect(css).not.toMatch(/fonts\.googleapis|https?:\/\//);
  });
});

describe("motion", () => {
  const reduced = css.split("@media (prefers-reduced-motion: reduce)").slice(1).join("");

  it("stops the open and close animations of the primitives under reduced motion", () => {
    expect(reduced).toMatch(/\[data-slot\],\s*\[data-slot\] \*\s*\{\s*animation: none !important;/);
  });

  it("stops the stage light, the pulse, the spinner and the loading line under reduced motion and in calm mode", () => {
    expect(reduced).toMatch(/\.brt-pulse,\s*\.brt-spin,\s*\.brt-fill,\s*\.brt-stage-light::after\s*\{\s*animation: none;/);
    expect(css).toMatch(/\[data-calm\] \.brt-pulse,\s*\[data-calm\] \.brt-spin,\s*\[data-calm\] \.brt-fill,\s*\[data-calm\] \.brt-stage-light::after\s*\{\s*animation: none;/);
    expect(css).toMatch(/\[data-calm\] \[data-slot\],\s*\[data-calm\] \[data-slot\] \*\s*\{\s*animation: none !important;/);
    expect(css).toMatch(/\[data-calm\] \*\s*\{\s*scroll-behavior: auto !important;\s*transition: none !important;/);
  });

  it("moves the stage light with opacity and transform only", () => {
    const keyframes = css.match(/@keyframes brt-stage-light\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(keyframes).not.toBe("");
    const properties = new Set([...keyframes.matchAll(/([a-z-]+):/g)].map((m) => m[1]));
    expect([...properties].sort()).toEqual(["opacity", "transform"]);
  });
});
