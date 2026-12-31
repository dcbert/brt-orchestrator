import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Event, RunnerFrame, type Command } from "@brt/protocol";
import { createFakeDriver, FIXTURES, loadFixture } from "@brt/testkit";
import { hookSecretPath } from "./hook-listener.ts";
import { MAX_TOOL_OUTPUT } from "./mapping.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { sessionOptions } from "./sdk-driver.ts";
import { MAX_TERMINAL_SESSIONS, TERMINAL_IDLE_MS, TerminalSessions, hookToolOutput, type TerminalFrame } from "./terminal.ts";
import { FakeHub, TOKEN, must, postHook, waitFor } from "../testing/test-support.ts";

interface Emitted {
  run_id: string;
  session_id: string;
  agent_id: string | null;
  event: Event;
}

// Payloads built from the documented hook input fields (https://code.claude.com/docs/en/hooks).
const base = (session: string, cwd: string) => ({ session_id: session, transcript_path: `/x/.claude/projects/p/${session}.jsonl`, cwd, permission_mode: "default" });
const hooks = (session: string, cwd: string) => ({
  sessionStart: { ...base(session, cwd), hook_event_name: "SessionStart", source: "startup", model: "claude-opus-5" },
  prompt: { ...base(session, cwd), hook_event_name: "UserPromptSubmit", prompt: "list the files" },
  pre: { ...base(session, cwd), hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls", description: "List" }, tool_use_id: "toolu_1" },
  post: {
    ...base(session, cwd),
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    tool_response: { stdout: "a.txt\nb.txt", stderr: "", interrupted: false },
    tool_use_id: "toolu_1",
    duration_ms: 12,
  },
  failure: { ...base(session, cwd), hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "false" }, tool_use_id: "toolu_2", error: "Exit code 1", is_interrupt: false },
  subStart: { ...base(session, cwd), hook_event_name: "SubagentStart", agent_id: "agent-abc", agent_type: "Explore" },
  subPre: { ...base(session, cwd), hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "a.txt" }, tool_use_id: "toolu_3", agent_id: "agent-abc", agent_type: "Explore" },
  subStop: {
    ...base(session, cwd),
    hook_event_name: "SubagentStop",
    stop_hook_active: false,
    agent_id: "agent-abc",
    agent_type: "Explore",
    agent_transcript_path: "/x/sub.jsonl",
    last_assistant_message: "Found 2 files",
  },
  stop: { ...base(session, cwd), hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "There are two files.", background_tasks: [], session_crons: [] },
  end: { session_id: session, transcript_path: "/x", cwd, hook_event_name: "SessionEnd", reason: "prompt_input_exit" },
});

