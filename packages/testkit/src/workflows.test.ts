import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./sources.ts";

const folder = join(repoRoot, ".github/workflows");
const names = readdirSync(folder);
const code = (name: string): string => readFileSync(join(folder, name), "utf8").replaceAll(/^\s*#.*$/gm, "");
const values = (name: string, pattern: RegExp): string[] => [...code(name).matchAll(pattern)].map((m) => m[1] as string);

const HOSTED = "ubuntu-26.04";
// What a job may do besides reading the code.
const RIGHTS: Record<string, string[]> = { "docs.yml": ["pages: write", "id-token: write"], "release-images.yml": ["packages: write"] };

describe.each(names)("the workflow %s", (name) => {
  it("runs only on machines of GitHub", () => {
    const machines = values(name, /\bruns-on["']?\s*:(.*)$/gm).map((value) => value.trim());
    expect(machines.length).toBeGreaterThan(0);
    expect(machines.filter((value) => value !== HOSTED)).toEqual([]);
    // Also not in a comment. "Self-hosted" with a capital is a word of the sentence about the product.
    expect(readFileSync(join(folder, name), "utf8")).not.toMatch(/self-hosted|repository_id/);
    expect(code(name)).not.toMatch(/\bvars\b/);
  });

  it("gives each job its rights, and none by default", () => {
    expect(code(name)).toMatch(/^permissions: \{\}$/m);
    expect(values(name, /^( {4}permissions:)$/gm)).toHaveLength(values(name, /^( {4}runs-on:)/gm).length);
    const rights = values(name, /^ {6}([a-z-]+: (?:write|read|none))$/gm);
    expect(rights.filter((right) => right !== "contents: read")).toEqual(RIGHTS[name] ?? []);
  });

  it("does not run foreign code with rights, with a secret or with a shared cache", () => {
    expect(code(name)).not.toMatch(/pull_request_target|workflow_run|actions\/cache|^\s+cache:/m);
    expect(values(name, /\bsecrets\.(\w+)/g)).toEqual(name === "release-images.yml" ? ["GITHUB_TOKEN"] : []);
    expect(values(name, /(package-manager-cache: false)/g)).toHaveLength(values(name, /(actions\/setup-node@)/g).length);
    expect(values(name, /(persist-credentials: false)/g)).toHaveLength(values(name, /(actions\/checkout@)/g).length);
  });

  it("names GitHub's own actions by their full commit", () => {
    const actions = values(name, /\buses:\s*(.*)$/gm);
    expect(actions.filter((action) => !/^actions\/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(action))).toEqual([]);
  });
});

it("a person starts the release of the images, and switches the push on", () => {
  const release = code("release-images.yml");
  expect(/^on:\n((?: .*\n|\n)+)/m.exec(release)?.[1]?.match(/^ {2}\w+:/gm)).toEqual(["  workflow_dispatch:"]);
  expect(release).toMatch(/^ {6}push:\n(?: {8}.*\n)* {8}default: false$/m);
  expect(release).toMatch(/^ {2}push:\n {4}needs: build\n {4}if: inputs\.push$/m);
});

it("only main publishes the website, from a job that runs no code of the build", () => {
  const docs = code("docs.yml");
  const main = "if: github.ref == 'refs/heads/main' && !github.event.repository.private";
  const deploy = docs.slice(docs.indexOf("\n  deploy:"));
  expect(deploy).toContain(`\n    needs: build\n    ${main}\n`);
  expect(deploy).not.toMatch(/\brun:|checkout@/);
  expect(docs).toMatch(/upload-pages-artifact@.*\n\s+if: github\.ref == 'refs\/heads\/main' && /);
  // The base path is the folder of the public address.
  const address = /DOCS_ADDRESS \?\? "https:\/\/[^/]+(\/[^"]*)"/.exec(readFileSync(join(repoRoot, "docs/.vitepress/config.mts"), "utf8"))?.[1];
  expect(values("docs.yml", /^ {6}DOCS_BASE: (\S+)$/gm)).toEqual([address]);
});
