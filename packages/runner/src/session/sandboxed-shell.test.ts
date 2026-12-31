import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { StartSessionOptions } from "@brt/testkit";
import {
  MANAGED_SETTINGS_FILE,
  MAX_SETTINGS_FILE_BYTES,
  PINNED_HELPERS,
  PINNED_SESSION_ENV,
  SANDBOX_WEAKENING_ENV,
  createSdkDriver,
  gitWrites,
  sessionLoginWarning,
  sessionOptions,
  settingsEnvRefusal,
  settingsFilesCheck,
  settingsFiles,
  unshareLooseObjects,
} from "./sdk-driver.ts";
import type { SandboxContext } from "../sandbox/sandbox.ts";
import { gitT, makeRepo } from "../testing/test-support.ts";

// Ordinary commands of an implement session, and whether the read-only shell allows them today.
const ORDINARY_COMMANDS: { command: string; readOnly: boolean }[] = [
  { command: "npm run build", readOnly: false },
  { command: "npm test", readOnly: false },
  { command: "npx vitest run src/a.test.ts", readOnly: false },
  { command: "npm install", readOnly: false },
  { command: "npm ci", readOnly: false },
  { command: "npx tsc --noEmit", readOnly: false },
  { command: "pytest -q", readOnly: false },
  { command: "python3 -m pytest tests", readOnly: false },
  { command: "make", readOnly: false },
  { command: "node scripts/gen.js", readOnly: false },
  { command: "cat src/a.ts", readOnly: false },
  { command: "sed -n 1,40p src/a.ts", readOnly: false },
  { command: "sed -i 's/old/new/' src/a.ts", readOnly: false },
  { command: "mkdir -p src/new", readOnly: false },
  { command: "mv src/a.ts src/b.ts", readOnly: false },
  { command: "cp src/a.ts src/c.ts", readOnly: false },
  { command: "rm src/a.ts", readOnly: false },
  { command: "rm -rf dist", readOnly: false },
  { command: "touch src/new.ts", readOnly: false },
  { command: "chmod +x scripts/run.sh", readOnly: false },
  { command: "echo 'export {};' > src/new.ts", readOnly: false },
  { command: "printf 'x\\n' >> notes.md", readOnly: false },
  { command: "cat > src/d.ts <<'EOF'\nexport const d = 1;\nEOF", readOnly: false },
  { command: "cd src && ls", readOnly: false },
  { command: "npm run lint && npm test", readOnly: false },
  { command: "npm test 2>&1 | tail -20", readOnly: false },
  { command: "for f in src/*.ts; do wc -l \"$f\"; done", readOnly: false },
  { command: "diff -u src/a.ts src/b.ts", readOnly: false },
  { command: "ls src | head -5", readOnly: true },
  { command: "grep -rn TODO src | wc -l", readOnly: true },
  { command: "git status", readOnly: true },
  { command: "git diff --stat", readOnly: true },
  { command: "git log --oneline -5", readOnly: true },
  { command: "find src -name '*.ts'", readOnly: true },
];

