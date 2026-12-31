import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoRoot } from "@brt/testkit/sources";
import { hookSocketPath, startHookSocket, type HookRequest } from "../session/hook-listener.ts";

const SCRIPT = join(repoRoot, "deploy/install-runner.sh");
const has = (program: string): boolean => spawnSync("bash", ["-c", `command -v ${program}`], { stdio: "ignore" }).status === 0;
const missing = ["jq", "curl"].filter((program) => !has(program));

type Handler = { type: string; command?: string; url?: string; timeout?: number };
type Settings = { hooks?: Record<string, { matcher?: string; hooks: Handler[] }[]>; [key: string]: unknown };

const OLD_HTTP: Handler & Record<string, unknown> = {
  type: "http",
  url: "http://127.0.0.1:7411/hook",
  timeout: 2,
  headers: { "X-Brt-Hook-Secret": "$BRT_HOOK_SECRET", "X-Brt-Run-Id": "$BRT_RUN_ID" },
  allowedEnvVars: ["BRT_HOOK_SECRET", "BRT_RUN_ID"],
  onFailure: "continue",
};
const FOREIGN: Handler = { type: "command", command: "echo mine" };

describe.skipIf(missing.length > 0)("install-runner.sh --hooks", () => {
  let root: string;
  let home: string;
  let state: string;
  let settings: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-install-hooks-")));
    home = join(root, "home");
    state = join(root, "state");
    settings = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(state, { mode: 0o700 });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const install = (...args: string[]) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), LC_ALL: "C.UTF-8" };
    return spawnSync("bash", [SCRIPT, ...args, ...(args.includes("--state-dir") ? [] : ["--state-dir", state])], { env, encoding: "utf8" });
  };
  // Not spawnSync: a socket listener of the test needs the event loop while the script runs.
  const installAsync = (...args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), LC_ALL: "C.UTF-8" };
      const child = spawn("bash", [SCRIPT, ...args, "--state-dir", state], { env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (status) => done({ status, stdout, stderr }));
    });
  const read = (): Settings => JSON.parse(readFileSync(settings, "utf8")) as Settings;
  const handlers = (s: Settings): [string, Handler][] => Object.entries(s.hooks ?? {}).flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => [event, h] as [string, Handler])));

  it("replaces the HTTP hooks of an older install with command hooks once the runner listens on its socket", async () => {
    writeFileSync(settings, JSON.stringify({ theme: "dark", hooks: { Stop: [{ hooks: [FOREIGN] }, { hooks: [OLD_HTTP] }], PreToolUse: [{ matcher: "*", hooks: [OLD_HTTP, FOREIGN] }] } }));
    const before = readFileSync(settings, "utf8");
    const notYet = await installAsync("--hooks", "--apply");
    expect(notYet.status).toBe(1);
    expect(notYet.stderr).toContain(`no runner answers on ${hookSocketPath(state)}`);
    expect(notYet.stderr).toContain("Restart the runner first");
    expect(readFileSync(settings, "utf8")).toBe(before);
    const socket = await startHookSocket({ path: hookSocketPath(state), onHook: () => {}, log: () => {} });
    const first = await installAsync("--hooks", "--apply");
    await socket.close();
    expect(first.status, first.stderr).toBe(0);
    const after = read();
    expect(after.theme).toBe("dark");
    const all = handlers(after);
    expect(all.filter(([, h]) => h.type === "http")).toEqual([]);
    expect(all.filter(([, h]) => h.command === "echo mine").map(([event]) => event).sort()).toEqual(["PreToolUse", "Stop"]);
    const ours = all.filter(([, h]) => h.command?.startsWith("curl "));
    expect(ours.map(([event]) => event).sort()).toEqual(
      ["PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "SubagentStart", "SubagentStop", "UserPromptSubmit"].sort(),
    );
    expect(ours[0]?.[1]).toEqual({
      type: "command",
      timeout: 5,
      command: `curl -s -m 2 --unix-socket '${hookSocketPath(state)}' -H 'Content-Type: application/json' -H "X-Brt-Run-Id: \${BRT_RUN_ID:-}" --data-binary @- http://localhost/hook >/dev/null 2>&1 || true`,
    });
    expect(readdirSync(join(home, ".claude")).filter((name) => name.includes("brt-backup"))).toHaveLength(1);

    const again = install("--hooks", "--apply");
    expect(again.stdout).toContain("No change: the brt hooks are already there.");

    const removed = install("--remove-hooks", "--apply");
    expect(removed.status, removed.stderr).toBe(0);
    expect(handlers(read()).map(([, h]) => h)).toEqual([FOREIGN, FOREIGN]);
  });

  it("changes nothing when the state folder is missing or belongs to another user, so the hooks that work stay", () => {
    const before = JSON.stringify({ hooks: { Stop: [{ hooks: [OLD_HTTP] }] } });
    writeFileSync(settings, before);
    const missing = install("--hooks", "--apply", "--state-dir", join(root, "nowhere"));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`${join(root, "nowhere")} does not exist. Start the runner first`);
    expect(missing.stderr).toContain("Nothing was changed. For a runner that runs as another user, such as brt, use --http-hooks.");
    const foreign = install("--hooks", "--apply", "--state-dir", "/usr");
    expect(foreign.status).toBe(1);
    // In a user namespace, as in the gate sandbox, the folders of root belong to nobody.
    const owner = spawnSync("stat", ["-c", "%U", "/usr"], { encoding: "utf8" }).stdout.trim();
    expect(owner).not.toBe("");
    expect(foreign.stderr).toContain(`/usr belongs to user ${owner}, not to you`);
    expect(readFileSync(settings, "utf8")).toBe(before);
    expect(readdirSync(join(home, ".claude"))).toEqual(["settings.json"]);
  });

  it("says which hook group is not an object, and writes nothing", () => {
    for (const [hooksValue, where] of [
      [{ Stop: ["x"] }, "hooks.Stop[0]"],
      [{ Stop: [{ hooks: [] }, { hooks: "x" }] }, "hooks.Stop[1]"],
      [{ Stop: { hooks: [] } }, "hooks.Stop"],
    ] as const) {
      const before = JSON.stringify({ hooks: hooksValue });
      writeFileSync(settings, before);
      const result = install("--hooks", "--apply");
      expect(result.status, where).toBe(1);
      expect(result.stderr).toBe(`${settings}: ${where} is not a hook group (an object with a list in "hooks"). Nothing was written; fix it by hand first.\n`);
      expect(readFileSync(settings, "utf8")).toBe(before);
    }
  });

  it("says that curl is missing when it would check the socket", () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    for (const tool of ["bash", "jq", "readlink", "dirname", "stat", "id", "wc", "diff", "mktemp", "cp", "chmod", "mv", "mkdir", "date", "grep", "sed", "cat"]) {
      const found = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (found) symlinkSync(found, join(bin, tool));
    }
    const before = JSON.stringify({ hooks: { Stop: [{ hooks: [OLD_HTTP] }] } });
    writeFileSync(settings, before);
    const env = { PATH: bin, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
    const result = spawnSync(join(bin, "bash"), [SCRIPT, "--hooks", "--apply", "--state-dir", state], { env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("curl is not installed");
    expect(result.stderr).not.toContain("no runner answers");
    expect(readFileSync(settings, "utf8")).toBe(before);
  });

  it("checks the state folder only for --hooks", () => {
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [OLD_HTTP] }] } }));
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), BRT_STATE_DIR: "relative" };
    const removed = spawnSync("bash", [SCRIPT, "--remove-hooks", "--apply"], { env, encoding: "utf8" });
    expect(removed.status, removed.stderr).toBe(0);
    expect(read()).toEqual({});
  });

  it("writes the HTTP hooks with --http-hooks for a runner of another user, in place of the command hooks", async () => {
    expect(install("--hooks", "--apply").status).toBe(0);
    const http = install("--http-hooks", "--apply", "--hook-port", "7420", "--state-dir", "/var/lib/brt/.local/share/brt");
    expect(http.status, http.stderr).toBe(0);
    expect(http.stdout).toContain("export BRT_HOOK_SECRET=");
    const all = handlers(read());
    expect(all.filter(([, h]) => h.type === "command")).toEqual([]);
    expect(all.map(([event]) => event)).not.toContain("SessionStart");
    expect(all).toHaveLength(8);
    expect(all[0]?.[1]).toMatchObject({ type: "http", url: "http://127.0.0.1:7420/hook", timeout: 2, headers: OLD_HTTP.headers, allowedEnvVars: OLD_HTTP.allowedEnvVars });
    const socket = await startHookSocket({ path: hookSocketPath(state), onHook: () => {}, log: () => {} });
    expect((await installAsync("--hooks", "--apply")).status).toBe(0);
    await socket.close();
    expect(handlers(read()).filter(([, h]) => h.type === "http")).toEqual([]);
  });

  it("counts the socket path in bytes, as the runner does", () => {
    const deep = join(root, "é".repeat(Math.ceil((107 - join(root, "/hooks/hook.sock").length) / 2) + 1));
    expect(deep.length + "/hooks/hook.sock".length).toBeLessThanOrEqual(107);
    const result = install("--hooks", "--state-dir", deep);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("is longer than 107 bytes");
  });

  it("writes hooks that post to the runner's socket, and do nothing with exit 0 when the runner is down", async () => {
    expect(install("--hooks", "--apply").status).toBe(0);
    const command = handlers(read())[0]?.[1].command ?? "";
    const payload = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "it's a \"test\"" });
    const started = Date.now();
    for (const shell of ["sh", "bash"]) expect(await post(shell, command, payload, {})).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(Date.now() - started).toBeLessThan(2000);

    const received: HookRequest[] = [];
    const socket = await startHookSocket({ path: hookSocketPath(state), onHook: (r) => received.push(r), log: () => {} });
    try {
      expect(await post("sh", command, payload, {})).toEqual({ status: 0, stdout: "", stderr: "" });
      expect(await post("bash", command, payload, { BRT_RUN_ID: "run-9" })).toEqual({ status: 0, stdout: "", stderr: "" });
      await new Promise((r) => setTimeout(r, 20));
      expect(received).toEqual([
        { payload: JSON.parse(payload), brt_run_id: "" },
        { payload: JSON.parse(payload), brt_run_id: "run-9" },
      ]);
    } finally {
      await socket.close();
    }
  });
});

// Runs a hook command as Claude Code does: the hook input on stdin. Not spawnSync: the listener needs the event loop.
function post(shell: string, command: string, input: string, env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    // Without HOME, bash finds the person's home by itself and reads their ~/.bashrc, because stdin is a socket.
    const child = spawn(shell, ["-c", command], { env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (status) => done({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}
