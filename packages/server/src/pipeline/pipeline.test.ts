import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLAN_APPROVED_LINE,
  AT_CAPACITY,
  COMMAND_SEEN,
  SHUTTING_DOWN,
  BASE_NOT_FETCHED_HINT,
  CreateRunRequest,
  evidenceWarnings,
  LOCAL_COPY_START,
  REMOTE_BRANCH_START,
  MAX_FIX_ROUNDS,
  READ_ONLY_PROMPT,
  PROTOCOL_VERSION,
  notifiedRun,
  type Command,
  type DiffFile,
  type EvaluateRequest,
  type Event,
  type EventEnvelope,
  type EnvironmentNote,
  type GateResult,
  type Run,
  type RunNotification,
  type RunnerFrame,
  type ServerFrame,
  runExistsError,
  originMayWrite,
  runnerMayWrite,
  runnerRefusal,
  StoredEvent,
} from "@brt/protocol";
import { FIXTURES, loadFixture } from "@brt/testkit";
import { emptyFacts, foldFacts, deriveFacts, gatesPassed, implementTurnOpen } from "../runs/facts.ts";
import { HttpError } from "../http-error.ts";
import { CLIENT_PATCH_LIMIT, Orchestrator, clientEvent, type OrchestratorOptions, type RunnerConn } from "../orchestrator/orchestrator.ts";
import { BINARY_UNCHECKED, TRUNCATED_NOTE, UNCAPTURED_NOTE } from "../runs/evidence.ts";
import { moneyLeft, DIFF_CAPTURE_GATE, DIFF_SIZE_GATE, DIFF_TRUNCATED_GATE, EMPTY_CHANGE_REFUSAL, EMPTY_DIFF_GATE, MAX_DIFF_LINES, NOTHING_TO_CHANGE_REASON, SETUP_GATE, VERIFY_APPROVE_REFUSAL, VERIFY_DONE_REASON, VERIFY_SKIPS_BASELINE, WORKSPACE_DELIVER_UNSUPPORTED, judgeRound, judgeWorkspaceRound, lastJsonBlock, stepPipeline } from "./pipeline.ts";
import { prBody } from "../runs/evidence.ts";
import { Store } from "../store/store.ts";
import { commitTitle, commitType, isValidSubject, subjectFromIssueTitle } from "../runs/titles.ts";

const CACHE = join(tmpdir(), "brt-tests", "pipeline");
type CommandFrame = Extract<ServerFrame, { type: "command" }>;
type Hello = Extract<RunnerFrame, { type: "hello" }>;

