import { runSort, type Run, type RunDigest, type StoredEvent } from "@brt/protocol";
import { COST_STOP_REASON } from "./facts.ts";
import { stoppedByUser } from "./run-state.ts";

// A tool name comes from the call of the agent, and a gate id from gates.json: only a plain name goes on.
const PLAIN_NAME = /^[A-Za-z0-9][\w.:-]{0,79}$/;

/**
 * Pure. The digest of a finished run for the suggestions advisor, from Store.digestEvents (in order) and
 * Store.deniedTools. Read again from the store each time; nothing that decides about a run reads it.
 */
export function digestRun(run: Run, events: readonly StoredEvent[], denied: readonly { tool: string; count: number }[]): RunDigest {
  const cost = run.usage?.cost_usd_estimate;
  const limit: RunDigest["cost_limit"] = { stops: 0, not_raised: 0 };
  let first = run.limits?.max_cost_usd;
  let changed = false;
  let waits = false;
  let gates: RunDigest["gates"] = [];
  let person = false;
  for (const { envelope } of events) {
    const { event } = envelope;
    if (event.type === "cost_limit.changed") {
      if (!changed) first = event.from;
      changed = true;
      if (waits && (event.from === undefined || event.to > event.from)) {
        waits = false;
        limit.not_raised -= 1;
      }
    } else if (event.type === "gates.verdict") {
      gates = event.verdicts.flatMap(({ repo, gate_id, verdict }) => (PLAIN_NAME.test(gate_id) && !gate_id.startsWith("brt:") ? [{ ...(repo === undefined ? {} : { repo }), gate_id, verdict }] : []));
    } else if (event.type === "evaluation.recorded") {
      person = event.decision === (run.state === "delivered" ? "approve" : "discard");
    } else if (event.type === "run.stop_requested") {
      person = event.taken_back !== true;
    } else if (event.type === "run.state_changed") {
      // Events stored before `cause` existed have only the reason.
      if (event.state === "needs_attention" && (event.cause === "cost_limit" || (event.cause === undefined && event.reason?.startsWith(COST_STOP_REASON) === true))) {
        limit.stops += 1;
        limit.not_raised += 1;
        waits = true;
      }
      if (event.state === "discarded" && stoppedByUser(event.reason)) person = true;
    }
  }
  const last = run.limits?.max_cost_usd;
  if (first !== undefined) limit.first = first;
  if (last !== undefined) limit.last = last;
  const endedBy = run.delivered_by === "auto" ? "server" : person && (run.state === "delivered" || run.state === "discarded") ? "person" : undefined;
  return {
    run_id: run.id,
    state: run.state,
    created_at: run.created_at,
    started: run.started_at !== undefined,
    ...runSort(run),
    ...(cost === undefined ? {} : { cost_usd: cost }),
    cost_complete: cost !== undefined && run.usage?.incomplete !== true,
    cost_limit: limit,
    gates,
    denials: denied.filter((d) => PLAIN_NAME.test(d.tool)),
    ...(endedBy === undefined ? {} : { ended_by: endedBy }),
  };
}
