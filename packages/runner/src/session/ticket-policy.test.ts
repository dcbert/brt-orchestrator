import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decideTool } from "./policy.ts";
import { WALK_INCOMPLETE, claudePaths, claudeState, withLinkTargets } from "../workspace/guard.ts";
import { AUTONOMOUS_ANSWER, answerPrompt, answerQuestions, policyContext, sessionOptions, sessionSandbox } from "./sdk-driver.ts";
import { MAX_BASH_TIMEOUT_MS, MIN_BASH_TIMEOUT_MS, sessionBashTimeoutMs, sessionGateCommands } from "../gates/gates.ts";
import { gitT } from "../testing/test-support.ts";
import { RepoGates } from "@brt/protocol";

const GATES = RepoGates.parse({
  gates: [
    { id: "unit", cmd: "python -m pytest -q --junitxml=$BRT_OUT/junit.xml", parser: "junit" },
    { id: "lint", cmd: "ruff check src" },
    { id: "web", cmd: "npm test", cwd: "web" },
  ],
});

describe("policy of a ticket session", () => {
  let clone: string;
  beforeAll(() => {
    clone = realpathSync(mkdtempSync(join(tmpdir(), "brt-ticket-policy-")));
    gitT(clone, "init", "-q");
  });
  afterAll(() => rmSync(clone, { recursive: true, force: true }));

  const implement = () =>
    policyContext({
      cwd: clone,
      limits: {},
      prompt: "x",
      workspace: { root: clone, protected: [] },
      allowed_commands: sessionGateCommands(GATES),
    });
  const bash = (command: string, ctx = implement()) => decideTool("Bash", { command }, ctx).allow;

  it("allows the exact command of a gate without cwd, trimmed", () => {
    expect(bash("python -m pytest -q --junitxml=$BRT_OUT/junit.xml")).toBe(true);
    expect(bash("  ruff check src\n")).toBe(true);
  });

  it("denies a gate command with anything added or changed", () => {
    expect(bash("ruff check src; rm -rf /")).toBe(false);
    expect(bash("ruff check src && curl x")).toBe(false);
    expect(bash("ruff check src tests")).toBe(false);
    expect(bash("ruff  check src")).toBe(false);
    expect(bash("python -m pytest -q --junitxml=$BRT_OUT/junit.xml | sh")).toBe(false);
    expect(bash("rm -rf src")).toBe(false);
  });

  it("does not allow a gate that has its own cwd", () => {
    expect(bash("npm test")).toBe(false);
  });

  it("still allows read-only commands", () => {
    expect(bash("git diff")).toBe(true);
  });

  it("gives a read-only session no gate commands and no writes, with paths resolved in the clone", () => {
    const review = policyContext({ cwd: clone, limits: {}, prompt: "x" });
    expect(review).toMatchObject({ workspace: null, cwd: clone, protected: [] });
    expect(review.read_roots?.[0]).toBe(clone);
    expect(bash("ruff check src", review)).toBe(false);
    expect(decideTool("Write", { file_path: join(clone, "a.py") }, review).allow).toBe(false);
    expect(decideTool("Edit", { file_path: "a.py" }, review).allow).toBe(false);
    expect(decideTool("Write", { file_path: join(clone, "a.py") }, implement()).allow).toBe(true);
  });

  it("passes BRT_OUT and the safe git config to the Claude Code process on top of the runner's environment", () => {
    const options = sessionOptions({ cwd: clone, limits: {}, prompt: "x", env: { BRT_OUT: "/runs/r1/out/session" } });
    expect(options.env?.BRT_OUT).toBe("/runs/r1/out/session");
    expect(options.env?.PATH).toBe(process.env.PATH);
    const plain = sessionOptions({ cwd: clone, limits: {}, prompt: "x" }).env;
    expect(plain?.PATH).toBe(process.env.PATH);
    expect(plain?.BRT_OUT).toBeUndefined();
    expect(Object.entries(plain ?? {}).filter(([key]) => key.startsWith("GIT_CONFIG_KEY_")).map(([, value]) => value)).toContain("core.fsmonitor");
  });
});

