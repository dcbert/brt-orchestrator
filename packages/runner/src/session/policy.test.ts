import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POLICY_MESSAGE, decideTool, gitIgnores, resolveTarget, nodeProbe, type PolicyContext } from "./policy.ts";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { FIXTURES, loadFixture, type StartSessionOptions } from "@brt/testkit";
import { READ_ONLY_COMMANDS } from "./read-only-shell.ts";
import { policyContext, sessionOptions, sessionTools } from "./sdk-driver.ts";
import { gitT } from "../testing/test-support.ts";

describe("tool allowlist", () => {
  it.each(["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Monitor", "CronCreate", "mcp__example_mail__send_message", "WebFetch", "WebSearch", "EnterWorktree", "SomeFutureTool"])(
    "denies %s in a session without a run workspace",
    (tool) => {
      const decision = decideTool(tool);
      expect(decision.allow).toBe(false);
      if (!decision.allow) expect(decision.reason).toContain(POLICY_MESSAGE);
    },
  );

  it.each(["Read", "Glob", "Grep", "Agent", "Task", "ToolSearch"])("allows %s", (tool) => {
    expect(decideTool(tool)).toEqual({ allow: true });
  });

  it("denies an agent that asks for a worktree or a remote environment", () => {
    expect(decideTool("Agent", { prompt: "x", isolation: "worktree" }).allow).toBe(false);
    expect(decideTool("Task", { prompt: "x", isolation: "remote" }).allow).toBe(false);
    expect(decideTool("Agent", { prompt: "x" })).toEqual({ allow: true });
  });

  it("denies an agent in the background: it would work after the turn ends", () => {
    for (const tool of ["Agent", "Task"]) {
      expect(decideTool(tool, { prompt: "x", description: "d", run_in_background: true })).toEqual({
        allow: false,
        reason: `brt runner policy: ${tool} with run_in_background is denied`,
      });
      expect(decideTool(tool, { prompt: "x", run_in_background: false })).toEqual({ allow: true });
    }
  });

  it("allows Bash only for a read-only command", () => {
    expect(decideTool("Bash", { command: "ls -la tests" })).toEqual({ allow: true });
    expect(decideTool("Bash", { command: "rm -rf tests" }).allow).toBe(false);
    expect(decideTool("Bash", {}).allow).toBe(false);
    expect(decideTool("Bash", { command: ["ls"] }).allow).toBe(false);
  });
});

