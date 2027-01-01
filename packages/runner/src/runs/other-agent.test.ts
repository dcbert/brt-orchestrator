import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AGENT_NOT_READY, type Command, type MachineAgent } from "@brt/protocol";
import { AcpMapper } from "../agents/acp-mapper.ts";
import { fakeLaunch, steps } from "../testing/acp-test-support.ts";
import { gitT, must, waitFor } from "../testing/test-support.ts";
import { clonePath, hub, logs, makeRunner, ofType, repo, restartRunner, root, stateDir, stopRunner, ticketStart, useTicketFixture } from "../testing/ticket-test-support.ts";
import { Spool } from "../hub/spool.ts";
import type { RunnerOptions } from "./runner.ts";

const READY: MachineAgent = { name: "grok", version: "9.9", ready: true };
const typed = (over: Partial<Extract<Command, { kind: "ticket" }>> = {}): Command => {
  const command = ticketStart("r1", { task: { title: "Add ok.txt", text: "Please." }, agent: "grok", ...over });
  delete (command as { ticket?: unknown }).ticket;
  return command;
};
const session = (over: Partial<Extract<Command, { type: "session.start" }>> = {}): Command => ({ type: "session.start", run_id: "r1", stage: "implement", prompt: steps(["text", "hi"]), read_only: false, limits: {}, agent: "grok", ...over });

