import { randomUUID } from "node:crypto";
import {
  CreateRunRequest,
  SCHEDULE_LIMITS,
  TICKET_LIST,
  TICKET_LIST_KEYS,
  VERIFY_PRESET,
  findPreset,
  forgeKey,
  hasCapabilities,
  hasTarget,
  isTimeZone,
  jiraLabelProblem,
  projectToStore,
  redactTokens,
  splitTicketKey,
  type Machine,
  type Run,
  type Schedule,
  type ScheduleHistoryEntry,
  type ScheduleInput,
  type ScheduleOutcome,
} from "@brt/protocol";
import { z } from "zod";
import { BY_SERVER, type AccessAction, type AccessWho } from "../access/access-log.ts";
import { HttpError } from "../http-error.ts";
import { serverLog } from "../log.ts";
import { projectDefaultPreset } from "../orchestrator/default-preset.ts";
import type { Orchestrator } from "../orchestrator/orchestrator.ts";
import type { ListedTickets } from "../orchestrator/runner-questions.ts";
import type { StoredSchedule, TrackerKind } from "../store/schedule-tables.ts";
import { spentToday } from "./spending.ts";
import { dayIn, nextTime } from "./times.ts";

export const TICKET_LIST_TIMEOUT_MS = 60_000;

type Trigger = NonNullable<ScheduleHistoryEntry["trigger"]>;
// code: the same code is sent to the webhook once, until a check goes well again.
type End = { outcome: ScheduleOutcome; reason?: string; code?: string };

// Thrown in the transaction that stores a run, so the run is not stored.
class Held extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// A ticket of a list: an issue number, or a key and its number.
type Listed = { number: number; key?: string | undefined; url?: string | undefined };
type Found = { machine: Machine; forge?: string; keys: boolean };

const ALREADY = "ticket_taken";
// No day of any zone began longer ago than this.
const SPENDING_SINCE_MS = 48 * 3_600_000;
const unknownZone = (zone: string): string => `this server does not know the time zone ${zone}. Edit the schedule and choose another one`;
// The fields of a stored schedule that a page sees. Picked by name and not parsed: a row that is not valid any more
// must still show, so that it can be switched off.
const SHOWN = ["id", "rev", "name", "repo", "project", "label", "days", "time", "time_zone", "preset", "plan", "cost_limit_usd", "max_runs", "daily_limit_usd", "enabled"] as const;
const shown = (schedule: StoredSchedule): Pick<Schedule, (typeof SHOWN)[number]> =>
  Object.fromEntries(SHOWN.flatMap((key) => (schedule[key] === undefined ? [] : [[key, schedule[key]]]))) as Pick<Schedule, (typeof SHOWN)[number]>;