describe("terminal sessions", () => {
  let root: string;
  let repo: string;
  let runs: string;
  let emitted: Emitted[];
  let frames: TerminalFrame[];
  let now: number;

  const make = (over: { hook_all?: boolean; file?: string | null } = {}) =>
    new TerminalSessions({
      repos: new Map([["solar", repo]]),
      own_roots: [runs],
      hook_all: over.hook_all ?? false,
      file: over.file ?? null,
      emit: (run_id, session_id, agent_id, event) => emitted.push({ run_id, session_id, agent_id, event }),
      announce: (frame) => frames.push(frame),
      log: () => {},
      now: () => now,
    });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-terminal-")));
    repo = join(root, "work", "solar");
    runs = join(root, "state", "runs");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(runs, "r1", "solar"), { recursive: true });
    mkdirSync(join(root, "private"), { recursive: true });
    emitted = [];
    frames = [];
    now = Date.parse("2026-12-13T10:00:00.000Z");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("maps every hook to the protocol event, with the frame first", () => {
    const t = make();
    const h = hooks("s1", join(repo, "src"));
    for (const payload of [h.sessionStart, h.prompt, h.pre, h.post, h.failure, h.subStart, h.subPre, h.subStop, h.stop, h.end]) t.handle({ payload, brt_run_id: "" });
    expect(frames).toEqual([{ type: "terminal.session", run_id: "term-s1", session_id: "s1", cwd: join(repo, "src"), repo: "solar", started_at: "2026-12-13T10:00:00.000Z" }]);
    for (const frame of frames) expect(RunnerFrame.safeParse(frame).success).toBe(true);
    for (const e of emitted) expect(Event.safeParse(e.event).success, e.event.type).toBe(true);
    expect(emitted.every((e) => e.run_id === "term-s1" && e.session_id === "s1")).toBe(true);
    expect(emitted.map((e) => [e.agent_id, e.event])).toEqual([
      [null, { type: "session.started", model: "claude-opus-5", cwd: join(repo, "src"), permission_mode: "default" }],
      [null, { type: "message.user", text: "list the files", source: "human" }],
      [null, { type: "tool.started", tool_use_id: "toolu_1", name: "Bash", input: { command: "ls", description: "List" } }],
      [null, { type: "tool.finished", tool_use_id: "toolu_1", is_error: false, output: "a.txt\nb.txt", truncated: false }],
      [null, { type: "tool.finished", tool_use_id: "toolu_2", is_error: true, output: "Exit code 1", truncated: false }],
      ["agent-abc", { type: "agent.started", agent_type: "Explore", parent_agent_id: null }],
      ["agent-abc", { type: "tool.started", tool_use_id: "toolu_3", name: "Read", input: { file_path: "a.txt" } }],
      ["agent-abc", { type: "agent.ended", outcome: "completed", last_message: "Found 2 files" }],
      [null, { type: "message.assistant", text: "There are two files." }],
      [null, { type: "turn.ended", outcome: "success", summary: "There are two files." }],
      [null, { type: "session.ended", outcome: "closed", reason: "prompt_input_exit" }],
    ]);
    expect(t.runIds()).toEqual([]);
    expect(t.endedFrames().map((f) => f.run_id)).toEqual(["term-s1"]);
  });

  it("cuts tool output like SDK sessions and shows structured results as JSON", () => {
    expect(hookToolOutput("x".repeat(MAX_TOOL_OUTPUT + 5))).toEqual({ output: "x".repeat(MAX_TOOL_OUTPUT), truncated: true });
    expect(hookToolOutput({ filePath: "/a", type: "create" })).toEqual({ output: '{"filePath":"/a","type":"create"}', truncated: false });
    expect(hookToolOutput({ stdout: "out", stderr: "err" })).toEqual({ output: "out\nerr", truncated: false });
  });

  it("starts an unknown session from any hook, with the model unknown", () => {
    const t = make();
    t.handle({ payload: hooks("s2", repo).pre, brt_run_id: "" });
    expect(frames).toHaveLength(1);
    expect(emitted.map((e) => e.event.type)).toEqual(["session.started", "tool.started"]);
    expect(emitted[0]?.event).toMatchObject({ model: "unknown", permission_mode: "default" });
    t.handle({ payload: hooks("s2", repo).end, brt_run_id: "" });
    t.handle({ payload: hooks("s3", repo).end, brt_run_id: "" });
    expect(frames).toHaveLength(1);
  });

  it("starts a new run for each part of a session that goes on after its end", () => {
    const t = make();
    const h = hooks("res", repo);
    t.handle({ payload: h.prompt, brt_run_id: "" });
    t.handle({ payload: h.end, brt_run_id: "" });
    t.handle({ payload: h.prompt, brt_run_id: "" });
    t.handle({ payload: h.end, brt_run_id: "" });
    t.handle({ payload: h.pre, brt_run_id: "" });
    expect(frames.map((f) => [f.run_id, f.continues])).toEqual([
      ["term-res", undefined],
      ["term-res-1", "term-res"],
      ["term-res-2", "term-res-1"],
    ]);
    for (const frame of frames) expect(RunnerFrame.safeParse(frame).success).toBe(true);
    expect(emitted.map((e) => [e.run_id, e.session_id, e.event.type])).toEqual([
      ["term-res", "res", "session.started"],
      ["term-res", "res", "message.user"],
      ["term-res", "res", "session.ended"],
      ["term-res-1", "res", "session.started"],
      ["term-res-1", "res", "message.user"],
      ["term-res-1", "res", "session.ended"],
      ["term-res-2", "res", "session.started"],
      ["term-res-2", "res", "tool.started"],
    ]);
    expect(t.runIds()).toEqual(["term-res-2"]);
  });

  it("goes on in the same run after the idle sweep forgot the session", () => {
    const t = make();
    t.handle({ payload: hooks("idle", repo).prompt, brt_run_id: "" });
    now += TERMINAL_IDLE_MS + 1;
    t.sweep();
    expect(t.runIds()).toEqual([]);
    t.handle({ payload: hooks("idle", repo).prompt, brt_run_id: "" });
    expect(frames.map((f) => f.run_id)).toEqual(["term-idle", "term-idle"]);
    expect(frames[1]?.continues).toBeUndefined();
  });

  it("stops sending a refused session until it ends, then starts the next part", () => {
    const t = make();
    const h = hooks("lim", repo);
    t.handle({ payload: h.prompt, brt_run_id: "" });
    t.refused({ type: "terminal.refused", run_id: "term-lim", cause: "limit", reason: "too many" });
    expect(t.runIds()).toEqual([]);
    expect(t.frames()).toEqual([]);
    const count = emitted.length;
    t.handle({ payload: h.pre, brt_run_id: "" });
    t.handle({ payload: h.end, brt_run_id: "" });
    expect(emitted).toHaveLength(count);
    t.handle({ payload: h.prompt, brt_run_id: "" });
    expect(frames.map((f) => f.run_id)).toEqual(["term-lim", "term-lim-1"]);

    t.refused({ type: "terminal.refused", run_id: "term-lim-1", cause: "ended", reason: "the session of the run has ended" });
    t.handle({ payload: h.prompt, brt_run_id: "" });
    expect(frames.map((f) => f.run_id)).toEqual(["term-lim", "term-lim-1", "term-lim-2"]);
    expect(t.runIds()).toEqual(["term-lim-2"]);
  });

  it("ignores the runner's own sessions, by header and by folder", () => {
    const t = make({ hook_all: true });
    t.handle({ payload: hooks("own1", repo).prompt, brt_run_id: "run-1" });
    t.handle({ payload: hooks("own2", join(runs, "r1", "solar")).prompt, brt_run_id: "" });
    expect(frames).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it("ignores folders outside the repos unless BRT_HOOK_ALL, and then sends the folder name only", () => {
    make().handle({ payload: hooks("p1", join(root, "private")).prompt, brt_run_id: "" });
    expect(frames).toEqual([]);
    make({ hook_all: true }).handle({ payload: hooks("p1", join(root, "private")).prompt, brt_run_id: "" });
    expect(frames).toMatchObject([{ run_id: "term-p1", cwd: "private" }]);
    expect(frames[0]?.repo).toBeUndefined();
    expect(emitted[0]?.event).toMatchObject({ type: "session.started", cwd: "private" });
  });

  it("refuses session ids that are not safe", () => {
    const t = make();
    t.handle({ payload: { ...hooks("x", repo).prompt, session_id: "../../etc" }, brt_run_id: "" });
    t.handle({ payload: { ...hooks("x", repo).prompt, session_id: 5 }, brt_run_id: "" });
    expect(frames).toEqual([]);
  });

  it("watches at most 20 sessions and forgets those idle for 12 hours", () => {
    const t = make();
    for (let i = 0; i < MAX_TERMINAL_SESSIONS + 3; i++) t.handle({ payload: hooks(`s${i}`, repo).prompt, brt_run_id: "" });
    expect(t.runIds()).toHaveLength(MAX_TERMINAL_SESSIONS);
    expect(t.runIds()).not.toContain(`term-s${MAX_TERMINAL_SESSIONS}`);
    now += TERMINAL_IDLE_MS / 2;
    t.handle({ payload: hooks("s0", repo).stop, brt_run_id: "" });
    now += TERMINAL_IDLE_MS / 2 + 1;
    t.sweep();
    expect(t.runIds()).toEqual(["term-s0"]);
    t.handle({ payload: hooks("new", repo).prompt, brt_run_id: "" });
    expect(t.runIds()).toEqual(["term-s0", "term-new"]);
  });

  it("keeps open sessions in a file so a restart sends their frames again", () => {
    const file = join(root, "state", "terminal.json");
    const t = make({ file });
    t.handle({ payload: hooks("a", repo).prompt, brt_run_id: "" });
    t.handle({ payload: hooks("b", repo).prompt, brt_run_id: "" });
    t.handle({ payload: hooks("b", repo).end, brt_run_id: "" });
    expect(JSON.parse(readFileSync(file, "utf8")).open).toHaveLength(1);
    const again = make({ file });
    expect(again.frames().map((f) => f.run_id)).toEqual(["term-a"]);
    emitted = [];
    again.handle({ payload: hooks("a", repo).stop, brt_run_id: "" });
    expect(emitted.map((e) => e.event.type)).toEqual(["message.assistant", "turn.ended"]);
    again.handle({ payload: hooks("b", repo).prompt, brt_run_id: "" });
    expect(frames.at(-1)).toMatchObject({ run_id: "term-b-1", continues: "term-b" });
  });

  it("still loads the file of open sessions written as a plain list", () => {
    const file = join(root, "state", "terminal.json");
    const frame = { type: "terminal.session", run_id: "term-old", session_id: "old", cwd: repo, started_at: "2026-12-13T09:00:00.000Z" };
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(file, JSON.stringify([{ frame, last_seen: now }]));
    const t = make({ file });
    expect(t.frames()).toEqual([frame]);
    t.handle({ payload: hooks("old", repo).end, brt_run_id: "" });
    t.handle({ payload: hooks("old", repo).prompt, brt_run_id: "" });
    expect(frames.at(-1)).toMatchObject({ run_id: "term-old-1", continues: "term-old" });
  });
});

describe("terminal sessions through the runner", () => {
  let hub: FakeHub;
  let stateDir: string;
  let repo: string;
  const runners: Runner[] = [];

  beforeEach(() => {
    hub = new FakeHub();
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), "brt-term-runner-")));
    repo = join(stateDir, "work", "solar");
    mkdirSync(repo, { recursive: true });
  });
  afterEach(async () => {
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const start = async (over: { sandbox?: boolean; dedicated?: boolean; socket?: boolean; hook_all?: boolean; log?: (level: "info" | "warn" | "error", message: string) => void } = {}) => {
    const fake = createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) });
    const runner = createRunner({
      config: {
        server_url: hub.url,
        token: TOKEN,
        machine_id: "m1",
        hostname: "h",
        labels: [],
        state_dir: join(stateDir, "state"),
        capacity: 2,
        workspace_ttl_days: 7,
        fetch_timeout_ms: 1000,
        hook_port: 0,
        hook_socket: over.socket ?? false,
        hook_all: over.hook_all === true,
        dedicated_user: over.dedicated ?? false,
      },
      repos: new Map([["solar", repo]]),
      driver: fake,
      workspaces: {
        runs_dir: join(stateDir, "state", "runs"),
        prepare: async (runId) => {
          const path = join(stateDir, "state", "runs", runId, "solar");
          return { path, run_dir: join(stateDir, "state", "runs", runId), repo: "solar", base_ref: "origin/main", base_sha: "0".repeat(40), default_branch: "main", fetched: true, kit_files: [] };
        },
        prepareRun: () => Promise.reject(new Error("no workspace runs here")),
        checkout: () => Promise.reject(new Error("no reverts here")),
        remove: () => true,
        removeAsync: async () => false,
        touch: () => {},
        sweep: () => [],
      },
      sandbox: over.sandbox
        ? { context: { home: "/h", state_dir: stateDir, env_file: null }, gates: { bin: "bwrap", args: () => [], check: () => [] }, sessions: false, gate_network: true, notes: [] }
        : null,
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: over.log ?? (() => {}),
    });
    runners.push(runner);
    runner.start();
    const port = must(await runner.hookPort());
    const secret = readFileSync(hookSecretPath(join(stateDir, "state")), "utf8").trim();
    const send = (payload: object, runId = "") =>
      postHook(port, { body: JSON.stringify(payload), headers: { "x-brt-hook-secret": secret, "x-brt-run-id": runId } });
    return { runner, fake, port, send };
  };

  it("sends the frame, then the events through the spool with seq and acks", async () => {
    const { send } = await start();
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    const h = hooks("t1", repo);
    for (const payload of [h.prompt, h.pre, h.post, h.stop]) expect((await send(payload)).status).toBe(200);
    await waitFor(() => hub.types("term-t1").includes("turn.ended"));
    const frameAt = hub.frames.findIndex((f) => f.type === "terminal.session");
    const firstEvents = hub.frames.findIndex((f) => f.type === "events" && f.events.some((e) => e.run_id === "term-t1"));
    expect(frameAt).toBeGreaterThan(-1);
    expect(frameAt).toBeLessThan(firstEvents);
    expect(hub.types("term-t1")).toEqual(["session.started", "message.user", "tool.started", "tool.finished", "message.assistant", "turn.ended"]);
    expect(hub.events("term-t1").map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(hub.events("term-t1").every((e) => e.origin === "runner" && e.session_id === "t1" && e.machine_id === "m1" && e.run_kind === "terminal")).toBe(true);
    await waitFor(() => hub.frames.some((f) => f.type === "heartbeat" && f.active_runs.includes("term-t1")));
  });

  it("takes the hooks from its socket in the state folder too, and removes the socket when it stops", async () => {
    const { runner } = await start({ socket: true });
    const socket = must(await runner.hookSocket());
    expect(socket).toBe(join(stateDir, "state", "hooks", "hook.sock"));
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    const h = hooks("sock", repo);
    for (const payload of [h.sessionStart, h.prompt, h.stop]) expect((await postHook(0, { socket, body: JSON.stringify(payload) })).status).toBe(200);
    expect((await postHook(0, { socket, body: JSON.stringify(hooks("own", repo).prompt), headers: { "x-brt-run-id": "run-1" } })).status).toBe(200);
    await waitFor(() => hub.types("term-sock").includes("turn.ended"));
    expect(hub.types("term-sock")).toEqual(["session.started", "message.user", "message.assistant", "turn.ended"]);
    expect(hub.events("term-sock")[0]?.event).toMatchObject({ model: "claude-opus-5" });
    expect(hub.types("term-own")).toEqual([]);
    await runner.stop();
    expect(existsSync(socket)).toBe(false);
  });

  it("stops holding a session that the server refused", async () => {
    const { send } = await start();
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    const h = hooks("ref", repo);
    await send(h.prompt);
    await waitFor(() => hub.types("term-ref").includes("message.user"));
    must(hub.open).send(JSON.stringify({ type: "terminal.refused", run_id: "term-ref", cause: "limit", reason: "too many" }));
    const at = hub.frames.length;
    await waitFor(() => hub.frames.slice(at).some((f) => f.type === "heartbeat" && !f.active_runs.includes("term-ref")));
    await send(h.pre);
    await send(h.end);
    await send(h.prompt);
    await waitFor(() => hub.types("term-ref-1").includes("message.user"));
    expect(hub.types("term-ref")).toEqual(["session.started", "message.user"]);
  });

  it("sends the frame again after a reconnect, then the events that were waiting", async () => {
    const { send } = await start();
    await waitFor(() => hub.open !== undefined && hub.frames.some((f) => f.type === "hello"));
    const h = hooks("t2", repo);
    await send(h.prompt);
    await waitFor(() => hub.types("term-t2").length === 2);
    hub.welcome = false;
    must(hub.open).terminate();
    await waitFor(() => hub.frames.filter((f) => f.type === "hello").length >= 2);
    await send(h.stop);
    await send(h.end);
    hub.welcome = true;
    must(hub.open).terminate();
    await waitFor(() => hub.types("term-t2").includes("session.ended"));
    const lastHello = hub.frames.map((f) => f.type).lastIndexOf("hello");
    const after = hub.frames.slice(lastHello);
    const frameAt = after.findIndex((f) => f.type === "terminal.session" && f.run_id === "term-t2");
    const eventsAt = after.findIndex((f) => f.type === "events" && f.events.some((e) => e.run_id === "term-t2"));
    expect(frameAt).toBeGreaterThan(-1);
    expect(frameAt).toBeLessThan(eventsAt);
    expect(hub.events("term-t2").map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it("refuses every command for a terminal run as read-only", async () => {
    await start();
    const commands: Command[] = [
      { type: "session.send", run_id: "term-t3", session_id: "t3", text: "hi" },
      { type: "session.interrupt", run_id: "term-t3", session_id: "t3" },
      { type: "run.stop", run_id: "term-t3" },
    ];
    for (const [i, command] of commands.entries()) {
      const result = await hub.command(`c${i}`, command);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/^read-only/);
    }
  });

  it("ignores hooks of the sessions it started itself", async () => {
    const { send, fake } = await start();
    expect(await hub.command("c1", { type: "run.start", kind: "prompt", run_id: "r1", repo: "solar", prompt: "hi", limits: {} })).toMatchObject({ ok: true });
    await waitFor(() => fake.started.length === 1);
    expect(fake.started[0]?.env?.BRT_RUN_ID).toBe("r1");
    await send(hooks("own", repo).prompt, "r1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hub.frames.some((f) => f.type === "terminal.session")).toBe(false);
  });

  it("reports the sandbox layers in the hello, and nothing when none is on", async () => {
    await start();
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    expect(hub.frames.find((f) => f.type === "hello")).not.toHaveProperty("sandbox");
    await runners.splice(0)[0]?.stop();
    hub.frames = [];
    await start({ sandbox: true, dedicated: true });
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ sandbox: { gates: true, sessions: false, dedicated_user: true } });
  });

  it("logs BRT_HOOK_ALL at start only when it is on", async () => {
    const logs: string[] = [];
    const log = (level: "info" | "warn" | "error", message: string) => logs.push(`${level} ${message}`);
    await start({ log });
    expect(logs.some((line) => line.includes("BRT_HOOK_ALL"))).toBe(false);
    await runners.splice(0)[0]?.stop();
    logs.length = 0;
    await start({ hook_all: true, log });
    expect(logs).toContain(
      "warn BRT_HOOK_ALL=1: watching terminal sessions outside the runner's repos too; only the folder name is sent, and prompts and tool output are redacted before they leave this runner",
    );
  });
});

