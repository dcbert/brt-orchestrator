import { randomUUID } from "node:crypto";
import {
  FORGE_PROJECT_PATTERN,
  PR_NOT_FOUND_ERROR,
  REVERT,
  changeRequestWords,
  lookText,
  nextLook,
  type ChangeFacts,
  type LookReason,
  type Run,
  type RunChangeRequest,
  type RunnerFrame,
  type ServerFrame,
} from "@brt/protocol";
import { asksForgeAgain } from "../delivery/automatic.ts";
import { repoReverts } from "../delivery/revert.ts";
import { serverLog } from "../log.ts";
import { projectRun } from "../pipeline/pipeline.ts";
import { deriveFacts, type Facts } from "../runs/facts.ts";
import type { Store } from "../store/store.ts";

type PrStatusReport = Extract<RunnerFrame, { type: "pr.status" }>;

export const PR_POLL_DAYS = 14;
// A hello asks at once; this keeps reconnects from asking for the same run again and again.
export const PR_ASK_GAP_MS = 60_000;
// While no pull request has the branch, the gap between two asks grows with the time since the first such answer.
export const PR_NOT_FOUND_MAX_GAP_MS = 3_600_000;
const DAY_MS = 86_400_000;

// What the server needs to ask a runner for the state of the PR of a delivered run.
type PrTarget = { repo: string; branch: string; deliveredMs: number };

// What is stored of a read of an open change request, next to its state and checks.
function watched(before: LookReason[] | undefined, report: PrStatusReport): { facts?: ChangeFacts; look?: LookReason[] } {
  if (report.state !== "open") return {};
  const look = nextLook(before, report);
  return { ...(report.facts === undefined ? {} : { facts: report.facts }), ...(look.length === 0 ? {} : { look }) };
}

// The checks of one read: the known ones, or why they are not known. Neither: the answer says nothing about them.
function takeChecks<T extends object>(next: T, checks: "checks" | "pr_checks", report: PrStatusReport): void {
  const fields = next as { checks?: string; checks_unknown?: string; pr_checks?: string; pr_checks_unknown?: string };
  const unknown = checks === "checks" ? "checks_unknown" : "pr_checks_unknown";
  if (report.checks !== undefined) {
    fields[checks] = report.checks;
    if (unknown === "checks_unknown") delete fields.checks_unknown;
    else delete fields.pr_checks_unknown;
  } else if (report.checks_unknown !== undefined) {
    if (checks === "checks") delete fields.checks;
    else delete fields.pr_checks;
    fields[unknown] = report.checks_unknown;
  }
}

// The delivered runs on one repo by their change request, in the order of `runs`.
function byChangeRequest(runs: readonly Run[]): Map<string, Run[]> {
  const found = new Map<string, Run[]>();
  for (const run of runs) {
    if (run.state !== "delivered" || run.workspace !== undefined || run.pr_url === undefined) continue;
    const list = found.get(run.pr_url);
    if (list === undefined) found.set(run.pr_url, [run]);
    else list.push(run);
  }
  return found;
}

const isClosedPr = (state: Run["pr_state"]): boolean => state === "merged" || state === "closed";

const openChangeRequests = (run: Run): RunChangeRequest[] => (run.change_requests ?? []).filter((cr) => !isClosedPr(cr.state));

// Doubles while no pull request has the branch: the next ask waits as long as the last one came after the first
// "not found" answer.
function prAskGap(notFoundSince: string | undefined, askedMs: number): number {
  if (notFoundSince === undefined) return PR_ASK_GAP_MS;
  const since = Date.parse(notFoundSince);
  if (Number.isNaN(since)) return PR_ASK_GAP_MS;
  return Math.min(PR_NOT_FOUND_MAX_GAP_MS, Math.max(PR_ASK_GAP_MS, askedMs - since));
}

// What the change requests need of the orchestrator.
export interface ChangeRequestPort {
  readonly store: Store;
  live(machineId: string): { conn: { send(frame: ServerFrame): boolean } | null; capabilities: readonly string[] } | undefined;
  facts(runId: string): Facts;
  broadcastRun(run: Run): void;
  // Whether a person asked for notices about change requests.
  noticeOn(): boolean;
  notify(run: Run, reason: string): void;
  // Stores the answer when it is about the change request of a revert, and says so with true.
  revertStatus(run: Run, report: PrStatusReport): boolean;
}

