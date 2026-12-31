import {
  DECISION_CHECKS,
  DECISION_VERSION,
  FINAL_RUN_STATES,
  isAutomaticDecision,
  isVerifyOnly,
  MERGE_CODES,
  originMayWrite,
  recordedAutomatic,
  type DeliveryDecision,
  type EventEnvelope,
  type Run,
  type RunMerge,
  type RunState,
} from "@brt/protocol";
import { z } from "zod";
import { outcomeOf, runMerge } from "./automatic.ts";
import type { OffLine, StoredRun, StoredRuns } from "./delivery-numbers-db.ts";
import { emptyFacts, foldFacts, type BaseMergeFacts, type Facts, type MergeFacts } from "../runs/facts.ts";
import { stopEntry } from "../runs/earlier-delivery.ts";
import { readNotOpen, type NotOpen } from "../runs/not-open.ts";
import { revertFacts, runRevert } from "./revert.ts";
import { stoppedByUser } from "../runs/run-state.ts";

// The numbers of a trial of automatic delivery, counted from stored events. Pure: no clock, no file.

// to is not included.
export type Period = { from: string; to: string };

// Loose, so that a decision of a newer server is still counted: any check id, any reason.
const StoredDecision = z.object({
  mode: z.enum(["auto", "person"]),
  shadow: z.boolean(),
  version: z.number(),
  checks: z.array(z.object({ id: z.string(), ok: z.boolean(), reasons: z.array(z.object({ code: z.string().optional(), kind: z.string().optional() })).default([]), reasons_left_out: z.number().optional() })),
  tree: z.string().optional(),
  settings_line: z.number().optional(),
  error: z.string().optional(),
});
type StoredDecision = z.infer<typeof StoredDecision>;

// about: the change the action was about. newer: work or a change that came after the decision.
export type Action = { kind: "approve" | "approve_override" | "request_changes" | "discard" | "stop" | "more_work" | "accept_decision" | "other"; about: "decided" | "newer" | "not_known"; at: string; word?: string };

// What somebody did to an open change request on the forge, by the code of the answer. The file does not say who.
export const CHANGED = ["draft", "base_branch_differs", "head_moved", "branch_deleted"] as const;
export type Changed = (typeof CHANGED)[number];

// The change request was not open any more, or was changed, when the server wanted to merge it or to deliver to it again,
// or the answer has a code that this version does not know. at: when the server learned it.
export type ForgeEnd = {
  read: NotOpen;
  at: string;
  other_commit: boolean;
  other_branch: boolean;
  // unknown: a word of the forge that this version does not know.
  word: string | undefined;
  code: string | undefined;
  changed: Changed | undefined;
  // Merged at the commit delivered before a person sent the run on: not the decided change.
  before_new_work: boolean;
  // unknown: what the server read later, stored only on the run.
  later: string | undefined;
  // How many actions of a person are stored before it.
  after: number;
};

// The first thing a person did after a decision, or why there is none. closed_on_forge, merged_on_forge: somebody did it on
// the forge, and no event says who.
export const CHOICES = ["approve", "approve_override", "request_changes", "discard", "stop", "more_work", "accept_decision", "other_change", "closed_on_forge", "merged_on_forge", "switched_off", "server_off", "nothing_yet", "decided_again", "by_server", "run_failed", "not_known"] as const;
export type Choice = (typeof CHOICES)[number];
export const NOT_APPROVED: ReadonlySet<Choice> = new Set<Choice>(["request_changes", "discard", "stop", "more_work", "other_change", "closed_on_forge"]);

// automatic_own: the server stored it as automatic, and a check that this version knows is not in it.
export type Result = "automatic" | "automatic_own" | "person" | "not_known";