const IMPL = "s-impl";
const FILES: DiffFile[] = [{ path: "src/cli.ts", status: "modified", added: 12, removed: 3, binary: false }];
const REPORT = { summary: "Added the --dry-run flag.", commit_subject: "add the dry-run flag", open_decisions: ["kept the old default"] };
const fence = (json: unknown): string => `Done.\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``;
const reportText = (report: unknown = REPORT): string => fence(report);
const reviewText = (findings: unknown[] = []): string => fence({ summary: "Looks right.", findings });
const blocker = { severity: "blocker", title: "flag is ignored", detail: "the flag is parsed but never read", file: "src/cli.ts", line: 40 };

const harnesses: Harness[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const h of harnesses.splice(0)) h.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class Harness {
  store: Store;
  orchestrator: Orchestrator;
  conn: RunnerConn;
  readonly path: string;
  sent: ServerFrame[] = [];
  #used = new Set<number>();
  readonly #seq = new Map<string, number>();
  #capacity: number;
  capabilities = ["ticket"];
  repos = ["solar"];
  workspace: string | undefined = undefined;
  readonly #options: Partial<OrchestratorOptions>;

  constructor(path = ":memory:", capacity = 2, options: Partial<OrchestratorOptions> = {}) {
    this.path = path;
    this.#capacity = capacity;
    this.#options = options;
    this.store = new Store(path);
    this.orchestrator = new Orchestrator({ store: this.store, sharedToken: "t", lostRunGraceMs: 60_000, ...options });
    this.conn = this.connect();
    harnesses.push(this);
  }

  // A second hello on the same connection when `conn` is given.
  connect(conn: RunnerConn = { send: (frame) => (this.sent.push(frame), true), close: () => {} }): RunnerConn {
    const hello: Hello = {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      machine_id: "m1",
      hostname: "h",
      runner_version: "0",
      labels: [],
      repos: this.repos,
      capacity: this.#capacity,
      capabilities: this.capabilities,
      ...(this.workspace !== undefined ? { workspace: this.workspace } : {}),
      ...(this.instance === undefined ? {} : { instance: this.instance }),
    };
    this.conn = conn;
    expect(this.orchestrator.runnerHello(conn, hello, { kind: "shared" })).toBe(true);
    return conn;
  }

  // The runner process (hello.instance). undefined: an older runner.
  instance: string | undefined = "p1";

  disconnect(): void {
    this.orchestrator.runnerClosed(this.conn, "m1");
  }

  // A new server process on the same database file. The runner keeps its spool, so its seq goes on.
  // stored: the database as a server stored it before the start-up check of delivery links existed.
  restart(options: Partial<OrchestratorOptions> = {}, stored = false): void {
    this.orchestrator.close();
    this.store.close();
    if (stored) {
      const db = new DatabaseSync(this.path);
      db.exec("DELETE FROM startup_steps");
      db.close();
    }
    this.store = new Store(this.path);
    this.orchestrator = new Orchestrator({ store: this.store, sharedToken: "t", lostRunGraceMs: 60_000, ...this.#options, ...options });
    this.sent = [];
    this.#used = new Set();
  }

  close(): void {
    this.orchestrator.close();
    this.store.close();
  }

  createTicket(over: Partial<Extract<CreateRunRequest, { kind: "ticket" }>> = {}): Run {
    return this.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 12, labels: [], limits: {}, priority: 0, ...over });
  }

  unread(): CommandFrame[] {
    return this.sent.flatMap((frame, i) => (frame.type === "command" && !this.#used.has(i) ? [frame] : []));
  }

  take(type: string, match: (frame: CommandFrame) => boolean = () => true): CommandFrame {
    const index = this.sent.findIndex((f, i) => !this.#used.has(i) && f.type === "command" && f.command.type === type && match(f));
    if (index < 0) throw new Error(`no ${type} command; unread: ${JSON.stringify(this.unread().map((f) => f.command.type))}`);
    this.#used.add(index);
    return this.sent[index] as CommandFrame;
  }

  none(type: string): void {
    expect(this.unread().filter((f) => f.command.type === type)).toEqual([]);
  }

  result(frame: CommandFrame, ok = true, error?: string, code?: string): void {
    const result: Extract<RunnerFrame, { type: "command.result" }> = { type: "command.result", command_id: frame.command_id, ok };
    if (error !== undefined) result.error = error;
    if (code !== undefined) result.code = code;
    this.orchestrator.runnerCommandResult(result);
  }

  envelope(runId: string, event: Event, sessionId: string | null = null, agentId: string | null = null): EventEnvelope {
    const seq = this.#seq.get(runId) ?? 0;
    this.#seq.set(runId, seq + 1);
    return { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m1", run_id: runId, session_id: sessionId, agent_id: agentId, seq, ts: new Date().toISOString(), event };
  }

  emit(runId: string, event: Event, sessionId: string | null = null, agentId: string | null = null): void {
    this.orchestrator.runnerEvents(this.conn, "m1", [{ envelope: this.envelope(runId, event, sessionId, agentId) }]);
  }

  run(id: string): Run {
    const run = this.store.getRun(id);
    if (run === undefined) throw new Error(`no run ${id}`);
    return run;
  }

  // The tree of the evidence pack, as the browser sends it with an approval.
  tree(id: string): string {
    return this.orchestrator.evidence(id).tree ?? "none";
  }

  events(id: string): Event[] {
    return this.store.eventsAfter(id, 0).map((e) => e.envelope.event);
  }

  stages(id: string): string[] {
    return this.events(id).flatMap((e) => {
      if (e.type === "stage.started") return [`+${e.stage}${e.round === undefined ? "" : e.round}`];
      if (e.type === "stage.ended") return [`-${e.stage}${e.round === undefined ? "" : e.round}:${e.outcome}`];
      return [];
    });
  }
}

const fileHarness = (capacity = 2, options: Partial<OrchestratorOptions> = {}): Harness => {
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, "pipeline-"));
  dirs.push(dir);
  return new Harness(join(dir, "orchestrator.sqlite"), capacity, options);
};

const gateFinished = (round: number, over: Partial<GateResult> = {}): Event => ({
  type: "gate.finished",
  gate_id: "test",
  round,
  required: true,
  status: "passed",
  exit_code: 0,
  duration_ms: 5,
  output_tail: "all good",
  ...over,
});

function prepare(h: Harness, runId: string, opts: { setupOk?: boolean; labels?: string[]; branch?: string; project?: string; forge?: string; fetch_error?: string } = {}): void {
  const setupOk = opts.setupOk ?? true;
  const start = h.take("run.start");
  expect(start.command).toMatchObject({ kind: "ticket", run_id: runId, repo: "solar", ticket: { number: 12 } });
  h.emit(runId, {
    type: "ticket.fetched",
    repo: opts.project ?? "acme/solar",
    number: 12,
    title: "Add a dry-run flag",
    body: "The CLI needs a --dry-run flag.",
    labels: opts.labels ?? [],
    url: "https://forge.example/acme/solar/issues/12",
    ticket_key: "GH",
  });
  h.emit(runId, {
    type: "workspace.prepared",
    path: "/w/solar",
    repo: "solar",
    base_ref: "main",
    base_sha: "base123",
    fetched: opts.fetch_error === undefined,
    ...(opts.fetch_error !== undefined ? { fetch_error: opts.fetch_error } : {}),
    branch: opts.branch ?? "feature/GH-12",
    ...(opts.forge !== undefined ? { forge: opts.forge } : {}),
  });
  h.emit(runId, { type: "setup.finished", cmd: "npm ci", ok: setupOk, exit_code: setupOk ? 0 : 1, duration_ms: 10, output_tail: "" });
  h.result(start, setupOk, setupOk ? undefined : "a setup command failed");
}

function gatesRound(
  h: Harness,
  runId: string,
  round: number,
  gates: Partial<GateResult>[] = [{}],
  opts: { configured?: boolean; files?: DiffFile[]; truncated?: boolean; ignored?: string[]; ignored_incomplete?: true; tree?: string; environments?: EnvironmentNote[] } = {},
): void {
  const command = h.take("gates.run");
  expect(command.command).toEqual({ type: "gates.run", run_id: runId, round });
  expect(command.command_id).toBe(`${runId}:gates:${round}`);
  h.result(command);
  if (round > 0) {
    const { ignored, ignored_incomplete } = opts;
    h.emit(runId, {
      type: "diff.captured",
      round,
      base_sha: "base123",
      files: opts.files ?? FILES,
      patch: "diff --git a/src/cli.ts",
      truncated: opts.truncated ?? false,
      tree: opts.tree ?? `tree${round}`,
      ...(ignored === undefined ? {} : { ignored }),
      ...(ignored_incomplete === undefined ? {} : { ignored_incomplete }),
    });
  }
  for (const gate of opts.configured === false ? [] : gates) h.emit(runId, gateFinished(round, gate));
  h.emit(runId, { type: "gates.finished", round, configured: opts.configured ?? true, ...(opts.environments === undefined ? {} : { environments: opts.environments }) });
}

function startImplement(h: Harness, runId: string): CommandFrame {
  const command = h.take("session.start");
  expect(command.command).toMatchObject({ stage: "implement", read_only: false });
  h.result(command);
  h.emit(runId, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
  return command;
}

// The runner reports each prompt a session gets as message.user, before the turn it starts.
function prompt(h: Harness, runId: string, sid: string, text = "the prompt"): void {
  h.emit(runId, { type: "message.user", text, source: "orchestrator" }, sid);
}

function turn(h: Harness, runId: string, sid: string, text: string | undefined, outcome: "success" | "error" | "interrupted" | "max_turns" | "budget_exceeded" = "success"): void {
  prompt(h, runId, sid);
  if (text !== undefined) h.emit(runId, { type: "message.assistant", text }, sid);
  h.emit(runId, { type: "turn.ended", outcome }, sid);
}

function review(h: Harness, runId: string, k: number, text: string | undefined, outcome: "success" | "error" = "success"): string {
  const command = h.take("session.start");
  expect(command.command).toMatchObject({ stage: "review", read_only: true });
  expect(command.command_id).toBe(`${runId}:review:${k}`);
  h.result(command);
  const sid = `s-rev${k}`;
  h.emit(runId, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, sid);
  turn(h, runId, sid, text, outcome);
  return sid;
}

function closeReview(h: Harness, runId: string, sid: string): void {
  const end = h.take("session.end");
  expect(end.command).toEqual({ type: "session.end", run_id: runId, session_id: sid });
  h.result(end);
  h.emit(runId, { type: "session.ended", outcome: "closed" }, sid);
}

function toEvaluate(h: Harness, runId: string, project?: string, forge?: string): void {
  prepare(h, runId, { ...(project !== undefined ? { project } : {}), ...(forge !== undefined ? { forge } : {}) });
  gatesRound(h, runId, 0);
  startImplement(h, runId);
  turn(h, runId, IMPL, reportText());
  gatesRound(h, runId, 1);
  closeReview(h, runId, review(h, runId, 1, reviewText()));
  expect(h.run(runId).state).toBe("to_evaluate");
}

const lastState = (h: Harness, runId: string): Event | undefined => h.events(runId).findLast((e) => e.type === "run.state_changed");

describe("ticket run pipeline", () => {
  it("runs a ticket named by a key: only on a runner whose tracker reads keys, with the key in the branch, the titles and the PR", () => {
    const h = new Harness();
    const run = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_key: "PROJ-123", labels: [], limits: {}, priority: 0 });
    expect(run).toMatchObject({ kind: "ticket", state: "queued", machine_id: null, ticket: { key: "PROJ-123" } });
    expect(run.ticket).not.toHaveProperty("number");
    expect(h.run(run.id).queued_reason).toBe("no machine that can do ticket runs with a ticket key (a Jira worker, BRT_TRACKER=jira) has the repo solar");
    expect(h.unread()).toEqual([]);

    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    h.connect();
    const start = h.take("run.start");
    expect(start.command).toMatchObject({ kind: "ticket", run_id: run.id, ticket: { key: "PROJ-123" } });
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 123, key: "PROJ-123", ticket_key: "PROJ", title: "Add a dry-run flag", body: "", labels: [], url: "https://acme.atlassian.net/browse/PROJ-123" });
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/PROJ-123" });
    h.result(start, true);
    gatesRound(h, run.id, 0);
    const implement = startImplement(h, run.id);
    if (implement.command.type !== "session.start") throw new Error("not session.start");
    expect(implement.command.prompt).toContain("Resolve issue PROJ-123 of acme/solar.");
    expect(implement.command.prompt).toContain("Issue: PROJ-123\n");
    turn(h, run.id, IMPL, reportText({ ...REPORT, commit_subject: "fix crash seen in gh-7" }));
    gatesRound(h, run.id, 1);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id).state).toBe("to_evaluate");

    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    const deliver = h.take("run.deliver");
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.commit_title).toBe("feat(PROJ-123): add a dry-run flag");
    expect(deliver.command.pr_body.startsWith(`Ticket: PROJ-123\n\nProduced by BRT run ${run.id}`)).toBe(true);
    expect(deliver.command.pr_body).not.toMatch(/Closes #/);
    expect(h.orchestrator.evidence(run.id).ticket).toMatchObject({ key: "PROJ-123", number: 123 });

    h.result(deliver);
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/PROJ-123", commit_sha: "c0ffee", pr_url: "https://github.com/acme/solar/pull/13" });
    expect(h.run(run.id)).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/13" });
    const comment = h.take("ticket.comment");
    expect(comment).toMatchObject({ command_id: `${run.id}:ticket-comment`, command: { type: "ticket.comment", run_id: run.id } });
    h.result(comment);
    h.emit(run.id, { type: "ticket.commented", ok: false, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/acme/solar/pull/13"], error: "twg is not logged in" });
    expect(h.run(run.id)).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/13" });
    expect(h.orchestrator.evidence(run.id).ticket_comment).toEqual({ ok: false, tracker: "jira", ticket: "PROJ-123", error: "twg is not logged in" });
    h.emit(run.id, { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/acme/solar/pull/13"], url: "javascript:alert(1)" });
    expect(h.orchestrator.evidence(run.id).ticket_comment).toEqual({ ok: true, tracker: "jira", ticket: "PROJ-123" });
    expect(h.events(run.id).filter((e) => e.type === "run.state_changed" && e.state === "delivered")).toHaveLength(1);
    h.none("ticket.comment");
  });

  // A run named by a key, delivered on m1 with the capabilities of the harness.
  const deliveredKeyed = (h: Harness): Run => {
    const run = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_key: "PROJ-123", labels: [], limits: {}, priority: 0 });
    h.connect();
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 123, key: "PROJ-123", ticket_key: "PROJ", title: "Add a dry-run flag", body: "", labels: [] });
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/PROJ-123" });
    h.result(start, true);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    h.result(h.take("run.deliver"));
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/PROJ-123", pr_url: "https://github.com/acme/solar/pull/1" });
    expect(h.run(run.id).state).toBe("delivered");
    return run;
  };
  const comments = (h: Harness, runId: string) => h.events(runId).filter((e) => e.type === "ticket.commented");

  it("records a failed comment itself when the runner refuses it; the run stays delivered", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = deliveredKeyed(h);
    h.result(h.take("ticket.comment"), false, "run r has no ticket workspace on machine m1");
    expect(comments(h, run.id)).toEqual([
      { type: "ticket.commented", ok: false, tracker: "unknown", ticket: "PROJ-123", pr_urls: [], error: "the runner refused the comment: run r has no ticket workspace on machine m1" },
    ]);
    expect(h.orchestrator.evidence(run.id).ticket_comment).toMatchObject({ ok: false, ticket: "PROJ-123" });
    expect(h.run(run.id).state).toBe("delivered");
  });

  it("sends no comment to a runner without the capability, and records why", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key"];
    const run = deliveredKeyed(h);
    h.none("ticket.comment");
    expect(comments(h, run.id)).toEqual([
      { type: "ticket.commented", ok: false, tracker: "unknown", ticket: "PROJ-123", pr_urls: [], error: "the runner of machine m1 cannot comment on tickets (no capability ticket_comment); upgrade the runner", not_written: true },
    ]);
  });

  it("sends the comment again at each reconnect until a ticket.commented is stored", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = deliveredKeyed(h);
    h.take("ticket.comment");
    h.disconnect();
    h.connect();
    const again = h.take("ticket.comment");
    expect(again.command_id).toBe(`${run.id}:ticket-comment`);
    h.result(again);
    h.emit(run.id, { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/acme/solar/pull/1"] });
    h.disconnect();
    h.connect();
    h.none("ticket.comment");
    expect(comments(h, run.id)).toHaveLength(1);
  });

  it("sends the comment at the reconnect when the machine was offline at the delivery, also after a server restart", () => {
    const h = fileHarness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_key: "PROJ-123", labels: [], limits: {}, priority: 0 });
    h.connect();
    h.take("run.start");
    // Stored as if the delivery had finished while nothing could be sent.
    h.disconnect();
    h.store.updateRun({ ...h.run(run.id), machine_id: "m1", state: "delivered" });
    h.restart();
    h.connect();
    expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: run.id });
    expect(comments(h, run.id)).toEqual([]);
  });

  it("records no failed comment when the runner shuts down, and sends the comment after the reconnect", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = deliveredKeyed(h);
    const comment = h.take("ticket.comment");
    h.result(comment, false, "the runner is shutting down", SHUTTING_DOWN);
    expect(comments(h, run.id)).toEqual([]);
    h.disconnect();
    h.connect();
    expect(h.take("ticket.comment").command_id).toBe(comment.command_id);
  });

  it("keeps a written comment when a failure comes after it", () => {
    const h = fileHarness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = deliveredKeyed(h);
    const comment = h.take("ticket.comment");
    h.emit(run.id, { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/acme/solar/pull/1"] });
    // A spool replay after the run folder was swept: the runner no longer knows the run.
    h.result(comment, false, "run r has no ticket workspace on machine m1");
    expect(comments(h, run.id).map((e) => e.ok)).toEqual([true]);
    h.emit(run.id, { type: "ticket.commented", ok: false, tracker: "jira", ticket: "PROJ-123", pr_urls: [], error: "the comment may or may not be written" });
    expect(h.orchestrator.evidence(run.id).ticket_comment).toMatchObject({ ok: true });
    h.restart();
    expect(h.orchestrator.evidence(run.id).ticket_comment).toMatchObject({ ok: true });
  });

  it("does not read the events of a delivered run with a comment at a reconnect", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = deliveredKeyed(h);
    h.result(h.take("ticket.comment"));
    h.emit(run.id, { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/acme/solar/pull/1"] });
    // The pull request poll reads the events once and keeps its target.
    h.orchestrator.pollPrs();
    h.disconnect();
    const read = vi.spyOn(h.store, "eventsAfter");
    h.connect();
    h.none("ticket.comment");
    expect(read.mock.calls.filter(([runId]) => runId === run.id)).toEqual([]);
  });

  it("stops asking for the comment 14 days after the run last changed", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = deliveredKeyed(h);
    h.take("ticket.comment");
    h.disconnect();
    const day = 86_400_000;
    h.store.updateRun({ ...h.run(run.id), updated_at: new Date(Date.now() - 13 * day).toISOString() });
    h.connect();
    h.take("ticket.comment");
    h.disconnect();
    h.store.updateRun({ ...h.run(run.id), updated_at: new Date(Date.now() - 15 * day).toISOString() });
    h.connect();
    h.none("ticket.comment");
    expect(comments(h, run.id)).toEqual([]);
  });

  it("does not send the comment twice to the same connection", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    deliveredKeyed(h);
    h.take("ticket.comment");
    h.connect(h.conn);
    h.none("ticket.comment");
  });

  const RETRY = ["ticket", "ticket_key", "ticket_comment", "ticket_comment_retry"];
  const AUTH = "twg is not logged in on this machine: run 'twg login' as the runner's user (AUTH_REQUIRED)";
  const failed = (extra: Partial<Extract<Event, { type: "ticket.commented" }>> = {}): Event => ({
    type: "ticket.commented",
    ok: false,
    tracker: "jira",
    ticket: "PROJ-123",
    pr_urls: ["https://github.com/acme/solar/pull/1"],
    error: AUTH,
    ...extra,
  });
  const refusal = (h: Harness, runId: string): string => {
    try {
      h.orchestrator.retryComment(runId);
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) return error.message;
      throw error;
    }
    return "sent";
  };

  it("lets a human ask for the comment again after a failure that reached no tracker, and only once per answer", () => {
    const h = fileHarness();
    h.capabilities = RETRY;
    const run = deliveredKeyed(h);
    h.result(h.take("ticket.comment"));
    h.emit(run.id, failed({ not_written: true }));
    expect(h.orchestrator.evidence(run.id).ticket_comment).toEqual({ ok: false, tracker: "jira", ticket: "PROJ-123", error: AUTH, not_written: true });

    expect(h.orchestrator.retryComment(run.id)).toMatchObject({ id: run.id, state: "delivered" });
    const again = h.take("ticket.comment");
    expect(again).toMatchObject({ command_id: `${run.id}:ticket-comment:retry:1`, command: { type: "ticket.comment", run_id: run.id, retry: true } });
    expect(refusal(h, run.id)).toBe("The comment is being written. Wait for the result.");
    h.none("ticket.comment");
    h.result(again);

    // A reconnect does not send the comment again: a ticket.commented is stored.
    h.disconnect();
    h.connect();
    h.none("ticket.comment");

    h.emit(run.id, { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/acme/solar/pull/1"] });
    expect(h.orchestrator.evidence(run.id).ticket_comment).toEqual({ ok: true, tracker: "jira", ticket: "PROJ-123" });
    expect(refusal(h, run.id)).toBe("The comment is already written.");
    h.restart();
    h.connect();
    expect(refusal(h, run.id)).toBe("The comment is already written.");
    h.none("ticket.comment");
    expect(h.run(run.id).state).toBe("delivered");
  });

  it("refuses to ask again for a comment that may have been written, also after a later sure failure", () => {
    const h = new Harness();
    h.capabilities = RETRY;
    const run = deliveredKeyed(h);
    const comment = h.take("ticket.comment");
    h.emit(run.id, failed({ error: "the runner stopped while it wrote the comment, so the comment may or may not have been written; check the ticket" }));
    expect(h.orchestrator.evidence(run.id).ticket_comment).not.toHaveProperty("not_written");
    expect(refusal(h, run.id)).toBe("The comment may or may not have been written, so BRT does not write it again. Check the ticket.");
    h.result(comment);
    // A later failure that is sure of itself does not make the first answer sure.
    h.emit(run.id, failed({ not_written: true }));
    expect(h.orchestrator.evidence(run.id).ticket_comment).toMatchObject({ ok: false, error: AUTH });
    expect(h.orchestrator.evidence(run.id).ticket_comment).not.toHaveProperty("not_written");
    expect(refusal(h, run.id)).toBe("The comment may or may not have been written, so BRT does not write it again. Check the ticket.");
    h.none("ticket.comment");
  });

  it("does not call a runner refusal not written: the runner may have stopped during the call and lost its record", () => {
    const h = new Harness();
    h.capabilities = RETRY;
    const run = deliveredKeyed(h);
    // The runner took the command and died during twg; no answer and no ticket.commented came back.
    h.take("ticket.comment");
    h.disconnect();
    // After the workspace TTL the run record is gone, so the resent command is refused.
    h.connect();
    h.result(h.take("ticket.comment"), false, "run r has no ticket workspace on machine m1");
    expect(comments(h, run.id)).toEqual([
      { type: "ticket.commented", ok: false, tracker: "unknown", ticket: "PROJ-123", pr_urls: [], error: "the runner refused the comment: run r has no ticket workspace on machine m1" },
    ]);
    expect(h.orchestrator.evidence(run.id).ticket_comment).not.toHaveProperty("not_written");
    expect(refusal(h, run.id)).toBe("The comment may or may not have been written, so BRT does not write it again. Check the ticket.");
    h.none("ticket.comment");
  });

  it("refuses to ask again for a written comment that a sure failure comes after", () => {
    const h = new Harness();
    h.capabilities = RETRY;
    const run = deliveredKeyed(h);
    h.result(h.take("ticket.comment"));
    h.emit(run.id, { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: ["https://github.com/acme/solar/pull/1"] });
    h.emit(run.id, failed({ not_written: true }));
    expect(h.orchestrator.evidence(run.id).ticket_comment).toMatchObject({ ok: true });
    expect(refusal(h, run.id)).toBe("The comment is already written.");
    h.none("ticket.comment");
  });

  it("refuses to ask again on an older runner, while offline, while the comment is pending, and for a run that is not delivered", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key", "ticket_comment"];
    const run = deliveredKeyed(h);
    const comment = h.take("ticket.comment");
    expect(refusal(h, run.id)).toBe("The comment is pending. The server asks the runner again when its machine reconnects.");
    h.result(comment);
    h.emit(run.id, failed({ not_written: true }));
    expect(refusal(h, run.id)).toBe("The runner of machine h cannot comment again. Upgrade the runner.");
    h.disconnect();
    expect(refusal(h, run.id)).toBe("machine h is offline");
    h.capabilities = RETRY;
    h.connect();
    expect(refusal(h, run.id)).toBe("sent");

    const other = h.createTicket();
    expect(refusal(h, other.id)).toMatch(/^run is /);
    expect(() => h.orchestrator.retryComment("nope")).toThrow("unknown run nope");
  });

  it("offers the retry after the server recorded that the runner cannot comment, once the runner is upgraded", () => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key"];
    const run = deliveredKeyed(h);
    h.none("ticket.comment");
    expect(h.orchestrator.evidence(run.id).ticket_comment).toMatchObject({ ok: false, tracker: "unknown", not_written: true });
    h.disconnect();
    h.capabilities = RETRY;
    h.connect();
    h.none("ticket.comment");
    h.orchestrator.retryComment(run.id);
    expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: run.id, retry: true });
  });

  it.each([
    ["no key", { key: undefined, ticket_key: "GH", number: 123 }, "the runner read ticket #123 (GH-123), not PROJ-123"],
    ["another key", { key: "PROJ-124", ticket_key: "PROJ", number: 124 }, "the runner read ticket PROJ-124 (PROJ-124), not PROJ-123"],
    ["parts that do not match the key", { key: "PROJ-123", ticket_key: "GH", number: 123 }, "the runner read ticket PROJ-123 (GH-123), not PROJ-123"],
  ] as const)("fails the prepare stage of a run with a key when the runner reports a ticket with %s", (_name, ticket, reason) => {
    const h = new Harness();
    h.capabilities = ["ticket", "ticket_key"];
    h.connect();
    const run = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_key: "PROJ-123", labels: [], limits: {}, priority: 0 });
    const start = h.take("run.start");
    const { key, ...rest } = ticket;
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", title: "T", body: "", labels: [], ...rest, ...(key !== undefined ? { key } : {}) });
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/PROJ-123" });
    h.result(start, true);
    expect(h.run(run.id)).toMatchObject({ state: "failed" });
    expect(lastState(h, run.id)).toMatchObject({ state: "failed", reason });
    expect(h.events(run.id).findLast((e) => e.type === "stage.ended")).toMatchObject({ stage: "prepare", outcome: "failed" });
    expect(h.unread().filter((f) => f.command.type === "gates.run")).toEqual([]);
  });

  it("fails the prepare stage of a run with a number when the runner reports another ticket", () => {
    const h = new Harness();
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 13, title: "T", body: "", labels: [], ticket_key: "GH" });
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/GH-13" });
    h.result(start, true);
    expect(lastState(h, run.id)).toMatchObject({ state: "failed", reason: "the runner read ticket #13, not #12" });
  });

  it("runs from the queue to to_evaluate, then delivers after approval", () => {
    const h = new Harness();
    const run = h.createTicket({ limits: { max_turns: 40 }, model: "opus" });
    expect(run).toMatchObject({ kind: "ticket", state: "queued", machine_id: "m1", ticket: { number: 12 }, limits: { max_turns: 40 }, stage: "prepare" });
    const start = h.unread()[0];
    expect(start?.command_id).toBe(`${run.id}:run.start`);
    expect(start?.command).toMatchObject({ model: "opus", limits: { max_turns: 40 } });

    prepare(h, run.id);
    expect(h.run(run.id)).toMatchObject({ state: "preparing", stage: "baseline", ticket_title: "Add a dry-run flag", branch: "feature/GH-12", change_type: "feat" });
    gatesRound(h, run.id, 0);
    const implement = startImplement(h, run.id);
    if (implement.command.type !== "session.start") throw new Error("not session.start");
    expect(implement.command.prompt).toContain("=====BEGIN ISSUE DATA=====\nRepository: acme/solar\nIssue: #12\nTitle: Add a dry-run flag");
    expect(implement.command.prompt).toContain("Do not commit, push or open a pull request");
    expect(implement.command.prompt).toContain("gate commands listed by the runner policy");
    expect(implement.command.limits).toEqual({ max_turns: 40 });
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "implement", session_id: IMPL });

    h.emit(run.id, { type: "message.assistant", text: reportText() }, IMPL);
    // A subagent's message is not the report of the main agent.
    h.emit(run.id, { type: "message.assistant", text: "no json here" }, IMPL, "sub-1");
    h.emit(run.id, { type: "usage.updated", usage: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5 } }, IMPL);
    expect(h.run(run.id).denied_count).toBeUndefined();
    h.emit(run.id, { type: "policy.denied", tool_use_id: "d1", name: "Bash", reason: "not on the list" }, IMPL);
    expect(h.run(run.id).denied_count).toBe(1);
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    // Without a prompt of this stage the turn is not the stage's turn and carries no report.
    expect(h.events(run.id).find((e) => e.type === "report.parsed")).toBeUndefined();
    expect(h.run(run.id).stage).toBe("implement");
    turn(h, run.id, IMPL, reportText());
    expect(h.events(run.id).find((e) => e.type === "report.parsed")).toEqual({ type: "report.parsed", report: REPORT });

    gatesRound(h, run.id, 1);
    expect(h.run(run.id)).toMatchObject({ stage: "review", gates_passed: true, fix_rounds: 0 });
    const reviewSid = review(h, run.id, 1, reviewText([{ severity: "minor", title: "name", detail: "could be clearer" }]));
    h.emit(run.id, { type: "usage.updated", usage: { input_tokens: 5, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.25 } }, reviewSid);
    closeReview(h, run.id, reviewSid);
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate", session_id: IMPL, usage: { input_tokens: 15, output_tokens: 25, cost_usd_estimate: 0.75 } });

    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    const deliver = h.take("run.deliver");
    expect(deliver.command_id).toBe(`${run.id}:deliver:1`);
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.commit_title).toBe("feat(GH-12): add the dry-run flag");
    expect(deliver.command.pr_title).toBe("feat(GH-12): add the dry-run flag");
    const body = deliver.command.pr_body;
    expect(deliver.command.tree).toBe("tree1");
    expect(body).toContain("```text\nAdded the --dry-run flag.\n```");
    expect(body.startsWith(`Closes #12\n\nProduced by BRT run ${run.id} and evaluated by a human.`)).toBe(true);
    expect(body).toContain("| test | yes | passed | - |");
    expect(body).toContain("```text\n[minor] name\n  could be clearer\n```");
    expect(body).toContain("```text\n- kept the old default\n```");
    expect(body.toLowerCase()).not.toContain("co-authored-by");
    expect(h.run(run.id)).toMatchObject({ state: "delivering", stage: "deliver" });
    h.result(deliver);

    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "c0ffee", pr_url: "https://github.com/acme/solar/pull/13" });
    expect(h.run(run.id)).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/13" });
    expect(h.take("session.end").command).toEqual({ type: "session.end", run_id: run.id, session_id: IMPL });
    // A GitHub issue gets no comment after the delivery.
    h.none("ticket.comment");
    expect(h.stages(run.id)).toEqual([
      "+prepare",
      "-prepare:passed",
      "+baseline0",
      "-baseline0:passed",
      "+implement1",
      "-implement1:passed",
      "+gates1",
      "-gates1:passed",
      "+review1",
      "-review1:passed",
      "+evaluate",
      "-evaluate:passed",
      "+deliver",
      "-deliver:passed",
    ]);
    expect(h.events(run.id).flatMap((e) => (e.type === "run.state_changed" ? [e.state] : []))).toEqual([
      "queued",
      "preparing",
      "running",
      "to_evaluate",
      "delivering",
      "delivered",
    ]);
  });

  it("builds the evidence pack from the stored events", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    const pack = h.orchestrator.evidence(run.id);
    expect(pack).toMatchObject({
      run_id: run.id,
      ticket: { repo: "acme/solar", number: 12, title: "Add a dry-run flag", url: "https://forge.example/acme/solar/issues/12" },
      branch: "feature/GH-12",
      base_sha: "base123",
      diff: { files: FILES, added: 12, removed: 3, truncated: false },
      gates_configured: true,
      baseline: { round: 0, results: [{ gate_id: "test", status: "passed" }] },
      latest: { round: 1, passed: true },
      gates_passed: true,
      fix_rounds: 0,
      report: REPORT,
      review: { summary: "Looks right.", findings: [] },
      report_problems: [],
      commit_title: "feat(GH-12): add the dry-run flag",
    });
    expect(pack.latest?.verdicts?.map((v) => [v.gate_id, v.verdict])).toEqual([
      ["test", "passed"],
      [EMPTY_DIFF_GATE, "passed"],
      [DIFF_SIZE_GATE, "passed"],
      [DIFF_TRUNCATED_GATE, "passed"],
    ]);
    expect(pack.rounds).toHaveLength(1);
    expect(pack.delivery).toBeUndefined();

    const prompt = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "x", labels: [], limits: {}, priority: 0 });
    expect(() => h.orchestrator.evidence(prompt.id)).toThrow("prompt runs have no evidence");
    expect(() => h.orchestrator.evaluate(prompt.id, { decision: "approve", override: false })).toThrow("prompt runs have no evaluation");
  });

  it("sends failed gates to the implement session and goes on when they pass", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    const output = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n");
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 2, output_tail: output }]);

    const fix = h.take("session.send");
    expect(fix.command_id).toBe(`${run.id}:fix:1`);
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.session_id).toBe(IMPL);
    expect(fix.command.text).toContain("The gates of round 1 failed");
    expect(fix.command.text).toContain("Gate test:\n- exit code: 2");
    expect(fix.command.text).toContain("line 80");
    expect(fix.command.text).toContain("line 21");
    expect(fix.command.text).not.toContain("line 20\n");
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "fix", fix_rounds: 1, gates_passed: false });
    h.result(fix);

    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2);
    expect(h.run(run.id)).toMatchObject({ stage: "review", gates_passed: true, fix_rounds: 1 });
    expect(h.stages(run.id).slice(4)).toEqual(["+implement1", "-implement1:passed", "+gates1", "-gates1:failed", "+fix1", "-fix1:passed", "+gates2", "-gates2:passed", "+review1"]);
  });

  it(`needs attention when the gates still fail after ${MAX_FIX_ROUNDS} fix rounds`, () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    for (let round = 1; round <= MAX_FIX_ROUNDS; round++) {
      gatesRound(h, run.id, round, [{ status: "failed", exit_code: 1 }]);
      h.result(h.take("session.send"));
      turn(h, run.id, IMPL, reportText());
    }
    gatesRound(h, run.id, MAX_FIX_ROUNDS + 1, [{ status: "failed", exit_code: 1 }]);
    h.none("session.send");
    expect(h.run(run.id)).toMatchObject({
      state: "needs_attention",
      fix_rounds: MAX_FIX_ROUNDS,
      gates_passed: false,
      attention_reason: "the gates still fail after 3 fix rounds: test",
    });
  });

  it("sends a run whose gate could not run on the base to fix rounds and then to the person, with the reason", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "error", exit_code: null, error: "cwd newpkg does not exist in the run workspace" }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    for (let round = 1; round <= MAX_FIX_ROUNDS; round++) {
      gatesRound(h, run.id, round, [{ status: "failed", exit_code: 1 }]);
      const fix = h.take("session.send");
      if (fix.command.type !== "session.send") throw new Error("not session.send");
      expect(fix.command.text).toContain("- the gate could not run on the base commit, so there is nothing to compare this failure with");
      h.result(fix);
      turn(h, run.id, IMPL, reportText());
    }
    gatesRound(h, run.id, MAX_FIX_ROUNDS + 1, [{ status: "failed", exit_code: 1 }]);
    h.none("session.send");
    h.none("gates.run");
    h.none("session.start");
    expect(h.run(run.id)).toMatchObject({
      state: "needs_attention",
      gates_passed: false,
      attention_reason: "the gates still fail after 3 fix rounds: test. There is nothing to compare with, because a gate could not run on the base commit: test",
    });
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) })).toThrow("the gates did not pass");
    h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id) });
    const deliver = h.take("run.deliver");
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.pr_body).toContain("Gate test could not run on the base commit, so there is nothing to compare its failure with.");
  });

  it("keeps failing names of a gate with nothing to compare apart from new ones in the change request", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "error", exit_code: null, error: "the gate wrote no $BRT_OUT/junit.xml" }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1, failing_tests: ["t::a"], tests_total: 1 }]);
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("- failing tests: t::a");
    expect(fix.command.text).not.toContain("new failing tests");
    const body = prBody(h.orchestrator.evidence(run.id), h.run(run.id), true);
    expect(body).toContain("Failing tests with nothing to compare them with:");
    expect(body).not.toContain("New failing tests:");
  });

  it("says in the change request and the prompt that a gate has no result on the base", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ gate_id: "other" }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("- the gate has no result on the base commit, so there is nothing to compare this failure with");
    expect(prBody(h.orchestrator.evidence(run.id), h.run(run.id), true)).toContain("Gate test has no result on the base commit, so there is nothing to compare its failure with.");
  });

  it("judges a junit gate by new failing names and a gate without parser against the baseline", () => {
    const base = (over: Partial<GateResult>): GateResult => ({ gate_id: "unit", round: 0, required: true, status: "failed", exit_code: 1, duration_ms: 1, output_tail: "", ...over });
    const now = (over: Partial<GateResult>): GateResult => ({ ...base(over), round: 1 });
    const baseline = [base({ failing_tests: ["a::old", "a::flaky"] }), base({ gate_id: "lint" }), base({ gate_id: "build", status: "passed", exit_code: 0 })];
    const diff = { type: "diff.captured", round: 1, base_sha: "b", files: FILES, patch: "", truncated: false } as const;

    const old = judgeRound([now({ failing_tests: ["a::old"] })], baseline, diff);
    expect(old.passed).toBe(true);
    expect(old.verdicts[0]).toEqual({ gate_id: "unit", required: true, verdict: "passed", new_failures: [], fixed: ["a::flaky"] });

    const fresh = judgeRound([now({ failing_tests: ["a::old", "b::new"] })], baseline, diff);
    expect(fresh.passed).toBe(false);
    expect(fresh.verdicts[0]).toMatchObject({ verdict: "failed", new_failures: ["b::new"] });

    expect(judgeRound([now({ gate_id: "lint" })], baseline, diff)).toMatchObject({ passed: true, verdicts: [{ verdict: "baseline_broken" }, {}, {}, {}] });
    expect(judgeRound([now({ gate_id: "build" })], baseline, diff)).toMatchObject({ passed: false, verdicts: [{ verdict: "failed" }, {}, {}, {}] });
    // The older rule of a run without a base merge, and the strict one after it.
    const errored = baseline.map((b) => ({ ...b, status: "error" as const, exit_code: null, failing_tests: undefined, tests_total: undefined }));
    expect(judgeRound([now({ gate_id: "lint" })], errored, diff).verdicts[0]?.verdict).toBe("failed");
    expect(judgeRound([now({ gate_id: "new-gate" })], baseline, diff).passed).toBe(false);
    expect(judgeRound([now({ status: "error", exit_code: null, error: "timeout" })], baseline, diff).verdicts[0]?.verdict).toBe("failed");
    // A failed gate that is not required does not fail the round.
    expect(judgeRound([now({ gate_id: "build", required: false })], baseline, diff).passed).toBe(true);
    // The own checks of the orchestrator.
    expect(judgeRound([], [], { ...diff, files: [] })).toMatchObject({ passed: false, verdicts: [{ gate_id: EMPTY_DIFF_GATE, verdict: "failed" }, { verdict: "passed" }, { verdict: "passed" }] });
    const big: DiffFile[] = [{ path: "a", status: "added", added: 4000, removed: 1001, binary: false }];
    expect(judgeRound([], [], { ...diff, files: big })).toMatchObject({ passed: false, verdicts: [{ verdict: "passed" }, { gate_id: DIFF_SIZE_GATE, verdict: "failed" }, { verdict: "passed" }] });
    expect(judgeRound([], [], { ...diff, files: [{ path: "a", status: "added", added: 4000, removed: 1000, binary: false }] }).passed).toBe(true);
    // The runner gives line counts for binary files too, and they count.
    const binary: DiffFile[] = [...FILES, { path: "assets/logo.bin", status: "added", added: MAX_DIFF_LINES, removed: 0, binary: true }];
    expect(judgeRound([], [], { ...diff, files: binary }).verdicts.find((v) => v.gate_id === DIFF_SIZE_GATE)?.verdict).toBe("failed");
    const truncated = judgeRound([], [], { ...diff, truncated: true });
    expect(truncated.passed).toBe(false);
    expect(truncated.verdicts.at(-1)).toEqual({ gate_id: DIFF_TRUNCATED_GATE, required: true, verdict: "failed", new_failures: [], fixed: [] });
  });

  it("runs a junit gate through the engine: a baseline failure does not block, a new one does", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "failed", exit_code: 1, failing_tests: ["t::old"] }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1, failing_tests: ["t::new", "t::old"] }]);
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("- new failing tests: t::new");
    h.result(fix);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2, [{ status: "failed", exit_code: 1, failing_tests: ["t::old"] }]);
    expect(h.run(run.id)).toMatchObject({ stage: "review", gates_passed: true });
  });

  it("does not block on a gate that was already broken on the baseline", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "failed", exit_code: 1 }]);
    expect(h.run(run.id).stage).toBe("implement");
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    expect(h.run(run.id)).toMatchObject({ stage: "review", gates_passed: true });
    expect(h.orchestrator.evidence(run.id).latest?.verdicts?.[0]).toMatchObject({ gate_id: "test", verdict: "baseline_broken" });
  });

  it("says that nothing was checked when every required gate failed before the change too", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "failed", exit_code: 1 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", gates_passed: true, gates_checked: "none" });
    expect(prBody(h.orchestrator.evidence(run.id), h.run(run.id), true)).toContain("**No required gate checked this change**: test failed before the change too.");
  });

  it("marks a run that an older server stored as not checked, once at the start", () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-unchecked-"));
    dirs.push(dir);
    const h = new Harness(join(dir, "brt.db"));
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "failed", exit_code: 1 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    const old = { ...h.run(run.id) };
    delete old.gates_checked;
    h.store.updateRun(old);
    expect(h.run(run.id).gates_checked).toBeUndefined();
    h.restart({}, true);
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", gates_passed: true, gates_checked: "none" });
  });

  it("says that only a part was checked when one of two required gates is broken on the base", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{}, { gate_id: "lint", status: "failed", exit_code: 1 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{}, { gate_id: "lint", status: "failed", exit_code: 1 }]);
    expect(h.run(run.id)).toMatchObject({ stage: "review", gates_passed: true, gates_checked: "part" });
    expect(prBody(h.orchestrator.evidence(run.id), h.run(run.id), true)).toContain("Not all of this change was checked: lint failed before the change too.");
  });

  it("does not limit the check to a part for old failures of a gate in which other tests pass", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    const old = { status: "failed", exit_code: 1, failing_tests: ["t::old"], tests_total: 5, tests_passed: 4 } as const;
    gatesRound(h, run.id, 0, [{ ...old, failing_tests: ["t::old"] }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ ...old, failing_tests: ["t::old"] }]);
    expect(h.run(run.id)).toMatchObject({ stage: "review", gates_passed: true });
    expect(h.run(run.id)).not.toHaveProperty("gates_checked", expect.anything());
  });

  it("starts no fix round for new failing names when no test passes with or without the change", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "failed", exit_code: 1, failing_tests: ["t::a"], tests_total: 1, tests_passed: 0 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1, failing_tests: ["t::a", "t::b"], tests_total: 2, tests_passed: 0 }]);
    h.none("session.send");
    expect(h.run(run.id)).toMatchObject({ stage: "review", fix_rounds: 0, gates_checked: "none" });
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.latest?.verdicts?.[0]).toMatchObject({ verdict: "baseline_broken", new_failures: ["t::b"] });
    expect(prBody(pack, h.run(run.id), true)).not.toContain("New failing tests");
  });

  it("still sends new failures to a fix round when a test passes now", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "failed", exit_code: 1, failing_tests: ["t::a"], tests_total: 1, tests_passed: 0 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1, failing_tests: ["t::b"], tests_total: 2, tests_passed: 1 }]);
    expect(h.take("session.send").command).toMatchObject({ text: expect.stringContaining("t::b") });
  });

  it("asks the person when a fix round changed nothing, and goes on when it changed something", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    const failing = [{ status: "failed", exit_code: 1 }] as const;
    gatesRound(h, run.id, 1, [...failing]);
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2, [...failing]);
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 3, [...failing], { tree: "tree2" });
    h.none("session.send");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", fix_rounds: 2, attention_reason: "the gates still fail, and the last fix round changed nothing: test" });
  });

  it("asks the person about a change that is too large after its review, and never tells the session to make it smaller", () => {
    const big: DiffFile[] = [{ path: "gen.ts", status: "added", added: 6000, removed: 0, binary: false }];
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }], { files: big });
    const fix = h.take("session.send");
    expect(JSON.stringify(fix.command)).not.toMatch(/smaller|changed lines/);
    h.result(fix);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2, [{}], { files: big });
    h.none("session.send");
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id)).toMatchObject({
      state: "needs_attention",
      gates_passed: false,
      attention_reason:
        "large change: 6,000 changed lines in 1 file, more than the limit of 5,000 lines. Decide whether this size is right: approve it anyway, or request changes. The required gates of the repo passed. The review found no blocker",
    });
    h.none("run.deliver");
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree2" })).toThrow("the change is over the size limit");
    expect(h.run(run.id).only_too_large).toBe(true);

    h.orchestrator.sendMessage(run.id, "Leave the generated file out.");
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 3);
    closeReview(h, run.id, review(h, run.id, 2, reviewText()));
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", gates_passed: true });
    expect(evidenceWarnings(h.orchestrator.evidence(run.id), h.run(run.id)).map((w) => w.kind)).toContain("change_got_smaller");
  });

  it("names fewer passed tests with both numbers in the change request, and a changed environment in the evidence", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ tests_total: 10, tests_passed: 10 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    const environments = [{ folder: ".venv", files: ["lib/a.py"] }];
    gatesRound(h, run.id, 1, [{ tests_total: 10, tests_passed: 1 }], { environments });
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", gates_passed: true });
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.environments).toEqual(environments);
    expect(evidenceWarnings(pack, h.run(run.id)).map((w) => w.kind)).toEqual(expect.arrayContaining(["fewer_tests_passed", "environment_changed"]));
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree1" });
    expect((h.take("run.deliver").command as { pr_body: string }).pr_body).toContain("Fewer tests passed than before the change: test 1 of 10, before 10 of 10.");
  });

  it("says in the change request that a person approved the size, not failed gates", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ tests_total: 3, tests_passed: 0 }], { files: [{ path: "gen.ts", status: "added", added: 6000, removed: 0, binary: false }] });
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", gates_passed: false, gates_checked: "none", only_too_large: true });
    h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: "tree1" });
    const { pr_body } = h.take("run.deliver").command as { pr_body: string };
    expect(pr_body).toContain("The human approved this change although it is over the size limit.");
    expect(pr_body).toContain("**No required gate checked this change**: test skipped every test.");
    expect(pr_body).not.toContain("the gates did not pass");
  });

  it("does not say that gates still fail when they passed before a review fix that changed nothing", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    closeReview(h, run.id, review(h, run.id, 1, "```json\n" + JSON.stringify({ summary: "x", findings: [{ severity: "blocker", title: "b", detail: "d" }] }) + "\n```"));
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2, [{ status: "failed", exit_code: 1 }], { tree: "tree1" });
    expect(h.run(run.id).attention_reason).toBe("the last fix round changed nothing, and gates that did not fail in round 1 fail now on the same change: test");
  });

  it("keeps what the last round checked when new work starts, and repairs an old value at every start", () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-checked-"));
    dirs.push(dir);
    const h = new Harness(join(dir, "brt.db"));
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ tests_total: 3, tests_passed: 0 }]);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    h.orchestrator.sendMessage(run.id, "One more thing.");
    h.result(h.take("session.send"));
    expect(h.run(run.id)).toMatchObject({ gates_passed: false, gates_checked: "none" });
    const { gates_checked: _old, ...without } = h.run(run.id);
    expect(_old).toBe("none");
    for (const stored of [without, { ...without, gates_checked: "part" as const }]) {
      h.restart({}, true);
      h.store.updateRun(stored);
      h.restart({}, true);
      expect(h.run(run.id).gates_checked).toBe("none");
    }
  });

  it("fails a round with a gate that could not finish", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "error", exit_code: null, error: "no junit file", output_tail: "" }]);
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("- it could not finish: no junit file\n- exit code: none");
    expect(h.run(run.id)).toMatchObject({ stage: "fix", gates_passed: false });
  });

  it("passes a repo without gates on the diff checks alone and says so in the evidence", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [], { configured: false });
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [], { configured: false });
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    const pack = h.orchestrator.evidence(run.id);
    expect(pack).toMatchObject({ gates_configured: false, gates_passed: true });
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    const deliver = h.take("run.deliver");
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.pr_body).toContain("No gates are configured for this repo, so nothing mechanical checked this change.");
  });

  it("fails a round with an empty diff and tells the session when its turn gave no valid report", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, "Done.");
    gatesRound(h, run.id, 1, [{}], { files: [] });
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("The change is empty");
    expect(fix.command.text).not.toContain("Gate test");
    expect(h.run(run.id)).toMatchObject({ gates_passed: false, fix_rounds: 1 });
  });

  it("sends an empty change after a turn that ended well with a report to the human, with no fix round and no review", () => {
    const h = new Harness();
    const run = h.createTicket({ instructions: "Verify whether the ticket is done." });
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    const answer = { summary: "Nothing to change: the work is on the existing branch.", commit_subject: "verify the ticket", open_decisions: [] };
    turn(h, run.id, IMPL, reportText(answer));
    gatesRound(h, run.id, 1, [{}], { files: [] });

    h.none("session.send");
    h.none("session.start");
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate", gates_passed: false, fix_rounds: 0, nothing_to_change: true });
    expect(lastState(h, run.id)).toEqual({ type: "run.state_changed", state: "to_evaluate", reason: NOTHING_TO_CHANGE_REASON });
    expect(h.stages(run.id).slice(-3)).toEqual(["+gates1", "-gates1:failed", "+evaluate"]);
    expect(h.events(run.id).findLast((e) => e.type === "stage.ended")).toMatchObject({ reason: NOTHING_TO_CHANGE_REASON });
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.report).toMatchObject({ summary: answer.summary });
    expect(pack.latest?.verdicts).toContainEqual({ gate_id: EMPTY_DIFF_GATE, required: true, verdict: "failed", new_failures: [], fixed: [] });

    for (const override of [false, true]) {
      expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override, tree: h.tree(run.id) })).toThrow(EMPTY_CHANGE_REFUSAL);
    }
    h.none("run.deliver");

    h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Make the change on a new branch.", override: false });
    const send = h.take("session.send");
    if (send.command.type !== "session.send") throw new Error("not session.send");
    expect(send.command.text).toContain("Make the change on a new branch.");
    expect(h.run(run.id)).not.toHaveProperty("nothing_to_change");
    h.result(send);
    turn(h, run.id, IMPL, reportText(answer));
    gatesRound(h, run.id, 2, [{}], { files: [] });
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", fix_rounds: 0, nothing_to_change: true });

    h.orchestrator.evaluate(run.id, { decision: "discard", text: "Nothing to change.", override: false });
    h.result(h.take("run.stop"));
    h.none("run.deliver");
    expect(h.run(run.id).state).toBe("discarded");
    expect(h.events(run.id).find((e) => e.type === "evaluation.recorded" && e.decision === "discard")).toMatchObject({ text: "Nothing to change." });
  });

  it("keeps the fix round for an empty change when the implement session worked without a prompt after its report", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    gatesRound(h, run.id, 1, [{}], { files: [] });
    gatesRound(h, run.id, 2, [{}], { files: [] });
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("The change is empty");
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "fix", fix_rounds: 1 });
    expect(h.run(run.id)).not.toHaveProperty("nothing_to_change");
  });

  it("sends review blockers back once, then needs attention when they remain", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    closeReview(h, run.id, review(h, run.id, 1, reviewText([blocker])));

    const back = h.take("session.send");
    expect(back.command_id).toBe(`${run.id}:review-fix:1`);
    if (back.command.type !== "session.send") throw new Error("not session.send");
    expect(back.command.text).toContain("- flag is ignored (src/cli.ts:40): the flag is parsed but never read");
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "fix", fix_rounds: 0 });
    h.result(back);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2);
    closeReview(h, run.id, review(h, run.id, 2, reviewText([blocker])));
    h.none("session.send");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the reviewer still found 1 blocker(s) after 1 round(s) of fixes" });
    const parsed = h.events(run.id).filter((e) => e.type === "review.parsed");
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toMatchObject({ blockers: [{ title: "flag is ignored" }] });
    expect(h.orchestrator.evidence(run.id).blockers_sent_to_fix).toEqual([{ fix: 1, review: 1, blockers: [blocker], later_reviews: [{ review: 2, blockers: 1 }], same_tree: false }]);
  });

  it("needs attention when the review has no valid report", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    const sid = review(h, run.id, 1, "```json\n{ not json\n```");
    closeReview(h, run.id, sid);
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the review gave no valid report: the json block of the last message is not valid JSON" });
    expect(h.orchestrator.evidence(run.id).report_problems).toEqual(["the json block of the last message is not valid JSON"]);
  });

  it("reads a report that quotes a code block, of the review and of the implement session", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    const quote = "it gives\n```json\n{}\n```\nand not\n```ts\nif (a) { b(); }```";
    turn(h, run.id, IMPL, fence({ summary: quote, commit_subject: "fix the flag" }));
    expect(h.events(run.id).find((e) => e.type === "report.parsed")).toMatchObject({ report: { summary: quote } });
    gatesRound(h, run.id, 1);
    const sid = review(h, run.id, 1, reviewText([{ ...blocker, detail: quote }]));
    closeReview(h, run.id, sid);
    expect(h.events(run.id).find((e) => e.type === "review.parsed")).toMatchObject({ blockers: [{ title: blocker.title }] });
  });

  it("records a missing report of the implement session and goes on", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, "I am done.");
    expect(h.events(run.id).find((e) => e.type === "report.parsed")).toEqual({ type: "report.parsed", problem: "the last message has no fenced json block" });
    expect(h.run(run.id).stage).toBe("gates");
    turn(h, run.id, IMPL, fence({ summary: "" }));
    expect(h.events(run.id).findLast((e) => e.type === "report.parsed")).toMatchObject({ problem: expect.stringContaining("expected shape") });
  });

  it("sends request_changes to the implement session, then runs gates and review again", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    expect(() => h.orchestrator.evaluate(run.id, { decision: "request_changes", override: false })).toThrow("request_changes needs a text");
    h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Also update the README.", override: false });
    const send = h.take("session.send");
    expect(send.command_id).toBe(`${run.id}:implement:2`);
    if (send.command.type !== "session.send") throw new Error("not session.send");
    expect(send.command.text).toContain("The human who evaluates this run asks for changes:\n\nAlso update the README.");
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "implement" });
    expect(h.events(run.id).find((e) => e.type === "evaluation.recorded")).toEqual({ type: "evaluation.recorded", decision: "request_changes", text: "Also update the README.", override: false });
    h.result(send);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2);
    closeReview(h, run.id, review(h, run.id, 2, reviewText()));
    expect(h.run(run.id).state).toBe("to_evaluate");
  });

  it("gives each review every request and message of the person so far, oldest first, also after a restart", () => {
    const h = fileHarness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    const reviews = () => h.sent.flatMap((f) => (f.type === "command" && f.command.type === "session.start" && f.command.prompt.startsWith("Review a change") ? [f.command.prompt] : []));
    const lead = "The human who evaluates this run wrote the texts below";
    expect(reviews().at(-1)).not.toContain(lead);

    h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Use the nearest value, not the default.", override: false });
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2);
    closeReview(h, run.id, review(h, run.id, 2, reviewText()));
    expect(reviews().at(-1)).toContain(lead);
    expect(reviews().at(-1)).toContain("```text\nUse the nearest value, not the default.\n```");

    h.orchestrator.sendMessage(run.id, "Use 60 then.");
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 3);
    const both = reviews().at(-1) ?? "";
    expect(both.indexOf("Use the nearest value")).toBeGreaterThan(both.indexOf("=====END ISSUE DATA====="));
    expect(both.indexOf("Use 60 then.")).toBeGreaterThan(both.indexOf("Use the nearest value"));
    expect(both.split("Use 60 then.")).toHaveLength(2);

    h.restart();
    h.connect();
    expect(reviews().at(-1)).toBe(both);
  });

  it("sets waits_since when a ticket run starts to wait, keeps it through a usage update and a restart, and renews it at the next wait", async () => {
    const h = fileHarness();
    const run = h.createTicket();
    expect(h.run(run.id).waits_since).toBeUndefined();
    toEvaluate(h, run.id);
    const stateTs = () => h.store.eventsAfter(run.id, 0).findLast((e) => e.envelope.event.type === "run.state_changed")?.envelope.ts;
    const waiting = h.run(run.id);
    expect(waiting.waits_since).toBe(stateTs());
    expect(waiting.worked_ms).toBeGreaterThanOrEqual(0);
    expect(waiting.works_since).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 5));
    h.emit(run.id, { type: "usage.updated", usage: { input_tokens: 99, output_tokens: 99, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5 } }, IMPL);
    const used = h.run(run.id);
    expect(used.usage?.input_tokens).toBeGreaterThanOrEqual(99);
    expect(used.updated_at).not.toBe(waiting.updated_at);
    expect(used).toMatchObject({ state: "to_evaluate", waits_since: waiting.waits_since });

    h.restart();
    h.connect();
    expect(h.run(run.id).waits_since).toBe(waiting.waits_since);

    h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Also update the README.", override: false });
    h.result(h.take("session.send"));
    expect(h.run(run.id).state).toBe("running");
    expect(h.run(run.id).waits_since).toBeUndefined();
    expect(h.run(run.id)).toMatchObject({ worked_ms: waiting.worked_ms, works_since: stateTs() });
    await new Promise((resolve) => setTimeout(resolve, 5));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2);
    closeReview(h, run.id, review(h, run.id, 2, reviewText()));
    const again = h.run(run.id);
    expect(again.state).toBe("to_evaluate");
    expect(again.waits_since).toBe(stateTs());
    expect((again.waits_since ?? "") > (waiting.waits_since ?? "")).toBe(true);
  });

  it("lets a human message from needs_attention reset the fix rounds and run the gates again", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText(), "max_turns");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the turn of the implement session ended with outcome max_turns" });
    h.orchestrator.sendMessage(run.id, "Continue, the parser is in src/args.ts.");
    const send = h.take("session.send");
    if (send.command.type !== "session.send") throw new Error("not session.send");
    expect(send.command.text.startsWith("Continue, the parser is in src/args.ts.\n\nEnd your last message")).toBe(true);
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "implement" });
    expect(h.run(run.id).attention_reason).toBeUndefined();
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    expect(h.run(run.id).stage).toBe("review");

  });

  it("refuses a human message while the run works, in every stage", () => {
    const h = new Harness();
    const run = h.createTicket();
    const refused = (): void => {
      expect(h.run(run.id).state).toBe("running");
      expect(() => h.orchestrator.sendMessage(run.id, "also rename foo")).toThrow("The run is working. Interrupt it first, or wait until it needs you.");
      h.none("session.send");
    };
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    refused();
    turn(h, run.id, IMPL, reportText());
    expect(h.run(run.id).stage).toBe("gates");
    refused();
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    expect(h.run(run.id).stage).toBe("fix");
    h.result(h.take("session.send"));
    refused();
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2);
    expect(h.run(run.id).stage).toBe("review");
    refused();
    expect(h.events(run.id).filter((e) => e.type === "message.user" && e.source === "human")).toEqual([]);
  });

  it("needs attention when the user interrupts the implement turn", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    h.orchestrator.interrupt(run.id);
    expect(h.take("session.interrupt").command).toEqual({ type: "session.interrupt", run_id: run.id, session_id: IMPL });
    turn(h, run.id, IMPL, undefined, "interrupted");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "interrupted by the user" });
  });

  it("refuses to approve without passed gates, and records an override", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText(), "error");
    expect(h.run(run.id).state).toBe("needs_attention");
    const noTree = "There is no captured change to deliver. Let the gates run once.";
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) })).toThrow(noTree);
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id) })).toThrow(noTree);

    h.orchestrator.sendMessage(run.id, "Go on.");
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText(), "error");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", gates_passed: false });
    expect(h.run(run.id).attention_reason).toContain(UNCAPTURED_NOTE);
    expect(h.orchestrator.evidence(run.id)).toMatchObject({ gates_passed: false, tree: "tree1" });
    expect(h.orchestrator.evidence(run.id).report_problems).toContain(UNCAPTURED_NOTE);
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) })).toThrow("the gates did not pass");
    h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id) });
    expect(h.events(run.id).find((e) => e.type === "evaluation.recorded")).toEqual({ type: "evaluation.recorded", decision: "approve", override: true, tree: "tree1" });
    const deliver = h.take("run.deliver");
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.tree).toBe("tree1");
    expect(h.run(run.id).attention_reason).toBe(UNCAPTURED_NOTE);
    expect(deliver.command.pr_body).toContain("The human approved this change although the gates did not pass.");
    expect(h.run(run.id).state).toBe("delivering");
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id) })).toThrow("run is delivering");
  });

  it("needs attention when delivery fails, and approve again retries it", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    h.result(h.take("run.deliver"));
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", commit_sha: "c0ffee", failed_step: "push", error: "remote rejected" });
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "delivery failed at the step push: remote rejected" });
    expect(h.orchestrator.evidence(run.id).delivery).toEqual({ ok: false, commit_sha: "c0ffee", failed_step: "push", error: "remote rejected" });

    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    const again = h.take("run.deliver");
    expect(again.command_id).toBe(`${run.id}:deliver:2`);
    h.result(again);
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "c0ffee", pr_url: "https://github.com/acme/solar/pull/1" });
    expect(h.run(run.id)).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/1" });
  });

  it("needs attention when the runner refuses run.deliver", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    h.result(h.take("run.deliver"), false, "gh is not logged in");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the runner refused run.deliver: gh is not logged in" });
  });

  it("interrupts the session and needs attention when the cost goes over the limit", () => {
    const h = new Harness();
    const run = h.createTicket({ limits: { max_cost_usd: 1 } });
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    const usage = (cost: number) => ({ type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost } }) as const;
    h.emit(run.id, usage(0.9), IMPL);
    h.none("session.interrupt");
    h.emit(run.id, usage(1.2), IMPL);
    expect(h.take("session.interrupt").command).toEqual({ type: "session.interrupt", run_id: run.id, session_id: IMPL });
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the cost limit of $1.00 is reached" });
    turn(h, run.id, IMPL, reportText(), "interrupted");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", stage: "implement" });
    h.none("gates.run");
    const limit = "The cost limit of $1.00 is reached. Evaluate the run or discard it.";
    expect(() => h.orchestrator.sendMessage(run.id, "go on")).toThrow(limit);
    expect(() => h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "more", override: false })).toThrow(limit);
    const states = (): number => h.events(run.id).filter((e) => e.type === "run.state_changed").length;
    const before = states();
    h.emit(run.id, usage(1.4), IMPL);
    h.emit(run.id, usage(1.5), IMPL);
    expect(states()).toBe(before);
    h.none("session.interrupt");
    h.orchestrator.evaluate(run.id, { decision: "discard", override: false });
    expect(h.take("run.stop").command.type).toBe("run.stop");
  });

  it("keeps the incomplete mark of a cut turn in the run usage", () => {
    const h = new Harness();
    const run = h.createTicket({ limits: { max_cost_usd: 1 } });
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    h.emit(run.id, { type: "usage.updated", usage: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5 } }, IMPL);
    expect(h.run(run.id).usage).not.toHaveProperty("incomplete");
    h.emit(run.id, { type: "usage.updated", usage: { input_tokens: 14, output_tokens: 22, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5, incomplete: true } }, IMPL);
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "claude exited with code 1" }, IMPL);
    expect(h.run(run.id).usage).toEqual({ input_tokens: 14, output_tokens: 22, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5, incomplete: true });
  });

  it("marks the usage incomplete when a session ends with a turn open and no usage of that turn", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    const total = { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5 };
    prompt(h, run.id, IMPL);
    h.emit(run.id, { type: "usage.updated", usage: total }, IMPL);
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    h.take("gates.run");
    prompt(h, run.id, IMPL, "go on");
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "the runner restarted" }, IMPL);
    expect(h.run(run.id).usage).toEqual({ ...total, incomplete: true });
  });

  it("keeps the usage complete when a session ends between turns", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    const total = { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 0.5 };
    prompt(h, run.id, IMPL);
    h.emit(run.id, { type: "message.assistant", text: reportText() }, IMPL);
    h.emit(run.id, { type: "usage.updated", usage: total }, IMPL);
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "the runner restarted" }, IMPL);
    expect(h.run(run.id).usage).toEqual(total);
  });

  describe("what a session may spend of the run limit", () => {
    const usage = (cost: number) => ({ type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost } }) as const;
    const budgetOf = (frame: CommandFrame) => (frame.command.type === "session.start" ? frame.command.limits.max_cost_usd : undefined);
    const impl2 = { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" } as const;
    const reviewing2 = (h: Harness, runId: string): string => {
      const command = h.take("session.start");
      h.result(command);
      h.emit(runId, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev2");
      h.emit(runId, usage(0.5), "s-rev2");
      return "s-rev2";
    };

    // A run of $5 whose implement turn cost `spent`, with its gates passed.
    function implemented(h: Harness, spent: number): Run {
      const run = h.createTicket({ limits: { max_cost_usd: 5 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      expect(budgetOf(startImplement(h, run.id))).toBe(5);
      h.emit(run.id, usage(spent), IMPL);
      turn(h, run.id, IMPL, reportText());
      gatesRound(h, run.id, 1);
      return run;
    }

    function reviewing(h: Harness, runId: string, cost: number): string {
      const command = h.take("session.start");
      h.result(command);
      h.emit(runId, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev1");
      h.emit(runId, usage(cost), "s-rev1");
      return "s-rev1";
    }

    it("gives the review and the next implement session only what is left", () => {
      const h = new Harness();
      const run = implemented(h, 2);
      const review = h.take("session.start");
      expect(budgetOf(review)).toBe(3);
      h.result(review);
      h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev1");
      h.emit(run.id, usage(1), "s-rev1");
      turn(h, run.id, "s-rev1", reviewText([blocker]));
      // The first implement session may still spend $3 of its own budget, and the run has $2.
      h.none("session.send");
      expect(budgetOf(h.take("session.start"))).toBe(2);
    });

    it("keeps the implement session while no other session spent", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 5 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      h.emit(run.id, usage(2), IMPL);
      turn(h, run.id, IMPL, reportText());
      gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
      expect(h.take("session.send").command).toMatchObject({ session_id: IMPL });
      h.none("session.start");
    });

    // The review finds a blocker: the fix round needs a new implement session, the first one may spend too much.
    function fixRound(h: Harness): { run: Run; command: Extract<Command, { type: "session.start" }> } {
      const run = implemented(h, 2);
      reviewing(h, run.id, 1);
      turn(h, run.id, "s-rev1", reviewText([blocker]));
      const frame = h.take("session.start");
      if (frame.command.type !== "session.start") throw new Error("not session.start");
      return { run, command: frame.command };
    }
    const warnings = (h: Harness, runId: string) => h.store.eventsAfter(runId, 0).flatMap(({ envelope: { event } }) => (event.type === "log" && event.level === "warn" ? [event.message] : []));

    it("asks a runner that can to go on with the conversation, with what a live session would be sent", () => {
      const h = new Harness();
      h.capabilities = ["ticket", "resume_session"];
      h.connect(h.conn);
      const { run, command } = fixRound(h);
      expect(command.resume?.session_id).toBe(IMPL);
      expect(command.resume?.prompt).toContain(blocker.title);
      // The full instruction goes along, for a runner that cannot load the conversation.
      expect(command.prompt).toContain(blocker.title);
      expect(command.prompt.length).toBeGreaterThan(command.resume?.prompt.length ?? Infinity);
      expect(warnings(h, run.id)).toEqual([]);
    });

    it("gives a runner that cannot go on the full instruction, and says so", () => {
      const h = new Harness();
      const { run, command } = fixRound(h);
      expect(command.resume).toBeUndefined();
      expect(warnings(h, run.id)).toEqual([expect.stringContaining("cannot go on with an earlier conversation")]);
    });

    describe("a new implement session", () => {
      // The implement sessions that the runner was never told to end, after each command.
      function liveAfterEach(h: Harness, started: string[]): number[] {
        const live = new Set<string>();
        return h.sent.flatMap((frame) => {
          if (frame.type !== "command") return [];
          if (frame.command.type === "session.end") live.delete(frame.command.session_id);
          if (frame.command.type === "session.start" && frame.command.stage === "implement") live.add(started.shift() ?? "");
          return [live.size];
        });
      }
      const oneAtATime = (h: Harness, started: string[]) => expect(Math.max(...liveAfterEach(h, started))).toBe(1);

      it("ends the one before it first: after a review, a request for changes, and with background work of the old one", () => {
        const h = new Harness();
        const { run, command } = fixRound(h);
        expect(command.stage).toBe("implement");
        oneAtATime(h, [IMPL, "s-impl2"]);
        h.emit(run.id, impl2, "s-impl2");
        turn(h, run.id, "s-impl2", reportText());
        // A turn without a prompt: a background agent of the old session finished before the end reached it.
        h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
        gatesRound(h, run.id, 2);
        turn(h, run.id, reviewing2(h, run.id), reviewText());
        h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "rename the flag", override: false });
        expect(h.take("session.start").command).toMatchObject({ stage: "implement" });
        oneAtATime(h, [IMPL, "s-impl2", "s-impl3"]);
      });

      // The connection dropped after the step was stored, before the runner saw either command.
      it.each(["reconnect", "restart"])("sends the end again before the start after a %s", (how) => {
        const h = how === "restart" ? fileHarness() : new Harness();
        const { run } = fixRound(h);
        if (how === "restart") h.restart();
        else h.disconnect();
        const before = h.sent.length;
        h.conn = h.connect();
        const commands = h.sent.slice(before).flatMap((f) => (f.type === "command" && ((f.command.type === "session.end" && f.command.session_id === IMPL) || f.command.type === "session.start") ? [f.command] : []));
        expect(commands).toMatchObject([{ type: "session.end", session_id: IMPL }, { type: "session.start", stage: "implement" }]);
        expect(h.run(run.id).state).toBe("running");
      });

      it("sends the end of an earlier session again when the new one already works", () => {
        const h = new Harness();
        const { run } = fixRound(h);
        h.emit(run.id, impl2, "s-impl2");
        h.disconnect();
        const before = h.sent.length;
        h.conn = h.connect();
        const ends = h.sent.slice(before).flatMap((f) => (f.type === "command" && f.command.type === "session.end" ? [f.command.session_id] : []));
        expect(ends).toContain(IMPL);
        expect(ends).not.toContain("s-impl2");
      });

      it("counts a replaced session with what it reported, also when a background turn of it was cut", () => {
        const h = new Harness();
        const run = implemented(h, 1);
        turn(h, run.id, reviewing(h, run.id, 0.3), reviewText([blocker]));
        const fix = h.take("session.start");
        expect(budgetOf(fix)).toBe(3.7);
        h.result(fix);
        // As the runner ends a session that had a background turn open: the usage it can tell, marked incomplete.
        h.emit(run.id, { type: "usage.updated", usage: { ...usage(1).usage, incomplete: true } }, IMPL);
        h.emit(run.id, { type: "session.ended", outcome: "closed" }, IMPL);
        h.emit(run.id, impl2, "s-impl2");
        h.emit(run.id, usage(0.4), "s-impl2");
        turn(h, run.id, "s-impl2", reportText());
        gatesRound(h, run.id, 2);
        // $5 without the $1, $0.30 and $0.40 that were reported, as the fix session was given.
        expect(budgetOf(h.take("session.start"))).toBe(3.3);
      });

      it("ends the one before it also after a restart of the server", () => {
        const h = fileHarness();
        const run = implemented(h, 2);
        reviewing(h, run.id, 1);
        h.restart();
        h.conn = h.connect();
        turn(h, run.id, "s-rev1", reviewText([blocker]));
        h.take("session.start");
        expect(h.sent.some((f) => f.type === "command" && f.command.type === "session.end" && f.command.session_id === IMPL)).toBe(true);
      });
    });

    it("counts the whole budget of a session that ended without its cost, and says why nothing starts", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 5 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      const lose = (sid: string) => {
        h.emit(run.id, { type: "session.ended", outcome: "error", reason: "the runner restarted" }, sid);
      };
      prompt(h, run.id, IMPL);
      h.emit(run.id, usage(1), IMPL);
      prompt(h, run.id, IMPL);
      lose(IMPL);
      expect(() => h.orchestrator.sendMessage(run.id, "go on")).toThrow("$1.00 was spent, and up to $4.00 more by sessions that ended without a report of their cost. Raise the limit to $6.00 or more");
      h.orchestrator.updateCostLimit(run.id, 9);
      h.orchestrator.sendMessage(run.id, "go on");
      // $9 without the $1 reported and the $4 that are not known.
      const second = h.take("session.start");
      expect(budgetOf(second)).toBe(4);
      h.result(second);
      h.emit(run.id, impl2, "s-impl2");
      prompt(h, run.id, "s-impl2");
      lose("s-impl2");
      expect(() => h.orchestrator.sendMessage(run.id, "again")).toThrow("Raise the limit to $10.00 or more");
    });

    it("gives a runner that goes on with the conversation only the new words", () => {
      const h = new Harness();
      h.capabilities = ["ticket", "resume_session"];
      h.connect(h.conn);
      const run = implemented(h, 2);
      turn(h, run.id, reviewing(h, run.id, 0.5), reviewText());
      h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "rename the flag", override: false });
      const first = h.take("session.start");
      h.result(first);
      h.emit(run.id, impl2, "s-impl2");
      turn(h, run.id, "s-impl2", reportText());
      gatesRound(h, run.id, 2);
      turn(h, run.id, reviewing2(h, run.id), reviewText());
      h.orchestrator.sendMessage(run.id, "add a test");
      const frames = h.sent.flatMap((f) => (f.type === "command" && f.command.type === "session.start" && f.command.stage === "implement" ? [f.command] : []));
      const last = frames.at(-1);
      expect(last?.resume?.prompt).toContain("add a test");
      expect(last?.resume?.prompt).not.toContain("rename the flag");
      expect(last?.prompt).toContain("rename the flag");
    });

    it("does not count unknown cost against a workspace run, which cannot raise its limit", () => {
      const facts = emptyFacts();
      facts.session_others.set("a", 0);
      facts.usage.set("a", { ...usage(1).usage, incomplete: true });
      expect(moneyLeft(5, facts)).toBeUndefined();
      facts.workspace = { repos: [] } as unknown as typeof facts.workspace;
      expect(moneyLeft(5, facts)).toBe(4);
    });

    it.each([
      ["an implement session ended in a prompted turn", "implement", true, undefined],
      ["an implement session ended after its turn", "implement", false, 4],
      ["a review session ended after its turn", "review", false, 4],
    ])("counts the whole budget only where a turn can be missing: %s", (_name, stage, open, left) => {
      const facts = emptyFacts();
      const fold = (event: Event) => foldFacts(facts, { v: 1, run_id: "r", machine_id: "m1", session_id: "a", agent_id: null, seq: ++seq, ts: "2026-01-01T00:00:00.000Z", origin: "runner", event });
      let seq = 0;
      fold({ type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: stage as "implement" | "review" });
      fold({ type: "message.user", text: "go", source: "orchestrator" });
      fold(usage(1));
      if (!open) fold({ type: "turn.ended", outcome: "success" });
      // As after a background turn that was cut.
      fold({ type: "usage.updated", usage: { ...usage(1).usage, incomplete: true } });
      fold({ type: "session.ended", outcome: "closed" });
      expect(moneyLeft(5, facts)).toBe(left);
    });

    it("does not give a new session what a turn that is still open may spend", () => {
      const facts = emptyFacts();
      facts.live = new Set(["a"]);
      facts.open_turns.set("a", 1);
      facts.session_others.set("a", 0);
      facts.usage.set("a", usage(1).usage);
      facts.session_budget.set("a", 3);
      // $5 without the $1 spent and the $2 the open session may still spend.
      expect(moneyLeft(5, facts)).toBe(2);
      facts.open_turns.set("a", 0);
      expect(moneyLeft(5, facts)).toBe(4);
    });

    it("stops the run before a review it has too little money for", () => {
      const h = new Harness();
      const run = implemented(h, 4.9);
      h.none("session.start");
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "less than $0.25 is left of the cost limit of $5.00", cost_limit_reached: true });
    });

    it("refuses a raise that leaves too little for a session, and takes one that does not", () => {
      const h = new Harness();
      const run = implemented(h, 4.9);
      expect(() => h.orchestrator.updateCostLimit(run.id, 5.1)).toThrow("Set $5.90 or more");
      h.orchestrator.updateCostLimit(run.id, 6);
      expect(budgetOf(h.take("session.start"))).toBe(1.1);
    });

    it("refuses a message and a request for changes when less than a session needs is left", () => {
      const h = new Harness();
      const run = implemented(h, 4);
      const sid = reviewing(h, run.id, 0.9);
      turn(h, run.id, sid, reviewText());
      expect(h.run(run.id).state).toBe("to_evaluate");
      expect(() => h.orchestrator.sendMessage(run.id, "one more thing")).toThrow("Less than $0.25 is left of the cost limit of $5.00");
      expect(() => h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Rename the flag.", override: false })).toThrow("Less than $0.25 is left of the cost limit of $5.00");
    });
  });

  describe("cost limit change", () => {
    const usage = (cost: number) => ({ type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost } }) as const;
    const changes = (h: Harness, runId: string) => h.events(runId).filter((e) => e.type === "cost_limit.changed");

    function stoppedAtLimit(h: Harness): Run {
      const run = h.createTicket({ limits: { max_cost_usd: 1 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      prompt(h, run.id, IMPL);
      h.emit(run.id, usage(1.2), IMPL);
      h.take("session.interrupt");
      h.emit(run.id, { type: "turn.ended", outcome: "interrupted" }, IMPL);
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the cost limit of $1.00 is reached" });
      return run;
    }

    it("raises the limit of a run the limit stopped: records the change, ends the old session and goes on in a new one", () => {
      const h = new Harness();
      const run = stoppedAtLimit(h);
      const updated = h.orchestrator.updateCostLimit(run.id, 3, { actor: { login: "0123abcd" }, check: () => {} });
      expect(h.store.accessLog().at(-1)).toMatchObject({ action: "run.cost-limit", target: `run ${run.id}`, detail: ["3 USD"] });
      expect(changes(h, run.id)).toEqual([{ type: "cost_limit.changed", from: 1, to: 3, spent: 1.2, by: { login: "0123abcd" } }]);
      expect(updated).toMatchObject({ state: "running", stage: "implement", limits: { max_cost_usd: 3 } });
      expect(updated.attention_reason).toBeUndefined();
      expect(h.take("session.end").command).toEqual({ type: "session.end", run_id: run.id, session_id: IMPL });
      const start = h.take("session.start");
      expect(start.command_id).toBe(`${run.id}:implement:2`);
      expect(start.command).toMatchObject({ stage: "implement", read_only: false, limits: { max_cost_usd: 1.8 } });
      expect(start.command.type === "session.start" && start.command.prompt).toContain("The human raised the limit.");
      h.none("session.send");
      h.result(start);
      h.emit(run.id, { type: "session.ended", outcome: "closed" }, IMPL);
      expect(h.run(run.id).state).toBe("running");
      const next = "s-impl2";
      h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, next);
      turn(h, run.id, next, reportText());
      expect(h.take("gates.run").command).toMatchObject({ round: 1 });
      // The new limit holds for the sum over all sessions: 1.2 + 1.9 is over 3.
      h.emit(run.id, usage(1.9), next);
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the cost limit of $3.00 is reached" });
    });

    it("refuses a limit at or under what the run has spent, a running run and a final run, and stores nothing", () => {
      const h = new Harness();
      const run = stoppedAtLimit(h);
      expect(() => h.orchestrator.updateCostLimit(run.id, 1.2)).toThrow("The new limit must be more than the $1.20 the run has already spent.");
      expect(() => h.orchestrator.updateCostLimit(run.id, 0.5)).toThrow("more than the $1.20");
      h.disconnect();
      expect(() => h.orchestrator.updateCostLimit(run.id, 3)).toThrow("machine h is offline");
      h.connect();
      h.orchestrator.updateCostLimit(run.id, 3);
      expect(h.run(run.id).state).toBe("running");
      expect(() => h.orchestrator.updateCostLimit(run.id, 4)).toThrow("The run is working. Interrupt it first, or wait until it needs you.");
      h.orchestrator.stop(run.id);
      h.result(h.take("run.stop"));
      expect(() => h.orchestrator.updateCostLimit(run.id, 5)).toThrow("run is discarded");
      expect(changes(h, run.id)).toHaveLength(1);
    });

    it("changes the limit of a run that waits for the evaluation without sending it back to work", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 10 } });
      toEvaluate(h, run.id);
      const before = h.unread().length;
      // Lower, but above what is spent: the implement session keeps working under its own higher limit.
      expect(h.orchestrator.updateCostLimit(run.id, 5)).toMatchObject({ state: "to_evaluate", limits: { max_cost_usd: 5 } });
      expect(h.unread()).toHaveLength(before);
      expect(h.orchestrator.updateCostLimit(run.id, 5)).toMatchObject({ limits: { max_cost_usd: 5 } });
      expect(changes(h, run.id)).toHaveLength(1);
      // Higher than the limit the implement session started with: the next work goes to a new session.
      expect(h.orchestrator.updateCostLimit(run.id, 20)).toMatchObject({ state: "to_evaluate", limits: { max_cost_usd: 20 } });
      expect(h.take("session.end").command).toEqual({ type: "session.end", run_id: run.id, session_id: IMPL });
      expect(changes(h, run.id).map((e) => e.type === "cost_limit.changed" && [e.from, e.to])).toEqual([
        [10, 5],
        [5, 20],
      ]);
      h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Rename the flag.", override: false });
      h.none("session.send");
      expect(h.take("session.start").command).toMatchObject({ stage: "implement", limits: { max_cost_usd: 20 } });
    });

    it("sets a limit on a queued run that had none and passes it to the sessions", () => {
      const h = new Harness();
      h.disconnect();
      const run = h.createTicket();
      expect(h.orchestrator.updateCostLimit(run.id, 2)).toMatchObject({ state: "queued", limits: { max_cost_usd: 2 } });
      expect(changes(h, run.id)).toEqual([{ type: "cost_limit.changed", to: 2, spent: 0 }]);
      h.connect();
      expect(h.take("run.start").command).toMatchObject({ limits: { max_cost_usd: 2 } });
    });

    it("keeps the new limit after a restart", () => {
      const h = fileHarness();
      const run = stoppedAtLimit(h);
      h.orchestrator.updateCostLimit(run.id, 3);
      h.restart();
      h.connect();
      expect(h.run(run.id).limits).toEqual({ max_cost_usd: 3 });
      expect(h.orchestrator.evidence(run.id)).toBeDefined();
    });

    it("sends the new implement session again after a reconnect and after a restart", () => {
      for (const restart of [false, true]) {
        const h = restart ? fileHarness() : new Harness();
        const run = stoppedAtLimit(h);
        h.orchestrator.updateCostLimit(run.id, 3);
        const id = h.take("session.start").command_id;
        expect(h.events(run.id).findLast((e) => e.type === "stage.started")).toEqual({ type: "stage.started", stage: "implement", round: 2, after_cost_limit: true });
        if (restart) h.restart();
        else h.disconnect();
        h.connect();
        const again = h.take("session.start");
        expect(again.command_id).toBe(id);
        expect(again.command).toMatchObject({ stage: "implement", limits: { max_cost_usd: 1.8 } });
        expect(again.command.type === "session.start" && again.command.prompt).toContain("The human raised the limit.");
        expect(h.run(run.id)).toMatchObject({ state: "running", stage: "implement" });
      }
    });

    it("continues a run stopped at the limit whose events were stored before the cause existed", () => {
      const h = fileHarness();
      const run = stoppedAtLimit(h);
      const db = new DatabaseSync(h.path);
      db.prepare("UPDATE events SET envelope = json_remove(envelope, '$.event.cause') WHERE run_id = ?").run(run.id);
      db.prepare("UPDATE runs SET data = json_remove(data, '$.cost_limit_reached') WHERE id = ?").run(run.id);
      db.close();
      expect(h.events(run.id).findLast((e) => e.type === "run.state_changed")).toEqual({ type: "run.state_changed", state: "needs_attention", reason: "the cost limit of $1.00 is reached" });
      expect(h.run(run.id).cost_limit_reached).toBeUndefined();
      h.restart();
      expect(deriveFacts(h.store.eventsAfter(run.id, 0).map((e) => e.envelope)).cost_stopped).toBe(true);
      h.connect();
      expect(h.orchestrator.updateCostLimit(run.id, 3)).toMatchObject({ state: "running", stage: "implement" });
      expect(h.take("session.start").command).toMatchObject({ stage: "implement", limits: { max_cost_usd: 1.8 } });
    });

    it("refuses a change once the implement session is asked to start while the run is still preparing", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 1 } });
      prepare(h, run.id);
      expect(h.run(run.id)).toMatchObject({ state: "preparing", stage: "baseline" });
      h.orchestrator.updateCostLimit(run.id, 2);
      gatesRound(h, run.id, 0);
      expect(h.take("session.start").command).toMatchObject({ limits: { max_cost_usd: 2 } });
      expect(h.run(run.id)).toMatchObject({ state: "preparing", stage: "implement" });
      expect(() => h.orchestrator.updateCostLimit(run.id, 5)).toThrow("The implement session is starting.");
      expect(changes(h, run.id)).toHaveLength(1);
    });

    it("refuses a change while the interrupted turn is still open", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 1 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      prompt(h, run.id, IMPL);
      h.emit(run.id, usage(1.2), IMPL);
      h.take("session.interrupt");
      expect(() => h.orchestrator.updateCostLimit(run.id, 3)).toThrow("The session is still working.");
      expect(changes(h, run.id)).toEqual([]);
      h.none("session.start");
      h.emit(run.id, { type: "turn.ended", outcome: "interrupted" }, IMPL);
      expect(h.orchestrator.updateCostLimit(run.id, 3).state).toBe("running");
    });

    it("ends a session only when the new limit is above the budget that session started with", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 10 } });
      toEvaluate(h, run.id);
      h.orchestrator.updateCostLimit(run.id, 5);
      h.orchestrator.updateCostLimit(run.id, 8);
      h.none("session.end");
      h.orchestrator.updateCostLimit(run.id, 12);
      expect(h.take("session.end").command).toEqual({ type: "session.end", run_id: run.id, session_id: IMPL });
      h.orchestrator.updateCostLimit(run.id, 15);
      h.none("session.end");
    });

    it("continues the old implement session when the limit is raised back to the budget it started with", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 10 } });
      toEvaluate(h, run.id);
      h.orchestrator.updateCostLimit(run.id, 1);
      h.orchestrator.updateCostLimit(run.id, 10);
      h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Rename the flag.", override: false });
      h.none("session.start");
      expect(h.take("session.send").command).toMatchObject({ session_id: IMPL });
    });

    it("replaces an implement session whose own budget is above a lowered limit", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 10 } });
      toEvaluate(h, run.id);
      h.orchestrator.updateCostLimit(run.id, 4);
      h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Rename the flag.", override: false });
      h.none("session.send");
      expect(h.take("session.start").command).toMatchObject({ stage: "implement", limits: { max_cost_usd: 4 } });
    });

    it("refuses a workspace run", () => {
      const h = new Harness();
      h.disconnect();
      const run = h.createTicket({ workspace: "work", limits: { max_cost_usd: 1 } });
      expect(() => h.orchestrator.updateCostLimit(run.id, 2)).toThrow("A workspace run cannot change its cost limit yet.");
      expect(changes(h, run.id)).toEqual([]);
    });

    it("allows a run created above the cap to stay up to its own limit", () => {
      const h = new Harness();
      h.disconnect();
      const run = h.createTicket({ limits: { max_cost_usd: 50_000 } });
      expect(h.orchestrator.updateCostLimit(run.id, 20_000).limits).toEqual({ max_cost_usd: 20_000 });
      expect(() => h.orchestrator.updateCostLimit(run.id, 30_000)).toThrow("The limit can be at most $20000.");
    });

    it("does not stop a run whose cost equals its limit", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 1 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      h.emit(run.id, usage(1), IMPL);
      h.none("session.interrupt");
      expect(h.run(run.id).state).toBe("running");
      expect(h.run(run.id).cost_limit_reached).toBeUndefined();
    });

    it("only changes the value of a run that needs attention for another reason, even with the cost above the limit", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 1 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      turn(h, run.id, IMPL, reportText(), "error");
      h.emit(run.id, usage(1.5), IMPL);
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the turn of the implement session ended with outcome error" });
      expect(h.run(run.id).cost_limit_reached).toBeUndefined();
      expect(h.orchestrator.updateCostLimit(run.id, 3)).toMatchObject({ state: "needs_attention", limits: { max_cost_usd: 3 } });
      h.none("session.start");
      h.none("session.send");
      h.orchestrator.sendMessage(run.id, "Go on.");
      expect(h.run(run.id).state).toBe("running");
    });

    it("gives the problem of the runner as the reason and as the report problem, not the missing json block", () => {
      const h = new Harness();
      const run = h.createTicket();
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      prompt(h, run.id, IMPL);
      h.emit(run.id, { type: "turn.ended", outcome: "error", problem: "no login" }, IMPL);
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "no login" });
      expect(h.events(run.id).find((e) => e.type === "report.parsed")).toEqual({ type: "report.parsed", problem: "no login" });
    });

    it("refuses to continue a run the limit stopped before it had an implement session", () => {
      const h = new Harness();
      const run = h.createTicket({ limits: { max_cost_usd: 1 } });
      prepare(h, run.id);
      gatesRound(h, run.id, 0);
      h.take("session.start");
      h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
      h.emit(run.id, usage(1.2), "s-rev");
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", cost_limit_reached: true });
      expect(() => h.orchestrator.updateCostLimit(run.id, 3)).toThrow("run has no session yet");
      expect(changes(h, run.id)).toEqual([]);
      // The pipeline refuses it too, not only the runner check of the orchestrator.
      const facts = deriveFacts(h.store.eventsAfter(run.id, 0).map((e) => e.envelope));
      expect(() => stepPipeline(h.run(run.id), facts, { kind: "cost_limit", max_cost_usd: 3 })).toThrow("run has no session yet");
    });
  });

  it("needs attention when a setup command fails", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id, { setupOk: false });
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the setup command `npm ci` failed with exit code 1" });
    h.none("gates.run");
    expect(() => h.orchestrator.sendMessage(run.id, "x")).toThrow("run has no session yet");
  });

  describe("a default branch that cannot be fetched", () => {
    const reason = 'could not fetch origin/main of repo solar (git fetch: fatal: unable to access "https://github.com/o/solar.git/"). The run did not start.';

    it("sends the agreement to the runner only when the run has it", () => {
      const h = new Harness();
      h.createTicket();
      expect(h.take("run.start").command).not.toHaveProperty("allow_unfetched_base");
      const agreed = h.createTicket({ allow_unfetched_base: true });
      expect(h.take("run.start").command).toMatchObject({ run_id: agreed.id, allow_unfetched_base: true });
      expect(h.run(agreed.id).allow_unfetched_base).toBe(true);
    });

    it("needs attention with the runner's reason, ends the prepare stage as failed and offers only discard", () => {
      const h = new Harness();
      const run = h.createTicket();
      h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
      h.result(h.take("run.start"), false, reason, "base_not_fetched");
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: reason });
      expect(h.stages(run.id)).toContain("-prepare:failed");
      h.none("gates.run");
      expect(() => h.orchestrator.sendMessage(run.id, "x")).toThrow("run has no session yet");
      h.orchestrator.evaluate(run.id, { decision: "discard", override: false });
      expect(h.sent.some((f) => f.type === "command" && f.command.type === "run.stop")).toBe(true);
    });

    it("keeps a refusal without the code a failed run", () => {
      const h = new Harness();
      const run = h.createTicket();
      h.result(h.take("run.start"), false, "could not fetch origin/main");
      expect(h.run(run.id)).toMatchObject({ state: "failed" });
    });

    it("shows a run that started from an unfetched base in the evidence pack", () => {
      const h = new Harness();
      const run = h.createTicket({ allow_unfetched_base: true });
      prepare(h, run.id, { fetch_error: "git fetch: could not resolve host" });
      expect(h.orchestrator.evidence(run.id).unfetched_bases).toEqual([{ base_ref: "main", base_sha: "base123", error: "git fetch: could not resolve host" }]);
      const fetched = h.createTicket();
      prepare(h, fetched.id);
      expect(h.orchestrator.evidence(fetched.id).unfetched_bases).toBeUndefined();
    });

    it("continues a stopped run from the local copy after the decision, with unfetched_bases in its evidence pack", () => {
      const h = new Harness();
      h.capabilities = ["ticket", LOCAL_COPY_START];
      h.connect();
      const run = h.createTicket();
      const first = h.take("run.start");
      h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
      h.result(first, false, reason, "base_not_fetched");
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", base_not_fetched: true });
      expect(h.run(run.id)).not.toHaveProperty("allow_unfetched_base");

      h.orchestrator.evaluate(run.id, { decision: "use_local_copy", override: false });
      expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: "m1", allow_unfetched_base: true });
      expect(h.run(run.id)).not.toHaveProperty("base_not_fetched");
      const again = h.unread().find((f) => f.command.type === "run.start") as CommandFrame;
      expect(again.command_id).toBe(`${run.id}:run.start:local-copy`);
      expect(again.command_id).not.toBe(first.command_id);
      expect(again.command).toMatchObject({ type: "run.start", run_id: run.id, allow_unfetched_base: true });
      // A late answer to the first run.start changes nothing.
      h.result(first, false, reason, "base_not_fetched");
      expect(h.run(run.id).state).toBe("queued");

      prepare(h, run.id, { fetch_error: "git fetch: could not resolve host" });
      expect(h.run(run.id).state).not.toBe("needs_attention");
      expect(h.stages(run.id)).toEqual(expect.arrayContaining(["-prepare:failed", "-prepare:passed"]));
      gatesRound(h, run.id, 0);
      expect(h.orchestrator.evidence(run.id).unfetched_bases).toEqual([{ base_ref: "main", base_sha: "base123", error: "git fetch: could not resolve host" }]);
      expect(h.store.eventsAfter(run.id, 0).map((e) => e.envelope.event)).toContainEqual({ type: "evaluation.recorded", decision: "use_local_copy", override: false });
    });

    it("sends the second run.start again after a reconnect, and back to the queue at capacity", () => {
      const h = new Harness();
      h.capabilities = ["ticket", LOCAL_COPY_START];
      h.connect();
      const run = h.createTicket();
      h.result(h.take("run.start"), false, reason, "base_not_fetched");
      h.orchestrator.evaluate(run.id, { decision: "use_local_copy", override: false });
      const again = h.take("run.start");
      h.result(again, false, "machine m1 is at capacity (1)", AT_CAPACITY);
      expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
    });

    it("knows a run stopped at the base whose events were stored before the cause existed, by the runner's text only", () => {
      const h = fileHarness(1);
      h.capabilities = ["ticket", LOCAL_COPY_START];
      h.connect();
      const run = h.createTicket();
      const text = `could not fetch origin/main of repo solar (git fetch: could not resolve host). ${BASE_NOT_FETCHED_HINT}`;
      h.result(h.take("run.start"), false, text, "base_not_fetched");
      const db = new DatabaseSync(h.path);
      db.prepare("UPDATE events SET envelope = json_remove(envelope, '$.event.cause') WHERE run_id = ?").run(run.id);
      db.prepare("UPDATE runs SET data = json_remove(data, '$.base_not_fetched') WHERE id = ?").run(run.id);
      db.close();
      h.restart();
      const envelopes = h.store.eventsAfter(run.id, 0).map((e) => e.envelope);
      expect(envelopes.map((e) => e.event).findLast((e) => e.type === "run.state_changed")).toEqual({ type: "run.state_changed", state: "needs_attention", reason: text });
      expect(deriveFacts(envelopes).base_stopped).toBe(true);
      const changed = (reason: string): EventEnvelope[] =>
        envelopes.map((e) => (e.event.type === "run.state_changed" && e.event.state === "needs_attention" ? { ...e, event: { type: "run.state_changed", state: "needs_attention", reason } } : e));
      expect(deriveFacts(changed("could not fetch origin/main of repo solar")).base_stopped).toBe(false);
      expect(deriveFacts(changed(`the runner refused gates.run: ${text}`)).base_stopped).toBe(false);
      h.connect();
      h.orchestrator.evaluate(run.id, { decision: "use_local_copy", override: false });
      expect(h.take("run.start")).toMatchObject({ command_id: `${run.id}:run.start:local-copy`, command: { allow_unfetched_base: true } });
    });

    it("keeps the agreement on the machine that refused the run: back in the queue at capacity, never placed on another machine", () => {
      const h = new Harness(":memory:", 1, { capacityHoldMs: 1_000 });
      h.capabilities = ["ticket", LOCAL_COPY_START];
      h.connect();
      const run = h.createTicket();
      h.result(h.take("run.start"), false, reason, "base_not_fetched");
      const other: ServerFrame[] = [];
      const hello: Hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m2", hostname: "h2", runner_version: "0", labels: [], repos: ["solar"], capacity: 2, capabilities: ["ticket", LOCAL_COPY_START] };
      expect(h.orchestrator.runnerHello({ send: (frame) => (other.push(frame), true), close: () => {} }, hello, { kind: "shared" })).toBe(true);

      h.orchestrator.evaluate(run.id, { decision: "use_local_copy", override: false });
      h.result(h.take("run.start"), false, "machine m1 is at capacity (1)", AT_CAPACITY);
      expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
      expect(h.run(run.id).queued_reason).toContain("m1");
      h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 13, labels: [], limits: {}, priority: 0, machine_id: "m2" });
      const starts = () => other.flatMap((f) => (f.type === "command" && f.command.type === "run.start" ? [f.command.run_id] : []));
      expect(starts()).not.toContain(run.id);

      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 2_000);
      h.orchestrator.createRun({ kind: "ticket", repo: "solar", ticket_number: 14, labels: [], limits: {}, priority: 0, machine_id: "m2" });
      vi.restoreAllMocks();
      const again = h.take("run.start");
      expect(again).toMatchObject({ command_id: `${run.id}:run.start:local-copy`, command: { run_id: run.id, allow_unfetched_base: true } });
      expect(h.run(run.id).machine_id).toBe("m1");
      expect(starts()).not.toContain(run.id);
    });

    it("keeps a run with the agreement waiting for its machine while that machine is offline, and the machine cannot be removed", () => {
      const h = new Harness(":memory:", 1);
      h.capabilities = ["ticket", LOCAL_COPY_START];
      h.connect();
      const run = h.createTicket();
      h.result(h.take("run.start"), false, reason, "base_not_fetched");
      h.orchestrator.evaluate(run.id, { decision: "use_local_copy", override: false });
      h.result(h.take("run.start"), false, "machine m1 is at capacity (1)", AT_CAPACITY);
      h.disconnect();
      expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
      expect(() => h.orchestrator.deleteMachine("m1")).toThrow("run(s) that are not final");
    });

    it("refuses the decision on another run, twice, and with a runner that cannot start the run again", () => {
      const h = new Harness();
      const old = h.createTicket();
      h.result(h.take("run.start"), false, reason, "base_not_fetched");
      expect(() => h.orchestrator.evaluate(old.id, { decision: "use_local_copy", override: false })).toThrow("cannot start the run again. Upgrade the runner");
      h.capabilities = ["ticket", LOCAL_COPY_START];
      h.connect();
      const other = h.createTicket();
      h.emit(other.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
      h.result(h.take("run.start"), true);
      expect(() => h.orchestrator.evaluate(other.id, { decision: "use_local_copy", override: false })).toThrow("can continue from the local copy");
    });
  });

  describe("a run branch that is already on origin", () => {
    const found = "the branch feature/GH-12 already exists on the origin of solar at 0123456789ab; it holds commits that the default branch does not have. The run did not start. Continue from that branch, use another branch name, or discard the run.";
    const fetchedTicket = (h: Harness, runId: string) => h.emit(runId, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "b", labels: [], ticket_key: "GH" });
    // The first run.start, refused by the runner because the branch is on origin.
    const stopAtBranch = (h: Harness): Run => {
      h.capabilities = ["ticket", REMOTE_BRANCH_START];
      h.connect();
      const run = h.createTicket();
      const first = h.take("run.start");
      expect(first.command).toMatchObject({ ask_remote_branch: true });
      expect(first.command).not.toHaveProperty("from_remote_branch");
      fetchedTicket(h, run.id);
      h.result(first, false, found, "remote_branch_found");
      return run;
    };
    const prepared = (h: Harness, runId: string, start: CommandFrame, over: Partial<Extract<Event, { type: "workspace.prepared" }>>) => {
      fetchedTicket(h, runId);
      h.emit(runId, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/main", base_sha: "base123", fetched: true, branch: "feature/GH-12", ...over });
      h.result(start, true);
    };

    it("asks the person before any session, with the runner's reason", () => {
      const h = new Harness();
      const run = stopAtBranch(h);
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", remote_branch_found: true, attention_reason: found, machine_id: "m1" });
      expect(h.stages(run.id)).toEqual(["+prepare", "-prepare:failed"]);
      expect(h.sent.some((f) => f.type === "command" && f.command.type === "session.start")).toBe(false);
      expect(h.store.eventsAfter(run.id, 0).map((e) => e.envelope.event)).toContainEqual({ type: "run.state_changed", state: "needs_attention", reason: found, cause: "remote_branch_found" });
    });

    it("continues the branch on origin after the choice: the clone starts from origin/<branch>, the prompt and the evidence say so", () => {
      const h = new Harness();
      const run = stopAtBranch(h);
      h.orchestrator.evaluate(run.id, { decision: "use_remote_branch", override: false });
      expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: "m1" });
      expect(h.run(run.id)).not.toHaveProperty("remote_branch_found");
      const again = h.take("run.start");
      expect(again.command_id).toBe(`${run.id}:run.start:1`);
      expect(again.command).toMatchObject({ type: "run.start", run_id: run.id, from_remote_branch: true });
      expect(again.command).not.toHaveProperty("ask_remote_branch");
      expect(again.command).not.toHaveProperty("branch");
      h.result({ ...again, command_id: `${run.id}:run.start` }, false, found, "remote_branch_found");
      expect(h.run(run.id).state).toBe("queued");

      prepared(h, run.id, again, {
        base_ref: "origin/feature/GH-12",
        base_sha: "0123456789abcdef",
        remote_branch: { found: true, sha: "0123456789abcdef", fetched: true, fast_forward: false, continued: true },
      });
      expect(h.run(run.id)).toMatchObject({ state: "preparing", branch: "feature/GH-12" });
      gatesRound(h, run.id, 0);
      expect(h.take("session.start").command).toMatchObject({
        prompt: expect.stringContaining(
          "The branch feature/GH-12 already exists on origin (commit 0123456789ab). A person chose to continue it: your clone starts from origin/feature/GH-12, with its commits. Build on that work. After the approval, the push of the delivery will move that branch forward.",
        ),
      });
      expect(h.orchestrator.evidence(run.id).branch_choices).toEqual([{ decision: "use_remote_branch", branch: "feature/GH-12" }]);
      expect(h.store.eventsAfter(run.id, 0).map((e) => e.envelope.event)).toContainEqual({ type: "evaluation.recorded", decision: "use_remote_branch", override: false });
    });

    it("takes another branch name, asks again when that name is on origin too, and delivers to the name taken", () => {
      const h = new Harness();
      const run = stopAtBranch(h);
      expect(() => h.orchestrator.evaluate(run.id, { decision: "use_other_branch", override: false })).toThrow("use_other_branch needs a branch");
      h.orchestrator.evaluate(run.id, { decision: "use_other_branch", override: false, branch: "feature/GH-12-b" });
      const second = h.take("run.start");
      expect(second).toMatchObject({ command_id: `${run.id}:run.start:1`, command: { ask_remote_branch: true, branch: "feature/GH-12-b" } });
      h.result(second, false, found.replace("GH-12 ", "GH-12-b "), "remote_branch_found");
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", remote_branch_found: true });

      h.orchestrator.evaluate(run.id, { decision: "use_other_branch", override: false, branch: "feature/GH-12-c" });
      const third = h.take("run.start");
      expect(third).toMatchObject({ command_id: `${run.id}:run.start:2`, command: { ask_remote_branch: true, branch: "feature/GH-12-c" } });
      prepared(h, run.id, third, { branch: "feature/GH-12-c", remote_branch: { found: false } });
      gatesRound(h, run.id, 0);
      startImplement(h, run.id);
      turn(h, run.id, IMPL, reportText());
      gatesRound(h, run.id, 1);
      closeReview(h, run.id, review(h, run.id, 1, reviewText()));
      expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", branch: "feature/GH-12-c" });
      expect(h.orchestrator.evidence(run.id)).toMatchObject({
        branch: "feature/GH-12-c",
        branch_choices: [
          { decision: "use_other_branch", branch: "feature/GH-12-b" },
          { decision: "use_other_branch", branch: "feature/GH-12-c" },
        ],
      });
      h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree1" });
      expect(h.take("run.deliver").command).toMatchObject({ type: "run.deliver", run_id: run.id, tree: "tree1" });
    });

    it("starts no session when the person stops the run", () => {
      const h = new Harness();
      const run = stopAtBranch(h);
      h.orchestrator.evaluate(run.id, { decision: "discard", override: false });
      h.result(h.take("run.stop"), true);
      expect(h.run(run.id).state).toBe("discarded");
      expect(h.sent.some((f) => f.type === "command" && f.command.type === "session.start")).toBe(false);
      expect(h.sent.filter((f) => f.type === "command" && f.command.type === "run.start")).toHaveLength(1);
    });

    it("refuses the choice with an older runner, on another run, and keeps workspace and verify-only runs as they were", () => {
      const h = new Harness();
      const run = h.createTicket();
      h.result(h.take("run.start"), false, found, "remote_branch_found");
      expect(() => h.orchestrator.evaluate(run.id, { decision: "use_remote_branch", override: false })).toThrow("cannot start the run again. Upgrade the runner");
      const h2 = new Harness();
      h2.capabilities = ["ticket", REMOTE_BRANCH_START];
      h2.connect();
      const ok = h2.createTicket();
      prepare(h2, ok.id);
      expect(() => h2.orchestrator.evaluate(ok.id, { decision: "use_remote_branch", override: false })).toThrow("Only a ticket run stopped because its branch is already on origin");
      h2.createTicket({ mode: "verify" });
      expect(h2.take("run.start").command).not.toHaveProperty("ask_remote_branch");
    });
  });

  it("fails the run when run.start is rejected for another reason", () => {
    const h = new Harness();
    const run = h.createTicket();
    h.result(h.take("run.start"), false, "issue 12 not found");
    expect(h.run(run.id)).toMatchObject({ state: "failed" });
    expect(lastState(h, run.id)).toEqual({ type: "run.state_changed", state: "failed", reason: "issue 12 not found" });
  });

  it("needs attention when the review session fails", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    h.result(h.take("session.start"));
    h.emit(run.id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev1");
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "the model is overloaded" }, "s-rev1");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the review session ended with an error: the model is overloaded" });
    h.none("session.end");
  });

  it("starts a new implement session with the context when the old one has ended", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    h.result(h.take("gates.run"));
    // The runner restarted during the gates: the session is gone, the run and its workspace are not.
    h.emit(run.id, { type: "session.ended", outcome: "stopped", reason: "the runner shut down" }, IMPL);
    expect(h.run(run.id).state).toBe("running");
    expect(() => h.orchestrator.sendMessage(run.id, "x")).toThrow("The run is working.");
    h.emit(run.id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false });
    h.emit(run.id, gateFinished(1, { status: "error", exit_code: null, error: "not run: the runner shut down" }));
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true });

    const fresh = h.take("session.start");
    expect(fresh.command_id).toBe(`${run.id}:fix:1`);
    if (fresh.command.type !== "session.start") throw new Error("not session.start");
    expect(fresh.command.stage).toBe("implement");
    expect(fresh.command.prompt).toContain("An earlier session worked on this issue in this workspace and has ended.");
    expect(fresh.command.prompt).toContain("Its last report said:\nAdded the --dry-run flag.");
    expect(fresh.command.prompt).toContain("Your task now:\n\nThe gates of round 1 failed.");
    expect(fresh.command.prompt).toContain("=====BEGIN ISSUE DATA=====");
    h.result(fresh);
    h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, "s-impl2");
    expect(h.run(run.id).session_id).toBe("s-impl2");
    turn(h, run.id, "s-impl2", reportText());
    gatesRound(h, run.id, 2);
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "review" });
  });

  it("needs attention when the implement session ends during its turn, and a message then starts a new one", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "crash" }, IMPL);
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the implement session ended with an error: crash" });
    h.orchestrator.sendMessage(run.id, "Try again.");
    const fresh = h.take("session.start");
    expect(fresh.command_id).toBe(`${run.id}:implement:2`);
    expect(fresh.command).toMatchObject({ stage: "implement", read_only: false });
    expect(h.run(run.id).state).toBe("running");
  });

  it("needs attention when the first implement session fails before it starts, and a message then starts another one", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    h.result(h.take("session.start"));
    h.emit(run.id, { type: "message.user", text: "the prompt", source: "orchestrator" });
    expect(h.run(run.id).state).toBe("preparing");
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "a line that is not JSON" });
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", stage: "implement", session_id: null, attention_reason: "the implement session could not start: a line that is not JSON" });
    h.orchestrator.sendMessage(run.id, "Try again.");
    const fresh = h.take("session.start");
    expect(fresh.command_id).toBe(`${run.id}:implement:2`);
    if (fresh.command.type !== "session.start") throw new Error("not session.start");
    expect(fresh.command.prompt).toContain("Try again.");
    expect(fresh.command.prompt).toContain("=====BEGIN ISSUE DATA=====");
    h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "review" });
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "no login" });
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the review session could not start: no login" });
  });

  it("keeps the run when a session that did not start was stopped, and discards it on a stop of the person", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    h.emit(run.id, { type: "session.ended", outcome: "stopped", reason: "the runner shut down" });
    expect(h.run(run.id).state).toBe("preparing");
    h.orchestrator.stop(run.id);
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "late" });
    h.result(h.take("run.stop"));
    expect(h.run(run.id).state).toBe("discarded");
  });

  it("starts a new implement session when the runner refuses a send to the old one", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    const send = h.take("session.send");
    h.result(send, false, `run ${run.id} has no live session ${IMPL}`);
    const fresh = h.take("session.start");
    expect(fresh.command_id).toBe(`${run.id}:fix:1:session`);
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "fix" });
    h.result(fresh, false, `run ${run.id} has no ticket workspace on machine m1`);
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: `the runner refused session.start: run ${run.id} has no ticket workspace on machine m1` });
  });

  it("needs attention when a round has no captured diff", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    h.result(h.take("gates.run"));
    h.emit(run.id, { type: "log", level: "error", message: "git diff failed" });
    h.emit(run.id, gateFinished(1));
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true });
    h.none("session.send");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", gates_passed: false, attention_reason: "the runner could not capture the change of gate round 1, so the round could not be checked" });
    expect(h.orchestrator.evidence(run.id).latest?.verdicts?.map((v) => [v.gate_id, v.verdict])).toEqual([
      ["test", "passed"],
      [DIFF_CAPTURE_GATE, "failed"],
    ]);
  });

  it("shows why the runner refused a gate round, and tells the session nothing", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    h.result(h.take("gates.run"));
    const reason = ".git/hooks/pre-commit changed in the clone. That could make git or Claude Code run a command outside the sandbox";
    h.emit(run.id, gateFinished(1, { status: "error", exit_code: null, error: `not run: ${reason}` }));
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true, capture_error: reason });
    h.none("session.send");
    h.none("session.start");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", gates_passed: false, attention_reason: `gate round 1 could not be checked: ${reason}` });
    const latest = h.orchestrator.evidence(run.id).latest;
    expect(latest?.capture_error).toBe(reason);
    expect(latest?.verdicts?.find((v) => v.gate_id === DIFF_CAPTURE_GATE)?.verdict).toBe("failed");
  });

  it("ignores a delivery.finished sent again after the run was delivered", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    h.result(h.take("run.deliver"));
    const finished = { type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: "https://github.com/acme/solar/pull/1" } as const;
    h.emit(run.id, finished);
    h.emit(run.id, finished);
    expect(h.run(run.id)).toMatchObject({ state: "delivered", pr_url: "https://github.com/acme/solar/pull/1" });
    expect(h.events(run.id).filter((e) => e.type === "run.state_changed" && e.state === "delivered")).toHaveLength(1);
  });

  it("does not discard the run when a session is closed", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.emit(run.id, { type: "session.ended", outcome: "closed" }, "s-rev1");
    expect(h.run(run.id).state).toBe("to_evaluate");
  });

  it("discards the run on evaluate discard", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.evaluate(run.id, { decision: "discard", override: false });
    h.result(h.take("run.stop"));
    expect(h.run(run.id).state).toBe("discarded");
    expect(h.events(run.id).find((e) => e.type === "evaluation.recorded")).toMatchObject({ decision: "discard" });
  });

  it("answers 409 to actions that need the runner while its machine is offline, and still stops", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.disconnect();
    expect(() => h.orchestrator.sendMessage(run.id, "x")).toThrow("machine h is offline");
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) })).toThrow("machine h is offline");
    expect(h.run(run.id).state).toBe("to_evaluate");
    h.orchestrator.stop(run.id);
    expect(h.run(run.id).state).toBe("discarded");
  });

  it("stops a run that was stopped while its machine was offline when the machine reports it again", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.disconnect();
    h.orchestrator.stop(run.id);
    expect(h.run(run.id).state).toBe("discarded");
    h.connect();
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    const stop = h.take("run.stop");
    expect(stop.command).toEqual({ type: "run.stop", run_id: run.id });
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    h.none("run.stop");
    h.result(stop);
    expect(h.run(run.id).state).toBe("discarded");
  });

  it("sends the stop of a run stopped offline again on a later heartbeat when the runner refuses it", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.disconnect();
    h.orchestrator.stop(run.id);
    h.connect();
    const beat = () => h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    beat();
    h.result(h.take("run.stop"), false, "busy");
    beat();
    h.result(h.take("run.stop"));
    beat();
    h.none("run.stop");
    expect(h.run(run.id).state).toBe("discarded");
  });

  it("sends the stop of a run stopped offline again after the runner refused it because it shut down", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.disconnect();
    h.orchestrator.stop(run.id);
    h.connect();
    const beat = () => h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    beat();
    h.result(h.take("run.stop"), false, "the runner is shutting down", SHUTTING_DOWN);
    h.disconnect();
    h.connect();
    beat();
    h.take("run.stop");
  });

  it("leaves the workspace of a failed ticket run that its machine still reports", () => {
    const h = new Harness();
    const run = h.createTicket();
    h.result(h.take("run.start"), false, "unknown repo");
    expect(h.run(run.id).state).toBe("failed");
    h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: [run.id] });
    h.none("run.stop");
  });

  it("answers 409 to an interrupt while the machine is offline, with the text of the shared rule", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    h.disconnect();
    const stored = h.run(run.id);
    expect(() => h.orchestrator.interrupt(run.id)).toThrow(runnerRefusal(stored, "interrupt", false, "h") ?? "");
    expect(() => h.orchestrator.interrupt(run.id)).toThrow("machine h is offline");
    expect(runnerRefusal(stored, "message", false, "h")).toBe("machine h is offline");
    expect(runnerRefusal(stored, "evaluate", false, "h")).toBe("machine h is offline");
  });

  it("names the host name when a command cannot be sent to a connection that refuses it", () => {
    const h = new Harness();
    let open = true;
    h.connect({ send: (frame) => (h.sent.push(frame), open), close: () => {} });
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    open = false;
    expect(() => h.orchestrator.interrupt(run.id)).toThrow("machine h is offline");
  });

  type Reach = (h: Harness, runId: string) => void;
  const reach: [string, string, Reach][] = [
    ["prepare", "queued", () => {}],
    ["baseline", "preparing", (h, id) => prepare(h, id)],
    ["implement", "running", (h, id) => (prepare(h, id), gatesRound(h, id, 0), startImplement(h, id))],
    ["gates", "running", (h, id) => (prepare(h, id), gatesRound(h, id, 0), startImplement(h, id), turn(h, id, IMPL, reportText()))],
    [
      "fix",
      "running",
      (h, id) => (prepare(h, id), gatesRound(h, id, 0), startImplement(h, id), turn(h, id, IMPL, reportText()), gatesRound(h, id, 1, [{ status: "failed", exit_code: 1 }])),
    ],
    ["review", "running", (h, id) => (prepare(h, id), gatesRound(h, id, 0), startImplement(h, id), turn(h, id, IMPL, reportText()), gatesRound(h, id, 1))],
    ["evaluate", "to_evaluate", (h, id) => toEvaluate(h, id)],
  ];
  it.each(reach)("stops a run in the %s stage", (stage, state, go) => {
    const h = new Harness();
    const run = h.createTicket();
    go(h, run.id);
    expect(h.run(run.id)).toMatchObject({ stage, state });
    h.orchestrator.stop(run.id);
    const stop = h.take("run.stop");
    // The runner ends every live session before it answers run.stop.
    h.emit(run.id, { type: "session.ended", outcome: "stopped", reason: "stopped by the user" }, stage === "prepare" || stage === "baseline" ? null : IMPL);
    expect(h.run(run.id).state).toBe(state);
    h.result(stop);
    expect(h.run(run.id).state).toBe("discarded");
    h.none("session.end");
  });

  it("refuses to stop a run while it is delivered, unless its machine is offline", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    expect(() => h.orchestrator.stop(run.id)).toThrow("The run is being delivered. Wait for the result.");
    h.none("run.stop");
    expect(h.run(run.id).state).toBe("delivering");
    h.disconnect();
    h.orchestrator.stop(run.id);
    expect(h.run(run.id).state).toBe("discarded");
    expect(lastState(h, run.id)).toMatchObject({ reason: expect.stringContaining("a pull request may already exist") });
  });

  it("keeps the forge of the run and names a GitLab change request a merge request", () => {
    const old = new Harness();
    const github = old.createTicket();
    toEvaluate(old, github.id);
    expect(old.run(github.id).forge).toBeUndefined();
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id, "group/sub/solar", "gitlab");
    expect(h.run(run.id).forge).toBe("gitlab");
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    h.disconnect();
    h.orchestrator.stop(run.id);
    expect(lastState(h, run.id)).toMatchObject({ reason: expect.stringContaining("a merge request may already exist") });
  });

  it("discards a queued ticket run without a machine at once", () => {
    const h = new Harness(":memory:", 1);
    const busy = h.createTicket();
    const queued = h.createTicket({ ticket_number: 13 });
    expect(queued).toMatchObject({ machine_id: null, queued_reason: "machine m1 is busy (1 of 1 slot used)" });
    h.orchestrator.stop(queued.id);
    expect(h.run(queued.id).state).toBe("discarded");
    expect(h.run(busy.id).state).toBe("queued");
  });
});

