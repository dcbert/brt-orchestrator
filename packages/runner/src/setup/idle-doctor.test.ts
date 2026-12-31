import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineDoctor, RunnerFrame } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture } from "@brt/testkit";
import { loadConfig } from "../config.ts";
import type { DoctorReport } from "./doctor.ts";
import { DOCTOR_RETRY_MS, doctorOutcome, runDoctorCommand } from "./idle-doctor.ts";
import { createRunner, type Runner, type RunnerOptions } from "../runs/runner.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { fakeBox } from "../testing/ticket-test-support.ts";
import { FakeHub, TOKEN, makeRepo, must, waitFor, type GitFixture } from "../testing/test-support.ts";

const CHECK_MS = 30;

describe("idle doctor", { timeout: 60_000 }, () => {
  let root: string;
  let ws: string;
  let state: string;
  let repo: GitFixture;
  let hub: FakeHub;
  let logs: string[];
  const runners: Runner[] = [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-idle-doctor-")));
    repo = makeRepo(root, { "README.md": "hi\n" });
    ws = join(root, "ws");
    state = join(root, "state");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    hub = new FakeHub();
    logs = [];
  });

  afterEach(async () => {
    for (const runner of runners.splice(0)) await runner.stop();
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  });

  const start = (over: Partial<RunnerOptions> = {}, enabled: boolean | undefined = true, repos = ["solar"]): Runner => {
    const runner = createRunner({
      config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "m1", labels: [], state_dir: state, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 20_000, ...(enabled === undefined ? {} : { idle_doctor: enabled }) },
      repos: new Map(repos.map((alias) => [alias, repo.source])),
      workspace_root: ws,
      driver: createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) }),
      hub: { heartbeatMs: 60_000, backoffMinMs: 20, backoffMaxMs: 40 },
      doctor_check_ms: CHECK_MS,
      log: (_level, message) => logs.push(message),
      ...over,
    });
    runners.push(runner);
    runner.start();
    return runner;
  };
  const stop = async () => must(runners.pop()).stop();
  const ran = join("..", "..", "..", "..", "ran.txt");
  // Each check appends one line outside the clone (these tests run without the gate sandbox).
  const count = (alias = "solar") => (existsSync(join(root, "ran.txt")) ? readFileSync(join(root, "ran.txt"), "utf8").split("\n").filter((line) => line === alias).length : 0);
  const gate = (alias = "solar", rest = "true") => ({ gates: [{ id: "unit", cmd: `echo ${alias} >> ${ran}; ${rest}` }] });
  const writeGates = (gates: unknown) => writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify(gates));
  const reports = (): MachineDoctor[] => hub.frames.flatMap((f: RunnerFrame) => ((f.type === "hello" || f.type === "heartbeat") && f.doctor !== undefined ? [f.doctor] : []));
  const result = (alias = "solar") => reports().at(-1)?.repos.find((r) => r.repo === alias);
  const doctorDirs = () => (existsSync(join(state, "runs")) ? readdirSync(join(state, "runs")).filter((name) => name.startsWith("doctor-")) : []);
  const looks = (n: number) => new Promise((resolve) => setTimeout(resolve, CHECK_MS * n));
  const promptRun = (id = "r1") => hub.command(`c-${id}`, { type: "run.start", kind: "prompt", run_id: id, repo: "solar", prompt: "hi", limits: {} } as never);

  it("checks a repo when it meets its gates entry, tells the server, and does not repeat it after a restart", async () => {
    writeGates({ solar: { gates: [...gate().gates, { id: "extra", cmd: "exit 1", required: false }] }, elsewhere: gate("elsewhere") });
    start();
    await waitFor(() => result() !== undefined);
    expect(reports()[0]).toEqual({ enabled: true, repos: [] });
    expect(reports().at(-1)).toEqual({ enabled: true, repos: [{ repo: "solar", state: "passed", finished_at: expect.any(String) }] });
    expect(count()).toBe(1);
    expect(count("elsewhere")).toBe(0);
    expect(doctorDirs()).toEqual([]);
    await stop();

    hub.frames.length = 0;
    start();
    await waitFor(() => reports().length > 0);
    expect(result()?.state).toBe("passed");
    await looks(10);
    expect(count()).toBe(1);
  });

  it("checks again when the entry changed, and does not show the result of the older entry", async () => {
    writeGates({ solar: gate() });
    start();
    await waitFor(() => result()?.state === "passed");
    writeGates({ solar: gate("solar", "sleep 0.5; echo SECRET-OUTPUT; exit 1") });
    await waitFor(() => reports().at(-1)?.repos.length === 0);
    await waitFor(() => result()?.state === "failed");
    expect(result()).toEqual({ repo: "solar", state: "failed", failing_gates: ["unit"], finished_at: expect.any(String) });
    expect(count()).toBe(2);
    expect(JSON.stringify(hub.frames)).not.toContain("SECRET-OUTPUT");
    expect(readFileSync(join(state, "doctor.json"), "utf8")).not.toContain("SECRET-OUTPUT");
  });

  it("checks one repo at a time", async () => {
    const alone = `test ! -e ../../../../busy && touch ../../../../busy && sleep 0.3 && rm ../../../../busy`;
    writeGates({ solar: gate("solar", alone), web: gate("web", alone) });
    start({}, true, ["solar", "web"]);
    await waitFor(() => reports().at(-1)?.repos.length === 2);
    expect(reports().at(-1)?.repos.map((r) => r.state)).toEqual(["passed", "passed"]);
  });

  it("stops at once when a run arrives, takes the run in its only slot, and tries the repo again later", async () => {
    writeGates({ solar: gate("solar", "test -e ../../../../fast || sleep 30") });
    start();
    await waitFor(() => count() === 1);
    const before = Date.now();
    expect(await promptRun()).toMatchObject({ ok: true });
    // The doctor removes its folder first and writes the line after it.
    await waitFor(() => logs.some((line) => line.includes("stopped (a run needs the machine)")));
    expect(Date.now() - before).toBeLessThan(10_000);
    expect(doctorDirs()).toEqual([]);
    expect(result()).toBeUndefined();
    writeFileSync(join(root, "fast"), "");
    await waitFor(() => result()?.state === "passed");
    expect(count()).toBe(2);
  });

  it("lets the other repos go first after an interruption, and waits longer after each one", async () => {
    writeGates({ solar: gate("solar", "sleep 30"), web: gate("web") });
    start({}, true, ["solar", "web"]);
    const interrupted: number[] = [];
    for (let i = 1; i <= 3; i++) {
      await waitFor(() => count() === i);
      if (i === 2) expect(result("web")?.state).toBe("passed");
      await hub.command(`i${i}`, { type: "run.stop", run_id: "none" } as never);
      await waitFor(() => logs.filter((line) => line.startsWith("doctor solar: stopped")).length === i);
      interrupted.push(Date.now());
    }
    expect(must(interrupted[1]) - must(interrupted[0])).toBeGreaterThanOrEqual(5 * CHECK_MS);
    expect(must(interrupted[2]) - must(interrupted[1])).toBeGreaterThanOrEqual(15 * CHECK_MS);
    // A changed entry does not wait for the old one: the next wait is 60 intervals.
    writeGates({ solar: gate(), web: gate("web") });
    await waitFor(() => result()?.state === "passed");
    expect(Date.now() - must(interrupted[2])).toBeLessThan(60 * CHECK_MS);
  });

  it("leaves the machine to a doctor command that a person started, until its process ends", async () => {
    writeGates({ solar: gate("solar", "sleep 30") });
    start();
    await waitFor(() => count() === 1);
    const other = spawn("sleep", ["60"]);
    const file = join(state, "doctor.json");
    const mark = (command: object) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), command: { repo: "solar", ...command } }));
    try {
      mark({ pid: other.pid, started_at: new Date().toISOString() });
      await waitFor(() => logs.some((line) => line.includes("stopped (a person runs the doctor for it)")));
      writeGates({ solar: gate() });
      await looks(15);
      expect(logs.filter((line) => line.startsWith("doctor solar: running"))).toHaveLength(1);
    } finally {
      other.kill();
    }
    await waitFor(() => result()?.state === "passed");
    writeGates({ solar: gate("solar", "exit 1") });
    mark({ pid: process.pid, started_at: new Date(Date.now() - 86_400_000).toISOString() });
    await waitFor(() => result()?.state === "failed");
  });

  it("does not start while a run is at work", async () => {
    writeGates({});
    start({ driver: createFakeDriver({ messages: loadFixture(FIXTURES.toolUse), delayMs: 250 }) });
    await promptRun();
    writeGates({ solar: gate() });
    await looks(15);
    expect(count()).toBe(0);
    await waitFor(() => result()?.state === "passed");
  });

  it("waits for a whole interval without a command", async () => {
    writeGates({});
    start();
    await waitFor(() => reports().length > 0);
    await hub.command("s0", { type: "run.stop", run_id: "none" } as never);
    writeGates({ solar: gate() });
    for (let i = 1; i <= 40; i++) {
      await hub.command(`s${i}`, { type: "run.stop", run_id: "none" } as never);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(logs.filter((line) => line.startsWith("doctor solar: running"))).toEqual([]);
    await waitFor(() => result()?.state === "passed");
  });

  it("does not start without a connection", async () => {
    hub.welcome = false;
    writeGates({ solar: gate() });
    start();
    await waitFor(() => reports().length > 0);
    await looks(15);
    expect(count()).toBe(0);
  });

  it("stops with the runner and leaves nothing behind", async () => {
    // It ignores SIGTERM, so the stop takes the 2 s until SIGKILL.
    writeGates({ solar: gate("solar", "trap '' TERM; sleep 30") });
    start();
    await waitFor(() => count() === 1);
    const stopping = stop();
    await waitFor(() => readFileSync(join(state, "doctor.json"), "utf8").includes('"stopped":true'));
    await stopping;
    expect(doctorDirs()).toEqual([]);
    expect(JSON.parse(readFileSync(join(state, "doctor.json"), "utf8"))).toEqual({ repos: {} });
  });

  it("removes the folder of a check the runner crashed in, tries once more, and gives up after a second crash", async () => {
    writeGates({ solar: gate() });
    start();
    await waitFor(() => result()?.state === "passed");
    await stop();
    const file = join(state, "doctor.json");
    const { hash } = JSON.parse(readFileSync(file, "utf8")).repos.solar as { hash: string };
    const crash = (extra: object) => {
      for (const name of ["doctor-dead", "doctor-by-hand"]) mkdirSync(join(state, "runs", name), { recursive: true });
      writeFileSync(file, JSON.stringify({ repos: {}, current: { repo: "solar", hash, run_id: "doctor-dead" }, ...extra }));
      hub.frames.length = 0;
    };
    crash({});
    start();
    await waitFor(() => result()?.state === "passed");
    expect(count()).toBe(2);
    expect(doctorDirs()).toEqual(["doctor-by-hand"]);
    await stop();

    // Asked to stop, but ended before the folder was gone: no crash.
    crash({ current: { repo: "solar", hash, run_id: "doctor-dead", stopped: true }, crashes: { repo: "solar", hash, count: 1 } });
    start();
    await waitFor(() => result()?.state === "passed");
    expect(count()).toBe(3);
    expect(doctorDirs()).toEqual(["doctor-by-hand"]);
    await stop();

    crash({ crashes: { repo: "solar", hash, count: 1 } });
    start();
    await waitFor(() => result()?.state === "could_not_run");
    expect(result()?.reason).toBe("the runner ended in the middle of the check, twice");
    await looks(10);
    expect(count()).toBe(3);
    expect(doctorDirs()).toEqual(["doctor-by-hand"]);
  });

  it("says could not run without a path, and tries that again only after a day", async () => {
    writeGates({ solar: gate() });
    rmSync(repo.source, { recursive: true });
    start();
    await waitFor(() => result()?.state === "could_not_run");
    expect(result()?.reason).toBe("the repo could not be cloned, or its gates entry is refused");
    expect(JSON.stringify(reports())).not.toContain(root);
    const first = result()?.finished_at;
    await looks(10);
    expect(result()?.finished_at).toBe(first);
    const file = join(state, "doctor.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.repos.solar.finished_at = new Date(Date.now() - DOCTOR_RETRY_MS - 1000).toISOString();
    writeFileSync(file, JSON.stringify(saved));
    await waitFor(() => Date.parse(result()?.finished_at ?? "") > Date.parse(first ?? ""));
  });

  it("does not try a failed repo again after a day", async () => {
    writeGates({ solar: gate("solar", "exit 1") });
    start();
    await waitFor(() => result()?.state === "failed");
    const file = join(state, "doctor.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.repos.solar.finished_at = new Date(Date.now() - DOCTOR_RETRY_MS - 1000).toISOString();
    writeFileSync(file, JSON.stringify(saved));
    await looks(15);
    expect(count()).toBe(1);
  });

  it("checks again when the gate sandbox, its network or the checkout changed, and releases the proxy socket", async () => {
    writeGates({ solar: gate() });
    const released: string[] = [];
    const box = (over: Partial<ResolvedSandbox> = {}): ResolvedSandbox => ({ context: { home: root, state_dir: state, env_file: null, net_release: (dir) => void released.push(dir) }, gates: null, sessions: false, gate_network: true, net: "proxy", notes: [], ...over });
    const other = makeRepo(join(root, "other"), { "README.md": "hi\n" });
    const steps: Partial<RunnerOptions>[] = [{ sandbox: box() }, { sandbox: box({ net: "host" }) }, { sandbox: box({ net: "host", gate_network: false }) }];
    steps.push({ ...steps[2], repos: new Map([["solar", other.source]]) });
    steps.push({ ...steps[3], sandbox: { ...must(steps[2]?.sandbox), gates: fakeBox({ home: root, state_dir: state, env_file: null }).gates } });
    for (const [index, over] of steps.entries()) {
      hub.frames.length = 0;
      start(over);
      await waitFor(() => result()?.state === "passed" && count() === index + 1);
      await stop();
    }
    expect(released).toHaveLength(steps.length);
    hub.frames.length = 0;
    start(steps.at(-1));
    await waitFor(() => reports().length > 0);
    await looks(10);
    expect(count()).toBe(steps.length);
  });

  it("keeps the report of the doctor command when the result cannot be saved, and makes a missing state folder", async () => {
    writeGates({ solar: gate("solar", "cp ../../../doctor.json ../../../../during.json") });
    const command = () => runDoctorCommand({ repo: "solar", repos: new Map([["solar", repo.source]]), workspace_root: ws, kit_root: null, state_dir: state, sandbox: null });
    const first = await command();
    expect(first).toMatchObject({ ok: true, notes: [] });
    expect(JSON.parse(readFileSync(join(root, "during.json"), "utf8"))).toMatchObject({ command: { repo: "solar", pid: process.pid } });
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(state, "doctor.json"), "utf8"))).toMatchObject({ repos: { solar: { state: "passed" } } });
    expect(readFileSync(join(state, "doctor.json"), "utf8")).not.toContain('"command"');
    rmSync(join(state, "doctor.json"));
    mkdirSync(join(state, "doctor.json", "in-the-way"), { recursive: true });
    writeGates({ solar: gate() });
    const second = await command();
    expect(second.ok).toBe(true);
    expect(second.notes).toEqual([expect.stringContaining("warning: the runner cannot show this result")]);
  });

  it("shows the result of the doctor command, which replaces the one of the runner", async () => {
    writeGates({ solar: gate("solar", "test -e ../../../../tool") });
    start();
    await waitFor(() => result()?.state === "failed");
    writeFileSync(join(root, "tool"), "");
    const report = await runDoctorCommand({ repo: "solar", repos: new Map([["solar", repo.source]]), workspace_root: ws, kit_root: null, state_dir: state, sandbox: null });
    expect(report.ok).toBe(true);
    await waitFor(() => result()?.state === "passed");
    expect(count()).toBe(2);
  });

  it("runs nothing when it is switched off, and says so", async () => {
    writeGates({ solar: gate() });
    start({}, false);
    await waitFor(() => reports().length > 0);
    await looks(10);
    expect(reports()).toEqual([{ enabled: false, repos: [] }]);
    expect(count()).toBe(0);
  });

  it("names a failed setup step, the required gates only and a changed guarded file, with fixed texts", async () => {
    const base: DoctorReport = { repo: "solar", ok: false, gate_sandbox: true, gate_network: true, not_opened: [], notes: [], setup: [], gates: [], removed: null, workspace: { run_dir: "/x", clone: "/x/y", base_ref: "origin/main", base_sha: "0", fetched: true } };
    expect(doctorOutcome({ ...base, error: "setup step 1 failed", setup: [{ cmd: "x /home/me", ok: false, exit_code: 1, duration_ms: 1, output_tail: "out" }] })).toEqual({ state: "failed", reason: "setup step 1 failed, so no gate ran" });
    const failed = (gate_id: string, required: boolean) => ({ gate_id, round: 0, required, status: "failed" as const, exit_code: 1, duration_ms: 1, output_tail: "out" });
    expect(doctorOutcome({ ...base, gates: [failed("unit", true), failed("lint", false)] })).toEqual({ state: "failed", failing_gates: ["unit"] });
    expect(doctorOutcome({ ...base, error: "the setup changed .git/config in the clone; a run stops there" })).toEqual({ state: "failed", reason: "the setup or a gate changed a guarded file of the clone" });
  });

  it("is on by default and takes on, 1, off and 0", () => {
    const load = (value?: string) => loadConfig({ BRT_RUNNER_TOKEN: "t", ...(value === undefined ? {} : { BRT_IDLE_DOCTOR: value }) }).idle_doctor;
    expect([load(), load("on"), load("1"), load("off"), load("0")]).toEqual([true, true, true, false, false]);
    expect(() => load("maybe")).toThrow(/BRT_IDLE_DOCTOR/);
  });
});
