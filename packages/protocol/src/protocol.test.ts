import { describe, expect, it } from "vitest";
import {
  AT_CAPACITY,
  Command,
  CreateRunRequest,
  ServerFrame,
  TicketLookupRequest,
  Limits,
  MAX_INSTRUCTIONS_LENGTH,
  Event,
  EvidencePack,
  GatesFile,
  branchPrefix,
  ticketChangeType,
  Settings,
  SettingsUpdate,
  applySettingsUpdate,
  isStaleSettingsUpdate,
  SETTINGS_LIMITS,
  settingsUpdateError,
  isMaskedWebhookUrl,
  maskWebhookUrl,
  UpdateRunRequest,
  EventEnvelope,
  FINAL_RUN_STATES,
  Run,
  TicketRef,
  splitTicketKey,
  ticketLabel,
  PROTOCOL_VERSION,
  RunnerFrame,
  RunState,
  canChangePriority,
  costLimitRefusal,
  commentRetryRefusal,
  localCopyRefusal,
  LOCAL_COPY_START,
  remoteBranchRefusal,
  REMOTE_BRANCH_START,
  runBranchProblem,
  continuedBranchText,
  costLimitValueError,
  isFinalRunState,
  stoppedByCostLimit,
  runnerRefusal,
  stopRefusal,
  decodeRunnerFrame,
  preflightStatus,
  workHoldsSlot,
  PR_NOT_FOUND_ERROR,
  decodeServerFrame,
  EvaluateRequest,
  Machine,
  RepoTrees,
  sameRepoTrees,
  changeRequestWords,
  notifiedProject,
  notifiedRun,
  RunNotification,
  EVENT_WRITERS,
  ORCHESTRATOR_EVENT_TYPES,
  originMayWrite,
  runnerMayWrite,
  type EventType,
  SessionReport,
  RepoGates,
} from "./index.ts";

const samples: Record<EventType, unknown> = {
  "session.started": { type: "session.started", model: "claude-opus-5-5", cwd: "/w/solar", permission_mode: "dontAsk" },
  "session.ended": { type: "session.ended", outcome: "stopped" },
  "session.requested": { type: "session.requested", command_id: "r1:implement:2", stage: "implement", max_cost_usd: 4 },
  "turn.ended": {
    type: "turn.ended",
    outcome: "success",
    usage: { input_tokens: 10, output_tokens: 20, cost_usd_estimate: 0.01 },
    num_turns: 3,
  },
  "agent.started": { type: "agent.started", agent_type: "repo-scout", parent_agent_id: null, tool_use_id: "toolu_1" },
  "agent.ended": { type: "agent.ended", outcome: "completed", last_message: "done" },
  "message.user": { type: "message.user", text: "list the test files", source: "human" },
  "message.assistant": { type: "message.assistant", text: "There are 4 test files." },
  "tool.started": { type: "tool.started", tool_use_id: "toolu_2", name: "Bash", input: { command: "ls tests" } },
  "tool.finished": { type: "tool.finished", tool_use_id: "toolu_2", is_error: false, output: "a\nb" },
  "usage.updated": { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 2 } },
  "policy.denied": { type: "policy.denied", tool_use_id: "toolu_3", name: "Write", reason: "read-only session" },
  "workspace.prepared": {
    type: "workspace.prepared",
    path: "/var/brt/runs/r1/solar",
    repo: "solar",
    base_ref: "origin/main",
    base_sha: "0123abc",
    fetched: true,
  },
  "ticket.fetched": { type: "ticket.fetched", repo: "acmeco/solar", number: 12, title: "Fix the fan curve", body: "It is wrong." },
  "setup.finished": { type: "setup.finished", cmd: "npm ci", ok: true, exit_code: 0, duration_ms: 900, output_tail: "" },
  "gate.started": { type: "gate.started", gate_id: "tests", round: 0 },
  "gate.finished": {
    type: "gate.finished",
    gate_id: "tests",
    round: 1,
    required: true,
    status: "failed",
    exit_code: 1,
    duration_ms: 1200,
    output_tail: "1 failed",
    failing_tests: ["tests.test_fan::test_curve"],
    tests_total: 40,
  },
  "gates.finished": { type: "gates.finished", round: 1, configured: true },
  "diff.captured": {
    type: "diff.captured",
    round: 1,
    base_sha: "0123abc",
    files: [{ path: "src/fan.py", status: "modified", added: 3, removed: 1 }],
    patch: "diff --git a/src/fan.py b/src/fan.py",
    truncated: false,
  },
  "delivery.finished": { type: "delivery.finished", ok: false, branch: "fix/GH-12", failed_step: "push", error: "remote rejected" },
  "branch.pushed": { type: "branch.pushed", command_id: "r1:push:1", ok: true, repos: [{ tree: "4b825dc", ok: true, commit_sha: "a".repeat(40) }] },
  "branch.push_requested": { type: "branch.push_requested", command_id: "r1:push:1", round: 1, trees: [{ tree: "4b825dc" }] },
  "ticket.commented": { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/o/r/pull/7"] },
  "merge.finished": { type: "merge.finished", kind: "delivery", state: "waiting", repos: [{ repo: "acmeco/solar", commit_sha: "a".repeat(40), state: "waiting", code: "checks_pending", checks: { total: 1, passed: 0, pending: 1, failed: 0 } }] },
  "base.merged": { type: "base.merged", command_id: "r1:merge-base:1", ok: true, commit_sha: "a".repeat(40), from_base_sha: "b".repeat(40), base_sha: "c".repeat(40), merge_commit_sha: "d".repeat(40), tree: "e".repeat(40), base_commits: 2 },
  "base_merge.requested": {
    type: "base_merge.requested",
    command_id: "r1:merge-base:1",
    attempt: 1,
    repo: "acme/solar",
    branch: "feature/GH-1",
    commit_sha: "a".repeat(40),
    from_base_sha: "b".repeat(40),
    base_sha: "c".repeat(40),
    carry: { limits: { max_changed_lines: 10, max_files: 2, protected_paths: [] }, method: "merge", settings_line: 0 },
  },
  "stage.started": { type: "stage.started", stage: "gates", round: 1 },
  "stage.ended": { type: "stage.ended", stage: "gates", round: 1, outcome: "failed", reason: "1 new failing test" },
  "gates.verdict": {
    type: "gates.verdict",
    round: 1,
    passed: false,
    verdicts: [{ gate_id: "tests", required: true, verdict: "failed", new_failures: ["tests.test_fan::test_curve"] }],
  },
  "report.parsed": { type: "report.parsed", report: { summary: "Fixed the curve.", commit_subject: "fix the fan curve" } },
  "review.parsed": { type: "review.parsed", review: { findings: [{ severity: "minor", title: "Name is unclear" }] } },
  "evaluation.recorded": { type: "evaluation.recorded", decision: "approve" },
  "decision.answered": { type: "decision.answered", report: 1, entry: 0, decision: "Kept the old default", answer: "accept" },
  "run.state_changed": { type: "run.state_changed", state: "running" },
  "cost_limit.changed": { type: "cost_limit.changed", from: 5, to: 8, spent: 5.02 },
  "run.stop_requested": { type: "run.stop_requested" },
  "plan.requested": { type: "plan.requested", command_id: "r1:plan:2", number: 1, attempt: 2, problem: "the last message has no fenced json block" },
  "plan.proposed": { type: "plan.proposed", number: 1, hash: "a1", plan: { goal: "g", changes: [{ paths: ["src/a.ts"], what: "w" }], checks: [], not_doing: [], questions: [{ question: "q", suggestion: "s", why: "" }] } },
  "plan.decided": { type: "plan.decided", number: 1, hash: "a1", decision: "approve", answers: [{ question: "q", answer: "s", own: false }] },
  "memory.served": { type: "memory.served", stage: "review", round: 1, via: "prompt", node_ids: ["mem_aaaaaaaaaaaaaaaaaaaa"], chars: 143 },
  "constraints.fixed": { type: "constraints.fixed", constraints: [{ node_id: "mem_aaaaaaaaaaaaaaaaaaaa", repo: "solar", node_updated_at: "2026-12-24T10:00:00.000Z", check: { type: "protected_paths", mode: "warn", paths: ["docs/**"] } }] },
  "merge.requested": {
    type: "merge.requested",
    command_id: "r1:merge:1:1",
    kind: "delivery",
    attempt: 1,
    repos: [{ repo: "acme/solar", branch: "feature/GH-1", commit_sha: "a".repeat(40), base_sha: "b".repeat(40), method: "merge", require_protection: false, limits: { max_changed_lines: 400, max_files: 15, protected_paths: [] } }],
  },
  "revert.requested": {
    type: "revert.requested",
    command_id: "r1:revert:1",
    attempt: 1,
    actor: { login: "0123abcd", name: "Dana" },
    project: { forge: "github", host: "github.com", path: "acme/solar" },
    merge_commit: "c".repeat(40),
    delivered_commit: "d".repeat(40),
    branch: "chore/GH-1-revert-ccccccc",
    title: 'chore(GH-1): revert "feat(GH-1): add the flag"',
    settings_line: 3,
  },
  "revert.finished": { type: "revert.finished", command_id: "r1:revert:1", ok: true, branch: "chore/GH-1-revert-ccccccc", commit_sha: "a".repeat(40), base_sha: "b".repeat(40), tree: "d".repeat(40), pr_url: "https://github.com/acme/solar/pull/8" },
  "merge.queued": { type: "merge.queued", kind: "delivery", behind: "r0" },
  "revert.held": { type: "revert.held", command_id: "r1:revert:1", reason: "automatic delivery is stopped" },
  "delivery.decided": {
    type: "delivery.decided",
    mode: "person",
    shadow: true,
    version: 1,
    checks: [{ id: "setting", ok: false, reasons: [{ code: "level_not_set", level: "repo", name: "solar" }] }],
    runner: { online: true, can_merge: false },
    forge_protection: "unknown",
    round: 1,
    tree: "abc",
  },
  "delivery.reviewed": { type: "delivery.reviewed", actor: { login: "0123abcd", name: "Dana" }, note: "Read the diff.\nFine." },
  log: { type: "log", level: "warn", message: "spool is 80% full" },
};

const envelope = (event: unknown, over: Record<string, unknown> = {}) => ({
  v: PROTOCOL_VERSION,
  origin: "runner",
  machine_id: "m1",
  run_id: "r1",
  session_id: "s1",
  agent_id: null,
  seq: 0,
  ts: "2026-12-13T10:00:00.000Z",
  event,
  ...over,
});

