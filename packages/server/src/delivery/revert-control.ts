import { SHUTTING_DOWN, revertCanRepeat, revertText, revertsEarlier, type AutoDeliveryActor, type Command, type Event, type EventEnvelope, type RevertPreview, type Run, type RunRevert, type RunnerFrame } from "@brt/protocol";
import type { AutomaticInputs } from "./automatic.ts";
import type { Ahead, MergeTurn } from "./merge-queue.ts";
import type { Facts } from "../runs/facts.ts";
import { BY_HAND, repoReverts, revertCommand, revertFacts, revertHold, revertKey, revertMaker, revertPlan, revertStep, revertView, runRevert, type MachineNow, type RevertFacts, type RevertInputs, type RevertPlan } from "./revert.ts";
import type { AutoDeliveryWho, Store } from "../store/store.ts";

type CommandResult = Extract<RunnerFrame, { type: "command.result" }>;
type PrStatusReport = Extract<RunnerFrame, { type: "pr.status" }>;

export const REVERT_NEEDS_LOGIN = "a revert needs the login: with BRT_AUTH=off nobody can ask for one";

// What the reverts need of the orchestrator.
export interface RevertPort {
  readonly store: Store;
  readonly loginRequired: boolean;
  readonly gapMs: number;
  facts(run: Run): Facts;
  // repos: the repos of a workspace run whose settings count.
  automatic(run: Run, repos?: readonly string[]): AutomaticInputs;
  machine(id: string): MachineNow | undefined;
  ahead(mine: Pick<MergeTurn, "run_id" | "revert" | "holds" | "started" | "since">, nowMs: number): Ahead;
  heardMs(machineId: string): number;
  // Stores the events and what `next` makes of the run in one transaction, then tells the browsers. updated_at stays.
  record(run: Run, events: readonly Event[], next: () => Run): Run;
  // Does nothing when the machine is offline.
  send(machineId: string, command: Command, id: string): void;
  onCommit(act: () => void): void;
  notify(run: Run, reason: string): void;
  run(id: string): Run | undefined;
  log(runId: string, message: string): void;
}

export class RevertRefusal extends Error {}

const answeredKey = (run: Run, repo: string | undefined): string => `${run.id}\n${repo ?? ""}`;

// In every method `run` is the stored run and `repo` one repo of a workspace run (undefined: a run on one repo).
// revertView makes of them the run that the functions of revert.ts read.
export class RevertControl {
  readonly #port: RevertPort;
  // Run id and repo: when this process learned of the revert commit. After a restart the wait before the next merge command
  // starts again, so it is never shorter than asked.
  readonly #answered = new Map<string, number>();

  constructor(port: RevertPort) {
    this.#port = port;
  }

