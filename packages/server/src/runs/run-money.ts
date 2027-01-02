import { MIN_SESSION_USD, type EvidencePack, type Run } from "@brt/protocol";
import { sumUsage, type Facts } from "./facts.ts";

// The limit applies to the sum over all sessions of the run.
export const spentOf = (facts: Facts): number => sumUsage(facts.usage.values())?.cost_usd_estimate ?? 0;

// What the limit of the start of a session left beside what the others had reported.
function limitRoom(max: number, facts: Facts, sid: string): number {
  const limit = facts.session_budget.has(sid) ? (facts.session_budget.get(sid) ?? Infinity) : max;
  return Math.max(0, limit - (facts.session_others.get(sid) ?? 0) - (facts.usage.get(sid)?.cost_usd_estimate ?? 0));
}

// What a live session may still spend: it keeps the budget it started with until it ends. A run stored without what
// the start gave counts all that the limit left.
export function headroom(max: number, facts: Facts, sid: string): number {
  const given = facts.session_given.get(sid);
  return given === undefined ? limitRoom(max, facts, sid) : Math.max(0, given - (facts.usage.get(sid)?.cost_usd_estimate ?? 0));
}

// What ended sessions, and live ones that get no more work, may have spent above what they reported: all of the budget of
// one whose cost is not known.
export function unreported(max: number, facts: Facts): number {
  // A workspace run cannot raise its limit yet, so money nobody can know about would leave it stuck for good.
  if (facts.workspace?.repos !== undefined) return 0;
  let sum = 0;
  for (const sid of facts.session_others.keys()) {
    if (facts.free_sessions.has(sid)) continue;
    const usage = facts.usage.get(sid);
    // unpriced: the agent said its tokens and never a cost.
    // closeTurns marks a session that ended in a turn without its report; one that never got a prompt cost nothing.
    const unpriced = usage !== undefined && usage.cost_usd_estimate === undefined && usage.incomplete !== true;
    if ((facts.live.has(sid) && !facts.blocked_sessions.has(sid)) || (usage?.incomplete !== true && !unpriced && !facts.lost_turns.has(sid))) continue;
    // Closed with no prompted turn open: the missing cost is at most one background turn or model call.
    if (!unpriced && facts.replaced_sessions.has(sid) && !facts.lost_turns.has(sid) && !facts.unsound_sessions.has(sid)) continue;
    // It started without a limit, so no amount can be assumed.
    if (facts.session_budget.has(sid) && facts.session_budget.get(sid) === undefined) continue;
    // A start after a lost session was given money beside what that one may have spent: the two add up.
    sum += Math.min(headroom(max, facts, sid), Math.max(0, limitRoom(max, facts, sid) - sum));
  }
  return sum;
}

export const enoughUsd = (max: number, facts: Facts): number => Math.ceil((spentOf(facts) + unreported(max, facts) + 1) * 100 - 1e-6) / 100;

// Rounding must not turn "too little" into "enough".
const cents = (value: number): number => Math.round(value * 1e6) / 1e6;

/** What a run that waits for its person has left for another round. undefined: the run has no limit, or does not wait. */
export function nextRoundOf(run: Run, facts: Facts): EvidencePack["next_round"] {
  const max = run.limits?.max_cost_usd;
  if (max === undefined || (run.state !== "to_evaluate" && run.state !== "needs_attention")) return undefined;
  const last = spentOf(facts) - facts.round_spent_from;
  return {
    left_usd: cents(Math.max(0, max - spentOf(facts) - unreported(max, facts))),
    min_usd: MIN_SESSION_USD,
    enough_usd: enoughUsd(max, facts),
    ...(facts.implement_rounds > 0 && last > 0 ? { last_round_usd: cents(last) } : {}),
  };
}