describe("events", () => {
  it("a stored delivery.decided with the old default squash reads as before", () => {
    const limits = [{ max_changed_lines: 400, max_files: 15, protected_paths: [], merge_method: "squash", changed_lines: 1, files: 1 }];
    const stored = { ...(samples["delivery.decided"] as Record<string, unknown>), version: 2, policy: { levels: [], login_required: true, setting_readable: true, limits, builtin_protected_paths: [] } };
    const parsed = EventEnvelope.parse(envelope(stored));
    expect(parsed.event).toMatchObject({ policy: { limits: [{ merge_method: "squash" }] } });
  });

  it.each(Object.entries(samples))("%s survives a JSON round trip", (_type, sample) => {
    const first = EventEnvelope.parse(envelope(sample));
    const second = EventEnvelope.parse(JSON.parse(JSON.stringify(first)));
    expect(second).toEqual(first);
  });

  it("reads run_kind as optional: an event stored without it still parses, one with it keeps it", () => {
    const old = EventEnvelope.parse(envelope(samples.log));
    expect(old).not.toHaveProperty("run_kind");
    expect(EventEnvelope.parse(envelope(samples.log, { run_kind: "terminal" })).run_kind).toBe("terminal");
    expect(EventEnvelope.safeParse(envelope(samples.log, { run_kind: "nonsense" })).success).toBe(false);
  });

  it("fills defaults", () => {
    const parsed = Event.parse(samples["tool.finished"]);
    expect(parsed).toMatchObject({ truncated: false });
    const usage = Event.parse(samples["usage.updated"]);
    expect(usage).toMatchObject({ usage: { cache_read_tokens: 0, cache_creation_tokens: 0 } });
  });

  it("drops unknown fields so a newer sender does not break an older receiver", () => {
    const parsed = Event.parse({ ...(samples.log as object), added_later: 1 });
    expect(parsed).not.toHaveProperty("added_later");
  });

  it.each([
    ["an unknown event type", envelope({ type: "session.exploded" })],
    ["a negative seq", envelope(samples.log, { seq: -1 })],
    ["another protocol version", envelope(samples.log, { v: PROTOCOL_VERSION + 1 })],
    ["a timestamp that is not ISO 8601 UTC", envelope(samples.log, { ts: "13/12/2026" })],
    ["an empty run id", envelope(samples.log, { run_id: "" })],
  ])("rejects %s", (_name, bad) => {
    expect(EventEnvelope.safeParse(bad).success).toBe(false);
  });

  it("names a writer for every event type, and only for those", () => {
    const types = Event.options.map((option) => option.shape.type.value).sort();
    expect(Object.keys(EVENT_WRITERS).sort()).toEqual(types);
  });

  it("lets a runner write only its own types, and no unknown type", () => {
    expect([...ORCHESTRATOR_EVENT_TYPES].sort()).toEqual(
      ["base_merge.requested", "branch.push_requested", "constraints.fixed", "cost_limit.changed", "decision.answered", "delivery.decided", "delivery.reviewed", "evaluation.recorded", "gates.verdict", "memory.served", "merge.queued", "merge.requested", "plan.decided", "plan.proposed", "plan.requested", "report.parsed", "revert.held", "revert.requested", "review.parsed", "run.state_changed", "run.stop_requested", "session.requested", "stage.ended", "stage.started"],
    );
    for (const type of ORCHESTRATOR_EVENT_TYPES) expect(runnerMayWrite(type)).toBe(false);
    expect(runnerMayWrite("gate.finished")).toBe(true);
    expect(runnerMayWrite("log")).toBe(true);
    expect(runnerMayWrite("ticket.commented")).toBe(true);
    expect(runnerMayWrite("verify.finished")).toBe(false);
    expect(runnerMayWrite("memory.served")).toBe(false);
    expect(runnerMayWrite("delivery.decided")).toBe(false);
    expect(runnerMayWrite("merge.requested")).toBe(false);
    expect(runnerMayWrite("merge.finished")).toBe(true);
    expect(runnerMayWrite("base_merge.requested")).toBe(false);
    expect(runnerMayWrite("base.merged")).toBe(true);
    expect(originMayWrite({ origin: "runner", event: { type: "memory.served", stage: "implement", via: "prompt", node_ids: [], chars: 0 } })).toBe(false);
    expect(runnerMayWrite("toString")).toBe(false);
    expect(originMayWrite({ origin: "runner", event: { type: "gates.verdict", round: 1, passed: true, verdicts: [] } })).toBe(false);
    expect(originMayWrite({ origin: "orchestrator", event: { type: "gates.verdict", round: 1, passed: true, verdicts: [] } })).toBe(true);
  });
});

describe("commands", () => {
  it("accepts a prompt run and a ticket run", () => {
    const prompt = Command.parse({ type: "run.start", kind: "prompt", run_id: "r1", repo: "solar", prompt: "hi" });
    expect(prompt).toMatchObject({ kind: "prompt", limits: {} });
    const ticket = Command.parse({
      type: "run.start",
      kind: "ticket",
      run_id: "r2",
      repo: "solar",
      ticket: { repo: "acmeco/solar", number: 12 },
      limits: { max_cost_usd: 5 },
    });
    expect(ticket).toMatchObject({ kind: "ticket", limits: { max_cost_usd: 5 } });
    expect(Command.safeParse({ type: "run.start", kind: "ticket", run_id: "r1", repo: "solar", ticket: { repo: "group/sub/solar", number: 12 } }).success).toBe(true);
  });

  it("accepts the pipeline commands with their defaults", () => {
    expect(Command.parse({ type: "session.start", run_id: "r1", stage: "review", prompt: "review it" })).toMatchObject({ read_only: false, limits: {} });
    expect(Command.parse({ type: "session.end", run_id: "r1", session_id: "s1" })).toMatchObject({ type: "session.end" });
    expect(Command.parse({ type: "gates.run", run_id: "r1", round: 0 })).toMatchObject({ round: 0 });
    expect(
      Command.parse({ type: "run.deliver", run_id: "r1", tree: "4b825dc", commit_title: "fix(GH-12): fix the fan curve", pr_title: "fix(GH-12): fix the fan curve", pr_body: "Closes #12" }),
    ).toMatchObject({ type: "run.deliver" });
    expect(Command.parse({ type: "ticket.comment", run_id: "r1" })).toEqual({ type: "ticket.comment", run_id: "r1" });
    expect(Command.parse({ type: "ticket.comment", run_id: "r1", retry: true })).toEqual({ type: "ticket.comment", run_id: "r1", retry: true });
    expect(Command.safeParse({ type: "ticket.comment", run_id: "r1", retry: false }).success).toBe(false);
    expect(Command.safeParse({ type: "gates.run", run_id: "r1", round: -1 }).success).toBe(false);
    expect(Command.safeParse({ type: "session.start", run_id: "r1", stage: "nope", prompt: "x" }).success).toBe(false);
  });

  it.each([
    ["a prompt run without a prompt", { type: "run.start", kind: "prompt", run_id: "r1", repo: "solar" }],
    ["a ticket run without a ticket", { type: "run.start", kind: "ticket", run_id: "r1", repo: "solar" }],
    ["a ticket repo that is not owner/name or group/subgroup/name", { type: "run.start", kind: "ticket", run_id: "r1", repo: "solar", ticket: { repo: "solar", number: 1 } }],
    ["an empty message", { type: "session.send", run_id: "r1", session_id: "s1", text: "" }],
    ["an unknown command", { type: "run.destroy", run_id: "r1" }],
  ])("rejects %s", (_name, bad) => {
    expect(Command.safeParse(bad).success).toBe(false);
  });
});

describe("frames", () => {
  it("decodes runner frames", () => {
    const hello = decodeRunnerFrame(
      JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "worker-1", runner_version: "0.0.0", capacity: 2 }),
    );
    expect(hello).toMatchObject({ ok: true, frame: { type: "hello", labels: [] } });

    const events = decodeRunnerFrame(JSON.stringify({ type: "events", events: [envelope(samples.log)] }));
    expect(events.ok).toBe(true);

    for (const result of [
      { type: "command.result", command_id: "c1", ok: false, error: "machine m1 is at capacity (1)", code: AT_CAPACITY },
      { type: "command.result", command_id: "c1", ok: false, error: "x", code: "a_code_from_a_newer_runner" },
      { type: "command.result", command_id: "c1", ok: true },
    ]) {
      expect(decodeRunnerFrame(JSON.stringify(result))).toEqual({ ok: true, frame: result });
    }
  });

  it("decodes what the gates doctor found, reads an unknown state as could_not_run, and drops a field it does not know", () => {
    const found = { repo: "solar", state: "failed" as const, failing_gates: ["unit"], finished_at: "2026-12-22T10:00:00.000Z" };
    const heartbeat = { type: "heartbeat", ts: "2026-12-22T10:00:00.000Z", active_runs: [] };
    const doctor = { enabled: true, repos: [found] };
    expect(decodeRunnerFrame(JSON.stringify({ ...heartbeat, doctor }))).toEqual({ ok: true, frame: { ...heartbeat, doctor } });
    expect(decodeRunnerFrame(JSON.stringify({ ...heartbeat, doctor: { enabled: true, repos: [{ ...found, state: "new" }] } }))).toMatchObject({ ok: true, frame: { doctor: { repos: [{ state: "could_not_run" }] } } });
    // What an older server does with the field: the frame stays valid without it.
    expect(decodeRunnerFrame(JSON.stringify({ ...heartbeat, a_later_field: doctor }))).toEqual({ ok: true, frame: heartbeat });
    const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", capacity: 1, doctor };
    expect(decodeRunnerFrame(JSON.stringify(hello))).toMatchObject({ ok: true, frame: { doctor } });
  });

  it("decodes a preflight in a heartbeat and a hello, and reads an unknown status as warn", () => {
    const preflight = { finished_at: "2026-12-15T10:00:00.000Z", duration_ms: 5, checks: [{ id: "fetch", repo: "solar", status: "ok" as const, message: "m" }] };
    const heartbeat = { type: "heartbeat", ts: "2026-12-15T10:00:00.000Z", active_runs: [] };
    expect(decodeRunnerFrame(JSON.stringify(heartbeat))).toEqual({ ok: true, frame: heartbeat });
    expect(decodeRunnerFrame(JSON.stringify({ ...heartbeat, preflight }))).toEqual({ ok: true, frame: { ...heartbeat, preflight } });
    const newer = decodeRunnerFrame(JSON.stringify({ ...heartbeat, preflight: { ...preflight, checks: [{ id: "a_new_check", status: "a_new_status", message: "m" }] } }));
    expect(newer).toMatchObject({ ok: true, frame: { preflight: { checks: [{ id: "a_new_check", status: "warn" }] } } });
    const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", capacity: 1, preflight };
    expect(decodeRunnerFrame(JSON.stringify(hello))).toMatchObject({ ok: true, frame: { preflight } });
    expect(preflightStatus(preflight)).toBe("ok");
    expect(preflightStatus({ checks: [{ id: "a", status: "skipped", message: "" }, { id: "b", status: "warn", message: "" }] })).toBe("warn");
    expect(preflightStatus({ checks: [{ id: "a", status: "warn", message: "" }, { id: "b", status: "failed", message: "" }] })).toBe("failed");
  });

  it.each([
    [{ preparing: true, turn_open: false, chain_busy: false }, true],
    [{ preparing: false, turn_open: true, chain_busy: false }, true],
    [{ preparing: false, turn_open: false, chain_busy: true }, true],
    [{ preparing: false, turn_open: false, chain_busy: false }, false],
  ])("counts a slot for the runner's work %o: %s", (work, holds) => {
    expect(workHoldsSlot(work)).toBe(holds);
  });

  it("decodes server frames", () => {
    const ack = decodeServerFrame(JSON.stringify({ type: "ack", run_id: "r1", seq: 41 }));
    expect(ack).toEqual({ ok: true, frame: { type: "ack", run_id: "r1", seq: 41 } });

    const command = decodeServerFrame(
      JSON.stringify({ type: "command", command_id: "c1", command: { type: "run.stop", run_id: "r1" } }),
    );
    expect(command.ok).toBe(true);

    const refused = { type: "terminal.refused", run_id: "term-s1", cause: "limit", reason: "too many" };
    expect(decodeServerFrame(JSON.stringify(refused))).toEqual({ ok: true, frame: refused });
    expect(decodeServerFrame(JSON.stringify({ ...refused, cause: "other" })).ok).toBe(false);
  });

  it("reports bad input as an error value, never as an exception", () => {
    expect(decodeRunnerFrame("{not json")).toEqual({ ok: false, error: "frame is not valid JSON" });
    const wrongSide = decodeRunnerFrame(JSON.stringify({ type: "ack", run_id: "r1", seq: 1 }));
    expect(wrongSide.ok).toBe(false);
    const empty = decodeRunnerFrame(JSON.stringify({ type: "events", events: [] }));
    expect(empty.ok).toBe(false);
  });
});

