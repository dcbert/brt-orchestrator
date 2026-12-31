import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { decideTool } from "../session/policy.ts";
import { createWorkspaceManager } from "../workspace/workspace.ts";

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, env, encoding: "utf8" });

const made: string[] = [];
const temp = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "brt-hardening-")));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("does not copy kit files through a tracked .claude symlink", async () => {
  const base = temp();
  const outside = join(base, "outside");
  mkdirSync(outside);
  const origin = join(base, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "a.txt"), "a");
  symlinkSync(outside, join(origin, ".claude"));
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "x");
  const source = join(base, "src");
  git(base, "clone", "-q", origin, source);
  const kit = join(base, "kit");
  mkdirSync(join(kit, ".claude", "agents"), { recursive: true });
  writeFileSync(join(kit, ".claude", "agents", "reviewer.md"), "kit");

  const manager = createWorkspaceManager({ state_dir: join(base, "state"), kit_root: kit, log: () => {} });
  const prepared = await manager.prepare("r1", source);

  expect(readdirSync(outside)).toEqual([]);
  expect(prepared.kit_files.some((file) => file.endsWith("reviewer.md"))).toBe(false);
});

it("denies writes to Claude Code settings, MCP config and .git in any letter case", () => {
  const workspace = temp();
  mkdirSync(join(workspace, ".git"));
  const ctx = { workspace, cwd: workspace, protected: [] };
  const allowed = (path: string) => decideTool("Write", { file_path: path }, ctx).allow;

  expect(allowed(".claude/settings.json")).toBe(false);
  expect(allowed(join(workspace, ".claude/settings.local.json"))).toBe(false);
  expect(allowed("sub/.claude/settings.json")).toBe(false);
  expect(allowed(".mcp.json")).toBe(false);
  expect(allowed("sub/.mcp.json")).toBe(false);
  expect(allowed(".GIT/config")).toBe(false);
  expect(allowed(".git/hooks/pre-commit")).toBe(false);

  expect(allowed(".claude/agents/mine.md")).toBe(false);
  expect(allowed("src/settings.json")).toBe(true);
});