describe("writes inside the run workspace", () => {
  let root: string;
  let ws: string;
  let other: string;
  let outside: string;
  let ctx: PolicyContext;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-policy-")));
    ws = join(root, "runs", "r1", "solar");
    other = join(root, "runs", "r2", "solar");
    outside = join(root, "outside");
    for (const dir of [join(ws, "src"), join(ws, ".git", "hooks"), join(ws, ".claude", "agents"), other, outside]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(ws, "src", "a.py"), "a\n");
    writeFileSync(join(ws, ".claude", "agents", "repo-scout.md"), "kit\n");
    writeFileSync(join(outside, "secret.txt"), "s\n");
    symlinkSync(outside, join(ws, "out-link"));
    symlinkSync(join(outside, "secret.txt"), join(ws, "file-link"));
    symlinkSync(join(outside, "missing.txt"), join(ws, "dangling"));
    symlinkSync(join(ws, "src"), join(ws, "src-link"));
    symlinkSync(join(ws, ".git"), join(ws, "git-link"));
    linkSync(join(outside, "secret.txt"), join(ws, "hard-link.txt"));
    ctx = { workspace: ws, cwd: ws, protected: [join(ws, ".claude", "agents", "repo-scout.md")] };
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const write = (path: string, tool = "Write") => decideTool(tool, tool === "NotebookEdit" ? { notebook_path: path } : { file_path: path, content: "x" }, ctx);

  it.each([
    ["an existing file", () => join(ws, "src", "a.py")],
    ["a new file", () => join(ws, "hello.txt")],
    ["a relative path", () => "src/new.py"],
    ["a new nested path", () => join(ws, "deep", "er", "new.txt")],
    ["a path that goes up and back in", () => `${ws}/src/../src/b.py`],
    ["a symlink that stays inside", () => join(ws, "src-link", "c.py")],
  ])("allows %s", (_name, path) => {
    expect(write(path())).toEqual({ allow: true });
  });

  it.each(["Edit", "MultiEdit", "NotebookEdit"])("applies the same rule to %s", (tool) => {
    expect(write(join(ws, "src", "a.py"), tool)).toEqual({ allow: true });
    expect(write(join(outside, "x"), tool).allow).toBe(false);
    expect(write(join(ws, "lib", ".claude", "agents", "a.md"), tool).allow).toBe(false);
  });

  it("still lets a session read .claude", () => {
    expect(decideTool("Read", { file_path: join(ws, ".claude", "agents", "repo-scout.md") }, ctx)).toEqual({ allow: true });
    expect(decideTool("Glob", { pattern: "**/*.md", path: join(ws, ".claude") }, ctx)).toEqual({ allow: true });
    expect(decideTool("Grep", { pattern: "kit", path: ".claude" }, ctx)).toEqual({ allow: true });
  });

  it.each([
    ["an absolute path outside", () => join(outside, "x.txt"), /may write only inside the run workspace/],
    ["a .. escape", () => `${ws}/../../r2/solar/x.txt`, /may write only inside/],
    ["a relative .. escape", () => "../../../outside/x.txt", /may write only inside/],
    ["another run's workspace", () => join(other, "x.txt"), /may write only inside/],
    ["a sibling with the same prefix", () => `${ws}-evil/x.txt`, /may write only inside/],
    ["the workspace itself", () => ws, /may write only inside/],
    ["a directory symlink that points out", () => join(ws, "out-link", "x.txt"), /resolves to .*outside\/x\.txt/],
    ["a file symlink that points out", () => join(ws, "file-link"), /may write only inside/],
    ["a dangling symlink", () => join(ws, "dangling"), /target does not exist/],
    ["a link and .. that leave", () => `${ws}/out-link/../x.txt`, /may write only inside/],
    ["a missing dir, .. and a link out", () => `${ws}/nope/../out-link/x.txt`, /may write only inside/],
    ["a .git hook", () => join(ws, ".git", "hooks", "x"), /\.git directory/],
    ["the .git config through a relative path", () => ".git/config", /\.git directory/],
    ["the .git dir through a symlink", () => join(ws, "git-link", "hooks", "pre-commit"), /\.git directory/],
    ["a nested .git config", () => join(ws, "vendor", "lib", ".git", "config"), /\.git directory/],
    ["a nested .GIT dir in another case", () => "sub/.GIT/config", /\.git directory/],
    ["a gitdir pointer file", () => join(ws, "sub", ".git"), /\.git directory or file/],
    ["a .gitmodules file", () => join(ws, ".gitmodules"), /declares submodules/],
    ["a nested .gitmodules file", () => "src/.GitModules", /declares submodules/],
    ["a copied kit file", () => join(ws, ".claude", "agents", "repo-scout.md"), /kit file/],
    ["a new agent in .claude", () => join(ws, ".claude", "agents", "mine.md"), /may not change Claude Code configuration \(\.claude\)/],
    ["a skill in .claude", () => ".claude/skills/x/SKILL.md", /may not change Claude Code configuration/],
    ["a hook script in .claude", () => join(ws, ".claude", "hooks", "pre.sh"), /may not change Claude Code configuration/],
    ["Claude Code settings", () => ".claude/settings.local.json", /may not change Claude Code configuration/],
    ["a nested .claude skill", () => join(ws, "src", "pkg", ".claude", "skills", "x", "SKILL.md"), /may not change Claude Code configuration/],
    ["a .claude in another case", () => "src/.CLAUDE/agents/a.md", /may not change Claude Code configuration/],
    ["a top-level .Claude in another case", () => ".Claude/settings.json", /may not change Claude Code configuration/],
    ["a file named .claude", () => join(ws, "src", ".claude"), /may not change Claude Code configuration/],
    ["an MCP config", () => join(ws, ".mcp.json"), /Claude Code settings file/],
    ["a file with a second hard link", () => join(ws, "hard-link.txt"), /hard link/],
    ["a directory", () => join(ws, "src"), /is a directory/],
  ])("denies %s", (_name, path, why) => {
    const decision = write(path());
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.reason).toMatch(why);
  });

  it("denies a write without a path", () => {
    expect(decideTool("Write", { content: "x" }, ctx)).toMatchObject({ allow: false, reason: expect.stringContaining("file_path is missing") });
    expect(decideTool("Edit", null, ctx).allow).toBe(false);
  });

  it("denies Bash in the background, even for an allowed command", () => {
    const withGates = { ...ctx, allowed_commands: ["npm test"] };
    expect(decideTool("Bash", { command: "npm test" }, withGates)).toEqual({ allow: true });
    expect(decideTool("Bash", { command: "npm test", run_in_background: true }, withGates)).toEqual({
      allow: false,
      reason: "brt runner policy: Bash with run_in_background is denied",
    });
    expect(decideTool("Bash", { command: "git status", run_in_background: true }, ctx).allow).toBe(false);
    expect(decideTool("Bash", { command: "git status", run_in_background: false }, ctx)).toEqual({ allow: true });
  });

  it("keeps Bash read-only inside a workspace", () => {
    expect(decideTool("Bash", { command: "touch hello.txt" }, ctx).allow).toBe(false);
    expect(decideTool("Bash", { command: "git status" }, ctx)).toEqual({ allow: true });
    expect(decideTool("WebFetch", { url: "https://example.com" }, ctx).allow).toBe(false);
    expect(decideTool("mcp__x__y", {}, ctx).allow).toBe(false);
  });

  it("resolves the way the OS does", () => {
    expect(resolveTarget(join(ws, "out-link", "a", "b"), "/", nodeProbe)).toEqual({ path: join(outside, "a", "b"), existing: null });
    expect(resolveTarget("x", join(ws, "src-link"), nodeProbe)).toEqual({ path: join(ws, "src", "x"), existing: null });
  });
});

