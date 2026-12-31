import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitT, makeRepo } from "../testing/test-support.ts";
import { installedChanges, installedFolders, installedStates } from "./installed.ts";

let root: string;
let clone: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brt-installed-"));
  clone = makeRepo(root, { ".gitignore": "node_modules/\ndist/\n" }).source;
  put("fixture/node_modules/x/index.js", "work\n");
  gitT(clone, "add", "-f", "fixture");
  gitT(clone, "commit", "-q", "-m", "fixture");
  put("node_modules/a/index.js", "ok");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, text: string): void {
  mkdirSync(join(clone, rel, ".."), { recursive: true });
  writeFileSync(join(clone, rel), text);
}

it("does not say that nothing is there when it cannot search everything", async () => {
  expect(await installedFolders(clone, "HEAD")).toEqual(["node_modules"]);
  await expect(installedFolders(clone, "HEAD", 3)).rejects.toThrow("more than 3 files and folders");
  await expect(installedStates(clone, ["node_modules"], 3)).rejects.toThrow("more than 3 files and folders");
});

it("does not skip a folder that a session made unreadable", async () => {
  if (process.getuid?.() === 0) return;
  const states = await installedStates(clone, ["node_modules"]);
  put("dist/node_modules/a/index.js", "no");
  chmodSync(join(clone, "dist"), 0o111);
  try {
    await expect(installedChanges(clone, ["node_modules"], "HEAD", states, { run_dir: root, quarantine: join(root, "q") })).rejects.toThrow("the folder dist cannot be read (EACCES)");
  } finally {
    chmodSync(join(clone, "dist"), 0o755);
  }
});

it("compares the ignored files of a folder of the repo too", async () => {
  put("fixture/node_modules/made/by-the-setup", "1");
  const states = await installedStates(clone, ["node_modules"]);
  const changes = () => installedChanges(clone, ["node_modules"], "HEAD", states, { run_dir: root, quarantine: join(root, "q") });
  put("fixture/node_modules/x/index.js", "shown in the diff");
  expect(await changes()).toEqual([]);
  put("fixture/node_modules/a/index.js", "no");
  expect(await changes()).toEqual(["fixture/node_modules/a/index.js"]);
});

it("does not count instruction files of a package that are gone, because the guard of the clone removes them", async () => {
  const guarded = ["CLAUDE.md", "CLAUDE.local.md", ".mcp.json", ".claude/settings.json"];
  for (const rel of [...guarded, "MYCLAUDE.md"]) put(`node_modules/a/${rel}`, "x");
  const states = await installedStates(clone, ["node_modules"]);
  const changes = () => installedChanges(clone, ["node_modules"], "HEAD", states, { run_dir: root, quarantine: join(root, "q") });
  for (const rel of guarded) rmSync(join(clone, "node_modules/a", rel));
  expect(await changes()).toEqual([]);
  rmSync(join(clone, "node_modules/a/MYCLAUDE.md"));
  expect(await changes()).toEqual(["node_modules/a/MYCLAUDE.md"]);
});