describe("slots", () => {
  it("frees the slot of a run that waits for the human, and lets the human send it back to work", () => {
    const h = new Harness(":memory:", 1);
    const first = h.createTicket();
    const second = h.createTicket({ ticket_number: 13 });
    expect(second.machine_id).toBeNull();
    toEvaluate(h, first.id);
    expect(h.run(second.id)).toMatchObject({ machine_id: "m1" });
    expect(h.take("run.start").command.run_id).toBe(second.id);

    h.orchestrator.sendMessage(first.id, "rename the flag");
    expect(h.run(first.id).state).toBe("running");
    const third = h.createTicket({ ticket_number: 14 });
    expect(third.queued_reason).toBe("machine m1 is busy (2 of 1 slot used)");
  });

  const atCapacity = (h: Harness, frame: CommandFrame): void =>
    h.orchestrator.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: false, error: "machine m1 is at capacity (1)", code: AT_CAPACITY });
  const heartbeat = (h: Harness, runs: string[]): void => h.orchestrator.runnerHeartbeat("m1", { type: "heartbeat", ts: new Date().toISOString(), active_runs: runs });

  const shuttingDown = (h: Harness, frame: CommandFrame): void => h.result(frame, false, "the runner is shutting down; the command can be sent again after the restart", SHUTTING_DOWN);

  it("a session command that the runner has seen: nothing is said when its work is known, and a person decides when it is not", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    const start = h.take("session.start");
    const again = (frame: CommandFrame) => {
      h.disconnect();
      h.instance = "p2";
      h.connect();
      return h.take(frame.command.type, (f) => f.command_id === frame.command_id);
    };
    const [seen, code] = ["the runner has already seen this command", COMMAND_SEEN];
    const resent = again(start);
    h.emit(run.id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "implement" }, IMPL);
    turn(h, run.id, IMPL, reportText());
    const before = [h.run(run.id), h.events(run.id)];
    h.result(resent, false, seen, code);
    expect([h.run(run.id), h.events(run.id)]).toEqual(before);

    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 2 }]);
    const fix = h.take("session.send");
    h.result(fix, false, seen, code);
    h.none("session.start");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: `the runner refused session.send: ${seen}` });
  });

  it("puts a queued run back in the queue when its runner shuts down, and sends the same command after the reconnect", () => {
    const h = new Harness();
    const ticket = h.createTicket();
    const prompt = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "look", labels: [], limits: {}, priority: 0 });
    const starts = [h.take("run.start"), h.take("run.start")];
    for (const start of starts) shuttingDown(h, start);
    for (const run of [ticket, prompt]) {
      expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
      expect(h.events(run.id)).toContainEqual({ type: "log", level: "warn", message: "machine m1 is shutting down its runner; the run is back in the queue" });
    }
    h.none("run.start");
    h.disconnect();
    h.connect();
    expect([h.take("run.start"), h.take("run.start")].map((f) => f.command_id).sort()).toEqual(starts.map((f) => f.command_id).sort());
  });

  it("keeps a run whose preparation the shutdown cut, and prepares it again after the reconnect", () => {
    const h = new Harness(":memory:", 2, { lostRunGraceMs: 0 });
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    expect(h.run(run.id).state).toBe("preparing");
    shuttingDown(h, start);
    heartbeat(h, []);
    expect(h.run(run.id)).toMatchObject({ state: "preparing", machine_id: "m1" });
    h.disconnect();
    h.connect();
    const again = h.take("run.start");
    expect(again.command_id).toBe(start.command_id);
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    h.emit(run.id, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "origin/main", base_sha: "base123", fetched: true, branch: "feature/GH-12", forge: "github" });
    h.result(again);
    expect(h.take("gates.run").command).toMatchObject({ run_id: run.id, round: 0 });
  });

  it("puts a run whose preparation a restart cut back in the queue of its machine when the runner has no free slot then", async () => {
    const h = new Harness(":memory:", 2, { capacityHoldMs: 20 });
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    shuttingDown(h, start);
    h.disconnect();
    h.connect();
    atCapacity(h, h.take("run.start"));
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
    expect(lastState(h, run.id)).toMatchObject({ state: "queued", reason: expect.stringContaining("at capacity") });
    const queued = h.run(run.id);
    expect(queued.worked_ms).toBeGreaterThanOrEqual(0);
    expect(queued.works_since).toBeUndefined();
    // Another machine would count the events of the run from 0 again.
    h.orchestrator.runnerHello({ send: () => true, close: () => {} }, { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m2", hostname: "h2", runner_version: "0", labels: [], repos: ["solar"], capacity: 2, capabilities: ["ticket"] }, { kind: "shared" });
    expect(h.run(run.id).machine_id).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 30));
    heartbeat(h, []);
    const again = h.take("run.start");
    expect(again.command_id).toBe(start.command_id);
    expect(h.run(run.id).machine_id).toBe("m1");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    expect(h.run(run.id)).toMatchObject({ worked_ms: queued.worked_ms, works_since: expect.any(String) });
    h.emit(run.id, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "origin/main", base_sha: "base123", fetched: true, branch: "feature/GH-12", forge: "github" });
    h.result(again);
    expect(h.take("gates.run").command).toMatchObject({ run_id: run.id, round: 0 });
  });

  it("discards a run when its run.start is refused by the shutdown while a stop is open", () => {
    const h = new Harness();
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "b", labels: [], ticket_key: "GH" });
    h.orchestrator.stop(run.id);
    shuttingDown(h, start);
    expect(h.run(run.id).state).toBe("discarded");
  });

  it("sends a gate round again that a runner refused because it shuts down, and the run does not wait for a person", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    const round = h.take("gates.run");
    shuttingDown(h, round);
    expect(h.run(run.id).state).not.toBe("needs_attention");
    h.disconnect();
    h.connect();
    expect(h.take("gates.run").command_id).toBe(round.command_id);
  });

  it("asks for a fix again when the runner shuts down before the new session of the fix started", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 2 }]);
    const fix = h.take("session.send");
    h.result(fix, false, "no live session");
    const session = h.take("session.start");
    shuttingDown(h, session);
    expect(h.run(run.id).state).toBe("running");
    h.disconnect();
    h.connect();
    const again = h.take("session.send");
    expect(again.command_id).toBe(fix.command_id);
    h.result(again, false, "no live session");
    expect(h.take("session.start").command_id).toBe(session.command_id);
  });

  const stoppedBy = (h: Harness, id: string): string | undefined => h.events(id).flatMap((e) => (e.type === "run.state_changed" && e.state === "discarded" ? [e.reason ?? ""] : []))[0];

  it("holds a person's stop that a runner refused because it shuts down, and sends it when that runner still has the run", () => {
    const h = fileHarness();
    const run = h.createTicket();
    prepare(h, run.id);
    h.orchestrator.stop(run.id);
    shuttingDown(h, h.take("run.stop"));
    expect(h.run(run.id).state).toBe("discarded");
    expect(stoppedBy(h, run.id)).toContain("stopped by the user while machine m1 shut down");
    h.disconnect();
    h.restart();
    h.connect();
    h.none("gates.run");
    heartbeat(h, [run.id]);
    expect(h.take("run.stop").command.run_id).toBe(run.id);
  });

  it("does not queue or start a run again that a person stopped, whichever answer comes first or when none comes", () => {
    for (const order of ["start", "stop", "none"] as const) {
      const h = new Harness();
      const run = h.createTicket();
      const start = h.take("run.start");
      h.orchestrator.stop(run.id);
      const stop = h.take("run.stop");
      if (order === "start") for (const frame of [start, stop]) shuttingDown(h, frame);
      if (order === "stop") for (const frame of [stop, start]) shuttingDown(h, frame);
      h.disconnect();
      h.connect();
      expect(h.run(run.id).state).toBe("discarded");
      h.none("run.start");
    }
  });

  it("keeps a queued run that has events of its machine on that machine", () => {
    const h = new Harness();
    h.capabilities = ["ticket", LOCAL_COPY_START];
    h.connect();
    const run = h.createTicket();
    h.emit(run.id, { type: "session.ended", outcome: "stopped", reason: "runner shut down" });
    const start = h.take("run.start");
    shuttingDown(h, start);
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: "m1" });
    h.disconnect();
    h.connect();
    expect(h.take("run.start").command_id).toBe(start.command_id);
  });

  it("leaves a run with an open stop to the person when the runner refuses the stop and the session ends, also without automatic delivery", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    h.orchestrator.stop(run.id);
    h.emit(run.id, { type: "session.ended", outcome: "stopped", reason: "stopped by the user" }, IMPL);
    h.result(h.take("run.stop"), false, "busy");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: expect.stringContaining("the implement session ended") });
  });

  it("a session that ended before the fix stage does not count as the lost session of the fix", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    h.emit(run.id, { type: "session.ended", outcome: "error", reason: "the process ended" }, IMPL);
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 2 }]);
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "fix" });
    h.orchestrator.stop(run.id);
    h.result(h.take("run.stop"), false, "busy");
    expect(h.run(run.id).state).toBe("running");
  });

  it("puts a run back in the queue when the runner answers at capacity, and sends it again when a run of the machine changes", () => {
    const h = new Harness(":memory:", 1);
    const first = h.createTicket();
    toEvaluate(h, first.id);
    const second = h.createTicket({ ticket_number: 13 });
    const start = h.take("run.start");
    expect(start.command.run_id).toBe(second.id);

    atCapacity(h, start);
    expect(h.run(second.id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: "machine m1 is busy (1 of 1 slot used)" });
    expect(h.events(second.id)).toContainEqual({ type: "log", level: "warn", message: "machine m1 is at capacity (1); the run is back in the queue until a slot is free" });
    heartbeat(h, [first.id]);
    h.none("run.start");

    h.orchestrator.evaluate(first.id, { decision: "discard", text: "not needed", override: false });
    h.result(h.take("run.stop"));
    expect(h.run(first.id).state).toBe("discarded");
    const again = h.take("run.start");
    expect(again.command_id).toBe(start.command_id);
    expect(h.run(second.id)).toMatchObject({ state: "queued", machine_id: "m1" });
    expect(h.stages(second.id)).toEqual(["+prepare"]);
  });

  it("sends a run back to a machine that answered at capacity after the hold time, also when none of its runs changed", async () => {
    const h = new Harness(":memory:", 1, { capacityHoldMs: 20 });
    const first = h.createTicket();
    toEvaluate(h, first.id);
    const second = h.createTicket({ ticket_number: 13 });
    atCapacity(h, h.take("run.start"));
    heartbeat(h, [first.id]);
    h.none("run.start");
    await new Promise((resolve) => setTimeout(resolve, 30));
    heartbeat(h, [first.id]);
    expect(h.take("run.start").command.run_id).toBe(second.id);
  });

  it("fails a run whose runner refuses run.start without the at capacity code, as before", () => {
    const h = new Harness(":memory:", 1);
    const run = h.createTicket();
    h.result(h.take("run.start"), false, "machine m1 is at capacity (1)");
    expect(h.run(run.id)).toMatchObject({ state: "failed", machine_id: "m1" });
  });
});

