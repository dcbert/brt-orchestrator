import { isFinalRunState, type CommandType, type EventEnvelope, type Run, type RunState } from "@brt/protocol";

export type RunInput =
  // stopping: a run.stop of this run waits for its result now (ticket runs only).
  | { kind: "event"; envelope: EventEnvelope; stopping?: boolean }
  | { kind: "command_result"; command: CommandType; ok: boolean; error?: string; command_id?: string; code?: string }
  // answered: a turn of this prompt run ended with an answer.
  | { kind: "session_lost"; reason: string; answered?: boolean }
  // The user stopped a run that no machine has taken yet.
  | { kind: "stopped_in_queue" }
  // The user stopped a run whose machine cannot be reached, so no runner will confirm the stop. For a terminal run:
  // the server stops watching it (no event for a long time, or its machine was removed).
  | { kind: "abandoned"; reason: string }
  // A terminal run that the server ended without a session end gets events again.
  | { kind: "reopened"; reason: string };

// The start of the reason of every run that a person stopped. A stop that reached no runner is stored only as this
// reason, and the report of automatic delivery counts it: stored runs keep these words, so do not change them.
export const STOPPED_BY_USER = "stopped by the user";
export const stoppedByUser = (reason: string | undefined): boolean => reason?.startsWith(STOPPED_BY_USER) === true;

export type StateChange = { state: RunState; reason?: string; cause?: "cost_limit" | "base_not_fetched" | "remote_branch_found" | "merge_refused" | "merge_unconfirmed" };

export type RunUpdate = { run: Run; change: StateChange | null };

export const isTerminal = isFinalRunState;

const WAITS_FOR_PERSON: ReadonlySet<RunState> = new Set(["needs_attention", "needs_input", "to_evaluate"]);

export const waitsForPerson = (state: RunState): boolean => WAITS_FOR_PERSON.has(state);

// A claim ends when the run no longer waits.
export function withoutEndedClaim(run: Run): Run {
  if (run.claimed_by === undefined || waitsForPerson(run.state)) return run;
  const next = { ...run };
  delete next.claimed_by;
  return next;
}

// changedAt: the ts of the run.state_changed event the server stored, never a runner's time. Null when that event was
// not stored: a run that enters a waiting state then has no value, and readers fall back to updated_at.
export function waitsSince(before: Run, after: Run, changedAt: string | null): Run {
  if (after.state === before.state) return after;
  const next = { ...after };
  delete next.waits_since;
  if (changedAt !== null && WAITS_FOR_PERSON.has(after.state)) next.waits_since = changedAt;
  return next;
}

const WORKS: ReadonlySet<RunState> = new Set(["preparing", "running", "delivering"]);

// changedAt: as for waitsSince. Without it the time cannot be counted, so the run has none from then on.
export function workTime(before: Run, after: Run, changedAt: string | null): Run {
  if (after.state === before.state) return after;
  const starts = before.started_at === undefined && after.started_at !== undefined;
  const worked = starts ? 0 : before.worked_ms;
  if (worked === undefined) return after;
  const next = { ...after };
  delete next.works_since;
  delete next.worked_ms;
  if (changedAt === null) return next;
  const stretch = before.works_since === undefined || !WORKS.has(before.state) ? 0 : Math.max(0, Date.parse(changedAt) - Date.parse(before.works_since));
  next.worked_ms = worked + stretch;
  if (WORKS.has(after.state)) next.works_since = changedAt;
  return next;
}

// A terminal run is only watched: it stays running until its session ends or the server stops watching.
function terminalState(input: RunInput): StateChange | null {
  if (input.kind === "abandoned" || input.kind === "session_lost") return { state: "ended", reason: input.reason };
  if (input.kind !== "event" || input.envelope.origin !== "runner" || input.envelope.event.type !== "session.ended") return null;
  return { state: "ended", reason: input.envelope.event.reason ?? "the session ended" };
}

function nextState(run: Run, input: RunInput): StateChange | null {
  if (run.kind === "terminal") return terminalState(input);
  if (input.kind === "reopened") return null;
  // As for a session that ended by itself: the answer is stored, and only the session is gone.
  if (input.kind === "session_lost" && run.kind === "prompt" && run.state === "to_evaluate" && input.answered === true) return { state: "discarded", reason: `${input.reason}. The answer is still here` };
  if (input.kind === "session_lost") return { state: "failed", reason: input.reason };
  if (input.kind === "abandoned") return isTerminal(run.state) ? null : { state: "discarded", reason: input.reason };
  if (input.kind === "stopped_in_queue") {
    return run.state === "queued" ? { state: "discarded", reason: `${STOPPED_BY_USER} before it started` } : null;
  }
  if (input.kind === "command_result") {
    const { command, ok, error } = input;
    if (command === "run.start" && !ok && (run.state === "queued" || run.state === "preparing")) {
      return { state: "failed", reason: error ?? "the runner rejected run.start" };
    }
    if (command === "run.start" && ok && run.state === "queued") return { state: "preparing" };
    if (command === "session.send" && ok) return { state: "running" };
    if (command === "run.stop" && ok) return { state: "discarded", reason: STOPPED_BY_USER };
    return null;
  }

  if (input.envelope.origin !== "runner") return null;
  const event = input.envelope.event;
  switch (event.type) {
    case "session.started":
      return { state: "running" };
    case "turn.ended":
      if (event.outcome === "success" || event.outcome === "interrupted") return { state: "to_evaluate" };
      // A ticket run gets its own words from the pipeline.
      if (event.outcome === "budget_exceeded" && run.kind === "prompt" && run.limits?.max_cost_usd !== undefined) {
        return { state: "needs_attention", reason: `stopped at its cost limit of $${run.limits.max_cost_usd.toFixed(2)}` };
      }
      return { state: "needs_attention", reason: event.problem ?? `turn ended with outcome ${event.outcome}` };
    case "session.ended":
      if (event.outcome === "error") return { state: "failed", reason: event.reason ?? "the session ended with an error" };
      // Also reached without a user stop: a time limit, or the runner shut down. The session is gone either way.
      return { state: "discarded", reason: event.reason ?? "the session was stopped" };
    default:
      return null;
  }
}

// Pure: the caller stores the returned run and records `change` as a run.state_changed event.
export function reduceRun(run: Run, input: RunInput, now: string): RunUpdate {
  let next: Run = run;
  if (input.kind === "event" && input.envelope.origin === "runner") {
    const { envelope } = input;
    const event = envelope.event;
    if (event.type === "session.started" && envelope.session_id !== null && envelope.session_id !== run.session_id) {
      next = { ...next, session_id: envelope.session_id };
    }
    // turn.ended.usage covers one turn only; the run shows the session total.
    if (event.type === "usage.updated") next = { ...next, usage: event.usage };
    if (event.type === "policy.denied") next = { ...next, denied_count: (run.denied_count ?? 0) + 1 };
  }
  // A prompt run is running while a turn is open; a lost session takes the usage of that turn with it.
  if (input.kind === "session_lost" && run.kind === "prompt" && run.state === "running") {
    next = { ...next, usage: { ...(run.usage ?? { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }), incomplete: true } };
  }

  let change: StateChange | null;
  if (input.kind === "reopened") change = run.kind === "terminal" && run.state === "ended" ? { state: "running", reason: input.reason } : null;
  else change = isTerminal(run.state) ? null : nextState(run, input);
  if (change !== null && change.state === run.state) change = null;
  if (change !== null) next = { ...next, state: change.state };
  if (next !== run) next = { ...next, updated_at: now };
  return { run: next, change };
}
