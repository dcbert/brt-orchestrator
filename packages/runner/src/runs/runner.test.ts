import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AT_CAPACITY, PROTOCOL_VERSION, RUN_EXISTS_ERROR, runExistsError, type Command, type Event, type EventEnvelope } from "@brt/protocol";
import { FIXTURES, createFakeDriver, loadFixture, splitTurns, type DriverMessage, type FakeDriverOptions, type SessionDriver } from "@brt/testkit";
import type { RunnerConfig } from "../config.ts";
import { HubClient } from "../hub/hub-client.ts";
import { createRunner, type Runner } from "./runner.ts";
import { readOnlyShellNote } from "../session/read-only-shell.ts";
import { FakeHub, TOKEN, must, waitFor } from "../testing/test-support.ts";
import type { PrepareOptions, PreparedWorkspace, PreparedWorkspaceRun, WorkspaceManager } from "../workspace/workspace.ts";

// Records what the runner asks of its workspaces; no git.
class FakeWorkspaces implements WorkspaceManager {
  runs_dir = "/state/runs";
  prepared: string[] = [];
  removed: string[] = [];
  touched: string[] = [];
  swept: Set<string>[] = [];
  fetched = true;
  failWith: string | null = null;
  gate: Promise<void> | null = null;
  // How long a stopped prepare takes to remove what it made.
  removeMs = 0;

  async prepare(runId: string, sourcePath: string, options: PrepareOptions = {}): Promise<PreparedWorkspace> {
    if (this.gate) {
      // As the real one: a stopped prepare removes what it made and throws.
      const stopped = new Promise<never>((_, reject) =>
        options.signal?.addEventListener("abort", () =>
          setTimeout(() => {
            this.remove(runId);
            reject(new Error("stopped"));
          }, this.removeMs),
        ),
      );
      await Promise.race([this.gate, stopped]);
    }
    if (this.failWith) throw new Error(this.failWith);
    this.prepared.push(runId);
    const path = `${this.runs_dir}/${runId}/solar`;
    const ws: PreparedWorkspace = {
      path,
      run_dir: `${this.runs_dir}/${runId}`,
      repo: sourcePath.split("/").at(-1) ?? "",
      base_ref: "origin/main",
      default_branch: "main",
      base_sha: "0123456789abcdef0123456789abcdef01234567",
      fetched: this.fetched,
      kit_files: [`${path}/.claude/agents/reviewer.md`, `${this.runs_dir}/${runId}/AGENTS.md`],
    };
    if (!this.fetched) ws.fetch_error = "git fetch: could not resolve host";
    return ws;
  }
  async prepareRun(): Promise<PreparedWorkspaceRun> {
    throw new Error("no workspace runs in this fake");
  }
  checkout(): never {
    throw new Error("no reverts in this fake");
  }
  async removeAsync(runId: string): Promise<boolean> {
    return this.remove(runId);
  }

  remove(runId: string): boolean {
    this.removed.push(runId);
    return true;
  }
  touch(runId: string): void {
    this.touched.push(runId);
  }
  sweep(live: ReadonlySet<string>): string[] {
    this.swept.push(new Set(live));
    return [];
  }
}

const sessionOf = (events: EventEnvelope[]): string => must(events.find((e) => e.event.type === "session.started")?.session_id);

const startPrompt = (run_id: string, repo = "solar"): Command => ({
  type: "run.start",
  kind: "prompt",
  run_id,
  repo,
  prompt: "find the CLI entry point",
  limits: {},
});