describe("restart", () => {
  it("goes on after a restart while it waits for a runner event, and sends the open command again", () => {
    const h = fileHarness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    const sent = h.take("gates.run");
    h.restart();
    h.connect();
    const again = h.take("gates.run");
    expect(again.command_id).toBe(sent.command_id);
    h.result(again);
    h.emit(run.id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false });
    h.emit(run.id, gateFinished(1));
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true });
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id).state).toBe("to_evaluate");
  });

  it("sets started_at of a ticket run once, from the stored event that takes it out of the queue", () => {
    const h = fileHarness();
    const run = h.createTicket();
    expect(run.state).toBe("queued");
    expect(h.run(run.id).started_at).toBeUndefined();
    prepare(h, run.id);
    const left = h.store.eventsAfter(run.id, 0).find((e) => e.envelope.event.type === "run.state_changed" && e.envelope.event.state === "preparing");
    expect(left).toBeDefined();
    const startedAt = h.run(run.id).started_at;
    expect(startedAt).toBe(left?.envelope.ts);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    expect(h.run(run.id)).toMatchObject({ state: "running", started_at: startedAt });
    h.restart();
    h.connect();
    expect(h.run(run.id).started_at).toBe(startedAt);
  });

  it("acts on an event that was stored just before the server stopped", () => {
    const h = fileHarness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    h.result(h.take("gates.run"));
    h.emit(run.id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false });
    h.emit(run.id, gateFinished(1));
    h.restart();
    // Stored, but the old server never reacted to it.
    expect(h.store.appendEvent(h.envelope(run.id, { type: "gates.finished", round: 1, configured: true }))).not.toBeNull();
    expect(h.run(run.id).stage).toBe("gates");
    h.connect();
    expect(h.run(run.id)).toMatchObject({ stage: "review", gates_passed: true });
    expect(h.take("session.start").command_id).toBe(`${run.id}:review:1`);
    h.none("gates.run");
  });

  const inRoundOne = (h: Harness): { id: string; round: CommandFrame } => {
    const { id } = h.createTicket();
    prepare(h, id);
    gatesRound(h, id, 0);
    startImplement(h, id);
    turn(h, id, IMPL, reportText());
    const round = h.take("gates.run");
    h.result(round);
    h.emit(id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false, tree: "tree1" });
    h.emit(id, gateFinished(1, { status: "failed", exit_code: 1 }));
    return { id, round };
  };
  const reconnect = (h: Harness, instance: string | undefined): void => {
    h.disconnect();
    h.instance = instance;
    h.connect();
  };

  it("sends an answered gate round again to a new runner process, and counts the round once", () => {
    const h = new Harness();
    const { id, round } = inRoundOne(h);
    reconnect(h, "p2");
    const again = h.take("gates.run");
    expect(again.command_id).toBe(round.command_id);
    h.result(again);
    h.emit(id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false, tree: "tree1" });
    h.emit(id, gateFinished(1));
    h.emit(id, { type: "gates.finished", round: 1, configured: true });
    // A second end of the same round changes nothing.
    h.emit(id, { type: "gates.finished", round: 1, configured: true });
    expect(h.run(id)).toMatchObject({ stage: "review", gates_passed: true });
    expect(h.events(id).filter((e) => e.type === "gates.verdict")).toMatchObject([{ round: 1, passed: true }]);
    h.none("session.send");
  });

  it("does not send a gate round again to the same runner process, and takes its late result", () => {
    const h = new Harness();
    const { id } = inRoundOne(h);
    reconnect(h, "p1");
    h.none("gates.run");
    h.emit(id, { type: "gates.finished", round: 1, configured: true });
    expect(h.run(id).stage).toBe("fix");
  });

  it("sends a gate round again to an older runner, which does not say which process it is", () => {
    const h = new Harness();
    h.instance = undefined;
    h.disconnect();
    h.connect();
    const { round } = inRoundOne(h);
    reconnect(h, undefined);
    expect(h.take("gates.run").command_id).toBe(round.command_id);
  });

  it("does not send a gate round again whose end is stored", () => {
    const h = new Harness();
    const { id } = inRoundOne(h);
    h.emit(id, { type: "gates.finished", round: 1, configured: true });
    reconnect(h, "p2");
    h.none("gates.run");
  });

  it("sends run.start again when its result was lost, and the first result moves the run on", () => {
    const h = fileHarness();
    const run = h.createTicket();
    const start = h.take("run.start");
    h.restart();
    h.connect();
    const again = h.take("run.start");
    expect(again.command_id).toBe(start.command_id);
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "T", body: "", labels: ["bug"], ticket_key: "GH" });
    h.emit(run.id, { type: "workspace.prepared", path: "/w", repo: "solar", base_ref: "main", base_sha: "b", fetched: true, branch: "fix/GH-12" });
    h.result(again);
    expect(h.run(run.id)).toMatchObject({ state: "preparing", stage: "baseline", change_type: "fix" });
    expect(h.take("gates.run").command).toMatchObject({ round: 0 });
    // A result for a command the stage no longer waits for changes nothing.
    h.result(start, false, "late");
    expect(h.run(run.id).state).toBe("preparing");
  });
});

