import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitT } from "../testing/test-support.ts";
import { readChangedFile } from "./file-read.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "brt-read-"));
  dirs.push(dir);
  gitT(dir, "init", "-q");
  gitT(dir, "config", "user.name", "t");
  gitT(dir, "config", "user.email", "t@t");
  return dir;
}
const commit = (dir: string): { base_sha: string; tree: string } => {
  gitT(dir, "commit", "-q", "-m", "c");
  return { base_sha: gitT(dir, "rev-parse", "HEAD").trim(), tree: gitT(dir, "rev-parse", "HEAD^{tree}").trim() };
};
const write = (dir: string, path: string, text: string) => {
  writeFileSync(join(dir, path), text);
  gitT(dir, "add", path);
};

describe("reading a changed file from git objects", () => {
  it("does not follow a submodule", async () => {
    const dir = repo();
    write(dir, "a.txt", "one\n");
    const base = commit(dir);
    gitT(dir, "update-index", "--add", "--cacheinfo", `160000,${base.base_sha},sub`);
    const next = commit(dir);
    await expect(readChangedFile(dir, { base_sha: base.base_sha, tree: next.tree, path: "sub" })).rejects.toMatchObject({ reason: "special" });
  });

  it("fetches nothing for an object that a partial clone does not have", async () => {
    const origin = repo();
    gitT(origin, "config", "uploadpack.allowFilter", "true");
    write(origin, "a.txt", "one\n");
    const base = commit(origin);
    write(origin, "a.txt", "two\n");
    const next = commit(origin);
    const clone = join(repo(), "clone");
    gitT(origin, "clone", "-q", "--no-checkout", "--filter=blob:none", `file://${origin}`, clone);
    const blob = gitT(origin, "rev-parse", `${base.tree}:a.txt`).trim();
    const missing = () => gitT(clone, "rev-list", "--objects", "--all", "--missing=print").includes(`?${blob}`);
    expect(missing()).toBe(true);
    await expect(readChangedFile(clone, { base_sha: base.base_sha, tree: next.tree, path: "a.txt" })).rejects.toThrow();
    expect(missing()).toBe(true);
    expect(existsSync(clone)).toBe(true);
  });
});