describe("runner against a hub", () => {
  let hub: FakeHub;
  let stateDir: string;
  let workspaces: FakeWorkspaces;
  const runners: Runner[] = [];

  const makeRunner = (driver: FakeDriverOptions, over: Partial<RunnerConfig> = {}, wrap?: (fake: SessionDriver) => SessionDriver) => {
    const fake = createFakeDriver(driver);
    const runner = createRunner({
      config: {
        server_url: hub.url,
        token: TOKEN,
        machine_id: "test-machine",
        hostname: "test-host",
        labels: ["gpu"],
        state_dir: stateDir,
        capacity: 2,
        workspace_ttl_days: 7,
        fetch_timeout_ms: 1000,
        ...over,
      },
      repos: new Map([["solar", "/w/solar"]]),
      workspaces,
      driver: wrap ? wrap(fake) : fake,
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      stop_interrupt_wait_ms: 200,
      log: () => {},
    });
    runners.push(runner);
    runner.start();
    return { runner, fake };
  };

  beforeEach(() => {
    hub = new FakeHub();
    stateDir = mkdtempSync(join(tmpdir(), "brt-runner-"));
    workspaces = new FakeWorkspaces();
  });

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("says hello with its repos and gets a heartbeat going after the welcome", async () => {
    makeRunner({ messages: [] });
    await waitFor(() => hub.frames.some((f) => f.type === "heartbeat"));
    expect(hub.frames[0]).toMatchObject({
      type: "hello",
      protocol: PROTOCOL_VERSION,
      machine_id: "test-machine",
      hostname: "test-host",
      labels: ["gpu"],
      repos: ["solar"],
      capacity: 2,
      capabilities: ["ticket_comment", "ticket_comment_retry", "ticket_comment_merge", "read_only_prompt"],
    });
  });

  it("streams a replayed session in order, then ends it on run.stop", async () => {
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.subagent) });
    expect(await hub.command("c1", startPrompt("r1"))).toEqual({ type: "command.result", command_id: "c1", ok: true });
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    expect(fake.started[0]).toMatchObject({
      cwd: "/state/runs/r1/solar",
      prompt: "find the CLI entry point",
      workspace: { root: "/state/runs/r1/solar", protected: ["/state/runs/r1/solar/.claude/agents/reviewer.md"] },
      run_dir: "/state/runs/r1",
    });

    expect((await hub.command("c2", { type: "run.stop", run_id: "r1" })).ok).toBe(true);
    await waitFor(() => hub.types("r1").includes("session.ended"));
    const events = hub.events("r1");
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    expect(events.map((e) => e.event.type)).toEqual([
      "workspace.prepared",
      "session.started",
      "message.user",
      "tool.started",
      "agent.started",
      "tool.started",
      "tool.finished",
      "tool.started",
      "tool.finished",
      "tool.started",
      "tool.finished",
      "agent.ended",
      "tool.finished",
      "message.assistant",
      "usage.updated",
      "turn.ended",
      "session.ended",
    ]);
    expect(events[0]).toMatchObject({
      session_id: null,
      agent_id: null,
      event: { type: "workspace.prepared", path: "/state/runs/r1/solar", repo: "solar", base_ref: "origin/main", fetched: true },
    });
    expect(events[2]).toMatchObject({ session_id: events[1]?.session_id, event: { source: "human", text: "find the CLI entry point" } });
    expect(events.at(-1)?.event).toEqual({ type: "session.ended", outcome: "stopped" });
    expect(events.slice(1).every((e) => e.session_id === events[1]?.session_id && e.machine_id === "test-machine")).toBe(true);
    expect(workspaces.removed).toEqual(["r1"]);
  });

  it("starts the session of a verify-only prompt run without a workspace to write, and says read_only", async () => {
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.toolUse) });
    expect((await hub.command("c1", { type: "run.start", kind: "prompt", run_id: "r1", repo: "solar", prompt: "find the CLI entry point", limits: {}, read_only: true })).ok).toBe(true);
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    expect(fake.started[0]).toMatchObject({ cwd: "/state/runs/r1/solar", prompt: `find the CLI entry point\n\nThis run is verify-only: you cannot change files.\n\n${readOnlyShellNote()}`, run_dir: "/state/runs/r1" });
    expect(fake.started[0]?.workspace).toBeUndefined();
    expect(hub.events("r1").find((e) => e.event.type === "session.started")?.event).toMatchObject({ read_only: true });
  });

  it("feeds a follow-up into the live session and reports it as message.user", async () => {
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.toolUse) });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    const sessionId = sessionOf(hub.events("r1"));

    const wrong = await hub.command("c2", { type: "session.send", run_id: "r1", session_id: "other", text: "x" });
    expect(wrong.ok).toBe(false);
    expect((await hub.command("c3", { type: "session.send", run_id: "r1", session_id: sessionId, text: "how many?" })).ok).toBe(true);
    await waitFor(() => hub.types("r1").filter((t) => t === "turn.ended").length === 2);
    expect(fake.sent).toEqual(["how many?"]);
    const types = hub.types("r1");
    expect(types.slice(types.indexOf("turn.ended") + 1)).toEqual([
      "message.user",
      "message.assistant",
      "usage.updated",
      "turn.ended",
    ]);
  });

  it("sends the usage of a turn cut by run.stop before session.ended, marked incomplete", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.toolUse).slice(0, 23) });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    await hub.command("c2", { type: "session.send", run_id: "r1", session_id: sessionOf(hub.events("r1")), text: "how many?" });
    await waitFor(() => hub.types("r1").slice(hub.types("r1").lastIndexOf("message.user")).includes("message.assistant"));
    await hub.command("c3", { type: "run.stop", run_id: "r1" });
    await waitFor(() => hub.types("r1").includes("session.ended"));
    const events = hub.events("r1");
    expect(events.slice(-2).map((e) => e.event.type)).toEqual(["usage.updated", "session.ended"]);
    const before = events.filter((e) => e.event.type === "usage.updated")[0]?.event as Extract<Event, { type: "usage.updated" }>;
    expect(events.at(-2)?.event).toEqual({
      type: "usage.updated",
      usage: {
        input_tokens: before.usage.input_tokens + 4,
        output_tokens: before.usage.output_tokens + 2,
        cache_read_tokens: before.usage.cache_read_tokens + 20678,
        cache_creation_tokens: before.usage.cache_creation_tokens + 76,
        cost_usd_estimate: before.usage.cost_usd_estimate,
        incomplete: true,
      },
    });
  });

  it.each([
    ["run.stop", {}, undefined],
    ["the wall time", { max_wall_ms: 150 }, "max_wall_ms 150 reached"],
  ])("interrupts an open turn on %s and sends the cost of the interrupt result, without a turn end", async (_how, limits, reason) => {
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.subagentInterrupt), delayMs: 20 });
    await hub.command("c1", { ...startPrompt("r1"), limits } as Command);
    await waitFor(() => hub.types("r1").includes("agent.started"));
    if (reason === undefined) await hub.command("c2", { type: "run.stop", run_id: "r1" });
    await waitFor(() => hub.types("r1").includes("session.ended"));
    expect(fake.interrupts).toBe(1);
    const events = hub.events("r1");
    expect(events.map((e) => e.event.type)).not.toContain("turn.ended");
    expect(events.slice(-2).map((e) => e.event)).toEqual([
      { type: "usage.updated", usage: { input_tokens: 20, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.00036 } },
      reason === undefined ? { type: "session.ended", outcome: "stopped" } : { type: "session.ended", outcome: "stopped", reason },
    ]);
  });

  it("stops after a bounded wait when the interrupt before a stop gets no result", async () => {
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.toolUse).slice(0, 23) });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    const sessionId = sessionOf(hub.events("r1"));
    await hub.command("c2", { type: "session.send", run_id: "r1", session_id: sessionId, text: "how many?" });
    await waitFor(() => hub.types("r1").slice(hub.types("r1").lastIndexOf("message.user")).includes("message.assistant"));
    const stop = hub.command("c3", { type: "run.stop", run_id: "r1" });
    await waitFor(() => fake.interrupts === 1);
    expect(await hub.command("c4", { type: "session.send", run_id: "r1", session_id: sessionId, text: "more" })).toMatchObject({ ok: false, error: expect.stringContaining("is stopping") });
    const started = Date.now();
    expect((await stop).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(hub.types("r1").slice(-2)).toEqual(["usage.updated", "session.ended"]);
  });

  it.each([
    ["never answers", "run.stop"],
    ["never answers", "the wall time"],
    ["rejects", "run.stop"],
    ["rejects", "the wall time"],
  ])("stops within the wait when the interrupt before the stop %s (%s), with the cut usage marked incomplete", async (how, by) => {
    let interrupts = 0;
    const wrap = (fake: SessionDriver): SessionDriver => ({
      start(start) {
        const session = fake.start(start);
        return {
          ...session,
          interrupt: () => {
            interrupts++;
            return how === "rejects" ? Promise.reject(new Error("no answer")) : new Promise<void>(() => {});
          },
        };
      },
    });
    // The first turn is cut after its first model call, so the turn stays open.
    makeRunner({ messages: loadFixture(FIXTURES.toolUse).slice(0, 2) }, {}, wrap);
    const wall = by === "run.stop" ? {} : { max_wall_ms: 100 };
    await hub.command("c1", { ...startPrompt("r1"), limits: wall } as Command);
    await waitFor(() => hub.types("r1").includes("message.assistant") || hub.types("r1").includes("tool.started"));
    const started = Date.now();
    if (by === "run.stop") expect((await hub.command("c2", { type: "run.stop", run_id: "r1" })).ok).toBe(true);
    await waitFor(() => hub.types("r1").includes("session.ended"));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(interrupts).toBe(1);
    const events = hub.events("r1");
    expect(events.slice(-2).map((e) => e.event)).toMatchObject([
      { type: "usage.updated", usage: { incomplete: true } },
      { type: "session.ended", outcome: "stopped" },
    ]);
  });

  it("reports an interrupted turn and ends the foreground subagent it stopped", async () => {
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.subagent), delayMs: 20 });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("agent.started"));
    const sessionId = sessionOf(hub.events("r1"));
    expect((await hub.command("c2", { type: "session.interrupt", run_id: "r1", session_id: sessionId })).ok).toBe(true);
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    expect(fake.interrupts).toBe(1);
    const events = hub.events("r1");
    expect(events.find((e) => e.event.type === "turn.ended")?.event).toMatchObject({ outcome: "interrupted" });
    const started = events.find((e) => e.event.type === "agent.started");
    expect(events.filter((e) => e.event.type === "agent.ended")).toEqual([
      expect.objectContaining({ agent_id: started?.agent_id, event: { type: "agent.ended", outcome: "stopped" } }),
    ]);
    expect(events.findIndex((e) => e.event.type === "agent.ended")).toBeLessThan(events.findIndex((e) => e.event.type === "turn.ended"));
  });

  it("loses and duplicates no seq when the link drops in the middle of a session", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.subagent), delayMs: 15 });
    hub.ack = false;
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.events("r1").length >= 5);
    must(hub.open).terminate();
    await waitFor(() => hub.arrivals.length === 2 && hub.types("r1").includes("turn.ended"));
    hub.ack = true;
    await hub.command("c2", { type: "run.stop", run_id: "r1" });
    await waitFor(() => hub.types("r1").includes("session.ended"));

    const seqs = hub.events("r1").map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i));
    for (const arrival of hub.arrivals) {
      const own = arrival.filter((seq) => seq >= 0);
      expect(own).toEqual([...own].sort((a, b) => a - b));
    }
    // Without acks the second connection starts by resending everything from seq 0.
    expect(hub.arrivals[1]?.[0]).toBe(0);
  });

  it("resends unacked events after a runner restart, keeping their seq", async () => {
    hub.ack = false;
    const { runner } = makeRunner({ messages: loadFixture(FIXTURES.subagent) });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    await runner.stop();
    runners.splice(runners.indexOf(runner), 1);
    const before = hub.events("r1").length;
    hub.stored.clear();

    makeRunner({ messages: [] });
    await waitFor(() => hub.events("r1").length >= before);
    const events = hub.events("r1");
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    expect(events.at(-1)?.event).toMatchObject({ type: "session.ended", outcome: "stopped", reason: "runner shut down" });
  });

  it("sends no event of a run whose event numbers it cannot read, refuses its commands and takes only its stop", async () => {
    mkdirSync(join(stateDir, "spool"));
    writeFileSync(join(stateDir, "spool", "r1.ack.json"), "");
    makeRunner({ messages: loadFixture(FIXTURES.toolUse) });
    expect(await hub.command("c1", startPrompt("r1"))).toMatchObject({ ok: false, error: expect.stringContaining("cannot read the event numbers of run r1") });
    expect((await hub.command("c2", { type: "run.stop", run_id: "r1" })).ok).toBe(true);
    expect((await hub.command("c3", startPrompt("r2"))).ok).toBe(true);
    await waitFor(() => hub.types("r2").includes("turn.ended"));
    expect(hub.events("r1")).toEqual([]);
    expect(hub.frames[0]).toMatchObject({ type: "hello", spools: [] });
    await waitFor(() => hub.frames.some((f) => f.type === "heartbeat"));
    expect(hub.frames.find((f) => f.type === "heartbeat")).toMatchObject({ unreadable: ["r1"] });
  });

  it("never runs a repeated command_id twice, also after a restart", async () => {
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.subagent) });
    const [first, second] = await Promise.all([hub.command("c1", startPrompt("r1")), hub.command("c1", startPrompt("r1"))]);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    expect(fake.started).toHaveLength(1);

    const failed = await hub.command("c2", startPrompt("r2", "nope"));
    expect(failed.ok).toBe(false);

    const again = makeRunner({ messages: loadFixture(FIXTURES.subagent) });
    await waitFor(() => hub.frames.filter((f) => f.type === "hello").length === 2);
    expect(await hub.command("c1", startPrompt("r1"))).toEqual(first);
    expect(await hub.command("c2", startPrompt("r2", "nope"))).toEqual(failed);
    expect(again.fake.started).toHaveLength(0);
  });

  it("gives a message to the session once when its command comes again with the same id", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.toolUse) });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    const send: Command = { type: "session.send", run_id: "r1", session_id: sessionOf(hub.events("r1")), text: "Why did you stop?" };
    expect(await hub.command("c2", send)).toMatchObject({ ok: true });
    expect(await hub.command("c2", send)).toMatchObject({ ok: true });
    await hub.command("c3", { ...send, text: "And now?" });
    const said = () => hub.events("r1").flatMap(({ event }) => (event.type === "message.user" ? [event.text] : []));
    await waitFor(() => said().includes("And now?"));
    expect(said().filter((text) => text === "Why did you stop?")).toHaveLength(1);
  });

  it("rejects an unknown repo, a ticket run without a workspace root and a run over capacity", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.subagent) }, { capacity: 1 });
    const unknown = await hub.command("c1", startPrompt("r1", "nope"));
    expect(unknown).toMatchObject({ ok: false, error: expect.stringContaining('unknown repo "nope"') });

    const ticket = await hub.command("c2", {
      type: "run.start",
      kind: "ticket",
      run_id: "r2",
      repo: "solar",
      ticket: { repo: "acmeco/solar", number: 1 },
      limits: {},
    });
    expect(ticket).toMatchObject({ ok: false, error: expect.stringContaining("has no workspace root") });
    const whole = await hub.command("c2w", { type: "run.start", kind: "ticket", run_id: "r2w", repo: "work", workspace: "work", ticket: { key: "PROJ-1" }, limits: {} });
    expect(whole).toMatchObject({ ok: false, error: expect.stringContaining("has no workspace with a valid name") });
    const deliver = await hub.command("c2d", { type: "workspace.deliver", run_id: "r2w", commit_title: "t", pr_title: "t", repos: [{ repo: "api", tree: "abc", pr_body: "" }] });
    expect(deliver).toMatchObject({ ok: false, error: "run r2w has no ticket workspace on machine test-machine" });

    workspaces.gate = new Promise<void>(() => {});
    expect((await hub.command("c3", startPrompt("r3"))).ok).toBe(true);
    const full = await hub.command("c4", startPrompt("r4"));
    expect(full).toMatchObject({ ok: false, error: "machine test-machine is at capacity (1)", code: AT_CAPACITY });
  });

  it("counts only runs at work against capacity, and never refuses a new turn of a waiting run", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.toolUse), delayMs: 20 }, { capacity: 1 });
    expect((await hub.command("c1", startPrompt("r1"))).ok).toBe(true);
    await waitFor(() => hub.types("r1").includes("turn.ended"));

    // r1 waits for the human (to_evaluate on the server): its idle session holds no slot.
    expect(await hub.command("c2", startPrompt("r2"))).toEqual({ type: "command.result", command_id: "c2", ok: true });
    const full = await hub.command("c3", startPrompt("r3"));
    expect(full).toEqual({ type: "command.result", command_id: "c3", ok: false, error: "machine test-machine is at capacity (1)", code: AT_CAPACITY });

    // The human sends r1 back to work while r2 holds the only slot: the machine runs over its capacity for a while.
    const r1Session = sessionOf(hub.events("r1"));
    expect((await hub.command("c4", { type: "session.send", run_id: "r1", session_id: r1Session, text: "how many?" })).ok).toBe(true);
    await waitFor(() => hub.types("r1").filter((t) => t === "turn.ended").length === 2 && hub.types("r2").includes("turn.ended"));

    // The refusal was not kept: the same command id starts the run once a slot is free.
    expect(await hub.command("c3", startPrompt("r3"))).toEqual({ type: "command.result", command_id: "c3", ok: true });
    await waitFor(() => hub.types("r3").includes("session.started"));
  });

  it("streams a policy denial with the session id", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.denied) });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    const events = hub.events("r1");
    const denied = events.find((e) => e.event.type === "policy.denied");
    expect(denied).toMatchObject({ agent_id: null, session_id: sessionOf(events), event: { name: "Bash" } });
    expect(hub.types("r1").slice(3, 6)).toEqual(["tool.started", "policy.denied", "tool.finished"]);
  });

  it("does not report the next failed turn as interrupted after an interrupt while idle", async () => {
    const [firstTurn] = splitTurns(loadFixture(FIXTURES.toolUse));
    const sessionId = must(firstTurn)[0]?.session_id;
    const failed: DriverMessage = { type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId, modelUsage: {} };
    const { fake } = makeRunner({ messages: [...must(firstTurn), failed] });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    const id = sessionOf(hub.events("r1"));
    expect((await hub.command("c2", { type: "session.interrupt", run_id: "r1", session_id: id })).ok).toBe(true);
    expect(fake.interrupts).toBe(1);
    await hub.command("c3", { type: "session.send", run_id: "r1", session_id: id, text: "again" });
    await waitFor(() => hub.types("r1").filter((t) => t === "turn.ended").length === 2);
    expect(hub.events("r1").filter((e) => e.event.type === "turn.ended").map((e) => (e.event as { outcome: string }).outcome)).toEqual([
      "success",
      "error",
    ]);
  });

  it("does not mark the next turn as interrupted when a queued send joined the running turn", async () => {
    const [firstTurn] = splitTurns(loadFixture(FIXTURES.toolUse));
    const sessionId = must(firstTurn)[0]?.session_id;
    const failed: DriverMessage = { type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId, modelUsage: {} };
    const { fake } = makeRunner({ messages: [...must(firstTurn), failed], delayMs: 10, foldQueued: true });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("tool.started"));
    const id = sessionOf(hub.events("r1"));
    await hub.command("c2", { type: "session.send", run_id: "r1", session_id: id, text: "also check the tests" });
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    expect((await hub.command("c3", { type: "session.interrupt", run_id: "r1", session_id: id })).ok).toBe(true);
    expect(fake.interrupts).toBe(1);
    await hub.command("c4", { type: "session.send", run_id: "r1", session_id: id, text: "again" });
    await waitFor(() => hub.types("r1").filter((t) => t === "turn.ended").length === 2);
    expect(hub.events("r1").filter((e) => e.event.type === "turn.ended").map((e) => (e.event as { outcome: string }).outcome)).toEqual([
      "success",
      "error",
    ]);
  });

  it("does not send a refusal at capacity again after a reconnect: the server sends run.start again", async () => {
    workspaces.gate = new Promise<void>(() => {});
    makeRunner({ messages: loadFixture(FIXTURES.toolUse) }, { capacity: 1 });
    expect((await hub.command("c1", startPrompt("r1"))).ok).toBe(true);
    const send = HubClient.prototype.send;
    let dropped = 0;
    const spy = vi.spyOn(HubClient.prototype, "send").mockImplementation(function (this: HubClient, frame) {
      if (frame.type === "command.result" && frame.code === AT_CAPACITY) {
        dropped++;
        return false;
      }
      return send.call(this, frame);
    });
    try {
      must(hub.open).send(JSON.stringify({ type: "command", command_id: "c2", command: startPrompt("r2") }));
      await waitFor(() => dropped === 1);
    } finally {
      spy.mockRestore();
    }
    must(hub.open).terminate();
    await waitFor(() => hub.frames.filter((f) => f.type === "hello").length === 2);
    const beats = hub.frames.length;
    await waitFor(() => hub.frames.slice(beats).some((f) => f.type === "heartbeat"));
    expect(hub.results.get("c2")).toBeUndefined();
  });

  it("sends a command result again after a reconnect when the link was down", async () => {
    let release = () => {};
    const slowInterrupt = (fake: SessionDriver): SessionDriver => ({
      start(options) {
        const session = fake.start(options);
        return { ...session, messages: session.messages, interrupt: () => new Promise<void>((resolve) => (release = resolve)) };
      },
    });
    makeRunner({ messages: loadFixture(FIXTURES.subagent), delayMs: 20 }, {}, slowInterrupt);
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("session.started"));
    const id = sessionOf(hub.events("r1"));
    must(hub.open).send(JSON.stringify({ type: "command", command_id: "c2", command: { type: "session.interrupt", run_id: "r1", session_id: id } }));
    await new Promise((resolve) => setTimeout(resolve, 20));

    hub.welcome = false;
    must(hub.open).terminate();
    await waitFor(() => hub.frames.filter((f) => f.type === "hello").length === 2);
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hub.results.get("c2")).toBeUndefined();

    hub.welcome = true;
    must(hub.open).terminate();
    await waitFor(() => hub.results.get("c2") !== undefined);
    expect(hub.results.get("c2")).toEqual([{ type: "command.result", command_id: "c2", ok: true }]);
    expect(hub.results.get("c1")).toHaveLength(1);
  });

  it("ends the session with an error when the driver fails for good", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.subagent), failWith: "claude exited with code 1" });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("session.ended"));
    expect(hub.events("r1").at(-1)?.event).toEqual({ type: "session.ended", outcome: "error", reason: "claude exited with code 1" });
  });

  it("warns before workspace.prepared when the base could not be fetched", async () => {
    workspaces.fetched = false;
    makeRunner({ messages: loadFixture(FIXTURES.toolUse) });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("turn.ended"));
    const events = hub.events("r1");
    expect(events.slice(0, 3).map((e) => e.event.type)).toEqual(["log", "workspace.prepared", "session.started"]);
    expect(events[0]).toMatchObject({
      session_id: null,
      event: { level: "warn", message: expect.stringContaining("could not fetch origin/main of solar (git fetch: could not resolve host)") },
    });
    expect(events[1]?.event).toMatchObject({ fetched: false });
  });

  it("ends the run with session.ended error when the workspace cannot be prepared, and starts no session", async () => {
    workspaces.failWith = "/w/solar has no \"origin\" remote";
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.toolUse) });
    expect((await hub.command("c1", startPrompt("r1"))).ok).toBe(true);
    await waitFor(() => hub.types("r1").includes("session.ended"));
    expect(hub.events("r1").map((e) => [e.session_id, e.event])).toEqual([
      [null, { type: "session.ended", outcome: "error", reason: 'the run workspace could not be prepared: /w/solar has no "origin" remote' }],
    ]);
    expect(fake.started).toHaveLength(0);
    expect((await hub.command("c2", startPrompt("r1"))).ok).toBe(false);
  });

  it("refuses a run id that is not safe for a path", async () => {
    makeRunner({ messages: [] });
    expect(await hub.command("c1", startPrompt("../x"))).toMatchObject({ ok: false, error: expect.stringContaining("not safe for a path") });
  });

  it("keeps the workspace of a run that ended without run.stop", async () => {
    const { runner } = makeRunner({ messages: loadFixture(FIXTURES.subagent), failWith: "claude exited with code 1" });
    await hub.command("c1", startPrompt("r1"));
    await waitFor(() => hub.types("r1").includes("session.ended"));
    expect(workspaces.touched).toEqual(["r1"]);
    await hub.command("c2", { type: "run.stop", run_id: "r1" });
    await runner.stop();
    expect(workspaces.removed).toEqual([]);
  });

  it("answers run.start before the clone, reports the run as active meanwhile, and honours a stop", async () => {
    workspaces.gate = new Promise<void>(() => {});
    const { fake } = makeRunner({ messages: loadFixture(FIXTURES.toolUse) }, { capacity: 1 });
    expect((await hub.command("c1", startPrompt("r1"))).ok).toBe(true);
    const beats = hub.frames.length;
    await waitFor(() => hub.frames.slice(beats).some((f) => f.type === "heartbeat" && f.active_runs.includes("r1")));
    expect(await hub.command("c2", startPrompt("r2"))).toMatchObject({ ok: false, error: expect.stringContaining("capacity") });
    expect((await hub.command("c3", { type: "run.stop", run_id: "r1" })).ok).toBe(true);
    await waitFor(() => hub.types("r1").includes("session.ended"));
    expect(hub.events("r1").map((e) => e.event)).toEqual([
      { type: "session.ended", outcome: "stopped", reason: "stopped while its workspace was prepared" },
    ]);
    await waitFor(() => workspaces.removed.includes("r1"));
    expect(fake.started).toHaveLength(0);
    expect(hub.types("r1")).toEqual(["session.ended"]);
  });

  it("waits in stop for a prompt run that is being prepared", async () => {
    workspaces.gate = new Promise<void>(() => {});
    workspaces.removeMs = 300;
    const { runner } = makeRunner({ messages: [] });
    expect((await hub.command("c1", startPrompt("r1"))).ok).toBe(true);
    await runner.stop();
    expect(workspaces.removed).toEqual(["r1"]);
  });

  it("refuses a run.start of a run it already has, under another command id, with the shared text", async () => {
    makeRunner({ messages: loadFixture(FIXTURES.toolUse) }, { capacity: 2 });
    expect((await hub.command("c1", startPrompt("r1"))).ok).toBe(true);
    const again = await hub.command("c2", startPrompt("r1"));
    expect(again).toMatchObject({ ok: false, error: runExistsError("r1") });
    expect(again.error).toContain(RUN_EXISTS_ERROR);
  });

  it("sweeps old workspaces at start", async () => {
    makeRunner({ messages: [] });
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    expect(workspaces.swept).toEqual([new Set()]);
  });
});

