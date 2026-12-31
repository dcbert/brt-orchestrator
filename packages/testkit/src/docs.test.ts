// Keeps the reference pages in docs/ true: every BRT_* variable, /api route, event type and command that the code
// knows must appear in its page, and every relative link in the docs must point to a file and heading that exist.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Event } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { sourceFile, sourceFiles } from "./sources.ts";
import { menu, notBuilt, overview } from "../../../docs/.vitepress/menu.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const doc = (name: string): string => read(`docs/reference/${name}`);

function files(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, dir))) {
    const path = join(dir, name);
    if (name === "node_modules" || name === "dist" || name === "fixtures") continue;
    if (statSync(join(root, path)).isDirectory()) out.push(...files(path, keep));
    else if (keep(path)) out.push(path);
  }
  return out;
}

const isTest = (path: string): boolean => /\.test\.tsx?$/.test(path) || path.endsWith("test-support.ts");
const sources = [
  ...["server", "runner", "web", "protocol"].flatMap((pkg) => files(`packages/${pkg}/src`, (p) => /\.tsx?$/.test(p) && !isTest(p))),
  "packages/web/vite.config.ts",
  ...files("deploy", () => true),
  ...files("scripts", (p) => p.endsWith(".ts") || p.endsWith(".sh")),
];

describe("the sentence about the product", () => {
  const sentence = "Self-hosted web app that runs AI agents on your issues and tickets: your tests check each change, and you approve it before the pull request.";
  const headline = "The agent says it is done. What did it decide without you?";
  // For the hero and the social preview, where the sentence does not fit.
  const short = "AI agents on your issues and tickets: your tests check, you approve.";

  it.each([
    "README.md",
    "AGENTS.md",
    "docs/README.md",
    "docs/.vitepress/config.mts",
    "package.json",
    "packages/web/index.html",
    ".github/workflows/release-images.yml",
  ])("is in %s", (path) => {
    expect(read(path)).toContain(sentence);
  });

  it("starts the README and the docs start page with the headline", () => {
    expect(read("README.md")).toContain(`<b>${headline}</b>`);
    expect(read("docs/index.md")).toContain(`text: "${headline}"`);
  });

  it("has one short form on the docs start page and the social preview", () => {
    expect(read("docs/index.md")).toContain(`tagline: "${short}"`);
    const lines = /^SENTENCE = \("(.+)", "(.+)"\)$/m.exec(read("scripts/brand/brand.py"));
    expect(`${lines?.[1]} ${lines?.[2]}`).toBe(short);
  });
});

describe("docs/reference", () => {
  it("configuration.md names every BRT_ variable the code reads", () => {
    const names = new Set(sources.flatMap((path) => read(path).match(/\bBRT_[A-Z0-9_]*[A-Z0-9]\b/g) ?? []));
    const page = doc("configuration.md");
    expect([...names].filter((name) => !page.includes(`\`${name}\``)).sort()).toEqual([]);
  });

  it("rest-api.md names every /api route of the server", () => {
    // main.ts has commands, not routes; a property named action, as in a log line, is not a route either.
    const main = sourceFile("server", "main.ts");
    const server = sourceFiles("server").filter((path) => path !== main).map((path) => readFileSync(path, "utf8")).join("\n");
    const resources = [...new Set([...server.matchAll(/(?<![.\w])resource (?:===|!==) "([\w-]+)"/g)].map((m) => `/api/${m[1]}`))];
    const actions = [...new Set([...server.matchAll(/(?<![.\w])action === "([\w-]+)"/g)].map((m) => `/${m[1]}`))];
    const page = doc("rest-api.md");
    // The number of names the server has: fewer means that this test no longer reads all routes.
    expect(resources.length).toBeGreaterThanOrEqual(14);
    expect(actions.length).toBeGreaterThanOrEqual(21);
    expect([...resources, ...actions].filter((route) => !page.includes(route))).toEqual([]);
  });

  it("events.md names every event type", () => {
    const types = Event.options.map((option) => option.shape.type.value);
    const page = doc("events.md");
    expect(types.filter((type) => !page.includes(`\`${type}\``))).toEqual([]);
  });

  it("cli.md names every command of the server and the runner", () => {
    const commands = ["packages/server/src/main.ts", "packages/runner/src/main.ts"].flatMap((path) =>
      [...read(path).matchAll(/command === "([\w-]+)"/g)].map((m) => m[1] as string),
    );
    const page = doc("cli.md");
    expect(commands.length).toBeGreaterThan(2);
    expect(commands.filter((command) => !page.includes(` ${command}`))).toEqual([]);
  });

  it("cli.md names every option of the runner installer", () => {
    const options = new Set([...read("deploy/install-runner.sh").matchAll(/^\s+(--[\w-]+(?:\|--[\w-]+)*)\)/gm)].flatMap((m) => (m[1] as string).split("|")));
    const page = doc("cli.md");
    expect(options.size).toBeGreaterThan(8);
    expect([...options].filter((option) => !page.includes(`\`${option}`))).toEqual([]);
  });
});

