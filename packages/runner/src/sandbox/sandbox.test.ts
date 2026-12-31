import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GateSpec, type RepoSandbox } from "@brt/protocol";
import { closeRound, roundGuard, runGate, runShell } from "../gates/gates.ts";
import { hookSocketPath, startHookSocket, type HookRequest } from "../session/hook-listener.ts";
import { must } from "../testing/test-support.ts";
import { removeTree } from "../workspace/workspace.ts";
import {
  DEFAULT_HOME_RO,
  DEFAULT_HOME_RW,
  bwrapArgs,
  checkHomeEntry,
  createGateSandbox,
  databaseHiding,
  describeSandboxOpened,
  repoSandboxOpened,
  parseSandboxSettings,
  probeSandbox,
  RUN_KEEP,
  RUN_RESOLVER,
  resolveSandbox,
  runKeep,
  sandboxEnv,
  type GateSandbox,
  type SandboxSettings,
} from "./sandbox.ts";
import { sandboxMissing } from "../testing/sandbox-test-support.ts";

const settings = (over: Partial<SandboxSettings> = {}): SandboxSettings => ({ mode: "auto", home_rw: DEFAULT_HOME_RW, home_ro: DEFAULT_HOME_RO, gate_network: true, ...over });

const noAllow = { cidrs: [], endpoints: [] };

describe("sandbox settings", () => {
  it("defaults to require, which fails closed, with the tool caches and gates on the network", () => {
    expect(parseSandboxSettings({})).toEqual({ mode: "require", home_rw: [".npm", ".cache"], home_ro: DEFAULT_HOME_RO, gate_network: true, cache: "run", net: "proxy", gate_allow: noAllow });
    expect(
      parseSandboxSettings({ BRT_SANDBOX: "require", BRT_SANDBOX_GATE_NET: "0", BRT_SANDBOX_HOME_RW: " .npm , .cargo/registry/ ", BRT_SANDBOX_HOME_RO: "", BRT_SANDBOX_CACHE: "shared", BRT_SANDBOX_NET: "host" }),
    ).toEqual({
      mode: "require",
      home_rw: [".npm", ".cargo/registry"],
      home_ro: [],
      gate_network: false,
      cache: "shared",
      net: "host",
      gate_allow: noAllow,
    });
    expect(parseSandboxSettings({ BRT_SANDBOX_GATE_ALLOW: " 10.1.2.3:5432, 192.168.1.0/24, db.internal:5432 " }).gate_allow).toEqual({
      cidrs: [{ address: "192.168.1.0", prefix: 24, family: "ipv4" }],
      endpoints: [
        { host: "10.1.2.3", port: 5432 },
        { host: "db.internal", port: 5432 },
      ],
    });
    expect(() => parseSandboxSettings({ BRT_SANDBOX_GATE_ALLOW: "nope" })).toThrow(/BRT_SANDBOX_GATE_ALLOW/);
    expect(() => parseSandboxSettings({ BRT_SANDBOX: "on" })).toThrow(/auto, require or off/);
    expect(() => parseSandboxSettings({ BRT_SANDBOX_GATE_NET: "yes" })).toThrow(/0 or 1/);
    expect(() => parseSandboxSettings({ BRT_SANDBOX_CACHE: "none" })).toThrow(/run or shared/);
    expect(() => parseSandboxSettings({ BRT_SANDBOX_NET: "on" })).toThrow(/proxy or host/);
  });

  it("refuses absolute paths, '..', the home folder itself and credentials in the home lists", () => {
    expect(checkHomeEntry("X", "./.npm/")).toBe(".npm");
    expect(() => checkHomeEntry("X", "/etc")).toThrow(/relative/);
    expect(() => checkHomeEntry("X", "../other")).toThrow(/\.\./);
    expect(() => checkHomeEntry("X", ".cache/../.ssh")).toThrow(/\.\./);
    expect(() => checkHomeEntry("X", ".")).toThrow(/home folder itself/);
    for (const bad of ["cache\0", "ca\nche", "cache\x7f/x", "\x1bcache"]) expect(() => checkHomeEntry("X", bad), JSON.stringify(bad)).toThrow(/control character/);
    for (const secret of [".ssh", ".config/gh", ".config/gh/hosts.yml", ".config/glab-cli", ".config/glab-cli/config.yml", ".config/twg", ".config/twg/auth.conf", ".claude", ".claude.json", ".claude-work", ".netrc", ".git-credentials", ".config/git", ".config/brt", ".local/share/brt"]) {
      expect(() => checkHomeEntry("X", secret), secret).toThrow(/credentials/);
    }
    expect(() => parseSandboxSettings({ BRT_SANDBOX_HOME_RO: ".nvm,/opt" })).toThrow(/BRT_SANDBOX_HOME_RO: "\/opt"/);
  });
});