describe("runner with real git workspaces", () => {
  it("prepares a clone, runs the session in it, and removes it after run.stop", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "brt-runner-git-")));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      }).trim();
    const seed = join(root, "seed");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "README.md"), "hi\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "first");
    git(root, "clone", "-q", "--bare", seed, join(root, "up.git"));
    git(root, "clone", "-q", join(root, "up.git"), join(root, "solar"));
    const hub = new FakeHub();
    const fake = createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) });
    const stateDir = join(root, "state");
    const runner = createRunner({
      config: {
        server_url: hub.url,
        token: TOKEN,
        machine_id: "m1",
        hostname: "h",
        labels: [],
        state_dir: stateDir,
        capacity: 1,
        workspace_ttl_days: 7,
        fetch_timeout_ms: 5000,
      },
      repos: new Map([["solar", join(root, "solar")]]),
      driver: fake,
      log: () => {},
    });
    try {
      runner.start();
      expect((await hub.command("c1", startPrompt("r1"))).ok).toBe(true);
      await waitFor(() => hub.types("r1").includes("turn.ended"));
      const workspace = join(stateDir, "runs", "r1", "solar");
      expect(hub.events("r1")[0]?.event).toEqual({
        type: "workspace.prepared",
        path: workspace,
        repo: "solar",
        base_ref: "origin/main",
        base_sha: git(seed, "rev-parse", "HEAD"),
        fetched: true,
        agent_context: { items: [] },
      });
      expect(fake.started[0]?.cwd).toBe(workspace);
      expect(existsSync(join(workspace, "README.md"))).toBe(true);
      await hub.command("c2", { type: "run.stop", run_id: "r1" });
      await waitFor(() => !existsSync(join(stateDir, "runs", "r1")));
    } finally {
      await runner.stop();
      await hub.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
