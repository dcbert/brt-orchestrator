import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURES, createFakeDriver, loadFixture } from "@brt/testkit";
import { SESSION_HOME_DIR } from "../sandbox/session-home.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { gitT, must, waitFor } from "../testing/test-support.ts";
import { clonePath, fakeBox, hub, implementStart, logs, makeRunner, ofType, repo, restartRunner, sandboxHome, stateDir, stopRunner, ticketStart, useTicketFixture, writeGates } from "../testing/ticket-test-support.ts";
import { RUN_RECORD } from "./run-record.ts";
import { gatesNote } from "./runner.ts";

const newFake = () => createFakeDriver({ messages: loadFixture(FIXTURES.toolUse), distinctSessionIds: true });

describe("the start of an implement session", () => {
  useTicketFixture();

  const runDir = () => join(stateDir, "runs", "r1");
  const homes = () => (existsSync(join(runDir(), SESSION_HOME_DIR)) ? readdirSync(join(runDir(), SESSION_HOME_DIR)) : []);
  const box = (): ResolvedSandbox => ({ ...fakeBox(sandboxHome(), true, [".cache"]), sessions: true });
  // A cache with so many files that its copy is still at work when the next lines run.
  const prepared = async (files = 0, options: Parameters<typeof makeRunner>[2] = {}) => {
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }] } });
    const fake = newFake();
    const made = makeRunner(fake, box(), options);
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    const upper = join(runDir(), ".sandbox-home", ".cache", "upper");
    for (let i = 0; i < Math.max(files, 1); i += 1) {
      if (i % 100 === 0) mkdirSync(join(upper, String(i / 100)), { recursive: true });
      writeFileSync(join(upper, String(Math.floor(i / 100)), String(i)), "x");
    }
    return { ...made, fake };
  };

  it("starts no agent when the run is stopped while the caches are copied", async () => {
    const { fake } = await prepared(5_000);
    const starting = hub.command("c2", implementStart);
    await waitFor(() => homes().length > 0);
    const stopping = hub.command("c3", { type: "run.stop", run_id: "r1" });
    expect(await starting).toMatchObject({ ok: false, error: "run r1 was stopped" });
    expect(await stopping).toMatchObject({ ok: true });
    expect(fake.started).toEqual([]);
    await waitFor(() => !existsSync(runDir()));
  });

  it("starts no agent when the runner shuts down while the caches are copied, and the command can come again", async () => {
    const { fake, runner } = await prepared(5_000);
    void hub.command("c2", implementStart);
    await waitFor(() => homes().length > 0);
    await stopRunner(runner);
    expect(fake.started).toEqual([]);
    const next = newFake();
    await restartRunner(next, box());
    expect(await hub.command("c2", implementStart)).toMatchObject({ ok: true });
    expect(next.started).toHaveLength(1);
  });

  it("looks at the guarded files again after the copy", async () => {
    const { fake } = await prepared(5_000);
    const starting = hub.command("c2", implementStart);
    await waitFor(() => homes().length > 0);
    appendFileSync(join(clonePath("r1"), ".git", "config"), "[core]\n\tfsmonitor = evil\n");
    expect(await starting).toMatchObject({ ok: false, error: expect.stringContaining(".git/config changed in the clone") });
    expect(fake.started).toEqual([]);
  });

  it("protects the place where a link leads to after the copy", async () => {
    for (const dir of ["one", "two"]) {
      mkdirSync(join(repo.source, "shared", dir), { recursive: true });
      writeFileSync(join(repo.source, "shared", dir, "a.md"), "agent\n");
    }
    symlinkSync("one", join(repo.source, "shared", "now"));
    mkdirSync(join(repo.source, "lib"));
    symlinkSync("../shared/now", join(repo.source, "lib", ".claude"));
    gitT(repo.source, "add", "-A");
    gitT(repo.source, "commit", "-q", "-m", "linked");
    gitT(repo.source, "push", "-q", "origin", "HEAD:main");
    const { fake } = await prepared(5_000);
    const starting = hub.command("c2", implementStart);
    await waitFor(() => homes().length > 0);
    const link = join(clonePath("r1"), "shared", "now");
    rmSync(link);
    symlinkSync("two", link);
    expect(await starting).toMatchObject({ ok: true });
    expect(fake.started[0]?.deny_write).toEqual([join(clonePath("r1"), "lib", ".claude"), join(clonePath("r1"), "shared", "two")]);
  });

  it("removes what the sandbox left when a session ends, and not an empty read-only file that the agent made", async () => {
    await prepared();
    expect(await hub.command("c2", implementStart)).toMatchObject({ ok: true });
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    const [left, made] = [".mcp.json", ".nojekyll"].map((name) => join(clonePath("r1"), name)) as [string, string];
    for (const path of [left, made]) writeFileSync(path, "", { mode: 0o444 });
    const { session_id } = must(hub.events("r1").findLast((e) => e.event.type === "turn.ended"));
    expect(await hub.command("c3", { type: "session.end", run_id: "r1", session_id: must(session_id) })).toMatchObject({ ok: true });
    await waitFor(() => !existsSync(left));
    expect(existsSync(made)).toBe(true);
    expect(logs("r1")).toContain("removed what the session sandbox put in place of protected files and did not take away when the session ended: .mcp.json");
  });

  it("removes the copy when the session ends", async () => {
    const { fake } = await prepared();
    expect(await hub.command("c2", implementStart)).toMatchObject({ ok: true });
    expect(fake.started[0]?.shell_home).toBeDefined();
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    expect(homes()).toHaveLength(1);
    const { session_id } = must(hub.events("r1").findLast((e) => e.event.type === "turn.ended"));
    expect(await hub.command("c3", { type: "session.end", run_id: "r1", session_id: must(session_id) })).toMatchObject({ ok: true });
    await waitFor(() => homes().length === 0);
  });

  it("goes on without a copy when it takes too long, and says so", async () => {
    const { fake } = await prepared(5_000, { session_home_limits: { give_up_ms: 1 } });
    expect(await hub.command("c2", implementStart)).toMatchObject({ ok: true });
    expect(fake.started[0]?.shell_home).toBeUndefined();
    expect(logs("r1")).toContainEqual(expect.stringMatching(/^the session gets no copy of the tool caches .*was not ready after 0\.001 s$/));
    await waitFor(() => homes().length === 0);
  });

  it("does not touch the empty files of a killed session, or the run, while a process of it lives, and keeps such a file of the repo", async () => {
    const { runner } = await prepared();
    const own = join(clonePath("r1"), ".own-marker");
    writeFileSync(own, "");
    chmodSync(own, 0o444);
    expect(await hub.command("c2", implementStart)).toMatchObject({ ok: true });
    await waitFor(() => ofType("r1", "turn.ended").length === 1);
    const record = join(runDir(), RUN_RECORD);
    const whileLive = readFileSync(record, "utf8");
    await stopRunner(runner);
    writeFileSync(record, whileLive);
    const left = join(clonePath("r1"), ".mcp.json");
    writeFileSync(left, "", { mode: 0o444 });
    const old = spawn("sleep", ["60"], { cwd: clonePath("r1"), env: { PATH: process.env.PATH, BRT_RUN_ID: "r1" }, stdio: "ignore" });
    try {
      await restartRunner(newFake(), box(), { session_gone_wait_ms: 300 });
      for (const [id, command] of [["c3", implementStart], ["c4", { type: "gates.run", run_id: "r1", round: 1 }]] as const) {
        expect(await hub.command(id, command)).toMatchObject({ ok: false, error: expect.stringMatching(/^processes of an earlier session are still at work \(sleep \d+\), so it did not remove .*\(\.mcp\.json\)/) });
      }
      expect(existsSync(left)).toBe(true);
    } finally {
      old.kill("SIGKILL");
    }
    await waitFor(() => !existsSync(left));
    expect(existsSync(own)).toBe(true);
    // The refusal was not final: the run is not marked as changed.
    expect(await hub.command("c5", implementStart)).toMatchObject({ ok: true });
  });
});

describe("what the agent hears about the gates", () => {
  it("names the network only where the gates have it, and says when nobody checks", () => {
    expect(gatesNote([{ gates: true, network: true }])).toMatch(/^After your turn the runner itself runs every gate on your change, with the network: when one cannot run here/);
    expect(gatesNote([{ gates: true, network: false }])).toContain("every gate on your change, without the network:");
    expect(gatesNote([{ gates: false, network: true }])).toMatch(/^This run has no gates, so nobody runs a check after your turn/);
    const mixed = gatesNote([{ repo: "api", gates: true, network: true }, { repo: "web", gates: true, network: false }, { repo: "docs", gates: false, network: true }]);
    expect(mixed).toContain("runs the gates of api, web on your change, with the network, except those of web:");
    expect(mixed).toContain("docs has no gates, so nobody checks a change there after you");
  });
});
