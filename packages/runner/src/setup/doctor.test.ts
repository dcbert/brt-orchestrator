import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventEnvelope } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture } from "@brt/testkit";
import { sourceFile } from "@brt/testkit/sources";
import { formatDoctorReport, runDoctor, type DoctorOptions } from "./doctor.ts";
import { doctorOutcome } from "./idle-doctor.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { sandboxMissing } from "../testing/sandbox-test-support.ts";
import { DEFAULT_HOME_RO, createGateSandbox, type GateSandbox, type ResolvedSandbox, type SandboxRequest } from "../sandbox/sandbox.ts";
import { FakeHub, GhStub, TOKEN, gitT, makeRepo, waitFor, type GitFixture } from "../testing/test-support.ts";

const MAIN = sourceFile("runner", "main.ts");

// Every test clones a repo with real git and runs its gates; the command line tests also start the runner CLI as real
// node processes, up to five in one test. On a machine busy with other test runs that takes more than the default 5 s.
describe("doctor", { timeout: 60_000 }, () => {
  let root: string;
  let ws: string;
  let stateDir: string;
  let repo: GitFixture;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-doctor-")));
    repo = makeRepo(root, { "README.md": "hi\n", "src/app.py": "print(1)\n" });
    ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), 'REPOS=( "solar|solar|acmeco/solar" )\n');
    stateDir = join(root, "state");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const writeGates = (gates: unknown) => writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify(gates));
  const options = (over: Partial<DoctorOptions> = {}): DoctorOptions => ({
    repo: "solar",
    repos: new Map([["solar", repo.source]]),
    workspace_root: ws,
    kit_root: null,
    state_dir: stateDir,
    sandbox: null,
    run_id: "doctor-1",
    ...over,
  });
  const runsLeft = () => (existsSync(join(stateDir, "runs")) ? readdirSync(join(stateDir, "runs")) : []);

  it("runs setup and gates on a new clone, reports each, removes the run directory and leaves the checkout alone", async () => {
    writeGates({
      solar: {
        setup: [{ cmd: "echo built > made.txt && echo setup-ran" }],
        gates: [
          { id: "made", cmd: "test -f made.txt && pwd" },
          { id: "lint", cmd: "echo lint-broke; exit 3", required: false },
        ],
      },
    });
    const report = await runDoctor(options());
    const runDir = join(stateDir, "runs", "doctor-1");
    expect(report).toMatchObject({ ok: true, removed: runDir, gate_sandbox: false, workspace: { run_dir: runDir, base_ref: "origin/main", base_sha: repo.base_sha, fetched: true } });
    expect(report.error).toBeUndefined();
    expect(report.setup).toEqual([expect.objectContaining({ cmd: "echo built > made.txt && echo setup-ran", ok: true, exit_code: 0, output_tail: "setup-ran\n" })]);
    expect(report.gates).toMatchObject([
      { gate_id: "made", round: 0, status: "passed", output_tail: `${join(runDir, "solar")}\n` },
      { gate_id: "lint", status: "failed", exit_code: 3, required: false },
    ]);
    expect(runsLeft()).toEqual([]);
    expect(existsSync(join(repo.source, "made.txt"))).toBe(false);
    expect(gitT(repo.source, "status", "--porcelain")).toBe("");
    const text = formatDoctorReport(report);
    expect(text).toContain("gate sandbox: off on this worker");
    expect(text).toContain("setup 1: ok (exit 0, ");
    expect(text).toContain("gate made: passed (exit 0, ");
    expect(text).toContain("gate lint: FAILED (exit 3, ");
    expect(text).toContain("    lint-broke");
    expect(text).toContain(`removed ${runDir}`);
    expect(text.trimEnd().split("\n").at(-1)).toBe("result: ok");
  });

  it("fails when a required gate does not pass, and stops after a failing setup step as a run does", async () => {
    writeGates({ solar: { gates: [{ id: "unit", cmd: "exit 1" }] } });
    const failed = await runDoctor(options());
    expect(failed.ok).toBe(false);
    expect(formatDoctorReport(failed)).toContain("result: FAILED (1 required gate did not pass)");

    writeGates({ solar: { setup: [{ cmd: "echo no-deps; exit 4" }, { cmd: "echo second" }], gates: [{ id: "unit", cmd: "true" }] } });
    const report = await runDoctor(options({ run_id: "doctor-2" }));
    expect(report).toMatchObject({ ok: false, gates: [], setup: [{ ok: false, exit_code: 4, output_tail: "no-deps\n" }] });
    expect(report.error).toContain("setup step 1 failed");
    expect(report.removed).toBe(join(stateDir, "runs", "doctor-2"));

    writeGates({ solar: { setup: [{ cmd: "printf '[core]\\n' >> .git/config" }], gates: [{ id: "unit", cmd: "true" }] } });
    const tampered = await runDoctor(options({ run_id: "doctor-3" }));
    expect(tampered).toMatchObject({ ok: false, gates: [], error: "the setup changed .git/config in the clone; a run stops there" });
    expect(runsLeft()).toEqual([]);
  });

  it("names a missing lockfile before the output of npm ci, and nothing for another failure or a lockfile that does not match", async () => {
    const hints = async (setup: { cmd: string; cwd?: string }) => {
      writeGates({ solar: { setup: [setup], gates: [] } });
      const report = await runDoctor(options());
      expect(report.setup[0]?.ok).toBe(false);
      return formatDoctorReport(report).split("\n").filter((line) => line.includes("cause:"));
    };
    const missing = ["    cause: npm ci found no package-lock.json for its folder. Commit it (npm install writes it), or use npm install --no-package-lock in this setup command."];
    expect(await hints({ cmd: "npm ci --no-audit --no-fund" })).toEqual(missing);
    expect(await hints({ cmd: "npm ci", cwd: "src" })).toEqual(missing);
    expect(await hints({ cmd: "echo 'no registry'; exit 1 # npm ci" })).toEqual([]);
    expect(await hints({ cmd: "echo 'The other command can only install with an existing'; exit 1" })).toEqual([]);
    const outOfSync = `mkdir -p web b && echo '{"name":"b","version":"1.0.0"}' > b/package.json && cd web && echo '{"name":"w","version":"1.0.0","dependencies":{"b":"file:../b"}}' > package.json && echo '{"name":"w","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"w","version":"1.0.0"}}}' > package-lock.json`;
    expect(await hints({ cmd: `${outOfSync} && npm ci --offline` })).toEqual([]);
  });

  it("names a program that the worker does not have, and how to install it", async () => {
    vi.stubEnv("BRT_COMPOSE", "1");
    vi.stubEnv("BRT_WORKER_TOOLS", "go");
    // No bundle on this PATH, whatever the machine of the test has.
    const bin = join(root, "bin");
    mkdirSync(bin);
    for (const name of ["bash", "sh", "git", "env"]) symlinkSync(execFileSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim(), join(bin, name));
    vi.stubEnv("PATH", bin);
    writeGates({ solar: { gates: [{ id: "test", cmd: "bundle exec rake" }, { id: "own", cmd: "my-tool --check" }] } });
    const report = await runDoctor(options());
    expect(report).toMatchObject({ ok: false, missing_tool: "bundle" });
    expect(report.gate_hints?.test).toContain("cause: this worker has no bundle.");
    expect(report.gate_hints?.test).toContain(`printf '\\n%s\\n' 'BRT_WORKER_TOOLS="go ruby"' >> .env && docker compose up -d --build`);
    expect(report.gate_hints?.own).toContain("cause: this worker has no my-tool.");
    expect(formatDoctorReport(report)).toContain("    cause: this worker has no bundle.");
    // The server gets the name of a known tool only.
    expect(doctorOutcome(report).reason).toBe("the worker has no bundle");
  });

  it("lets no output of a gate clear the screen or draw a result of its own", async () => {
    writeGates({ solar: { gates: [{ id: "test", cmd: "printf '\\033[2J\\033[Hx\\rresult: ok\\n\\302\\2332J\\342\\200\\256y'; exit 1" }] } });
    const text = formatDoctorReport(await runDoctor(options()));
    expect(text).toMatch(/^[\n\t\x20-\x7e]*$/);
    expect(text.split("\n").filter((line) => line.startsWith("result:"))).toEqual(["result: FAILED (1 required gate did not pass)"]);
    expect(text).toContain("    x\n    result: ok\n    y\n");
    const forged = formatDoctorReport({ ...(await runDoctor(options({ run_id: "doctor-2" }))), error: "git said\nresult: ok" });
    expect(forged).toContain("error: git said\n    result: ok\n");
  });

  it("stops during the clone when it is aborted, and tells which run folder it removed", async () => {
    writeGates({ solar: { gates: [{ id: "unit", cmd: "true" }] } });
    const stopped = await runDoctor(options({ signal: AbortSignal.abort("stopped") }));
    expect(stopped.workspace).toBeUndefined();
    expect(runsLeft()).toEqual([]);
    const removed: string[] = [];
    await runDoctor(options({ on_removed: (dir) => removed.push(dir) }));
    expect(removed).toEqual([join(stateDir, "runs", "doctor-1")]);
  });

  it("refuses sandbox settings of gates.json as a run does, before anything is cloned", async () => {
    const context = { home: realpathSync(mkdtempSync(join(root, "home-"))), state_dir: stateDir, env_file: null };
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
    writeGates({ solar: { gates: [{ id: "look", cmd: "true" }], sandbox: { home_ro: [".ssh"] } } });
    const report = await runDoctor(options({ sandbox: { context, gates, sessions: false, gate_network: true, notes: [] } }));
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/sandbox settings of repo "solar" in .*gates\.json are refused: sandbox\.home_ro: "\.ssh" holds credentials/);
    expect(report.workspace).toBeUndefined();
    expect(runsLeft()).toEqual([]);
  });

  it("names an unknown repo and a repo without an entry in gates.json", async () => {
    writeGates({ other: { gates: [] } });
    expect((await runDoctor(options({ repo: "nope" }))).error).toBe('unknown repo "nope"; this worker has solar');
    expect((await runDoctor(options())).error).toMatch(/repo "solar" has no entry in .*gates\.json/);
    expect(runsLeft()).toEqual([]);
  });

  it("gives gates no forge login, as a run does", async () => {
    vi.stubEnv("GH_TOKEN", "SECRET-GH");
    vi.stubEnv("GITLAB_TOKEN", "SECRET-GL");
    writeGates({ solar: { gates: [{ id: "env", cmd: 'echo "${GH_TOKEN:-none} ${GITLAB_TOKEN:-none} $GH_CONFIG_DIR"' }] } });
    const report = await runDoctor(options());
    expect(report.gates[0]?.output_tail).toBe(`none none ${join(stateDir, "runs", "doctor-1", "no-forge")}\n`);
  });

  it.each([["with", true] as const, ["without", false] as const])("%s the gate sandbox: runs setup and gates with the same sandbox requests, environment and branch as round 0 of a ticket run", async (_, sandboxed) => {
    repo = makeRepo(join(root, "nested"), { "README.md": "hi\n", "src/app.py": "print(1)\n", "pkg/.claude/notes.md": "x\n" });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), 'TICKET_KEY="GH"\nREPOS=( "solar|solar|acmeco/solar" )\n');
    mkdirSync(join(ws, ".claude", "skills"), { recursive: true });
    writeFileSync(join(ws, ".claude", "skills", "x.md"), "skill\n");
    const dump = "env | grep -v '^_=' | sort; pwd; git symbolic-ref --short HEAD | cut -d/ -f1";
    writeGates({
      solar: {
        setup: [{ cmd: `${dump}; mkdir -p lib/.claude` }],
        gates: [
          { id: "root", cmd: dump },
          { id: "sub", cmd: dump, cwd: "src" },
        ],
        sandbox: { home_ro: ["tools/sdk"], network: false },
      },
    });
    const home = realpathSync(mkdtempSync(join(root, "home-")));
    mkdirSync(join(home, "tools", "sdk"), { recursive: true });
    // Confines nothing and records each request.
    const recording = (): { sandbox: ResolvedSandbox; requests: SandboxRequest[] } => {
      const requests: SandboxRequest[] = [];
      const gates: GateSandbox = {
        bin: "env",
        args: (request) => {
          requests.push(structuredClone(request));
          return [];
        },
        check: () => [],
      };
      return { sandbox: { context: { home, state_dir: stateDir, env_file: null }, gates, sessions: false, gate_network: true, notes: [] }, requests };
    };

    const hub = new FakeHub();
    const gh = new GhStub(join(root, "bin"));
    const ofRun = recording();
    let runner: Runner | null = null;
    try {
      runner = createRunner({
        config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: stateDir, capacity: 2, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
        repos: new Map([["solar", repo.source]]),
        kit_root: ws,
        gh: gh.bin,
        driver: createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) }),
        sandbox: sandboxed ? ofRun.sandbox : null,
        hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
        log: () => {},
      });
      runner.start();
      expect(await hub.command("c1", { type: "run.start", kind: "ticket", run_id: "r1", repo: "solar", ticket: { number: 12 }, limits: {} })).toMatchObject({ ok: true });
      await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
      const events = () => hub.events("r1").map((e: EventEnvelope) => e.event);
      await waitFor(() => events().some((event) => event.type === "gates.finished"));
      const runOutputs = events().flatMap((event) => (event.type === "setup.finished" || event.type === "gate.finished" ? [event.output_tail] : []));

      const ofDoctor = recording();
      const report = await runDoctor(options({ sandbox: sandboxed ? ofDoctor.sandbox : null, kit_root: ws, run_id: "r2" }));
      expect(report.ok).toBe(true);
      expect(report.notes).toEqual(["the setup created lib/.claude in the clone; it was removed, as a run removes it"]);
      if (sandboxed) expect(report.opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [], network_off: true });
      else expect(report.opened).toBeUndefined();
      const doctorOutputs = [...report.setup, ...report.gates].map((step) => step.output_tail);

      const asRun = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(join(stateDir, "runs", "r2"), join(stateDir, "runs", "r1"))) as T;
      expect(ofRun.requests).toHaveLength(sandboxed ? 3 : 0);
      expect(asRun(ofDoctor.requests)).toEqual(ofRun.requests);
      if (sandboxed) expect(ofRun.requests.slice(1).every((request) => request.network === false && request.protect?.includes("pkg/.claude"))).toBe(true);
      expect(runOutputs).toHaveLength(3);
      expect(runOutputs.every((output) => output.endsWith("/solar\nfeature\n") || output.endsWith("/solar/src\nfeature\n"))).toBe(true);
      expect(asRun(doctorOutputs)).toEqual(runOutputs);
    } finally {
      await runner?.stop();
      await hub.close();
    }
  });

  it("from the command line: needs no runner token, prints the result, exits 1 when a required gate fails, and runs the preflight without a repo", () => {
    const home = realpathSync(mkdtempSync(join(root, "home-")));
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      BRT_REPOS: `solar=${repo.source}`,
      BRT_WORKSPACE_ROOT: ws,
      BRT_STATE_DIR: stateDir,
      BRT_SANDBOX: "off",
    };
    const run = (...args: string[]) => spawnSync(process.execPath, [MAIN, ...args], { env, encoding: "utf8", timeout: 60_000 });
    writeGates({ solar: { gates: [{ id: "unit", cmd: "echo unit-broke; exit 1" }] } });
    const failed = run("doctor", "solar");
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("gate unit: FAILED (exit 1, ");
    expect(failed.stdout).toContain("    unit-broke");
    expect(failed.stdout).toMatch(/removed .*\/state\/runs\/doctor-/);
    writeGates({ solar: { gates: [{ id: "unit", cmd: "true" }] } });
    const passed = run("doctor", "solar");
    expect(passed.status).toBe(0);
    expect(passed.stdout.trimEnd().split("\n").at(-1)).toBe("result: ok");
    expect(runsLeft()).toEqual([]);
    const preflight = spawnSync(process.execPath, [MAIN, "doctor"], { env: { ...env, BRT_WORKSPACE_ROOT: home }, encoding: "utf8", timeout: 60_000 });
    expect(preflight.status).toBe(1);
    expect(preflight.stdout).toMatch(/^FAILED {2}git identity: the runner's user has no git identity/m);
    expect(preflight.stdout).toMatch(/^ok {6}fetch solar: origin .* can be read$/m);
    expect(preflight.stdout).toMatch(/^SKIPPED tracker: no agent-docs\/workflow.env/m);
    expect(preflight.stdout).toMatch(/^ok {6}git version: git \d+\.\d+/m);
    const bin = mkdtempSync(join(root, "old-git-"));
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *--version) echo "git version 2.39.5 (Apple Git-154)";; *) exec '${real}' "$@";; esac\n`, { mode: 0o755 });
    const old = spawnSync(process.execPath, [MAIN, "doctor"], { env: { ...env, PATH: `${bin}:${env.PATH}` }, encoding: "utf8", timeout: 60_000 });
    expect(old.status).toBe(1);
    expect(old.stdout).toMatch(/^FAILED {2}git version: git 2\.39\.5 is too old: the runner needs git 2\.41 or later/m);
    expect(run("doctor", "solar", "--json").status).toBe(2);
    expect(run("doctr").stderr).toContain("usage:");
  });

  it("from the command line: passes the names of BRT_SETUP_ENV to setup steps, refuses secrets with a warning and prints no value", () => {
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: realpathSync(mkdtempSync(join(root, "home-"))),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      BRT_REPOS: `solar=${repo.source}`,
      BRT_WORKSPACE_ROOT: ws,
      BRT_STATE_DIR: stateDir,
      BRT_SANDBOX: "off",
      BRT_SETUP_ENV: " NPM_TOKEN,BRT_RUNNER_TOKEN, ANTHROPIC_API_KEY,CLAUDE_CODE_OAUTH_TOKEN,npm_config_x=leaked-value,,MY_REGISTRY",
      NPM_TOKEN: "npm-value",
      BRT_RUNNER_TOKEN: "runner-value",
      ANTHROPIC_API_KEY: "anthropic-value",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-value",
    };
    writeGates({ solar: { setup: [{ cmd: 'echo "seen ${NPM_TOKEN-unset} ${BRT_RUNNER_TOKEN-unset} ${ANTHROPIC_API_KEY-unset} ${CLAUDE_CODE_OAUTH_TOKEN-unset} ${MY_REGISTRY-unset}"; exit 1' }], gates: [] } });
    const result = spawnSync(process.execPath, [MAIN, "doctor", "solar"], { env, encoding: "utf8", timeout: 60_000 });
    // A failed step prints its output.
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("seen npm-value unset unset unset unset");
    expect(result.stderr).toContain("[warn] BRT_SETUP_ENV never passes these names to setup steps: BRT_RUNNER_TOKEN, ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN");
    expect(result.stderr).toContain("[warn] BRT_SETUP_ENV names that are not variable names (A-Z, 0-9, _) are ignored: 1 entry");
    expect(result.stderr).not.toMatch(/-value/);
  });

  it.each([
    ["SIGHUP", ["SIGHUP"]],
    ["SIGTERM", ["SIGTERM"]],
    ["a second SIGINT while a gate ignores SIGTERM", ["SIGINT", "SIGINT"]],
  ] as const)("from the command line: removes the run directory after %s", async (_, signals) => {
    const env = { PATH: process.env.PATH ?? "", HOME: realpathSync(mkdtempSync(join(root, "home-"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", BRT_REPOS: `solar=${repo.source}`, BRT_WORKSPACE_ROOT: ws, BRT_STATE_DIR: stateDir, BRT_SANDBOX: "off" };
    writeGates({ solar: { gates: [{ id: "slow", cmd: "trap '' TERM; sleep 4" }] } });
    const child = spawn(process.execPath, [MAIN, "doctor", "solar"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await waitFor(() => stderr.includes("[info] gate slow:"), 30_000);
    expect(runsLeft()).toHaveLength(1);
    for (const signal of signals) child.kill(signal);
    expect(await exited).toBe(1);
    expect(runsLeft()).toEqual([]);
  });
});

// Real bubblewrap. Skipped with the reason when it cannot run here.
const probeRoot = realpathSync(mkdtempSync(join(tmpdir(), "brt-doctor-probe-")));
const missing = await sandboxMissing(
  createGateSandbox({ mode: "auto", home_rw: [], home_ro: [], gate_network: true }, { home: join(probeRoot, "home"), state_dir: join(probeRoot, "state"), env_file: null }),
  join(probeRoot, "state"),
);
rmSync(probeRoot, { recursive: true, force: true });
if (missing) console.warn(`[doctor.test] skipping the real sandbox test: ${missing}`);

describe.skipIf(missing !== "")("doctor with real bwrap", () => {
  let root: string;

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("shows the sandbox hint, with the setting that would open the folder, for a gate that reads a hidden home folder", async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-doctor-bwrap-")));
    const repo = makeRepo(root, { "README.md": "hi\n" });
    const ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    const home = join(root, "home");
    mkdirSync(join(home, "tools", "sdk"), { recursive: true });
    writeFileSync(join(home, "tools", "sdk", "version"), "sdk-7\n");
    vi.stubEnv("HOME", home);
    const stateDir = join(root, "state");
    const context = { home, state_dir: stateDir, env_file: null };
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify({ solar: { setup: [{ cmd: "touch built" }], gates: [{ id: "sdk", cmd: `cat ${home}/tools/sdk/version` }] } }));
    const report = await runDoctor({
      repo: "solar",
      repos: new Map([["solar", repo.source]]),
      workspace_root: ws,
      kit_root: null,
      state_dir: stateDir,
      sandbox: { context, gates, sessions: false, gate_network: true, notes: [] },
      run_id: "doctor-1",
    });
    expect(report.setup).toMatchObject([{ ok: true }]);
    expect(report.gates[0]).toMatchObject({ status: "failed", sandbox_hints: [{ kind: "hidden", certainty: "checked", target: "~/tools/sdk/version", settings: [{ where: "gates.json", name: "sandbox.home_ro", value: "tools/sdk" }] }] });
    const text = formatDoctorReport(report);
    expect(text).toContain("gate sandbox: on, gate network on");
    expect(text).toContain("- ~/tools/sdk/version: checked: it exists on the worker and is missing in the gate sandbox");
    expect(text).toContain('would allow it: add "tools/sdk" to sandbox.home_ro in this repo\'s entry of agent-docs/gates.json');
    expect(existsSync(join(stateDir, "runs", "doctor-1"))).toBe(false);
  });
});
