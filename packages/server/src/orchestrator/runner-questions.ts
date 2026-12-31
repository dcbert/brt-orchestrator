import { randomUUID } from "node:crypto";
import {
  FORGE_PROTECTION,
  PREFLIGHT_RUN_ERRORS,
  PREFLIGHT_RUN_UNKNOWN_ERROR,
  PROTECTION_SERVER_WAIT_MS,
  TICKET_LOOKUP,
  claimFromAnswer,
  hasCapabilities,
  NEEDS_KEY,
  needsKey,
  hasTarget,
  preflightRunError,
  preflightRunRefusal,
  serverClaim,
  ticketLabel,
  type BoundMachine,
  type ForgeProject,
  type Machine,
  type Preflight,
  type PreflightRun,
  type ProtectionClaim,
  type RunnerFrame,
  type ServerFrame,
  type TicketLookupRequest,
  type TicketLookupResult,
} from "@brt/protocol";
import { HttpError } from "../http-error.ts";
import { serverLog } from "../log.ts";
import type { Store } from "../store/store.ts";

// The connection of a runner. A question is bound to the one it was sent on.
type AskedConn = { send(frame: ServerFrame): boolean };

// What the questions need of the orchestrator.
export interface QuestionPort {
  readonly store: Store;
  readonly preflightRunTimeoutMs: number;
  readonly protectionTimeoutMs: number;
  closed(): boolean;
  // The record itself, not a copy: the questions compare its connection and read its last preflight.
  live(machineId: string): { conn: AskedConn | null; capabilities: readonly string[]; preflight?: Preflight } | undefined;
  listMachines(): Machine[];
  // Throws 404 for an unknown machine.
  machine(id: string): Machine;
  name(machineId: string): string;
  broadcastMachine(id: string): void;
  // Work of a timer: an error is logged and does not stop the server.
  guarded(what: string, act: () => void): void;
}

export type TicketLookupReport = Extract<RunnerFrame, { type: "ticket.lookup" }>;
export type TicketListReport = Extract<RunnerFrame, { type: "ticket.list" }>;
export type ListedTickets = { tickets: NonNullable<TicketListReport["tickets"]>; truncated?: boolean } | { error: string };
type ListAsk = { machineId: string; conn: AskedConn; timer: NodeJS.Timeout; done: (result: ListedTickets) => void };
// A ticket lookup that waits for the runner's answer.
type Lookup = { machineId: string; conn: AskedConn; label: string; timer: NodeJS.Timeout; done: (result: TicketLookupResult) => void };
// How long the new-run form waits for the title of a ticket, and how many lookups may wait at once.
export const TICKET_LOOKUP_TIMEOUT_MS = 15_000;
export const MAX_TICKET_LOOKUPS = 20;

export type PreflightRunReport = Extract<RunnerFrame, { type: "preflight.run" }>;
// A preflight a person asked for, while the runner runs it. before: the checks of the preflight before it.
// beforeAt: finished_at of that preflight, to see whether the runner sent a new one.
type PreflightAsk = { requestId: string; conn: AskedConn; timer: NodeJS.Timeout; before: string; beforeAt: string | undefined };
// How long the server waits for the end of such a preflight. Each check of the runner has its own timeout (the
// tracker at most 45 s, a repo 30 s, 4 repos at once), so only a runner that hangs reaches it.
export const PREFLIGHT_RUN_TIMEOUT_MS = 180_000;

export type ProtectionReadReport = Extract<RunnerFrame, { type: "protection.read" }>;
// A read of the protection of a default branch that waits for the runner's answer.
type ProtectionAsk = { machine: BoundMachine; project: ForgeProject; conn: AskedConn; timer: NodeJS.Timeout; done: (claim: ProtectionClaim) => void };
// A runner reads three to five pages of the forge, each with a timeout of 30 s, one read at a time.
export const PROTECTION_READ_TIMEOUT_MS = PROTECTION_SERVER_WAIT_MS;
export const MAX_PROTECTION_ASKS = 50;

export class RunnerQuestions {
  readonly #port: QuestionPort;
  readonly #lookups = new Map<string, Lookup>();
  readonly #lists = new Map<string, ListAsk>();
  readonly #protectionAsks = new Map<string, ProtectionAsk>();
  // Per machine: the last preflight a person asked for, and the one the runner runs now. Memory only.
  readonly #preflightRuns = new Map<string, PreflightRun>();
  readonly #preflightAsks = new Map<string, PreflightAsk>();

  constructor(port: QuestionPort) {
    this.#port = port;
  }

  preflightRun(machineId: string): PreflightRun | undefined {
    return this.#preflightRuns.get(machineId);
  }

