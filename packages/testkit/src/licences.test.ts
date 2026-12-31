import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./sources.ts";

const read = (path: string): string => readFileSync(join(repoRoot, path), "utf8");
type LockEntry = { license?: string; dev?: boolean; link?: boolean };
const lock = Object.entries((JSON.parse(read("package-lock.json")) as { packages: Record<string, LockEntry> }).packages);

// These ask only for their notice, which node_modules and the licence file of the web page carry.
const NOTICE_ONLY = ["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "Zlib", "Unlicense", "OFL-1.1"];

describe("the licence", () => {
  it("is Apache-2.0 in every package", () => {
    expect(read("LICENSE")).toContain("Version 2.0, January 2004");
    const packages = readdirSync(join(repoRoot, "packages")).map((name) => `packages/${name}/package.json`);
    for (const path of ["package.json", "docs/package.json", ...packages]) expect((JSON.parse(read(path)) as LockEntry).license, path).toBe("Apache-2.0");
  });

  it("goes into both images with the notices", () => {
    for (const path of ["deploy/Dockerfile", "deploy/Dockerfile.runner"]) {
      const last = read(path).split(/^FROM /m).at(-1);
      expect(last, path).toMatch(/^COPY .*\bLICENSE NOTICE THIRD-PARTY\.md .*$/m);
    }
  });

  it("covers no npm package of the app that has another kind of licence, except the Claude Agent SDK", () => {
    const shipped = lock.filter(([path, entry]) => path.includes("node_modules/") && !entry.dev && !entry.link);
    expect(shipped.length).toBeGreaterThan(100);
    const others = shipped.filter(([, entry]) => !NOTICE_ONLY.includes(entry.license ?? "")).map(([path]) => path);
    expect(others.filter((path) => !/^node_modules\/@anthropic-ai\/claude-agent-sdk(-[a-z0-9-]+)?$/.test(path))).toEqual([]);
    expect(read("THIRD-PARTY.md")).toContain("Claude Agent SDK");
  });

  it("covers no package of the documentation website that has another kind of licence, and names what the site ships", () => {
    const docs = Object.entries((JSON.parse(read("docs/package-lock.json")) as { packages: Record<string, LockEntry> }).packages);
    const packages = docs.filter(([path]) => path.includes("node_modules/"));
    expect(packages.length).toBeGreaterThan(100);
    // CC0-1.0: the icons that VitePress takes from Simple Icons.
    expect(packages.filter(([, entry]) => ![...NOTICE_ONLY, "CC0-1.0"].includes(entry.license ?? "")).map(([path]) => path)).toEqual([]);
    for (const name of ["VitePress", "Vue", "Mermaid", "Figtree", "Red Hat Mono"]) expect(read("THIRD-PARTY.md"), name).toContain(`[${name}](`);
  });
});