describe("git-ignored paths", () => {
  let root: string;
  let ws: string;
  let ctx: PolicyContext;
  const kit = () => join(ws, ".claude", "agents", "repo-scout.md");

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-policy-ignore-")));
    ws = join(root, "runs", "r1", "solar");
    mkdirSync(join(ws, "dist"), { recursive: true });
    mkdirSync(join(ws, ".claude", "agents"), { recursive: true });
    gitT(ws, "init", "-q");
    writeFileSync(join(ws, ".gitignore"), "node_modules/\ndist/\n*.log\n");
    writeFileSync(join(ws, "dist", "kept.js"), "x\n");
    gitT(ws, "add", ".gitignore");
    gitT(ws, "add", "-f", "dist/kept.js");
    writeFileSync(kit(), "kit\n");
    writeFileSync(join(ws, ".git", "info", "exclude"), "/.claude/agents/repo-scout.md\n");
    ctx = policyContext({ cwd: ws, limits: {}, prompt: "x", workspace: { root: ws, protected: [kit()] }, run_dir: join(root, "runs", "r1") });
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ["a file in an ignored directory", "node_modules/dep/index.js"],
    ["a new ignored file", "app.log"],
    ["an ignored file by its absolute path", "dist/new.js"],
  ])("denies %s", (_name, path) => {
    const target = join(ws, path);
    for (const tool of ["Write", "Edit", "NotebookEdit"]) {
      const input = tool === "NotebookEdit" ? { notebook_path: target } : { file_path: target };
      expect(decideTool(tool, input, ctx)).toEqual({
        allow: false,
        reason: `brt runner policy: ${tool} is denied: ${target} is ignored by git, so it would not be part of the change that is judged and delivered`,
      });
    }
  });

  it("allows a tracked file that an ignore rule matches, and a file nobody ignores", () => {
    expect(decideTool("Edit", { file_path: "dist/kept.js" }, ctx)).toEqual({ allow: true });
    expect(decideTool("Write", { file_path: "src/new.ts" }, ctx)).toEqual({ allow: true });
  });

  it("keeps the kit-file message for a kit file excluded through .git/info/exclude", () => {
    expect(gitIgnores(ws)(".claude/agents/repo-scout.md")).toBe(true);
    expect(decideTool("Write", { file_path: kit() }, ctx)).toMatchObject({ allow: false, reason: expect.stringContaining("is a kit file copied by the runner") });
  });

  it("denies when git cannot tell", () => {
    const notRepo = join(root, "plain");
    mkdirSync(notRepo, { recursive: true });
    expect(gitIgnores(notRepo)("a.txt")).toBe("error");
    const plain = policyContext({ cwd: notRepo, limits: {}, prompt: "x", workspace: { root: notRepo, protected: [] } });
    expect(decideTool("Write", { file_path: "a.txt" }, plain)).toMatchObject({ allow: false, reason: expect.stringContaining("git could not tell") });
  });
});