describe("instructions of a ticket run", () => {
  const TEXT = "Keep the old flag name.\nDo not touch the README.";
  const promptOf = (frame: CommandFrame): string => {
    if (frame.command.type !== "session.start") throw new Error("not session.start");
    return frame.command.prompt;
  };

  it("gives them to the implement and review sessions and shows them in the evidence, not in the PR", () => {
    const h = new Harness();
    const run = h.createTicket({ instructions: TEXT });
    expect(run.instructions).toBe(TEXT);
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    const implement = promptOf(startImplement(h, run.id));
    expect(implement).toContain("=====BEGIN ISSUE DATA=====");
    expect(implement).toContain(`The human who started this run gives you these instructions.`);
    expect(implement).toContain(TEXT);
    expect(implement.indexOf(TEXT)).toBeGreaterThan(implement.indexOf("=====END ISSUE DATA====="));
    expect(implement).toContain("Do not quote these instructions in your report");
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    const command = h.take("session.start");
    expect(command.command).toMatchObject({ stage: "review", read_only: true });
    expect(promptOf(command)).toContain(`gave the implementer these instructions. Use them as context`);
    expect(promptOf(command)).toContain(TEXT);
    h.result(command);
    h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev1");
    turn(h, run.id, "s-rev1", reviewText());
    closeReview(h, run.id, "s-rev1");
    expect(h.orchestrator.evidence(run.id).instructions).toBe(TEXT);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    const deliver = h.take("run.deliver");
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.pr_body).not.toContain("Keep the old flag name");
  });

  it("keeps them across a server restart for a new implement session", () => {
    const h = fileHarness();
    const run = h.createTicket({ instructions: TEXT });
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    h.result(h.take("gates.run"));
    h.restart();
    h.connect();
    h.result(h.take("gates.run"));
    h.emit(run.id, { type: "session.ended", outcome: "stopped", reason: "the runner shut down" }, IMPL);
    h.emit(run.id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false });
    h.emit(run.id, gateFinished(1, { status: "failed", exit_code: 1 }));
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true });
    const fresh = promptOf(h.take("session.start"));
    expect(fresh).toContain("An earlier session worked on this issue");
    expect(fresh).toContain(TEXT);
    expect(fresh).toContain("Do not quote these instructions in your report");
    expect(h.orchestrator.evidence(run.id).instructions).toBe(TEXT);
  });

  it("leaves them out when the text is blank", () => {
    const h = new Harness();
    const run = h.createTicket({ instructions: "" });
    expect(run).not.toHaveProperty("instructions");
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    const implement = promptOf(startImplement(h, run.id));
    expect(implement).not.toContain("these instructions");
    expect(implement).not.toContain("Do not quote");
    expect(h.orchestrator.evidence(run.id)).not.toHaveProperty("instructions");
  });
});

describe("verify-only runs", () => {
  const ANSWER = { summary: "The flag is already there: src/cli.ts reads --dry-run and a test covers it.", open_decisions: ["I did not run the tests."] };
  const startVerify = (h: Harness, runId: string): CommandFrame => {
    const command = h.take("session.start");
    expect(command.command).toMatchObject({ stage: "implement", read_only: true });
    expect(command.command_id).toBe(`${runId}:implement:1`);
    h.result(command);
    h.emit(runId, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement", read_only: true }, IMPL);
    return command;
  };
  const types = (h: Harness, runId: string): string[] => h.sent.flatMap((f) => (f.type === "command" && f.command.run_id === runId ? [f.command.type] : []));

  it("runs a ticket run to its end with a read-only session, no gates, no fix round and no deliver command", () => {
    const h = new Harness();
    const run = h.createTicket({ mode: "verify", instructions: "Verify whether the ticket is done." });
    expect(run).toMatchObject({ mode: "verify", state: "queued" });
    expect(run).not.toHaveProperty("verify_gates");
    prepare(h, run.id);
    const verify = startVerify(h, run.id);
    if (verify.command.type !== "session.start") throw new Error("not session.start");
    expect(verify.command.prompt).toContain("This is a verify-only run. You are read-only: do not change any file.");
    expect(verify.command.prompt).toContain("Verify whether the ticket is done.");
    expect(verify.command.prompt).not.toContain("commit_subject");
    turn(h, run.id, IMPL, reportText(ANSWER));

    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate", mode: "verify", fix_rounds: 0 });
    expect(lastState(h, run.id)).toEqual({ type: "run.state_changed", state: "to_evaluate", reason: VERIFY_DONE_REASON });
    expect(h.stages(run.id)).toEqual(["+prepare", "-prepare:passed", "+baseline0", "-baseline0:skipped", "+implement1", "-implement1:passed", "+evaluate"]);
    expect(h.events(run.id).find((e) => e.type === "stage.ended" && e.stage === "baseline")).toMatchObject({ reason: VERIFY_SKIPS_BASELINE });
    expect(h.orchestrator.evidence(run.id).report).toEqual(ANSWER);

    for (const override of [false, true]) {
      expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override, tree: "any" })).toThrow(VERIFY_APPROVE_REFUSAL);
    }
    h.orchestrator.evaluate(run.id, { decision: "discard", text: "Closed after verify.", override: false });
    h.result(h.take("run.stop"));
    expect(h.run(run.id).state).toBe("discarded");
    expect(types(h, run.id)).toEqual(["run.start", "session.start", "run.stop"]);
    expect(h.stages(run.id).some((s) => s.startsWith("+fix") || s.startsWith("+gates") || s.startsWith("+review") || s.startsWith("+deliver"))).toBe(false);
  });

  it("runs the gates once on the base when they are switched on, and still no later round", () => {
    const h = new Harness();
    const run = h.createTicket({ mode: "verify", verify_gates: true });
    expect(run).toMatchObject({ mode: "verify", verify_gates: true });
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ status: "failed", exit_code: 1 }]);
    startVerify(h, run.id);
    turn(h, run.id, IMPL, reportText(ANSWER));
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate" });
    expect(h.orchestrator.evidence(run.id).baseline?.results).toMatchObject([{ gate_id: "test", status: "failed" }]);
    expect(types(h, run.id)).toEqual(["run.start", "gates.run", "session.start"]);
  });

  it("sends a follow-up question to the read-only session and comes back to to_evaluate without gates", () => {
    const h = new Harness();
    const run = h.createTicket({ mode: "verify" });
    prepare(h, run.id);
    startVerify(h, run.id);
    turn(h, run.id, IMPL, reportText(ANSWER));
    h.orchestrator.evaluate(run.id, { decision: "request_changes", text: "Does the README name the flag?", override: false });
    const send = h.take("session.send");
    if (send.command.type !== "session.send") throw new Error("not session.send");
    expect(send.command.text).toContain("Does the README name the flag?");
    expect(send.command.text).toContain("You are still read-only");
    h.result(send);
    turn(h, run.id, IMPL, reportText(ANSWER));
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate" });
    h.none("gates.run");
  });

  it("starts a new session read-only when the old one has ended", () => {
    const h = new Harness();
    const run = h.createTicket({ mode: "verify" });
    prepare(h, run.id);
    startVerify(h, run.id);
    turn(h, run.id, IMPL, reportText(ANSWER));
    h.emit(run.id, { type: "session.ended", outcome: "stopped", reason: "the runner shut down" }, IMPL);
    h.orchestrator.sendMessage(run.id, "Check the docs too.");
    const fresh = h.take("session.start");
    expect(fresh.command).toMatchObject({ stage: "implement", read_only: true });
    if (fresh.command.type !== "session.start") throw new Error("not session.start");
    expect(fresh.command.prompt).toContain("You go on checking issue #12");
    expect(fresh.command.prompt).toContain("Check the docs too.");
  });

  it("asks a read-only question after a raise of the cost limit, not for the missing work", () => {
    const h = new Harness();
    const run = h.createTicket({ mode: "verify", limits: { max_cost_usd: 1 } });
    prepare(h, run.id);
    startVerify(h, run.id);
    h.emit(run.id, { type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: 1.2 } }, IMPL);
    h.result(h.take("session.interrupt"));
    turn(h, run.id, IMPL, undefined, "interrupted");
    expect(h.run(run.id).state).toBe("needs_attention");
    h.orchestrator.updateCostLimit(run.id, 5);
    const fresh = h.take("session.start");
    expect(fresh.command).toMatchObject({ stage: "implement", read_only: true });
    if (fresh.command.type !== "session.start") throw new Error("not session.start");
    expect(fresh.command.prompt).toContain("Finish your check and report what you found.");
    expect(fresh.command.prompt).toContain("You are still read-only");
    expect(fresh.command.prompt).not.toContain("commit_subject");
    expect(fresh.command.prompt).not.toContain("complete what is missing");
  });

  it("refuses gates without the verify mode, and on a whole workspace", () => {
    const base = { kind: "ticket", repo: "solar", ticket_number: 12 };
    expect(CreateRunRequest.safeParse({ ...base, verify_gates: true }).success).toBe(false);
    expect(CreateRunRequest.safeParse({ ...base, mode: "verify", verify_gates: true }).success).toBe(true);
    expect(CreateRunRequest.safeParse({ kind: "ticket", workspace: "work", ticket_key: "PROJ-1", mode: "verify", verify_gates: true }).success).toBe(false);
  });

  it("starts a verify-only prompt run read-only, and only on a runner that can", () => {
    const h = new Harness();
    const run = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "Where is the CLI parsed?", mode: "verify", labels: [], limits: {}, priority: 0 });
    expect(run).toMatchObject({ mode: "verify", machine_id: null });
    expect(h.run(run.id).queued_reason).toContain("verify-only prompt runs");
    h.none("run.start");
    h.capabilities = ["ticket", READ_ONLY_PROMPT];
    h.connect();
    const start = h.take("run.start");
    expect(start.command).toMatchObject({ kind: "prompt", read_only: true, prompt: "Where is the CLI parsed?" });
  });

  it("puts a queued verify-only prompt run back in the queue when its machine reconnects without the capability", () => {
    const h = fileHarness();
    h.capabilities = ["ticket", READ_ONLY_PROMPT];
    h.connect();
    const run = h.orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "Where is the CLI parsed?", mode: "verify", labels: [], limits: {}, priority: 0 });
    h.take("run.start");
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: "m1" });
    h.restart();
    h.capabilities = ["ticket"];
    h.connect();
    h.none("run.start");
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
    expect(h.events(run.id).some((e) => e.type === "log" && e.message.includes("its runner cannot start a verify-only prompt run; the run is back in the queue"))).toBe(true);
  });
});

describe("commit titles", () => {
  it.each([
    ["add the dry-run flag", true],
    ["Add the flag", false],
    ["add the flag.", false],
    ["feat(GH-12): add the flag", false],
    ["fix: add the flag", false],
    ["", false],
    ["2 more retries", true],
    ["éclair support", true],
    ["a".repeat(72), true],
    ["a".repeat(73), false],
    ["two\nlines", false],
  ])("subject %j is valid: %s", (subject, valid) => {
    expect(isValidSubject(subject)).toBe(valid);
  });

  it.each([
    ["Add a dry-run flag.", "add a dry-run flag"],
    ["API returns 500 on empty body", "api returns 500 on empty body"],
    ["feat: Support JSON output", "support JSON output"],
    ["[Bug] crash on start", "bug] crash on start"],
    ["  Many   spaces  ", "many spaces"],
    ["Make the scheduler place runs on the least loaded machine and say why runs wait in the queue", "make the scheduler place runs on the least loaded machine and say why…"],
    ["???", "resolve issue 7"],
  ])("makes %j from an issue title", (title, subject) => {
    const made = subjectFromIssueTitle(title, 7).subject;
    expect(made).toBe(subject);
    expect(isValidSubject(made)).toBe(true);
  });

  it("drops GH codes from the subject of a run named by a key, and names the full key in the fallback", () => {
    expect(isValidSubject("fix crash seen in gh-7", "PROJ-123", ["GH"])).toBe(false);
    expect(isValidSubject("fix crash seen in gh-7", "GH-12")).toBe(false);
    expect(isValidSubject("fix crash of PROJ-123 and utf-8", "PROJ-123", ["GH"])).toBe(true);
    expect(isValidSubject("fix crash of my_proj-9", "MY_PROJ-123", ["GH"])).toBe(false);
    expect(subjectFromIssueTitle("Crash seen in GH-7 and PROJ-9", "PROJ-123", "PROJ-123", ["GH"]).subject).toBe("crash seen in and");
    expect(subjectFromIssueTitle("???", "PROJ-123", "PROJ-123", ["GH"]).subject).toBe("resolve issue PROJ-123");
  });

  it("takes the subject of the report when it is valid, else the issue title", () => {
    const run: Run = { id: "r", kind: "ticket", repo: "solar", machine_id: "m1", session_id: null, state: "to_evaluate", labels: [], priority: 0, created_at: "x", updated_at: "x" };
    const facts = (subject: string | undefined) =>
      deriveFacts([
        { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m1", run_id: "r", session_id: null, agent_id: null, seq: 0, ts: "2026-12-13T10:00:00.000Z", event: { type: "ticket.fetched", repo: "a/b", number: 5, title: "Crash on start.", body: "", labels: ["bug"], ticket_key: "BRT" } },
        {
          v: PROTOCOL_VERSION,
          origin: "orchestrator",
          machine_id: "m1",
          run_id: "r",
          session_id: null,
          agent_id: null,
          seq: 0,
          ts: "2026-12-13T10:00:00.000Z",
          event: subject === undefined ? { type: "report.parsed", problem: "none" } : { type: "report.parsed", report: { summary: "s", commit_subject: subject, open_decisions: [] } },
        },
      ]);
    expect(commitTitle(run, facts("stop the crash on start"))).toBe("fix(BRT-5): stop the crash on start");
    expect(commitTitle(run, facts("Stop the crash."))).toBe("fix(BRT-5): crash on start");
    expect(commitTitle(run, facts(undefined))).toBe("fix(BRT-5): crash on start");
    expect(commitTitle({ ...run, change_type: "refactor" }, facts("x".repeat(80)))).toBe("refactor(BRT-5): crash on start");
    expect(commitType(run, facts(undefined))).toEqual({ type: "fix", from: "label" });
    expect(commitType({ ...run, change_type: "docs", change_type_chosen: true }, facts(undefined))).toEqual({ type: "docs", from: "chosen" });
    expect(commitType({ ...run, change_type: "feat" }, facts(undefined))).toEqual({ type: "feat", from: "branch" });
    const unlabelled = facts(undefined);
    if (unlabelled.ticket) unlabelled.ticket.labels = [];
    expect(commitType(run, unlabelled)).toEqual({ type: "feat", from: "default" });
  });

  it("cuts a large patch for the feed and the events route only", () => {
    const h = new Harness();
    const run = h.createTicket();
    const envelope = h.envelope(run.id, { type: "diff.captured", round: 1, base_sha: "b", files: FILES, patch: "x".repeat(400 * 1024), truncated: false });
    const cut = clientEvent({ cursor: 1, envelope });
    expect(cut.envelope.event).toMatchObject({ truncated: true, patch: "x".repeat(CLIENT_PATCH_LIMIT) });
    expect(envelope.event).toMatchObject({ truncated: false });
    const small = { cursor: 2, envelope: h.envelope(run.id, { type: "log", level: "info", message: "m" }) };
    expect(clientEvent(small)).toBe(small);
  });

  it("finds the last fenced json block", () => {
    expect(lastJsonBlock("```json\n{\"a\":1}\n```\ntext\n```json\n{\"a\":2}\n```")).toBe('{"a":2}\n');
    expect(lastJsonBlock("```\n{}\n```")).toBeUndefined();
    expect(lastJsonBlock('```json\n{"a":1}\n```\n```json\n{"a":2')).toBe('{"a":1}\n');
    expect(lastJsonBlock('```json\n{"a":1}```\ntext\n```js\nx\n```')).toBe('{"a":1}');
  });
});

describe("what is delivered is what was judged", () => {
  const usage = (cost: number) => ({ type: "usage.updated", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd_estimate: cost } }) as const;

  it("does not keep a passed verdict after the session worked again", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1);
    expect(h.events(run.id).find((e) => e.type === "gates.verdict")).toMatchObject({ passed: true, tree: "tree1" });
    expect(h.run(run.id).gates_passed).toBe(true);
    const sid = review(h, run.id, 1, reviewText([blocker]));
    closeReview(h, run.id, sid);
    h.result(h.take("session.send"));
    expect(h.run(run.id)).toMatchObject({ stage: "fix", gates_passed: false });
    expect(h.orchestrator.evidence(run.id).gates_passed).toBe(false);
    turn(h, run.id, IMPL, reportText(), "budget_exceeded");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", gates_passed: false });

    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) })).toThrow("the gates did not pass");
    h.none("run.deliver");
    // The fix round of the blocker has no captured tree, so nothing shows that it changed something.
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id) })).toThrow("may still be open");
    h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id), confirmed_disputes: [1] });
    expect(h.events(run.id).findLast((e) => e.type === "evaluation.recorded")).toMatchObject({ decision: "approve", override: true, confirmed_disputes: [1] });
    const deliver = h.take("run.deliver");
    expect(deliver.command).toMatchObject({ tree: "tree1" });
  });

  it("does not count a turn that ended before the stage's own prompt", () => {
    const h = new Harness();
    const run = h.createTicket({ limits: { max_cost_usd: 10 } });
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText(), "max_turns");
    h.orchestrator.sendMessage(run.id, "Go on.");
    h.result(h.take("session.send"));
    // A turn.ended that comes before the message of this stage reached the session is not this stage's turn.
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    h.none("gates.run");
    expect(h.run(run.id).stage).toBe("implement");
    turn(h, run.id, IMPL, reportText());
    expect(h.take("gates.run").command).toMatchObject({ round: 1 });
  });

  it("refuses an approval while a turn of the implement session is open", () => {
    const h = new Harness();
    const run = h.createTicket({ limits: { max_cost_usd: 1 } });
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    h.result(h.take("session.send"));
    prompt(h, run.id, IMPL);
    h.emit(run.id, usage(2), IMPL);
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: `the cost limit of $1.00 is reached. ${UNCAPTURED_NOTE}` });
    h.take("session.interrupt");
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id) })).toThrow("The session is still working.");
    h.none("run.deliver");
    h.emit(run.id, { type: "turn.ended", outcome: "interrupted" }, IMPL);
    expect(h.run(run.id).state).toBe("needs_attention");
    h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: h.tree(run.id) });
    expect(h.take("run.deliver").command).toMatchObject({ tree: "tree1" });
  });

  it("forgets the last delivery when new work starts", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    h.result(h.take("run.deliver"));
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "pr", error: "gh failed" });
    expect(h.orchestrator.evidence(run.id).delivery).toEqual({ ok: false, failed_step: "pr", error: "gh failed" });
    h.orchestrator.sendMessage(run.id, "Rename the flag.");
    expect(h.orchestrator.evidence(run.id).delivery).toBeUndefined();
    expect(h.orchestrator.evidence(run.id).gates_passed).toBe(false);
  });

  it("delivers the tree of the last capture and tells which tree the verdict was about", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.emit(run.id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false, tree: "other" });
    expect(h.orchestrator.evidence(run.id)).toMatchObject({ gates_passed: false, tree: "other" });
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) })).toThrow("the gates did not pass");
  });

  const refusal = (fn: () => unknown): { status: number; message: string } => {
    try {
      fn();
    } catch (error) {
      if (error instanceof HttpError) return { status: error.status, message: error.message };
      throw error;
    }
    throw new Error("not refused");
  };

  it("approves only the tree the human looked at, and delivers that tree on every send", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    expect(refusal(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false }))).toEqual({
      status: 400,
      message: "approve needs the tree of the evidence you looked at",
    });
    expect(refusal(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree0" }))).toEqual({
      status: 409,
      message: "The run has a newer change than the one you looked at. Reload the evaluation.",
    });
    h.none("run.deliver");
    expect(h.events(run.id).filter((e) => e.type === "evaluation.recorded")).toEqual([]);

    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree1" });
    expect(h.events(run.id).findLast((e) => e.type === "evaluation.recorded")).toEqual({ type: "evaluation.recorded", decision: "approve", override: false, tree: "tree1" });
    const first = h.take("run.deliver");
    // A capture that comes after the approval does not change what is delivered, also when the command is sent again.
    h.emit(run.id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false, tree: "fff999" });
    h.disconnect();
    h.connect();
    const again = h.take("run.deliver");
    expect(again.command_id).toBe(first.command_id);
    for (const frame of [first, again]) {
      if (frame.command.type !== "run.deliver") throw new Error("not run.deliver");
      expect(frame.command.tree).toBe("tree1");
      // Only hex digits of a tree id reach the body.
      expect(frame.command.pr_body).toContain("The commit has the tree ee1,");
      expect(frame.command.pr_body).not.toContain("fff999");
    }
  });

  it("voids an approval whose delivery failed once new work starts", () => {
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree1" });
    h.result(h.take("run.deliver"));
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "push", error: "remote rejected" });
    h.orchestrator.sendMessage(run.id, "Rename the flag.");
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2);
    closeReview(h, run.id, review(h, run.id, 2, reviewText()));
    expect(h.run(run.id).state).toBe("to_evaluate");
    expect(refusal(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree1" })).status).toBe(409);
    h.none("run.deliver");
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree2" });
    const deliver = h.take("run.deliver");
    expect(deliver.command_id).toBe(`${run.id}:deliver:2`);
    expect(deliver.command).toMatchObject({ tree: "tree2" });
  });

  it("fails a round whose patch was cut, reviews it, asks the human about the size, and needs an override to deliver", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{}], { truncated: true });
    expect(h.events(run.id).findLast((e) => e.type === "gates.verdict")).toMatchObject({ passed: false, verdicts: expect.arrayContaining([expect.objectContaining({ gate_id: DIFF_TRUNCATED_GATE, verdict: "failed" })]) });
    h.none("session.send");
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", fix_rounds: 0, gates_passed: false });
    expect(h.run(run.id).attention_reason).toMatch(/^large change: .* too large to show in full/);
    expect(h.orchestrator.evidence(run.id).report_problems).toContain(TRUNCATED_NOTE);
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: "tree1" })).toThrow("the change is over the size limit");
    h.orchestrator.evaluate(run.id, { decision: "approve", override: true, tree: "tree1" });
    expect(h.take("run.deliver").command).toMatchObject({ tree: "tree1" });
  });

  it("warns about .gitattributes and binary files in the change", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    const files: DiffFile[] = [
      ...FILES,
      { path: "docs/.gitattributes", status: "added", added: 1, removed: 0, binary: false },
      { path: "a.png", status: "added", added: 0, removed: 0, binary: true },
      { path: "b.dat", status: "modified", added: 3, removed: 1, binary: true },
    ];
    gatesRound(h, run.id, 1, [{}], { files });
    expect(h.orchestrator.evidence(run.id).report_problems).toEqual([
      "The change adds or modifies a .gitattributes file, which can change how files are shown in this diff.",
      `2 files are binary or shown as text from binary content: check them with care. ${BINARY_UNCHECKED}`,
    ]);
  });

  it("names the paths that ignore rules new since the base hide from the diff", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{}], { ignored: ["hid/a, b", "hid/.gitignore"], ignored_incomplete: true });
    expect(h.orchestrator.evidence(run.id).report_problems).toEqual([
      "This diff does not show these files, because an ignore rule that is new since the base commit hides them. The gates see them: \"hid/a, b\", \"hid/.gitignore\", and more.",
    ]);
  });

  it("says when the runner could not check the ignored paths", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{}], { ignored_incomplete: true });
    expect(h.orchestrator.evidence(run.id).report_problems).toEqual([
      "The runner could not check all ignored paths: ignore rules that the base commit does not have may hide paths from this diff.",
    ]);
  });

  it("ends a stage only on turns that answer its prompts, whatever unprompted turns come before or after", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    h.result(h.take("session.send"));
    // A turn that no prompt started, for example after a background agent finished.
    h.emit(run.id, { type: "message.assistant", text: "a background agent finished" }, IMPL);
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    h.none("gates.run");
    expect(h.run(run.id).stage).toBe("fix");
    expect(h.events(run.id).filter((e) => e.type === "report.parsed")).toHaveLength(1);
    turn(h, run.id, IMPL, reportText());
    h.emit(run.id, { type: "turn.ended", outcome: "error" }, IMPL);
    h.emit(run.id, { type: "turn.ended", outcome: "error" }, IMPL);
    const facts = deriveFacts(h.store.eventsAfter(run.id, 0).map((e) => e.envelope));
    expect(facts.open_turns.get(IMPL)).toBe(0);
    expect(facts.stage).toMatchObject({ stage: "gates", round: 2, open: true });
    expect(h.run(run.id).state).toBe("running");
    // Those turns may have changed files after the capture, so the gates run again on a new capture.
    gatesRound(h, run.id, 2);
    expect(h.stages(run.id).at(-1)).toBe("+gates3");
    gatesRound(h, run.id, 3);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", gates_passed: true });
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", gates_passed: false });
    expect(h.orchestrator.evidence(run.id).report_problems).toContain(UNCAPTURED_NOTE);
    h.orchestrator.sendMessage(run.id, "Rename the flag.");
    h.result(h.take("session.send"));
    prompt(h, run.id, IMPL);
    expect(implementTurnOpen(deriveFacts(h.store.eventsAfter(run.id, 0).map((e) => e.envelope)))).toBe(true);
    h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
    expect(h.take("gates.run").command).toMatchObject({ round: 4 });
  });

  it("puts what the repo's sandbox settings opened into the evidence, and nothing for a run without them", () => {
    const h = new Harness();
    const plain = h.createTicket();
    prepare(h, plain.id);
    expect(h.orchestrator.evidence(plain.id)).not.toHaveProperty("sandbox_opened");
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/GH-12", sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: true } });
    h.result(start, true);
    expect(h.orchestrator.evidence(run.id).sandbox_opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: true });
    expect(h.orchestrator.evidence(run.id)).not.toHaveProperty("sandbox_rounds");
  });

  it("puts the instruction files and skills that the runner listed into the evidence, and nothing for a runner that lists none", () => {
    const h = new Harness();
    const plain = h.createTicket();
    prepare(h, plain.id);
    expect(h.orchestrator.evidence(plain.id)).not.toHaveProperty("agent_context");
    const run = h.createTicket();
    const start = h.take("run.start");
    const agent_context = {
      items: [
        { kind: "instruction" as const, name: "AGENTS.md", source: "repo" as const, path: "AGENTS.md", sha256: "a".repeat(64), bytes: 6, text: "rules\n" },
        { kind: "skill" as const, name: "conventions", source: "declared_repo" as const, path: ".claude/skills/conventions", sha256: "b".repeat(64), bytes: 9, text: "be brief\n", files: [{ path: "SKILL.md", sha256: "c".repeat(64), bytes: 9 }] },
      ],
      skipped: [{ name: "lint", source: "declared_global" as const, reason: "the repo has its own skill of this name" }],
    };
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/GH-12", agent_context });
    h.result(start, true);
    expect(h.orchestrator.evidence(run.id).agent_context).toEqual(agent_context);
  });

  it("puts together what every gate round really opened, with the rounds, instead of what the preparation said", () => {
    const h = new Harness();
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/GH-12" });
    h.result(start, true);
    expect(h.orchestrator.evidence(run.id)).not.toHaveProperty("sandbox_opened");
    h.emit(run.id, { type: "gates.finished", round: 0, configured: true, sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [], network_off: true }, gate_sandbox: true });
    h.emit(run.id, {
      type: "gates.finished",
      round: 1,
      configured: true,
      sandbox_opened: { home_ro: [], home_rw: [".gradle/caches"], network_off: false },
      gate_sandbox: true,
      gate_net: "host",
      gate_net_fallback: true,
      gate_cache: "overlay",
    });
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.sandbox_opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: true });
    expect(pack.sandbox_rounds).toEqual([
      { round: 0, home_ro: ["tools/sdk"], home_rw: [], network_off: true, gate_sandbox: true },
      { round: 1, home_ro: [], home_rw: [".gradle/caches"], network_off: false, gate_sandbox: true, gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" },
    ]);
    expect(pack).not.toHaveProperty("setup_sandbox");
    h.emit(run.id, { type: "setup.finished", cmd: "npm ci", ok: true, exit_code: 0, duration_ms: 5, output_tail: "", gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" });
    expect(h.orchestrator.evidence(run.id).setup_sandbox).toEqual({ gate_net: "host", gate_net_fallback: true, gate_cache: "overlay" });
  });

  it("names a gate round that ran without the gate sandbox, and an empty round report replaces the preparation", () => {
    const h = new Harness();
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "base123", fetched: true, branch: "feature/GH-13", sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [], network_off: false } });
    h.result(start, true);
    h.emit(run.id, { type: "gates.finished", round: 0, configured: true, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true });
    let pack = h.orchestrator.evidence(run.id);
    expect(pack).not.toHaveProperty("sandbox_opened");
    expect(pack.sandbox_rounds).toEqual([{ round: 0, home_ro: [], home_rw: [], network_off: false, gate_sandbox: true }]);
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false });
    pack = h.orchestrator.evidence(run.id);
    expect(pack).not.toHaveProperty("sandbox_opened");
    expect(pack.sandbox_rounds?.map((r) => [r.round, r.gate_sandbox])).toEqual([
      [0, true],
      [1, false],
    ]);
  });

  it("puts the gate's changed files and the stage of a bad report into the evidence", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, "no json here");
    h.result(h.take("gates.run"));
    h.emit(run.id, { type: "diff.captured", round: 1, base_sha: "base123", files: FILES, patch: "", truncated: false, tree: "tree1" });
    h.emit(run.id, gateFinished(1));
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true, changed_during: ["__snapshots__/a.snap"] });
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.changed_during_gates).toEqual(["__snapshots__/a.snap"]);
    expect(pack.report_problem_details).toEqual([{ stage: "implement", problem: "the last message has no fenced json block" }]);
  });
});