const untold = (schedule: StoredSchedule): StoredSchedule => {
  const next = { ...schedule };
  delete next.told;
  return next;
};
const usd = (amount: number): string => `$${Number(amount.toFixed(2))}`;
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class Schedules {
  readonly #orchestrator: Orchestrator;
  readonly #now: () => number;
  readonly #listTimeoutMs: number;
  readonly #checking = new Set<string>();
  readonly #running = new Set<Promise<unknown>>();
  #closed = false;
  // The last question per machine: a runner lists one repo at a time, so the next one waits for it.
  readonly #asks = new Map<string, Promise<unknown>>();

  constructor(orchestrator: Orchestrator, options: { now?: () => number; listTimeoutMs?: number } = {}) {
    this.#orchestrator = orchestrator;
    this.#now = options.now ?? (() => Date.now());
    this.#listTimeoutMs = options.listTimeoutMs ?? TICKET_LIST_TIMEOUT_MS;
    this.#store.schedules.clock = this.#now;
    this.#endOpenChecks();
  }

  get #store() {
    return this.#orchestrator.store;
  }

  // A check that a server left open is not done again: its tickets are found at the next time.
  #endOpenChecks(): void {
    const table = this.#store.schedules;
    const reason = "the server stopped while it checked; what was not started is found at the next time";
    const open = this.#store.transaction(() =>
      table.openChecks().map(({ id, seq, entry }) => {
        table.setEntry(seq, { ...entry, outcome: "interrupted", reason });
        return id;
      }),
    );
    for (const id of open) this.#tell(id, "missed", "interrupted", reason);
  }

  // One message for each code, until a check goes well again.
  #tell(id: string, code: string, outcome: ScheduleOutcome, reason: string): void {
    const schedule = this.#store.schedules.get(id);
    if (schedule === undefined || schedule.told === code) return;
    this.#store.schedules.put({ ...schedule, told: code });
    this.#orchestrator.notifySchedule(schedule, outcome, reason);
  }

  close(): void {
    this.#closed = true;
  }

  // For tests: the checks of the timer end.
  async settled(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running]);
  }

  list(): Schedule[] {
    return this.#store.schedules.list().map((schedule) => this.#view(schedule));
  }

  history(id: string): ScheduleHistoryEntry[] {
    this.#known(id);
    return this.#store.schedules.history(id, SCHEDULE_LIMITS.historyShown);
  }

  create(input: ScheduleInput, who: AccessWho): Schedule {
    this.#check(input, input.plan);
    const id = randomUUID().slice(0, 8);
    this.#change(who, "schedule.add", id, () => {
      if (this.#store.schedules.list().length >= SCHEDULE_LIMITS.schedules) throw new HttpError(409, `there are ${SCHEDULE_LIMITS.schedules} schedules already; delete one first`);
      this.#store.schedules.put({ ...input, id, rev: 1, owner: ownerOf(who), next_at: this.#next(input), tracker: { repo: input.repo } });
    });
    return this.#view(this.#known(id));
  }

  replace(id: string, input: ScheduleInput, rev: number, who: AccessWho): Schedule {
    this.#change(who, "schedule.change", id, () => {
      const stored = this.#known(id);
      this.#check(input, input.plan ?? stored.plan);
      if (stored.rev !== rev) throw new HttpError(409, "another change of this schedule came first; reload it and make your change again");
      const { id: kept, last_due_at } = stored;
      const plan = input.plan ?? stored.plan;
      const tracker = stored.repo === input.repo ? stored.tracker : { repo: input.repo };
      this.#store.schedules.put({ ...input, ...(plan === undefined ? {} : { plan }), id: kept, ...(last_due_at === undefined ? {} : { last_due_at }), ...(tracker === undefined ? {} : { tracker }), rev: rev + 1, owner: ownerOf(who), next_at: this.#next(input, last_due_at) });
    });
    return this.#view(this.#known(id));
  }

  setEnabled(id: string, enabled: boolean, who: AccessWho): Schedule {
    this.#change(who, enabled ? "schedule.on" : "schedule.off", id, () => {
      const stored = this.#known(id);
      // A second click changes nothing.
      if (stored.enabled === enabled) return;
      if (enabled && !isTimeZone(stored.time_zone)) throw new HttpError(409, unknownZone(stored.time_zone));
      this.#store.schedules.put({ ...untold(stored), enabled, rev: stored.rev + 1, ...(enabled ? { owner: ownerOf(who) } : {}), next_at: this.#next({ ...stored, enabled }, stored.last_due_at) });
    });
    return this.#view(this.#known(id));
  }

  remove(id: string, who: AccessWho): void {
    this.#change(who, "schedule.delete", id, () => {
      this.#known(id);
      this.#store.schedules.remove(id);
    });
  }

  // Also for a schedule that is off: a person asks for this one check.
  async runNow(id: string, who: AccessWho): Promise<ScheduleHistoryEntry> {
    const schedule = this.#known(id);
    if (this.#checking.has(id)) throw new HttpError(409, "this schedule is checking for tickets now; wait for its result");
    let seq = 0;
    this.#change(who, "schedule.run-now", id, () => {
      seq = this.#store.schedules.addHistory(id, this.#opened("run_now"));
    });
    return this.#follow(this.#run(schedule, seq, "run_now", who));
  }

  // The timer.
  tick(): void {
    if (this.#closed) return;
    for (const schedule of this.#store.schedules.list()) {
      if (!schedule.enabled) continue;
      try {
        this.#tickOne(schedule);
      } catch (error) {
        serverLog("error", `the schedule ${schedule.id} could not be looked at: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  #tickOne(schedule: StoredSchedule): void {
    const gone = this.#ownerGone(schedule);
    if (gone !== null) return this.#pause(schedule, gone);
    const now = this.#now();
    const due = schedule.next_at;
    if (due === null) return;
    if (!isTimeZone(schedule.time_zone)) return this.#cannotRun(schedule, due, now);
    if (Date.parse(due) > now) return this.#correct(schedule, due, now);
    const next = new Date(nextTime(schedule, now)).toISOString();
    const late = now - Date.parse(due) > SCHEDULE_LIMITS.graceMs;
    const busy = this.#checking.has(schedule.id);
    let seq = 0;
    // The time is taken and written down together: a restart after this shows the check as interrupted.
    const taken = this.#store.transaction(() => {
      const table = this.#store.schedules;
      if (!table.takeDue(schedule.id, due, next)) return false;
      table.put({ ...(table.get(schedule.id) as StoredSchedule), last_due_at: due });
      let entry = this.#opened("time");
      if (late) entry = { ...entry, outcome: "missed", reason: `the time ${due} was missed: the server was not running, or the clock of its machine jumped. It is not made up` };
      else if (busy) entry = { ...entry, outcome: "skipped", reason: "a check of this schedule was still at work" };
      seq = table.addHistory(schedule.id, entry);
      return true;
    });
    if (taken && late) this.#tell(schedule.id, "missed", "missed", `the time ${due} was missed. It is not made up`);
    if (taken && !late && !busy) void this.#follow(this.#run(schedule, seq, "time")).catch(() => {});
  }

  #cannotRun(schedule: StoredSchedule, due: string, now: number): void {
    if (Date.parse(due) > now || schedule.told === "zone") return;
    const reason = unknownZone(schedule.time_zone);
    this.#store.schedules.addHistory(schedule.id, { at: new Date(now).toISOString(), outcome: "failed", reason, runs: [] });
    this.#tell(schedule.id, "zone", "failed", reason);
  }

  // The clock jumped forward and back: the next time was counted from a day that has not come, so it is counted again.
  #correct(schedule: StoredSchedule, due: string, now: number): void {
    const last = schedule.last_due_at === undefined ? 0 : Date.parse(schedule.last_due_at);
    const next = new Date(nextTime(schedule, last > now + SPENDING_SINCE_MS ? now : Math.max(now, last))).toISOString();
    if (next < due) this.#store.schedules.takeDue(schedule.id, due, next);
  }

  #follow<T>(work: Promise<T>): Promise<T> {
    this.#running.add(work);
    const done = (): void => void this.#running.delete(work);
    work.then(done, done);
    return work;
  }

  #opened(trigger: Trigger): ScheduleHistoryEntry {
    return { at: new Date(this.#now()).toISOString(), trigger, outcome: "checking", runs: [] };
  }

  async #run(schedule: StoredSchedule, seq: number, trigger: Trigger, who?: AccessWho): Promise<ScheduleHistoryEntry> {
    this.#checking.add(schedule.id);
    let end: End;
    try {
      end = await this.#startRuns(schedule, seq, trigger, who);
    } catch (error) {
      serverLog("error", `the check of the schedule ${schedule.id} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      end = { outcome: "failed", reason: "the check failed on the server; the server log says why", code: "server" };
    } finally {
      this.#checking.delete(schedule.id);
    }
    // The database is closed: the next start of the server marks the check as interrupted.
    if (this.#closed) return { ...this.#opened(trigger), outcome: "interrupted" };
    return this.#finish(schedule.id, seq, end);
  }

  #finish(id: string, seq: number, end: End): ScheduleHistoryEntry {
    const table = this.#store.schedules;
    let notify: StoredSchedule | undefined;
    const entry = this.#store.transaction(() => {
      const open = table.entry(seq);
      // Deleted while it checked.
      if (open === undefined) return { at: new Date(this.#now()).toISOString(), outcome: end.outcome, runs: [] } satisfies ScheduleHistoryEntry;
      // Words of a runner or of a forge can be in it.
      const next: ScheduleHistoryEntry = { ...open, outcome: end.outcome, ...(end.reason === undefined ? {} : { reason: cut(redactTokens(end.reason), SCHEDULE_LIMITS.reason) }) };
      table.setEntry(seq, next);
      const schedule = table.get(id);
      if (schedule !== undefined) {
        if (end.code !== undefined && schedule.told !== end.code) {
          table.put({ ...schedule, told: end.code });
          notify = schedule;
        } else if (end.code === undefined && (end.outcome === "started" || end.outcome === "nothing_new") && schedule.told !== undefined) {
          table.put(untold(schedule));
        }
      }
      return next;
    });
    if (notify !== undefined) this.#orchestrator.notifySchedule(notify, entry.outcome, entry.reason ?? "");
    return entry;
  }

  #pause(schedule: StoredSchedule, reason: string): void {
    this.#store.transaction(() => {
      this.#store.schedules.put({ ...schedule, enabled: false, rev: schedule.rev + 1, next_at: null });
      this.#store.schedules.addHistory(schedule.id, { at: new Date(this.#now()).toISOString(), outcome: "paused", reason, runs: [] });
      this.#store.logAccess(BY_SERVER.actor, "schedule.off", `schedule ${schedule.id}`, ["its owner is disabled"]);
    });
    this.#orchestrator.notifySchedule(schedule, "paused", reason);
  }

  #ownerGone({ owner }: StoredSchedule): string | null {
    if (owner.user === undefined) return null;
    const user = this.#store.listUsers().find((u) => u.id === owner.user);
    if (user !== undefined && user.disabled_at === null) return null;
    return `the user ${owner.user}, who switched this schedule on, is disabled. Another person can switch it on`;
  }

  // What holds every run of the schedule back, known without a runner.
  #blocker(schedule: ScheduleInput & { id: string }): Held | null {
    // "Stop all" that a person pressed. BRT_AUTO_DELIVERY=off is how a server is set up, not a stop.
    if (this.#store.getSettings().auto_delivery?.stopped !== undefined) return new Held("stopped", '"Stop all" of automatic delivery is pressed, so schedules start nothing. Start automatic delivery again on the Settings page');
    const settings = this.#orchestrator.settings;
    if (schedule.preset !== undefined && findPreset(schedule.preset, settings.presets) === undefined) return new Held("preset", `the preset ${schedule.preset} does not exist any more`);
    const stored = projectToStore({ repo: schedule.repo, project: schedule.project }, settings.projects, this.#store.usedProjectIds());
    if ("error" in stored) return new Held("project", stored.error);
    const spent = this.#spent(schedule);
    if (spent + schedule.cost_limit_usd > schedule.daily_limit_usd + 1e-9) {
      return new Held(
        `limit:${dayIn(this.#now(), schedule.time_zone)}`,
        `the limit per day is reached: ${usd(spent)} of ${usd(schedule.daily_limit_usd)} count for today, and a run can cost ${usd(schedule.cost_limit_usd)}`,
      );
    }
    return null;
  }

  #spent(schedule: { id: string; repo: string; label: string; time_zone: string }): number {
    const table = this.#store.schedules;
    const reader = { run: (id: string) => this.#store.getRun(id), costs: (id: string) => table.costs(id), unknown: (run: Run) => this.#orchestrator.costUnknown(run) };
    return spentToday(table.spending(schedule, this.#now() - SPENDING_SINCE_MS), reader, schedule.time_zone, this.#now());
  }

  // What was stored, else what its started tickets show. A schedule from before the tracker was stored that found
  // nothing new counts as GitHub: only GitHub could be listed then.
  #trackerOf({ id, repo, tracker }: StoredSchedule): TrackerKind | undefined {
    if (tracker?.repo === repo && tracker.kind !== undefined) return tracker.kind;
    const table = this.#store.schedules;
    return table.trackerOf(id, repo) ?? (tracker === undefined && table.foundNothingNew(id) ? "numbers" : undefined);
  }

  // The first list that worked decides the tracker. Not for a schedule that was changed while it checked.
  #keepTracker({ id, rev, repo }: StoredSchedule, kind: TrackerKind): void {
    this.#store.transaction(() => {
      const now = this.#store.schedules.get(id);
      if (now === undefined || now.rev !== rev || (now.tracker?.repo === repo && now.tracker.kind !== undefined)) return;
      this.#store.schedules.put({ ...now, tracker: { repo, kind } });
    });
  }

  // The machine to ask, or why none can be asked. The same rule as for the placement of a ticket run.
  #machine(schedule: StoredSchedule): Found | { error: string } {
    const { repo, label } = schedule;
    const target = { kind: "ticket" as const, repo, ticket_key: false, workspace: undefined };
    const have = this.#orchestrator.listMachines().filter((m) => m.online && m.enabled && !m.draining && hasTarget(target, m));
    if (have.length === 0) return { error: `no online machine with the repo ${repo} takes new work` };
    // A runner that reads ticket keys has a Jira tracker. A schedule stays with the tracker of the tickets it started.
    const jira = have.filter((m) => m.capabilities.includes("ticket_key"));
    const github = have.filter((m) => m.capabilities.includes("ticket") && !m.capabilities.includes("ticket_key"));
    const own = this.#trackerOf(schedule);
    const ids = (machines: Machine[]): string => machines.map((m) => m.id).join(", ");
    if (own === undefined && jira.length > 0 && github.length > 0) {
      return { error: `the machines of the repo ${repo} use different trackers: Jira on ${ids(jira)}, GitHub on ${ids(github)}. This schedule has not listed tickets yet, so it is not clear which list you mean. Drain the machines of the other tracker, press Run now once, and take the drain away` };
    }
    const keys = own === undefined ? jira.length > 0 : own === "keys";
    const kind = keys ? jira : github;
    if (own !== undefined && kind.length === 0 && (keys ? github : jira).length > 0) {
      const [listed, other] = keys ? ["Jira tickets", "GitHub issues"] : ["GitHub issues", "Jira tickets"];
      return { error: `this schedule lists ${listed}, and no online machine of the repo ${repo} has that tracker. For ${other}, make a new schedule` };
    }
    const able = kind.filter((m) => m.capabilities.includes(keys ? TICKET_LIST_KEYS : TICKET_LIST) && hasCapabilities({ ...target, ticket_key: keys }, m));
    if (able.length === 0) {
      if (keys && kind.length > 0) return { error: `the runner of the repo ${repo} is older and cannot list Jira tickets. Upgrade the runner` };
      return { error: `no runner of the repo ${repo} can list tickets. Upgrade the runner, and check that it runs ticket runs` };
    }
    const refused = keys ? jiraLabelProblem(label) : null;
    if (refused !== null) return { error: refused };
    // Two machines can have different projects under one alias: a ticket number would then mean two tickets.
    const known = new Map(this.#orchestrator.bindingCandidate("repo", repo).machines.flatMap((m) => (m.project === undefined ? [] : [[m.id, forgeKey(m.project)] as const])));
    const projects = new Set(known.values());
    if (projects.size > 1) return { error: `the machines report different projects for the repo ${repo}: ${[...projects].join(", ")}` };
    // A machine whose project is known is asked first: its runs can then go to every machine with that project.
    const machine = able.sort((a, b) => Number(known.has(b.id)) - Number(known.has(a.id)) || a.active_runs.length - b.active_runs.length || a.id.localeCompare(b.id))[0] as Machine;
    const forge = known.get(machine.id);
    return { machine, keys, ...(forge === undefined ? {} : { forge }) };
  }

  // The time limit of a question starts when it is sent, not while it waits for the question before it.
  #ask(machineId: string, repo: string, label: string): Promise<ListedTickets> {
    const ask = (this.#asks.get(machineId) ?? Promise.resolve()).then(() =>
      this.#closed ? { error: "the server is shutting down" } : this.#orchestrator.listTickets(machineId, repo, label, this.#listTimeoutMs),
    );
    this.#asks.set(machineId, ask.catch(() => {}));
    return ask;
  }

  // The forge project of an alias, when its machines report one.
  #forgeOf(repo: string): string | undefined {
    const project = this.#orchestrator.bindingCandidate("repo", repo).machines.find((m) => m.project !== undefined)?.project;
    return project === undefined ? undefined : forgeKey(project);
  }

  async #startRuns(schedule: StoredSchedule, seq: number, trigger: Trigger, who: AccessWho | undefined): Promise<End> {
    const blocker = this.#blocker(schedule);
    if (blocker !== null) return { outcome: "skipped", reason: blocker.message, code: blocker.code };
    const machine = this.#machine(schedule);
    if ("error" in machine) return { outcome: "skipped", reason: machine.error, code: "no_machine" };
    const answer = await this.#ask(machine.machine.id, schedule.repo, schedule.label);
    if (this.#closed) return { outcome: "interrupted" };
    if ("error" in answer) return { outcome: "failed", reason: answer.error, code: "list" };
    const listed: Listed[] = machine.keys ? answer.tickets : answer.tickets.map(({ number, url }) => ({ number, ...(url === undefined ? {} : { url }) }));
    if (machine.keys && listed.some(({ key, number }) => key === undefined || splitTicketKey(key)?.number !== number)) {
      return { outcome: "failed", reason: `machine ${machine.machine.id} listed a ticket without its key`, code: "list" };
    }
    this.#keepTracker(schedule, machine.keys ? "keys" : "numbers");

    const taken = this.#store.schedules.takenTickets(schedule.id, schedule.repo);
    const active = this.#store.activeRuns();
    const sameAs = this.#sameTicket(schedule.repo, machine.forge);
    // The order of the runner is not trusted: a lower number is an older ticket.
    const fresh = [...new Map(listed.map((ticket) => [ticket.key ?? ticket.number, ticket])).values()]
      .sort((a, b) => a.number - b.number)
      .filter((ticket) => !taken.has(ticket.key ?? ticket.number) && !active.some((run) => sameAs(run, ticket)));
    let started = 0;
    for (const ticket of fresh) {
      if (started >= schedule.max_runs) break;
      try {
        this.#startOne(schedule, machine, ticket, seq, trigger, who);
        started += 1;
      } catch (error) {
        if (error instanceof Held && error.code === ALREADY) continue;
        const code = error instanceof Held ? error.code : "start";
        if (!(error instanceof Held) && !(error instanceof HttpError)) throw error;
        return { outcome: started > 0 ? "started" : "skipped", reason: error.message, code };
      }
    }
    const more = answer.truncated === true ? "there are more tickets with this label than one check reads" : undefined;
    // The list is cut at the oldest: when nothing of it can start, no newer ticket is ever reached.
    if (answer.truncated === true && listed.length === 0) {
      return { outcome: "skipped", reason: "tickets are not reached: a check reads only the first part of the list of this label, and there is no ticket in it, for example because pull requests with the label fill it. Take the label away from those that do not need it", code: "list_full" };
    }
    if (started === 0 && answer.truncated === true) {
      return { outcome: "skipped", reason: "newer tickets are not reached: a check reads only the oldest tickets with this label, and none of those it read can start, because each has a run or a schedule started it before. Close those that are done, or take their label away", code: "list_full" };
    }
    if (started === 0) return { outcome: "nothing_new" };
    return { outcome: "started", ...(more === undefined ? {} : { reason: more }) };
  }

  // A key names its ticket by itself, in every repo and workspace. Two aliases can name one forge project: its ticket 12 is one ticket. A workspace run names the project of its
  // ticket once it is prepared.
  #sameTicket(repo: string, forge: string | undefined): (run: Run, ticket: Listed) => boolean {
    return (run, { key, number, url }) => {
      if (key !== undefined) return run.ticket?.key === key;
      if (run.ticket?.number !== number) return false;
      if (run.repo === repo) return true;
      if (forge !== undefined && (run.schedule?.forge ?? this.#forgeOf(run.repo)) === forge) return true;
      const project = run.ticket.repo?.toLowerCase();
      return project !== undefined && url?.toLowerCase().endsWith(`/${project}/issues/${number}`) === true;
    };
  }

  #startOne(schedule: StoredSchedule, { machine, forge }: Found, ticket: Listed, seq: number, trigger: Trigger, who: AccessWho | undefined): void {
    const { number, key } = ticket;
    const preset = schedule.preset ?? projectDefaultPreset(this.#orchestrator.settings, { kind: "ticket", repo: schedule.repo, project: schedule.project })?.id;
    const request = CreateRunRequest.safeParse({
      kind: "ticket",
      repo: schedule.repo,
      ...(key === undefined ? { ticket_number: number } : { ticket_key: key }),
      limits: { max_cost_usd: schedule.cost_limit_usd },
      ...(schedule.project === undefined ? {} : { project: schedule.project }),
      ...(preset === undefined ? {} : { preset }),
      // Also false: a schedule does not take over the plan step of its preset.
      plan: schedule.plan === true,
      // With no known project, only the machine that listed the ticket is sure to mean the same ticket.
      ...(forge === undefined ? { machine_id: machine.id } : {}),
    });
    if (!request.success) throw new Held("start", z.prettifyError(request.error));
    // Everything that decides about this start is read again in the transaction that stores the run.
    const stored = (run: Run): void => {
      const table = this.#store.schedules;
      const now = table.get(schedule.id);
      if (now === undefined || now.rev !== schedule.rev) throw new Held("changed", "the schedule was changed while it checked");
      const gone = trigger === "time" ? this.#ownerGone(now) : null;
      if (gone !== null) throw new Held("owner", gone);
      const sameAs = this.#sameTicket(schedule.repo, forge);
      const active = this.#store.activeRuns().some((other) => other.id !== run.id && sameAs(other, ticket));
      if (active) throw new Held(ALREADY, "a run of the ticket is not final");
      // The run of this call is stored already and not yet in the list of the schedule.
      const blocker = this.#blocker(now);
      if (blocker !== null) throw blocker;
      const elsewhere = key !== undefined && table.takenTickets(schedule.id, schedule.repo).has(key);
      if (elsewhere || !table.takeTicket(schedule.id, schedule.repo, key ?? number, run.id, new Date(this.#now()).toISOString())) throw new Held(ALREADY, "a schedule started a run for this ticket already");
      const entry = table.entry(seq);
      if (entry !== undefined) table.setEntry(seq, { ...entry, runs: [...entry.runs, { ticket: number, ...(key === undefined ? {} : { key }), run_id: run.id }] });
    };
    this.#orchestrator.createRun(request.data, {
      actor: who?.actor ?? BY_SERVER.actor,
      check: who?.check ?? BY_SERVER.check,
      through: "schedule",
      schedule: { id: schedule.id, name: schedule.name, ...(forge === undefined ? {} : { forge }) },
      stored,
    });
  }

  #view(schedule: StoredSchedule): Schedule {
    const known = isTimeZone(schedule.time_zone);
    const next_at = known ? schedule.next_at : null;
    const machine = known ? this.#machine(schedule) : { error: unknownZone(schedule.time_zone) };
    const tracker_check = "error" in machine || !machine.keys ? undefined : trackerProblem(machine.machine);
    const last = this.#store.schedules.history(schedule.id, 1)[0];
    return {
      ...shown(schedule),
      ...(next_at === null ? {} : { next_at }),
      spent_today_usd: known ? this.#spent(schedule) : 0,
      ...("error" in machine ? { unavailable: machine.error } : {}),
      ...(tracker_check === undefined ? {} : { tracker_check }),
      checking: this.#checking.has(schedule.id),
      ...this.#plansWaiting(schedule.id),
      ...(last === undefined ? {} : { last }),
    };
  }

  #plansWaiting(id: string): Pick<Schedule, "plans_waiting"> {
    const waiting = this.#store.schedules.plansWaiting(id).flatMap((runId) => {
      const ticket = this.#store.getRun(runId)?.ticket;
      const number = ticket?.number ?? (ticket?.key === undefined ? undefined : splitTicketKey(ticket.key)?.number);
      return number === undefined ? [] : [{ ticket: number, ...(ticket?.key === undefined ? {} : { key: ticket.key }), run_id: runId }];
    });
    return waiting.length === 0 ? {} : { plans_waiting: waiting };
  }

  #known(id: string): StoredSchedule {
    const schedule = this.#store.schedules.get(id);
    if (schedule === undefined) throw new HttpError(404, "there is no schedule with this id");
    return schedule;
  }

  #next(input: ScheduleInput, lastDue?: string): string | null {
    if (!input.enabled) return null;
    return new Date(nextTime(input, Math.max(this.#now(), lastDue === undefined ? 0 : Date.parse(lastDue)))).toISOString();
  }

  // What a save checks. Later changes of presets and projects are found at each time.
  // plan: the box as it is stored after this save, which a PUT without the field keeps.
  #check(input: ScheduleInput, plan: boolean | undefined): void {
    const settings = this.#orchestrator.settings;
    if (input.preset !== undefined && findPreset(input.preset, settings.presets) === undefined) throw new HttpError(400, `preset: no preset has the id ${input.preset}.`);
    const stored = projectToStore({ repo: input.repo, project: input.project }, settings.projects, this.#store.usedProjectIds());
    if ("error" in stored) throw new HttpError(400, stored.error);
    const ofProject = input.preset === undefined ? projectDefaultPreset(settings, { kind: "ticket", repo: input.repo, project: input.project }) : undefined;
    if (plan === true && ofProject?.id === VERIFY_PRESET.id) {
      throw new HttpError(400, "plan: the default preset of the project is verify-only, which writes no code, so it has no plan step. Untick the plan or choose another preset.");
    }
    if (plan === true && input.preset === VERIFY_PRESET.id) throw new HttpError(400, "plan: a verify-only run writes no code, so it has no plan step. Untick the plan or choose another preset.");
  }

  // The change, its line in the access log and the check of the login are one transaction.
  #change(who: AccessWho, action: AccessAction, id: string, act: () => void): void {
    this.#store.transaction(() => {
      who.check();
      act();
      this.#store.logAccess(who.actor, action, `schedule ${id}`);
    });
  }
}

// The preflight of a Jira worker searches its project, so a missing login or project shows before the first time.
function trackerProblem({ id, preflight }: Machine): Schedule["tracker_check"] {
  const found = preflight?.checks.find((item) => item.id === "tracker" && (item.status === "failed" || item.status === "warn"));
  return preflight === undefined || found === undefined ? undefined : { machine_id: id, at: preflight.finished_at, message: found.message };
}

function ownerOf({ actor }: AccessWho): StoredSchedule["owner"] {
  if ("command" in actor) throw new HttpError(403, "a schedule is made by a person");
  return actor;
}