export type DecisionRow = {
  run: StoredRun;
  // Counts from 1 within the run.
  number: number;
  of: number;
  at: string;
  shadow: boolean | undefined;
  version: number | undefined;
  result: Result;
  error: boolean;
  failed: string[];
  // Checks this version knows that the stored decision does not have.
  not_known: string[];
  // The one check that stopped the run alone; undefined: none, several, or not known.
  alone: string | undefined;
  warnings: string[];
  // The one kind of warning that stopped the run alone.
  warning_alone: string | undefined;
  warnings_left_out: boolean;
  // A change request of the run was closed, merged or changed on the forge before this decision.
  acted_on_forge: boolean;
  delivery_started: boolean;
  actions: Action[];
  forge: ForgeEnd | undefined;
  // What ended automatic delivery for the run while the server delivered or merged it, from the settings log.
  switched_off: OffLine[];
  choice: Choice;
  // The requests of a person to take this delivery back. They change neither the result nor the choice.
  reverts: RevertRow[];
};

export const REVERT_RESULTS = ["merged_brt", "merged_forge", "merged_not_known", "waiting", "open", "closed", "making", "failed", "unknown", "other", "unread"] as const;
export type RevertResult = (typeof REVERT_RESULTS)[number];

export type RevertRow = {
  run: StoredRun;
  // Counts from 1 within the run: a revert that failed can be asked for again.
  number: number;
  of: number;
  at: string;
  // The number of the last decision before the request. 0: none is stored.
  decision: number;
  result: RevertResult;
  // other: the word that this version does not know.
  word: string | undefined;
  code: string | undefined;
  failed_step: string | undefined;
  // Why the server ended the automatic merge by its own rules.
  held: string | undefined;
  // The last word of the forge about the change request that the server stored, and when it got it.
  forge: { said: string; at: string | undefined } | undefined;
  // From the merge of the delivery. The merge of the revert has a time only when brt made it, from the clock of the runner.
  // seen: when the server last read on the forge that it is merged, which is later than the merge.
  until_request_ms: number | undefined;
  until_merge_ms: number | undefined;
  until_seen_ms: number | undefined;
  // Not made, and the runner gave no answer: the branch on which a revert may exist.
  may_exist: string | undefined;
};

export type MergeRow = { run: StoredRun; merge: RunMerge; waited_ms: number | undefined };

// result: the first decision after the base merge and before new work of a person. undefined: none.
export type BaseMergeRow = { run: StoredRun; state: "merged" | "failed" | "no_answer"; code: string | undefined; result: Result | undefined };

export type RunRow = { run: StoredRun; state: string; decisions: number };

export type Numbers = {
  repo: string;
  period: Period;
  newest_event: string | undefined;
  runs: RunRow[];
  decisions: DecisionRow[];
  merges: MergeRow[];
  base_merges: BaseMergeRow[];
  reverts: RevertRow[];
  unknown_types: Map<string, number>;
  left_out: {
    // By kind: "prompt", "terminal", "verify" (verify-only ticket runs), or a kind this version does not know.
    kinds: Map<string, number>;
    workspace_runs: number;
    workspace_runs_decided: number;
    workspace_runs_reverted: number;
    unreadable: number;
    // Runs created before the period with a decision inside it.
    decided_from_before: number;
    // Runs created before the period with a request for a revert inside it.
    reverted_from_before: number;
  };
  // Runs with a decision, an action of a person or a merge after the end of the period.
  after_end: number;
};

type ForgeAnswer = Parameters<typeof readNotOpen>[0] & { code?: string | undefined };

type RunEvents = {
  // way_ended: when the run left the states of a delivery on its way, or was decided again.
  decisions: { at: string; stored: StoredDecision | undefined; delivery_started: boolean; actions: Action[]; way_ended: string | undefined; not_open: { entry: ForgeAnswer; at: () => string; before_new_work?: boolean; after: number } | undefined }[];
  merges: MergeFacts[];
  base_merges: { fact: BaseMergeFacts; result: Result | undefined }[];
 state: string | undefined;
  last_at: string | undefined;
};

// The states between an automatic decision and the end of its merge; running: the checks after a base merge.
const ENDS: ReadonlySet<string> = new Set(["discard", "stop"]);
const ON_ITS_WAY: ReadonlySet<string> = new Set(["running", "delivering", "merging"]);
const EVALUATIONS: ReadonlySet<string> = new Set(["approve", "request_changes", "discard"]);

