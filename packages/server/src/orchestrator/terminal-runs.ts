import { projectToStore, type Run, type RunnerFrame, type ServerFrame, type Settings, type Event } from "@brt/protocol";
import { serverLog } from "../log.ts";
import { isTerminal, type RunInput } from "../runs/run-state.ts";
import type { Store } from "../store/store.ts";

type TerminalSession = Extract<RunnerFrame, { type: "terminal.session" }>;

// A broken hook on a worker must not fill the store with runs.
export const MAX_TERMINAL_RUNS = 20;
// New terminal runs per machine in the last TERMINAL_START_WINDOW_MS, ended or not.
export const MAX_NEW_TERMINAL_RUNS = 30;
export const TERMINAL_START_WINDOW_MS = 3_600_000;
export const TERMINAL_IDLE_MS = 12 * 3_600_000;
const DAY_MS = 86_400_000;

// The connection of a runner: what it was told is remembered per connection.
type TerminalConn = { send(frame: ServerFrame): boolean };
// A runner event of a terminal run: its envelope, or what of it could be read.
type TerminalEvent = { envelope: { session_id: string | null; seq: number } } | { rejected: { seq: number } };

// What the terminal runs need of the orchestrator.
export interface TerminalPort {
  readonly store: Store;
  projects(): Settings["projects"];
  apply(runId: string, input: RunInput): void;
  append(run: Run, event: Event): void;
  broadcastRun(run: Run): void;
  // Does nothing when the machine is offline.
  send(machineId: string, frame: ServerFrame): void;
}

export class TerminalRuns {
  readonly #port: TerminalPort;
  // Terminal runs: when the server last stored an event of the run.
  readonly #terminalSeenMs = new Map<string, number>();
  // Per machine: when the server created its recent terminal runs. Memory only, so a restart of the server resets it.
  readonly #terminalStarts = new Map<string, number[]>();
  readonly #terminalDropLogged = new Set<string>();
  // Per runner connection: the runs it was told have ended, so a burst of late events gets one answer.
  readonly #endedRefusalsSent = new WeakMap<TerminalConn, Set<string>>();
  #refused = 0;

  constructor(port: TerminalPort) {
    this.#port = port;
  }

  // terminal.session frames refused for a limit.
  get sessionsRefused(): number {
    return this.#refused;
  }

  // An event of the run is stored.
  seen(runId: string): void {
    this.#terminalSeenMs.set(runId, Date.now());
  }