  forgetMachine(id: string): void {
    this.#dropPreflightAsk(id);
    this.#preflightRuns.delete(id);
  }

  // The questions sent on this connection will never be answered.
  runnerClosed(conn: AskedConn, machineId: string): void {
    for (const [id, lookup] of this.#lookups) {
      if (lookup.conn === conn) this.#endLookup(id, { status: "failed", machine_id: machineId, message: `machine ${machineId} went offline before it answered` });
    }
    for (const [id, ask] of this.#lists) {
      if (ask.conn === conn) this.#endList(id, { error: `machine ${machineId} went offline before it listed the tickets` });
    }
    for (const [id, protection] of this.#protectionAsks) {
      if (protection.conn === conn) this.#endProtectionAsk(id, "offline");
    }
    const ask = this.#preflightAsks.get(machineId);
    if (ask?.conn === conn) this.#endPreflightRun(machineId, ask.requestId, { error: `Machine ${this.#port.name(machineId)} went offline before the preflight ended.` });
  }

  close(): void {
    for (const id of [...this.#lookups.keys()]) this.#endLookup(id, { status: "failed", message: "the server is shutting down" });
    for (const id of [...this.#lists.keys()]) this.#endList(id, { error: "the server is shutting down" });
    for (const id of [...this.#protectionAsks.keys()]) this.#endProtectionAsk(id, "offline");
    for (const id of [...this.#preflightAsks.keys()]) this.#dropPreflightAsk(id);
  }

  // The title of a ticket before a run exists. One online machine that has the target of the run and a runner
  // that knows the lookup reads it with its tracker; the server has no tracker login of its own. A lookup never
  // creates, queues or places a run, and uses no slot.
  lookupTicket(request: TicketLookupRequest, timeoutMs: number): Promise<TicketLookupResult> {
    if (this.#port.closed()) return Promise.resolve({ status: "failed", message: "the server is shutting down" });
    const workspace = request.workspace;
    const repo = request.repo ?? workspace ?? "";
    const label = ticketLabel({ number: request.ticket_number, key: request.ticket_key });
    const target = { kind: "ticket" as const, repo, ticket_key: request.ticket_key !== undefined, workspace };
    const asked = this.#port.listMachines().filter((m) => m.online && m.enabled && m.capabilities.includes(TICKET_LOOKUP) && hasTarget(target, m) && this.#port.live(m.id)?.conn != null);
    const machines = asked
      .filter((m) => hasCapabilities(target, m))
      // A machine that takes new work and has the fewest runs first.
      .sort((a, b) => Number(a.draining) - Number(b.draining) || a.active_runs.length - b.active_runs.length || a.id.localeCompare(b.id));
    const machine = machines[0];
    const conn = machine === undefined ? null : (this.#port.live(machine.id)?.conn ?? null);
    if (machine === undefined || conn === null) {
      const where = workspace === undefined ? `the repo ${repo}` : `the workspace ${workspace}`;
      const jira = asked.find((m) => needsKey(target, m));
      if (jira !== undefined) return Promise.resolve({ status: "unavailable", message: `No online machine with ${where} reads issue numbers. Machine ${jira.id} is ${NEEDS_KEY}.` });
      return Promise.resolve({ status: "unavailable", message: `No online machine with ${where} can look up ${label} now. The run can still start; its title shows once a machine prepares it.` });
    }
    if (this.#lookups.size >= MAX_TICKET_LOOKUPS) return Promise.resolve({ status: "failed", message: "Too many ticket lookups wait for an answer. Try again in a moment." });
    const id = randomUUID();
    return new Promise((done) => {
      const timer = setTimeout(
        () => this.#endLookup(id, { status: "failed", machine_id: machine.id, message: `machine ${machine.id} did not answer in ${Math.round(timeoutMs / 1000)} s` }),
        timeoutMs,
      );
      this.#lookups.set(id, { machineId: machine.id, conn, label, timer, done });
      const frame: ServerFrame = { type: "ticket.lookup", lookup_id: id, repo };
      if (workspace !== undefined) frame.workspace = workspace;
      if (request.ticket_number !== undefined) frame.number = request.ticket_number;
      if (request.ticket_key !== undefined) frame.key = request.ticket_key;
      if (!conn.send(frame)) this.#endLookup(id, { status: "failed", machine_id: machine.id, message: `machine ${machine.id} could not be reached` });
    });
  }

  // The open tickets with a label, from one machine that the caller chose.
  listTickets(machineId: string, repo: string, label: string, timeoutMs: number): Promise<ListedTickets> {
    const conn = this.#port.live(machineId)?.conn ?? null;
    if (this.#port.closed() || conn === null) return Promise.resolve({ error: `machine ${machineId} is not connected` });
    const id = randomUUID();
    return new Promise((done) => {
      const timer = setTimeout(() => this.#endList(id, { error: `machine ${machineId} did not list the tickets in ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
      this.#lists.set(id, { machineId, conn, timer, done });
      if (!conn.send({ type: "ticket.list", list_id: id, repo, label })) this.#endList(id, { error: `machine ${machineId} could not be reached` });
    });
  }

  // Only the first answer on the connection that was asked counts.
  runnerTicketList(conn: AskedConn, machineId: string, report: TicketListReport): void {
    const ask = this.#lists.get(report.list_id);
    if (ask === undefined || ask.conn !== conn || ask.machineId !== machineId) return;
    if (report.error !== undefined || report.tickets === undefined) {
      this.#endList(report.list_id, { error: `machine ${machineId} could not list the tickets: ${report.error ?? "no answer"}` });
    } else {
      this.#endList(report.list_id, { tickets: report.tickets, ...(report.truncated === true ? { truncated: true } : {}) });
    }
  }

  #endList(id: string, result: ListedTickets): void {
    const ask = this.#lists.get(id);
    if (ask === undefined) return;
    clearTimeout(ask.timer);
    this.#lists.delete(id);
    ask.done(result);
  }

  runnerTicketLookup(machineId: string, report: TicketLookupReport): void {
    const lookup = this.#lookups.get(report.lookup_id);
    if (lookup === undefined) return; // answered after the timeout
    if (lookup.machineId !== machineId) {
      serverLog("warn", `ignored a ticket lookup answer from machine ${machineId}: it was asked of ${lookup.machineId}`);
      return;
    }
    if (report.title !== undefined) {
      const found: TicketLookupResult = { status: "found", title: report.title, machine_id: machineId };
      if (report.url !== undefined) found.url = report.url;
      if (report.body_chars !== undefined) found.body_chars = report.body_chars;
      if (report.body_list !== undefined) found.body_list = report.body_list;
      this.#endLookup(report.lookup_id, found);
    } else if (report.not_found === true) {
      this.#endLookup(report.lookup_id, { status: "not_found", machine_id: machineId, message: `${lookup.label} was not found${report.error ? `: ${report.error}` : ""}` });
    } else {
      this.#endLookup(report.lookup_id, { status: "failed", machine_id: machineId, message: `machine ${machineId} could not read ${lookup.label}: ${report.error ?? "no answer"}` });
    }
  }

  #endLookup(id: string, result: TicketLookupResult): void {
    const lookup = this.#lookups.get(id);
    if (lookup === undefined) return;
    clearTimeout(lookup.timer);
    this.#lookups.delete(id);
    lookup.done(result);
  }

  // Asks the runner of `machine` whether the default branch of `alias` is protected on `project`. Always resolves with a
  // claim: a runner that is offline, too old, busy or silent gives "unknown" with the reason. read_at is the time this
  // server received the answer, never a clock of the runner. Nothing is stored here.
  askProtection(alias: string, project: ForgeProject, machine: BoundMachine): Promise<ProtectionClaim> {
    const asked = { machine, project, at: new Date().toISOString() };
    const live = this.#port.live(machine.id);
    const record = this.#port.store.getMachine(machine.id);
    const conn = live?.conn ?? null;
    if (this.#port.closed() || live === undefined || conn === null || record === undefined || !record.enabled || record.created_at !== machine.enrolled_at) {
      return Promise.resolve(serverClaim("offline", asked));
    }
    if (!live.capabilities.includes(FORGE_PROTECTION)) return Promise.resolve(serverClaim("too_old", asked));
    if (this.#protectionAsks.size >= MAX_PROTECTION_ASKS) return Promise.resolve(serverClaim("busy", asked));
    const id = randomUUID();
    return new Promise((done) => {
      const timer = setTimeout(() => this.#endProtectionAsk(id, "no_answer"), this.#port.protectionTimeoutMs);
      this.#protectionAsks.set(id, { machine, project, conn, timer, done });
      if (!conn.send({ type: "forge.protection", request_id: id, repo: alias, project })) this.#endProtectionAsk(id, "offline");
    });
  }

  // Only the answer to a request this server sent, on the connection it sent it on, becomes a claim.
  runnerProtectionRead(conn: AskedConn, machineId: string, report: ProtectionReadReport): void {
    const ask = this.#protectionAsks.get(report.request_id);
    if (ask === undefined) return; // after the timeout, or never asked
    if (ask.machine.id !== machineId || ask.conn !== conn) {
      serverLog("warn", `ignored a protection answer from machine ${machineId}: it was asked of ${ask.machine.id}`);
      return;
    }
    clearTimeout(ask.timer);
    this.#protectionAsks.delete(report.request_id);
    const { type, request_id, ...answer } = report;
    void type;
    void request_id;
    ask.done(claimFromAnswer(answer, { machine: ask.machine, project: ask.project, at: new Date().toISOString() }));
  }

  #endProtectionAsk(id: string, reason: string): void {
    const ask = this.#protectionAsks.get(id);
    if (ask === undefined) return;
    clearTimeout(ask.timer);
    this.#protectionAsks.delete(id);
    ask.done(serverClaim(reason, { machine: ask.machine, project: ask.project, at: new Date().toISOString() }));
  }

  preflightRunRefusal(id: string): ReturnType<typeof preflightRunRefusal> {
    return preflightRunRefusal(this.#port.machine(id), Date.now());
  }

  // A preflight a person asked for on the Fleet page. The runner runs the checks of its interval; the result comes in
  // its heartbeat as usual, and the end of the run in a preflight.run frame. Nothing is queued: a refusal is final.
  runPreflight(id: string): Machine {
    const refusal = this.preflightRunRefusal(id);
    if (refusal !== null) throw new HttpError(refusal.status, refusal.message);
    const live = this.#port.live(id);
    const conn = live?.conn;
    if (live === undefined || conn == null) throw new HttpError(409, `Machine ${this.#port.name(id)} is offline. Its runner runs the preflight when it connects.`);
    const requestId = randomUUID();
    this.#preflightRuns.set(id, { started_at: new Date().toISOString() });
    const seconds = Math.round(this.#port.preflightRunTimeoutMs / 1000);
    const timer = setTimeout(
      () => this.#port.guarded(`the time limit of the preflight of machine ${id}`, () => this.#endPreflightRun(id, requestId, { error: `Machine ${this.#port.name(id)} did not finish the preflight in ${seconds} s. The runner's log says why.` })),
      this.#port.preflightRunTimeoutMs,
    );
    this.#preflightAsks.set(id, { requestId, conn, timer, before: JSON.stringify(live.preflight?.checks ?? null), beforeAt: live.preflight?.finished_at });
    if (!conn.send({ type: "preflight.run", request_id: requestId })) {
      this.#endPreflightRun(id, requestId, { error: `Machine ${this.#port.name(id)} could not be reached.` });
    } else {
      this.#port.broadcastMachine(id);
    }
    return this.#port.machine(id);
  }

  runnerPreflightRun(conn: AskedConn, machineId: string, report: PreflightRunReport): void {
    const ask = this.#preflightAsks.get(machineId);
    if (ask === undefined || ask.requestId !== report.request_id || ask.conn !== conn) return; // after the timeout, or not asked
    if (!report.ok) {
      // Only known texts reach the page: a runner's free text is not shown.
      const code = report.code;
      const reason = code !== undefined && Object.hasOwn(PREFLIGHT_RUN_ERRORS, code) ? (PREFLIGHT_RUN_ERRORS[code] as string) : PREFLIGHT_RUN_UNKNOWN_ERROR;
      this.#endPreflightRun(machineId, report.request_id, { error: `The preflight of machine ${this.#port.name(machineId)} did not finish: ${reason}` });
      return;
    }
    const preflight = this.#port.live(machineId)?.preflight;
    if (preflight?.finished_at === ask.beforeAt) {
      this.#endPreflightRun(machineId, report.request_id, { error: `Machine ${this.#port.name(machineId)}: the runner answered but sent no new result.` });
      return;
    }
    this.#endPreflightRun(machineId, report.request_id, { changed: JSON.stringify(preflight?.checks ?? null) !== ask.before });
  }

  #dropPreflightAsk(machineId: string): PreflightAsk | undefined {
    const ask = this.#preflightAsks.get(machineId);
    if (ask === undefined) return undefined;
    clearTimeout(ask.timer);
    this.#preflightAsks.delete(machineId);
    return ask;
  }

  #endPreflightRun(machineId: string, requestId: string, end: { error: string } | { changed: boolean }): void {
    if (this.#preflightAsks.get(machineId)?.requestId !== requestId) return;
    this.#dropPreflightAsk(machineId);
    const run = this.#preflightRuns.get(machineId);
    if (run === undefined) return;
    const ended: PreflightRun = { ...run, finished_at: new Date().toISOString() };
    if ("error" in end) ended.error = preflightRunError(end.error);
    else ended.changed = end.changed;
    this.#preflightRuns.set(machineId, ended);
    if (!this.#port.closed()) this.#port.broadcastMachine(machineId);
  }
}