function readEvents(envelopes: readonly EventEnvelope[]): RunEvents {
  const out: RunEvents = { decisions: [], merges: [], base_merges: [], state: undefined, last_at: undefined };
  const facts = emptyFacts();
  let newWork = false;
  let requested = false;
  // The base merge without other work of a person since it was asked for: a late answer changes nothing about that work.
  let asked: RunEvents["base_merges"][number] | undefined;
  // The finished base merge whose new decision has not come yet.
  let rechecked: RunEvents["base_merges"][number] | undefined;
  for (const envelope of envelopes) {
    if (!originMayWrite(envelope)) continue;
    foldFacts(facts, envelope);
    // Kept by reference: the facts go on changing the last one, and a later merge takes its place.
    if (facts.merge !== undefined && out.merges.at(-1) !== facts.merge) out.merges.push(facts.merge);
    const { event } = envelope;
    const current = out.decisions.at(-1);
    const act = (kind: Action["kind"], about: Action["about"] = newWork ? "newer" : "decided", word?: string): void => {
      if (current === undefined) return;
      current.actions.push({ kind, about, at: envelope.ts, ...(word === undefined ? {} : { word }) });
      out.last_at = envelope.ts;
    };
    // A discard also stops the run, and a stop is stored again as the reason of the end: one action of the person.
    const stopped = (): void => {
      if (!ENDS.has(current?.actions.at(-1)?.kind ?? "")) act("stop");
    };
    // The runner stopped a base merge or a second delivery. The answer has the clock of the runner; the end of the way, which
    // the server stores with it, has its own.
    const stoppedOnForge = (before_new_work: boolean): void => {
      const stop = facts.delivery_stop;
      if (current === undefined || stop === undefined) return;
      current.not_open = { entry: { ...stopEntry(stop), code: stop.answer.code }, at: () => current.way_ended ?? envelope.ts, before_new_work, after: current.actions.length };
    };
    switch (event.type) {
      case "delivery.decided":
        if (current !== undefined) current.way_ended ??= envelope.ts;
        out.decisions.push({ at: envelope.ts, stored: StoredDecision.safeParse(event).data, delivery_started: false, actions: [], way_ended: undefined, not_open: undefined });
        if (rechecked !== undefined) rechecked.result = resultOf(out.decisions.at(-1)?.stored);
        rechecked = undefined;
        out.last_at = envelope.ts;
        newWork = false;
        break;
      case "stage.started":
        if (event.stage === "deliver" && event.automatic === true && current !== undefined) current.delivery_started = true;
        // Without a request for changes before it, only a message or a higher cost limit starts it.
        if (event.stage === "implement" && !requested) act("more_work");
        if (event.stage === "implement") {
          requested = false;
          asked = undefined;
          rechecked = undefined;
        }
        if (event.stage === "implement" || event.stage === "fix" || event.stage === "gates") newWork = true;
        break;
      case "decision.answered":
        // A change is a request for changes: all changes of one request start one round.
        if (event.answer === "accept") act("accept_decision");
        else if (!requested) {
          requested = true;
          act("request_changes");
        }
        break;
      case "evaluation.recorded": {
        const word: string = event.decision;
        requested = word === "request_changes";
        if (!EVALUATIONS.has(word)) act("other", "not_known", word);
        else if (event.decision === "approve") {
          const tree = current?.stored?.tree;
          act(event.override ? "approve_override" : "approve", tree === undefined || event.tree === undefined ? "not_known" : tree === event.tree ? "decided" : "newer");
        } else act(event.decision as "request_changes" | "discard");
        break;
      }
      case "run.stop_requested":
        if (event.taken_back !== true) stopped();
        break;
      case "run.state_changed":
        if (current !== undefined && !ON_ITS_WAY.has(event.state)) current.way_ended ??= envelope.ts;
        // A stop that reached no runner is stored only like this.
        if (event.state === "discarded" && stoppedByUser(event.reason)) stopped();
        break;
      case "merge.finished": {
        const { merge } = facts;
        if (current === undefined || merge === undefined || merge.answer !== event) break;
        // The way of the decision had ended: a late answer says only what became of the merge.
        if (merge.late_at !== undefined) break;
        const outcome = outcomeOf(merge);
        const [entry] = merge.answer.repos;
        if (entry !== undefined && outcome?.state === "refused" && (outcome.code === "not_open" || CHANGED.some((word) => word === outcome.code) || (outcome.code !== undefined && !Object.hasOwn(MERGE_CODES, outcome.code)))) current.not_open = { entry, at: () => merge.ended_at ?? merge.since, after: current.actions.length };
        break;
      }
      case "base_merge.requested": {
        const fact = facts.base_merges.at(-1);
        if (fact !== undefined) out.base_merges.push((asked = { fact, result: undefined }));
        break;
      }
      case "base.merged": {
        if (event.ok && asked?.fact.answer === event) rechecked = asked;
        if (event.stopped !== undefined && facts.base_merge?.answer === event) stoppedOnForge(false);
        break;
      }
      case "delivery.finished":
        if (event.stopped === undefined || facts.stage?.open !== true || !facts.stage.automatic) break;
        if (facts.stage_earlier !== undefined) stoppedOnForge(facts.base_merge === undefined);
        // A first delivery that came again: its commit never reached a change request that the server knows.
        else if (current !== undefined) current.not_open = { entry: { ...stopEntry({ commit_sha: "", answer: event.stopped }), code: event.stopped.code }, at: () => current.way_ended ?? envelope.ts, after: current.actions.length };
        break;
      default:
        break;
    }
  }
  out.state = facts.state;
  return out;
}

