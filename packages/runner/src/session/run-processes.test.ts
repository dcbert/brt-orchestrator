import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { must } from "../testing/test-support.ts";
import { runProcesses, runProcessesGone, withMountIn } from "./run-processes.ts";

describe.skipIf(process.platform !== "linux")("the processes of a run", () => {
  let run: string;
  const started: ChildProcess[] = [];
  const sleeper = async (env: Record<string, string>, cwd = run) => {
    const child = spawn("sleep", ["30"], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: "ignore" });
    started.push(child);
    await new Promise((resolve) => child.once("spawn", resolve));
    return must(child.pid);
  };
  beforeEach(() => {
    run = join(realpathSync(mkdtempSync(join(tmpdir(), "brt-processes-"))), "r1");
    mkdirSync(run);
  });
  afterEach(() => {
    for (const child of started.splice(0)) child.kill("SIGKILL");
    rmSync(join(run, ".."), { recursive: true, force: true });
  });

  it("finds a session of the run, not the shell of a person in its folder and not a run of another worker with the same id", async () => {
    const pid = await sleeper({ BRT_RUN_ID: "r1" });
    await sleeper({});
    await sleeper({ BRT_RUN_ID: "r1" }, tmpdir());
    await sleeper({ BRT_RUN_ID: "r2" });
    expect(runProcesses("r1", run)).toEqual([{ pid, name: "sleep" }]);
    expect(await runProcessesGone("r1", run, 200)).toEqual([{ pid, name: "sleep" }]);
    setTimeout(() => process.kill(pid, "SIGKILL"), 200);
    expect(await runProcessesGone("r1", run, 10_000)).toEqual([]);
  });

  it("takes only a sandbox whose mounts name the folder, not one that it cannot read", () => {
    const mounts = { 1: `30 29 0:1 / ${run}/home rw - tmpfs tmpfs rw`, 2: `30 29 0:1 / ${run}2/home rw - tmpfs tmpfs rw` };
    for (const [pid, text] of Object.entries(mounts)) {
      mkdirSync(join(run, pid));
      writeFileSync(join(run, pid, "mountinfo"), text);
    }
    expect(withMountIn([1, 2, 3].map((pid) => ({ pid, name: "bwrap" })), run, run)).toEqual([{ pid: 1, name: "bwrap" }]);
  });

  it("looks less often after the first seconds, and stops at once at an abort", async () => {
    await sleeper({ BRT_RUN_ID: "r1" });
    const scans = vi.spyOn(process, "getuid");
    onTestFinished(() => scans.mockRestore());
    const stop = new AbortController();
    const waiting = runProcessesGone("r1", run, 60_000, stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    const first = scans.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(scans.mock.calls.length - first).toBeLessThanOrEqual(3);
    const at = performance.now();
    stop.abort();
    expect(await waiting).toHaveLength(1);
    expect(performance.now() - at).toBeLessThan(500);
  }, 15_000);

  it("says that it does not know when /proc does not answer", () => {
    expect(runProcesses("r1", run, join(run, "no-proc"))).toBeNull();
  });
});