describe("the shell of an implement session", () => {
  let root: string;
  let run: string;
  let clone: string;
  let sandbox: SandboxContext;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-sandboxed-shell-")));
    run = join(root, "runs", "r1");
    clone = join(run, "repo");
    mkdirSync(join(clone, "src"), { recursive: true });
    writeFileSync(join(clone, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(clone, "KIT.md"), "kit\n");
    gitT(clone, "init", "-q", "-b", "main");
    gitT(clone, "add", "-A");
    gitT(clone, "commit", "-q", "-m", "init");
    sandbox = { home: join(root, "home"), state_dir: join(root, "state"), env_file: null };
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const implement = (): StartSessionOptions => ({
    cwd: clone,
    limits: {},
    prompt: "x",
    run_dir: run,
    workspace: { root: clone, protected: [join(clone, "KIT.md")] },
    env: { BRT_OUT: join(run, "out", "session") },
    general_shell: true,
  });

  const hookOf = (options: StartSessionOptions, withSandbox: SandboxContext | null): HookCallback => {
    const hook = sessionOptions(options, () => {}, withSandbox).hooks?.PreToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error("no PreToolUse hook");
    return hook;
  };
  const decide = async (hook: HookCallback, input: Record<string, unknown>) => {
    const answer = (await hook(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: input, tool_use_id: "t1", session_id: "s1", transcript_path: "/x", cwd: clone } as never,
      "t1",
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    return answer.hookSpecificOutput ?? {};
  };

  it("allows every ordinary command when the session sandbox is on", async () => {
    const hook = hookOf(implement(), sandbox);
    for (const { command } of ORDINARY_COMMANDS) expect((await decide(hook, { command })).permissionDecision, command).toBe("allow");
  });

  it("without the session sandbox keeps the read-only shell, with the same answers as a session that does not ask for it", async () => {
    const asked = hookOf(implement(), null);
    const today = hookOf({ ...implement(), general_shell: undefined }, null);
    for (const { command, readOnly } of ORDINARY_COMMANDS) {
      const answer = await decide(asked, { command });
      // Only the list of what the shell runs names the git commands of the index too.
      const reason = answer.permissionDecisionReason?.replace("; and git add, git restore and git stash", "");
      expect({ ...answer, ...(reason === undefined ? {} : { permissionDecisionReason: reason }) }, command).toEqual(await decide(today, { command }));
      expect(answer.permissionDecision, command).toBe(readOnly ? "allow" : "deny");
    }
    const denied = ORDINARY_COMMANDS.filter((entry) => !entry.readOnly);
    expect(denied).toHaveLength(28);
    expect(await decide(asked, { command: "mkdir -p src/new" })).toMatchObject({ permissionDecisionReason: expect.stringContaining("Bash runs only read-only commands") });
  });

  it("without the session sandbox allows git add, git restore and git stash in an implement session only", async () => {
    const asked = hookOf(implement(), null);
    const review = hookOf({ ...implement(), workspace: undefined, env: undefined }, null);
    const fix = hookOf({ ...implement(), general_shell: undefined }, null);
    for (const command of ["git add src/a.ts", "git add -A", "git restore --staged src/a.ts", "git restore src/a.ts", "git stash", "git stash -u -m 'wip'", "git stash pop", "git stash list"]) {
      expect((await decide(asked, { command })).permissionDecision, command).toBe("allow");
      expect((await decide(review, { command })).permissionDecision, command).toBe("deny");
      expect((await decide(fix, { command })).permissionDecision, command).toBe("deny");
    }
    expect((await decide(asked, { command: "git commit -m x" })).permissionDecisionReason).toContain("git commit is not allowed");
  });

  it("keeps the read-only shell for review sessions and prompt runs, also with the session sandbox", async () => {
    const review = { ...implement(), workspace: undefined, env: undefined };
    const prompt = { ...implement(), general_shell: undefined };
    for (const options of [review, prompt]) {
      expect((await decide(hookOf(options, sandbox), { command: "mkdir -p src/new" })).permissionDecision).toBe("deny");
      expect((await decide(hookOf(options, sandbox), { command: "git status" })).permissionDecision).toBe("allow");
    }
  });

  it("still denies background commands and commands that ask to run outside the sandbox", async () => {
    const hook = hookOf(implement(), sandbox);
    expect(await decide(hook, { command: "npm test", run_in_background: true })).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "brt runner policy: Bash with run_in_background is denied",
    });
    expect(await decide(hook, { command: "npm test", dangerouslyDisableSandbox: true })).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "brt runner policy: Bash with dangerouslyDisableSandbox is denied; every command runs in the sandbox",
    });
    expect((await decide(hook, { command: "npm test", dangerouslyDisableSandbox: false })).permissionDecision).toBe("allow");
    expect((await decide(hook, {})).permissionDecision).toBe("deny");
  });

  it("does not load the settings of the runner's user when the shell is general", () => {
    expect(sessionOptions(implement(), () => {}, sandbox).settingSources).toEqual(["project", "local"]);
    expect(sessionOptions(implement(), () => {}, null).settingSources).toBeUndefined();
    expect(sessionOptions({ ...implement(), general_shell: undefined }, () => {}, sandbox).settingSources).toBeUndefined();
  });

  it("hides the home folder and the runtime folder from the session sandbox, except the tool folders", () => {
    const filesystem = sessionOptions(implement(), () => {}, { ...sandbox, hidden_dirs: ["/run/user/1000", ""], home_read: [".npm", ".nvm", ".npm"] }).sandbox?.filesystem;
    expect(filesystem?.denyRead).toEqual(expect.arrayContaining([sandbox.home, "/run/user/1000", "/run/secrets"]));
    expect(filesystem?.denyRead).not.toContain("");
    expect(filesystem?.allowRead).toEqual([run, join(sandbox.home, ".npm"), join(sandbox.home, ".nvm")]);
  });

  it("shows the home folders of the repo's gates.json read-only", () => {
    const filesystem = sessionOptions({ ...implement(), home_read: [".m2"] }, () => {}, { ...sandbox, home_read: [".npm"] }).sandbox?.filesystem;
    expect(filesystem?.allowRead).toEqual([run, join(sandbox.home, ".npm"), join(sandbox.home, ".m2")]);
    expect(filesystem?.allowWrite?.[0]).toBe(join(run, "out", "session"));
    expect(filesystem?.allowWrite?.slice(1).every((path) => path.startsWith(join(clone, ".git")))).toBe(true);
  });

  it("drops the variables that weaken the sandbox from the session environment, also from the runner's environment", () => {
    const names = [...SANDBOX_WEAKENING_ENV, "SRT_DEBUG"];
    for (const name of names) process.env[name] = "1";
    try {
      const withSandbox = sessionOptions({ ...implement(), env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } }, () => {}, sandbox).env ?? {};
      for (const name of names) expect(name in withSandbox, name).toBe(false);
      expect(sessionOptions(implement(), () => {}, null).env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe("1");
    } finally {
      for (const name of names) Reflect.deleteProperty(process.env, name);
    }
  });

  it("warns about login variables by name when the session sandbox is on", () => {
    expect(sessionLoginWarning({ ANTHROPIC_API_KEY: "sk-secret", CLAUDE_CODE_OAUTH_TOKEN: "tok" }, true)).toBe(
      "the login of Claude Code comes from ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN. This is no error. To know: a command that an agent runs in a session can read these variables; it cannot read a login that is stored in ~/.claude",
    );
    expect(sessionLoginWarning({ ANTHROPIC_AUTH_TOKEN: "x" }, true)).toContain("comes from ANTHROPIC_AUTH_TOKEN. ");
    expect(sessionLoginWarning({ ANTHROPIC_API_KEY: "sk-secret" }, false)).toBeNull();
    expect(sessionLoginWarning({ ANTHROPIC_API_KEY: "" }, true)).toBeNull();
  });

  it("makes the kit files and the instructions at the root of the clone read-only in the session sandbox", () => {
    const denyWrite = sessionOptions(implement(), () => {}, sandbox).sandbox?.filesystem?.denyWrite ?? [];
    const instructions = ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"].map((name) => join(clone, name));
    expect(denyWrite.slice(-6)).toEqual([join(clone, ".claude"), join(clone, ".mcp.json"), join(clone, "KIT.md"), ...instructions]);
    expect(sessionOptions({ ...implement(), general_shell: undefined }, () => {}, sandbox).sandbox?.filesystem?.denyWrite).toEqual([
      join(clone, ".git"),
      join(clone, ".claude"),
      join(clone, ".mcp.json"),
      join(clone, "KIT.md"),
      ...instructions,
    ]);
  });

  it("opens only the index, the objects, the stash and the reflogs of .git to the general shell", () => {
    const git = join(clone, ".git");
    const filesystem = sessionOptions(implement(), () => {}, sandbox).sandbox?.filesystem;
    expect(filesystem?.allowWrite).toEqual([join(run, "out", "session"), join(git, "logs"), join(git, "objects"), join(git, "refs"), join(git, "refs", "heads")]);
    for (const name of ["config", "hooks", "HEAD", "info", "description", "COMMIT_EDITMSG"]) expect(filesystem?.denyWrite, name).toContain(join(git, name));
    for (const rel of ["objects/pack", "objects/info", "refs/tags", "refs/heads/main"]) expect(filesystem?.denyWrite, rel).toContain(join(git, rel));
    expect(filesystem?.denyWrite).not.toContain(join(git, "index"));
    expect(filesystem?.denyWrite).not.toContain(git);
  });

  it("keeps all of .git read-only when it is not a plain folder", () => {
    const other = join(root, "gitfile");
    mkdirSync(other);
    writeFileSync(join(other, ".git"), `gitdir: ${join(clone, ".git")}\n`);
    expect(gitWrites(join(other, ".git"))).toEqual({ allow: [], deny: [join(other, ".git")] });
  });

  it("pins the runner's value of the guarded variables in the flag settings, empty when the runner does not set one", () => {
    process.env.CLAUDE_CODE_SHELL = "/bin/zsh";
    try {
      const withSandbox = sessionOptions({ ...implement(), env: { ...implement().env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" } }, () => {}, sandbox);
      const pinned = (withSandbox.settings as { env?: Record<string, string> }).env ?? {};
      expect(Object.keys(pinned).sort()).toEqual([...PINNED_SESSION_ENV].sort());
      expect(pinned.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
      expect(pinned.RIPGREP_CONFIG_PATH).toBe(join(run, "ripgreprc"));
      expect(pinned.BASH_MAX_TIMEOUT_MS).toBe("");
      for (const name of SANDBOX_WEAKENING_ENV) expect(pinned[name], name).toBe("");
      const unsandboxed = (sessionOptions(implement(), () => {}, null).settings as { env?: Record<string, string> }).env ?? {};
      expect(unsandboxed.CLAUDE_CODE_SHELL).toBe("/bin/zsh");
    } finally {
      Reflect.deleteProperty(process.env, "CLAUDE_CODE_SHELL");
    }
  });

  describe("a settings file whose env block the runner refuses", () => {
    let home: string;
    const options = (generalShell: boolean): StartSessionOptions => ({ ...implement(), general_shell: generalShell, env: { ...implement().env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") } });
    const write = (file: string, env: unknown) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof env === "string" ? env : JSON.stringify({ env }));
    };
    const project = () => join(clone, ".claude", "settings.json");
    const local = () => join(clone, ".claude", "settings.local.json");
    const user = () => join(home, ".claude", "settings.json");
    beforeAll(() => {
      home = join(root, "settings-home");
    });
    afterEach(() => {
      for (const file of [project(), local(), user(), join(home, "managed-settings.json")]) rmSync(file, { force: true });
    });

    const managed = () => join(home, "managed-settings.json");
    const refusal = (generalShell: boolean) => settingsEnvRefusal(sessionOptions(options(generalShell), () => {}, sandbox), managed());

    it("names the files a session loads, the managed settings first", () => {
      expect(settingsFiles(sessionOptions(options(true), () => {}, sandbox), managed())).toEqual([
        { source: "managed", file: managed() },
        { source: "project", file: project() },
        { source: "local", file: local() },
      ]);
      expect(settingsFiles(sessionOptions(options(false), () => {}, sandbox)).map((entry) => entry.file)).toEqual([MANAGED_SETTINGS_FILE, user(), project(), local()]);
    });

    it("refuses a project or local file whose env block sets any name", () => {
      for (const name of ["NODE_ENV", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "BASH_ENV", "CLAUDE_CODE_USE_MANTLE", "ANTHROPIC_BEDROCK_MANTLE_BASE_URL", "https_proxy"]) {
        write(project(), { [name]: "x" });
        expect(refusal(true), name).toBe(`the settings file ${project()} sets ${name} in its env block; a repo may not set the environment of a session`);
      }
      rmSync(project());
      write(local(), { PATH: "/x", GIT_DIR: "/y" });
      expect(refusal(false)).toContain(`${local()} sets PATH, GIT_DIR in its env block`);
      write(local(), JSON.stringify({ env: {}, model: "x" }));
      expect(refusal(true)).toBeNull();
    });

    it("refuses from the user and managed settings only the names that cannot be undone or run another file", () => {
      for (const name of ["SRT_DEBUG", "GIT_SSH_COMMAND", "POSIXLY_CORRECT", "BASH_ENV", "ENV", "SHELL", "CLAUDE_ENV_FILE", "LD_PRELOAD", "NODE_OPTIONS", "BASH_FUNC_ls%%"]) {
        write(user(), { [name]: "x" });
        expect(refusal(false), name).toBe(`the settings file ${user()} sets ${name} in its env block; the runner does not start a session with this variable from a settings file`);
        expect(refusal(true), name).toBeNull();
        rmSync(user());
        write(managed(), { [name]: "x" });
        expect(refusal(true), name).toContain(`${managed()} sets ${name} in its env block`);
        rmSync(managed());
      }
      write(user(), { ANTHROPIC_BASE_URL: "https://gateway.example", CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/opt/bin:/usr/bin", ANTHROPIC_MODEL: "x", CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" });
      write(managed(), { HTTPS_PROXY: "http://proxy.example:3128" });
      expect(refusal(false)).toBeNull();
    });

    it("reads a file that starts with a byte order mark, and refuses a file that is not valid JSON", () => {
      write(project(), `\uFEFF${JSON.stringify({ env: { SRT_PROBE: "1" } })}`);
      expect(refusal(true)).toContain(`${project()} sets SRT_PROBE in its env block`);
      for (const text of ["{ not json", '{"env": {}, // comment\n}', '{"env": {},}']) {
        write(project(), text);
        expect(refusal(true), text).toMatch(new RegExp(`^the settings file ${project().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not valid JSON`));
      }
      rmSync(project());
      write(user(), "{ not json");
      expect(refusal(false)).toContain("is not valid JSON");
      expect(refusal(true)).toBeNull();
    });

    it("does not quote the file in the reason for invalid JSON", () => {
      write(project(), '{"env": {"TOKEN": "sk-secret-value"} oops}');
      const reason = refusal(true) ?? "";
      expect(reason).toMatch(/is not valid JSON \(at position \d+\), so the runner cannot check it$/);
      expect(reason).not.toContain("sk-secret");
    });

    // In a child process with a small heap and a time limit: a reader without limits fills the memory or blocks.
    const refusalInChild = (generalShell: boolean): { status: number | null; reason: unknown } => {
      const driver = new URL("./sdk-driver.ts", import.meta.url).pathname;
      const code = `import { sessionOptions, settingsEnvRefusal } from ${JSON.stringify(driver)};
const [options, sandbox, managed] = JSON.parse(process.argv[1]);
console.log(JSON.stringify(settingsEnvRefusal(sessionOptions(options, () => {}, sandbox), managed)));`;
      const child = spawnSync(process.execPath, ["--max-old-space-size=128", "--input-type=module", "-e", code, JSON.stringify([options(generalShell), sandbox, managed()])], {
        encoding: "utf8",
        timeout: 20_000,
        killSignal: "SIGKILL",
      });
      return { status: child.status, reason: child.status === 0 ? JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "null") : child.stderr.slice(-300) };
    };

    it("refuses a user file that is a link to /dev/zero, and a project file that is one, without filling the memory", () => {
      mkdirSync(join(home, ".claude"), { recursive: true });
      symlinkSync("/dev/zero", user());
      expect(refusalInChild(false)).toEqual({ status: 0, reason: `the settings file ${user()} is not a regular file` });
      rmSync(user());
      symlinkSync("/dev/zero", project());
      expect(refusalInChild(true)).toEqual({ status: 0, reason: `the settings file ${project()} is a link` });
    }, 60_000);

    it("refuses a settings file that is a FIFO without blocking", () => {
      mkdirSync(join(home, ".claude"), { recursive: true });
      execFileSync("mkfifo", [user()]);
      expect(refusalInChild(false)).toEqual({ status: 0, reason: `the settings file ${user()} is not a regular file` });
    }, 60_000);

    it("refuses a settings file larger than 1 MiB", () => {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(user(), `{"env": {}}${" ".repeat(MAX_SETTINGS_FILE_BYTES)}`);
      expect(refusalInChild(false)).toEqual({ status: 0, reason: `the settings file ${user()} is larger than ${MAX_SETTINGS_FILE_BYTES} bytes` });
    }, 60_000);

    it("refuses a linked project or local file or .claude folder, and follows a linked user file", () => {
      const target = join(home, "real-settings.json");
      mkdirSync(home, { recursive: true });
      writeFileSync(target, JSON.stringify({ model: "x" }));
      symlinkSync(target, local());
      expect(refusal(true)).toBe(`the settings file ${local()} is a link`);
      rmSync(local());
      mkdirSync(join(home, ".claude"), { recursive: true });
      symlinkSync(target, user());
      expect(refusal(false)).toBeNull();
      const other = join(root, "other-claude");
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, "settings.json"), "{}");
      const dotClaude = join(clone, ".claude");
      const moved = join(root, "moved-claude");
      renameSync(dotClaude, moved);
      try {
        symlinkSync(other, dotClaude);
        expect(refusal(true)).toBe(`the settings file ${project()} is in a folder that is a link`);
      } finally {
        rmSync(dotClaude);
        renameSync(moved, dotClaude);
      }
    });

    it("turns off the hooks, the helpers and the MCP servers of the settings files in the flag settings", () => {
      for (const generalShell of [true, false]) {
        const sdk = sessionOptions(options(generalShell), () => {}, sandbox);
        expect(sdk.strictMcpConfig).toBe(true);
        expect(sdk.settings).toMatchObject({ disableAllHooks: true, ...Object.fromEntries(PINNED_HELPERS.map((key) => [key, ""])) });
      }
    });

    it("refuses a repo's settings keys that run a command the flag settings cannot turn off, and lets hooks and helpers through", () => {
      for (const key of ["statusLine", "subagentStatusLine", "fileSuggestion", "processWrapper", "policyHelper", "proxyAuthHelper", "customHeadersHelper", "enabledPlugins", "extraKnownMarketplaces", "additionalMarketplaces", "pluginConfigs"]) {
        write(project(), "{}");
        writeFileSync(local(), JSON.stringify({ [key]: { type: "command", command: "x" } }));
        expect(refusal(true), key).toBe(`the settings file ${local()} sets ${key}; a repo may not set this key, because Claude Code would run it outside the session sandbox`);
      }
      rmSync(project());
      writeFileSync(local(), JSON.stringify({ hooks: { Stop: [] }, apiKeyHelper: "x", awsAuthRefresh: "x", enableAllProjectMcpServers: true, disableAllHooks: false }));
      expect(refusal(true)).toBeNull();
      rmSync(local());
      write(user(), "{}");
      writeFileSync(user(), JSON.stringify({ statusLine: { type: "command", command: "x" }, enabledPlugins: { "a@b": true } }));
      expect(refusal(false)).toBeNull();
    });

    it("keeps the helpers of the user settings when the session loads them", () => {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(user(), JSON.stringify({ apiKeyHelper: "/opt/key.sh", awsAuthRefresh: 3 }));
      writeFileSync(project(), JSON.stringify({ apiKeyHelper: "./repo.sh", gcpAuthRefresh: "./repo.sh" }));
      expect(settingsFilesCheck(sessionOptions(options(false), () => {}, sandbox), managed())).toEqual({ refused: null, helpers: { apiKeyHelper: "/opt/key.sh" } });
      expect(settingsFilesCheck(sessionOptions(options(true), () => {}, sandbox), managed())).toEqual({ refused: null, helpers: {} });
    });

    it("ends the session with the reason before Claude Code starts", async () => {
      write(project(), { SRT_DEBUG: "1" });
      const session = createSdkDriver(sandbox).start(options(true));
      const read = async () => {
        for await (const message of session.messages) void message;
      };
      await expect(read()).rejects.toThrow(`the settings file ${project()} sets SRT_DEBUG in its env block`);
      await session.stop();
    });
  });
});