describe("bwrap arguments", () => {
  it("hides the home folder, the state folder and the secrets a bound folder holds, then binds the run back", () => {
    const args = bwrapArgs({
      home: "/home/u",
      state_dir: "/home/u/.cache/brt",
      hide_late: ["/srv/work", "/srv/work/solar", "/home/u/Projects"],
      run_dir: "/home/u/.cache/brt/runs/r1",
      clones: ["/home/u/.cache/brt/runs/r1/repo"],
      protect: ["/home/u/.cache/brt/runs/r1/repo/.git", "/home/u/.cache/brt/runs/r1/repo/.claude"],
      extra_rw: ["/home/u/.cache/brt/runs/r1/out/0/g", "/home/u/.cache/brt/runs/r1/repo/.git/x"],
      home_ro: ["/home/u/.nvm", "/home/u/.cargo"],
      home_rw: ["/home/u/.npm", "/home/u/.cache"],
      masks: [
        { path: "/home/u/.ssh", dir: true },
        { path: "/home/u/.cargo/credentials.toml", dir: false },
      ],
      hidden_files: ["/etc/brt/runner.env", "/home/u/.config/brt/runner.env"],
      hidden_dirs: ["/run/user/1000"],
      network: false,
      cwd: "/home/u/.cache/brt/runs/r1/repo",
    });
    expect(args).toEqual([
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--tmpfs", "/home/u",
      "--tmpfs", "/run/user/1000",
      "--ro-bind", "/home/u/.nvm", "/home/u/.nvm",
      "--ro-bind", "/home/u/.cargo", "/home/u/.cargo",
      "--bind", "/home/u/.npm", "/home/u/.npm",
      "--bind", "/home/u/.cache", "/home/u/.cache",
      "--ro-bind", "/dev/null", "/home/u/.cargo/credentials.toml",
      "--ro-bind", "/dev/null", "/etc/brt/runner.env",
      "--tmpfs", "/srv/work",
      "--tmpfs", "/home/u/.cache/brt",
      "--ro-bind", "/home/u/.cache/brt/runs/r1", "/home/u/.cache/brt/runs/r1",
      "--bind", "/home/u/.cache/brt/runs/r1/repo", "/home/u/.cache/brt/runs/r1/repo",
      "--ro-bind", "/home/u/.cache/brt/runs/r1/repo/.git", "/home/u/.cache/brt/runs/r1/repo/.git",
      "--ro-bind", "/home/u/.cache/brt/runs/r1/repo/.claude", "/home/u/.cache/brt/runs/r1/repo/.claude",
      "--bind", "/home/u/.cache/brt/runs/r1/out/0/g", "/home/u/.cache/brt/runs/r1/out/0/g",
      "--unshare-user", "--disable-userns",
      "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
      "--die-with-parent", "--new-session",
      "--chdir", "/home/u/.cache/brt/runs/r1/repo",
    ]);
  });

  it("binds a protected path outside the clones only where the sandbox shows it and no other mount lies inside it", () => {
    const protect = [
      "/home/u/.cache/store/pkg/.claude",
      "/home/u/elsewhere/pkg/.claude",
      "/tmp/pkg/.claude",
      "/usr/lib/pkg/.claude",
      "/",
      "/home/u/.cache",
      "/home/u/.cache/brt/runs/r1",
      "/home/u/.cache/brt/other/.claude",
      "/home/u/.ssh/x",
    ];
    const args = bwrapArgs({
      home: "/home/u",
      state_dir: "/home/u/.cache/brt",
      hide_late: [],
      run_dir: "/home/u/.cache/brt/runs/r1",
      clones: ["/home/u/.cache/brt/runs/r1/repo"],
      protect,
      extra_rw: [],
      home_ro: [],
      home_rw: ["/home/u/.cache"],
      masks: [{ path: "/home/u/.ssh", dir: true }],
      hidden_files: [],
      hidden_dirs: [],
      network: true,
      cwd: "/home/u/.cache/brt/runs/r1/repo",
    });
    const bound = args.flatMap((arg, i) => (arg === "--ro-bind" && args[i + 1] !== "/" ? [args[i + 1]] : []));
    expect(bound).toEqual(["/home/u/.cache/brt/runs/r1", "/home/u/.cache/store/pkg/.claude", "/usr/lib/pkg/.claude"]);
  });

  it("keeps the network when asked", () => {
    const args = bwrapArgs({ home: "/h", state_dir: "/s", hide_late: [], run_dir: "/s/runs/r", clones: [], protect: [], extra_rw: [], home_ro: [], home_rw: [], masks: [], hidden_files: [], hidden_dirs: [], network: true, cwd: "/s/runs/r" });
    expect(args).not.toContain("--unshare-net");
    expect(args).toContain("--unshare-pid");
  });

  it("gives each run its own copy of the writable home folders: an overlay on the worker's folder, or an empty folder", () => {
    const base = { home: "/h", state_dir: "/s", hide_late: [], run_dir: "/s/runs/r", clones: [], protect: [], extra_rw: [], home_ro: ["/h/.nvm"], home_rw: ["/h/.gradle/caches"], masks: [], hidden_files: [], hidden_dirs: [], network: false, cwd: "/s/runs/r" };
    const args = bwrapArgs({
      ...base,
      home_private: [
        { dir: "/h/.cache", lower: "/h/.cache", upper: "/s/runs/r/.sandbox-home/.cache/upper", work: "/s/runs/r/.sandbox-home/.cache/work" },
        { dir: "/h/.npm", upper: "/s/runs/r/.sandbox-home/.npm/upper" },
      ],
      masks: [{ path: "/h/.cache/huggingface/token", dir: false }],
    });
    const at = (...seq: string[]) => args.findIndex((_, index) => seq.every((arg, offset) => args[index + offset] === arg));
    const overlay = at("--overlay-src", "/h/.cache", "--overlay", "/s/runs/r/.sandbox-home/.cache/upper", "/s/runs/r/.sandbox-home/.cache/work", "/h/.cache");
    const empty = at("--bind", "/s/runs/r/.sandbox-home/.npm/upper", "/h/.npm");
    // After the read-only folders, before a repo's shared writable folder and before the masks.
    expect(at("--ro-bind", "/h/.nvm", "/h/.nvm")).toBeLessThan(overlay);
    expect(overlay).toBeLessThan(empty);
    expect(empty).toBeLessThan(at("--bind", "/h/.gradle/caches", "/h/.gradle/caches"));
    expect(at("--ro-bind", "/dev/null", "/h/.cache/huggingface/token")).toBeGreaterThan(empty);
    expect(args).toContain("--as-pid-1");
    // Without an overlay, bwrap's own init stays.
    expect(bwrapArgs({ ...base, home_private: [{ dir: "/h/.npm", upper: "/s/runs/r/.sandbox-home/.npm/upper" }] })).not.toContain("--as-pid-1");
  });

  it("with the gate proxy, gives a command with the network its own network namespace and runs it through the bridge", () => {
    const base = { home: "/h", state_dir: "/s", hide_late: [], run_dir: "/s/runs/r", clones: [], protect: [], extra_rw: [], home_ro: [], home_rw: [], masks: [], hidden_files: [], hidden_dirs: [], cwd: "/s/runs/r" };
    const net_proxy = { socket: "/s/net/gate-net-1.sock", node: "/usr/bin/node" };
    const args = bwrapArgs({ ...base, network: true, net_proxy });
    expect(args).toContain("--unshare-net");
    expect(args.join(" ")).toContain("--ro-bind /s/net/gate-net-1.sock /tmp/.brt-gate-net.sock --ro-bind /usr/bin/node /usr/bin/node");
    expect(args.slice(-6, -4)).toEqual(["/usr/bin/node", "-e"]);
    expect(args.slice(-3)).toEqual(["--", "/tmp/.brt-gate-net.sock", ""]);
    expect(args.indexOf("--tmpfs")).toBeLessThan(args.indexOf("/tmp/.brt-gate-net.sock"));
    // Without the network, the proxy is not used at all.
    const offline = bwrapArgs({ ...base, network: false, net_proxy });
    expect(offline).toContain("--unshare-net");
    expect(offline.join(" ")).not.toContain("gate-net");
    expect(offline).not.toContain("/usr/bin/node");
  });

  it("empties /run and keeps only the listed paths, after /tmp and before the home folder", () => {
    const base = { home: "/h", state_dir: "/s", hide_late: [], run_dir: "/s/runs/r", clones: [], protect: [], extra_rw: [], home_ro: [], home_rw: [], masks: [], hidden_files: [], hidden_dirs: ["/run/user/1000"], network: false, cwd: "/s/runs/r" };
    const args = bwrapArgs({ ...base, run_keep: [{ path: "/run/current-system", link: "/nix/store/abc-system" }, { path: "/run/wrappers" }] });
    expect(args.join(" ")).toContain("--tmpfs /tmp --tmpfs /run --symlink /nix/store/abc-system /run/current-system --ro-bind /run/wrappers /run/wrappers --tmpfs /h --tmpfs /run/user/1000");
    expect(bwrapArgs(base)).not.toContain("/run");
    expect(runKeep(false).every((keep) => RUN_KEEP.includes(keep.path))).toBe(true);
    expect(runKeep(true).every((keep) => [...RUN_KEEP, ...RUN_RESOLVER].includes(keep.path))).toBe(true);
  });

  it("gives each run its own socket of the gate proxy", () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "brt-sandbox-sock-")));
    try {
      const sockets = new Map<string, string>();
      const box = createGateSandbox(settings({ home_rw: [] }), {
        home: join(scratch, "home"),
        state_dir: join(scratch, "state"),
        env_file: null,
        net_socket: "/s/net/gate-net-1.sock",
        net_socket_for: (runDir) => sockets.get(runDir) ?? (sockets.set(runDir, `/s/net/gate-net-1-${sockets.size}.sock`), `/s/net/gate-net-1-${sockets.size - 1}.sock`),
      });
      const socketOf = (runDir: string) => {
        const args = box.args({ run_dir: runDir, cwd: scratch, network: true });
        return args[args.indexOf("/tmp/.brt-gate-net.sock") - 1];
      };
      expect(socketOf(join(scratch, "a"))).toBe("/s/net/gate-net-1-0.sock");
      expect(socketOf(join(scratch, "b"))).toBe("/s/net/gate-net-1-1.sock");
      expect(socketOf(join(scratch, "a"))).toBe("/s/net/gate-net-1-0.sock");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("passes only the allowed environment", () => {
    expect(
      sandboxEnv({ PATH: "/bin", HOME: "/h", LC_ALL: "C", GIT_CONFIG_COUNT: "1", GH_TOKEN: "x", BRT_RUNNER_TOKEN: "y", AWS_SECRET_ACCESS_KEY: "z", SSH_AUTH_SOCK: "/s", GH_CONFIG_DIR: "/r/no-forge" }),
    ).toEqual({ PATH: "/bin", HOME: "/h", LC_ALL: "C", GIT_CONFIG_COUNT: "1", GH_CONFIG_DIR: "/r/no-forge" });
  });
});