function forgeEnd(decision: RunEvents["decisions"][number], pr_state: string | undefined): ForgeEnd | undefined {
  if (decision.not_open === undefined) return undefined;
  const { entry, at, before_new_work = false, after } = decision.not_open;
  const code = entry.code === "not_open" ? undefined : entry.code;
  const read: NotOpen = code === undefined ? readNotOpen(entry) : { kind: "unknown" };
  // After an approval the word on the run is about the change request of the new delivery.
  const later = read.kind === "unknown" && !decision.actions.some(({ kind }) => kind === "approve" || kind === "approve_override") ? pr_state : undefined;
  return {
    read,
    // The time of the answer is the clock of the runner; the end of the wait is stored with it, by the server.
    at: at(),
    other_commit: entry.head_sha_now !== undefined && entry.head_sha_now !== entry.commit_sha,
    other_branch: entry.other_base !== undefined,
    word: read.kind === "unknown" ? entry.change_request : undefined,
    code,
    changed: CHANGED.find((word) => word === code),
    before_new_work: before_new_work && read.kind === "delivered",
    later,
    after,
  };
}

function forgeChoice({ read, changed, before_new_work, later }: ForgeEnd): Choice {
  if (changed !== undefined) return "other_change";
  if (read.kind === "closed" || (read.kind === "unknown" && later === "closed")) return "closed_on_forge";
  if (read.kind === "unknown" || read.by !== "forge") return "not_known";
  return read.kind === "delivered" && !before_new_work ? "merged_on_forge" : "other_change";
}

function choiceOf(decision: RunEvents["decisions"][number], last: boolean, state: string, off: readonly OffLine[], forge: ForgeEnd | undefined): Choice {
  // An accept sends nothing back and approves nothing, so it does not hide what the person did next.
  const first = decision.actions.find((a) => a.kind !== "accept_decision");
  const [line] = off;
  const onForge = forge === undefined ? undefined : forgeChoice(forge);
  // What nobody knows does not hide what a person did after it.
  const forgeFirst = forge !== undefined && decision.actions.slice(0, forge.after).every((a) => a.kind === "accept_decision") && (onForge !== "not_known" || first === undefined);
  // A line of the log counts only until the end of the wait, so it is never after what happened on the forge.
  if (line !== undefined && (first === undefined || line.at <= first.at)) return line.by_server ? "server_off" : "switched_off";
  if (forgeFirst && onForge !== undefined) return onForge;
  if (first !== undefined) {
    if (first.kind === "other" || first.about === "not_known") return "not_known";
    return first.about === "newer" && (first.kind === "approve" || first.kind === "approve_override") ? "other_change" : first.kind;
  }
  if (decision.actions.length > 0) return "accept_decision";
  if (decision.delivery_started) return "by_server";
  if (!last) return "decided_again";
  if (state === "failed") return "run_failed";
  // Discarded or delivered, and no stored event says by whom: the choice stays open.
  return FINAL_RUN_STATES.has(state as RunState) ? "not_known" : "nothing_yet";
}