  // A terminal session on this machine. Creates its run once; a resend after a reconnect changes nothing. A frame that
  // does not become a run is answered with terminal.refused, so the runner stops sending it.
  runnerSession(machineId: string, frame: TerminalSession, nowMs = Date.now()): void {
    const refuse = (cause: "limit" | "ended" | "invalid", why: string): void => {
      serverLog("warn", `ignored terminal session ${frame.run_id} from machine ${machineId}: ${why}`, frame.run_id);
      if (cause === "limit") this.#refused += 1;
      this.#refuse(machineId, frame.run_id, cause, why);
    };
    if (!frame.run_id.startsWith("term-")) return refuse("invalid", 'its run id does not start with "term-"');
    const existing = this.#port.store.getRun(frame.run_id);
    if (existing !== undefined) {
      if (existing.kind !== "terminal") return refuse("invalid", "a run with this id exists and is not a terminal session");
      if (existing.machine_id !== machineId) return refuse("invalid", `the run belongs to ${existing.machine_id ?? "no machine"}`);
      if (existing.session_id !== frame.session_id) return refuse("invalid", "the run with this id has another session");
      if (isTerminal(existing.state) && this.#sessionEnded(existing.id)) return refuse("ended", "the session of the run has ended");
      return;
    }
    const startedMs = Date.parse(frame.started_at);
    if (startedMs > nowMs + DAY_MS) return refuse("invalid", "its start time is more than a day in the future");
    const open = this.#port.store.listRuns().filter((run) => run.kind === "terminal" && run.machine_id === machineId && !isTerminal(run.state));
    if (open.length >= MAX_TERMINAL_RUNS) return refuse("limit", `the machine already has ${MAX_TERMINAL_RUNS} terminal sessions that have not ended`);
    const recent = (this.#terminalStarts.get(machineId) ?? []).filter((ms) => nowMs - ms < TERMINAL_START_WINDOW_MS);
    this.#terminalStarts.set(machineId, recent);
    if (recent.length >= MAX_NEW_TERMINAL_RUNS) {
      return refuse("limit", `the machine already started ${MAX_NEW_TERMINAL_RUNS} terminal sessions in the last ${TERMINAL_START_WINDOW_MS / 60_000} minutes`);
    }
    recent.push(nowMs);
    const earlier = frame.continues === undefined ? undefined : this.#port.store.getRun(frame.continues);
    const now = new Date(nowMs).toISOString();
    const run: Run = {
      id: frame.run_id,
      kind: "terminal",
      // The runner sends the alias only for a folder inside one of its repos.
      repo: frame.repo ?? "(other folder)",
      machine_id: machineId,
      session_id: frame.session_id,
      cwd: frame.cwd,
      state: "running",
      labels: [],
      priority: 0,
      created_at: new Date(Math.min(startedMs, nowMs)).toISOString(),
      updated_at: now,
    };
    if (earlier?.kind === "terminal" && earlier.machine_id === machineId && earlier.session_id === frame.session_id) run.continues_run_id = earlier.id;
    const project = projectToStore({ repo: run.repo }, this.#port.projects());
    if ("project" in project && project.project !== undefined) run.project = project.project;
    this.#port.store.insertRun(run);
    this.#terminalSeenMs.set(run.id, nowMs);
    this.#port.append(run, { type: "run.state_changed", state: "running" });
    this.#port.broadcastRun(run);
  }

  // Ends terminal runs whose machine sent no event for them for a long time.
  closeIdle(nowMs = Date.now(), idleMs = TERMINAL_IDLE_MS): void {
    for (const run of this.#port.store.listRuns()) {
      if (run.kind !== "terminal" || isTerminal(run.state)) continue;
      let seenMs = this.#terminalSeenMs.get(run.id);
      if (seenMs === undefined) {
        // After a restart: the last stored event, or the last change of the run.
        const last = this.#port.store.lastEvent(run.id);
        seenMs = Math.min(nowMs, Math.max(Date.parse(run.updated_at), last === undefined ? 0 : Date.parse(last.ts)));
        this.#terminalSeenMs.set(run.id, seenMs);
      }
      if (nowMs - seenMs >= idleMs) this.end(run.id, `no event from the session for ${Math.round(idleMs / 3_600_000)} hours`);
    }
  }

  end(runId: string, reason: string): void {
    this.#port.apply(runId, { kind: "abandoned", reason });
    if (this.#port.store.getRun(runId)?.state === "ended") this.#terminalSeenMs.delete(runId);
  }

  // The run id is made from the session id, so an event must name the session of its run (the spool's placeholder for
  // a lost event names none). A run that the server closed without a session end opens again on its next event. After
  // a session end nothing more is stored, not even a log of the drop, and the runner is told to start a new run.
  accepts(conn: TerminalConn, machineId: string, run: Run, item: TerminalEvent): boolean {
    const head = "envelope" in item ? item.envelope : item.rejected;
    let drop: string | null = null;
    if ("envelope" in item && item.envelope.session_id !== null && item.envelope.session_id !== run.session_id) {
      drop = "the event names another session than its run";
    } else if (isTerminal(run.state)) {
      // A resend of an event that the server already stored or dropped changes nothing.
      if (this.#port.store.hasRunnerSeq(run.id, head.seq)) return false;
      if (!this.#sessionEnded(run.id)) {
        this.#port.apply(run.id, { kind: "reopened", reason: "the session sent events again" });
        return true;
      }
      drop = "the session of the run has ended";
      let sent = this.#endedRefusalsSent.get(conn);
      if (sent === undefined) this.#endedRefusalsSent.set(conn, (sent = new Set()));
      if (!sent.has(run.id)) {
        sent.add(run.id);
        if (sent.size > 1000) sent.delete(sent.values().next().value as string);
        this.#refuse(machineId, run.id, "ended", drop);
      }
    }
    if (drop === null) return true;
    this.#port.store.rejectRunnerSeq(run.id, head.seq, drop);
    if (!this.#terminalDropLogged.has(run.id)) {
      serverLog("warn", `dropped events of terminal run ${run.id} from machine ${machineId}: ${drop}`, run.id);
      this.#terminalDropLogged.add(run.id);
      if (this.#terminalDropLogged.size > 1000) this.#terminalDropLogged.delete(this.#terminalDropLogged.values().next().value as string);
    }
    return false;
  }

  #sessionEnded(runId: string): boolean {
    return this.#port.store.lastRunnerEvent(runId)?.event.type === "session.ended";
  }

  #refuse(machineId: string, runId: string, cause: "limit" | "ended" | "invalid", reason: string): void {
    this.#port.send(machineId, { type: "terminal.refused", run_id: runId, cause, reason });
  }
}