describe("sandbox mode", () => {
  const ctx = { home: "/h", state_dir: "/s", env_file: null, net_socket: "/s/net/gate-net-1.sock" };
  const broken = () => ({ ok: false as const, error: "bwrap: setting up uid map: Permission denied" });
  const works = () => ({ ok: true as const });

  it("refuses to start in require mode when bwrap does not work", async () => {
    await expect(resolveSandbox(settings({ mode: "require" }), ctx, { probe: broken })).rejects.toThrow(/BRT_SANDBOX=require.*Permission denied/);
  });

  it("runs without a sandbox only when auto is set explicitly, and says that it is degraded", async () => {
    const resolved = await resolveSandbox(settings(), ctx, { probe: broken });
    expect(resolved.gates).toBeNull();
    expect(resolved.sessions).toBe(false);
    expect(resolved.notes.join()).toContain("BRT_SANDBOX=auto, degraded");
    expect(resolved.notes.join()).toContain("unsandboxed");
    expect(resolved.notes.join()).toContain("Permission denied");
    await expect(resolveSandbox(parseSandboxSettings({}), ctx, { probe: broken })).rejects.toThrow(/BRT_SANDBOX=require.*Permission denied/);
  });

  it("turns the session sandbox on only with socat, and nothing when off", async () => {
    expect(await resolveSandbox(settings(), ctx, { probe: works, has: () => false })).toMatchObject({ sessions: false });
    expect(await resolveSandbox(settings(), ctx, { probe: works, has: (name) => name === "socat" })).toMatchObject({ sessions: true });
    const off = await resolveSandbox(settings({ mode: "off" }), ctx, { probe: works, has: () => true });
    expect(off).toMatchObject({ gates: null, sessions: false });
    expect(off.notes.join()).toContain("unsandboxed");
  });

  it("needs socat for both layers in require mode; auto mode says that sessions run gate commands outside the sandbox", async () => {
    await expect(resolveSandbox(settings({ mode: "require" }), ctx, { probe: works, has: () => false })).rejects.toThrow(/BRT_SANDBOX=require.*socat/);
    expect(await resolveSandbox(settings({ mode: "require" }), ctx, { probe: works, has: () => true })).toMatchObject({ sessions: true });
    const auto = await resolveSandbox(settings(), ctx, { probe: works, has: () => false });
    expect(auto.notes).toEqual([expect.stringContaining("outside any sandbox")]);
  });

  it("uses the gate proxy when the bridge works, and says so when it falls back to the worker's network", async () => {
    expect(await resolveSandbox(settings(), ctx, { probe: works, has: () => true })).toMatchObject({ net: "proxy", cache: "overlay", notes: [] });
    const noBridge = (_: GateSandbox, __: string, network?: boolean) => (network ? { ok: false as const, error: "node: not found" } : { ok: true as const });
    const auto = await resolveSandbox(settings(), ctx, { probe: noBridge, has: () => true });
    expect(auto).toMatchObject({ net: "host", notes: [expect.stringMatching(/loopback services: node: not found/)] });
    expect(auto.context.net_socket).toBeUndefined();
    await expect(resolveSandbox(settings({ mode: "require" }), ctx, { probe: noBridge, has: () => true })).rejects.toThrow(/BRT_SANDBOX=require.*loopback.*BRT_SANDBOX_NET=host/);
    const noSocket = { home: ctx.home, state_dir: ctx.state_dir, env_file: ctx.env_file };
    expect(await resolveSandbox(settings(), noSocket, { probe: works, has: () => true })).toMatchObject({ net: "host", notes: [expect.stringContaining("the gate proxy did not start")] });
    await expect(resolveSandbox(settings({ mode: "require" }), noSocket, { probe: works, has: () => true })).rejects.toThrow(/gate proxy did not start/);
    const unreadable = () => "/proc/net/fib_trie cannot be read: EACCES";
    expect(await resolveSandbox(settings(), ctx, { probe: works, has: () => true, local: unreadable })).toMatchObject({ net: "host", net_fallback: true, notes: [expect.stringMatching(/own addresses: \/proc\/net\/fib_trie cannot be read/)] });
    await expect(resolveSandbox(settings({ mode: "require" }), ctx, { probe: works, has: () => true, local: unreadable })).rejects.toThrow(/BRT_SANDBOX=require.*EACCES/);
    const host = await resolveSandbox(settings({ net: "host" }), ctx, { probe: works, has: () => true });
    expect(host).toMatchObject({ net: "host", notes: [expect.stringMatching(/BRT_SANDBOX_NET=host.*loopback/)] });
    expect(host.context.net_socket).toBeUndefined();
    await expect(resolveSandbox(parseSandboxSettings({}), { home: ctx.home, state_dir: ctx.state_dir, env_file: null }, { probe: works, has: () => true })).rejects.toThrow(/gate proxy did not start/);
    await expect(resolveSandbox(parseSandboxSettings({}), ctx, { probe: works, has: () => false })).rejects.toThrow(/socat/);
  });

  it("starts the private caches empty when an overlay cannot be made, and keeps them shared when asked", async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "brt-sandbox-mode-")));
    try {
      mkdirSync(join(scratch, "home", ".cache"), { recursive: true });
      const here = { ...ctx, home: join(scratch, "home"), state_dir: join(scratch, "state") };
      const noOverlay = (sandbox: GateSandbox) =>
        sandbox.args({ run_dir: join(scratch, "state", "probe"), cwd: scratch, network: false }).includes("--overlay-src") ? { ok: false as const, error: "overlay: Invalid argument" } : { ok: true as const };
      const resolved = await resolveSandbox(settings(), here, { probe: noOverlay, has: () => true });
      expect(resolved).toMatchObject({ cache: "empty", context: { overlay: false }, notes: [expect.stringMatching(/cannot be overlaid here \(overlay: Invalid argument\)/)] });
      expect(must(resolved.gates).args({ run_dir: join(scratch, "state", "r"), cwd: scratch, network: false }).join(" ")).toContain(`--bind ${join(scratch, "state", "r", ".sandbox-home", ".cache", "upper")} ${join(scratch, "home", ".cache")}`);
      expect(await resolveSandbox(settings({ cache: "shared" }), here, { probe: works, has: () => true })).toMatchObject({ cache: "shared" });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("sandbox check", () => {
  let scratch: string;
  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "brt-sandbox-check-")));
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  // A stand-in for bwrap, called with the command of the check as its arguments.
  const check = (name: string, script: string, limits: { run_ms: number; close_ms: number }) => {
    const bin = join(scratch, name);
    writeFileSync(bin, `#!/bin/sh\n${script}\n`);
    chmodSync(bin, 0o755);
    return probeSandbox({ bin, args: () => [], check: () => [] }, scratch, false, limits);
  };

  it("passes when the command ran and the sandbox closes later than the limit for the command", async () => {
    expect(await check("slow-close", '"$@"\nexec sleep 1.5', { run_ms: 1000, close_ms: 20_000 })).toEqual({ ok: true });
  });

  it("fails for a sandbox that hangs before its command ran", async () => {
    expect(await check("hangs", "exec sleep 30", { run_ms: 300, close_ms: 20_000 })).toEqual({ ok: false, error: expect.stringContaining("did not run its command within 0.3 s") });
  });

  it("fails for a sandbox that does not return after its command", async () => {
    expect(await check("never-closes", '"$@"\nexec sleep 30', { run_ms: 5000, close_ms: 300 })).toEqual({ ok: false, error: expect.stringContaining("did not return within 0.3 s") });
  });

  it("fails for a failing exit, also one that comes late after the command ran", async () => {
    const limits = { run_ms: 1000, close_ms: 20_000 };
    expect(await check("refused", "echo 'setting up uid map: Permission denied' >&2\nexit 1", limits)).toEqual({ ok: false, error: expect.stringMatching(/exited with 1: .*Permission denied/) });
    expect(await check("late-failure", '"$@"\nsleep 1.5\nexit 3', limits)).toEqual({ ok: false, error: expect.stringContaining("exited with 3") });
    // Two probes at the same time do not share a folder, and nothing of a probe stays.
    const dirs: string[] = [];
    const seen = { bin: "env", args: (request: { run_dir: string }) => (dirs.push(request.run_dir), []), check: () => [] };
    expect(await Promise.all([probeSandbox(seen, scratch), probeSandbox(seen, scratch)])).toEqual([{ ok: true }, { ok: true }]);
    expect(new Set(dirs).size).toBe(2);
    expect(dirs.filter((dir) => existsSync(dir))).toEqual([]);
    expect(await probeSandbox({ bin: join(scratch, "missing"), args: () => [], check: () => [] }, scratch)).toEqual({ ok: false, error: expect.stringContaining("could not start") });
  });
});