function resultOf(stored: StoredDecision | undefined): Result {
  if (stored === undefined) return "not_known";
  const decision = stored as unknown as DeliveryDecision;
  if (isAutomaticDecision(decision)) return "automatic";
  if (!recordedAutomatic(decision)) return "person";
  return stored.checks.every((check) => check.ok) ? "automatic_own" : "not_known";
}

// The order of the settings log counts for the start, as for the server. Its end has only the clock of the server.
function offLines(decision: RunEvents["decisions"][number], lines: readonly OffLine[]): OffLine[] {
  const { stored, at, way_ended } = decision;
  if (stored === undefined || stored.shadow || !AUTOMATIC.has(resultOf(stored))) return [];
  const on = lines.filter((line) => (stored.settings_line === undefined ? line.at >= at : line.seq > stored.settings_line) && (way_ended === undefined || line.at <= way_ended));
  // Switching a repo off removes its machines too: one action, two lines.
  return on.filter((line) => line.what !== "binding" || !on.some((other) => other.what === "enabled" && other.at === line.at));
}

function decisionRows(run: StoredRun, events: RunEvents, state: string, lines: readonly OffLine[], reverts: readonly RevertRow[]): DecisionRow[] {
  return events.decisions.map((decision, i) => {
    const { stored } = decision;
    const checks = stored?.checks ?? [];
    const failed = checks.filter((check) => !check.ok);
    const not_known = DECISION_CHECKS.filter((id) => !checks.some((check) => check.id === id));
    const alone = failed.length === 1 && not_known.length === 0 ? failed[0] : undefined;
    const open = failed.find((check) => check.id === "no_open_warnings");
    const warnings = [...new Set((open?.reasons ?? []).map((reason) => reason.kind ?? "no kind"))];
    const switched_off = offLines(decision, lines);
    const cut = open?.reasons_left_out !== undefined;
    const last = i === events.decisions.length - 1;
    const forge = forgeEnd(decision, last ? run.pr_state : undefined);
    return {
      run,
      number: i + 1,
      of: events.decisions.length,
      at: decision.at,
      shadow: stored?.shadow,
      version: stored?.version,
      result: resultOf(stored),
      error: stored?.error !== undefined,
      failed: failed.map((check) => check.id),
      not_known,
      alone: alone?.id,
      warnings,
      warning_alone: alone !== undefined && alone === open && !cut && warnings.length === 1 ? warnings[0] : undefined,
      warnings_left_out: cut,
      acted_on_forge: failed.some((check) => check.reasons.some((reason) => reason.code === "acted_on_forge")),
      delivery_started: decision.delivery_started,
      actions: decision.actions,
      forge,
      switched_off,
      choice: choiceOf(decision, last, state, switched_off, forge),
      reverts: reverts.filter((revert) => revert.decision === i + 1),
    };
  });
}

function mergeRow(run: StoredRun, merge: MergeFacts, merging: boolean, last: boolean): MergeRow {
  // Every wait for a merge belongs to an automatic delivery, whatever a person did after it.
  const stage: Facts["stage"] = { stage: "deliver", round: undefined, open: false, after_review: false, request_text: undefined, message: undefined, after_cost_limit: false, automatic: true };
  const read = runMerge({ state: merging ? "merging" : "running", pr_state: last ? run.pr_state : undefined } as Run, { ...emptyFacts(), merge, stage });
  if (read === undefined) throw new Error("no merge");
  const waited = read.at === undefined ? Number.NaN : Date.parse(read.at) - Date.parse(read.since);
  // A server clock that jumped back gives a negative time.
  return { run, merge: read, waited_ms: waited >= 0 && merge.late_at === undefined ? waited : undefined };
}