describe("pipeline models", () => {
  it("reads a gates file and fills the defaults", () => {
    const file = GatesFile.parse({
      solar: { setup: [{ cmd: "pip install -e ." }], gates: [{ id: "tests", cmd: "pytest --junitxml=$BRT_OUT/junit.xml", parser: "junit" }, { id: "lint", cmd: "ruff check", required: false }] },
      photobook: {},
    });
    expect(file.solar?.gates[0]).toMatchObject({ required: true, timeout_ms: 900_000, parser: "junit" });
    expect(file.solar?.gates[1]?.required).toBe(false);
    expect(file.photobook).toEqual({ setup: [], gates: [] });
    expect(GatesFile.safeParse({ solar: { gates: [{ id: "has space", cmd: "x" }] } }).success).toBe(false);
  });

  it("reads the optional sandbox settings of a repo and refuses a key it does not know", () => {
    const file = GatesFile.parse({ solar: { sandbox: { home_ro: ["tools/sdk"], home_rw: [".gradle"], network: false } }, photobook: { sandbox: {} } });
    expect(file.solar?.sandbox).toEqual({ home_ro: ["tools/sdk"], home_rw: [".gradle"], network: false });
    expect(file.photobook?.sandbox).toEqual({});
    expect(GatesFile.parse({ solar: {} }).solar).not.toHaveProperty("sandbox");
    expect(GatesFile.safeParse({ solar: { sandbox: { netwrok: true } } }).success).toBe(false);
    expect(GatesFile.safeParse({ solar: { sandbox: { network: "on" } } }).success).toBe(false);
    expect(GatesFile.safeParse({ solar: { sandbox: { home_rw: [""] } } }).success).toBe(false);
    const paths = (count: number) => Array.from({ length: count }, (_, i) => `cache-${i}`);
    expect(GatesFile.safeParse({ solar: { sandbox: { home_ro: paths(32), home_rw: paths(32) } } }).success).toBe(true);
    expect(GatesFile.safeParse({ solar: { sandbox: { home_ro: paths(33) } } }).success).toBe(false);
    expect(GatesFile.safeParse({ solar: { sandbox: { home_rw: paths(33) } } }).success).toBe(false);
  });

  it("carries the run branch found on the remote on workspace.prepared, per repo, and in the evidence pack, all optional", () => {
    const prepared = { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "abc", fetched: true };
    expect(Event.parse(prepared)).not.toHaveProperty("remote_branch");
    const found = { found: true, sha: "abc", fetched: true, change_request_url: "https://github.com/o/r/pull/4" };
    expect(Event.parse({ ...prepared, remote_branch: found })).toMatchObject({ remote_branch: found });
    const repo = { repo: "api", project: "o/api", path: "/w/api", base_ref: "origin/main", base_sha: "a1", fetched: true };
    expect(Event.parse({ ...prepared, workspace: "work", repos: [{ ...repo, remote_branch: { found: false, error: "timed out" } }] })).toMatchObject({ repos: [{ remote_branch: { found: false, error: "timed out" } }] });
    expect(Event.safeParse({ ...prepared, remote_branch: { sha: "abc" } }).success).toBe(false);
    const pack = { run_id: "r1", gates_configured: true, gates_passed: false, fix_rounds: 0 };
    expect(EvidencePack.parse(pack)).not.toHaveProperty("remote_branches");
    expect(EvidencePack.parse({ ...pack, remote_branches: [{ repo: "api", ...found }] }).remote_branches).toEqual([{ repo: "api", ...found }]);
  });

  it("carries the instruction files and skills of a run on workspace.prepared and in the evidence pack, both optional", () => {
    const prepared = { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "abc", fetched: true };
    expect(Event.parse(prepared)).not.toHaveProperty("agent_context");
    const item = { kind: "skill", name: "notes", source: "declared_repo", path: ".claude/skills/notes", sha256: "ab", bytes: 3, text: "hi\n", files: [{ path: "SKILL.md", sha256: "cd", bytes: 3 }] };
    const context = { items: [item, { kind: "instruction", name: "AGENTS.md", source: "repo", path: "api/AGENTS.md", repo: "api", sha256: "", bytes: 0, note: "a link; not read" }], skipped: [{ name: "x", source: "kit", reason: "the repo has its own skill of this name" }] };
    expect(Event.parse({ ...prepared, agent_context: context })).toMatchObject({ agent_context: context });
    expect(Event.safeParse({ ...prepared, agent_context: { items: [{ ...item, source: "upload" }] } }).success).toBe(false);
    expect(Event.safeParse({ ...prepared, agent_context: { items: [{ ...item, kind: "hook" }] } }).success).toBe(false);
    const pack = { run_id: "r1", gates_configured: true, gates_passed: false, fix_rounds: 0 };
    expect(EvidencePack.parse(pack)).not.toHaveProperty("agent_context");
    expect(EvidencePack.parse({ ...pack, agent_context: context }).agent_context).toEqual(context);
  });

  it("carries what a repo's sandbox settings opened on workspace.prepared and in the evidence pack, both optional", () => {
    const prepared = { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "abc", fetched: true };
    expect(Event.parse(prepared)).not.toHaveProperty("sandbox_opened");
    expect(Event.parse({ ...prepared, sandbox_opened: { home_rw: [".gradle/caches"] } })).toMatchObject({ sandbox_opened: { home_ro: [], home_rw: [".gradle/caches"], network_off: false } });
    const pack = { run_id: "r1", gates_configured: true, gates_passed: false, fix_rounds: 0 };
    expect(EvidencePack.parse(pack)).not.toHaveProperty("sandbox_opened");
    expect(EvidencePack.parse({ ...pack, sandbox_opened: { home_ro: ["tools/sdk"], network_off: true } }).sandbox_opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [], network_off: true });
    expect(EvidencePack.parse(pack)).not.toHaveProperty("sandbox_rounds");
    expect(EvidencePack.parse({ ...pack, sandbox_rounds: [{ round: 2, home_ro: ["tools/sdk"], gate_sandbox: false }] }).sandbox_rounds).toEqual([{ round: 2, home_ro: ["tools/sdk"], home_rw: [], network_off: false, gate_sandbox: false }]);
    expect(EvidencePack.safeParse({ ...pack, sandbox_rounds: [{ round: -1 }] }).success).toBe(false);
    const finished = { type: "gates.finished", round: 1, configured: true };
    expect(Event.parse(finished)).not.toHaveProperty("sandbox_opened");
    expect(Event.parse(finished)).not.toHaveProperty("gate_sandbox");
    expect(Event.parse({ ...finished, sandbox_opened: {}, gate_sandbox: false })).toMatchObject({ sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false });
  });

  it("carries sandbox hints on gate.finished as an optional field, so stored gate results stay readable", () => {
    const finished = { type: "gate.finished", gate_id: "tests", round: 1, required: true, status: "failed", exit_code: 1, duration_ms: 5, output_tail: "" };
    expect(Event.parse(finished)).not.toHaveProperty("sandbox_hints");
    const hint = { kind: "no_network", certainty: "checked", target: "registry.npmjs.org" };
    expect(Event.parse({ ...finished, sandbox_hints: [hint] })).toMatchObject({ sandbox_hints: [{ ...hint, settings: [] }] });
    expect(Event.safeParse({ ...finished, sandbox_hints: [{ ...hint, kind: "other" }] }).success).toBe(false);
  });

  it("accepts both kinds of create request and maps change types to branch prefixes", () => {
    expect(CreateRunRequest.parse({ kind: "ticket", repo: "solar", ticket_number: 12 })).toMatchObject({ labels: [], limits: {} });
    expect(CreateRunRequest.safeParse({ kind: "ticket", repo: "solar" }).success).toBe(false);
    expect(CreateRunRequest.parse({ kind: "ticket", repo: "solar", ticket_number: 12, allow_unfetched_base: true })).toMatchObject({ allow_unfetched_base: true });
    expect(CreateRunRequest.safeParse({ kind: "ticket", repo: "solar", ticket_number: 12, allow_unfetched_base: false }).success).toBe(false);
    expect(CreateRunRequest.safeParse({ kind: "prompt", repo: "solar", prompt: "hi" }).success).toBe(true);
    expect(branchPrefix("feat")).toBe("feature");
    expect(branchPrefix("fix")).toBe("fix");
  });

  it.each([[["bug"], "fix"], [["Bug"], "fix"], [["docs", "BUG"], "fix"], [[], "feat"], [["bugfix"], "feat"]] as const)("reads the type of a ticket with the labels %j as %s", (labels, type) => {
    expect(ticketChangeType(labels)).toBe(type);
  });

  it("takes a ticket number or a ticket key, exactly one, and a key only of a strict shape", () => {
    const base = { kind: "ticket", repo: "solar" } as const;
    expect(CreateRunRequest.parse({ ...base, ticket_key: "PROJ-123" })).toMatchObject({ ticket_key: "PROJ-123" });
    expect(CreateRunRequest.safeParse({ ...base, ticket_key: "MY_PROJ2-7" }).success).toBe(true);
    expect(CreateRunRequest.safeParse({ ...base, ticket_number: 12, ticket_key: "PROJ-12" }).success).toBe(false);
    for (const bad of ["proj-1", "PROJ-0", "PROJ-", "-1", "1PROJ-1", "PROJ-1;rm -rf", "PROJ--1", "PR J-1", "PROJ-1\n", "PROJ-1234567890", "_P-1"]) {
      expect(CreateRunRequest.safeParse({ ...base, ticket_key: bad }).success, bad).toBe(false);
    }
    expect(TicketRef.safeParse({ key: "PROJ-1" }).success).toBe(true);
    expect(TicketRef.safeParse({ number: 1 }).success).toBe(true);
    expect(TicketRef.safeParse({}).success).toBe(false);
    expect(TicketRef.safeParse({ number: 1, key: "PROJ-1" }).success).toBe(false);
    expect(splitTicketKey("MY_PROJ-123")).toEqual({ project: "MY_PROJ", number: 123 });
    expect(splitTicketKey("PROJ-1 ")).toBeNull();
    expect(ticketLabel({ key: "PROJ-123" })).toBe("PROJ-123");
    expect(ticketLabel({ number: 12 })).toBe("#12");
  });

  it("still reads a stored ticket run and a ticket.fetched event without a key", () => {
    const run = Run.parse({ id: "r1", kind: "ticket", repo: "solar", ticket: { number: 12 }, machine_id: null, session_id: null, state: "queued", created_at: "2026-12-13T10:00:00.000Z", updated_at: "2026-12-13T10:00:00.000Z" });
    expect(run.ticket).toEqual({ number: 12 });
    const fetched = Event.parse({ type: "ticket.fetched", repo: "o/r", number: 12, title: "t", body: "" });
    expect(fetched).toMatchObject({ ticket_key: "GH" });
    expect(fetched).not.toHaveProperty("key");
    expect(Event.safeParse({ type: "ticket.fetched", repo: "o/r", number: 123, title: "t", body: "", ticket_key: "PROJ", key: "PROJ-123" }).success).toBe(true);
    expect(Event.safeParse({ type: "ticket.fetched", repo: "o/r", number: 123, title: "t", body: "", key: "proj 123" }).success).toBe(false);
  });

  it("takes optional instructions on a ticket run, trimmed and limited in length", () => {
    const base = { kind: "ticket", repo: "solar", ticket_number: 12 } as const;
    const parsed = CreateRunRequest.parse({ ...base, instructions: "  keep the API stable\n" });
    expect(parsed.kind === "ticket" && parsed.instructions).toBe("keep the API stable");
    expect(CreateRunRequest.safeParse({ ...base, instructions: "x".repeat(MAX_INSTRUCTIONS_LENGTH) }).success).toBe(true);
    expect(CreateRunRequest.safeParse({ ...base, instructions: "x".repeat(MAX_INSTRUCTIONS_LENGTH + 1) }).success).toBe(false);
  });

  it("accepts a minimal evidence pack", () => {
    expect(EvidencePack.parse({ run_id: "r1", gates_configured: false, gates_passed: false, fix_rounds: 0 })).toMatchObject({ rounds: [], policy_denials: [] });
  });

  it("keeps the blockers sent to a fix round, and reads a pack without them", () => {
    const old = { run_id: "r1", gates_configured: true, gates_passed: true, fix_rounds: 0 };
    expect(EvidencePack.parse(old)).not.toHaveProperty("blockers_sent_to_fix");
    const sent = { fix: 1, review: 1, blockers: [{ severity: "blocker", title: "flag is ignored", detail: "" }], later_reviews: [{ review: 2, blockers: 0 }] };
    expect(EvidencePack.parse({ ...old, blockers_sent_to_fix: [sent] }).blockers_sent_to_fix).toEqual([sent]);
    const unused = { fix: 2, review: 2, blockers: [], later_reviews: [], not_sent: true, unreadable: true };
    const toPerson = { ...sent, fix: 3, not_sent: true, to_person: true };
    expect(EvidencePack.parse({ ...old, blockers_sent_to_fix: [sent, unused, toPerson] }).blockers_sent_to_fix).toEqual([sent, unused, toPerson]);
  });
});

