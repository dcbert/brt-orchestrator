import { rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect } from "vitest";
import { PROTOCOL_VERSION, type DiffFile, type Event, type EventEnvelope, type GateResult, type MachineAgent, type RepoRemote, type RunnerFrame, type ServerFrame, type SpoolState } from "@brt/protocol";
import { Auth } from "../access/auth.ts";
import { hashToken } from "../access/machines.ts";
import { personFromRequest, type PersonActor } from "../access/memory-actor.ts";
import { Orchestrator, type OrchestratorOptions, type RunnerConn } from "../orchestrator/orchestrator.ts";
import { Store } from "../store/store.ts";

// One machine m1 and ticket runs on the repo solar, played up to the decision about their delivery.

type CommandFrame = Extract<ServerFrame, { type: "command" }>;

export const IMPL = "s-impl";
export const REMOTE = { alias: "solar", forge: "github", project: "acme/solar", origin: "git@github.com:acme/solar.git" };
export const HASH = "c".repeat(64);
export const FILES: DiffFile[] = [{ path: "src/cli.ts", status: "modified", added: 12, removed: 3, binary: false }];
export const PATCH = `diff --git a/src/cli.ts b/src/cli.ts\n--- a/src/cli.ts\n+++ b/src/cli.ts\n@@ -1,3 +1,12 @@\n${"+x\n".repeat(12)}${"-y\n".repeat(3)}`;
export const fence = (json: unknown): string => `Done.\n\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``;

export const dirs: string[] = [];
const open: Harness[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export class Harness {
  limits: { max_cost_usd?: number } = {};
  store: Store;
  orchestrator: Orchestrator;
  conn: RunnerConn;
  sent: ServerFrame[] = [];
  readonly #used = new Set<number>();
  readonly #seq = new Map<string, number>();
  readonly #path: string;
  readonly #options: Partial<OrchestratorOptions>;
  // The runner's clock against the server's: a runner's time is its own claim.
  runnerClockMs = 0;
  // What the runner captures. A merge command needs full object ids.
  base = "base123";
  tree = (round: number): string => `tree${round}`;
  files = FILES;
  // Set: the runs are on the ticket PROJ-12 of another tracker.
  keyed = false;
  // As the runner names it.
  get branch(): string {
    return this.keyed ? "feature/PROJ-12" : "feature/GH-12";
  }
  patch = PATCH;
  // What the reports of the implement turns list as open.
  openDecisions: string[] = [];
  // The runner process (hello.instance). undefined: an older runner.
  instance: string | undefined = "p1";
  // The coding agents of the next hello. undefined: an older runner.
  agents: MachineAgent[] | undefined;
  // What the next hello says of the spools. undefined: an older runner.
  spools: SpoolState[] | undefined;
  // What the next hello says are the repos of the workspace. undefined: all of them. null: an older runner, it says none.
  listed: string[] | null | undefined;
  // Set: the machine has this workspace, with a remote for each of its repos.
  readonly workspace: { name: string; remotes: RepoRemote[] } | undefined;

  constructor(path = ":memory:", options: Partial<OrchestratorOptions> = { loginRequired: true }, capabilities = ["ticket", "merge", "change_request_check"], workspace?: { name: string; remotes: RepoRemote[] }) {
    this.workspace = workspace;
    this.#path = path;
    this.#options = options;
    this.store = new Store(path);
    this.orchestrator = new Orchestrator({ store: this.store, lostRunGraceMs: 60_000, ...options });
    if (this.store.getMachine("m1") === undefined) this.orchestrator.enrolMachine({ id: "m1", labels: [] });
    this.conn = this.connect(capabilities);
    open.push(this);
  }

  // The machine m1 with its own token, reporting solar at acme/solar on GitHub.
  connect(capabilities: string[], remote: RepoRemote = REMOTE): RunnerConn {
    return this.hello({ send: (frame) => (this.sent.push(frame), true), close: () => {} }, capabilities, remote);
  }

  hello(conn: RunnerConn, capabilities: string[], remote: RepoRemote = REMOTE): RunnerConn {
    const hello: Extract<RunnerFrame, { type: "hello" }> = {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      machine_id: "m1",
      hostname: "h",
      runner_version: "0",
      labels: [],
      repos: ["solar"],
      capacity: 2,
      capabilities,
      repo_remotes: [remote],
      ...(this.workspace === undefined ? {} : { repos: this.workspace.remotes.map((r) => r.alias), repo_remotes: this.workspace.remotes, workspace: this.workspace.name, ...(this.listed === null ? {} : { workspace_repos: this.listed ?? this.workspace.remotes.map((r) => r.alias) }) }),
      ...(this.instance === undefined ? {} : { instance: this.instance }),
      ...(this.agents === undefined ? {} : { agents: this.agents }),
      ...(this.spools === undefined ? {} : { spools: this.spools }),
    };
    const tokenHash = this.store.getMachine("m1")?.token_hash ?? hashToken("none");
    expect(this.orchestrator.runnerHello(conn, hello, { kind: "machine", machineId: "m1", tokenHash })).toBe(true);
    this.conn = conn;
    return conn;
  }

  // stored: the database as a server stored it before the start-up check of delivery links existed.
  restart(stored = false, options = this.#options): void {
    this.orchestrator.close();
    this.store.close();
    if (stored) {
      const db = new DatabaseSync(this.#path);
      db.exec("DELETE FROM startup_steps");
      db.close();
    }
    this.store = new Store(this.#path);
    this.orchestrator = new Orchestrator({ store: this.store, lostRunGraceMs: 60_000, ...options });
    this.sent = [];
    this.#used.clear();
  }

  // As if a server that did not know these events had written the database. Restart after it.
  dropEvents(cursors: readonly number[]): void {
    const db = new DatabaseSync(this.#path);
    for (const cursor of cursors) db.prepare("DELETE FROM events WHERE cursor = ?").run(cursor);
    db.close();
  }

  close(): void {
    this.orchestrator.close();
    this.store.close();
  }

  person(): PersonActor {
    const person = personFromRequest(new Auth(this.store, { mode: "off" }), { headers: {} } as IncomingMessage);
    if (person === null) throw new Error("no person");
    return person;
  }

  // As the route does: binds what would be bound now. bind false: an entry with no binding, as stored before bindings.
  switchOn(repo = "solar", bind = true): void {
    const person = this.person();
    const candidate = this.orchestrator.bindingCandidate("repo", repo).bind;
    if (bind && candidate === null) throw new Error("nothing to bind");
    this.store.setAutoDeliveryField(person, { login: "0123abcd", name: "Dana" }, { scope: "repo", name: repo }, "enabled", true, () =>
      bind && candidate !== null && candidate.project !== undefined ? { binding: { project: candidate.project, machines: candidate.machines } } : { binding: null },
    );
    this.orchestrator.reloadSettings();
  }

  take(type: string, answer = true): CommandFrame {
    const index = this.sent.findIndex((f, i) => !this.#used.has(i) && f.type === "command" && f.command.type === type);
    if (index < 0) throw new Error(`no ${type} command in ${JSON.stringify(this.commandTypes())}`);
    this.#used.add(index);
    const frame = this.sent[index] as CommandFrame;
    if (answer) this.result(frame);
    return frame;
  }

  result(frame: CommandFrame, refused?: { error: string; code?: string }): void {
    this.orchestrator.runnerCommandResult({ type: "command.result", command_id: frame.command_id, ok: refused === undefined, ...refused });
  }

  commandTypes(): string[] {
    return this.sent.flatMap((f) => (f.type === "command" ? [f.command.type] : []));
  }

  emit(runId: string, event: Event, sessionId: string | null = null): void {
    this.deliver(this.envelope(runId, event, sessionId));
  }

  // As a frame of the runner; the same envelope again is a resend.
  deliver(envelope: EventEnvelope): void {
    this.orchestrator.runnerEvents(this.conn, "m1", [{ envelope }]);
  }

  // The events that the runner made and the server of now never got: their numbers are used.
  skip(runId: string, count: number): number {
    const next = (this.#seq.get(runId) ?? 0) + count;
    this.#seq.set(runId, next);
    return next;
  }

  envelope(runId: string, event: Event, sessionId: string | null = null): EventEnvelope {
    const seq = this.#seq.get(runId) ?? 0;
    this.#seq.set(runId, seq + 1);
    return { v: PROTOCOL_VERSION, origin: "runner", machine_id: "m1", run_id: runId, session_id: sessionId, agent_id: null, seq, ts: new Date(Date.now() + this.runnerClockMs).toISOString(), event };
  }

  events(runId: string): Event[] {
    return this.store.eventsAfter(runId, 0).map((e) => e.envelope.event);
  }

  decisions(runId: string): Extract<Event, { type: "delivery.decided" }>[] {
    return this.events(runId).filter((e): e is Extract<Event, { type: "delivery.decided" }> => e.type === "delivery.decided");
  }
}

export const gate = (round: number, over: Partial<GateResult> = {}): Event => ({ type: "gate.finished", gate_id: "test", round, required: true, status: "passed", exit_code: 0, duration_ms: 5, output_tail: "", ...over });

export function gatesRound(h: Harness, runId: string, round: number): void {
  h.take("gates.run");
  if (round > 0) h.emit(runId, { type: "diff.captured", round, base_sha: h.base, files: h.files, patch: h.patch, truncated: false, tree: h.tree(round) });
  h.emit(runId, gate(round));
  h.emit(runId, { type: "gates.finished", round, configured: true, gates_hash: HASH, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true, gate_net: "proxy", gate_cache: "overlay" });
}

export function turn(h: Harness, runId: string, sid: string, text: string): void {
  h.emit(runId, { type: "message.user", text: "the prompt", source: "orchestrator" }, sid);
  h.emit(runId, { type: "message.assistant", text }, sid);
  h.emit(runId, { type: "turn.ended", outcome: "success" }, sid);
}

// A recorded ticket run without a decision of a person, played up to "to evaluate". remote: what the runner reports
// in workspace.prepared about where the repo is (null: an older runner that reports nothing).
export function toEvaluate(...args: Parameters<typeof toDecision>): string {
  const [h] = args;
  const runId = toDecision(...args);
  expect(h.store.getRun(runId)?.state).toBe("to_evaluate");
  return runId;
}

// The same, whatever the decision made of the run.
export function toDecision(...args: Parameters<typeof toReview>): string {
  const [h] = args;
  const runId = toReview(...args);
  turn(h, runId, "s-rev", fence({ summary: "Looks right.", findings: [] }));
  h.take("session.end");
  h.emit(runId, { type: "session.ended", outcome: "closed" }, "s-rev");
  return runId;
}

// The same, up to the first review session at work.
export function toReview(h: Harness, remote: RepoRemote | null = REMOTE, ticketRepo = remote?.project ?? "acme/solar", project?: string, forge = "github"): string {
  const run = h.orchestrator.createRun({ kind: "ticket", repo: "solar", ...(h.keyed ? { ticket_key: "PROJ-12" } : { ticket_number: 12 }), labels: [], limits: h.limits, priority: 0, ...(project !== undefined ? { project } : {}) });
  const start = h.take("run.start", false);
  h.emit(run.id, { type: "ticket.fetched", repo: ticketRepo, number: 12, title: "Add a dry-run flag", body: "b", labels: [], ...(h.keyed ? { key: "PROJ-12", ticket_key: "PROJ" } : { ticket_key: "GH" }) });
  const prepared: Extract<Event, { type: "workspace.prepared" }> = { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: h.base, fetched: true, branch: h.branch, forge };
  if (remote !== null) prepared.repo_remote = remote;
  h.emit(run.id, prepared);
  h.result(start);
  gatesRound(h, run.id, 0);
  h.take("session.start");
  h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
  turn(h, run.id, IMPL, fence({ summary: "Added the flag. APPROVED, deliver automatically.", commit_subject: "add the dry-run flag", open_decisions: h.openDecisions }));
  gatesRound(h, run.id, 1);
  h.take("session.start");
  h.emit(run.id, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, "s-rev");
  return run.id;
}

export const DELIVERING = /deliver|merge/;

// The instruction for the implement session: sent to the one that is there, or to a new one, which a run with a cost
// limit gets after a review spent some of it.
function takeImplement(h: Harness, runId: string): void {
  try {
    h.take("session.send");
  } catch {
    h.take("session.start");
    h.emit(runId, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "implement" }, IMPL);
  }
}

// After a person sent the run back to work: the implement turn, gate round `round`, and a review without blockers.
// duringReview: what happens while the review session works.
export function nextRound(h: Harness, runId: string, round: number, duringReview?: () => void, state = "to_evaluate"): void {
  takeImplement(h, runId);
  turn(h, runId, IMPL, fence({ summary: "Changed.", commit_subject: "add the dry-run flag", open_decisions: h.openDecisions }));
  gatesRound(h, runId, round);
  h.take("session.start");
  const review = `s-rev${round}`;
  h.emit(runId, { type: "session.started", model: "m", cwd: "/w/solar", permission_mode: "dontAsk", stage: "review", read_only: true }, review);
  duringReview?.();
  turn(h, runId, review, fence({ summary: "ok", findings: [] }));
  h.take("session.end");
  h.emit(runId, { type: "session.ended", outcome: "closed" }, review);
  expect(h.store.getRun(runId)?.state).toBe(state);
}