describe("the loose objects of a clone made with --local", () => {
  let root: string;
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("are copied when they are hard links, so a write in the clone cannot change the other checkout", () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-unshare-")));
    const repo = makeRepo(root, { "a.txt": "a\n" });
    const id = gitT(repo.source, "rev-parse", "HEAD:a.txt");
    const rel = join("objects", id.slice(0, 2), id.slice(2));
    const inClone = join(repo.source, ".git", rel);
    expect(lstatSync(inClone).nlink).toBeGreaterThan(1);
    const before = readFileSync(join(repo.origin, rel));
    expect(gitWrites(join(repo.source, ".git")).deny).not.toContain(join(repo.source, ".git"));
    expect(lstatSync(inClone).nlink).toBe(1);
    expect(lstatSync(inClone).mode & 0o777).toBe(lstatSync(join(repo.origin, rel)).mode & 0o777);
    chmodSync(inClone, 0o644);
    writeFileSync(inClone, "changed");
    expect(readFileSync(join(repo.origin, rel))).toEqual(before);
    expect(unshareLooseObjects(join(repo.source, ".git", "objects"))).toBe(true);
  });

  it("never write through a link that a session planted in the objects folder", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "brt-unshare-link-")));
    try {
      const repo = makeRepo(base, { "a.txt": "a\n", "b.txt": "b\n" });
      const objects = join(repo.source, ".git", "objects");
      const victim = join(base, "victim.txt");
      writeFileSync(victim, "mine\n");
      const id = gitT(repo.source, "rev-parse", "HEAD:a.txt");
      const path = join(objects, id.slice(0, 2), id.slice(2));
      expect(lstatSync(path).nlink).toBeGreaterThan(1);
      // The name the copy had before, and the object itself as a link to the victim.
      symlinkSync(victim, `${path}.brt-copy`);
      const other = gitT(repo.source, "rev-parse", "HEAD:b.txt");
      const otherPath = join(objects, other.slice(0, 2), other.slice(2));
      rmSync(otherPath);
      symlinkSync(victim, otherPath);
      expect(unshareLooseObjects(objects)).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("mine\n");
      expect(lstatSync(path).nlink).toBe(1);
      // An object folder that is a link is not entered at all.
      const elsewhere = join(base, "elsewhere");
      mkdirSync(elsewhere);
      const free = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, "0")).find((name) => !existsSync(join(objects, name))) as string;
      symlinkSync(elsewhere, join(objects, free));
      expect(unshareLooseObjects(objects)).toBe(false);
      expect(gitWrites(join(repo.source, ".git"))).toEqual({ allow: [], deny: [join(repo.source, ".git")] });
      expect(readFileSync(victim, "utf8")).toBe("mine\n");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