describe("workspace runs", () => {
  const at = "2026-12-14T10:00:00.000Z";
  const api = { repo: "api", tree: "aaa111" };
  const trees = [api, { repo: "web", tree: "bbb222" }];
  const event = (sample: unknown) => EventEnvelope.parse(envelope(sample)).event;

  it("takes a workspace as the target of a ticket run, with a repo only for an issue number", () => {
    const keyed = CreateRunRequest.parse({ kind: "ticket", workspace: "work", ticket_key: "PROJ-123" });
    expect(keyed).toMatchObject({ workspace: "work", ticket_key: "PROJ-123", labels: [], priority: 0 });
    expect(keyed).not.toHaveProperty("repo");
    expect(CreateRunRequest.parse({ kind: "ticket", workspace: "Workspace", repo: "recipe", ticket_number: 12 })).toMatchObject({ workspace: "Workspace", repo: "recipe" });
    for (const bad of [
      { workspace: "work", ticket_number: 12 },
      { workspace: "work", repo: "api", ticket_key: "PROJ-123" },
      { ticket_key: "PROJ-123" },
      { workspace: "", ticket_key: "PROJ-123" },
      { workspace: "../work", ticket_key: "PROJ-123" },
      { workspace: "my work", ticket_key: "PROJ-123" },
      { workspace: "w".repeat(101), ticket_key: "PROJ-123" },
    ]) {
      expect(CreateRunRequest.safeParse({ kind: "ticket", ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(CreateRunRequest.safeParse({ kind: "prompt", prompt: "hi" }).success).toBe(false);
    const prompt = CreateRunRequest.parse({ kind: "prompt", repo: "solar", prompt: "hi", workspace: "work" });
    expect(prompt).not.toHaveProperty("workspace");
    for (const repo of ["a/b", "..", ".", "a b"]) {
      expect(CreateRunRequest.safeParse({ kind: "ticket", workspace: "work", repo, ticket_number: 12 }).success, repo).toBe(false);
    }
    expect(CreateRunRequest.safeParse({ kind: "ticket", repo: "a/b", ticket_number: 12 }).success).toBe(true);
  });

  it("takes picked repos only for a workspace run: aliases, at least one, none twice", () => {
    const base = { kind: "ticket", workspace: "work", ticket_key: "PROJ-1" };
    expect(CreateRunRequest.parse({ ...base, picked_repos: ["api", "web"] })).toMatchObject({ picked_repos: ["api", "web"] });
    expect(CreateRunRequest.parse(base)).not.toHaveProperty("picked_repos");
    for (const picked of [[], ["api", "api"], ["../api"], ["a/b"], [".."], ["a b"], [""], "api"]) {
      expect(CreateRunRequest.safeParse({ ...base, picked_repos: picked }).success, JSON.stringify(picked)).toBe(false);
    }
    expect(CreateRunRequest.safeParse({ kind: "ticket", repo: "api", ticket_number: 1, picked_repos: ["api"] }).success).toBe(false);
    expect(Command.safeParse({ type: "run.start", kind: "ticket", run_id: "r", repo: "work", workspace: "work", ticket: { key: "PROJ-1" }, limits: {}, picked_repos: ["api", "api"] }).success).toBe(false);
    expect(Command.parse({ type: "run.start", kind: "ticket", run_id: "r", repo: "work", workspace: "work", ticket: { key: "PROJ-1" }, limits: {}, picked_repos: ["api"] })).toMatchObject({ picked_repos: ["api"] });
  });

  it("takes an alias of one path segment in the per-repo fields", () => {
    for (const repo of ["a/b", "..", ".", "", "a b", "x".repeat(101)]) {
      expect(RepoTrees.safeParse([{ repo, tree: "t" }]).success, repo).toBe(false);
      expect(Event.safeParse({ type: "gate.started", repo, gate_id: "tests", round: 1 }).success, repo).toBe(false);
      expect(Event.safeParse({ type: "delivery.finished", repo, ok: true, branch: "b" }).success, repo).toBe(false);
    }
    expect(RepoTrees.safeParse([{ repo: "my.repo-2_x", tree: "t" }]).success).toBe(true);
  });

  it("keeps a single-repo request, run, command and approval as they were", () => {
    expect(CreateRunRequest.parse({ kind: "ticket", repo: "solar", ticket_number: 12 })).toEqual({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0 });
    const run = Run.parse({ id: "r1", kind: "ticket", repo: "solar", ticket: { number: 12 }, machine_id: "m1", session_id: null, state: "delivered", pr_url: "https://forge/pr/1", created_at: at, updated_at: at });
    expect(run).not.toHaveProperty("workspace");
    expect(run).not.toHaveProperty("change_requests");
    expect(Command.parse({ type: "run.start", kind: "ticket", run_id: "r1", repo: "solar", ticket: { number: 12 } })).not.toHaveProperty("workspace");
    expect(Command.parse({ type: "run.deliver", run_id: "r1", tree: "abc", commit_title: "fix(GH-12): x", pr_title: "fix(GH-12): x", pr_body: "" })).toMatchObject({ tree: "abc" });
    expect(Command.safeParse({ type: "run.deliver", run_id: "r1", commit_title: "fix(GH-12): x", pr_title: "fix(GH-12): x", pr_body: "" }).success).toBe(false);
    expect(EvaluateRequest.parse({ decision: "approve", tree: "abc" })).toEqual({ decision: "approve", tree: "abc", override: false });
    for (const type of ["workspace.prepared", "setup.finished", "gate.started", "gate.finished", "gates.finished", "diff.captured", "delivery.finished", "gates.verdict", "evaluation.recorded"] as const) {
      const parsed = event(samples[type]);
      for (const field of ["repo", "repos", "trees", "workspace", "baseline", "failed_at"]) {
        if (type === "workspace.prepared" && field === "repo") continue;
        expect(parsed, `${type}.${field}`).not.toHaveProperty(field);
      }
    }
    const pack = EvidencePack.parse({ run_id: "r1", gates_configured: true, gates_passed: true, fix_rounds: 0, tree: "abc", delivery: { ok: true, pr_url: "u" } });
    expect(pack).toMatchObject({ tree: "abc", delivery: { ok: true, pr_url: "u" } });
    expect(pack).not.toHaveProperty("repos");
  });

  it("carries the workspace on the run, the machine, the hello and run.start", () => {
    const run = Run.parse({
      id: "r1",
      kind: "ticket",
      repo: "work",
      workspace: "work",
      ticket: { key: "PROJ-123" },
      machine_id: "m1",
      session_id: null,
      state: "needs_attention",
      change_requests: [
        { repo: "api", project: "group/sub/api", forge_host: "gitlab.example.com", url: "https://forge/team/api/merge_requests/4", state: "open", checks: "pending", checked_at: at },
        { repo: "web", project: "team/web", url: "https://forge/team/web/merge_requests/9", no_longer_changed: true },
      ],
      created_at: at,
      updated_at: at,
    });
    expect(run).toMatchObject({ workspace: "work", change_requests: [{ repo: "api", project: "group/sub/api", state: "open" }, { repo: "web", no_longer_changed: true }] });
    expect(Run.safeParse({ ...run, workspace: "a/b" }).success).toBe(false);
    expect(Run.safeParse({ ...run, change_requests: [{ repo: "api", project: "api", url: "u" }] }).success).toBe(false);
    const machine = { id: "m1", hostname: "h", labels: [], repos: ["api", "web"], capacity: 1, online: true, enabled: true, draining: false, last_seen: null, runner_version: "0", active_runs: [] };
    expect(Machine.parse({ ...machine, capabilities: ["ticket", "workspace"], workspace: "work" })).toMatchObject({ workspace: "work" });
    expect(Machine.parse(machine)).not.toHaveProperty("workspace");
    const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m1", hostname: "h", runner_version: "0", capacity: 1 };
    expect(decodeRunnerFrame(JSON.stringify({ ...hello, capabilities: ["ticket", "workspace"], workspace: "work" }))).toMatchObject({ ok: true, frame: { workspace: "work" } });
    const old = decodeRunnerFrame(JSON.stringify(hello));
    expect(old.ok && old.frame).not.toHaveProperty("workspace");
    expect(decodeRunnerFrame(JSON.stringify({ ...hello, workspace: "a b" })).ok).toBe(false);
    const start = Command.parse({ type: "run.start", kind: "ticket", run_id: "r1", repo: "work", workspace: "work", ticket: { key: "PROJ-123" } });
    expect(start).toMatchObject({ repo: "work", workspace: "work" });
    expect(Command.parse({ type: "run.start", kind: "prompt", run_id: "r1", repo: "solar", prompt: "hi", workspace: "work" })).not.toHaveProperty("workspace");
  });

  it("names every clone in workspace.prepared", () => {
    const repo = { repo: "api", project: "group/sub/api", forge_host: "gitlab.example.com", path: "/var/brt/runs/r1/ws/api", base_ref: "origin/main", base_sha: "0123abc", fetched: true };
    const prepared = { type: "workspace.prepared", path: "/var/brt/runs/r1/ws", repo: "work", base_ref: "", base_sha: "", fetched: false, branch: "feature/PROJ-123", workspace: "work" };
    const parsed = event({ ...prepared, repos: [repo, { ...repo, repo: "web", project: "team/web", path: "/var/brt/runs/r1/ws/web", base_ref: "origin/develop", fetched: false }] });
    expect(parsed).toMatchObject({ workspace: "work", branch: "feature/PROJ-123", repos: [{ repo: "api", base_ref: "origin/main" }, { repo: "web", fetched: false }] });
    expect(Event.safeParse({ ...prepared, repos: [] }).success).toBe(false);
    expect(Event.safeParse({ ...prepared, repos: [{ ...repo, repo: "" }] }).success).toBe(false);
    expect(Event.safeParse({ ...prepared, repos: [{ repo: "api" }] }).success).toBe(false);
    for (const project of ["api", "team/api/", "team api/x", ""]) {
      expect(Event.safeParse({ ...prepared, repos: [{ ...repo, project }] }).success, project).toBe(false);
    }
    const opened = event({ ...prepared, repos: [{ ...repo, sandbox_opened: { home_rw: [".gradle"] } }] });
    expect(opened).toMatchObject({ repos: [{ sandbox_opened: { home_ro: [], home_rw: [".gradle"], network_off: false } }] });
    expect(opened).not.toHaveProperty("sandbox_opened");
  });

  it("names the repo on the setup, gate, capture and delivery events", () => {
    expect(event({ ...(samples["setup.finished"] as object), repo: "api", round: 1, baseline: true })).toMatchObject({ repo: "api", round: 1, baseline: true });
    expect(Event.safeParse({ ...(samples["setup.finished"] as object), repo: "api", baseline: false }).success).toBe(false);
    expect(event({ type: "gate.started", repo: "api", gate_id: "tests", round: 0 })).toMatchObject({ repo: "api", round: 0 });
    expect(event({ ...(samples["gate.finished"] as object), repo: "api" })).toMatchObject({ repo: "api", gate_id: "tests", status: "failed" });
    expect(event({ ...(samples["diff.captured"] as object), repo: "web", tree: "bbb222" })).toMatchObject({ repo: "web", tree: "bbb222" });
    const closed = event({
      type: "gates.finished",
      round: 2,
      configured: true,
      repos: [
        { repo: "api", tree: "aaa111", configured: true, changed_during: ["dist/x.js"] },
        { repo: "web", tree: "bbb222", configured: false },
        { repo: "docs", configured: false, capture_error: "a nested git directory" },
      ],
    });
    expect(closed).toMatchObject({ repos: [{ repo: "api", changed_during: ["dist/x.js"] }, { repo: "web", configured: false }, { repo: "docs", capture_error: "a nested git directory" }] });
    expect(event({ type: "gates.finished", round: 1, configured: false, repos: [] })).toMatchObject({ repos: [] });
    expect(event({ type: "gates.finished", round: 1, configured: true, capture_error: ".git/config changed in the clone" })).toMatchObject({ capture_error: ".git/config changed in the clone" });
    expect(event({ type: "gates.finished", round: 1, configured: true, repos: [{ repo: "api", tree: "aaa111", configured: true, base_copy_error: "no space left" }] })).toMatchObject({
      repos: [{ repo: "api", base_copy_error: "no space left" }],
    });
    expect(Event.safeParse({ type: "gates.finished", round: 1, configured: true, repos: [{ repo: "api" }] }).success).toBe(false);
    expect(event({ type: "delivery.finished", repo: "api", ok: true, branch: "feature/PROJ-123", commit_sha: "c1", pr_url: "https://forge/team/api/merge_requests/4" })).toMatchObject({ repo: "api", ok: true });
    expect(event({ type: "delivery.finished", repo: "web", ok: false, branch: "feature/PROJ-123", failed_step: "push", error: "rejected" })).toMatchObject({ repo: "web", failed_step: "push" });
    const whole = event({ type: "delivery.finished", ok: false, branch: "feature/PROJ-123", failed_at: "repos", error: "web: push" });
    expect(whole).toMatchObject({ ok: false, failed_at: "repos" });
    expect(whole).not.toHaveProperty("repo");
    expect(event({ type: "delivery.finished", ok: false, branch: "b", failed_step: "commit_msg", failed_at: "commit_msg", error: "refused" })).toMatchObject({ failed_at: "commit_msg" });
    expect(event({ type: "delivery.finished", ok: false, branch: "b", failed_at: "a_later_value" })).toMatchObject({ failed_at: "a_later_value" });
    expect(event({ type: "gates.finished", round: 1, configured: false, repos: [], touched: ["web"] })).toMatchObject({ touched: ["web"] });
    expect(Event.safeParse({ type: "gates.finished", round: 1, configured: false, repos: [], touched: ["apps/web"] }).success).toBe(false);
  });

  it("carries one tree per repo in the verdict, the approval and the delivery", () => {
    const verdict = event({
      type: "gates.verdict",
      round: 1,
      passed: false,
      verdicts: [
        { repo: "api", gate_id: "tests", required: true, verdict: "passed" },
        { repo: "web", gate_id: "tests", required: true, verdict: "failed", new_failures: ["a::b"] },
        { gate_id: "brt:diff-size", required: true, verdict: "passed" },
      ],
      trees,
    });
    expect(verdict).toMatchObject({ trees, verdicts: [{ repo: "api" }, { repo: "web", verdict: "failed" }, { gate_id: "brt:diff-size" }] });
    expect(verdict).not.toHaveProperty("tree");
    expect(EvaluateRequest.parse({ decision: "approve", trees })).toEqual({ decision: "approve", override: false, trees });
    expect(event({ type: "evaluation.recorded", decision: "approve", trees })).toMatchObject({ trees, override: false });
    const twice = [...trees, { repo: "api", tree: "ccc333" }];
    expect(EvaluateRequest.safeParse({ decision: "approve", trees: twice }).success).toBe(false);
    expect(Event.safeParse({ type: "evaluation.recorded", decision: "approve", trees: twice }).success).toBe(false);
    expect(RepoTrees.safeParse([{ repo: "api", tree: "" }]).success).toBe(false);
    expect(RepoTrees.safeParse([{ repo: "", tree: "aaa111" }]).success).toBe(false);

    const deliver = { type: "workspace.deliver", run_id: "r1", commit_title: "feat(PROJ-123): add the field", pr_title: "feat(PROJ-123): add the field" };
    const repos = trees.map((t) => ({ ...t, pr_body: `Ticket: PROJ-123\n${t.repo}` }));
    expect(Command.parse({ ...deliver, repos })).toMatchObject({ type: "workspace.deliver", repos: [{ repo: "api", tree: "aaa111" }, { repo: "web" }] });
    expect(decodeServerFrame(JSON.stringify({ type: "command", command_id: "c1", command: { ...deliver, repos } })).ok).toBe(true);
    for (const bad of [[], [{ repo: "api", tree: "aaa111" }], [...repos, { ...api, pr_body: "" }], [{ repo: "api", tree: "", pr_body: "" }]]) {
      expect(Command.safeParse({ ...deliver, repos: bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(Command.safeParse({ ...deliver, tree: "aaa111", pr_body: "" }).success).toBe(false);
  });

  it("compares two lists of trees by repo, in any order", () => {
    expect(sameRepoTrees(trees, [...trees].reverse())).toBe(true);
    expect(sameRepoTrees([], [])).toBe(true);
    expect(sameRepoTrees(trees, trees.slice(0, 1))).toBe(false);
    expect(sameRepoTrees(trees, [api, { repo: "web", tree: "other" }])).toBe(false);
    expect(sameRepoTrees(trees, [api, { repo: "docs", tree: "bbb222" }])).toBe(false);
    expect(sameRepoTrees([api, api], trees)).toBe(false);
    expect(sameRepoTrees(trees, [api, api])).toBe(false);
  });

  it("echoes the project in a pr.status report", () => {
    expect(decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", repo: "team/api", state: "open", checks: "passing", url: "u" }))).toMatchObject({ ok: true, frame: { repo: "team/api" } });
    const old = decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", state: "open" }));
    expect(old.ok && old.frame).not.toHaveProperty("repo");
    expect(decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", repo: "group/sub/api", state: "open" })).ok).toBe(true);
    expect(decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", repo: "api", state: "open" })).ok).toBe(false);
  });

  it("reads an evidence pack with one entry per repo", () => {
    const diff = { files: [{ path: "a.ts", status: "modified", added: 2, removed: 1 }], added: 2, removed: 1, patch: "diff", truncated: false };
    const pack = EvidencePack.parse({
      run_id: "r1",
      workspace: "work",
      gates_configured: true,
      gates_passed: false,
      fix_rounds: 0,
      latest: { round: 1, results: [{ repo: "api", gate_id: "tests", round: 1, required: true, status: "passed", exit_code: 0, duration_ms: 5, output_tail: "" }] },
      review: { findings: [{ severity: "minor", title: "name", repo: "api", file: "api/src/a.ts" }] },
      repos: [
        { repo: "api", project: "team/api", base_sha: "0123abc", tree: "aaa111", diff, gates_configured: true, delivery: { ok: true, pr_url: "u" }, sandbox_opened: { network_off: true } },
        { repo: "web", base_sha: "4567def", tree: "bbb222", diff, gates_configured: false, changed_during_gates: ["x"] },
        { repo: "docs", gates_configured: false, capture_error: "a nested git directory" },
        { repo: "lib", gates_configured: true, setup_error: "npm ci failed with exit code 1 in the base copy" },
        { repo: "old", gates_configured: true, no_longer_changed: true, delivery: { ok: true, pr_url: "u2" } },
      ],
      delivery: { ok: false, failed_at: "links", error: "edit failed" },
      touched_during_gates: ["tools"],
      trees,
    });
    expect(pack.repos).toMatchObject([{ repo: "api", changed_during_gates: [], delivery: { ok: true } }, { repo: "web", gates_configured: false }, { repo: "docs", capture_error: "a nested git directory" }, { setup_error: expect.any(String) }, { no_longer_changed: true }]);
    expect(pack).toMatchObject({ workspace: "work", trees, delivery: { failed_at: "links" }, touched_during_gates: ["tools"], latest: { results: [{ repo: "api" }] }, review: { findings: [{ repo: "api" }] } });
    expect(pack).not.toHaveProperty("tree");
  });
});

describe("final run states", () => {
  const expected: Record<RunState, boolean> = {
    queued: false,
    preparing: false,
    running: false,
    needs_attention: false,
    needs_input: false,
    to_evaluate: false,
    delivering: false,
    merging: false,
    delivered: true,
    discarded: true,
    failed: true,
    ended: true,
  };

  it("lists every RunState value and classifies each one", () => {
    expect(Object.keys(expected).sort()).toEqual([...RunState.options].sort());
    for (const state of RunState.options) {
      expect(isFinalRunState(state), state).toBe(expected[state]);
    }
  });

  it("keeps FINAL_RUN_STATES in step with the helper", () => {
    expect([...FINAL_RUN_STATES].sort()).toEqual(RunState.options.filter((s) => expected[s]).sort());
  });
});

describe("management models", () => {
  it("fills the defaults of settings and refuses a webhook that is not http", () => {
    expect(Settings.parse({})).toEqual({ repo_limits: {}, templates: [] });
    expect(Settings.safeParse({ webhook_url: "file:///etc/passwd" }).success).toBe(false);
    expect(Settings.safeParse({ webhook_url: "http://hooks.example/x", repo_limits: { solar: 2 } }).success).toBe(true);
    expect(Settings.safeParse({ repo_limits: { solar: 0 } }).success).toBe(false);
  });

  it("masks the webhook URL to scheme and host and reads an update of it", () => {
    const cases: [string, string][] = [
      ["https://u:p@hooks.example:8443/a/b?k=v#f", "https://hooks.example:8443/****"],
      ["https://eo1a2b3c.m.pipedream.net/", "https://****.pipedream.net/****"],
      ["https://a.b.c.hooks.example.org/x", "https://****.example.org/****"],
      ["http://localhost:9000/x", "http://localhost:9000/****"],
      ["http://10.0.0.7/secret", "http://10.0.0.7/****"],
      ["http://[::1]:8080/secret", "http://[::1]:8080/****"],
    ];
    for (const [url, masked] of cases) {
      expect(maskWebhookUrl(url)).toBe(masked);
      expect(isMaskedWebhookUrl(masked)).toBe(true);
      expect(SettingsUpdate.safeParse({ webhook_url: masked }).success).toBe(true);
    }
    expect(isMaskedWebhookUrl("HTTPS://Hooks.Example.org/****")).toBe(true);
    expect(isMaskedWebhookUrl("https://hooks.example.org/****/")).toBe(true);
    expect(isMaskedWebhookUrl("http://hooks.example/x")).toBe(false);
    expect(isMaskedWebhookUrl("http://hooks.example/****/x")).toBe(false);
    expect(isMaskedWebhookUrl("not a url")).toBe(false);
    expect(SettingsUpdate.safeParse({ webhook_url: "" }).success).toBe(true);
    expect(SettingsUpdate.safeParse({ webhook_url: "ftp://x" }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ webhook_url: "https://user:pw@hooks.example/x" }).success).toBe(false);
    expect(Settings.safeParse({ webhook_url: "https://user:pw@hooks.example/x" }).success).toBe(true);
    const stored = Settings.parse({ webhook_url: "http://hooks.example/secret", repo_limits: { solar: 2 } });
    const update = (u: object) => applySettingsUpdate(stored, SettingsUpdate.parse(u));
    expect(update({})).toEqual({ version: 1, repo_limits: {}, templates: [], webhook_url: "http://hooks.example/secret" });
    expect(update({ webhook_url: "http://hooks.example/****" }).webhook_url).toBe("http://hooks.example/secret");
    expect(update({ webhook_url: "http://elsewhere.example/****" }).webhook_url).toBe("http://hooks.example/secret");
    expect(update({ webhook_url: "http://hooks.example/new" }).webhook_url).toBe("http://hooks.example/new");
    expect(update({ webhook_url: "" })).not.toHaveProperty("webhook_url");
  });

  it("limits the free text of a settings save, names the template, and lets stored values pass", () => {
    const template = { id: "t", name: "Quick fix", kind: "prompt", repo: "solar" };
    const long = (n: number) => "x".repeat(n);
    const empty = Settings.parse({});
    const error = (u: object, stored: Settings = empty) => settingsUpdateError(stored, SettingsUpdate.parse(u));
    expect(error({ templates: [{ ...template, repo: long(SETTINGS_LIMITS.repo), prompt: long(SETTINGS_LIMITS.prompt), model: long(SETTINGS_LIMITS.model) }] })).toBeNull();
    expect(error({ templates: [{ ...template, prompt: long(SETTINGS_LIMITS.prompt + 1) }] })).toBe("The template “Quick fix”: its prompt is longer than 20000 characters.");
    expect(error({ templates: [{ ...template, repo: long(SETTINGS_LIMITS.repo + 1) }] })).toBe("The template “Quick fix”: its repo name is longer than 200 characters.");
    expect(error({ templates: [{ ...template, model: long(SETTINGS_LIMITS.model + 1) }] })).toBe("The template “Quick fix”: its model name is longer than 100 characters.");
    const ticket = { ...template, kind: "ticket" };
    expect(error({ templates: [{ ...ticket, instructions: long(MAX_INSTRUCTIONS_LENGTH) }] })).toBeNull();
    expect(error({ templates: [{ ...ticket, instructions: long(MAX_INSTRUCTIONS_LENGTH + 1) }] })).toBe("The template “Quick fix”: its instructions are longer than 4000 characters.");
    expect(error({ templates: [{ ...ticket, instructions: `${long(MAX_INSTRUCTIONS_LENGTH)} ` }] })).toBeNull();
    expect(error({ templates: [{ ...template, instructions: "Be careful." }] })).toBe("The template “Quick fix”: its instructions are only for a ticket template.");
    expect(Settings.parse({ templates: [template] }).templates[0]).not.toHaveProperty("instructions");
    expect(error({ templates: [{ ...ticket, workspace: "work", picked_repos: ["api"] }] })).toBeNull();
    expect(error({ templates: [{ ...ticket, picked_repos: ["api"] }] })).toBe("The template “Quick fix”: its picked repos are only for a template on a whole workspace.");
    expect(SettingsUpdate.safeParse({ templates: [{ ...ticket, workspace: "work", picked_repos: ["api", "api"] }] }).success).toBe(false);
    const storedLong = Settings.parse({ templates: [{ ...ticket, instructions: long(MAX_INSTRUCTIONS_LENGTH + 1) }] });
    expect(error({ ...storedLong }, storedLong)).toBeNull();
    expect(error({ templates: [{ ...ticket, instructions: long(MAX_INSTRUCTIONS_LENGTH + 1), name: "renamed" }] }, storedLong)).toContain("instructions are longer");
    expect(error({ repo_limits: { [long(SETTINGS_LIMITS.repo)]: 1 } })).toBeNull();
    expect(error({ repo_limits: { [long(SETTINGS_LIMITS.repo + 1)]: 1 } })).toContain("is longer than 200 characters");
    expect(error({ repo_limits: { solar: SETTINGS_LIMITS.repoLimit + 1 } })).toBe("The limit for solar is more than 1000.");
    expect(error({ repo_limits: Object.fromEntries(Array.from({ length: SETTINGS_LIMITS.repoLimits + 1 }, (_, i) => [`r${i}`, 1])) })).toBe("At most 500 repos can have a limit.");
    const longUrl = `http://hooks.example/${long(SETTINGS_LIMITS.url)}`;
    expect(SettingsUpdate.safeParse({ webhook_url: longUrl }).success).toBe(false);
    expect(error({ public_url: longUrl })).toBe("The public URL is longer than 2000 characters.");

    // Stored before the limits: it loads, and a save that sends it back unchanged passes.
    const storedTemplate = { ...template, repo: long(SETTINGS_LIMITS.repo + 1), prompt: long(SETTINGS_LIMITS.prompt + 1) };
    const stored = Settings.parse({ repo_limits: { [long(SETTINGS_LIMITS.repo + 1)]: 5000 }, public_url: longUrl, templates: [storedTemplate] });
    expect(error({ ...stored, templates: [{ ...storedTemplate }, { ...template, id: "t2" }] }, stored)).toBeNull();
    expect(error({ ...stored, templates: [{ ...storedTemplate, name: "renamed" }] }, stored)).toBe("The template “renamed”: its prompt is longer than 20000 characters.");
    expect(error({ ...stored, templates: [{ ...storedTemplate, id: "copy" }] }, stored)).toContain("“Quick fix”");
  });

  it("refuses a template of kind terminal in a save, but reads one that is stored", () => {
    const terminal = { id: "t", name: "n", kind: "terminal", repo: "solar" };
    const res = SettingsUpdate.safeParse({ templates: [terminal] });
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]?.message).toContain("terminal run is started in a terminal");
    expect(SettingsUpdate.safeParse({ templates: [{ ...terminal, kind: "ticket" }] }).success).toBe(true);
    expect(Settings.safeParse({ templates: [terminal] }).success).toBe(true);
  });

  it("counts the settings version and finds a save based on an older one", () => {
    const fresh = Settings.parse({});
    expect(fresh).not.toHaveProperty("version");
    const first = applySettingsUpdate(fresh, SettingsUpdate.parse({}));
    expect(first.version).toBe(1);
    expect(applySettingsUpdate(first, SettingsUpdate.parse({ version: 0 })).version).toBe(2);
    expect(isStaleSettingsUpdate(first, SettingsUpdate.parse({}))).toBe(false);
    expect(isStaleSettingsUpdate(first, SettingsUpdate.parse({ version: 1 }))).toBe(false);
    expect(isStaleSettingsUpdate(first, SettingsUpdate.parse({ version: 0 }))).toBe(true);
    expect(isStaleSettingsUpdate(fresh, SettingsUpdate.parse({ version: 0 }))).toBe(false);
    expect(SettingsUpdate.safeParse({ version: -1 }).success).toBe(false);
  });

  it("accepts a priority in range, the pr.status command and its report", () => {
    expect(UpdateRunRequest.safeParse({ priority: 101 }).success).toBe(false);
    expect(CreateRunRequest.parse({ kind: "prompt", repo: "solar", prompt: "hi" }).priority).toBe(0);
    expect(Command.safeParse({ type: "pr.status", run_id: "r1", repo: "acmeco/solar", branch: "fix/GH-12" }).success).toBe(true);
    expect(Command.safeParse({ type: "pr.status", run_id: "r1", repo: "acmeco/solar", branch: "-x" }).success).toBe(false);
    expect(Command.safeParse({ type: "pr.status", run_id: "r1", repo: "acmeco/solar", branch: "--repo=a/b" }).success).toBe(false);
    expect(Command.safeParse({ type: "pr.status", run_id: "r1", repo: "group/sub/solar", branch: "fix/GH-12" }).success).toBe(true);
    expect(Command.safeParse({ type: "pr.status", run_id: "r1", repo: "solar", branch: "fix/GH-12" }).success).toBe(false);
    expect(decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", state: "open", checks: "pending" }))).toMatchObject({ ok: true, frame: { type: "pr.status" } });
    expect(decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", not_found: true, error: "no pull request of o/r has the head b" }))).toMatchObject({
      ok: true,
      frame: { not_found: true },
    });
    expect(decodeRunnerFrame(JSON.stringify({ type: "pr.status", run_id: "r1", not_found: false })).ok).toBe(false);
    expect(PR_NOT_FOUND_ERROR.test("no pull request of acmeco/solar has the head fix/GH-12")).toBe(true);
    expect(PR_NOT_FOUND_ERROR.test("gh: could not resolve to a Repository")).toBe(false);
  });
});

describe("run action rules", () => {
  it("allows a priority change only for a queued run without a machine", () => {
    expect(canChangePriority({ kind: "prompt", state: "queued", machine_id: null })).toBe(true);
    expect(canChangePriority({ kind: "prompt", state: "queued", machine_id: "m1" })).toBe(false);
    expect(canChangePriority({ kind: "prompt", state: "running", machine_id: null })).toBe(false);
    expect(canChangePriority({ kind: "terminal", state: "queued", machine_id: null })).toBe(false);
  });

  it("offers to continue from the local copy only for a run stopped at the base, on an online runner that can", () => {
    const run = { kind: "ticket", state: "needs_attention", base_not_fetched: true, machine_id: "m1" } as const;
    const machine = { online: true, hostname: "vega", capabilities: ["ticket", LOCAL_COPY_START] };
    expect(EvaluateRequest.parse({ decision: "use_local_copy" })).toEqual({ decision: "use_local_copy", override: false });
    expect(localCopyRefusal(run, machine)).toBeNull();
    expect(localCopyRefusal({ ...run, base_not_fetched: undefined }, machine)).toMatch(/^Only a ticket run stopped/);
    expect(localCopyRefusal({ ...run, state: "queued" }, machine)).toMatch(/^Only a ticket run stopped/);
    expect(localCopyRefusal(run, undefined)).toBe("The machine of the run was removed.");
    expect(localCopyRefusal(run, { ...machine, online: false })).toBe("machine vega is offline");
    expect(localCopyRefusal(run, { ...machine, capabilities: ["ticket"] })).toBe("The runner of machine vega cannot start the run again. Upgrade the runner.");
  });

  it("offers the branch choice only for a run stopped at its branch on origin, on an online runner that can", () => {
    const run = { kind: "ticket", state: "needs_attention", remote_branch_found: true, machine_id: "m1" } as const;
    const machine = { online: true, hostname: "vega", capabilities: ["ticket", REMOTE_BRANCH_START] };
    expect(remoteBranchRefusal(run, machine)).toBeNull();
    expect(remoteBranchRefusal({ ...run, remote_branch_found: undefined }, machine)).toMatch(/^Only a ticket run stopped because its branch is already on origin/);
    expect(remoteBranchRefusal(run, undefined)).toBe("The machine of the run was removed.");
    expect(remoteBranchRefusal(run, { ...machine, online: false })).toBe("machine vega is offline");
    expect(remoteBranchRefusal(run, { ...machine, capabilities: ["ticket", LOCAL_COPY_START] })).toBe("The runner of machine vega cannot start the run again. Upgrade the runner.");
  });

  it("tells the person what a continued branch brings into the change request beyond the diff", () => {
    const check = { found: true, continued: true, ahead: 2, change_request_url: "https://gitlab.example/g/p/-/merge_requests/4" } as const;
    expect(continuedBranchText(check, "gitlab")).toBe(
      "This branch already had 2 commits that are not on the default branch. They are part of the change request and are not shown in this diff. Its open merge request https://gitlab.example/g/p/-/merge_requests/4 gets the title and the body of this run, in place of its own.",
    );
    expect(continuedBranchText({ found: true, continued: true, ahead: 1 }, undefined)).toBe("This branch already had 1 commit that is not on the default branch. It is part of the change request and is not shown in this diff.");
    expect(continuedBranchText({ found: true, continued: true, ahead: 0 }, undefined)).toBe("This branch had no commits that are not on the default branch.");
    expect(continuedBranchText({ found: true, continued: true }, undefined)).toMatch(/^This branch may already have commits/);
  });

  it("takes only a strict branch name that is not protected, in the decision and in run.start", () => {
    for (const ok of ["feature/GH-12-b", "fix/PROJ-7", "my_branch.2"]) expect(runBranchProblem(ok)).toBeNull();
    for (const bad of ["", "-x", "a b", "a..b", "a/", "/a", "a//b", "a/.b", "a.lock", "a/b.lock/c", "a.", "a~1", "a^", "a:b", "a\\b", "a@{1}", "x".repeat(101), "$(id)", "a;b"]) {
      expect(runBranchProblem(bad), bad).not.toBeNull();
    }
    for (const name of ["main", "Master", "HEAD", "develop", "production"]) expect(runBranchProblem(name)).toBe(`${name} is a protected branch name`);
    for (const name of ["origin/main", "Origin/feature/x", "refs/heads/x", "HEAD/x", "head/y"]) expect(runBranchProblem(name)).toMatch(/^a branch name may not start with [^/]+\/: git would read it as another ref$/);
    expect(runBranchProblem("feature/origin/x")).toBeNull();
    expect(EvaluateRequest.parse({ decision: "use_other_branch", branch: "feature/GH-12-b" })).toMatchObject({ branch: "feature/GH-12-b" });
    expect(EvaluateRequest.safeParse({ decision: "use_other_branch", branch: "main" }).success).toBe(false);
    expect(Command.safeParse({ type: "run.start", kind: "ticket", run_id: "r1", repo: "solar", ticket: { number: 1 }, branch: "--force" }).success).toBe(false);
  });

  it("offers to comment again only after a failure that reached no tracker, on an online runner that can", () => {
    const run = { kind: "ticket", state: "delivered", ticket: { number: 123, key: "PROJ-123" }, machine_id: "m1" } as const;
    const machine = { online: true, hostname: "vega", capabilities: ["ticket", "ticket_comment", "ticket_comment_retry"] };
    const sure = { ok: false, not_written: true };
    expect(commentRetryRefusal(run, sure, machine)).toBeNull();
    expect(commentRetryRefusal(run, { ok: false }, machine)).toBe("The comment may or may not have been written, so BRT does not write it again. Check the ticket.");
    expect(commentRetryRefusal(run, { ok: false, not_written: false }, machine)).not.toBeNull();
    expect(commentRetryRefusal(run, { ok: true }, machine)).toBe("The comment is already written.");
    expect(commentRetryRefusal(run, undefined, machine)).toBe("The comment is pending. The server asks the runner again when its machine reconnects.");
    expect(commentRetryRefusal({ ...run, state: "delivering" }, sure, machine)).toBe("run is delivering");
    expect(commentRetryRefusal({ ...run, kind: "prompt" }, sure, machine)).toBe("Only a ticket run comments on its ticket.");
    expect(commentRetryRefusal({ ...run, ticket: { number: 12 } }, sure, machine)).toBe("A GitHub issue gets no comment: the pull request names it.");
    expect(commentRetryRefusal(run, sure, undefined)).toBe("The machine of the run was removed.");
    expect(commentRetryRefusal(run, sure, { ...machine, online: false })).toBe("machine vega is offline");
    expect(commentRetryRefusal(run, sure, { ...machine, capabilities: ["ticket_comment"] })).toBe("The runner of machine vega cannot comment again. Upgrade the runner.");
  });

  it("refuses stop only while delivering with the machine online", () => {
    expect(stopRefusal({ state: "delivering" }, true)).not.toBeNull();
    expect(stopRefusal({ state: "delivering" }, false)).toBeNull();
    expect(stopRefusal({ state: "running" }, true)).toBeNull();
  });

  it("allows a cost limit change only for a ticket run that does no work", () => {
    for (const state of ["queued", "preparing", "needs_attention", "to_evaluate"] as const) expect(costLimitRefusal({ kind: "ticket", state })).toBeNull();
    for (const stage of ["prepare", "baseline"] as const) expect(costLimitRefusal({ kind: "ticket", state: "preparing", stage })).toBeNull();
    expect(costLimitRefusal({ kind: "ticket", state: "preparing", stage: "implement" })).toBe(
      "The implement session is starting. Wait until it works, then interrupt it, or wait until the run needs you.",
    );
    expect(costLimitRefusal({ kind: "ticket", state: "running" })).toBe("The run is working. Interrupt it first, or wait until it needs you.");
    expect(costLimitRefusal({ kind: "ticket", state: "delivering" })).toBe("The run is being delivered. Wait for the result.");
    expect(costLimitRefusal({ kind: "ticket", state: "delivered" })).toBe("run is delivered");
    expect(costLimitRefusal({ kind: "ticket", state: "queued", workspace: "dev" })).toBe("A workspace run cannot change its cost limit yet.");
    expect(costLimitRefusal({ kind: "prompt", state: "queued" })).toBe("Only a ticket run can change its cost limit.");
    expect(costLimitRefusal({ kind: "terminal", state: "running" })).toBe("A session started in a terminal is read-only.");
  });

  it("wants a new cost limit above what the run has spent and at most the cap or the current limit", () => {
    expect(costLimitValueError(1.2, 1.5)).toBeNull();
    expect(costLimitValueError(1.2, 1.2)).toBe("The new limit must be more than the $1.20 the run has already spent.");
    expect(costLimitValueError(0, 0)).toBe("The limit must be a number above 0.");
    expect(costLimitValueError(0, Number.NaN)).toBe("The limit must be a number above 0.");
    expect(costLimitValueError(0, 10_001)).toBe("The limit can be at most $10000.");
    expect(costLimitValueError(0, 10_001, 5)).toBe("The limit can be at most $10000.");
    expect(costLimitValueError(0, 20_000, 50_000)).toBeNull();
    expect(costLimitValueError(0, 50_001, 50_000)).toBe("The limit can be at most $50000.");
  });

  it("checks the cost limit of a new or changed template with the cap of a run", () => {
    const tpl = (max?: number, id = "t") => ({ id, name: "Big", kind: "prompt" as const, repo: "solar", limits: max === undefined ? {} : { max_cost_usd: max } });
    const check = (stored: object[], update: object[]) =>
      settingsUpdateError(Settings.parse({ templates: stored }), SettingsUpdate.parse({ templates: update }));
    expect(check([], [tpl(10_000)])).toBeNull();
    expect(check([], [tpl(10_001)])).toBe("The template “Big”: The limit can be at most $10000.");
    expect(check([tpl(50_000)], [tpl(50_000)])).toBeNull();
    expect(check([tpl(50_000)], [{ ...tpl(50_000), name: "Renamed" }])).toBeNull();
    expect(check([tpl(50_000)], [tpl(20_000)])).toBeNull();
    expect(check([tpl(50_000)], [tpl(50_001)])).toBe("The template “Big”: The limit can be at most $50000.");
    expect(check([tpl(5, "other")], [tpl(20_000)])).toBe("The template “Big”: The limit can be at most $10000.");
  });

  it("caps the cost limit of a new run only", () => {
    const create = (max: number) => CreateRunRequest.safeParse({ kind: "prompt", repo: "solar", prompt: "p", limits: { max_cost_usd: max } }).success;
    expect(create(10_000)).toBe(true);
    expect(create(10_001)).toBe(false);
    expect(Limits.safeParse({ max_cost_usd: 50_000 }).success).toBe(true);
  });

  it("knows a ticket run the orchestrator stopped at its cost limit from the cause, not from the cost", () => {
    const run = { kind: "ticket", state: "needs_attention", cost_limit_reached: true } as const;
    expect(stoppedByCostLimit(run)).toBe(true);
    expect(stoppedByCostLimit({ kind: "ticket", state: "needs_attention" })).toBe(false);
    expect(stoppedByCostLimit({ ...run, state: "to_evaluate" })).toBe(false);
    expect(stoppedByCostLimit({ ...run, kind: "prompt" })).toBe(false);
  });

  describe("runnerRefusal", () => {
    const placed = { kind: "prompt", machine_id: "m1", session_id: "s1", state: "running" } as const;
    it("allows every action while the machine is online and the run has a session", () => {
      for (const action of ["interrupt", "message", "evaluate"] as const) expect(runnerRefusal(placed, action, true)).toBeNull();
    });
    it("refuses an interrupt while the run is delivered or waits for its merge: no session works", () => {
      for (const state of ["delivering", "merging"] as const) {
        expect(runnerRefusal({ ...placed, kind: "ticket", state }, "interrupt", true)).toBe(`run is ${state}; no session works that could be interrupted`);
      }
    });
    it("refuses every action while the machine is offline or unknown", () => {
      for (const action of ["interrupt", "message", "evaluate"] as const) expect(runnerRefusal(placed, action, false)).toBe("machine m1 is offline");
    });
    it("names the host name in the offline text and falls back to the machine id", () => {
      expect(runnerRefusal(placed, "interrupt", false, "atlas")).toBe("machine atlas is offline");
      expect(runnerRefusal(placed, "evaluate", false, "")).toBe("machine m1 is offline");
      expect(runnerRefusal(placed, "message", false, undefined)).toBe("machine m1 is offline");
    });
    it("refuses a run without a machine", () => {
      expect(runnerRefusal({ ...placed, machine_id: null }, "interrupt", false)).toBe("run has no machine yet");
    });
    it("needs a session to interrupt and to message, not to evaluate", () => {
      const noSession = { ...placed, session_id: null };
      expect(runnerRefusal(noSession, "interrupt", true)).toBe("run has no session yet");
      expect(runnerRefusal(noSession, "message", true)).toBe("run has no session yet");
      expect(runnerRefusal({ ...noSession, kind: "ticket" }, "message", true)).toBe("run has no session yet");
      expect(runnerRefusal({ ...noSession, kind: "ticket" }, "evaluate", true)).toBeNull();
      expect(runnerRefusal({ ...noSession, kind: "ticket", state: "needs_attention", stage: "prepare" }, "message", true)).toBe("run has no session yet");
    });
    it("takes a message for a ticket run whose first implement session failed to start", () => {
      const failed = { ...placed, kind: "ticket", session_id: null, state: "needs_attention", stage: "implement" } as const;
      expect(runnerRefusal(failed, "message", true)).toBeNull();
      expect(runnerRefusal(failed, "message", false)).toBe("machine m1 is offline");
      expect(runnerRefusal(failed, "interrupt", true)).toBe("run has no session yet");
    });
    it("names the missing session before the offline machine, except for a ticket message", () => {
      const noSession = { ...placed, session_id: null };
      expect(runnerRefusal(noSession, "interrupt", false)).toBe("run has no session yet");
      expect(runnerRefusal({ ...noSession, kind: "ticket" }, "message", false)).toBe("machine m1 is offline");
    });
  });
});

describe("the forge of a run", () => {
  const at = "2026-12-13T10:00:00.000Z";
  const stored = { id: "r1", kind: "ticket", repo: "solar", ticket: { number: 12 }, machine_id: "m1", session_id: null, state: "delivered", pr_url: "https://forge/pr/1", created_at: at, updated_at: at };

  it("names the change request MR on GitLab and PR otherwise", () => {
    expect(changeRequestWords("gitlab")).toEqual({ short: "MR", long: "merge request", title: "Merge request" });
    expect(changeRequestWords("github")).toEqual({ short: "PR", long: "pull request", title: "Pull request" });
    expect(changeRequestWords(undefined).short).toBe("PR");
  });

  it("reads a stored run without a forge as GitHub", () => {
    const run = Run.parse(stored);
    expect(run.forge).toBeUndefined();
    expect(changeRequestWords(run.forge).short).toBe("PR");
    expect(notifiedRun(run)).not.toHaveProperty("forge");
  });

  it("names the project of a run for the webhook: the stored one first, none for Other, a long name cut", () => {
    const run = Run.parse({ ...stored, repo: "solar" });
    const alpha = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["solar"], workspaces: [] };
    const beta = { id: "beta-x1y2", name: "Beta", colour: "rose", repos: ["solar"], workspaces: [] };
    expect(notifiedProject(run, undefined)).toBeUndefined();
    expect(notifiedProject(run, [])).toBeUndefined();
    expect(notifiedProject(run, [{ ...alpha, repos: ["web"] }])).toBeUndefined();
    expect(notifiedProject(run, [alpha, beta])).toEqual({ id: alpha.id, name: "Alpha" });
    expect(notifiedProject({ ...run, project: beta.id }, [alpha, beta])).toEqual({ id: beta.id, name: "Beta" });
    expect(notifiedProject({ ...run, project: "gone-0000" }, [alpha, beta])).toEqual({ id: alpha.id, name: "Alpha" });
    // A stored name is checked on save; a longer one (written by hand into the database) is cut by characters.
    const long = notifiedProject(run, [{ ...alpha, name: "🚀".repeat(70) }]);
    expect(long?.name).toBe(`${"🚀".repeat(59)}…`);
    const body = { type: "run.state", run: notifiedRun(run), project: long };
    expect(RunNotification.safeParse(body).success).toBe(true);
    expect(RunNotification.safeParse({ ...body, project: { id: "x", name: "🚀".repeat(61) } }).success).toBe(false);
  });

  it("carries the forge on the run, in workspace.prepared and to the webhook", () => {
    const run = Run.parse({ ...stored, forge: "gitlab" });
    expect(notifiedRun(run).forge).toBe("gitlab");
    const prepared = { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, branch: "feature/GH-1" };
    expect(Event.parse({ ...prepared, forge: "gitlab" })).toMatchObject({ forge: "gitlab" });
    expect(Event.parse(prepared)).not.toHaveProperty("forge");
    expect(Event.safeParse({ ...prepared, forge: "Git Lab" }).success).toBe(false);
  });
});

describe("TicketLookupRequest", () => {
  it("takes the target of a ticket run, and no looser", () => {
    const ok = (r: unknown) => TicketLookupRequest.safeParse(r).success;
    expect(ok({ repo: "solar", ticket_number: 1 })).toBe(true);
    expect(ok({ workspace: "work", repo: "api", ticket_number: 1 })).toBe(true);
    expect(ok({ workspace: "work", ticket_key: "PROJ-7" })).toBe(true);
    expect(ok({ workspace: "work", ticket_number: 1 })).toBe(false);
    expect(ok({ workspace: "work", repo: "api", ticket_key: "PROJ-7" })).toBe(false);
    expect(ok({ workspace: "work", repo: "a/b", ticket_number: 1 })).toBe(false);
    expect(ok({ repo: "x".repeat(201), ticket_number: 1 })).toBe(false);
  });

  it("limits the repo of the frame too", () => {
    const frame = { type: "ticket.lookup", lookup_id: "l1", number: 1 };
    expect(ServerFrame.safeParse({ ...frame, repo: "solar" }).success).toBe(true);
    expect(ServerFrame.safeParse({ ...frame, repo: "x".repeat(201) }).success).toBe(false);
  });
});

describe("the memory frames", () => {
  const query = { type: "memory.query", query_id: "q1", run_id: "r1", session_id: "s1" };
  const node = { id: "mem_aaaaaaaaaaaaaaaaaaaa", kind: "note", title: "t", text: "x", date: "2026-12-01", source: "written by a person" };

  it("encode and decode", () => {
    for (const frame of [{ ...query, op: "search", query: "retry queue", paths: ["src/a.ts"], kinds: ["constraint"] }, { ...query, op: "expand", node_id: node.id }]) {
      expect(decodeRunnerFrame(JSON.stringify(frame))).toEqual({ ok: true, frame });
    }
    for (const frame of [{ type: "memory.result", query_id: "q1", nodes: [node, { ...node, staleness: "2 changes since" }], truncated: true }, { type: "memory.result", query_id: "q1", error: "memory is off for this run" }]) {
      expect(decodeServerFrame(JSON.stringify(frame))).toEqual({ ok: true, frame });
    }
  });

  it("drop a scope that the sender adds, and hold the limits", () => {
    expect(decodeRunnerFrame(JSON.stringify({ ...query, op: "search", query: "x", repo: "other", workspace: "w", scope: "all" }))).toEqual({ ok: true, frame: { ...query, op: "search", query: "x" } });
    const ok = (over: object): boolean => RunnerFrame.safeParse({ ...query, op: "search", ...over }).success;
    expect(ok({ query: "x".repeat(300), paths: Array.from({ length: 10 }, () => "a") })).toBe(true);
    expect(ok({ query: "x".repeat(301) })).toBe(false);
    expect(ok({ paths: Array.from({ length: 11 }, () => "a") })).toBe(false);
    expect(ok({ op: "write" })).toBe(false);
    expect(ServerFrame.safeParse({ type: "memory.result", query_id: "q1", error: "x".repeat(301) }).success).toBe(false);
  });

  it("need no new protocol version, and session.start carries the tools only when the server says so", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    const start = { type: "session.start", run_id: "r1", stage: "implement", prompt: "x" };
    expect(Command.parse(start)).not.toHaveProperty("memory");
    expect(Command.parse({ ...start, memory: { tools: true } })).toMatchObject({ memory: { tools: true } });
  });
});

describe("the short texts of a session report", () => {
  it("takes the steps to try a change as short redacted text, and drops a wrong value without the report", () => {
    const secret = `ghp_${"a".repeat(36)}`;
    const steps = [`  run it with ${secret}  `, "", "x".repeat(900), ...Array.from({ length: 30 }, (_, i) => `step ${i}`)];
    const { how_to_try } = SessionReport.parse({ summary: "s", how_to_try: steps });
    expect(how_to_try).toHaveLength(20);
    expect(how_to_try?.[0]).not.toContain(secret);
    expect(how_to_try?.[1]).toBe("x".repeat(500));
    expect(SessionReport.parse({ summary: "s", how_to_try: "open the page" })).toEqual({ summary: "s", open_decisions: [] });
    expect(RepoGates.parse({ gates: [], start: "npm run dev" }).start).toBe("npm run dev");
    expect(RepoGates.safeParse({ gates: [], start: "x".repeat(501) }).success).toBe(false);
  });

  it("are optional, and a wrong value does not spoil the report", () => {
    expect(SessionReport.parse({ summary: "s" })).toEqual({ summary: "s", open_decisions: [] });
    expect(SessionReport.parse({ summary: "s", headline: "h", open_decisions_short: ["a"] })).toMatchObject({ headline: "h", open_decisions_short: ["a"] });
    const bad = SessionReport.parse({ summary: "s", headline: 1, open_decisions_short: "a" });
    expect([bad.headline, bad.open_decisions_short]).toEqual([undefined, undefined]);
  });
});