describe("a run with another agent", () => {
  useTicketFixture();

  const agents = (list: MachineAgent[] = [READY]) => {
    const fake = fakeLaunch(root);
    return { fake, options: { agents: { launch: fake.launch, list: () => list } } satisfies Partial<RunnerOptions> };
  };
  const sessionId = (): string => must(hub.events("r1").find((one) => one.event.type === "session.started")?.session_id);
  const ended = (count: number) => waitFor(() => ofType("r1", "turn.ended").length === count);

  it("does a typed task: a build that writes, a message, and a review that only reads", async () => {
    const { fake, options } = agents();
    const { fake: claude } = makeRunner(undefined, null, options);
    expect(await hub.command("c1", typed({ model: "fake-2" }))).toMatchObject({ ok: true });
    const clone = clonePath("r1");
    expect(await hub.command("c2", session({ memory: { tools: true }, prompt: steps(["write", join(clone, "ok.txt")], ["tool", { id: "t1" }], ["text", "built"]) }))).toMatchObject({ ok: true });
    await ended(1);
    expect(readFileSync(join(clone, "ok.txt"), "utf8")).toBe("from the agent\n");
    expect(ofType("r1", "session.started")[0]).toMatchObject({ agent: "grok", agent_version: "9.9", model: "fake-2", stage: "implement", read_only: false });
    expect(await hub.command("c3", { type: "session.send", run_id: "r1", session_id: sessionId(), text: steps(["text", "again"]), source: "orchestrator" })).toMatchObject({ ok: true });
    await ended(2);

    expect(await hub.command("c4", session({ stage: "review", read_only: true, prompt: steps(["text", "no blocker"]) }))).toMatchObject({ ok: true });
    await ended(3);
    expect(ofType("r1", "session.started")[1]).toMatchObject({ agent: "grok", stage: "review", read_only: true });
    expect(ofType("r1", "message.assistant").map((event) => event.text)).toEqual(["built", "again", "no blocker"]);

    expect(claude.started).toHaveLength(0);
    const [build, , review] = fake.launched.map((one) => one.options);
    expect(build).toMatchObject({ cwd: clone, workspace: { root: clone }, env: { BRT_RUN_ID: "r1" } });
    for (const key of ["memory", "shell_home", "allowed_commands", "general_shell", "bash_timeout_ms"]) expect(build).not.toHaveProperty(key);
    expect(build?.prompt).toContain("The gate commands are: ");
    expect(build?.prompt).not.toContain("Bash");
    expect(review?.workspace).toBeUndefined();
    expect(review?.prompt).toContain("the clone is read-only");
  });

  it("keeps the agent over a restart of the runner", async () => {
    const first = makeRunner(undefined, null, agents().options);
    await hub.command("c1", typed());
    await hub.command("c2", session());
    await ended(1);
    await stopRunner(first.runner);
    expect(JSON.parse(readFileSync(join(stateDir, "runs", "r1", "brt-run.json"), "utf8"))).toMatchObject({ agent: "grok" });
    const { fake, options } = agents();
    await restartRunner(undefined, null, options);
    const again = session({ prompt: "full", resume: { session_id: sessionId(), prompt: steps(["text", "still Grok"]) } });
    delete (again as { agent?: unknown }).agent;
    expect(await hub.command("c3", again)).toMatchObject({ ok: true });
    await ended(2);
    expect(fake.launched).toHaveLength(1);
    expect(ofType("r1", "message.assistant").at(-1)?.text).toBe("still Grok");
  });

  it("refuses what the agent or this worker cannot do", async () => {
    const list = [READY];
    const { fake, options } = agents(list);
    makeRunner(undefined, null, options);
    expect(await hub.command("c1", ticketStart("r1", { agent: "grok" }))).toEqual(expect.objectContaining({ ok: false, error: "Grok Build can only do typed tasks for now" }));
    expect(await hub.command("c2", { type: "run.start", kind: "prompt", run_id: "r1", repo: "solar", prompt: "x", limits: {}, agent: "grok" })).toMatchObject({ ok: false, error: "Grok Build can only do typed tasks for now" });
    expect(await hub.command("c3", typed({ agent: "claude" }))).toMatchObject({ ok: true });
    expect(await hub.command("c4", session())).toMatchObject({ ok: false, error: "run r1 was started with Claude Code, so it gets no session of Grok Build" });
    list[0] = { name: "grok", ready: false, problem: "it has no login" };
    expect(await hub.command("c5", typed({ run_id: "r2" }))).toMatchObject({ ok: false, error: "machine m1 cannot run Grok Build: it has no login" });
    expect(fake.launched).toHaveLength(0);
  });

  it("refuses a start with a code of its own while the agent is not ready, says so in a new hello at once, and takes the same command later", async () => {
    const list = [READY];
    makeRunner(undefined, null, agents(list).options);
    await waitFor(() => hub.frames.some((frame) => frame.type === "hello"));
    const hellos = () => hub.frames.filter((frame) => frame.type === "hello");
    list[0] = { name: "grok", ready: false, problem: "it has no login" };
    expect(await hub.command("c1", typed())).toMatchObject({ ok: false, code: AGENT_NOT_READY });
    await waitFor(() => hellos().length === 2);
    expect(hellos()[1]?.agents).toContainEqual(list[0]);
    list[0] = READY;
    expect(await hub.command("c1", typed())).toMatchObject({ ok: true });
    expect(await hub.command("c2", ticketStart("r2", { agent: "grok" }))).not.toHaveProperty("code");
  });

  it("refuses it on a runner that has only Claude, and says in the hello what it has", async () => {
    const { runner } = makeRunner();
    expect(await hub.command("c1", typed())).toMatchObject({ ok: false, error: "machine m1 cannot run Grok Build: it has no Grok Build" });
    expect(hub.frames[0]).not.toHaveProperty("agents");
    await stopRunner(runner);
    const seen = hub.frames.length;
    await restartRunner(undefined, null, agents().options);
    const hello = must(hub.frames.slice(seen).find((frame) => frame.type === "hello"));
    expect(hello.agents).toEqual([expect.objectContaining({ name: "claude", ready: true }), READY]);
  });

  it("names the agent when its session ends by itself", async () => {
    const { options } = agents();
    makeRunner(undefined, null, options);
    await hub.command("c1", typed());
    await hub.command("c2", session({ prompt: steps(["exit", 4]) }));
    await waitFor(() => ofType("r1", "session.ended").length === 1);
    expect(ofType("r1", "session.ended")[0]).toMatchObject({ outcome: "error", reason: expect.stringContaining("Grok Build ended unexpectedly (exit code 4)") });
  });

  it.each(["AGENTS.md", "Agents.md", "AGENT.md"])("starts no review after the agent made an %s in the clone", async (name) => {
    makeRunner(undefined, null, agents().options);
    await hub.command("c1", typed());
    await hub.command("c2", session({ prompt: steps(["write", join(clonePath("r1"), name)]) }));
    await waitFor(() => ofType("r1", "session.ended").length === 1);
    expect(ofType("r1", "turn.ended")).toHaveLength(0);
    expect(await hub.command("c3", session({ stage: "review", read_only: true }))).toMatchObject({ ok: false, error: expect.stringContaining(name) });
  });

  it("leaves the instruction files alone that were there at the start, and keeps them read-only", async () => {
    writeFileSync(join(repo.source, "AGENT.md"), "rules\n");
    gitT(repo.source, "add", "-A");
    gitT(repo.source, "commit", "-q", "-m", "rules");
    gitT(repo.source, "push", "-q", "origin", "HEAD:main");
    const { fake, options } = agents();
    makeRunner(undefined, null, options);
    await hub.command("c1", typed());
    await hub.command("c2", session({ prompt: steps(["write", join(clonePath("r1"), ".cursorrules")], ["tool", { id: "t1" }]) }));
    await ended(1);
    expect(fake.launched[0]?.options.deny_write).toEqual([join(clonePath("r1"), "AGENT.md")]);
    expect(await hub.command("c3", session({ stage: "review", read_only: true }))).toMatchObject({ ok: true });
  });

  it("lets everything else go on while an agent sends many events at once", async () => {
    makeRunner(undefined, null, agents().options);
    await hub.command("c1", typed());
    // How many events are written before something else has its turn, with a disk that needs 4 ms for each.
    let most = 0;
    let written = 0;
    const real = Spool.prototype.append;
    const append = vi.spyOn(Spool.prototype, "append").mockImplementation(function (this: Spool, ...args) {
      for (const until = performance.now() + 4; performance.now() < until; );
      most = Math.max(most, ++written);
      return real.apply(this, args);
    });
    const beat = setInterval(() => (written = 0), 1);
    const line = JSON.stringify({ method: "session/update", params: { sessionId: "fake-session-1", update: { sessionUpdate: "tool_call", toolCallId: "t#", kind: "read", status: "completed" } } });
    const open = line.replace('"completed"', '"in_progress"').replace("t#", "o#");
    await hub.command("c2", session({ prompt: steps(["burst", { lines: 200, line }], ["burst", { lines: 100, line: open }]) }));
    await ended(1);
    clearInterval(beat);
    append.mockRestore();
    expect(ofType("r1", "tool.finished")).toHaveLength(300);
    expect(ofType("r1", "turn.ended")[0]).toMatchObject({ outcome: "success" });
    expect(most).toBeLessThan(20);
  });

  it("logs a note of the sandbox", async () => {
    const { fake, options } = agents();
    makeRunner(undefined, null, { agents: { ...options.agents, launch: async (...args) => ({ ...(await fake.launch(...args)), notes: ["a .grok folder is hidden"] }) } });
    await hub.command("c1", typed());
    await hub.command("c2", session());
    await ended(1);
    expect(logs("r1")).toContain("a .grok folder is hidden");
  });

  it("ends the runner in a short time while an agent still starts", async () => {
    const { options } = agents();
    const { runner } = makeRunner(undefined, null, { shutdown_session_ms: 50, agents: { ...options.agents, launch: () => new Promise(() => undefined) } });
    await hub.command("c1", typed());
    await hub.command("c2", session());
    const began = performance.now();
    await stopRunner(runner);
    expect(performance.now() - began).toBeLessThan(5_000);
  });

  it("refuses a session with the id of an earlier one of the run, and stops its agent", async () => {
    const { fake, options } = agents();
    makeRunner(undefined, null, options);
    await hub.command("c1", typed());
    await hub.command("c2", session());
    await ended(1);
    const taken = sessionId();
    const map = vi.spyOn(AcpMapper.prototype, "map").mockImplementationOnce(function (this: AcpMapper) {
      this.session_id = taken;
      return [{ agent_id: null, event: { type: "session.started", model: "m", cwd: "/", permission_mode: "x" } }];
    });
    await hub.command("c3", session({ stage: "review", read_only: true, prompt: steps(["wait"]) }));
    await waitFor(() => ofType("r1", "session.ended").length === 1 && fake.launched[1]?.stopped === true);
    map.mockRestore();
    const last = must(hub.events("r1").at(-1));
    expect(last).toMatchObject({ session_id: null, event: { type: "session.ended", outcome: "error", reason: "Grok Build gave its session the id of an earlier session of this run" } });
    expect(ofType("r1", "session.started")).toHaveLength(1);
  });

  it("stops the session when a command changed a guarded file", async () => {
    makeRunner(undefined, null, agents().options);
    await hub.command("c1", typed());
    await hub.command("c2", session({ prompt: steps(["write", join(clonePath("r1"), ".git", "hooks", "pre-commit")], ["tool", { id: "t1" }], ["wait"]) }));
    await waitFor(() => ofType("r1", "session.ended").length === 1);
    expect(ofType("r1", "session.ended")[0]?.reason).toContain("the workspace was changed by a command");
    expect(await hub.command("c3", session())).toMatchObject({ ok: false, error: expect.stringContaining("git or Grok Build") });
  });
});