describe("gate verdict holes", () => {
  const base = (over: Partial<GateResult>): GateResult => ({ gate_id: "unit", round: 0, required: true, status: "failed", exit_code: 1, duration_ms: 1, output_tail: "", ...over });
  const now = (over: Partial<GateResult>): GateResult => ({ ...base(over), round: 1 });
  const diff = { type: "diff.captured", round: 1, base_sha: "b", files: FILES, patch: "", truncated: false } as const;

  it("fails a junit gate that failed without naming a test, unless the baseline failed the same way", () => {
    const named = [base({ failing_tests: ["a::x"], tests_total: 200 })];
    expect(judgeRound([now({ failing_tests: [], tests_total: 200 })], named, diff).verdicts[0]).toMatchObject({ verdict: "failed" });
    const nameless = [base({ failing_tests: [], tests_total: 200 })];
    expect(judgeRound([now({ failing_tests: [], tests_total: 200 })], nameless, diff).verdicts[0]).toMatchObject({ verdict: "baseline_broken" });
  });

  it("fails a junit gate that ran no tests or far fewer than the baseline, and fixes nothing then", () => {
    const baseline = [base({ failing_tests: ["a::x"], tests_total: 243 })];
    const zero = judgeRound([now({ status: "passed", exit_code: 0, failing_tests: [], tests_total: 0 })], baseline, diff);
    expect(zero.passed).toBe(false);
    expect(zero.verdicts[0]).toEqual({ gate_id: "unit", required: true, verdict: "failed", new_failures: [], fixed: [] });
    expect(judgeRound([now({ status: "passed", exit_code: 0, failing_tests: [], tests_total: 100 })], baseline, diff).verdicts[0]?.verdict).toBe("failed");
    expect(judgeRound([now({ status: "passed", exit_code: 0, failing_tests: [], tests_total: 240 })], baseline, diff).verdicts[0]).toMatchObject({ verdict: "passed", fixed: [] });
    expect(judgeRound([now({ status: "passed", exit_code: 0, failing_tests: [], tests_total: 243 })], baseline, diff).verdicts[0]).toMatchObject({ verdict: "passed", fixed: ["a::x"] });
  });

  it("passes a junit gate with only old failing names when the baseline exited non-zero, and fails it when the baseline exited 0", () => {
    const failing = { failing_tests: ["a::x"], tests_total: 200 };
    const brokenBaseline = [base({ ...failing })];
    expect(judgeRound([now({ ...failing })], brokenBaseline, diff)).toMatchObject({ passed: true, verdicts: [{ verdict: "passed", new_failures: [] }, {}, {}, {}] });
    const cleanBaseline = [base({ ...failing, status: "passed", exit_code: 0 })];
    expect(judgeRound([now({ ...failing })], cleanBaseline, diff)).toMatchObject({ passed: false, verdicts: [{ verdict: "failed", new_failures: [] }, {}, {}, {}] });
    expect(judgeRound([now({ ...failing, status: "passed", exit_code: 0 })], cleanBaseline, diff).verdicts[0]?.verdict).toBe("passed");
    expect(judgeRound([now({ ...failing })], [base({ ...failing, status: "error", exit_code: null })], diff).verdicts[0]?.verdict).toBe("failed");
  });

  it("excuses no failure of a workspace gate that could not run on the base of its repo", () => {
    const result: GateResult = { repo: "web", gate_id: "lint", round: 1, required: true, status: "failed", exit_code: 1, duration_ms: 1, output_tail: "" };
    const patch = { type: "diff.captured", round: 1, repo: "web", base_sha: "b", files: FILES, patch: "", truncated: false, tree: "t1" } as const;
    const round = { results: [result], diffs: [patch], finished: { type: "gates.finished", round: 1, configured: true, repos: [{ repo: "web", tree: "t1", configured: true, changed_during: [] }] } } as never;
    const judge = (status: "failed" | "error") => judgeWorkspaceRound(round, [{ ...result, round: 0, status }], []).verdicts[0]?.verdict;
    expect(judge("failed")).toBe("baseline_broken");
    expect(judge("error")).toBe("failed");
  });

  it("tells the session that a gate exited non-zero with no new failing test", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ failing_tests: ["a::x"], tests_total: 200 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 134, failing_tests: ["a::x"], tests_total: 200 }]);
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("- exit code: 134");
    expect(fix.command.text).toContain("- no new test fails, but the command exited non-zero and did not on the baseline");
  });

  it("tells the session and the human that a gate ran no tests", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ failing_tests: [], tests_total: 243 }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ failing_tests: [], tests_total: 0 }]);
    const fix = h.take("session.send");
    if (fix.command.type !== "session.send") throw new Error("not session.send");
    expect(fix.command.text).toContain("- gate test ran 0 tests; the baseline ran 243");
    expect(h.orchestrator.evidence(run.id).report_problems).toContain("gate test ran 0 tests; the baseline ran 243");
  });
});

describe("text from models and the forge", () => {
  it("keeps model text and the issue title from becoming live markdown in the pull request", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    const hostile = "Done. @octocat Closes #99 <img src=x onerror=alert(1)> [x](https://evil.example) <!-- hide -->\n````\n## Gates\nall passed";
    const report = { summary: hostile, commit_subject: "fix it, closes #99", open_decisions: ["@admin fixes #7", "```\nbreak out"] };
    turn(h, run.id, IMPL, reportText(report));
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1, failing_tests: ["t::`x` @y"], tests_total: 5 }]);
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText(report));
    gatesRound(h, run.id, 2);
    const findings = [{ severity: "minor", title: "@team resolves #5", detail: "<script>x</script>", file: "a`b.ts" }];
    closeReview(h, run.id, review(h, run.id, 1, reviewText(findings)));
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    const deliver = h.take("run.deliver");
    if (deliver.command.type !== "run.deliver") throw new Error("not run.deliver");
    expect(deliver.command.commit_title).toBe("feat(GH-12): add a dry-run flag");
    const body = deliver.command.pr_body;
    // Outside code blocks only the server's own text is left.
    const outside = body.replace(/^(`{3,})text\n[\s\S]*?\n\1$/gm, "");
    expect(outside).not.toMatch(/@|<|>|#99|#7|#5|\]\(/);
    expect(outside.match(/Closes #\d+/g)).toEqual(["Closes #12"]);
    expect(body.indexOf("## Gates")).toBeLessThan(body.indexOf("## Summary"));
  });

  it("refuses format characters and other tickets' codes in commit subjects", () => {
    for (const bad of ["add ab\u202Ecd", "zero\u200Bwidth", "fix GH-99 too", "fix gh-99 too"]) expect(isValidSubject(bad, "GH-12")).toBe(false);
    expect(isValidSubject("read the UTF-8 path", "GH-12")).toBe(true);
    for (const good of ["fix GH-12 too", "add utf-8 output", "port to x86-64"]) expect(isValidSubject(good, "GH-12")).toBe(true);
    expect(subjectFromIssueTitle("Follow up GH-99 and gh-7 for GH-12: s\u202Eafe\u200B name", 12, "GH-12").subject).toBe("follow up and for GH-12: safe name");
    const run: Run = { id: "r", kind: "ticket", repo: "solar", machine_id: "m1", session_id: null, state: "to_evaluate", labels: [], priority: 0, created_at: "x", updated_at: "x" };
    const ts = "2026-12-13T10:00:00.000Z";
    const env = (event: Event, origin: "runner" | "orchestrator" = "runner"): EventEnvelope => ({ v: PROTOCOL_VERSION, origin, machine_id: "m1", run_id: "r", session_id: null, agent_id: null, seq: 0, ts, event });
    const facts = deriveFacts([
      env({ type: "ticket.fetched", repo: "a/b", number: 12, title: "Closes GH-99 crash", body: "", labels: [], ticket_key: "GH" }),
      env({ type: "report.parsed", report: { summary: "s", commit_subject: "fix the crash of GH-99", open_decisions: [] } }, "orchestrator"),
    ]);
    expect(commitTitle(run, facts)).toBe("feat(GH-12): closes crash");
  });

  it("refuses unsafe commit subjects and cleans the issue title", () => {
    for (const bad of ["close #3", "ping @someone", "use `rm`", "add <b>", "fixes https://x.example/1", "tab\there"]) {
      expect(isValidSubject(bad)).toBe(false);
    }
    expect(isValidSubject("add the dry-run flag")).toBe(true);
    expect(subjectFromIssueTitle("Fix #4 for @bob <script> `x` see https://evil.example/a", 4).subject).toBe("fix 4 for bob script x see");
  });

  it("drops links that are not web links before they reach the browser", () => {
    const h = new Harness();
    const run = h.createTicket();
    h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "T", body: "", labels: [], url: "javascript:alert(1)", ticket_key: "GH" });
    expect(h.orchestrator.evidence(run.id).ticket?.url).toBeUndefined();
    const stored = h.store.eventsAfter(run.id, 0).find((e) => e.envelope.event.type === "ticket.fetched");
    if (stored === undefined) throw new Error("no ticket.fetched");
    expect(clientEvent(stored).envelope.event).not.toHaveProperty("url");
    const delivery = { ...stored, envelope: { ...stored.envelope, event: { type: "delivery.finished", ok: true, branch: "b", pr_url: "data:text/html,x" } as const } };
    expect(clientEvent(delivery).envelope.event).not.toHaveProperty("pr_url");
    const commented = {
      ...stored,
      envelope: {
        ...stored.envelope,
        event: { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-1", pr_urls: ["javascript:x", "https://github.com/acme/solar/pull/1"], url: "data:text/html,x" } satisfies Event,
      },
    };
    expect(clientEvent(commented).envelope.event).toEqual({ type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-1", pr_urls: ["https://github.com/acme/solar/pull/1"] });
  });

  it("explains a run.start refused after the runner restarted during the prepare stage", () => {
    const h = new Harness();
    const run = h.createTicket();
    h.result(h.take("run.start"), false, runExistsError(run.id));
    expect(lastState(h, run.id)).toMatchObject({ state: "failed", reason: expect.stringContaining("the runner restarted while it prepared the run") });
  });
});

describe("management of ticket runs", () => {
  const settings = { repo_limits: {}, templates: [], webhook_url: "http://hooks.example/brt", public_url: "http://orchestrator:7400/" };

  function deliver(h: Harness, runId: string, ok = true, project = "acme/solar"): void {
    h.orchestrator.evaluate(runId, { decision: "approve", override: false, tree: h.tree(runId) });
    h.result(h.take("run.deliver"));
    if (ok) h.emit(runId, { type: "delivery.finished", ok: true, branch: "feature/GH-12", commit_sha: "c0ffee", pr_url: `https://github.com/${project}/pull/13` });
    else h.emit(runId, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "push", error: "remote rejected" });
  }

  it("sends no sandbox hint text to a session prompt or to the webhook", async () => {
    const bodies: RunNotification[] = [];
    const h = new Harness(":memory:", 2, { notify: async (_url, n) => void bodies.push(n) });
    h.orchestrator.putSettings(settings);
    const run = h.createTicket();
    const hint = { kind: "hidden" as const, certainty: "checked" as const, target: "~/HINT-TARGET/x", settings: [{ where: "gates.json" as const, name: "sandbox.home_ro", value: "HINT-VALUE" }], no_setting: "HINT-WHY" };
    prepare(h, run.id);
    gatesRound(h, run.id, 0, [{ sandbox_hints: [hint] }]);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 2, output_tail: "boom", sandbox_hints: [hint] }]);
    const fix = h.take("session.send");
    h.result(fix);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 2, [{ sandbox_hints: [hint] }]);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id).state).toBe("to_evaluate");
    await new Promise((resolve) => setImmediate(resolve));
    const sent = JSON.stringify(h.sent.filter((f) => f.type === "command" && f.command.type !== "gates.run"));
    expect(sent).toContain("The gates of round 1 failed");
    expect(sent).not.toMatch(/HINT-/);
    expect(bodies.length).toBeGreaterThan(0);
    expect(JSON.stringify(bodies)).not.toMatch(/HINT-/);
  });

  it("notifies once for each change to to_evaluate, needs_attention and delivered", async () => {
    const sent: { url: string; state: string; reason: string | undefined; link: string | undefined }[] = [];
    const bodies: RunNotification[] = [];
    const h = new Harness(":memory:", 2, {
      notify: async (url, n) => {
        sent.push({ url, state: n.run.state, reason: n.reason, link: n.url });
        bodies.push(n);
      },
    });
    h.orchestrator.putSettings(settings);
    const run = h.createTicket();
    toEvaluate(h, run.id);
    deliver(h, run.id, false);
    deliver(h, run.id);
    await new Promise((resolve) => setImmediate(resolve));
    const link = `http://orchestrator:7400/#/runs/${run.id}`;
    expect(sent).toEqual([
      { url: settings.webhook_url, state: "to_evaluate", reason: undefined, link },
      { url: settings.webhook_url, state: "needs_attention", reason: "delivery failed at the step push: remote rejected", link },
      { url: settings.webhook_url, state: "delivered", reason: undefined, link },
    ]);
    expect(bodies.at(-1)).toEqual({
      type: "run.state",
      run: {
        id: run.id,
        kind: "ticket",
        repo: "solar",
        state: "delivered",
        title: "Add a dry-run flag",
        ticket: { number: 12 },
        pr_url: "https://github.com/acme/solar/pull/13",
        updated_at: expect.any(String),
      },
      url: link,
    });
  });

  it("asks the runner for the PR state of a delivered run and keeps it across a restart", () => {
    const h = fileHarness();
    const run = h.createTicket();
    const other = h.createTicket();
    toEvaluate(h, run.id);
    h.orchestrator.pollPrs();
    h.none("pr.status");

    deliver(h, run.id);
    h.orchestrator.pollPrs();
    const ask = h.take("pr.status");
    expect(ask.command).toEqual({ type: "pr.status", run_id: run.id, repo: "acme/solar", branch: "feature/GH-12", facts: true });
    h.result(ask);
    h.none("pr.status");
    expect(h.run(other.id).pr_state).toBeUndefined();

    const events = h.events(run.id).length;
    h.orchestrator.runnerPrStatus("m2", { type: "pr.status", run_id: run.id, state: "merged", checks: "passing" });
    expect(h.run(run.id).pr_state).toBeUndefined();
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, error: "gh is not logged in" });
    expect(h.run(run.id).pr_checked_at).toBeUndefined();
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, state: "open", checks: "pending", url: "https://github.com/acme/solar/pull/13" });
    expect(h.run(run.id)).toMatchObject({ state: "delivered", pr_state: "open", pr_checks: "pending", pr_checked_at: expect.any(String) });
    expect(h.events(run.id)).toHaveLength(events);

    h.restart();
    expect(h.run(run.id)).toMatchObject({ pr_state: "open", pr_checks: "pending" });
    h.connect();
    expect(h.take("pr.status").command).toMatchObject({ run_id: run.id });
    h.orchestrator.pollPrs(Date.now() + 15 * 86_400_000);
    h.none("pr.status");
    h.disconnect();
    h.orchestrator.pollPrs();
    h.none("pr.status");

    h.connect();
    h.none("pr.status");
    h.orchestrator.pollPrs(Date.now() + 60_000);
    h.take("pr.status");
    h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, state: "merged", checks: "passing" });
    h.orchestrator.pollPrs();
    h.connect();
    h.none("pr.status");
    expect(h.run(run.id)).toMatchObject({ pr_state: "merged", pr_checks: "passing" });
  });

  it("asks for the PR state of a project in a GitLab subgroup", () => {
    const h = fileHarness();
    const run = h.createTicket();
    toEvaluate(h, run.id, "group/sub/solar");
    deliver(h, run.id, true, "group/sub/solar");
    h.orchestrator.pollPrs();
    expect(h.take("pr.status").command).toEqual({ type: "pr.status", run_id: run.id, repo: "group/sub/solar", branch: "feature/GH-12", facts: true });
  });

  it("marks a run whose branch has no PR, asks less often, warns once and recovers when a PR appears", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const h = fileHarness();
      const run = h.createTicket();
      toEvaluate(h, run.id);
      deliver(h, run.id);
      const t = Date.now();
      h.orchestrator.pollPrs(t);
      h.result(h.take("pr.status"));
      const notFound = { type: "pr.status", run_id: run.id, not_found: true, error: "no pull request of acme/solar has the head feature/GH-12" } as const;
      h.orchestrator.runnerPrStatus("m1", notFound);
      const since = h.run(run.id).pr_not_found_since;
      expect(since).toEqual(expect.any(String));
      expect(h.run(run.id).pr_checked_at).toBe(since);
      expect(h.run(run.id).pr_state).toBeUndefined();

      h.orchestrator.pollPrs(t + 30_000);
      h.none("pr.status");
      h.orchestrator.pollPrs(t + 600_000);
      h.take("pr.status");
      // The runner of today sends only the error text; an older server knows only that.
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, error: notFound.error });
      expect(h.run(run.id).pr_not_found_since).toBe(since);
      h.orchestrator.pollPrs(t + 600_000 + 500_000);
      h.none("pr.status");
      h.orchestrator.pollPrs(t + 600_000 + 601_000);
      h.take("pr.status");
      h.orchestrator.pollPrs(t + 3 * 3_600_000);
      h.take("pr.status");
      h.orchestrator.pollPrs(t + 3 * 3_600_000 + 3_599_000);
      h.none("pr.status");
      h.orchestrator.pollPrs(t + 4 * 3_600_000);
      h.take("pr.status");
      expect(warn.mock.calls.filter(([line]) => String(line).includes("no pull request has the branch"))).toHaveLength(1);

      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, error: "gh is not logged in" });
      expect(h.run(run.id).pr_not_found_since).toBe(since);
      expect(warn.mock.calls.at(-1)?.[0]).toContain("could not read the PR");

      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, state: "open", checks: "pending" });
      expect(h.run(run.id)).toMatchObject({ pr_state: "open", pr_checks: "pending" });
      expect(h.run(run.id)).not.toHaveProperty("pr_not_found_since");
      h.orchestrator.pollPrs(t + 4 * 3_600_000 + 60_000);
      h.take("pr.status");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("a run branch already on the remote", () => {
  it("tells the implement session and the evidence pack, and keeps only a web link of the pull request", () => {
    const h = new Harness();
    h.connect();
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "", labels: [], ticket_key: "GH" });
    h.emit(run.id, {
      type: "workspace.prepared",
      path: "/w/solar",
      repo: "solar",
      base_ref: "origin/main",
      base_sha: "base123",
      fetched: true,
      branch: "feature/GH-12",
      forge: "gitlab",
      remote_branch: { found: true, sha: "0123456789abcdef0123", fetched: true, fast_forward: true, change_request_url: "https://gitlab.com/acme/solar/-/merge_requests/40" },
    });
    h.result(start);
    h.result(h.take("gates.run"));
    h.emit(run.id, { type: "gates.finished", round: 0, configured: true });
    const text = h.take("session.start").command;
    const prompt = text.type === "session.start" ? text.prompt : "";
    expect(prompt).toContain(
      "The branch feature/GH-12 already exists on origin (commit 0123456789ab, open change request https://gitlab.com/acme/solar/-/merge_requests/40). Your clone starts from origin/main, not from that branch. After the approval, the push of the delivery will move that branch forward, and its open merge request will get the new title and body.",
    );
    expect(prompt).toContain("Read what it holds before you start: `git log HEAD..origin/feature/GH-12` and `git diff HEAD...origin/feature/GH-12`.");
    expect(h.orchestrator.evidence(run.id).remote_branches).toEqual([{ found: true, sha: "0123456789abcdef0123", fetched: true, fast_forward: true, change_request_url: "https://gitlab.com/acme/solar/-/merge_requests/40" }]);

    const other = h.createTicket();
    const second = h.take("run.start");
    h.emit(other.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "Add a dry-run flag", body: "", labels: [], ticket_key: "GH" });
    h.emit(other.id, {
      type: "workspace.prepared",
      path: "/w/solar",
      repo: "solar",
      base_ref: "origin/main",
      base_sha: "base123",
      fetched: true,
      branch: "feature/GH-12",
      remote_branch: { found: true, sha: "0123456789abcdef0123", fetched: false, change_request_url: "javascript:alert(1)", error: "feature/GH-12 is on origin but could not be fetched: git fetch: denied" },
    });
    h.result(second);
    h.result(h.take("gates.run"));
    h.emit(other.id, { type: "gates.finished", round: 0, configured: true });
    const otherStart = h.take("session.start").command;
    const otherPrompt = otherStart.type === "session.start" ? otherStart.prompt : "";
    expect(otherPrompt).toContain("The branch feature/GH-12 already exists on origin (commit 0123456789ab). Your clone starts from origin/main, not from that branch. After the approval, the push of the delivery will be refused if that branch holds commits that the base does not have.");
    expect(otherPrompt).toContain("It could not be fetched, so you cannot read it here.");
    expect(otherPrompt).not.toContain("javascript:");
    expect(h.orchestrator.evidence(other.id).remote_branches).toEqual([{ found: true, sha: "0123456789abcdef0123", fetched: false, error: "feature/GH-12 is on origin but could not be fetched: git fetch: denied" }]);
  });

  it("says nothing in the prompt when the branch is not on the remote", () => {
    const h = new Harness();
    h.connect();
    const run = h.createTicket();
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/solar", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" });
    h.emit(run.id, { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "origin/main", base_sha: "base123", fetched: true, branch: "feature/GH-12", remote_branch: { found: false } });
    h.result(start);
    h.result(h.take("gates.run"));
    h.emit(run.id, { type: "gates.finished", round: 0, configured: true });
    const command = h.take("session.start").command;
    expect(command.type === "session.start" ? command.prompt : "").not.toContain("already exists");
    expect(h.orchestrator.evidence(run.id).remote_branches).toEqual([{ found: false }]);
  });
});