function revertResult(read: StoredRun["revert"]): Pick<RevertRow, "result" | "word"> {
  if (read === undefined) return { result: "unread", word: undefined };
  const { state, merged_by } = read;
  // As the run page says it (revertText): closed goes before every other word but merged.
  if (state !== "merged" && read.pr_state === "closed") return { result: "closed", word: undefined };
  if (state === "merged") {
    if (merged_by === "brt" || merged_by === "forge" || merged_by === "not_known") return { result: `merged_${merged_by}`, word: undefined };
    return { result: "other", word: `merged by ${merged_by ?? "no word"}` };
  }
  if (state === "waiting" || state === "open" || state === "making" || state === "failed" || state === "unknown") return { result: state, word: undefined };
  return { result: "other", word: state };
}

function revertRows(run: StoredRun, envelopes: readonly EventEnvelope[], delivered_at: string | undefined): RevertRow[] {
  const asked = envelopes.flatMap((envelope, i) => (envelope.event.type === "revert.requested" && originMayWrite(envelope) ? [i] : []));
  const since = (at: string | undefined): number | undefined => {
    const ms = at === undefined || delivered_at === undefined ? Number.NaN : Date.parse(at) - Date.parse(delivered_at);
    return ms >= 0 ? ms : undefined;
  };
  return asked.map((start, i) => {
    const facts = revertFacts(envelopes.slice(0, asked[i + 1]));
    if (facts === undefined) throw new Error("no revert");
    const { request, answer } = facts;
    // The run keeps only its last revert. An earlier one failed without a change request, so its events say everything.
    const read = asked[i + 1] !== undefined ? runRevert({} as Run, facts) : run.revert?.attempt === request.attempt ? run.revert : undefined;
    return {
      run,
      number: i + 1,
      of: asked.length,
      at: facts.requested_at,
      decision: envelopes.slice(0, start).filter((envelope) => envelope.event.type === "delivery.decided" && originMayWrite(envelope)).length,
      ...revertResult(read),
      code: read?.code,
      failed_step: read?.failed_step ?? (answer?.ok === false ? answer.failed_step : undefined),
      held: facts.held,
      forge: read?.pr_state === undefined ? undefined : { said: read.pr_state, at: read.pr_checked_at },
      until_request_ms: since(facts.requested_at),
      until_merge_ms: read?.state === "merged" ? since(read.merged_at) : undefined,
      until_seen_ms: read?.state === "merged" ? since(read.pr_checked_at) : undefined,
      may_exist: read?.state === "failed" && answer === undefined ? request.branch : undefined,
    };
  });
}

const inPeriod = (at: string, period: Period): boolean => Date.parse(at) >= Date.parse(period.from) && Date.parse(at) < Date.parse(period.to);
const add = (map: Map<string, number>, key: string, n = 1): void => void map.set(key, (map.get(key) ?? 0) + n);