describe("session sandbox options", () => {
  let s: string;
  beforeEach(() => {
    s = realpathSync(mkdtempSync(join(tmpdir(), "brt-session-sandbox-")));
  });
  afterEach(() => rmSync(s, { recursive: true, force: true }));

  it("turns on Claude Code's sandbox with writes in the run and no reads of credentials or other runs", () => {
    const run = join(s, "runs", "r1");
    const options = sessionOptions(
      { cwd: join(run, "repo"), limits: {}, prompt: "x", run_dir: run, workspace: { root: join(run, "repo"), protected: [] }, env: { BRT_OUT: join(run, "out", "session"), BRT_RUN_ID: "r1" } },
      () => {},
      { home: "/home/u", state_dir: s, env_file: "/home/u/.config/brt/runner.env", workspace_dirs: ["/srv/work", "/srv/work/solar"] },
    );
    expect(options.sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      filesystem: { allowWrite: [join(run, "out", "session")], allowRead: [run] },
    });
    expect(options.sandbox?.filesystem?.denyRead).toEqual(expect.arrayContaining(["/home/u/.ssh", "/home/u/.config/gh", "/home/u/.config/glab-cli", "/home/u/.config/twg", "/home/u/.claude", "/home/u/.claude.json", s, "/home/u/.config/brt/runner.env", "/srv/work", "/srv/work/solar"]));
    expect(options.sandbox?.filesystem?.denyWrite).toEqual([".git", ".claude", ".mcp.json", "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md"].map((name) => join(run, "repo", name)));
    expect(options.env?.BRT_RUN_ID).toBe("r1");
    expect(sessionOptions({ cwd: s, limits: {}, prompt: "x" }).sandbox).toBeUndefined();
  });
});