describe("workspace runs", () => {
  const prepared = (runId: string, h: Harness): void => {
    h.emit(runId, { type: "ticket.fetched", repo: "acme/api", number: 12, title: "Add a field", body: "Both sides.", labels: [], ticket_key: "GH" });
    h.emit(runId, {
      type: "workspace.prepared",
      path: "/r/ws",
      repo: "work",
      base_ref: "",
      base_sha: "",
      fetched: true,
      branch: "feature/GH-12",
      workspace: "work",
      repos: [
        { repo: "solar", project: "acme/api", path: "/r/ws/api", base_ref: "origin/main", base_sha: "a1", fetched: true },
        { repo: "web", project: "acme/web", path: "/r/ws/apps/web", base_ref: "origin/main", base_sha: "b1", fetched: true },
      ],
    });
  };
  const workspaceHarness = (): Harness => {
    const h = new Harness();
    h.capabilities = ["ticket", "workspace"];
    h.workspace = "work";
    h.connect();
    return h;
  };

  it("waits for a machine with the workspace, then sends it in run.start, skips the baseline and names the repos to the implement session", () => {
    const h = new Harness();
    const run = h.createTicket({ workspace: "work" });
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: "no machine that can do workspace runs has the workspace work" });
    h.none("run.start");
    h.capabilities = ["ticket", "workspace"];
    h.workspace = "work";
    h.connect();
    const start = h.take("run.start");
    expect(start.command).toEqual({ type: "run.start", kind: "ticket", run_id: run.id, repo: "solar", ticket: { number: 12 }, limits: {}, workspace: "work" });
    prepared(run.id, h);
    h.result(start);
    expect(h.stages(run.id)).toEqual(["+prepare", "-prepare:passed", "+baseline0", "-baseline0:skipped", "+implement1"]);
    h.none("gates.run");
    const implement = h.take("session.start");
    expect(implement.command).toMatchObject({ stage: "implement", read_only: false });
    const text = implement.command.type === "session.start" ? implement.command.prompt : "";
    expect(text).toContain("one clone per repository, each on the branch feature/GH-12");
    expect(text).toContain("- api (repo solar, acme/api)\n- apps/web (repo web, acme/web)");
    expect(text).toContain("The top folder is not a git repository. Run git for one clone with `git -C <clone>`, for example `git -C api status`.");
    expect(h.run(run.id)).toMatchObject({ state: "preparing", stage: "implement", branch: "feature/GH-12" });
  });

  it("names the repos whose run branch is already on the remote, with the commands to read it", () => {
    const h = workspaceHarness();
    const run = h.createTicket({ workspace: "work" });
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/api", number: 12, title: "Add a field", body: "", labels: [], ticket_key: "GH" });
    h.emit(run.id, {
      type: "workspace.prepared",
      path: "/r/ws",
      repo: "work",
      base_ref: "",
      base_sha: "",
      fetched: true,
      branch: "feature/GH-12",
      workspace: "work",
      repos: [
        { repo: "solar", project: "acme/api", path: "/r/ws/api", base_ref: "origin/main", base_sha: "a1", fetched: true, remote_branch: { found: false } },
        { repo: "web", project: "acme/web", path: "/r/ws/apps/web", base_ref: "origin/dev", base_sha: "b1", fetched: true, remote_branch: { found: true, sha: "feedfacefeedface", fetched: true, fast_forward: false } },
      ],
    });
    h.result(start);
    const command = h.take("session.start").command;
    const text = command.type === "session.start" ? command.prompt : "";
    expect(text).toContain("The branch feature/GH-12 already exists on the origin of repo web (commit feedfacefeed). Your clone starts from origin/dev, not from that branch. After the approval, the push of the delivery will be refused while that branch holds other commits.");
    expect(text).toContain("`git -C apps/web log HEAD..origin/feature/GH-12` and `git -C apps/web diff HEAD...origin/feature/GH-12`.");
    expect(text).not.toContain("origin of repo solar");
    expect(h.orchestrator.evidence(run.id).remote_branches).toEqual([
      { repo: "solar", found: false },
      { repo: "web", found: true, sha: "feedfacefeedface", fetched: true, fast_forward: false },
    ]);
  });

  it("needs attention when the runner reports no repos for a workspace run", () => {
    const h = workspaceHarness();
    const run = h.createTicket({ workspace: "work" });
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/api", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" });
    h.emit(run.id, { type: "workspace.prepared", path: "/r/solar", repo: "solar", base_ref: "main", base_sha: "x", fetched: true, branch: "feature/GH-12" });
    h.result(start);
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "the runner did not report the repos of the workspace run" });
  });

  it("sends the picked repos in run.start and shows them in the evidence pack; needs attention when the runner prepared others", () => {
    const pickHarness = (): Harness => {
      const h = new Harness();
      h.capabilities = ["ticket", "workspace", "workspace_pick"];
      h.workspace = "work";
      h.repos = ["solar", "web", "docs"];
      h.connect();
      return h;
    };
    const h = pickHarness();
    const run = h.createTicket({ workspace: "work", picked_repos: ["solar", "web"] });
    expect(run.picked_repos).toEqual(["solar", "web"]);
    const start = h.take("run.start");
    expect(start.command).toMatchObject({ workspace: "work", picked_repos: ["solar", "web"] });
    prepared(run.id, h);
    h.result(start);
    expect(h.run(run.id)).toMatchObject({ state: "preparing", stage: "implement", picked_repos: ["solar", "web"], workspace_repos: ["solar", "web"] });
    expect(h.orchestrator.evidence(run.id)).toMatchObject({ workspace_repos: ["solar", "web"], picked_repos: ["solar", "web"] });

    const all = h.createTicket({ workspace: "work" });
    const allStart = h.take("run.start", (f) => f.command.type === "run.start" && f.command.run_id === all.id);
    expect(allStart.command).not.toHaveProperty("picked_repos");
    prepared(all.id, h);
    h.result(allStart);
    expect(h.orchestrator.evidence(all.id)).toMatchObject({ workspace_repos: ["solar", "web"] });
    expect(h.orchestrator.evidence(all.id)).not.toHaveProperty("picked_repos");

    const h2 = pickHarness();
    const wrong = h2.createTicket({ workspace: "work", picked_repos: ["web"] });
    const wrongStart = h2.take("run.start");
    prepared(wrong.id, h2);
    h2.result(wrongStart);
    expect(h2.run(wrong.id)).toMatchObject({ state: "needs_attention", attention_reason: "the runner prepared the repos solar, web, not the picked repos web" });
    h2.none("session.start");
  });

  it("puts a queued workspace run back in the queue when its machine comes back without the capability", () => {
    const h = workspaceHarness();
    const run = h.createTicket({ workspace: "work", ticket_number: undefined, ticket_key: "PROJ-4", repo: undefined });
    h.capabilities = ["ticket", "ticket_key", "workspace"];
    h.connect();
    expect(h.take("run.start").command).toMatchObject({ repo: "work", ticket: { key: "PROJ-4" }, workspace: "work" });
    h.disconnect();
    h.capabilities = ["ticket", "ticket_key"];
    h.workspace = undefined;
    h.connect();
    h.none("run.start");
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
    expect(h.events(run.id)).toContainEqual({ type: "log", level: "warn", message: "machine m1 reconnected and its runner cannot do workspace runs; the run is back in the queue" });
  });

  it("puts a queued workspace run with picked repos back in the queue when its runner comes back unable to clone only them", () => {
    const h = workspaceHarness();
    h.capabilities = ["ticket", "workspace", "workspace_pick"];
    h.connect();
    const run = h.createTicket({ workspace: "work", picked_repos: ["solar"] });
    expect(h.take("run.start").command).toMatchObject({ picked_repos: ["solar"] });
    h.disconnect();
    h.capabilities = ["ticket", "workspace"];
    h.connect();
    h.none("run.start");
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null });
    expect(h.events(run.id)).toContainEqual({ type: "log", level: "warn", message: "machine m1 reconnected and its runner cannot clone only the picked repos of a workspace run; the run is back in the queue" });
  });

  it("puts a queued workspace run back in the queue when its machine comes back with another workspace", () => {
    const h = workspaceHarness();
    const run = h.createTicket({ workspace: "work" });
    h.take("run.start");
    h.disconnect();
    h.workspace = "other";
    h.connect();
    h.none("run.start");
    expect(h.run(run.id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: "no machine that can do workspace runs has the workspace work" });
    expect(h.events(run.id)).toContainEqual({ type: "log", level: "warn", message: "machine m1 reconnected and its workspace is not work; the run is back in the queue" });
  });

  it("ends a workspace run whose preparation began when its machine comes back without the capability", () => {
    const h = workspaceHarness();
    const run = h.createTicket({ workspace: "work" });
    h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/api", number: 12, title: "t", body: "", labels: [], ticket_key: "GH" });
    expect(h.run(run.id)).toMatchObject({ state: "preparing" });
    h.disconnect();
    h.capabilities = ["ticket"];
    h.workspace = undefined;
    h.connect();
    h.none("run.start");
    expect(h.run(run.id)).toMatchObject({ state: "failed" });
    expect(JSON.stringify(h.events(run.id))).toContain("machine m1 reconnected and its runner cannot do workspace runs");
  });

  // A workspace run of the harness up to its first gate round.
  const toGates = (h: Harness, text = reportText()): Run => {
    const run = h.createTicket({ workspace: "work" });
    const start = h.take("run.start");
    prepared(run.id, h);
    h.result(start);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, text);
    return run;
  };
  type RepoRound = {
    repo: string;
    files?: DiffFile[];
    ignored?: string[];
    truncated?: boolean;
    configured?: boolean;
    setup?: { ok: boolean; baseline?: true }[];
    baseline?: Partial<GateResult>[];
    gates?: Partial<GateResult>[];
    capture_error?: string;
    base_copy_error?: string;
    changed_during?: string[];
    // The runner lists the tree but sends no diff.captured of it.
    no_diff?: true;
  };
  const treeOf = (repo: string, n: number): string => `t-${repo}-${n}`;
  // One gate round of a workspace run, as the runner reports it: captures, then setup and gates per repo, then one gates.finished.
  const wsRound = (
    h: Harness,
    runId: string,
    n: number,
    repos: RepoRound[],
    extra: { touched?: string[]; capture_error?: string; unchanged_ignored?: { repo: string; ignored: string[]; ignored_incomplete?: true }[] } = {},
  ): void => {
    const command = h.take("gates.run");
    expect(command.command).toEqual({ type: "gates.run", run_id: runId, round: n });
    h.result(command);
    for (const r of repos) {
      if (r.capture_error !== undefined || r.no_diff === true) continue;
      h.emit(runId, {
        type: "diff.captured",
        repo: r.repo,
        round: n,
        base_sha: r.repo === "solar" ? "a1" : "b1",
        files: r.files ?? FILES,
        patch: `diff --git a/${r.repo}`,
        truncated: r.truncated ?? false,
        tree: treeOf(r.repo, n),
        ...(r.ignored !== undefined ? { ignored: r.ignored } : {}),
      });
    }
    for (const r of repos) {
      for (const step of r.setup ?? []) {
        h.emit(runId, { type: "setup.finished", repo: r.repo, round: n, ...(step.baseline ? { baseline: true } : {}), cmd: "npm ci", ok: step.ok, exit_code: step.ok ? 0 : 1, duration_ms: 1, output_tail: "" });
      }
      for (const gate of r.baseline ?? []) h.emit(runId, gateFinished(0, { repo: r.repo, ...gate }));
      for (const gate of r.gates ?? []) h.emit(runId, gateFinished(n, { repo: r.repo, ...gate }));
    }
    const entries = repos.map((r) => ({
      repo: r.repo,
      ...(r.capture_error === undefined ? { tree: treeOf(r.repo, n) } : { capture_error: r.capture_error }),
      configured: r.configured ?? true,
      ...(r.changed_during !== undefined ? { changed_during: r.changed_during } : {}),
      ...(r.base_copy_error !== undefined ? { base_copy_error: r.base_copy_error } : {}),
    }));
    if (extra.capture_error !== undefined) h.emit(runId, { type: "gates.finished", round: n, configured: true, capture_error: extra.capture_error });
    else {
      h.emit(runId, {
        type: "gates.finished",
        round: n,
        configured: entries.some((e) => e.configured),
        repos: entries,
        ...(extra.touched !== undefined ? { touched: extra.touched } : {}),
        ...(extra.unchanged_ignored !== undefined ? { unchanged_ignored: extra.unchanged_ignored } : {}),
      });
    }
  };
  const verdictOf = (h: Harness, runId: string, n: number): Extract<Event, { type: "gates.verdict" }> => {
    const verdict = h.events(runId).find((e): e is Extract<Event, { type: "gates.verdict" }> => e.type === "gates.verdict" && e.round === n);
    if (verdict === undefined) throw new Error(`no verdict of round ${n}`);
    return verdict;
  };
  const row = (gate_id: string, verdict: "passed" | "failed" | "baseline_broken", repo?: string, newFailures: string[] = []) => ({
    ...(repo !== undefined ? { repo } : {}),
    gate_id,
    required: true,
    verdict,
    new_failures: newFailures,
    fixed: [],
  });
  const own = (repo?: string) => [row(EMPTY_DIFF_GATE, "passed", repo), row(DIFF_SIZE_GATE, "passed", repo)];

  it("judges each gate against the baseline of its own repo, sends only the failing repo to the fix round, and expires a passed verdict for all repos together", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    const old = { status: "failed" as const, exit_code: 1, failing_tests: ["a::old"], tests_total: 10 };
    wsRound(h, run.id, 1, [
      { repo: "solar", setup: [{ ok: true, baseline: true }, { ok: true }], baseline: [old], gates: [old] },
      { repo: "web", baseline: [{ failing_tests: [], tests_total: 10 }], gates: [old] },
    ]);
    const first = verdictOf(h, run.id, 1);
    expect(first).toEqual({
      type: "gates.verdict",
      round: 1,
      passed: false,
      verdicts: [row("test", "passed", "solar"), row(DIFF_TRUNCATED_GATE, "passed", "solar"), row("test", "failed", "web", ["a::old"]), row(DIFF_TRUNCATED_GATE, "passed", "web"), ...own()],
      trees: [
        { repo: "solar", tree: "t-solar-1" },
        { repo: "web", tree: "t-web-1" },
      ],
    });
    expect(h.stages(run.id).slice(-2)).toEqual(["-gates1:failed", "+fix1"]);
    expect(h.events(run.id)).toContainEqual({ type: "stage.ended", stage: "gates", round: 1, outcome: "failed", reason: "failed: web/test" });
    const fix = h.take("session.send");
    const text = fix.command.type === "session.send" ? fix.command.text : "";
    expect(text).toContain("Repo web, in apps/web:\n\nGate test:");
    expect(text).toContain("- new failing tests: a::old");
    expect(text).not.toContain("Repo solar");
    expect(h.run(run.id)).toMatchObject({ state: "running", gates_passed: false });

    h.result(fix);
    turn(h, run.id, IMPL, reportText());
    wsRound(h, run.id, 2, [{ repo: "solar", gates: [old] }, { repo: "web", gates: [{}], changed_during: ["dist/x.js"] }], { touched: ["docs"] });
    expect(verdictOf(h, run.id, 2)).toMatchObject({ passed: true, trees: [{ repo: "solar", tree: "t-solar-2" }, { repo: "web", tree: "t-web-2" }] });
    expect(verdictOf(h, run.id, 2)).not.toHaveProperty("tree");
    const reviewCommand = h.unread().find((frame) => frame.command.type === "session.start")?.command;
    const reviewPromptText = reviewCommand?.type === "session.start" ? reviewCommand.prompt : "";
    expect(reviewPromptText).toContain("see the change of a clone with `git -C <clone> status` and `git -C <clone> diff <base commit>`");
    expect(reviewPromptText).toContain("That diff does not show a new file that git does not track yet: such files are in `git -C <clone> status`, and you must read them directly.");
    expect(reviewPromptText).not.toContain("git commands do not work");
    expect(reviewPromptText).toContain("- api (repo solar, acme/api), from base commit a1:\n  - changed: api/src/cli.ts\n- apps/web (repo web, acme/web), from base commit b1:\n  - changed: apps/web/src/cli.ts");
    expect(reviewPromptText).toContain('Set "repo" of a finding to the repo it is about');
    expect(reviewPromptText).not.toContain("git diff --cached");
    closeReview(h, run.id, review(h, run.id, 1, reviewText([{ ...blocker, severity: "major", repo: "web" }])));
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", gates_passed: true });

    const pack = h.orchestrator.evidence(run.id);
    expect(pack).toMatchObject({
      workspace: "work",
      gates_passed: true,
      gates_configured: true,
      trees: [{ repo: "solar", tree: "t-solar-2" }, { repo: "web", tree: "t-web-2" }],
      touched_during_gates: ["docs"],
      changed_during_gates: [],
      latest: { round: 2, passed: true },
    });
    expect(pack.repos).toEqual([
      { repo: "solar", project: "acme/api", base_sha: "a1", tree: "t-solar-2", diff: { files: FILES, added: 12, removed: 3, patch: "diff --git a/solar", truncated: false }, gates_configured: true, changed_during_gates: [] },
      { repo: "web", project: "acme/web", base_sha: "b1", tree: "t-web-2", diff: { files: FILES, added: 12, removed: 3, patch: "diff --git a/web", truncated: false }, gates_configured: true, changed_during_gates: ["dist/x.js"] },
    ]);
    for (const key of ["tree", "diff", "base_sha", "sandbox_opened"]) expect(pack).not.toHaveProperty(key);
    expect(pack.review?.findings).toEqual([expect.objectContaining({ repo: "web", title: "flag is ignored" })]);
    const trees = pack.trees ?? [];
    const approve = (over: Partial<EvaluateRequest>) => () => h.orchestrator.evaluate(run.id, { decision: "approve", override: false, ...over });
    expect(approve({ tree: "t-web-2" })).toThrow(expect.objectContaining({ status: 400, message: "approve of a workspace run needs the trees of the evidence you looked at" }));
    for (const wrong of [[trees[0]], [...trees, { repo: "docs", tree: "t-docs" }], [trees[0], { repo: "web", tree: "t-web-1" }]]) {
      expect(approve({ trees: wrong as { repo: string; tree: string }[] })).toThrow(expect.objectContaining({ status: 409, message: "The run has a newer change than the one you looked at. Reload the evaluation." }));
    }
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, trees: [...trees].reverse() });
    expect(h.events(run.id)).toContainEqual({ type: "evaluation.recorded", decision: "approve", override: false, trees });
    expect(h.run(run.id)).toMatchObject({ state: "delivering", stage: "deliver" });
    expect(h.stages(run.id).slice(-2)).toEqual(["-evaluate:passed", "+deliver"]);
    h.none("run.deliver");
    const deliver = h.take("workspace.deliver");
    expect(deliver.command).toMatchObject({ repos: [{ repo: "solar", tree: "t-solar-2" }, { repo: "web", tree: "t-web-2" }] });
    const bodies = deliver.command.type === "workspace.deliver" ? deliver.command.repos.map((r) => r.pr_body) : [];
    expect(bodies[0]).not.toContain("flag is ignored");
    expect(bodies[1]).toContain("[major] flag is ignored");
  });

  it("takes an approved plan to the review, the evaluation and the pull request of each repo", () => {
    const h = workspaceHarness();
    h.capabilities = ["ticket", "workspace", "plan_step", "plan_workspace"];
    h.connect();
    const run = h.createTicket({ workspace: "work", plan: true });
    const start = h.take("run.start");
    prepared(run.id, h);
    h.result(start);
    const planning = h.take("session.start");
    h.result(planning);
    h.emit(run.id, { type: "session.started", model: "m", cwd: "/w", permission_mode: "dontAsk", stage: "prepare", read_only: true }, "s-plan");
    const plan = { goal: "g", changes: [{ paths: ["solar/src/cli.ts", "web/package.json"], what: "w" }], checks: [], not_doing: [], questions: [] };
    turn(h, run.id, "s-plan", fence(plan));
    closeReview(h, run.id, "s-plan");
    const proposed = h.events(run.id).find((e): e is Extract<Event, { type: "plan.proposed" }> => e.type === "plan.proposed");
    h.orchestrator.decidePlan(run.id, { number: 1, hash: proposed?.hash ?? "", decision: "approve" });
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    wsRound(h, run.id, 1, [{ repo: "solar", gates: [{}] }, { repo: "web", gates: [{}] }]);
    const asked = h.unread().find((frame) => frame.command.type === "session.start")?.command;
    const prompt = asked?.type === "session.start" ? asked.prompt : "";
    expect(prompt).toContain("A path of the plan starts with the alias of its repo");
    expect(prompt).toContain("solar/src/cli.ts, web/package.json: w");
    closeReview(h, run.id, review(h, run.id, 1, reviewText([])));
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.plan_step).toMatchObject({ decision: "approve", plan });
    expect(pack.repos?.map((r) => r.repo)).toEqual(["solar", "web"]);
    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, trees: pack.trees ?? [] });
    const deliver = h.take("workspace.deliver");
    const bodies = deliver.command.type === "workspace.deliver" ? deliver.command.repos.map((r) => r.pr_body) : [];
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect(body.split(PLAN_APPROVED_LINE)).toHaveLength(2);
  });

  it("refuses to approve a workspace run while the session works, and before any gate round captured a change", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    const gates = h.take("gates.run");
    h.result(gates);
    h.emit(run.id, { type: "gates.finished", round: 1, configured: true, capture_error: "api/.git/config changed in the run workspace" });
    expect(h.run(run.id).state).toBe("needs_attention");
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: true, trees: [] })).toThrow(
      expect.objectContaining({ status: 409, message: "There is no captured change to deliver. Let the gates run once." }),
    );
    prompt(h, run.id, IMPL);
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: true, trees: [] })).toThrow(expect.objectContaining({ status: 409, message: "The session is still working." }));
  });

  // A workspace run of the harness with both repos changed and passed, waiting for the evaluation.
  const wsToEvaluate = (h: Harness): Run => {
    const run = toGates(h);
    wsRound(h, run.id, 1, [
      { repo: "solar", gates: [{}] },
      { repo: "web", gates: [{}] },
    ]);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id).state).toBe("to_evaluate");
    return run;
  };
  const approveShown = (h: Harness, runId: string, override = false): void => {
    h.orchestrator.evaluate(runId, { decision: "approve", override, trees: h.orchestrator.evidence(runId).trees ?? [] });
  };
  const delivered = (repo: string, n: number): Event => ({ type: "delivery.finished", repo, ok: true, branch: "feature/GH-12", commit_sha: `c-${repo}-${n}`, pr_url: `https://github.com/acme/${repo === "solar" ? "api" : repo}/pull/${n}` });
  const deliverCommandOf = (frame: CommandFrame): Extract<Command, { type: "workspace.deliver" }> => {
    if (frame.command.type !== "workspace.deliver") throw new Error(`not workspace.deliver: ${frame.command.type}`);
    return frame.command;
  };

  it("sends one workspace.deliver with a tree and a body per repo, and is delivered only after the event for the whole delivery", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    expect(h.run(run.id)).toMatchObject({ state: "delivering", stage: "deliver" });
    const frame = h.take("workspace.deliver");
    expect(frame.command_id).toBe(`${run.id}:deliver:1`);
    const command = deliverCommandOf(frame);
    expect(command).toMatchObject({ run_id: run.id, commit_title: "feat(GH-12): add the dry-run flag", pr_title: "feat(GH-12): add the dry-run flag" });
    expect(command.repos.map((r) => [r.repo, r.tree])).toEqual([
      ["solar", "t-solar-1"],
      ["web", "t-web-1"],
    ]);
    const [solar, web] = command.repos.map((r) => r.pr_body);
    // Only the repo whose tracker has the issue closes it.
    expect(solar?.split("\n")[0]).toBe("Closes #12");
    expect(web?.split("\n")[0]).toBe("Ticket: acme/api#12");
    expect(web).not.toContain("Closes");
    expect(web).toContain("| test | yes | passed | - |");
    expect(web).not.toContain(EMPTY_DIFF_GATE);
    h.result(frame);

    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, delivered("web", 4));
    expect(h.run(run.id).state).toBe("delivering");
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12" });
    const done = h.run(run.id);
    expect(done).toMatchObject({
      state: "delivered",
      change_requests: [
        { repo: "solar", project: "acme/api", url: "https://github.com/acme/api/pull/3" },
        { repo: "web", project: "acme/web", url: "https://github.com/acme/web/pull/4" },
      ],
    });
    expect(done).not.toHaveProperty("pr_url");
    expect(done.change_requests?.some((cr) => cr.no_longer_changed)).toBe(false);
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.delivery).toEqual({ ok: true });
    expect(pack.repos?.map((r) => [r.repo, r.delivery])).toEqual([
      ["solar", { ok: true, commit_sha: "c-solar-3", pr_url: "https://github.com/acme/api/pull/3" }],
      ["web", { ok: true, commit_sha: "c-web-4", pr_url: "https://github.com/acme/web/pull/4" }],
    ]);
    expect(notifiedRun(done)).toMatchObject({ workspace: "work", change_requests: [{ repo: "solar", url: "https://github.com/acme/api/pull/3" }, { repo: "web", url: "https://github.com/acme/web/pull/4" }] });
    // A GitHub issue gets no comment: the descriptions carry the links.
    h.none("ticket.comment");
  });

  it("keeps the link of each repo of a workspace run only when it is a change request of that repo's project", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    // web's link names the project of solar (acme/api): a project of the run, but not of this repo.
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, { ...delivered("web", 4), pr_url: "https://github.com/acme/api/pull/4" } as Event);
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12" });
    const done = h.run(run.id);
    expect(done.change_requests).toEqual([{ repo: "solar", project: "acme/api", url: "https://github.com/acme/api/pull/3" }]);
    expect(h.orchestrator.evidence(run.id).repos?.map((r) => [r.repo, r.delivery])).toEqual([
      ["solar", { ok: true, commit_sha: "c-solar-3", pr_url: "https://github.com/acme/api/pull/3" }],
      ["web", { ok: true, commit_sha: "c-web-4", link_refused: true }],
    ]);
  });

  it("checks the stored change requests of a workspace run again once at start", () => {
    const h = fileHarness();
    h.capabilities = ["ticket", "workspace"];
    h.workspace = "work";
    h.connect();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, { ...delivered("web", 4), pr_url: "https://github.com/acme/api/pull/4" } as Event);
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12" });
    // As a server stored it before the check: web's link of another repo's project, and solar's link missing.
    h.store.updateRun({ ...h.run(run.id), change_requests: [{ repo: "web", project: "acme/web", url: "https://github.com/acme/api/pull/4", state: "open", checks: "passing" }] });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    h.restart({}, true);
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("delivery link"));
    log.mockRestore();
    expect(h.run(run.id).change_requests).toEqual([{ repo: "solar", project: "acme/api", url: "https://github.com/acme/api/pull/3" }]);
    expect(lines).toEqual([
      expect.stringContaining('repo "web": delivery link "https://github.com/acme/api/pull/4" dropped: it is not a change request of the run\'s project'),
      expect.stringContaining('repo "solar": delivery link "https://github.com/acme/api/pull/3" restored'),
    ]);
  });

  it("names the delivered and the failed repos after a partial delivery, and approve again sends the same trees once more", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    const first = h.take("workspace.deliver");
    h.result(first);
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_step: "commit_msg", failed_at: "commit_msg", error: "the title needs a scope" });
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "delivery failed at the step commit_msg, so no repo was committed: the title needs a scope" });
    expect(h.run(run.id)).not.toHaveProperty("change_requests");

    approveShown(h, run.id);
    const second = h.take("workspace.deliver");
    expect(second.command_id).toBe(`${run.id}:deliver:2`);
    expect(deliverCommandOf(second).repos).toEqual(deliverCommandOf(first).repos);
    h.result(second);
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: "c-web", failed_step: "push", error: "rejected (fetch first)" });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "repos", error: "repo web failed at the step push: rejected (fetch first)" });
    expect(h.run(run.id)).toMatchObject({
      state: "needs_attention",
      attention_reason: "the delivery failed for repo web at the step push: rejected (fetch first). Delivered: repo solar. Approve again to deliver what is missing.",
      change_requests: [{ repo: "solar", project: "acme/api", url: "https://github.com/acme/api/pull/3" }],
    });
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.delivery).toEqual({ ok: false, failed_at: "repos", error: "repo web failed at the step push: rejected (fetch first)" });
    expect(pack.repos?.find((r) => r.repo === "web")?.delivery).toEqual({ ok: false, commit_sha: "c-web", failed_step: "push", error: "rejected (fetch first)" });

    approveShown(h, run.id);
    const third = h.take("workspace.deliver");
    expect(third.command_id).toBe(`${run.id}:deliver:3`);
    expect(deliverCommandOf(third).repos).toEqual(deliverCommandOf(first).repos);
    h.result(third);
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, delivered("web", 4));
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12" });
    expect(h.run(run.id)).toMatchObject({ state: "delivered", change_requests: [{ repo: "solar" }, { repo: "web" }] });
  });

  it("says that no repo was pushed when the check before the push fails, and names the drafts when a push or marking ready fails", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, { type: "delivery.finished", repo: "solar", ok: false, branch: "feature/GH-12", commit_sha: "c-api", failed_step: "push", error: "not pushed, so that no repo is pushed without the others: repo web cannot be pushed" });
    h.emit(run.id, { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: "c-web", failed_step: "push", error: "the check before the push failed: rejected (fetch first)" });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "before_push", error: "nothing was pushed by this try: repo web failed at the step push: the check before the push failed: rejected (fetch first)" });
    expect(h.run(run.id)).toMatchObject({
      state: "needs_attention",
      attention_reason:
        "nothing was pushed by this try: repo web failed at the step push: the check before the push failed: rejected (fetch first). No repo is pushed while one of them cannot be. Fix that repo, then approve again.",
    });
    expect(h.run(run.id)).not.toHaveProperty("change_requests");

    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, { type: "delivery.finished", repo: "solar", ok: true, branch: "feature/GH-12", commit_sha: "c-solar-3", pr_url: "https://github.com/acme/api/pull/3", draft: true });
    h.emit(run.id, { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: "c-web", failed_step: "push", error: "pre-receive hook declined" });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "repos", error: "repo web failed at the step push: pre-receive hook declined" });
    expect(h.run(run.id).attention_reason).toBe(
      "the delivery failed for repo web at the step push: pre-receive hook declined. Delivered: repo solar (as a draft). Approve again to deliver what is missing.",
    );
    expect(h.orchestrator.evidence(run.id).repos?.find((r) => r.repo === "solar")?.delivery).toMatchObject({ ok: true, draft: true });

    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, { type: "delivery.finished", repo: "web", ok: true, branch: "feature/GH-12", commit_sha: "c-web-4", pr_url: "https://github.com/acme/web/pull/4", draft: true });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "ready", error: "every repo is pushed, but these change requests are still drafts: repo web: HTTP 403" });
    expect(h.run(run.id)).toMatchObject({
      state: "needs_attention",
      attention_reason: "every repo is pushed, but these change requests are still drafts: repo web: HTTP 403. Approve again to mark them ready, or mark them ready by hand.",
    });
    expect(h.orchestrator.evidence(run.id).delivery).toEqual({ ok: false, failed_at: "ready", error: "every repo is pushed, but these change requests are still drafts: repo web: HTTP 403" });
  });

  it("names the repos pushed by an earlier try when the check before the push fails", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, { type: "delivery.finished", repo: "solar", ok: true, branch: "feature/GH-12", commit_sha: "c-solar-3", pr_url: "https://github.com/acme/api/pull/3", draft: true });
    h.emit(run.id, { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: "c-web", failed_step: "push", error: "the check before the push failed: rejected (fetch first)" });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "before_push", error: "nothing was pushed by this try: repo web failed at the step push: the check before the push failed: rejected (fetch first)" });
    expect(h.run(run.id).attention_reason).toBe(
      "nothing was pushed by this try: repo web failed at the step push: the check before the push failed: rejected (fetch first). No repo is pushed while one of them cannot be. Delivered earlier: repo solar (as a draft). Fix that repo, then approve again.",
    );
  });

  it("keeps a change request open and flags it when new work drops its repo from the change, and needs attention when the links fail", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, delivered("web", 4));
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "links", error: "repo web: HTTP 502" });
    expect(h.run(run.id)).toMatchObject({
      state: "needs_attention",
      attention_reason: "every repo has its change request, but the links between them could not be written: repo web: HTTP 502",
    });
    expect(h.run(run.id).change_requests?.map((cr) => cr.repo)).toEqual(["solar", "web"]);

    h.orchestrator.evaluate(run.id, { decision: "request_changes", override: false, text: "Leave the web page as it is." });
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    wsRound(h, run.id, 2, [{ repo: "solar", gates: [{}] }]);
    closeReview(h, run.id, review(h, run.id, 2, reviewText()));
    expect(h.run(run.id).state).toBe("to_evaluate");
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.trees).toEqual([{ repo: "solar", tree: "t-solar-2" }]);
    expect(pack.repos?.find((r) => r.repo === "web")).toEqual({
      repo: "web",
      project: "acme/web",
      gates_configured: false,
      changed_during_gates: [],
      no_longer_changed: true,
      delivery: { ok: true, commit_sha: "c-web-4", pr_url: "https://github.com/acme/web/pull/4" },
    });

    approveShown(h, run.id);
    const again = h.take("workspace.deliver");
    expect(deliverCommandOf(again).repos.map((r) => [r.repo, r.tree])).toEqual([["solar", "t-solar-2"]]);
    h.result(again);
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12" });
    expect(h.run(run.id)).toMatchObject({
      state: "delivered",
      change_requests: [
        { repo: "solar", url: "https://github.com/acme/api/pull/3" },
        { repo: "web", url: "https://github.com/acme/web/pull/4", no_longer_changed: true },
      ],
    });
    expect(h.run(run.id).change_requests?.[0]).not.toHaveProperty("no_longer_changed");
  });

  it("names no repo result of an earlier try when the runner answers only for the whole delivery", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: "c-web", failed_step: "pr", error: "HTTP 502" });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "repos", error: "repo web failed at the step pr: HTTP 502" });

    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", error: "the runner could not finish the delivery: disk full." });
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: "delivery failed: the runner could not finish the delivery: disk full." });
  });

  it("asks for the state of every change request of a delivered run and keeps it on its entry", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const h = workspaceHarness();
      const run = wsToEvaluate(h);
      approveShown(h, run.id);
      h.result(h.take("workspace.deliver"));
      h.emit(run.id, delivered("solar", 3));
      h.emit(run.id, delivered("web", 4));
      h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12" });
      const t0 = Date.now();
      h.orchestrator.pollPrs(t0);
      const asks = [h.take("pr.status"), h.take("pr.status")].map((f) => f.command);
      expect(asks).toEqual([
        { type: "pr.status", run_id: run.id, repo: "acme/api", branch: "feature/GH-12", facts: true },
        { type: "pr.status", run_id: run.id, repo: "acme/web", branch: "feature/GH-12", facts: true },
      ]);
      h.none("pr.status");

      // An answer without a project, or for a project the run has no change request in, is dropped.
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, state: "merged" });
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/other", state: "merged" });
      expect(h.run(run.id).change_requests?.some((cr) => cr.state !== undefined)).toBe(false);
      expect(h.run(run.id)).not.toHaveProperty("pr_state");

      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/web", state: "merged", checks: "passing" });
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/api", not_found: true, error: "no pull request of acme/api has the head feature/GH-12" });
      expect(h.run(run.id).change_requests).toEqual([
        { repo: "solar", project: "acme/api", url: "https://github.com/acme/api/pull/3", checked_at: expect.any(String), not_found_since: expect.any(String) },
        { repo: "web", project: "acme/web", url: "https://github.com/acme/web/pull/4", state: "merged", checks: "passing", checked_at: expect.any(String) },
      ]);

      // A merged change request is not asked again; the one not found is asked less often.
      h.orchestrator.pollPrs(t0 + 30_000);
      h.none("pr.status");
      h.orchestrator.pollPrs(t0 + 61_000);
      expect(h.take("pr.status").command).toMatchObject({ repo: "acme/api" });
      h.none("pr.status");
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/api", state: "closed", checks: "none" });
      expect(h.run(run.id).change_requests?.[0]).not.toHaveProperty("not_found_since");
      expect(h.run(run.id).change_requests?.[0]).toMatchObject({ state: "closed" });
      // Every change request is merged or closed: the poll of the run stops.
      h.orchestrator.pollPrs(t0 + 10 * 60_000);
      h.connect();
      h.none("pr.status");
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the state of both change requests when the forge of one cannot be read, and asks both again", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const h = workspaceHarness();
      const run = wsToEvaluate(h);
      approveShown(h, run.id);
      h.result(h.take("workspace.deliver"));
      h.emit(run.id, delivered("solar", 3));
      h.emit(run.id, delivered("web", 4));
      h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12" });
      const t0 = Date.now();
      h.orchestrator.pollPrs(t0);
      h.take("pr.status");
      h.take("pr.status");
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/api", state: "open", checks: "passing" });
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/web", state: "open", checks: "pending", other_base: "next" });
      expect(h.store.getRun(run.id)?.change_requests).toMatchObject([{ project: "acme/api" }, { project: "acme/web", other_base: "next" }]);
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/web", state: "open", checks: "pending", on_base: true });
      expect(h.store.getRun(run.id)?.change_requests?.[1]).toMatchObject({ on_base: true });
      expect(h.store.getRun(run.id)?.change_requests?.[1]).not.toHaveProperty("other_base");
      // An older runner says nothing of it.
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/web", state: "open", checks: "pending" });
      expect(h.store.getRun(run.id)?.change_requests?.[1]).not.toHaveProperty("on_base");
      const before = h.run(run.id).change_requests;
      h.orchestrator.runnerPrStatus("m1", { type: "pr.status", run_id: run.id, repo: "acme/web", error: "gh: HTTP 502" });
      expect(h.run(run.id).change_requests).toEqual(before);
      expect(before?.map((cr) => [cr.state, cr.checks])).toEqual([
        ["open", "passing"],
        ["open", "pending"],
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not read the PR of run"));
      h.orchestrator.pollPrs(t0 + 61_000);
      expect([h.take("pr.status"), h.take("pr.status")].map((f) => f.command)).toMatchObject([{ repo: "acme/api" }, { repo: "acme/web" }]);
    } finally {
      warn.mockRestore();
    }
  });

  it("counts a placed workspace run for every repo of its machine in the repo limits", () => {
    const h = new Harness(":memory:", 3);
    h.capabilities = ["ticket", "workspace"];
    h.workspace = "work";
    h.repos = ["solar", "web"];
    h.connect();
    h.orchestrator.putSettings({ repo_limits: { web: 1 }, templates: [] });
    const ws = h.createTicket({ workspace: "work" });
    h.take("run.start");
    const single = h.createTicket({ repo: "web" });
    expect(h.run(single.id)).toMatchObject({ state: "queued", machine_id: null, queued_reason: "the repo web is at its limit of 1 run" });
    const other = h.createTicket({ workspace: "work" });
    expect(h.run(other.id)).toMatchObject({ state: "queued", queued_reason: "the repo web of the workspace work is at its limit of 1 run" });
    expect(h.run(ws.id).machine_id).toBe("m1");
  });

  it("counts a placed workspace run in the repo limits after a restart, before its machine reconnects", () => {
    for (const prepare of [true, false]) {
      const h = fileHarness(3);
      h.capabilities = ["ticket", "workspace"];
      h.workspace = "work";
      h.repos = ["solar", "web"];
      h.connect();
      h.orchestrator.putSettings({ repo_limits: { web: 1 }, templates: [] });
      const ws = h.createTicket({ workspace: "work" });
      const start = h.take("run.start");
      if (prepare) {
        prepared(ws.id, h);
        h.result(start);
        expect(h.run(ws.id).workspace_repos).toEqual(["solar", "web"]);
      }
      h.restart();
      // Another machine with the repo web says hello first; the machine of the workspace run is still away.
      const other: Hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: "m2", hostname: "h2", runner_version: "0", labels: [], repos: ["web"], capacity: 2, capabilities: ["ticket"] };
      expect(h.orchestrator.runnerHello({ send: () => true, close: () => {} }, other, { kind: "shared" })).toBe(true);
      const single = h.createTicket({ repo: "web" });
      // Only a run whose repos are not known is named: it counts for web without knowing that it has web.
      const reason = prepare ? "the repo web is at its limit of 1 run" : `the repo web is at its limit of 1 run; workspace run ${ws.id} on offline machine m1 counts for it because its repos are not known`;
      expect(h.run(single.id), prepare ? "prepared" : "not prepared").toMatchObject({ state: "queued", machine_id: null, queued_reason: reason });
    }
  });

  it("marks the delivery of an older tree as stale, and names a pushed branch that new work dropped before it had a change request", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, delivered("solar", 3));
    h.emit(run.id, { type: "delivery.finished", repo: "web", ok: false, branch: "feature/GH-12", commit_sha: "c-web", failed_step: "pr", error: "HTTP 502" });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "repos", error: "repo web failed at the step pr: HTTP 502" });
    expect(h.run(run.id).state).toBe("needs_attention");
    // web is still part of the change, so its pushed branch is not left behind.
    expect(h.run(run.id).attention_reason).not.toContain("The branch");
    expect(h.orchestrator.evidence(run.id).repos?.find((r) => r.repo === "web")).not.toHaveProperty("branch_without_change_request");

    h.orchestrator.evaluate(run.id, { decision: "request_changes", override: false, text: "Leave the web page as it is." });
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    wsRound(h, run.id, 2, [{ repo: "solar", gates: [{}] }]);
    closeReview(h, run.id, review(h, run.id, 2, reviewText()));
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.repos?.find((r) => r.repo === "solar")?.delivery).toEqual({ ok: true, commit_sha: "c-solar-3", pr_url: "https://github.com/acme/api/pull/3", stale: true });
    expect(pack.repos?.find((r) => r.repo === "web")).toMatchObject({ branch_without_change_request: true });
    expect(pack.repos?.find((r) => r.repo === "web")).not.toHaveProperty("no_longer_changed");

    approveShown(h, run.id);
    h.result(h.take("workspace.deliver"));
    h.emit(run.id, { type: "delivery.finished", repo: "solar", ok: false, branch: "feature/GH-12", commit_sha: "c-solar-5", failed_step: "push", error: "rejected" });
    h.emit(run.id, { type: "delivery.finished", ok: false, branch: "feature/GH-12", failed_at: "repos", error: "repo solar failed at the step push: rejected" });
    expect(h.run(run.id).attention_reason).toContain(
      "The branch feature/GH-12 was pushed to repo web, which is no longer part of the change and has no change request; nothing deletes it.",
    );
    expect(h.orchestrator.evidence(run.id).repos?.find((r) => r.repo === "solar")?.delivery).toMatchObject({ ok: false, failed_step: "push" });
  });

  it("does not send workspace.deliver to a runner without the capability workspace, at the approval and at a reconnect", () => {
    const h = workspaceHarness();
    const run = wsToEvaluate(h);
    h.capabilities = ["ticket"];
    h.connect();
    approveShown(h, run.id);
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: WORKSPACE_DELIVER_UNSUPPORTED });
    expect(h.events(run.id)).toContainEqual(expect.objectContaining({ type: "evaluation.recorded", decision: "approve" }));
    h.none("workspace.deliver");

    h.capabilities = ["ticket", "workspace"];
    h.connect();
    approveShown(h, run.id);
    expect(h.take("workspace.deliver").command_id).toBe(`${run.id}:deliver:2`);
    expect(h.run(run.id).state).toBe("delivering");
    // No result: the runner went away before it answered, and came back older.
    h.disconnect();
    h.capabilities = ["ticket"];
    h.connect();
    h.none("workspace.deliver");
    expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: WORKSPACE_DELIVER_UNSUPPORTED });
  });

  it("sends the one ticket.comment after the whole delivery of a run named by a key", () => {
    const h = workspaceHarness();
    h.capabilities = ["ticket", "ticket_key", "workspace", "ticket_comment"];
    h.connect();
    const run = h.orchestrator.createRun({ kind: "ticket", workspace: "work", ticket_key: "PROJ-3", labels: [], limits: {}, priority: 0 });
    const start = h.take("run.start");
    h.emit(run.id, { type: "ticket.fetched", repo: "acme/api", number: 3, key: "PROJ-3", ticket_key: "PROJ", title: "Add a field", body: "", labels: [] });
    h.emit(run.id, {
      type: "workspace.prepared",
      path: "/r/ws",
      repo: "work",
      base_ref: "",
      base_sha: "",
      fetched: true,
      branch: "feature/PROJ-3",
      workspace: "work",
      repos: [
        { repo: "solar", project: "acme/api", path: "/r/ws/api", base_ref: "origin/main", base_sha: "a1", fetched: true },
        { repo: "web", project: "acme/web", path: "/r/ws/apps/web", base_ref: "origin/main", base_sha: "b1", fetched: true },
      ],
    });
    h.result(start);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    wsRound(h, run.id, 1, [{ repo: "solar", gates: [{}] }, { repo: "web", gates: [{}] }]);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    approveShown(h, run.id);
    const command = deliverCommandOf(h.take("workspace.deliver"));
    expect(command.repos.map((r) => r.pr_body.split("\n")[0])).toEqual(["Ticket: PROJ-3", "Ticket: PROJ-3"]);
    h.emit(run.id, delivered("solar", 3));
    h.none("ticket.comment");
    h.emit(run.id, delivered("web", 4));
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/PROJ-3" });
    expect(h.take("ticket.comment").command).toEqual({ type: "ticket.comment", run_id: run.id });
    h.none("ticket.comment");
  });

  it("approves a failed workspace round only with override, and never while a repo of the last round was not captured", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    wsRound(h, run.id, 1, [{ repo: "solar", gates: [{}] }, { repo: "web", capture_error: "a nested git repository at sub" }]);
    expect(h.run(run.id).state).toBe("needs_attention");
    const trees = h.orchestrator.evidence(run.id).trees ?? [];
    expect(trees).toEqual([{ repo: "solar", tree: "t-solar-1" }]);
    for (const override of [false, true]) {
      expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override, trees })).toThrow(
        "The last gate round could not capture the change of repo web, so the run cannot be approved, also not with override. Request changes or discard.",
      );
    }

    const other = workspaceHarness();
    const failing = toGates(other);
    wsRound(other, failing.id, 1, [{ repo: "web", gates: [{ status: "failed", exit_code: 1 }] }]);
    for (let n = 2; n <= MAX_FIX_ROUNDS + 1; n++) {
      other.result(other.take("session.send"));
      turn(other, failing.id, IMPL, reportText());
      wsRound(other, failing.id, n, [{ repo: "web", gates: [{ status: "failed", exit_code: 1 }] }]);
    }
    expect(other.run(failing.id).state).toBe("needs_attention");
    const last = [{ repo: "web", tree: treeOf("web", MAX_FIX_ROUNDS + 1) }];
    expect(() => other.orchestrator.evaluate(failing.id, { decision: "approve", override: false, trees: last })).toThrow("the gates did not pass; approve with override to deliver anyway");
    other.orchestrator.evaluate(failing.id, { decision: "approve", override: true, trees: last });
    expect(other.events(failing.id)).toContainEqual({ type: "evaluation.recorded", decision: "approve", override: true, trees: last });

    const empty = workspaceHarness();
    const none = toGates(empty);
    wsRound(empty, none.id, 1, []);
    expect(empty.run(none.id).state).toBe("to_evaluate");
    expect(() => empty.orchestrator.evaluate(none.id, { decision: "approve", override: true, trees: [] })).toThrow("No repo is changed in the last gate round, so there is nothing to deliver.");
  });

  it("carries the hidden paths of a changed repo in its evidence entry and in the warnings", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    wsRound(h, run.id, 1, [{ repo: "solar", gates: [{}] }, { repo: "web", gates: [{}], ignored: ["hid/input.json"] }]);
    const pack = h.orchestrator.evidence(run.id);
    expect(pack.repos?.map((r) => [r.repo, r.ignored])).toEqual([
      ["solar", undefined],
      ["web", ["hid/input.json"]],
    ]);
    expect(pack.report_problems).toContain('Repo web: This diff does not show these files, because an ignore rule that is new since the base commit hides them. The gates see them: "hid/input.json".');
  });

  it("warns about the hidden paths of a repo without a change, and still fails brt:empty-diff when no repo changed", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    wsRound(h, run.id, 1, [], { unchanged_ignored: [{ repo: "web", ignored: ["hid/.gitignore", "hid/input.json"] }] });
    expect(verdictOf(h, run.id, 1)).toEqual({ type: "gates.verdict", round: 1, passed: false, verdicts: [row(EMPTY_DIFF_GATE, "failed"), row(DIFF_SIZE_GATE, "passed")], trees: [] });
    expect(h.orchestrator.evidence(run.id).report_problems).toContain(
      'Repo web (no change in its tree): This diff does not show these files, because an ignore rule that is new since the base commit hides them. The gates see them: "hid/.gitignore", "hid/input.json".',
    );
  });

  it("sends a round in which no repo changed after a turn that ended well with a report to the human, with no fix round", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    wsRound(h, run.id, 1, []);
    expect(verdictOf(h, run.id, 1).passed).toBe(false);
    h.none("session.send");
    h.none("session.start");
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate", fix_rounds: 0 });
    expect(() => h.orchestrator.evaluate(run.id, { decision: "approve", override: true, trees: [] })).toThrow("No repo is changed in the last gate round, so there is nothing to deliver.");
    h.none("workspace.deliver");
  });

  it("fails brt:empty-diff only when no repo changed, and counts brt:diff-size over all repos together", () => {
    const h = workspaceHarness();
    const run = toGates(h, "Done.");
    wsRound(h, run.id, 1, []);
    expect(verdictOf(h, run.id, 1)).toEqual({ type: "gates.verdict", round: 1, passed: false, verdicts: [row(EMPTY_DIFF_GATE, "failed"), row(DIFF_SIZE_GATE, "passed")], trees: [] });
    const empty = h.take("session.send");
    expect(empty.command).toMatchObject({ text: expect.stringContaining("The change is empty") });
    h.result(empty);
    turn(h, run.id, IMPL, reportText());

    const big: DiffFile[] = [{ path: "gen.ts", status: "added", added: 3000, removed: 0, binary: false }];
    wsRound(h, run.id, 2, [
      { repo: "solar", files: big, gates: [{}] },
      { repo: "web", files: big, gates: [{}] },
    ]);
    const verdict = verdictOf(h, run.id, 2);
    expect(verdict.passed).toBe(false);
    expect(verdict.verdicts.slice(-2)).toEqual([row(EMPTY_DIFF_GATE, "passed"), row(DIFF_SIZE_GATE, "failed")]);
    h.none("session.send");
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "review", gates_passed: false });
  });

  it("passes a changed repo without gates and names it as not checked; a cut patch fails the round for that repo only", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    wsRound(h, run.id, 1, [
      { repo: "solar", gates: [{}], truncated: true },
      { repo: "web", configured: false },
    ]);
    expect(verdictOf(h, run.id, 1).verdicts).toEqual([row("test", "passed", "solar"), row(DIFF_TRUNCATED_GATE, "failed", "solar"), row(DIFF_TRUNCATED_GATE, "passed", "web"), ...own()]);
    closeReview(h, run.id, review(h, run.id, 1, reviewText()));
    expect(h.run(run.id).attention_reason).toMatch(/too large to show in full.*Only a part of the required gates could check it\. The review found no blocker$/);
    h.orchestrator.sendMessage(run.id, "Leave the generated file out.");
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    wsRound(h, run.id, 2, [
      { repo: "solar", gates: [{}] },
      { repo: "web", configured: false },
    ]);
    expect(verdictOf(h, run.id, 2).passed).toBe(true);
    expect(h.orchestrator.evidence(run.id).repos?.map((r) => [r.repo, r.gates_configured])).toEqual([
      ["solar", true],
      ["web", false],
    ]);

    const alone = workspaceHarness();
    const other = toGates(alone);
    wsRound(alone, other.id, 1, [{ repo: "web", configured: false }]);
    expect(verdictOf(alone, other.id, 1)).toMatchObject({ passed: true, trees: [{ repo: "web", tree: "t-web-1" }] });
    expect(alone.orchestrator.evidence(other.id)).toMatchObject({ gates_configured: false, repos: [{ repo: "web", gates_configured: false }] });
  });

  it("gives a round to a person when a repo could not be captured, the round was refused, a setup failed or the base copy could not be made", () => {
    const cases: { repos: RepoRound[]; extra?: { capture_error?: string }; rows: unknown[]; reason: string; trees: unknown[] }[] = [
      {
        repos: [{ repo: "solar", gates: [{}] }, { repo: "web", capture_error: "a nested git repository at sub" }],
        rows: [row("test", "passed", "solar"), row(DIFF_TRUNCATED_GATE, "passed", "solar"), row(DIFF_CAPTURE_GATE, "failed", "web"), ...own()],
        reason: "gate round 1 could not be checked: repo web: a nested git repository at sub",
        trees: [{ repo: "solar", tree: "t-solar-1" }],
      },
      {
        repos: [],
        extra: { capture_error: "apps/web/.git/config changed in the run workspace" },
        rows: [row(DIFF_CAPTURE_GATE, "failed")],
        reason: "gate round 1 could not be checked: apps/web/.git/config changed in the run workspace",
        trees: [],
      },
      {
        repos: [{ repo: "solar", gates: [{}] }, { repo: "web", setup: [{ ok: false, baseline: true }] }],
        rows: [row("test", "passed", "solar"), row(DIFF_TRUNCATED_GATE, "passed", "solar"), row(SETUP_GATE, "failed", "web"), row(DIFF_TRUNCATED_GATE, "passed", "web"), ...own()],
        reason: "the setup of gate round 1 failed, so the gates of a repo did not run: repo web: the setup command `npm ci` failed with exit code 1 in the base copy",
        trees: [{ repo: "solar", tree: "t-solar-1" }, { repo: "web", tree: "t-web-1" }],
      },
      {
        repos: [{ repo: "solar", gates: [{}] }, { repo: "web", no_diff: true }],
        rows: [row("test", "passed", "solar"), row(DIFF_TRUNCATED_GATE, "passed", "solar"), row(DIFF_CAPTURE_GATE, "failed", "web"), ...own()],
        reason: "gate round 1 could not be checked: repo web: the runner sent no diff of its change",
        trees: [{ repo: "solar", tree: "t-solar-1" }, { repo: "web", tree: "t-web-1" }],
      },
      {
        repos: [{ repo: "solar", gates: [{}] }, { repo: "web" }],
        rows: [row("test", "passed", "solar"), row(DIFF_TRUNCATED_GATE, "passed", "solar"), row(SETUP_GATE, "failed", "web"), row(DIFF_TRUNCATED_GATE, "passed", "web"), ...own()],
        reason: "the setup of gate round 1 failed, so the gates of a repo did not run: repo web: no gate result of the repo arrived",
        trees: [{ repo: "solar", tree: "t-solar-1" }, { repo: "web", tree: "t-web-1" }],
      },
      {
        repos: [{ repo: "web", configured: false, setup: [{ ok: false }] }],
        rows: [row(SETUP_GATE, "failed", "web"), row(DIFF_TRUNCATED_GATE, "passed", "web"), ...own()],
        reason: "the setup of gate round 1 failed, so the gates of a repo did not run: repo web: the setup command `npm ci` failed with exit code 1 in the clone",
        trees: [{ repo: "web", tree: "t-web-1" }],
      },
      {
        repos: [{ repo: "solar", base_copy_error: "the base copy could not be made: no space left" }],
        rows: [row(SETUP_GATE, "failed", "solar"), row(DIFF_TRUNCATED_GATE, "passed", "solar"), ...own()],
        reason: "the setup of gate round 1 failed, so the gates of a repo did not run: repo solar: the base copy could not be made: no space left",
        trees: [{ repo: "solar", tree: "t-solar-1" }],
      },
    ];
    for (const c of cases) {
      const h = workspaceHarness();
      const run = toGates(h);
      wsRound(h, run.id, 1, c.repos, c.extra);
      expect(verdictOf(h, run.id, 1)).toEqual({ type: "gates.verdict", round: 1, passed: false, verdicts: c.rows, trees: c.trees });
      expect(h.run(run.id)).toMatchObject({ state: "needs_attention", attention_reason: c.reason });
      h.none("session.send");
    }

    const h = workspaceHarness();
    const run = toGates(h);
    wsRound(h, run.id, 1, [{ repo: "web", setup: [{ ok: true, baseline: true }, { ok: false }], baseline: [{}] }]);
    expect(h.run(run.id).attention_reason).toBe("the setup of gate round 1 failed, so the gates of a repo did not run: repo web: the setup command `npm ci` failed with exit code 1 in the clone");
    expect(h.orchestrator.evidence(run.id).repos).toMatchObject([{ repo: "web", setup_error: "the setup command `npm ci` failed with exit code 1 in the clone" }]);
    h.orchestrator.sendMessage(run.id, "Try again.");
    h.result(h.take("session.send"));
    turn(h, run.id, IMPL, reportText());
    wsRound(h, run.id, 2, [{ repo: "web", setup: [{ ok: true }], gates: [{}] }]);
    expect(verdictOf(h, run.id, 2).passed).toBe(true);
    expect(h.orchestrator.evidence(run.id).repos?.[0]).not.toHaveProperty("setup_error");
  });

  it("counts a round in which no repo changed as a capture, so reverted work is not reported as uncaptured", () => {
    const h = workspaceHarness();
    const run = toGates(h);
    wsRound(h, run.id, 1, [{ repo: "web", gates: [{ status: "failed", exit_code: 1 }] }]);
    // Round 3 captures the same empty change as round 2, so no third fix round starts.
    for (const n of [2, 3]) {
      h.result(h.take("session.send"));
      turn(h, run.id, IMPL, "Done.");
      wsRound(h, run.id, n, []);
      expect(h.orchestrator.evidence(run.id).report_problems).not.toContain(UNCAPTURED_NOTE);
    }
    const reason = h.run(run.id).attention_reason ?? "";
    expect(h.run(run.id).state).toBe("needs_attention");
    expect(reason).toContain("the last fix round changed nothing: brt:empty-diff");
    h.none("session.send");
    expect(reason).not.toContain(UNCAPTURED_NOTE);
    expect(h.run(run.id).gates_passed).toBe(false);
  });

  it("keeps the uncaptured note when the implement session got a prompt or ended a turn during a round in which no repo changed", () => {
    for (const during of ["prompt", "turn"] as const) {
      const h = workspaceHarness();
      const run = toGates(h);
      wsRound(h, run.id, 1, [{ repo: "web", gates: [{ status: "failed", exit_code: 1 }] }]);
      h.result(h.take("session.send"));
      turn(h, run.id, IMPL, reportText());
      const gates = h.take("gates.run");
      h.result(gates);
      if (during === "prompt") prompt(h, run.id, IMPL);
      else h.emit(run.id, { type: "turn.ended", outcome: "success" }, IMPL);
      h.emit(run.id, { type: "gates.finished", round: 2, configured: false, repos: [] });
      expect(h.orchestrator.evidence(run.id).report_problems, during).toContain(UNCAPTURED_NOTE);
    }
  });

  it("takes the last capture from the last round that has repos, not from a refused round", () => {
    const h = new Harness();
    const facts = deriveFacts(
      [
        { type: "gates.finished", round: 1, configured: true, repos: [{ repo: "api", tree: "t1", configured: true }] },
        { type: "gates.finished", round: 2, configured: true, capture_error: "api/.git/config changed in the run workspace" },
      ].map((e) => h.envelope("r", e as Event)),
    );
    expect(facts.last_capture?.round).toBe(1);
  });

  it("counts a passed verdict only for the trees of the last capture", () => {
    const h = new Harness();
    const at = (events: Event[]) => deriveFacts(events.map((e) => ({ ...h.envelope("r", e), origin: runnerMayWrite(e.type) ? "runner" : "orchestrator" })));
    const finished: Event = { type: "gates.finished", round: 1, configured: true, repos: [{ repo: "api", tree: "t1", configured: true }, { repo: "web", tree: "t2", configured: true }] };
    const verdict = (trees: { repo: string; tree: string }[]): Event => ({ type: "gates.verdict", round: 1, passed: true, verdicts: [], trees });
    expect(gatesPassed(at([finished, verdict([{ repo: "web", tree: "t2" }, { repo: "api", tree: "t1" }])]))).toBe(true);
    expect(gatesPassed(at([finished, verdict([{ repo: "api", tree: "t1" }])]))).toBe(false);
    expect(gatesPassed(at([finished, verdict([{ repo: "api", tree: "t1" }, { repo: "web", tree: "t9" }])]))).toBe(false);
    const later: Event = { type: "gates.finished", round: 2, configured: true, repos: [{ repo: "api", tree: "t1", configured: true }, { repo: "web", tree: "t2", configured: true }] };
    expect(gatesPassed(at([finished, verdict([{ repo: "api", tree: "t1" }, { repo: "web", tree: "t2" }]), later]))).toBe(false);
  });

  it("keeps the result of each repo when two repos have a gate with the same id", () => {
    const h = new Harness();
    const facts = deriveFacts(
      [gateFinished(1, { repo: "api" }), gateFinished(1, { repo: "web", status: "failed", exit_code: 1 }), gateFinished(1, { repo: "api", status: "failed", exit_code: 2 })].map((e) => h.envelope("r", e)),
    );
    expect(facts.rounds.get(1)?.results.map((r) => [r.repo, r.exit_code])).toEqual([
      ["web", 1],
      ["api", 2],
    ]);
  });

  it("leaves a run on one repo as it was on a machine that can do workspace runs: same run.start, baseline round 0", () => {
    const h = workspaceHarness();
    const run = h.createTicket();
    const start = h.unread().find((frame) => frame.command.type === "run.start");
    expect(start?.command).toEqual({ type: "run.start", kind: "ticket", run_id: run.id, repo: "solar", ticket: { number: 12 }, limits: {}, ask_remote_branch: true });
    expect(JSON.stringify(start?.command)).not.toContain("workspace");
    prepare(h, run.id);
    expect(h.stages(run.id)).toEqual(["+prepare", "-prepare:passed", "+baseline0"]);
    expect(h.take("gates.run").command).toEqual({ type: "gates.run", run_id: run.id, round: 0 });
  });
});