export class ChangeRequests {
  readonly #port: ChangeRequestPort;
  // null: the run has no PR the server can ask about.
  readonly #prTargets = new Map<string, PrTarget | null>();
  readonly #prAsked = new Map<string, number>();
  // The runs whose last question asked for the state only, not for the facts.
  readonly #prStateOnly = new Set<string>();
  // Questions without an answer, and those of them that were asked before a delivery: their answer is of the old head.
  readonly #prOpen = new Set<string>();
  readonly #prOutdated = new Set<string>();

  constructor(port: ChangeRequestPort) {
    this.#port = port;
  }

  // The next ask reads the branch of the run from its events again.
  forgetTarget(runId: string): void {
    this.#prTargets.delete(runId);
  }

  deliveryStarts(runId: string): void {
    for (const key of this.#prOpen) if (key === runId || key.startsWith(`${runId}\n`)) this.#prOutdated.add(key);
  }

  #prTarget(run: Run): PrTarget | null {
    let target = this.#prTargets.get(run.id);
    if (target !== undefined) return target;
    const events = this.#port.store.eventsAfter(run.id, 0).map((stored) => stored.envelope);
    const facts = deriveFacts(events);
    // A workspace run asks with the project of each change request, so the ticket's project does not matter there.
    const repo = run.workspace === undefined ? facts.ticket?.repo : run.workspace;
    const branch = facts.workspace?.branch ?? facts.delivery?.branch;
    const delivered = events.findLast((e) => e.origin === "orchestrator" && e.event.type === "run.state_changed" && e.event.state === "delivered");
    target =
      repo !== undefined && (run.workspace !== undefined || FORGE_PROJECT_PATTERN.test(repo)) && branch !== undefined && branch !== ""
        ? { repo, branch, deliveredMs: Date.parse(delivered?.ts ?? run.updated_at) }
        : null;
    this.#prTargets.set(run.id, target);
    return target;
  }