describe("reads stay inside the run directory", () => {
  let root: string;
  let run: string;
  let ws: string;
  let ctx: PolicyContext;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-policy-read-")));
    run = join(root, "runs", "r1");
    ws = join(run, "solar");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "secret.txt"), "s\n");
    writeFileSync(join(run, "CLAUDE.md"), "kit\n");
    symlinkSync(join(root, "outside", "secret.txt"), join(ws, "link.txt"));
    symlinkSync(join(root, "outside"), join(ws, "out"));
    symlinkSync("../../../outside", join(ws, "src", "rel-out"));
    symlinkSync("out", join(ws, "chain"));
    symlinkSync("src", join(ws, "in"));
    symlinkSync("/proc/self", join(ws, "proc-link"));
    symlinkSync("/proc/self/cwd/src", join(ws, "back-in"));
    symlinkSync("loop", join(ws, "loop"));
    writeFileSync(join(ws, "src", "a.ts"), "a\n");
    ctx = policyContext({ cwd: ws, limits: {}, prompt: "x", run_dir: run });
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ["Read", () => ({ file_path: join(ws, "src", "a.ts") })],
    ["Read", () => ({ file_path: "src/a.ts" })],
    ["Read", () => ({ file_path: join(run, "CLAUDE.md") })],
    ["Read", () => ({ file_path: "../CLAUDE.md" })],
    ["Glob", () => ({ pattern: "**/*.ts" })],
    ["Glob", () => ({ pattern: `${ws}/src/**/*.ts` })],
    ["Glob", () => ({ pattern: "*.ts", path: "src" })],
    ["Grep", () => ({ pattern: "/etc/passwd" })],
    ["Grep", () => ({ pattern: "x", path: ws })],
    ["Bash", () => ({ command: `ls ${run}` })],
    ["Read", () => ({ file_path: "in/a.ts" })],
    ["Bash", () => ({ command: "head in/a.ts" })],
    ["Bash", () => ({ command: "head src/*.ts" })],
    ["Bash", () => ({ command: "grep -rn a src in" })],
    ["Bash", () => ({ command: "git show HEAD:out/secret.txt" })],
    ["Bash", () => ({ command: "git log -p -- out/secret.txt link.txt" })],
    ["Bash", () => ({ command: "ls -lL src" })],
    ["Bash", () => ({ command: "grep -rn /etc/hostnames src" })],
    ["Bash", () => ({ command: "grep -rn -e /etc/passwd src" })],
    ["Glob", () => ({ pattern: "in/*.ts" })],
    ["Glob", () => ({ pattern: "sr?/a.ts" })],
    ["Bash", () => ({ command: `head ${ws}/src/*.ts` })],
    ["Bash", () => ({ command: `wc -l ${ws}/s*/a.ts` })],
    ["Glob", () => ({ pattern: "*.ts", path: "in" })],
    ["Glob", () => ({ pattern: "**/secret.txt" })],
  ])("allows %s (case %#)", (tool, input) => {
    expect(decideTool(tool, input(), ctx)).toEqual({ allow: true });
  });

  it.each([
    ["Read", () => ({ file_path: "/etc/passwd" })],
    ["Read", () => ({ file_path: "../../../outside/secret.txt" })],
    ["Read", () => ({ file_path: "~/.config/gh/hosts.yml" })],
    ["Read", () => ({ file_path: join(ws, "link.txt") })],
    ["Read", () => ({ file_path: join(root, "runs", "r2", "solar", "a.ts") })],
    ["Glob", () => ({ pattern: "/etc/**" })],
    ["Glob", () => ({ pattern: "../../**/*.md" })],
    ["Glob", () => ({ pattern: "*", path: "/home" })],
    ["Grep", () => ({ pattern: "token", path: "/home" })],
    ["LS", () => ({ path: "/" })],
    ["Bash", () => ({ command: "head /etc/passwd" })],
    ["Read", () => ({ file_path: "/proc/self/environ" })],
    ["Read", () => ({ file_path: "proc-link/environ" })],
    ["Read", () => ({ file_path: "back-in/a.ts" })],
    ["Read", () => ({ file_path: "loop" })],
    ["Grep", () => ({ pattern: "x", path: "/sys/class" })],
    ["Glob", () => ({ pattern: "out/*" })],
    ["Glob", () => ({ pattern: "out/sec*" })],
    ["Glob", () => ({ pattern: "rel-out/**", path: "src" })],
    ["Glob", () => ({ pattern: "*.txt", path: "out" })],
    ["Glob", () => ({ pattern: "proc-link/*" })],
    ["Bash", () => ({ command: `head ${ws}/*/secret.txt` })],
    ["Bash", () => ({ command: `head ${root}/*/secret.txt` })],
    ["Glob", () => ({ pattern: `${ws}/o*/secret.txt` })],
    ["Glob", () => ({ pattern: "*/secret.txt" })],
    ["Glob", () => ({ pattern: "{out,src}/*.txt" })],
    ["Glob", () => ({ pattern: "*/secret.txt", path: "src" })],
    ["Bash", () => ({ command: "grep -rn /etc/passwd src" })],
  ])("denies %s (case %#)", (tool, input) => {
    expect(decideTool(tool, input(), ctx).allow).toBe(false);
  });

  it.each([
    "head out/secret.txt",
    "head link.txt",
    "head chain/secret.txt",
    "head src/rel-out/secret.txt",
    "tail -n 1 out/secret.txt",
    "wc -l out/secret.txt",
    "ls out",
    "ls -la out/",
    "grep s out/secret.txt",
    "grep -r s out",
    "grep -f out/secret.txt src/a.ts",
    "grep -flink.txt src/a.ts",
    "grep --file=link.txt src/a.ts",
    "rg s out",
    "rg -f link.txt src",
    "rg --files out",
    "rg --ignore-file link.txt s src",
    "find out -type f",
    "find src/rel-out",
    "find . -newer link.txt",
    "git diff --no-index out/secret.txt src/a.ts",
    "git diff -Olink.txt",
    "git log out/secret.txt",
    "git diff out/secret.txt src/a.ts",
    "grep link.txt",
    "grep --match out/secret.txt",
    "grep -rS s .",
    "grep --from=link.txt s",
    "find -HL .",
    "find src -rm",
    "git blame --contents link.txt src/a.ts",
    "git blame --contents=out/secret.txt src/a.ts",
    "head *",
    "head */secret.txt",
    "head src/*/secret.txt",
    "wc -l l*",
    "grep s *.txt",
    "ls loop",
    `head ${"x".repeat(300)}`,
  ])("denies a read through a link that leaves the run directory: %s", (command) => {
    const decision = decideTool("Bash", { command }, ctx);
    expect(decision.allow).toBe(false);
    expect(decision).toMatchObject({ reason: expect.stringContaining("Bash runs only read-only commands") });
  });

  it.each([
    "head /proc/self/environ",
    "head /proc/1/cmdline",
    "ls /proc",
    "head proc-link/environ",
    "ls proc-link/fd",
    "head back-in/a.ts",
    "head /dev/fd/0",
    "head /dev/stdin",
    "ls /sys/class/net",
    `head /proc/self/root${"$run"}/CLAUDE.md`,
    `head /proc/self/cwd/src/a.ts`,
  ])("denies a read in or through /proc, /sys and /dev: %s", (command) => {
    expect(decideTool("Bash", { command: command.replace("$run", run) }, ctx).allow).toBe(false);
  });

  it("resolves the paths of a Bash command from the directory the shell is in", () => {
    mkdirSync(join(ws, "sub", "deeper"), { recursive: true });
    symlinkSync(join(root, "outside"), join(ws, "sub", "deeper", "onlyhere"));
    writeFileSync(join(ws, "sub", "deeper", "b.ts"), "b\n");
    const moved = { ...ctx, shell_cwd: join(ws, "sub", "deeper") };
    expect(decideTool("Bash", { command: "head onlyhere/secret.txt" }, ctx)).toEqual({ allow: true });
    for (const command of ["head onlyhere/secret.txt", "grep -r s onlyhere", "ls onlyhere", "head *", "head src/a.ts/../../onlyhere"]) {
      expect(decideTool("Bash", { command }, moved).allow, command).toBe(false);
    }
    for (const command of ["head b.ts", "grep -r s .", "head *.ts", `head ${ws}/src/a.ts`]) expect(decideTool("Bash", { command }, moved), command).toEqual({ allow: true });
    expect(decideTool("Bash", { command: "ls" }, { ...ctx, shell_cwd: ws })).toEqual({ allow: true });
    expect(decideTool("Bash", { command: "ls" }, { ...ctx, shell_cwd: join(ws, "in") })).toEqual({ allow: true });
    for (const outside of [run, join(root, "outside"), join(ws, "out"), "/", "/proc/self/cwd"]) {
      expect(decideTool("Bash", { command: "ls" }, { ...ctx, shell_cwd: outside })).toEqual({
        allow: false,
        reason: `brt runner policy: Bash is denied: the shell is in ${outside}, outside the directory of the session ${ws}, so its paths cannot be checked`,
      });
      expect(decideTool("Bash", { command: "ls" }, { ...ctx, shell_cwd: outside, tools: ["Bash", "Read"] })).toEqual({
        allow: false,
        reason: `brt runner policy: Bash is denied: the shell is in ${outside}, outside the directory of the session ${ws}, so its paths cannot be checked; use the Read tool with absolute paths`,
      });
    }
  });

  it("gives the hook's cwd to the policy", async () => {
    const denied: unknown[] = [];
    const hook = sessionOptions({ cwd: ws, limits: {}, prompt: "x", run_dir: run }, (d) => denied.push(d)).hooks?.PreToolUse?.[0]?.hooks[0];
    const call = (cwd: string) =>
      hook?.({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "head onlyhere/secret.txt" }, tool_use_id: "t1", session_id: "s1", transcript_path: "/x", cwd } as never, "t1", { signal: new AbortController().signal });
    expect(await call(ws)).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
    expect(await call(join(ws, "sub", "deeper"))).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(denied).toHaveLength(1);
  });

  it("gives a session a ripgrep config that it cannot change, and no POSIXLY_CORRECT", () => {
    process.env.RIPGREP_CONFIG_PATH = "/home/user/.ripgreprc";
    process.env.POSIXLY_CORRECT = "1";
    try {
      const start = { cwd: ws, limits: {}, prompt: "x", run_dir: run, workspace: { root: ws, protected: [] } };
      const env = sessionOptions({ ...start, env: { RIPGREP_CONFIG_PATH: "/x", POSIXLY_CORRECT: "1" } }).env ?? {};
      const file = join(run, "ripgreprc");
      expect(env.RIPGREP_CONFIG_PATH).toBe(file);
      expect("POSIXLY_CORRECT" in env).toBe(false);
      expect(readFileSync(file, "utf8")).toBe("--no-ignore-messages\n");
      const withWorkspace = policyContext(start);
      expect(withWorkspace.ripgrep_config).toBe(file);
      expect(decideTool("Write", { file_path: file, content: "--follow\n" }, withWorkspace).allow).toBe(false);
      expect(decideTool("Edit", { file_path: "../ripgreprc" }, withWorkspace).allow).toBe(false);
      expect(decideTool("Bash", { command: "rg s src" }, withWorkspace)).toEqual({ allow: true });
      for (const command of ["RIPGREP_CONFIG_PATH=/x rg s src", "rg --no-config s src", "rg --ignore-messages s src", "env -u RIPGREP_CONFIG_PATH rg s src", "export RIPGREP_CONFIG_PATH=/x"]) {
        expect(decideTool("Bash", { command }, withWorkspace).allow, command).toBe(false);
      }
      // A config with other content is not the runner's: rg then needs the option on the command line.
      rmSync(file, { force: true });
      writeFileSync(file, "--follow\n");
      expect(decideTool("Bash", { command: "rg s src" }, withWorkspace)).toMatchObject({ allow: false, reason: expect.stringContaining("the ripgrep config of this run was changed") });
      expect(decideTool("Bash", { command: "rg --no-ignore-messages s src" }, withWorkspace).allow).toBe(false);
      expect(decideTool("Bash", { command: "grep -r s src" }, withWorkspace)).toEqual({ allow: true });
      // Without the file rg has no config, and needs the option on the command line.
      rmSync(file, { force: true });
      expect(decideTool("Bash", { command: "rg s src" }, withWorkspace)).toMatchObject({ allow: false, reason: expect.stringContaining("add --no-ignore-messages") });
      expect(decideTool("Bash", { command: "rg --no-ignore-messages s src" }, withWorkspace)).toEqual({ allow: true });
      writeFileSync(file, "--follow\n");
      expect(policyContext(start).ripgrep_config).toBe(file);
      expect(readFileSync(file, "utf8")).toBe("--no-ignore-messages\n");
      const noRun = sessionOptions({ cwd: ws, limits: {}, prompt: "x" }).env ?? {};
      expect("RIPGREP_CONFIG_PATH" in noRun).toBe(false);
      expect(decideTool("Bash", { command: "rg s src" }, policyContext({ cwd: ws, limits: {}, prompt: "x" })).allow).toBe(false);
    } finally {
      delete process.env.RIPGREP_CONFIG_PATH;
      delete process.env.POSIXLY_CORRECT;
    }
  });

  it("denies a path longer than 4096 characters in every tool, quickly", () => {
    const long = `${ws}/${"a/".repeat(20_000)}`;
    const withWorkspace = policyContext({ cwd: ws, limits: {}, prompt: "x", run_dir: run, workspace: { root: ws, protected: [] } });
    const started = performance.now();
    for (const [tool, input] of [["Read", { file_path: long }], ["Grep", { pattern: "x", path: long }], ["Glob", { pattern: "*", path: long }], ["Glob", { pattern: `${long}*` }], ["LS", { path: long }], ["Write", { file_path: long }], ["Edit", { file_path: long }]] as const) {
      expect(decideTool(tool, input, withWorkspace), tool).toMatchObject({ allow: false, reason: expect.stringContaining("is longer than 4096 characters") });
    }
    expect(decideTool("Read", { file_path: `${ws}/${"a/".repeat(1000)}x` }, withWorkspace)).toEqual({ allow: true });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("denies /proc for a session that may read anywhere", () => {
    const anywhere: PolicyContext = { workspace: null, cwd: ws, protected: [] };
    expect(decideTool("Bash", { command: "head proc-link/environ" }, anywhere).allow).toBe(false);
    expect(decideTool("Bash", { command: "head out/secret.txt" }, anywhere).allow).toBe(false);
    expect(decideTool("Bash", { command: "head in/a.ts" }, anywhere)).toEqual({ allow: true });
  });

  it("says where reads are allowed", () => {
    expect(decideTool("Read", { file_path: "/etc/passwd" }, ctx)).toEqual({
      allow: false,
      reason: `brt runner policy: Read may read only inside the run directory ${run}; /etc/passwd resolves to /etc/passwd`,
    });
  });

  it("allows the session's own Claude Code project directory", () => {
    const projectDir = ctx.read_roots?.[1] ?? "";
    expect(projectDir).toMatch(/\/projects\/-.*-runs-r1-solar$/);
    expect(decideTool("Read", { file_path: join(projectDir, "s1", "tool-results", "x.txt") }, ctx)).toEqual({ allow: true });
  });
});