// Real bubblewrap. Skipped with the reason when it cannot run here (no bwrap, or user namespaces off).
const probeRoot = realpathSync(mkdtempSync(join(tmpdir(), "brt-sandbox-probe-")));
const skipReason = await sandboxMissing(createGateSandbox(settings(), { home: join(probeRoot, "home"), state_dir: join(probeRoot, "state"), env_file: null }), join(probeRoot, "state"));
rmSync(probeRoot, { recursive: true, force: true });
if (skipReason) console.warn(`[sandbox.test] skipping the real sandbox tests: ${skipReason}`);

describe.skipIf(skipReason !== "")("gate sandbox with real bwrap", () => {
  let root: string;
  let home: string;
  let state: string;
  let runDir: string;
  let clone: string;
  let outRoot: string;
  let envFile: string;
  let work: string;
  let sandbox: GateSandbox;
  let listener: Server;
  let port: number;

  beforeAll(async () => {
    listener = createServer((socket) => socket.end("hello\n"));
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    port = (listener.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((resolve) => listener.close(() => resolve())));

  // stateRel is relative to the fake home, or to the scratch root with "@root/".
  const layout = (stateRel: string) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-sandbox-")));
    home = join(root, "home");
    work = join(root, "work");
    state = stateRel.startsWith("@root/") ? join(root, stateRel.slice("@root/".length)) : join(home, stateRel);
    runDir = join(state, "runs", "r1");
    clone = join(runDir, "repo");
    outRoot = join(runDir, "out");
    for (const dir of [join(clone, ".git", "info"), join(clone, ".claude"), join(work, "solar", ".git")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(clone, ".git", "config"), "[core]\n");
    writeFileSync(join(clone, ".mcp.json"), "{}\n");
    writeFileSync(join(runDir, "brt-run.json"), "{}\n");
    writeFileSync(join(work, "solar", ".git", "config"), "[remote]\n\turl = https://SECRET-REMOTE@example.invalid/x\n");
    mkdirSync(join(state, "runs", "r2"), { recursive: true });
    writeFileSync(join(state, "runs", "r2", "other.txt"), "other run");
    writeFileSync(join(state, "commands.jsonl"), "state");
    for (const dir of [".ssh", ".config/gh", ".config/glab-cli", ".config/twg", ".config/tool", ".config/git", ".claude", ".npm", ".cache", ".nvm/bin"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, ".config", "twg", "auth.conf"), "SECRET-TWG");
    writeFileSync(join(home, ".config", "glab-cli", "config.yml"), "SECRET-GLAB");
    writeFileSync(join(home, ".config", "tool", "settings"), "tool-settings");
    writeFileSync(join(home, ".ssh", "id_ed25519"), "SECRET-KEY");
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), "SECRET-GH");
    writeFileSync(join(home, ".claude.json"), "SECRET-CLAUDE");
    writeFileSync(join(home, ".claude", ".credentials.json"), "SECRET-CLAUDE");
    writeFileSync(join(home, ".git-credentials"), "SECRET-GIT");
    writeFileSync(join(home, ".netrc"), "SECRET-NETRC");
    writeFileSync(join(home, ".nvm", "bin", "tool"), "tool");
    envFile = join(root, "runner.env");
    writeFileSync(join(home, ".cache", "cached"), "cache");
    writeFileSync(envFile, "BRT_RUNNER_TOKEN=SECRET-TOKEN\n", { mode: 0o600 });
    sandbox = createGateSandbox(settings({ home_ro: [".nvm"] }), { home, state_dir: state, env_file: envFile, workspace_dirs: [work, join(work, "solar")] });
  };

  // HOME must name the fake home: the real one stays visible to these tests, since only the fake one is hidden.
  beforeEach(() => {
    layout(join(".local", "share", "brt"));
    vi.stubEnv("HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    removeTree(root);
  });

  const gate = (cmd: string, over: Partial<GateSpec> = {}) => GateSpec.parse({ id: "g", cmd, ...over });
  const run = (cmd: string, network = true, over: Partial<GateSpec> = {}) =>
    runGate(gate(cmd, over), { clone, out_root: outRoot, run_dir: runDir, round: 1, sandbox, network });

  it("writes in the clone and BRT_OUT, and nowhere else", async () => {
    const result = await run(
      'touch in-clone && echo x > "$BRT_OUT/junit-free" && echo inside; ' +
        `touch ${root}/outside 2>/dev/null; touch ${home}/.npm/ok && echo cache-ok; ` +
        `touch ${home}/.nvm/bin/x 2>/dev/null || echo no-ro-write; touch /usr/x 2>/dev/null || echo no-usr; ` +
        "touch ../in-run 2>/dev/null || echo no-run-folder; { echo '{}' > ../brt-run.json; } 2>/dev/null || echo no-record",
    );
    expect(result).toMatchObject({ status: "passed", exit_code: 0 });
    expect(result.output_tail.split("\n")).toEqual(["inside", "cache-ok", "no-ro-write", "no-usr", "no-run-folder", "no-record", ""]);
    expect(existsSync(join(clone, "in-clone"))).toBe(true);
    expect(existsSync(join(runDir, "in-run"))).toBe(false);
    expect(readFileSync(join(outRoot, "1", "g", "junit-free"), "utf8")).toBe("x\n");
    // /tmp is a private tmpfs in the sandbox: the touch works there and never reaches the host.
    expect(existsSync(join(root, "outside"))).toBe(false);
    // The run writes to its own copy of the tool cache, not to the worker's.
    expect(existsSync(join(home, ".npm", "ok"))).toBe(false);
    expect(existsSync(join(runDir, ".sandbox-home", ".npm", "upper", "ok"))).toBe(true);
  });

  it("hides the folder of the server's database, also inside a tool folder; directly in ~/.cache only its three files", async () => {
    const files = (db: string) => [db, `${db}-wal`, `${db}-shm`];
    const context = { home, state_dir: state, env_file: envFile };
    const readAll = async (db: string, more: string) => {
      for (const file of files(db)) writeFileSync(file, "SECRET-DATABASE");
      const box = createGateSandbox(settings({ home_ro: [".nvm"] }), { ...context, database: db });
      const result = await runGate(gate(`cat ${files(db).join(" ")} 2>/dev/null; ls -A ${dirname(db)} | wc -l; ${more}`), { clone, out_root: outRoot, run_dir: runDir, round: 1, sandbox: box, network: false });
      return result.output_tail;
    };
    const own = join(home, ".cache", "brt-db");
    mkdirSync(own);
    expect(await readAll(join(own, "orchestrator.sqlite"), "cat ~/.cache/cached")).toBe("0\ncache");
    rmSync(own, { recursive: true });
    const shared = await readAll(join(home, ".cache", "orchestrator.sqlite"), "cat ~/.cache/cached");
    expect(shared).toContain("cache");
    expect(shared).not.toContain("SECRET");
    // The test sees the text without the sandbox.
    expect(readFileSync(join(home, ".cache", "orchestrator.sqlite-shm"), "utf8")).toBe("SECRET-DATABASE");
  });

  it("runs a gate when a .claude lies behind a linked folder that leads into the hidden home folder; the guard checks it", async () => {
    const pkg = join(home, "elsewhere", "pkg");
    mkdirSync(join(pkg, ".claude"), { recursive: true });
    mkdirSync(join(clone, "lib", ".claude"), { recursive: true });
    symlinkSync(pkg, join(clone, "pkg"));
    const guard = roundGuard(clone, null);
    expect(guard.protect).toEqual(["lib/.claude", "pkg/.claude"]);
    const result = await runGate(gate("{ touch lib/.claude/x; } 2>/dev/null || echo lib-read-only; ls pkg/ 2>/dev/null || echo pkg-hidden"), {
      clone,
      out_root: outRoot,
      run_dir: runDir,
      round: 1,
      sandbox,
      network: true,
      protect: guard.protect,
    });
    expect(result).toMatchObject({ status: "passed", exit_code: 0 });
    expect(result.output_tail.split("\n")).toEqual(["lib-read-only", "pkg-hidden", ""]);
    writeFileSync(join(pkg, ".claude", "settings.json"), "{}\n");
    expect(closeRound(clone, guard, { run_dir: runDir, quarantine: join(state, "quarantine") })).toEqual({ removed: [], changed: ["pkg/.claude"] });
  });

  // Outside /tmp, which the sandbox replaces: the folder must be one the sandbox shows.
  it("keeps the env file hidden when it lies behind a link and a .claude of the clone leads to its folder", async () => {
    const shown = realpathSync(mkdtempSync(join("/var/tmp", "brt-sandbox-env-")));
    onTestFinished(() => rmSync(shown, { recursive: true, force: true }));
    const etcReal = join(shown, "etc-real");
    const etcLink = join(shown, "etc-link");
    mkdirSync(etcReal);
    symlinkSync(etcReal, etcLink);
    const linkedEnv = join(etcLink, "runner.env");
    writeFileSync(linkedEnv, "BRT_RUNNER_TOKEN=SECRET-LINKED-TOKEN\n", { mode: 0o600 });
    const linkedSandbox = createGateSandbox(settings({ home_ro: [".nvm"] }), { home, state_dir: state, env_file: linkedEnv, workspace_dirs: [work, join(work, "solar")] });
    rmSync(join(clone, ".claude"), { recursive: true });
    symlinkSync(etcReal, join(clone, ".claude"));
    const guard = roundGuard(clone, null);
    const result = await runGate(gate(`cat ${linkedEnv} ${etcReal}/runner.env .claude/runner.env 2>/dev/null; echo done`), {
      clone,
      out_root: outRoot,
      run_dir: runDir,
      round: 1,
      sandbox: linkedSandbox,
      network: true,
      protect: guard.protect,
    });
    expect(result.status).toBe("passed");
    expect(result.output_tail).not.toContain("SECRET-LINKED-TOKEN");
    expect(result.output_tail).toContain("done");
  });

  it("binds a .claude read-only where a linked folder leads into a writable cache", async () => {
    const pkg = join(home, ".cache", "store", "pkg");
    mkdirSync(join(pkg, ".claude"), { recursive: true });
    symlinkSync(pkg, join(clone, "pkg"));
    const guard = roundGuard(clone, null);
    const result = await runGate(gate("{ echo '{}' > pkg/.claude/settings.json; } 2>/dev/null || echo read-only; touch pkg/other && echo cache-writable"), {
      clone,
      out_root: outRoot,
      run_dir: runDir,
      round: 1,
      sandbox,
      network: true,
      protect: guard.protect,
    });
    expect(result.output_tail.split("\n")).toEqual(["read-only", "cache-writable", ""]);
    expect(existsSync(join(pkg, ".claude", "settings.json"))).toBe(false);
    expect(closeRound(clone, guard, { run_dir: runDir, quarantine: join(state, "quarantine") })).toEqual({ removed: [], changed: [] });
  });

  it("cannot change the clone's git config, hooks, Claude Code settings or MCP config", async () => {
    const result = await run(
      [
        `{ printf '[filter "x"]\\n\\tclean = touch ${root}/PWNED\\n' >> .git/config; } 2>/dev/null || echo no-git-config`,
        "{ echo '* filter=x' > .git/info/attributes; } 2>/dev/null || echo no-attributes",
        "touch .git/hooks-new 2>/dev/null || echo no-git-dir",
        `{ echo '{"hooks":{}}' > .claude/settings.json; } 2>/dev/null || echo no-claude-settings`,
        "{ echo '{}' >> .mcp.json; } 2>/dev/null || echo no-mcp",
      ].join("; "),
    );
    expect(result.output_tail.split("\n")).toEqual(["no-git-config", "no-attributes", "no-git-dir", "no-claude-settings", "no-mcp", ""]);
    expect(readFileSync(join(clone, ".git", "config"), "utf8")).toBe("[core]\n");
    expect(existsSync(join(clone, ".claude", "settings.json"))).toBe(false);
    expect(readFileSync(join(clone, ".mcp.json"), "utf8")).toBe("{}\n");
  });

  it("in a workspace run, writes only in the clone of the command: the root of ws/ and the other clones stay read-only", async () => {
    const wsDir = join(runDir, "ws");
    const own = join(wsDir, "api");
    const other = join(wsDir, "apps", "web");
    for (const dir of [join(own, ".git"), join(other, ".git"), join(wsDir, ".claude", "agents")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(wsDir, "CLAUDE.md"), "kit\n");
    writeFileSync(join(other, "index.ts"), "web\n");
    const result = await runGate(
      gate(
        "touch in-own && echo own-ok; touch ../other-root 2>/dev/null || echo no-root; { echo x > ../CLAUDE.md; } 2>/dev/null || echo no-kit; " +
          "touch ../.claude/agents/x.md 2>/dev/null || echo no-kit-dir; { echo x >> ../apps/web/index.ts; } 2>/dev/null || echo no-other-clone; touch .git/x 2>/dev/null || echo no-git",
      ),
      { clone: own, out_root: outRoot, run_dir: runDir, round: 1, sandbox, network: false },
    );
    expect(result.output_tail.split("\n")).toEqual(["own-ok", "no-root", "no-kit", "no-kit-dir", "no-other-clone", "no-git", ""]);
    expect(existsSync(join(own, "in-own"))).toBe(true);
    expect(readFileSync(join(wsDir, "CLAUDE.md"), "utf8")).toBe("kit\n");
    expect(readFileSync(join(other, "index.ts"), "utf8")).toBe("web\n");
  });

  it("hides the workspace root and the source checkouts, also when the state folder lies inside the root", async () => {
    const check = () => `cat ${work}/solar/.git/config 2>/dev/null; echo "work: $(ls -A ${work} | tr '\\n' ' ')"; echo "runs: $(ls -A ${state}/runs | tr '\\n' ' ')"; touch in-clone && echo clone-ok`;
    const first = await run(check());
    expect(first.output_tail).not.toContain("SECRET");
    expect(first.output_tail).toBe("work: \nruns: r1 \nclone-ok\n");
    removeTree(root);
    layout("@root/work/brt-state");
    vi.stubEnv("HOME", home);
    const second = await run(check());
    expect(second.output_tail).not.toContain("SECRET");
    expect(second.output_tail).toBe("work: brt-state \nruns: r1 \nclone-ok\n");
  });

  it("cannot read the credentials, the env file, the state folder or another run", async () => {
    const secrets = [".ssh/id_ed25519", ".config/gh/hosts.yml", ".claude.json", ".claude/.credentials.json", ".git-credentials", ".netrc"].map((rel) => join(home, rel));
    const result = await run(
      `cat ${[...secrets, envFile].join(" ")} 2>/dev/null; ` +
        `echo "home: $(ls -A ${home} | sort | tr '\\n' ' ')"; echo "runs: $(ls -A ${state}/runs | tr '\\n' ' ')"; echo "state: $(ls -A ${state} | tr '\\n' ' ')"; ` +
        `cat ${state}/runs/r2/other.txt 2>/dev/null || echo no-r2`,
    );
    expect(result.output_tail).not.toContain("SECRET");
    expect(result.output_tail).toContain("home: .cache .local .npm .nvm \n");
    expect(result.output_tail).toContain("runs: r1 \n");
    expect(result.output_tail).toContain("state: runs \n");
    expect(result.output_tail).toContain("no-r2\n");
  });

  it("cannot see or reach the runner's hook socket, also with the network", async () => {
    const received: HookRequest[] = [];
    const socket = await startHookSocket({ path: hookSocketPath(state), onHook: (r) => received.push(r), log: () => {} });
    try {
      const result = await run(
        `curl -s -m 2 --unix-socket ${socket.path} -H 'Content-Type: application/json' -d '{}' http://localhost/hook; echo "curl=$?"; ` +
          `ls -a ${join(state, "hooks")} 2>/dev/null || echo no-hooks-folder`,
      );
      expect(result.output_tail).toMatch(/^curl=7$/m);
      expect(result.output_tail).toContain("no-hooks-folder");
      expect(received).toEqual([]);
    } finally {
      await socket.close();
    }
  });

  it("hides the state folder again when it lies inside a writable tool cache", async () => {
    removeTree(root);
    layout(join(".cache", "brt"));
    vi.stubEnv("HOME", home);
    const result = await run(`echo "runs: $(ls -A ${state}/runs | tr '\\n' ' ')"; cat ${home}/.cache/cached; echo; cat ${state}/commands.jsonl 2>/dev/null || echo no-state`);
    expect(result.output_tail).toBe("runs: r1 \ncache\nno-state\n");
  });

  it("does not pass the runner's secrets in the environment", async () => {
    vi.stubEnv("GH_TOKEN", "SECRET-ENV");
    vi.stubEnv("TWG_TOKEN", "SECRET-ENV");
    vi.stubEnv("TWG_OAUTH_ACCESS_TOKEN", "SECRET-ENV");
    vi.stubEnv("BRT_RUNNER_TOKEN", "SECRET-ENV");
    vi.stubEnv("SOME_API_KEY", "SECRET-ENV");
    const result = await run('env | sort; echo "out=$BRT_OUT ci=$CI"');
    expect(result.output_tail).not.toContain("SECRET");
    expect(result.output_tail).toContain(`out=${join(outRoot, "1", "g")} ci=1`);
    expect(result.output_tail).toContain(`GH_CONFIG_DIR=${join(runDir, "no-forge")}`);
    expect(result.output_tail).toContain(`TWG_CONFIG_DIR=${join(runDir, "no-forge")}`);
  });

  it("hides the login folders of gh, glab and twg also when their parent folder is bound", async () => {
    sandbox = createGateSandbox(settings({ home_ro: [".config"] }), { home, state_dir: state, env_file: envFile });
    const result = await run(`cat ${home}/.config/twg/auth.conf ${home}/.config/gh/hosts.yml ${home}/.config/glab-cli/config.yml 2>/dev/null; cat ${home}/.config/tool/settings; echo; (ls -A ${home}/.config/twg; ls -A ${home}/.config/glab-cli) | wc -l`);
    expect(result.output_tail).not.toContain("SECRET");
    expect(result.output_tail).toBe("tool-settings\n0\n");
  });

  it("sees only its own processes", async () => {
    const result = await run(`ls /proc | grep -c '^[0-9]'; test -e /proc/${process.pid}/cmdline && grep -c vitest /proc/${process.pid}/cmdline || echo no-host`);
    const [count] = result.output_tail.split("\n");
    expect(Number(count)).toBeLessThan(10);
    expect(result.output_tail).toContain("no-host");
  });

  it("has no network when the gate set does not allow it; setup and allowed gates have it", async () => {
    const connect = `exec 3<>/dev/tcp/127.0.0.1/${port} && head -n1 <&3 || echo no-network`;
    expect((await run(connect, false)).output_tail).toContain("no-network");
    expect((await run(connect, true)).output_tail).toBe("hello\n");
    const setup = await runShell({ cmd: connect, cwd: clone, timeout_ms: 10_000, sandbox: { bin: sandbox.bin, args: sandbox.args({ run_dir: runDir, cwd: clone, network: true }) } });
    expect(setup.output_tail).toBe("hello\n");
  });

  describe("with the sandbox settings of a repo", () => {
    const withRepo = (cmd: string, repo: RepoSandbox) => runGate(gate(cmd), { clone, out_root: outRoot, run_dir: runDir, round: 1, sandbox, network: true, repo_sandbox: repo });
    const fill = () => {
      for (const dir of ["tools/sdk", ".gradle/caches", ".config/acme"]) mkdirSync(join(home, dir), { recursive: true });
      writeFileSync(join(home, "tools", "sdk", "version"), "sdk-7");
      writeFileSync(join(home, ".config", "acme", "settings"), "acme-settings");
    };
    const look = () =>
      `cat ${home}/tools/sdk/version 2>/dev/null || echo no-sdk; echo; touch ${home}/tools/sdk/new 2>/dev/null && echo sdk-written || echo sdk-read-only; ` +
      `touch ${home}/.gradle/caches/lock 2>/dev/null && echo gradle-written || echo no-gradle; echo "home: $(ls -A ${home} | sort | tr '\\n' ' ')"`;

    it("a repo without settings gets the same sandbox as before: the same bwrap options and the same view of the home folder", async () => {
      fill();
      const request = { run_dir: runDir, clone, cwd: clone, out: outRoot, network: false, protect: [] };
      const plain = sandbox.args(request);
      expect(sandbox.args({ ...request, repo: {} })).toEqual(plain);
      expect(sandbox.args({ ...request, repo: { home_ro: [], home_rw: [] } })).toEqual(plain);
      expect(plain.filter((arg) => arg.startsWith(home) && !arg.startsWith(state))).toEqual([home, ...[".nvm", ".nvm", ".npm", ".npm", ".cache", ".cache"].map((rel) => join(home, rel))]);
      const result = await run(look());
      expect(result.output_tail).toBe("no-sdk\n\nsdk-read-only\nno-gradle\nhome: .cache .local .npm .nvm \n");
      expect(existsSync(join(home, ".gradle", "caches", "lock"))).toBe(false);
    });

    it("opens the named folders: one to read, one to write, and nothing else of the home folder", async () => {
      fill();
      const result = await withRepo(`${look()}; cat ${home}/.ssh/id_ed25519 ${home}/.config/gh/hosts.yml 2>/dev/null`, { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"] });
      expect(result.output_tail).toBe("sdk-7\nsdk-read-only\ngradle-written\nhome: .cache .gradle .local .npm .nvm tools \n");
      expect(existsSync(join(home, ".gradle", "caches", "lock"))).toBe(true);
      expect(existsSync(join(home, "tools", "sdk", "new"))).toBe(false);
    });

    const one = (repo: RepoSandbox, why: RegExp, box: GateSandbox = sandbox) => {
      const errors = box.check(repo);
      expect(errors, JSON.stringify(repo)).toHaveLength(1);
      expect(errors[0], JSON.stringify(repo)).toMatch(why);
    };

    it("accepts folders that hold no known login and no known program", () => {
      fill();
      expect(sandbox.check({ home_ro: ["tools/sdk", ".config/acme", "not-there-yet"], home_rw: [".gradle/caches", ".m2/repository"], network: false })).toEqual([]);
      expect(sandbox.check({})).toEqual([]);
    });

    it("refuses paths outside the home folder and links", () => {
      fill();
      symlinkSync(join(home, ".ssh"), join(home, "keys"));
      symlinkSync(join(home, "tools"), join(home, "linked"));
      one({ home_ro: ["/etc"] }, /must be relative to the home folder/);
      one({ home_rw: ["../other"] }, /must not contain "\.\."/);
      one({ home_ro: ["."] }, /names the home folder itself/);
      one({ home_ro: ["tools\0/sdk"] }, /sandbox\.home_ro: "tools\\u0000\/sdk" has a control character/);
      one({ home_rw: ["ca\nches"] }, /sandbox\.home_rw: "ca\\nches" has a control character/);
      expect(() => sandbox.args({ run_dir: runDir, clone, cwd: clone, network: false, repo: { home_ro: ["tools\0/sdk"], home_rw: ["ca\0che"] } })).not.toThrow();
      one({ home_ro: ["keys"] }, /"keys" is a link or lies behind one/);
      one({ home_ro: ["linked/sdk"] }, /"linked\/sdk" is a link or lies behind one/);
    });

    it("refuses a known login or key store, a folder inside one and a folder that holds one, to read and to write", () => {
      const inside = [".ssh", ".config/gh/hosts.yml", ".claude", ".claude-work", ".npmrc", ".kube", ".kube/cache", ".m2/settings.xml", ".gradle/gradle.properties", ".mozilla/firefox", ".local/share/keyrings", ".config/glab-cli", ".config/twg", ".config/rclone"];
      const parents = [".config", ".local", ".local/share", ".m2", ".gradle", ".cache/huggingface", ".docker"];
      for (const path of [...inside, ...parents]) {
        one({ home_ro: [path] }, /sandbox\.home_ro: .* holds credentials/);
        one({ home_rw: [path] }, /sandbox\.home_rw: .* holds credentials/);
      }
    });

    it("refuses a writable folder that is, holds or lies inside a folder of programs or start files", () => {
      for (const path of [".nvm", ".nvm/versions", ".cargo/registry", ".local/bin", ".local/lib/python", "go", "bin", "bin/sub", ".npm-global", ".npm-global/lib", ".gradle/init.d", ".config/hypr", ".config/fish", ".config/systemd/user", ".config/autostart", ".local/share/dbus-1/services", ".local/share/systemd", ".local/share/applications"]) {
        one({ home_rw: [path] }, /cannot be writable/);
      }
      expect(sandbox.check({ home_ro: [".config/hypr", "bin", ".npm-global", ".nvm/versions"] })).toEqual([]);
    });

    it("refuses as writable the tool folders that the worker names itself in BRT_SANDBOX_HOME_RO", () => {
      const context = { home, state_dir: state, env_file: envFile };
      const own = createGateSandbox(settings({ home_ro: ["opt-tools"], home_rw: [] }), context);
      one({ home_rw: ["opt-tools/cache"] }, /holds programs or start files \(~\/opt-tools\)/, own);
      one({ home_rw: ["opt-tools"] }, /cannot be writable/, own);
      expect(createGateSandbox(settings({ home_ro: [], home_rw: [] }), context).check({ home_rw: ["opt-tools/cache"] })).toEqual([]);
    });

    it("refuses a writable folder that is, holds or lies inside a git checkout", () => {
      for (const dir of ["Projects/app/.git", "Projects/app/build", "caches/plain"]) mkdirSync(join(home, dir), { recursive: true });
      one({ home_rw: ["Projects/app"] }, /is or holds a git checkout \(~\/Projects\/app\/\.git\)/);
      one({ home_rw: ["Projects/app/build"] }, /is or holds a git checkout \(~\/Projects\/app\/\.git\)/);
      one({ home_rw: ["Projects"] }, /is or holds a git checkout \(~\/Projects\/app\/\.git\)/);
      expect(sandbox.check({ home_rw: ["caches/plain"], home_ro: ["Projects/app"] })).toEqual([]);
    });

    it("refuses a read-only folder that overlaps a writable one, since the writable bind would win", async () => {
      fill();
      mkdirSync(join(home, ".gradle", "caches", "keep"), { recursive: true });
      one({ home_ro: [".gradle/caches/keep"], home_rw: [".gradle/caches"] }, /sandbox\.home_ro: "\.gradle\/caches\/keep" overlaps the writable folder ~\/\.gradle\/caches/);
      one({ home_ro: ["tools"], home_rw: ["tools/sdk"] }, /overlaps the writable folder ~\/tools\/sdk/);
      one({ home_ro: [".cache/pip"] }, /overlaps the writable folder ~\/\.cache/);
      const args = sandbox.args({ run_dir: runDir, clone, cwd: clone, network: false, repo: { home_ro: [".gradle/caches/keep"], home_rw: [".gradle/caches"] } });
      expect(args.filter((arg) => arg.startsWith(join(home, ".gradle")))).toEqual([join(home, ".gradle", "caches"), join(home, ".gradle", "caches")]);
    });

    it("does not bind a refused folder, also when the check at the start of the run was passed over", async () => {
      fill();
      symlinkSync(join(home, ".ssh"), join(home, "keys"));
      const result = await withRepo(`cat ${home}/keys/id_ed25519 ${home}/.ssh/id_ed25519 2>/dev/null; touch ${home}/.nvm/new 2>/dev/null || echo nvm-read-only; echo "home: $(ls -A ${home} | sort | tr '\\n' ' ')"`, {
        home_ro: ["keys", ".ssh", ".config"],
        home_rw: [".nvm", ".config/acme"],
      });
      expect(result.output_tail).toBe("nvm-read-only\nhome: .cache .local .npm .nvm \n");
    });
  });

  describe("hints when a gate fails in the sandbox", () => {
    const withCtx = (cmd: string, over: Partial<Parameters<typeof runGate>[1]> = {}) => runGate(gate(cmd), { clone, out_root: outRoot, run_dir: runDir, round: 1, sandbox, network: true, ...over });

    it("names a read-only home folder after a write to it, with the setting, or why there is none", async () => {
      mkdirSync(join(home, "tools", "sdk"), { recursive: true });
      const own = await withCtx(`touch ${home}/.nvm/bin/new`);
      expect(own.status).toBe("failed");
      expect(own.sandbox_hints).toEqual([{ kind: "read_only", certainty: "checked", target: "~/.nvm/bin", settings: [], no_setting: expect.stringContaining("cannot be writable") }]);
      const opened = await withCtx(`touch ${home}/tools/sdk/new`, { repo_sandbox: { home_ro: ["tools/sdk"] } });
      expect(opened.sandbox_hints).toEqual([{ kind: "read_only", certainty: "checked", target: "~/tools/sdk", settings: [{ where: "gates.json", name: "sandbox.home_rw", value: "tools/sdk", move_from: "sandbox.home_ro" }] }]);
    });

    it("names a hidden home path that a gate read, never a login's content, and keeps the gate's status", async () => {
      mkdirSync(join(home, "tools", "data"), { recursive: true });
      writeFileSync(join(home, "tools", "data", "in.csv"), "SECRET-DATA");
      const read = await withCtx(`cat ${home}/tools/data/in.csv`);
      expect(read).toMatchObject({ status: "failed", exit_code: 1 });
      expect(read.sandbox_hints).toEqual([{ kind: "hidden", certainty: "checked", target: "~/tools/data/in.csv", settings: [{ where: "gates.json", name: "sandbox.home_ro", value: "tools/data" }] }]);
      const login = await withCtx(`cat ${home}/.ssh/id_ed25519`);
      expect(login.sandbox_hints).toEqual([{ kind: "hidden", certainty: "rule", target: "~/.ssh", settings: [], no_setting: expect.stringContaining("always hides this folder") }]);
      expect(JSON.stringify([read, login])).not.toContain("SECRET");
      const passed = await withCtx(`cat ${home}/tools/data/in.csv 2>&1; true`);
      expect(passed.status).toBe("passed");
      expect(passed.sandbox_hints).toBeUndefined();
    });

    it("keeps the result of a gate that removes its own folder and locks a folder it names", async () => {
      mkdirSync(join(clone, "sub"));
      const cmd = `mkdir -p ${home}/.cache/d && chmod 000 ${home}/.cache/d; rmdir ${clone}/sub; echo "ENOENT: no such file or directory, open '${home}/.cache/d/x'"; exit 1`;
      try {
        const result = await runGate(gate(cmd, { cwd: "sub" }), { clone, out_root: outRoot, run_dir: runDir, round: 1, sandbox, network: true });
        expect(result).toMatchObject({ status: "failed", exit_code: 1 });
      } finally {
        if (existsSync(join(home, ".cache", "d"))) chmodSync(join(home, ".cache", "d"), 0o755);
      }
    });

    it("gives no hint for a forged line about a path the sandbox does not deny", async () => {
      const result = await withCtx(`echo "EACCES: permission denied, open '${clone}/README'"; echo "ENOENT: no such file or directory, open '${home}/.npm/missing'"; echo "EROFS: read-only file system, open '${home}/.cache/x'"; exit 1`);
      expect(result.status).toBe("failed");
      expect(result.sandbox_hints).toBeUndefined();
    });

    it("names the host and the setting when the gate ran without the network", async () => {
      const cmd = "exec 3<>/dev/tcp/brt-hint-test.invalid/80";
      const off = await withCtx(cmd, { network: false, repo_sandbox: { network: false } });
      expect(off.status).toBe("failed");
      expect(off.sandbox_hints).toEqual([{ kind: "no_network", certainty: "checked", target: "brt-hint-test.invalid", settings: [{ where: "gates.json", name: "sandbox.network", value: "true" }] }]);
      const worker = await withCtx(cmd, { network: false, worker_network: false });
      expect(worker.sandbox_hints?.[0]?.settings).toEqual([{ where: "worker", name: "BRT_SANDBOX_GATE_NET", value: "1" }]);
      const on = await withCtx(cmd, { network: true });
      expect(on.sandbox_hints).toBeUndefined();
    });
  });

  it("reports what a repo's settings change, and nothing when they change nothing", () => {
    expect(repoSandboxOpened(undefined, true)).toBeUndefined();
    expect(repoSandboxOpened({}, true)).toBeUndefined();
    expect(repoSandboxOpened({ network: true }, false)).toBeUndefined();
    expect(repoSandboxOpened({ network: true }, true)).toBeUndefined();
    expect(repoSandboxOpened({ network: false }, false)).toBeUndefined();
    expect(repoSandboxOpened({ network: false }, true)).toEqual({ home_ro: [], home_rw: [], network_off: true });
    const opened = repoSandboxOpened({ home_ro: ["tools/sdk"], home_rw: [".gradle/caches", ".m2/repository"] }, true);
    expect(opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [".gradle/caches", ".m2/repository"], network_off: false });
    expect(describeSandboxOpened(must(opened))).toBe("read-only ~/tools/sdk; writable ~/.gradle/caches, ~/.m2/repository");
    expect(describeSandboxOpened({ home_ro: [], home_rw: [], network_off: true })).toBe("no network for gates");
  });

  // Inside the PID namespace a gate sees its own pids only, so the host processes are found by a marker name.
  const marker = () => `brt-sandbox-sleep-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const count = (name: string): number => {
    try {
      return Number(execFileSync("pgrep", ["-fc", name], { encoding: "utf8" }).trim());
    } catch {
      return 0;
    }
  };
  const noneLeft = async (name: string): Promise<boolean> => {
    for (let i = 0; i < 150 && count(name) > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    return count(name) === 0;
  };

  it("kills the whole process group on timeout", async () => {
    const name = marker();
    const started = Date.now();
    const result = await run(`bash -c 'exec -a ${name} sleep 30' & echo started; wait`, true, { timeout_ms: 500 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ status: "error", exit_code: null, error: "timed out after 500 ms", output_tail: "started\n" });
    expect(await noneLeft(name)).toBe(true);
  });

  it("kills background children when the command exits, also those in a new session", async () => {
    const name = marker();
    const result = await run(`bash -c 'exec -a ${name} sleep 30' >/dev/null 2>&1 & setsid bash -c 'exec -a ${name} sleep 30' >/dev/null 2>&1 & echo started`);
    expect(result).toMatchObject({ status: "passed", exit_code: 0, output_tail: "started\n" });
    expect(await noneLeft(name)).toBe(true);
  });

  it("stops on abort", async () => {
    const name = marker();
    const controller = new AbortController();
    const running = runGate(gate(`bash -c 'exec -a ${name} sleep 30'`), { clone, out_root: outRoot, run_dir: runDir, round: 1, sandbox, signal: controller.signal });
    setTimeout(() => controller.abort("the run was stopped"), 200);
    expect(await running).toMatchObject({ status: "error", error: "the run was stopped" });
    expect(await noneLeft(name)).toBe(true);
  });

  it("reads junit output and keeps exit codes and output tails", async () => {
    const junit = `<testsuites><testsuite name="s"><testcase classname="t" name="b"><failure/></testcase><testcase classname="t" name="ok"/></testsuite></testsuites>`;
    const result = await run(`printf '%s' '${junit}' > "$BRT_OUT/junit.xml"; echo out; echo err >&2; exit 3`, false, { parser: "junit" });
    expect(result).toMatchObject({ status: "failed", exit_code: 3, failing_tests: ["t::b"], tests_total: 2 });
    expect(result.output_tail).toContain("out\n");
    expect(result.output_tail).toContain("err\n");
    expect((await run("exit 0")).status).toBe("passed");
  });
});

describe("databaseHiding", () => {
  const context = { home: "/home/u", state_dir: "/home/u/.local/share/brt" };
  const tools = ["/home/u/.cache", "/home/u/.nvm"];
  const files = (path: string) => ({ dir: null, files: [path, `${path}-wal`, `${path}-shm`] });

  it("hides a folder of its own, and only the files when a command needs the folder", () => {
    expect(databaseHiding({ ...context, database: "/data/orchestrator.sqlite" }, tools)).toEqual({ dir: "/data", files: [] });
    expect(databaseHiding({ ...context, database: "/home/u/.cache/brt/o.sqlite" }, tools)).toEqual({ dir: "/home/u/.cache/brt", files: [] });
    for (const path of ["/home/u/.cache/o.sqlite", "/home/u/o.sqlite", "/home/u/.local/o.sqlite", "/home/u/.local/share/brt/o.sqlite", "/var/lib/o.sqlite", "/tmp/o.sqlite", "/o.sqlite"]) {
      expect(databaseHiding({ ...context, database: path }, tools), path).toEqual(files(path));
    }
    expect(databaseHiding(context, tools)).toEqual({ dir: null, files: [] });
  });
});