export function countNumbers(stored: StoredRuns, repo: string, period: Period): Numbers {
  const numbers: Numbers = {
    repo,
    period,
    newest_event: stored.newest_event,
    runs: [],
    decisions: [],
    merges: [],
    base_merges: [],
    reverts: [],
    unknown_types: new Map(),
    left_out: { kinds: new Map(), workspace_runs: 0, workspace_runs_decided: 0, workspace_runs_reverted: 0, unreadable: stored.unreadable.filter((at) => inPeriod(at, period)).length, decided_from_before: 0, reverted_from_before: 0 },
    after_end: 0,
  };
  const { left_out } = numbers;
  for (const { run, events: envelopes, off } of stored.runs) {
    const timesOf = (type: EventEnvelope["event"]["type"]): string[] => envelopes.filter((e) => e.event.type === type && originMayWrite(e)).map((e) => e.ts);
    const decidedAt = timesOf("delivery.decided");
    const revertedAt = timesOf("revert.requested");
    const counts = run.kind === "ticket" && !isVerifyOnly(run as Pick<Run, "mode">) && run.workspace === undefined;
    if (!inPeriod(run.created_at, period)) {
      if (counts && decidedAt.some((at) => inPeriod(at, period))) left_out.decided_from_before += 1;
      if (revertedAt.some((at) => inPeriod(at, period))) left_out.reverted_from_before += 1;
      continue;
    }
    if (!counts) {
      if (run.workspace !== undefined) {
        left_out.workspace_runs += 1;
        if (decidedAt.length > 0) left_out.workspace_runs_decided += 1;
        if (revertedAt.length > 0) left_out.workspace_runs_reverted += 1;
      } else add(left_out.kinds, run.kind === "ticket" ? "verify" : run.kind);
      continue;
    }
    for (const [type, n] of stored.unknown_types.get(run.id) ?? []) add(numbers.unknown_types, type, n);
    let events: RunEvents;
    let merges: MergeRow[];
    let reverts: RevertRow[];
    let state: string;
    try {
      events = readEvents(envelopes);
      state = events.state ?? run.state;
      merges = events.merges.map((merge) => mergeRow(run, merge, state === "merging" && merge === events.merges.at(-1), merge === events.merges.at(-1)));
      const delivered = merges.at(-1)?.merge;
      reverts = revertRows(run, envelopes, delivered?.state === "merged" ? delivered.at : undefined);
    } catch {
      // An event of a shape this version does not know: no number of this run would be sure.
      left_out.unreadable += 1;
      continue;
    }
    numbers.runs.push({ run, state, decisions: events.decisions.length });
    numbers.decisions.push(...decisionRows(run, events, state, off, reverts));
    numbers.reverts.push(...reverts);
    numbers.merges.push(...merges);
    for (const { fact, result } of events.base_merges) numbers.base_merges.push({ run, state: fact.answer === undefined ? "no_answer" : fact.answer.ok ? "merged" : "failed", code: fact.answer?.code, result });
    const last = [events.last_at, ...events.merges.map((merge) => merge.ended_at), ...revertedAt, run.revert?.merged_at].filter((at) => at !== undefined);
    if (last.some((at) => Date.parse(at) >= Date.parse(period.to))) numbers.after_end += 1;
  }
  return numbers;
}

export const AUTOMATIC: ReadonlySet<Result> = new Set<Result>(["automatic", "automatic_own"]);

// The stop rule of the trial: the automatic decisions that a person did not approve, or during whose delivery automatic
// delivery was switched off, and every decision whose delivery a person asked to take back. The server reverts only automatic
// deliveries, so such a decision counts also when this version does not read it as automatic.
export const notApproved = (numbers: Numbers): DecisionRow[] => numbers.decisions.filter((d) => (AUTOMATIC.has(d.result) && (NOT_APPROVED.has(d.choice) || d.switched_off.length > 0)) || d.reverts.length > 0);

export const newerVersions = (numbers: Numbers): number[] => [...new Set(numbers.decisions.flatMap((d) => (d.version !== undefined && d.version > DECISION_VERSION ? [d.version] : [])))].sort((a, b) => a - b);

export type Spread = { n: number; sum: number; median: number; min: number; max: number };

export function spread(values: readonly number[]): Spread | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (i: number): number => sorted[i] as number;
  const middle = sorted.length >> 1;
  return { n: sorted.length, sum: sorted.reduce((sum, v) => sum + v, 0), median: sorted.length % 2 === 1 ? at(middle) : (at(middle - 1) + at(middle)) / 2, min: at(0), max: at(sorted.length - 1) };
}

// Only runs that ended: the cost of the others can still grow. known: runs that ended with a stored estimate.
export function costs(numbers: Numbers): { spread: Spread | undefined; ended: number; incomplete: number } {
  const ended = numbers.runs.filter((row) => FINAL_RUN_STATES.has(row.state as RunState));
  const known = ended.filter((row) => row.run.usage?.cost_usd_estimate !== undefined);
  return { spread: spread(known.map((row) => row.run.usage?.cost_usd_estimate as number)), ended: ended.length, incomplete: known.filter((row) => row.run.usage?.incomplete === true).length };
}
