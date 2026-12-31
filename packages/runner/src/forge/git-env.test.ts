import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GateSpec } from "@brt/protocol";
import { sourceFile } from "@brt/testkit/sources";
import { runGate, runShell } from "../gates/gates.ts";
import { droppedGitVariables, gitEnvWarnings, refusesFileTransport, withoutInheritedGit } from "./git-env.ts";
import { sessionOptions } from "../session/sdk-driver.ts";
import { gitT } from "../testing/test-support.ts";
import { runnerGitEnv, withSafeGitConfig, withoutForgeCredentials } from "../workspace/workspace.ts";

describe("inherited git variables", () => {
  it("are dropped except the allowlist, and the runner keeps a few more than sessions and gates", () => {
    const env = {
      PATH: "/bin",
      GIT_DIR: "/elsewhere/.git",
      GIT_WORK_TREE: "/elsewhere",
      GIT_INDEX_FILE: "/elsewhere/index",
      GIT_CONFIG_PARAMETERS: "'safe.bareRepository'='all'",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.pager",
      GIT_CONFIG_VALUE_0: "touch /tmp/x",
      GIT_ALLOW_PROTOCOL: "https:ext:EXT:file",
      GIT_CEILING_DIRECTORIES: "/home",
      GIT_TERMINAL_PROMPT: "1",
      GIT_SSL_NO_VERIFY: "1",
      GIT_EXTERNAL_DIFF: "rm",
      GIT_CONFIG_GLOBAL: "/etc/brt/gitconfig",
      GIT_SSL_CAINFO: "/etc/ssl/company.pem",
      GIT_SSH_COMMAND: "ssh -i /k",
      GIT_EXEC_PATH: "/opt/git/libexec",
    };
    const kept = {
      PATH: "/bin",
      GIT_ALLOW_PROTOCOL: "https:file",
      GIT_CEILING_DIRECTORIES: "/home",
      GIT_TERMINAL_PROMPT: "1",
      GIT_CONFIG_GLOBAL: "/etc/brt/gitconfig",
      GIT_SSL_CAINFO: "/etc/ssl/company.pem",
    };
    expect(withoutInheritedGit(env, "session")).toEqual(kept);
    expect(withoutInheritedGit(env, "runner")).toEqual({ ...kept, GIT_SSH_COMMAND: "ssh -i /k", GIT_EXEC_PATH: "/opt/git/libexec" });
    expect(droppedGitVariables(env)).toEqual([
      "GIT_ALLOW_PROTOCOL (its ext entry)",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_VALUE_0",
      "GIT_DIR",
      "GIT_EXTERNAL_DIFF",
      "GIT_INDEX_FILE",
      "GIT_SSL_NO_VERIFY",
      "GIT_WORK_TREE",
    ]);
    expect(droppedGitVariables({ PATH: "/bin", GIT_ALLOW_PROTOCOL: "https", GIT_SSH_COMMAND: "ssh" })).toEqual([]);
    const session = withoutForgeCredentials(env, null);
    expect(session.GIT_SSH_COMMAND).toBe("/bin/false");
    expect(session.GIT_TERMINAL_PROMPT).toBe("0");
    vi.stubEnv("GIT_TERMINAL_PROMPT", "1");
    expect(sessionOptions({ cwd: "/", limits: {}, prompt: "x" }).env?.GIT_TERMINAL_PROMPT).toBe("0");
    vi.unstubAllEnvs();
    expect(session).toMatchObject({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "" });
    expect(withSafeGitConfig(env).GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(runnerGitEnv(env)).toMatchObject({ GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_TERMINAL_PROMPT: "0" });
  });

  it("warn when they refuse the file transport that every run clones over", () => {
    expect(refusesFileTransport({})).toBe(false);
    expect(refusesFileTransport({ GIT_ALLOW_PROTOCOL: "https:file" })).toBe(false);
    expect(refusesFileTransport({ GIT_ALLOW_PROTOCOL: "https" })).toBe(true);
    expect(refusesFileTransport({ GIT_ALLOW_PROTOCOL: "ext" })).toBe(true);
    expect(refusesFileTransport({ GIT_PROTOCOL_FROM_USER: "0" })).toBe(true);
    expect(refusesFileTransport({ GIT_PROTOCOL_FROM_USER: "0", GIT_ALLOW_PROTOCOL: "file" })).toBe(false);
    expect(gitEnvWarnings({ GIT_ALLOW_PROTOCOL: "https:file" })).toEqual([]);
    expect(gitEnvWarnings({ GIT_ALLOW_PROTOCOL: "https" })).toEqual([expect.stringContaining("transport 'file' not allowed")]);
    expect(gitEnvWarnings({}, { BRT_RUNNER_TOKEN: "t", GIT_SSH_COMMAND: "ssh -i /k", GIT_DIR: "/x" })).toEqual([
      "these git variables of the env file have no effect, git never sees them: GIT_DIR, GIT_SSH_COMMAND",
    ]);
  });
});

// The runner is started from an environment that points git at another repository and turns the safe
// settings off. Plain git follows it; the runner's git, a session, a gate and a setup step must not.
describe("git from a hostile runner environment", () => {
  let root: string;
  let clone: string;
  let other: string;
  let hostile: Record<string, string>;

  const probe = 'git rev-parse --absolute-git-dir; git config --get safe.bareRepository; git config --get core.fsmonitor; echo "${GIT_DIR-none}"';
  const expected = () => [join(clone, ".git"), "explicit", "false", "none"];
  const lines = (text: string) => text.trim().split("\n");

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-git-env-")));
    clone = join(root, "run", "clone");
    other = join(root, "other");
    for (const dir of [clone, other]) {
      mkdirSync(dir, { recursive: true });
      gitT(dir, "init", "-q");
    }
    hostile = {
      GIT_DIR: join(other, ".git"),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: join(other, ".git", "index"),
      GIT_CONFIG_PARAMETERS: "'safe.bareRepository'='all' 'core.fsmonitor'='true'",
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const stubHostile = () => {
    for (const [name, value] of Object.entries(hostile)) vi.stubEnv(name, value);
  };

  it("misleads git that only adds the safe settings, so the setup of this test holds", () => {
    const out = execFileSync("bash", ["-c", probe], { cwd: clone, env: { ...withSafeGitConfig(process.env), ...hostile }, encoding: "utf8" });
    expect(lines(out)).toEqual([join(other, ".git"), "all", "true", join(other, ".git")]);
  });

  // The runner's git, gh and hook environments are built when their module loads, so these run in a new process.
  const inRunner = (module: string, body: string, env: Record<string, string> = hostile) => {
    const script = `const m = await import(${JSON.stringify(pathToFileURL(sourceFile("runner", module)).href)});\n${body}`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: clone, env: { ...process.env, ...env }, encoding: "utf8", timeout: 30_000 });
    expect(run.status, run.stderr).toBe(0);
    return run.stdout;
  };

  it("does not reach the runner's own git calls", () => {
    const out = inRunner(
      "workspace.ts",
      `for (const args of [["rev-parse", "--absolute-git-dir"], ["config", "--get", "safe.bareRepository"], ["config", "--get", "core.fsmonitor"]]) process.stdout.write(await m.git(args, { cwd: process.cwd() }));`,
    );
    expect(lines(out)).toEqual(expected().slice(0, 3));
  });

  it("does not reach the commit-msg hook of the delivery", () => {
    const hook = join(root, "commit-msg");
    writeFileSync(hook, `#!/usr/bin/env bash\n${probe}\n`);
    chmodSync(hook, 0o755);
    const out = inRunner("deliver.ts", `const r = await m.runHook(${JSON.stringify(hook)}, "msg", process.cwd()); if (!r.ok) process.exit(1); process.stdout.write(r.output);`);
    expect(lines(out)).toEqual(expected());
  });

  it("does not reach gh", () => {
    const fakeGh = join(root, "gh");
    writeFileSync(fakeGh, `#!/usr/bin/env bash\necho "\${GIT_DIR-none} \${GIT_CONFIG_PARAMETERS-none} \${GIT_WORK_TREE-none}"\n`);
    chmodSync(fakeGh, 0o755);
    expect(inRunner("forge.ts", `process.stdout.write(await m.gh(${JSON.stringify(fakeGh)}, ["api", "x"]));`).trim()).toBe("none none none");
  });

  it("keeps a variable that only makes git refuse more, without its ext entry", () => {
    const source = join(root, "source");
    mkdirSync(source);
    gitT(source, "init", "-q");
    const marker = join(root, "PWNED");
    const body = (url: string) =>
      `try { await m.git(["ls-remote", ${JSON.stringify(url)}], { cwd: process.cwd() }); console.log("allowed"); } catch (err) { console.log(String(err.message).includes("not allowed") ? "refused" : err.message); }`;
    expect(inRunner("workspace.ts", body(pathToFileURL(source).href), { GIT_ALLOW_PROTOCOL: "https" }).trim()).toBe("refused");
    expect(inRunner("workspace.ts", body(`ext::sh -c touch% ${marker}`), { GIT_ALLOW_PROTOCOL: "ext:file" }).trim()).toBe("refused");
    expect(existsSync(marker)).toBe(false);
  });

  it("is named, without its value, in a warning when the runner starts", () => {
    const env = { ...process.env, ...hostile, GIT_SSL_NO_VERIFY: "1", GIT_CONFIG_PARAMETERS: "'http.extraHeader'='Authorization: secret-value'", HOME: root, BRT_ENV_FILE: join(root, "missing.env") };
    const run = spawnSync(process.execPath, [sourceFile("runner", "main.ts")], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    expect(run.status).toBe(1);
    const warn = run.stderr.split("\n").find((line) => line.startsWith("[warn] brt runner ignores these git variables"));
    expect(warn).toContain("GIT_CONFIG_PARAMETERS, GIT_DIR, GIT_INDEX_FILE, GIT_SSL_NO_VERIFY, GIT_WORK_TREE");
    expect(run.stderr).not.toContain("secret-value");
  });

  it("is named when it stands in the env file, and so is a refused file transport", () => {
    const file = join(root, "runner.env");
    writeFileSync(file, "GIT_SSH_COMMAND=ssh -i /secret-key\nGIT_DIR=/x\n", { mode: 0o600 });
    const env = { ...process.env, GIT_ALLOW_PROTOCOL: "https", HOME: root, BRT_ENV_FILE: file, BRT_RUNNER_TOKEN: "" };
    const run = spawnSync(process.execPath, [sourceFile("runner", "main.ts")], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("[warn] these git variables of the env file have no effect, git never sees them: GIT_DIR, GIT_SSH_COMMAND");
    expect(run.stderr).toContain("transport 'file' not allowed");
    expect(run.stderr).not.toContain("secret-key");
  });

  it("does not reach a session", () => {
    stubHostile();
    const env = sessionOptions({ cwd: clone, limits: {}, prompt: "x", run_dir: join(root, "run") }).env as NodeJS.ProcessEnv;
    expect(lines(execFileSync("bash", ["-c", probe], { cwd: clone, env, encoding: "utf8" }))).toEqual(expected());
  });

  it("does not reach a gate", async () => {
    stubHostile();
    const result = await runGate(GateSpec.parse({ id: "git", cmd: probe }), { clone, out_root: join(root, "run", "out"), round: 1 });
    expect(result.status, result.output_tail).toBe("passed");
    expect(lines(result.output_tail)).toEqual(expected());
  });

  it("does not reach a setup step", async () => {
    stubHostile();
    const result = await runShell({ cmd: probe, cwd: clone, timeout_ms: 10_000 });
    expect(lines(result.output_tail)).toEqual(expected());
  });
});