  #prEligible(run: Run, nowMs: number): PrTarget | null {
    if (run.kind !== "ticket" || (run.state !== "delivered" && !asksForgeAgain(run))) return null;
    if (run.workspace === undefined ? run.pr_url === undefined || isClosedPr(run.pr_state) : openChangeRequests(run).length === 0) return null;
    const maxAge = PR_POLL_DAYS * 86_400_000;
    // A PR report does not touch updated_at, so an old value means an old delivery: no need to read its events.
    if (nowMs - Date.parse(run.updated_at) > maxAge) return null;
    const target = this.#prTarget(run);
    if (target === null || nowMs - target.deliveredMs > maxAge) return null;
    return target;
  }

  #pollReverts(run: Run, nowMs: number): void {
    for (const repo of repoReverts(run)) this.#pollRevert(run, repo, nowMs);
  }

  #pollRevert(run: Run, alias: string | undefined, nowMs: number): void {
    const cr = alias === undefined ? undefined : run.change_requests?.find((entry) => entry.repo === alias);
    const revert = alias === undefined ? run.revert : cr?.revert;
    const live = run.machine_id === null ? undefined : this.#port.live(run.machine_id);
    if (revert?.pr_url === undefined || isClosedPr(revert.pr_state) || revert.state === "merged" || live?.conn == null || !live.capabilities.includes(REVERT)) return;
    if (nowMs - Date.parse(revert.requested_at) > PR_POLL_DAYS * DAY_MS) return;
    const target = this.#prTarget(run);
    const key = `${run.id}\nrevert${alias === undefined ? "" : `\n${alias}`}`;
    const asked = this.#prAsked.get(key);
    if (target === null || (asked !== undefined && nowMs - asked < PR_ASK_GAP_MS && nowMs >= asked)) return;
    this.#prAsked.set(key, nowMs);
    live.conn.send({ type: "command", command_id: randomUUID(), command: { type: "pr.status", run_id: run.id, repo: cr?.project ?? target.repo, branch: revert.branch } });
  }

  // Asks the runner of each delivered run with an open PR for its state, and of a waiting run as in
  // asksForgeAgain. Without a result nothing happens: no event and no failure is recorded; the next poll asks again.
  pollPrs(nowMs: number, machineId?: string): void {
    const runs = this.#port.store.listRuns();
    const delivered = byChangeRequest(runs);
    for (const run of runs) {
      if (run.machine_id === null || (machineId !== undefined && run.machine_id !== machineId)) continue;
      this.#pollReverts(run, nowMs);
      const target = this.#prEligible(run, nowMs);
      const conn = this.#port.live(run.machine_id)?.conn;
      if (target === null || conn == null) continue;
      const asks =
        run.workspace === undefined
          ? [{ key: run.id, repo: target.repo, notFoundSince: run.pr_not_found_since }]
          : openChangeRequests(run).map((cr) => ({ key: `${run.id}\n${cr.project}`, repo: cr.project, notFoundSince: cr.not_found_since }));
      for (const ask of asks) {
        const asked = this.#prAsked.get(ask.key);
        if (asked !== undefined && nowMs - asked < prAskGap(ask.notFoundSince, asked) && nowMs >= asked) continue;
        this.#prAsked.set(ask.key, nowMs);
        this.#prOpen.add(ask.key);
        const facts = run.state === "delivered" && (run.workspace !== undefined || run.pr_url === undefined || this.#watcher(delivered.get(run.pr_url) ?? []) === run.id);
        if (facts) this.#prStateOnly.delete(run.id);
        else this.#prStateOnly.add(run.id);
        conn.send({
          type: "command",
          command_id: randomUUID(),
          command: { type: "pr.status", run_id: run.id, repo: ask.repo, branch: target.branch, ...(facts ? { facts: true } : {}) },
        });
      }
    }
  }

  runnerPrStatus(machineId: string, report: PrStatusReport): void {
    const run = this.#port.store.getRun(report.run_id);
    if (run === undefined || run.machine_id !== machineId) {
      serverLog("warn", `ignored the ${changeRequestWords(run?.forge).short} state of run ${report.run_id} from machine ${machineId}: the run does not belong to it`, report.run_id);
      return;
    }
    // A revert has its own branch and is not delivered again.
    if (report.branch === undefined) {
      const key = run.workspace === undefined ? run.id : `${run.id}\n${report.repo}`;
      this.#prOpen.delete(key);
      if (this.#prOutdated.delete(key)) return;
    }
    if (run.kind !== "ticket" || (run.state !== "delivered" && !asksForgeAgain(run)) || this.#port.revertStatus(run, report)) return;
    if (run.workspace !== undefined) {
      this.#changeRequestStatus(run, machineId, report);
      return;
    }
    this.#prStatus(run, machineId, report);
  }

  // Workspace runs: the answer updates the entry of change_requests whose project the runner echoes.
  #changeRequestStatus(run: Run, machineId: string, report: PrStatusReport): void {
    const words = changeRequestWords(run.forge);
    const index = report.repo === undefined ? -1 : (run.change_requests ?? []).findIndex((cr) => cr.project === report.repo);
    const entry = run.change_requests?.[index];
    if (entry === undefined) {
      serverLog("warn", `ignored the ${words.short} state of workspace run ${run.id} from machine ${machineId}: ${report.repo === undefined ? "the answer names no project" : `the run has no ${words.long} in ${report.repo}`}`, run.id);
      return;
    }
    const now = new Date().toISOString();
    let next: RunChangeRequest;
    if (report.not_found === true || (report.error !== undefined && PR_NOT_FOUND_ERROR.test(report.error))) {
      if (entry.not_found_since === undefined) {
        serverLog("warn", `no ${words.long} of ${entry.project} has the branch of run ${run.id} (machine ${machineId}); asking less often until one is found`, run.id);
      }
      next = { ...entry, checked_at: now, not_found_since: entry.not_found_since ?? now };
    } else if (report.error !== undefined) {
      serverLog("warn", `machine ${machineId} could not read the ${words.short} of run ${run.id} in ${entry.project}: ${report.error}`, run.id);
      return;
    } else {
      next = { ...entry, checked_at: now };
      delete next.not_found_since;
      if (report.state !== undefined) next.state = report.state;
      takeChecks(next, "checks", report);
      delete next.on_base;
      delete next.other_base;
      if (report.on_base !== undefined) next.on_base = report.on_base;
      if (report.other_base !== undefined) next.other_base = report.other_base;
      delete next.facts;
      delete next.look;
      if (run.state === "delivered") {
        const { facts, look } = watched(entry.look, report);
        if (facts !== undefined) next.facts = facts;
        if (look !== undefined) next.look = look;
      }
    }
    const change_requests = (run.change_requests ?? []).map((cr, i) => (i === index ? next : cr));
    const updated: Run = { ...run, change_requests };
    this.#port.store.updateRun(updated);
    this.#port.broadcastRun(updated);
    this.#notifyLook(updated, entry.look, next.look, entry.repo);
  }

  // Once when the mark appears; the reasons of before are stored with the run, so a restart sends nothing again.
  #notifyLook(run: Run, before: LookReason[] | undefined, look: LookReason[] | undefined, repo?: string): void {
    if (!this.#port.noticeOn() || before !== undefined || look === undefined) return;
    this.#port.notify(run, `${repo === undefined ? "" : `Repo ${repo}: `}${lookText(look, run.forge)}`);
  }

  // The run that watches a change request: the newest delivered one whose machine is online, else the newest. A follow-up
  // run delivers to the change request of the run before it, which then needs no mark, no notice and no second read.
  // runs: the delivered runs on that change request, newest first.
  #watcher(runs: readonly Run[]): string | undefined {
    return (runs.find((run) => run.machine_id !== null && this.#port.live(run.machine_id)?.conn != null) ?? runs[0])?.id;
  }

  #prStatus(run: Run, machineId: string, report: PrStatusReport): void {
    const now = new Date().toISOString();
    // A runner without `not_found` sends only the error text.
    if (report.not_found === true || (report.error !== undefined && PR_NOT_FOUND_ERROR.test(report.error))) {
      if (run.pr_not_found_since === undefined) {
        serverLog("warn", `no ${changeRequestWords(run.forge).long} has the branch of run ${run.id} (machine ${machineId}); asking less often until one is found`, run.id);
      }
      const next: Run = { ...run, pr_checked_at: now, pr_not_found_since: run.pr_not_found_since ?? now };
      this.#port.store.updateRun(next);
      this.#port.broadcastRun(next);
      return;
    }
    if (report.error !== undefined) {
      serverLog("warn", `machine ${machineId} could not read the ${changeRequestWords(run.forge).short} of run ${run.id}: ${report.error}`, run.id);
      return;
    }
    const next: Run = { ...run, pr_checked_at: now };
    delete next.pr_not_found_since;
    if (report.state !== undefined) next.pr_state = report.state;
    takeChecks(next, "pr_checks", report);
    const onSame = run.state === "delivered" && run.pr_url !== undefined ? this.#port.store.deliveredOn(run.pr_url) : [];
    const others = onSame.filter((r) => r.id !== run.id);
    // An answer to a question without the facts says nothing about them, also when this run watches by now.
    const reads = run.state === "delivered" && (others.length === 0 || (this.#watcher(onSame) === run.id && !this.#prStateOnly.has(run.id)));
    // The reasons go with the watch, so a problem that lasts is not announced again.
    const before = run.pr_look ?? (reads ? others.find((r) => r.pr_look !== undefined)?.pr_look : undefined);
    // A run that does not watch keeps its mark until the one that does has read the change request.
    if (reads || run.state !== "delivered" || report.state !== "open") {
      delete next.pr_facts;
      delete next.pr_look;
    }
    if (reads) {
      // Between runs that share the change request, an answer without facts (an older runner, or a late answer) ends no reason.
      const { look } = watched(before, others.length > 0 && report.facts === undefined ? { ...report, facts: {} } : report);
      const facts = report.state === "open" ? report.facts : undefined;
      if (facts !== undefined) next.pr_facts = facts;
      if (look !== undefined) next.pr_look = look;
      for (const { pr_facts, pr_look, ...rest } of others) {
        if (pr_facts === undefined && pr_look === undefined) continue;
        this.#port.store.updateRun(rest);
        this.#port.broadcastRun(rest);
      }
    }
    const shown = run.state === "delivered" ? next : projectRun(next, this.#port.facts(run.id));
    this.#port.store.updateRun(shown);
    this.#port.broadcastRun(shown);
    this.#notifyLook(shown, before, shown.pr_look);
  }
}
