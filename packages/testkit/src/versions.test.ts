import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./sources.ts";

const read = (path: string): string => readFileSync(join(repoRoot, path), "utf8");
const versions = (path: string, pattern: RegExp): string[] => [...new Set([...read(path).matchAll(pattern)].map((m) => m[1] as string))];

describe("CI tests the versions of the images", () => {
  // Every FROM of something that is not a stage of the same file.
  const bases = (path: string): string[] => {
    const from = [...read(path).matchAll(/^\s*FROM\s+(.+?)(?:\s+AS\s+(\S+))?\s*$/gim)].map((m) => ({ image: m[1] as string, stage: m[2] }));
    const stages = new Set(from.map((f) => f.stage));
    return [...new Set(from.map((f) => f.image).filter((image) => !stages.has(image)))];
  };
  const PINNED = /^node:(\d+\.\d+\.\d+)-[a-z-]+@sha256:[0-9a-f]{64}$/;
  const node = PINNED.exec(bases("deploy/Dockerfile")[0] ?? "")?.[1];

  it("both images and the check job use one exact Node version", () => {
    expect(node).toBeDefined();
    for (const path of ["deploy/Dockerfile", "deploy/Dockerfile.runner"]) {
      expect(bases(path).map((image) => PINNED.exec(image)?.[1] ?? image), path).toEqual([node]);
    }
    const ci = read(".github/workflows/ci.yml");
    const check = ci.slice(ci.indexOf("\n  check:"), ci.indexOf("\n  node-lowest:"));
    expect(/node-version: (\S+)/.exec(check)?.[1]).toBe(node);
    expect(versions(".github/workflows/docs.yml", /node-version: (\S+)/g)).toEqual([node]);
  });

  it("the tests run with the git version of the runner image", () => {
    const image = versions("deploy/Dockerfile.runner", /^ARG GIT_VERSION=(\S+)$/gm);
    expect(image).toHaveLength(1);
    expect(versions("scripts/ci-debian-git.sh", /^version=([\d.]+)-/gm)).toEqual(image);
  });

  // docs/guides/docker.md, "Remove", takes the build cache away by this word.
  it.each(["deploy/Dockerfile", "deploy/Dockerfile.runner"])("every step of %s has a name of BRT in the build cache", (path) => {
    const steps = read(path).replaceAll(/\\\n/g, " ").split("\n");
    const from = steps.filter((line) => line.startsWith("FROM "));
    const run = steps.filter((line) => line.startsWith("RUN "));
    expect(from.length * run.length).toBeGreaterThan(0);
    expect(from.filter((line) => !/ AS brt-[a-z]+$/.test(line))).toEqual([]);
    expect(run.filter((line) => !line.endsWith(" # brt-image"))).toEqual([]);
    expect(read("docs/guides/docker.md")).toContain("--filter 'description~=brt-'");
  });

  it("the pages name that version", () => {
    for (const page of ["docs/development/contributing.md", "docs/guides/runner-image.md", "docs/guides/quick-start.md", "docs/guides/docker.md"]) expect(read(page), page).toContain(node);
  });
});

it("the version of BRT is the same in every place", () => {
  const { version } = JSON.parse(read("package.json")) as { version: string };
  for (const name of readdirSync(join(repoRoot, "packages"))) {
    const file = `packages/${name}/package.json`;
    const { version: own, dependencies = {}, devDependencies = {} } = JSON.parse(read(file)) as { version: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(own, file).toBe(version);
    for (const [part, range] of Object.entries({ ...dependencies, ...devDependencies })) if (part.startsWith("@brt/")) expect(range, `${part} in ${file}`).toBe(`^${version}`);
  }
  const lock = JSON.parse(read("package-lock.json")) as { version: string; packages: Record<string, { version?: string }> };
  expect(lock.version).toBe(version);
  expect(Object.entries(lock.packages).filter(([path, entry]) => /^(?:packages\/[^/]+)?$/.test(path) && entry.version !== version)).toEqual([]);
  expect(versions("packages/runner/src/runs/runner.ts", /^export const RUNNER_VERSION = "(.+)";$/gm)).toEqual([version]);
  for (const page of ["README.md", "docs/is-brt-for-you.md", "docs/whats-new.md", "SECURITY.md"]) expect(read(page), page).toContain(version);
});