  // What a request would do now. Reads only.
  preview(run: Run, repo?: string): RevertPreview {
    const view = revertView(run, repo);
    if ("problem" in view) return { allowed: false, reason: view.problem };
    const checked = this.#check(view);
    const plan = revertPlan(view, this.#port.facts(run));
    const known = "problem" in plan ? {} : plan;
    if ("problem" in checked) return { allowed: false, reason: checked.problem, ...known };
    return { allowed: true, ...known, ...(checked.held === undefined ? {} : { person_merges: checked.held }) };
  }

  // Only a logged-in person: `who` is made from the login cookie of the request alone (request-login.ts).
  request(run: Run, who: AutoDeliveryWho, actor: AutoDeliveryActor, repo?: string): Run {
    this.#port.store.requirePerson(who.person);
    const view = revertView(run, repo);
    if ("problem" in view) throw new RevertRefusal(view.problem);
    const checked = this.#check(view);
    if ("problem" in checked) throw new RevertRefusal(checked.problem);
    const attempt = (view.revert?.attempt ?? 0) + 1;
    const event: Extract<Event, { type: "revert.requested" }> = {
      type: "revert.requested",
      command_id: `${run.id}:revert:${revertKey(view)}${attempt}`,
      attempt,
      actor,
      project: checked.project,
      merge_commit: checked.plan.merge_commit,
      delivered_commit: checked.plan.delivered_commit,
      branch: checked.plan.branch,
      title: checked.plan.title,
      settings_line: checked.settings_line,
      ...(checked.held === undefined ? {} : { held: checked.held }),
      ...(repo === undefined ? {} : { repo }),
    };
    this.#answered.delete(answeredKey(run, repo));
    const next = this.#record(run, repo, [event]);
    this.#port.onCommit(() => this.#port.send(run.machine_id as string, revertCommand(view, event), event.command_id));
    return next;
  }

  // run: the view, here and in #inputs.
  #check(run: Run): { project: Extract<Event, { type: "revert.requested" }>["project"]; plan: RevertPlan; settings_line: number; held?: string } | { problem: string } {
    if (!this.#port.loginRequired) return { problem: REVERT_NEEDS_LOGIN };
    const facts = this.#port.facts(run);
    const plan = revertPlan(run, facts);
    if ("problem" in plan) return plan;
    if (!revertCanRepeat(run.revert)) {
      const url = run.revert?.pr_url;
      return { problem: `a revert of ${run.workspace === undefined ? "this run" : `the repo ${run.repo}`} was asked for already${url === undefined ? "" : `: ${url}`}` };
    }
    const inputs = this.#inputs(run);
    const maker = revertMaker(run, facts, inputs);
    if ("problem" in maker) return { problem: `${maker.problem}: ${maker.advice ?? BY_HAND}` };
    const held = revertHold(run, facts, inputs.automatic, inputs.automatic?.result_only === true);
    return { project: maker.project, plan, settings_line: inputs.automatic?.settings_line ?? 0, ...(held === null ? {} : { held }) };
  }

  #inputs(run: Run): RevertInputs {
    let automatic: AutomaticInputs | undefined;
    try {
      automatic = this.#port.automatic(run, run.workspace === undefined ? undefined : [run.repo]);
    } catch {
      automatic = undefined;
    }
    return { automatic, machine: run.machine_id === null ? undefined : this.#port.machine(run.machine_id), last_binding: this.#port.store.lastRepoBinding(run.repo) };
  }

  #facts(run: Run, repo: string | undefined): RevertFacts | undefined {
    return repoReverts(run).includes(repo) ? revertFacts(this.#port.store.eventsAfter(run.id, 0).map((stored) => stored.envelope), repo) : undefined;
  }

  // Stores the events, projects the revert again, and tells a person when the revert ended or needs them.
  #record(run: Run, repo: string | undefined, events: readonly Event[], change: (revert: RunRevert | undefined) => RunRevert | undefined = (revert) => revert): Run {
    const revertOf = (from: Run): RunRevert | undefined => (repo === undefined ? from.revert : from.change_requests?.find((cr) => cr.repo === repo)?.revert);
    const withRevert = (revert: RunRevert | undefined): Run => {
      if (revert === undefined) return run;
      return repo === undefined ? { ...run, revert } : { ...run, change_requests: (run.change_requests ?? []).map((cr) => (cr.repo === repo ? { ...cr, revert } : cr)) };
    };
    const before = revertOf(run);
    const next = this.#port.record(run, events, () => {
      const facts = revertFacts(this.#port.store.eventsAfter(run.id, 0).map((stored) => stored.envelope), repo);
      const changed = withRevert(change(before));
      const view = revertView(changed, repo);
      return facts === undefined || "problem" in view ? changed : withRevert(runRevert(view, facts));
    });
    const now = revertOf(next);
    if (now === undefined || (now.state === before?.state && now.attempt === before.attempt)) return next;
    // A merge by a person is told only to correct an earlier "not known".
    const merged = now.state === "merged" && (now.merged_by === "brt" || before?.state === "unknown");
    if (merged || now.state === "failed" || now.state === "open" || now.state === "unknown") {
      const { title, text } = revertText(now, run.forge, revertsEarlier(next, repo));
      this.#port.onCommit(() => this.#port.notify(next, `${repo === undefined ? "" : `Repo ${repo}: `}${title}. ${text}`));
    }
    return next;
  }

  // The event is stored already. true: it is about a revert and changes nothing else of the run.
  taken(run: Run, envelope: EventEnvelope): boolean {
    const { event } = envelope;
    if (event.type !== "revert.finished" && !(event.type === "merge.finished" && event.kind === "revert")) return false;
    const reverts = repoReverts(run);
    const repo = run.workspace === undefined ? undefined : reverts.find((alias) => this.#asked(run, alias, event.command_id));
    // Without a revert, a merge answer with this kind can be a wrong answer about the delivery.
    if (!reverts.includes(repo)) return event.type === "revert.finished";
    const key = answeredKey(run, repo);
    if (event.type === "revert.finished" && !this.#answered.has(key)) this.#answered.set(key, Date.now());
    const next = this.#record(run, repo, []);
    this.#step(next, repo, Date.now(), false);
    return true;
  }

  // Whether the server sent the command for the revert of this repo.
  #asked(run: Run, repo: string | undefined, commandId: string | undefined): boolean {
    const revert = commandId === undefined ? undefined : this.#facts(run, repo);
    return revert !== undefined && (commandId === revert.request.command_id || commandId === revert.merge?.request.command_id);
  }

  // true: the result of a command for a revert. An ok says only that the runner took it.
  result(run: Run | undefined, result: CommandResult): boolean {
    const repo = run === undefined ? undefined : repoReverts(run).find((alias) => this.#asked(run, alias, result.command_id));
    const revert = run === undefined ? undefined : this.#facts(run, repo);
    if (run === undefined || revert === undefined) return false;
    const make = result.command_id === revert.request.command_id;
    if (!make && result.command_id !== revert.merge?.request.command_id) return false;
    if (result.ok) return true;
    if (result.code === SHUTTING_DOWN) {
      this.#port.log(run.id, `the machine ${run.machine_id} is shutting down its runner; the command for the revert is sent again when the machine reconnects`);
      return true;
    }
    if (revert.held !== undefined || (make ? revert.answer : revert.merge?.answer) !== undefined) return true;
    this.#record(run, repo, [{ type: "revert.held", command_id: revert.request.command_id, reason: `the runner did not take the command: ${result.error ?? "no reason given"}` }]);
    return true;
  }

  // For each revert of the run at most one command, or the end of its automatic merge. repeat: the machine of the run has
  // just connected.
  step(run: Run, nowMs: number, repeat: boolean): void {
    for (const repo of repoReverts(run)) this.#step(this.#port.run(run.id) ?? run, repo, nowMs, repeat);
  }

  #step(run: Run, repo: string | undefined, nowMs: number, repeat: boolean): void {
    const view = revertView(run, repo);
    if ("problem" in view || (view.revert?.state !== "making" && view.revert?.state !== "waiting")) return;
    const revert = this.#facts(run, repo);
    if (revert === undefined || run.machine_id === null) return;
    const key = answeredKey(run, repo);
    if (revert.answer !== undefined && !this.#answered.has(key)) this.#answered.set(key, nowMs);
    const clock = { now_ms: nowMs, gap_ms: this.#port.gapMs, answered_ms: this.#answered.get(key) ?? nowMs, silent_since_ms: this.#port.heardMs(run.machine_id) };
    const ahead = this.#port.ahead({ run_id: run.id, revert: true, holds: false, started: revert.merge !== undefined, since: revert.requested_at }, nowMs);
    const step = revertStep(view, this.#port.facts(run), revert, this.#inputs(view), clock, repeat, ahead);
    if (step.kind === "queue" && revert.queued?.behind !== step.behind) this.#record(run, repo, [{ type: "merge.queued", kind: "revert", behind: step.behind, ...(repo === undefined ? {} : { repo }) }]);
    if (step.kind === "hold") this.#record(run, repo, [{ type: "revert.held", command_id: revert.request.command_id, reason: step.reason }]);
    if (step.kind === "make") this.#port.send(run.machine_id, revertCommand(view, revert.request), revert.request.command_id);
    if (step.kind === "merge") {
      const { request } = step;
      if (!step.repeated) this.#record(run, repo, [request]);
      const machineId = run.machine_id;
      this.#port.onCommit(() => this.#port.send(machineId, { type: "change_request.merge", run_id: run.id, command_id: request.command_id, kind: "revert", repos: request.repos, ...(step.result_only ? { result_only: true as const } : {}) }, request.command_id));
    }
  }

  // true: the answer is about the change request of the revert, not about the one of the delivery.
  prStatus(run: Run, report: PrStatusReport): boolean {
    const cr = run.change_requests?.find((entry) => entry.revert?.branch === report.branch && entry.project === report.repo);
    const revert = run.workspace === undefined ? run.revert : cr?.revert;
    if (revert === undefined || report.branch !== revert.branch) return false;
    // A merge cannot be undone on the forge: another word was read before it.
    if (revert.pr_state === "merged" && report.state !== "merged") return true;
    if (report.error !== undefined || report.not_found === true || report.state === undefined) return true;
    const { state, checks, checks_unknown } = report;
    const next = { ...revert, pr_state: state, pr_checked_at: new Date().toISOString() };
    if (checks !== undefined) {
      next.pr_checks = checks;
      delete next.pr_checks_unknown;
    } else if (checks_unknown !== undefined) {
      delete next.pr_checks;
      next.pr_checks_unknown = checks_unknown;
    }
    this.#record(run, cr?.repo, [], () => next);
    return true;
  }
}