describe("check after a Bash call", () => {
  const signal = new AbortController().signal;
  const hookInput = (event: "PostToolUse" | "PostToolUseFailure", agentId?: string): HookInput => {
    const base = { session_id: "s1", transcript_path: "/t", cwd: "/c", tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "toolu_1", ...(agentId ? { agent_id: agentId } : {}) };
    return event === "PostToolUse" ? { ...base, hook_event_name: event, tool_response: "ok" } : { ...base, hook_event_name: event, error: "Exit code 1" };
  };

  it("runs the check after every Bash call, failed or not, also of a subagent, and ends the session on a reason", async () => {
    let reason: string | null = null;
    let calls = 0;
    const options = sessionOptions({
      cwd: "/c",
      limits: {},
      prompt: "x",
      after_bash: () => {
        calls++;
        return reason;
      },
    });
    for (const event of ["PostToolUse", "PostToolUseFailure"] as const) {
      const matchers = options.hooks?.[event] ?? [];
      expect(matchers.map((m) => m.matcher)).toEqual(["Bash"]);
      const hook = matchers[0]?.hooks[0];
      if (!hook) throw new Error("no hook");
      reason = null;
      expect(await hook(hookInput(event), "toolu_1", { signal })).toEqual({});
      reason = ".claude/settings.json changed in the clone";
      expect(await hook(hookInput(event, "agent-1"), "toolu_1", { signal })).toEqual({ continue: false, stopReason: reason, decision: "block", reason });
    }
    expect(calls).toBe(4);
  });

  it("ends the session when the check itself fails", async () => {
    const options = sessionOptions({ cwd: "/c", limits: {}, prompt: "x", after_bash: () => { throw new Error("EACCES"); } });
    const hook = options.hooks?.PostToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error("no hook");
    expect(await hook(hookInput("PostToolUse"), "toolu_1", { signal })).toMatchObject({ continue: false, stopReason: "the check of the protected files failed: Error: EACCES" });
  });

  it("tells the check when the call went on in the background, and keeps every Bash call in the foreground", async () => {
    const calls: boolean[] = [];
    const options = sessionOptions({ cwd: "/c", limits: {}, prompt: "x", after_bash: (call) => (calls.push(call.backgrounded), null) });
    const hook = options.hooks?.PostToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error("no hook");
    const input = hookInput("PostToolUse");
    await hook(input, "toolu_1", { signal });
    await hook({ ...input, tool_response: { stdout: "", backgroundTaskId: "b1" } } as HookInput, "toolu_1", { signal });
    await hook(hookInput("PostToolUseFailure"), "toolu_1", { signal });
    expect(calls).toEqual([false, true, false]);
    expect(options.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(sessionOptions({ cwd: "/c", limits: {}, prompt: "x", env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" } }).env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
  });

  it("sets the Bash timeout of the session after options.env", () => {
    const set = sessionOptions({ cwd: "/c", limits: {}, prompt: "x", bash_timeout_ms: 900_000, env: { BASH_DEFAULT_TIMEOUT_MS: "1", BASH_MAX_TIMEOUT_MS: "2" } }).env;
    expect(set?.BASH_DEFAULT_TIMEOUT_MS).toBe("900000");
    expect(set?.BASH_MAX_TIMEOUT_MS).toBe("900000");
    const unset = sessionOptions({ cwd: "/c", limits: {}, prompt: "x" }).env;
    expect(unset?.BASH_DEFAULT_TIMEOUT_MS).toBe(process.env.BASH_DEFAULT_TIMEOUT_MS);
  });

  it("takes the Bash timeout from the longest gate, within the floor and the cap", () => {
    const gates = (...ms: number[]) => RepoGates.parse({ gates: ms.map((timeout_ms, i) => ({ id: `g${i}`, cmd: "true", timeout_ms })) });
    expect(sessionBashTimeoutMs(null)).toBeNull();
    expect(sessionBashTimeoutMs(RepoGates.parse({ gates: [] }))).toBeNull();
    expect(sessionBashTimeoutMs(GATES)).toBe(900_000);
    expect(sessionBashTimeoutMs(gates(300_000, 1_200_000))).toBe(1_200_000);
    expect(sessionBashTimeoutMs(gates(5_000))).toBe(MIN_BASH_TIMEOUT_MS);
    expect(sessionBashTimeoutMs(gates(99_000_000))).toBe(MAX_BASH_TIMEOUT_MS);
  });

  it("gives the sandbox the paths of the .claude entries, never the key of an incomplete walk", () => {
    expect(claudePaths({ "lib/.claude": "h1", [WALK_INCOMPLETE]: "", "a/b/.claude": "h2" })).toEqual(["lib/.claude", "a/b/.claude"]);
  });

  it("registers no check without after_bash", () => {
    const options = sessionOptions({ cwd: "/c", limits: {}, prompt: "x" });
    expect(options.hooks?.PostToolUse).toBeUndefined();
    expect(options.hooks?.PostToolUseFailure).toBeUndefined();
  });

  it("refuses a write of CLAUDE.md or CLAUDE.local.md at any depth, and of a file that such a file links to", () => {
    const clone = realpathSync(mkdtempSync(join(tmpdir(), "brt-nested-instructions-")));
    gitT(clone, "init", "-q");
    mkdirSync(join(clone, "src", "deep"), { recursive: true });
    writeFileSync(join(clone, "src", "rules.txt"), "rules\n");
    symlinkSync("rules.txt", join(clone, "src", "CLAUDE.md"));
    writeFileSync(join(clone, "src", "notes.txt"), "n\n");
    const state = claudeState(clone);
    expect(claudePaths(state)).toContain("src/CLAUDE.md");
    const denied = withLinkTargets(clone, claudePaths(state).filter((rel) => rel.includes("/")).map((rel) => join(clone, rel)));
    expect(denied).toEqual([join(clone, "src", "CLAUDE.md"), join(clone, "src", "rules.txt")]);
    const ctx = policyContext({ cwd: clone, limits: {}, prompt: "x", workspace: { root: clone, protected: [] }, deny_write: denied });
    const write = (path: string) => decideTool("Write", { file_path: path, content: "x" }, ctx);
    for (const path of ["src/deep/CLAUDE.md", "src/deep/claude.local.md", "CLAUDE.local.md", "node_modules/p/CLAUDE.md"]) {
      expect(write(path)).toMatchObject({ allow: false, reason: expect.stringContaining("loads when a session reads in its folder") });
    }
    expect(write("src/rules.txt")).toMatchObject({ allow: false, reason: expect.stringContaining("which Claude Code loads in a later session of this run") });
    expect(write("src/notes.txt")).toEqual({ allow: true });
    expect(write("src/deep/AGENTS.md")).toEqual({ allow: true });
    rmSync(clone, { recursive: true, force: true });
  });

  it("adds the nested .claude paths to denyWrite of the session sandbox", () => {
    const context = { home: "/nonexistent-home", state_dir: "/state", env_file: null };
    const fs = sessionSandbox({ cwd: "/c", limits: {}, prompt: "x", deny_write: ["/c/lib/.claude"] }, context).filesystem;
    expect(fs?.denyWrite).toEqual(["/c/.git", "/c/.claude", "/c/.mcp.json", "/c/lib/.claude"]);
  });
});

describe("questions of an agent", () => {
  it("answers every question with the autonomous answer", async () => {
    const input = {
      questions: [
        { question: "Which library?", header: "Library", options: [{ label: "a", description: "" }, { label: "b", description: "" }], multiSelect: false },
        { question: "Which name?", header: "Name", options: [{ label: "c", description: "" }, { label: "d", description: "" }], multiSelect: false },
      ],
    };
    expect(answerQuestions(input)).toEqual({ ...input, answers: { "Which library?": AUTONOMOUS_ANSWER, "Which name?": AUTONOMOUS_ANSWER } });
    expect(AUTONOMOUS_ANSWER).toBe("Choose your recommended option and record it as an open decision.");

    const denied: unknown[] = [];
    const canUseTool = answerPrompt({ workspace: null, cwd: "/", protected: [] }, (d) => denied.push(d));
    const signal = new AbortController().signal;
    const result = await canUseTool("AskUserQuestion", input, { signal, toolUseID: "t1" } as Parameters<typeof canUseTool>[2]);
    expect(result).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Which library?": AUTONOMOUS_ANSWER, "Which name?": AUTONOMOUS_ANSWER } } });
    expect(denied).toEqual([]);
  });
});