describe("the tools a Bash denial names", () => {
  let root: string;
  let clone: string;
  let run: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-policy-tools-")));
    run = join(root, "runs", "r1");
    clone = join(run, "solar");
    mkdirSync(clone, { recursive: true });
    gitT(clone, "init", "-q");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const KINDS: [string, () => StartSessionOptions, string][] = [
    ["an implement session without the session sandbox", () => ({ cwd: clone, limits: {}, prompt: "x", run_dir: run, workspace: { root: clone, protected: [] }, general_shell: true, git_clones: [clone] }), "; and git add, git restore and git stash"],
    ["a fix session", () => ({ cwd: clone, limits: {}, prompt: "x", run_dir: run, workspace: { root: clone, protected: [] }, git_clones: [clone] }), ""],
    ["a review session", () => ({ cwd: clone, limits: {}, prompt: "x", run_dir: run, git_clones: [clone] }), ""],
    ["a prompt run", () => ({ cwd: clone, limits: {}, prompt: "x" }), ""],
  ];
  const allowed = READ_ONLY_COMMANDS.join(", ");
  const text = (index: string, tools: string): string => `${POLICY_MESSAGE}: Bash runs only read-only commands${index}; cat is not one of ${allowed}; use one of these${tools}. Allowed: ${allowed}, joined with | or &&`;

  const reasonOf = async (hook: HookCallback | undefined, command: string): Promise<string | undefined> => {
    if (!hook) throw new Error("no PreToolUse hook");
    const answer = (await hook(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "t1", session_id: "s1", transcript_path: "/x", cwd: clone } as never,
      "t1",
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
    return answer.hookSpecificOutput?.permissionDecisionReason;
  };

  it("reads the tools of a recorded session, which has Read and neither Grep nor Glob", () => {
    const [init, next] = loadFixture(FIXTURES.denied);
    const tools = sessionTools(init);
    expect(tools).toContain("Read");
    expect(tools).not.toContain("Grep");
    expect(tools).not.toContain("Glob");
    expect(sessionTools(next)).toBeUndefined();
    expect(sessionTools({ type: "system", subtype: "init" })).toBeUndefined();
    expect(sessionTools({ type: "system", subtype: "init", tools: ["Read", 7] })).toEqual(["Read"]);
  });

  it.each(KINDS)("names only the tools of the session in %s", async (_name, options, index) => {
    let tools: readonly string[] | undefined;
    const sdk = sessionOptions(options(), () => {}, null, () => tools);
    const hook = sdk.hooks?.PreToolUse?.[0]?.hooks[0];
    const prompt = async (): Promise<string | undefined> => {
      const answer = await sdk.canUseTool?.("Bash", { command: "cat a.ts" }, { signal: new AbortController().signal, toolUseID: "t1" } as never);
      return answer?.behavior === "deny" ? answer.message : undefined;
    };
    expect(await reasonOf(hook, "cat a.ts")).toBe(text(index, ""));
    tools = sessionTools(loadFixture(FIXTURES.denied)[0]);
    expect(await reasonOf(hook, "cat a.ts")).toBe(text(index, " or the Read tool"));
    expect(await prompt()).toBe(text(index, " or the Read tool"));
    tools = ["Bash", "Read", "Grep", "Glob"];
    expect(await reasonOf(hook, "cat a.ts")).toBe(text(index, " or the Read, Grep and Glob tools"));
    tools = ["Bash"];
    expect(await reasonOf(hook, "cat a.ts")).toBe(text(index, ""));
    expect(await reasonOf(hook, "ls")).toBeUndefined();
  });

  it("names the programs of the shell in place of git when the session has none of the tools", () => {
    writeFileSync(join(clone, "revs"), "");
    gitT(clone, "config", "blame.ignoreRevsFile", ":(top)revs");
    try {
      const ctx = policyContext({ cwd: clone, limits: {}, prompt: "x", run_dir: run });
      const reason = (tools?: string[]): string => (decideTool("Bash", { command: "git status" }, { ...ctx, tools }) as { reason: string }).reason;
      expect(reason()).toContain("a form that cannot be checked; use ls, head and grep instead of git");
      expect(reason(["Read"])).toContain("a form that cannot be checked; use the Read tool instead of git");
      expect(reason(["Read", "Grep", "Glob"])).toContain("use the Read, Grep and Glob tools instead of git");
    } finally {
      gitT(clone, "config", "--unset", "blame.ignoreRevsFile");
    }
  });
});
