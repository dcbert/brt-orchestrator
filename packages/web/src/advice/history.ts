import { ADVICE_DAYS, adviceRuleOn, FETCH_FAILURE_DAYS, lastRuns, runSort, ticketLabel, type AdviceSettings, type AdviceTarget, type FetchFailures, type Run, type RunDigest } from "@brt/protocol";
import { useQuery } from "@tanstack/react-query";
import { fetchFetchFailures, fetchRunDigests, HttpError } from "../api.ts";

const DAY = 86_400_000;
const FETCH_FAILURES_EVERY_MS = 5 * 60_000;
const NO_DIGESTS: readonly RunDigest[] = [];
const NO_FAILURES: FetchFailures["machines"] = [];

const isOn = (settings: AdviceSettings | undefined, ...rules: string[]) => rules.some((id) => adviceRuleOn(settings, id));

export interface HistoryAsk {
  settings: AdviceSettings | undefined;
  // null: no target yet, or a verify-only run.
  target: AdviceTarget | null;
  // The ticket in the form, only while the instructions are empty. repo: the repo of the issue; not with a key.
  ticket: { repo?: string; name: string } | null;
  // The sort of the run in the form. null: it has no cost limit to compare.
  costs: ReturnType<typeof runSort> | null;
}

const isTicketOf = (r: Run, ticket: NonNullable<HistoryAsk["ticket"]>) => (ticket.repo === undefined ? r.ticket?.key === ticket.name : r.repo === ticket.repo && String(r.ticket?.number) === ticket.name);

// The digests the rules of the New run page read. The page asks only when the runs it knows could make a rule hold, and
// again when one more of them has ended. Without an answer (an older server) the rules are silent.
export function useRunHistory({ settings, target, ticket, costs }: HistoryAsk, runs: readonly Run[], now: number) {
  const last = target === null ? [] : lastRuns(runs, target, now);
  const ended = last.length;
  const base = { kind: target?.kind === "prompt" ? ("prompt" as const) : ("ticket" as const), ...(target?.workspace === undefined ? { repo: target?.repo ?? "" } : { workspace: target.workspace }) };
  const alike = costs === null ? 0 : last.filter((r) => runSort(r).review === costs.review && runSort(r).follow_up === costs.follow_up).length;
  const ofSort = useQuery({
    queryKey: ["advice", "costs", target, costs, alike],
    queryFn: () =>
      fetchRunDigests({ ...base, review: String(costs?.review), follow_up: String(costs?.follow_up) }).catch((error: unknown) => {
        // An older server does not know the two filters.
        if (error instanceof HttpError && error.status === 400) return null;
        throw error;
      }),
    enabled: target?.kind === "ticket" && alike >= 3 && isOn(settings, "cost.limit_often_reached"),
    retry: false,
    staleTime: Infinity,
  });
  const digests = useQuery({
    queryKey: ["advice", "runs", target, ended],
    queryFn: () => fetchRunDigests(base),
    enabled: target !== null && ended >= 3 && (ofSort.data === null || isOn(settings, "gate.baseline_broken", "policy.same_denial")),
    retry: false,
    staleTime: Infinity,
  });
  const discarded = ticket === null ? 0 : runs.filter((r) => r.state === "discarded" && r.mode === undefined && isTicketOf(r, ticket) && Date.parse(r.created_at) >= now - ADVICE_DAYS * DAY).length;
  const ofTicket = useQuery({
    queryKey: ["advice", "ticket", ticket, discarded],
    queryFn: () => fetchRunDigests({ kind: "ticket", ticket: ticket?.name ?? "", ...(ticket?.repo === undefined ? {} : { repo: ticket.repo }) }),
    enabled: discarded >= 2 && isOn(settings, "ticket.discarded_before"),
    retry: false,
    staleTime: Infinity,
  });
  const all = digests.data ?? NO_DIGESTS;
  return { digests: all, ticket_digests: ofTicket.data ?? NO_DIGESTS, cost_digests: ofSort.data === null ? all : (ofSort.data ?? NO_DIGESTS) };
}

// Per machine, the runs that stopped at a fetch. By the clock and not by the feed, which changes all the time: the rule
// looks at 7 days, so some minutes do not matter.
export function useFetchFailures(settings: AdviceSettings | undefined, known: boolean, runs: readonly Run[], now: number): FetchFailures["machines"] {
  const recent = runs.filter((r) => r.kind === "ticket" && Date.parse(r.updated_at) >= now - FETCH_FAILURE_DAYS * DAY).length;
  const query = useQuery({
    queryKey: ["advice", "fetch-failures"],
    queryFn: fetchFetchFailures,
    enabled: known && recent >= 2 && isOn(settings, "machine.fetch_fails"),
    retry: false,
    staleTime: FETCH_FAILURES_EVERY_MS,
    // An older server has no answer: do not ask it again.
    refetchInterval: (q) => (q.state.status === "error" ? false : FETCH_FAILURES_EVERY_MS),
  });
  return query.data ?? NO_FAILURES;
}

export const ticketWords = (ticket: NonNullable<HistoryAsk["ticket"]>): string => (ticket.repo === undefined ? ticket.name : `${ticket.repo}${ticketLabel({ number: Number(ticket.name) })}`);