describe("the menu of the documentation website", () => {
  const listed = menu.flatMap((group) => group.items.map((item) => item.link));
  const page = (link: string): string => (link === overview ? "README.md" : `${link.slice(1)}.md`);
  const built = files("docs", (p) => p.endsWith(".md"))
    .map((p) => relative("docs", p))
    .filter((p) => p !== "index.md" && !notBuilt.some((pattern) => pattern.test(p)));

  it("has every page once and nothing else", () => {
    expect(listed.map(page).sort()).toEqual(built.sort());
  });

  // VitePress looks for dead links only in the text of a page, not in the front matter.
  it("covers the links of the landing page", () => {
    const links = [...read("docs/index.md").matchAll(/^\s+link: (\S+)$/gm)].map((m) => m[1] as string);
    expect(links.length).toBeGreaterThan(2);
    expect(links.filter((link) => !listed.includes(link))).toEqual([]);
  });
});

// GitHub's heading ids: lower case, punctuation other than "-" and "_" dropped, spaces to "-".
const slug = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const match of markdown.replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6} (.+)$/gm)) {
    const base = slug(match[1] as string);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    out.add(count === 0 ? base : `${base}-${count}`);
  }
  return out;
}

// The website is built with VitePress, which reads {{ }} outside a fenced block as a Vue expression.
describe("pages of the documentation website", () => {
  it("have no {{ outside a fenced block", () => {
    const pages = files("docs", (path) => path.endsWith(".md"));
    expect(pages.filter((page) => read(page).replace(/^([ \t]*)```[\s\S]*?^\1```/gm, "").includes("{{"))).toEqual([]);
  });
});

describe("links in the docs", () => {
  const pages = ["README.md", ...files("docs", (p) => p.endsWith(".md"))];
  it.each(pages)("%s links only to files and headings that exist", (page) => {
    const text = read(page).replace(/```[\s\S]*?```/g, "");
    const broken: string[] = [];
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1] as string;
      if (/^[a-z]+:/i.test(target)) continue;
      const [path = "", anchor] = target.split("#");
      const file = path === "" ? join(root, page) : resolve(dirname(join(root, page)), path);
      if (!existsSync(file)) {
        broken.push(`${target} (no file ${relative(root, file)})`);
        continue;
      }
      if (anchor !== undefined && file.endsWith(".md") && !anchors(readFileSync(file, "utf8")).has(anchor)) broken.push(`${target} (no heading)`);
    }
    expect(broken).toEqual([]);
  });

  // GitHub and the website drop the cells after the last column, so a "|" in a cell must be written as "\\|".
  it.each(pages)("%s has no table row with more cells than its header", (page) => {
    const lines = read(page).replace(/```[\s\S]*?```/g, "").split("\n");
    const cells = (line: string): number => line.trim().match(/(?<!\\)\|/g)?.length ?? 0;
    let columns: number | undefined;
    const cut: string[] = [];
    for (const [i, line] of lines.entries()) {
      if (!line.trim().startsWith("|")) columns = undefined;
      else if (/^[\s:|-]+$/.test(line)) columns = cells(lines[i - 1] ?? "");
      else if (columns !== undefined && cells(line) > columns) cut.push(line.slice(0, 80));
    }
    expect(cut).toEqual([]);
  });

  // A section pasted twice gives a second anchor with "-1" that links still reach, so repeats are refused here.
  it.each(pages)("%s has no section twice", (page) => {
    const seen = new Set<string>();
    const twice: string[] = [];
    let parent = "";
    for (const match of read(page).replace(/```[\s\S]*?```/g, "").matchAll(/^(#{1,6}) (.+)$/gm)) {
      const level = (match[1] as string).length;
      const key = level <= 2 ? match[0] : `${parent} > ${match[0]}`;
      if (level <= 2) parent = match[0];
      if (seen.has(key)) twice.push(key);
      seen.add(key);
    }
    expect(twice).toEqual([]);
  });
});

describe("the words about who BRT is for", () => {
  // Without the targets of links: those differ by place.
  const text = (path: string): string => read(path).replace(/\]\([^)]*\)/g, "]");

  // The README has the paragraphs of the problem, then where to start, then the section. The page has nothing else.
  it("are the same in the README and on their own page", () => {
    const readme = text("README.md");
    const problem = /^> .*\n\n.*$/m.exec(readme)?.[0] ?? "";
    const section = /^## Is BRT for you\?\n\n([\s\S]*?)(?=\n+^## )/m.exec(readme)?.[1] ?? "";
    expect(problem.length).toBeGreaterThan(100);
    expect(section.length).toBeGreaterThan(1000);
    expect(text("docs/is-brt-for-you.md").trim()).toBe(`# Is BRT for you?\n\n${problem}\n\n${section}`);
  });
});

it("says everywhere that only tickets and merge requests of GitLab are not ready, since a typed task works", () => {
  const texts = ["README.md", ...files("docs", (p) => p.endsWith(".md")), ...sources];
  expect(texts.filter((path) => read(path).includes("GitLab is not ready"))).toEqual([]);
});