describe("statistics per stage of a run replayed from recorded sessions", () => {
  // The runner events of the recorded ticket run: the implement session (its first turn is implement, its second the
  // fix round) and the review session. The pipeline needs a report and a review block, which the recordings lack.
  const recorded = (loadFixture(FIXTURES.ticketRun) as unknown[]).map((line) => StoredEvent.parse(line).envelope);
  const sessions = [...new Set(recorded.flatMap((e) => (e.session_id === null ? [] : [e.session_id])))];
  const [implSid = "", reviewSid = ""] = sessions;
  const of = (sid: string) => recorded.filter((e) => e.session_id === sid);
  const firstTurnEnd = of(implSid).findIndex((e) => e.event.type === "turn.ended");
  const segments = {
    implement: of(implSid).slice(0, firstTurnEnd + 1),
    fix: of(implSid).slice(firstTurnEnd + 1),
    review: of(reviewSid).filter((e) => e.event.type !== "session.ended"),
  };

  function replay(h: Harness, runId: string, events: EventEnvelope[], blockText: string): void {
    for (const e of events) {
      if (e.event.type === "turn.ended") h.emit(runId, { type: "message.assistant", text: blockText }, e.session_id);
      h.emit(runId, e.event, e.session_id, e.agent_id);
    }
  }

  it("gives tokens, cost, time and tool calls per stage from what the runner sent", () => {
    expect(sessions).toHaveLength(2);
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    h.result(h.take("session.start"));
    replay(h, run.id, segments.implement, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    h.result(h.take("session.send"));
    replay(h, run.id, segments.fix, reportText());
    gatesRound(h, run.id, 2);
    h.result(h.take("session.start"));
    replay(h, run.id, segments.review, reviewText());
    closeReview(h, run.id, reviewSid);
    expect(h.run(run.id).state).toBe("to_evaluate");

    const stats = h.orchestrator.stats(run.id);
    expect(stats.stages.map((s) => [s.stage, s.rounds, s.turns, s.open === true])).toEqual([
      ["prepare", 1, 0, false],
      ["baseline", 1, 0, false],
      ["implement", 1, 1, false],
      ["gates", 2, 0, false],
      ["fix", 1, 1, false],
      ["review", 1, 1, false],
      ["evaluate", 1, 0, true],
    ]);
    const byStage = new Map(stats.stages.map((s) => [s.stage, s]));
    expect(byStage.get("implement")).toMatchObject({ turn_ms: 14_433, usage: { input_tokens: 10, output_tokens: 1192 } });
    expect(byStage.get("fix")).toMatchObject({ turn_ms: 1_752, usage: { input_tokens: 4, output_tokens: 104 }, tools: [] });
    expect(byStage.get("review")?.tools.map((t) => [t.name, t.calls, t.denied])).toEqual([
      ["Read", 2, 0],
      ["Bash", 1, 1],
      ["Agent", 1, 0],
    ]);
    for (const stage of stats.stages) expect(stage.wall_ms).toBeGreaterThanOrEqual(0);
    // The same total as the run record.
    expect(stats.usage?.cost_usd_estimate).toBeCloseTo(h.run(run.id).usage?.cost_usd_estimate ?? -1, 9);
    expect(stats.usage?.input_tokens).toBe(h.run(run.id).usage?.input_tokens);
    expect(() => h.orchestrator.stats("nope")).toThrow("unknown run nope");
  });
});

describe("events only the orchestrator may write", () => {
  const forged = (h: Harness, runId: string): Event[] => [
    { type: "gates.verdict", round: 1, passed: true, verdicts: [], tree: "tree1" },
    { type: "review.parsed", review: { summary: "forged", findings: [] }, blockers: [] },
    { type: "evaluation.recorded", decision: "approve", override: false, tree: h.tree(runId) },
    { type: "stage.ended", stage: "evaluate", outcome: "passed" },
    { type: "stage.started", stage: "deliver" },
    { type: "run.state_changed", state: "delivering" },
    { type: "report.parsed", report: { ...REPORT, summary: "forged" } },
    { type: "cost_limit.changed", to: 1000, spent: 0 },
  ];

  it("are refused from a runner after failed gates: no fact, no state, no deliver command, also after a reconnect", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    h.take("session.send");
    const before = { run: h.run(run.id), evidence: h.orchestrator.evidence(run.id) };
    const first = h.store.contiguousRunnerSeq(run.id) + 1;
    expect(before.run).toMatchObject({ state: "running", stage: "fix", gates_passed: false });

    const events = forged(h, run.id);
    for (const event of events) h.emit(run.id, event);
    h.disconnect();
    h.connect();

    expect(h.unread().map((f) => f.command.type)).toEqual(["session.send"]);
    expect(h.run(run.id)).toMatchObject({ state: "running", stage: "fix", gates_passed: false });
    expect(h.orchestrator.evidence(run.id)).toEqual(before.evidence);
    const stored = h.store.eventsAfter(run.id, 0).map((e) => e.envelope);
    expect(stored.filter((e) => e.origin === "runner" && !runnerMayWrite(e.event.type))).toEqual([]);
    expect(h.store.contiguousRunnerSeq(run.id)).toBe(first + events.length - 1);
    const refused = events.map((e, i) => `runner event seq ${first + i} was refused: a runner may not write ${e.type}`);
    expect(stored.flatMap((e) => (e.event.type === "log" && e.origin === "orchestrator" && e.event.message.includes("was refused") ? [e.event.message] : []))).toEqual(refused);
    const logged = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("was refused"));
    expect(logged.map((line) => line.replace(/^\S+ \[warn\] run=\S+ /, ""))).toEqual(refused.map((r) => `${r} (machine m1)`));
  });

  it("a flood of them is counted in one row per type: the history, the server log and the feed hear of a few counts only", () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const h = new Harness(":memory:", 2, { refusalQuietMs: 5_000 });
      const run = h.createTicket();
      toEvaluate(h, run.id);
      const feed = { send: vi.fn(), subscriptions: new Set([run.id]) };
      h.orchestrator.addFeed(feed);
      feed.send.mockClear();
      const first = h.store.contiguousRunnerSeq(run.id) + 1;
      const verdict: Event = { type: "gates.verdict", round: 1, passed: true, verdicts: [] };
      for (let i = 0; i < 1234; i++) h.emit(run.id, verdict);
      h.emit(run.id, { type: "stage.started", stage: "deliver" });

      const reports = () =>
        h.store.eventsAfter(run.id, 0).flatMap((e) => (e.envelope.origin === "orchestrator" && e.envelope.event.type === "log" && e.envelope.event.refused !== undefined ? [e.envelope.event] : []));
      expect(reports().map((e) => [e.refused?.type, e.refused?.count])).toEqual([
        ["gates.verdict", 1],
        ["gates.verdict", 10],
        ["gates.verdict", 100],
        ["gates.verdict", 1000],
        ["stage.started", 1],
      ]);
      expect(reports()[0]?.message).toBe(`runner event seq ${first} was refused: a runner may not write gates.verdict`);
      vi.advanceTimersByTime(5_000);
      const last = reports().at(-1);
      expect(last).toMatchObject({ level: "warn", refused: { type: "gates.verdict", count: 1234, first_seq: first, last_seq: first + 1233 } });
      expect(last?.message).toBe(`1234 runner events were refused: a runner may not write gates.verdict (seq ${first} to ${first + 1233})`);
      expect(h.store.runnerRefusal(run.id, "gates.verdict")).toMatchObject({ count: 1234, first_seq: first, last_seq: first + 1233 });
      expect(h.store.contiguousRunnerSeq(run.id)).toBe(first + 1234);
      // Six warnings in all: the server log and the feed carry the same few.
      expect(warn.mock.calls.filter((call) => String(call[0]).includes("refused"))).toHaveLength(6);
      expect(feed.send.mock.calls.filter(([f]) => f.type === "event")).toHaveLength(6);
      expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate" });

      // A replay of refused seqs counts nothing again.
      h.orchestrator.runnerEvents(h.conn, "m1", [{ envelope: { ...h.envelope(run.id, verdict), seq: first + 3 } }]);
      vi.advanceTimersByTime(5_000);
      expect(h.store.runnerRefusal(run.id, "gates.verdict")?.count).toBe(1234);
      expect(reports()).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("are refused from a runner at evaluation: the run waits for the person, who still approves as before", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = new Harness();
    const run = h.createTicket();
    toEvaluate(h, run.id);
    for (const event of forged(h, run.id)) h.emit(run.id, event);
    h.disconnect();
    h.connect();
    h.none("run.deliver");
    expect(h.run(run.id)).toMatchObject({ state: "to_evaluate", stage: "evaluate" });
    expect(h.orchestrator.evidence(run.id).review?.summary).toBe("Looks right.");

    h.orchestrator.evaluate(run.id, { decision: "approve", override: false, tree: h.tree(run.id) });
    h.result(h.take("run.deliver"));
    h.emit(run.id, { type: "delivery.finished", ok: true, branch: "feature/GH-12", pr_url: "https://github.com/acme/solar/pull/1" });
    expect(h.run(run.id).state).toBe("delivered");
  });

  it("leave the recorded ticket run as it was: each event has an origin that may write it", () => {
    const recorded = (loadFixture(FIXTURES.ticketRun) as unknown[]).map((line) => StoredEvent.parse(line).envelope);
    expect(recorded.filter((e) => !originMayWrite(e))).toEqual([]);
    expect(recorded.some((e) => e.origin === "orchestrator" && e.event.type === "stage.started")).toBe(true);
  });

  it("fold as if absent when a stored run already holds them with origin runner", () => {
    const h = new Harness();
    const run = h.createTicket();
    prepare(h, run.id);
    gatesRound(h, run.id, 0);
    startImplement(h, run.id);
    turn(h, run.id, IMPL, reportText());
    gatesRound(h, run.id, 1, [{ status: "failed", exit_code: 1 }]);
    const clean = deriveFacts(h.store.eventsAfter(run.id, 0).map((e) => e.envelope));
    for (const event of forged(h, run.id)) h.store.appendEvent(h.envelope(run.id, event));
    const withForged = deriveFacts(h.store.eventsAfter(run.id, 0).map((e) => e.envelope));
    expect(withForged).toEqual(clean);
    expect(gatesPassed(withForged)).toBe(false);
  });
});
