import type { EvidencePack, Run } from "@brt/protocol";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { fetchEvidence } from "../../api.ts";
import { runPeople } from "../../people/model.ts";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { isUnknownEvent, type FeedEvent } from "../../feed/feed-event.ts";
import { Notice } from "../shared/Notice.tsx";
import { isLive } from "../shared/state.tsx";
import { visibleDeep } from "./shown.tsx";
import { FindingsSection, TicketSection } from "./details.tsx";
import { missingReview } from "./review-state.ts";
import { AttentionBanner, DeliveryStatus, LateDelivery } from "./banners.tsx";
import { hasResult, Result, ResultTitle } from "./result.tsx";
import type { Warning } from "./warnings.tsx";
import { EvaluationScroll, Evidence } from "./Evidence.tsx";

// Events after which the evidence pack can differ. The run frame alone does not change with each of them.
// A new stage, a session start or a turn end can make a passed verdict stale.
const EVIDENCE_EVENTS: ReadonlySet<string> = new Set([
  "stage.started",
  "session.started",
  "turn.ended",
  "ticket.fetched",
  "workspace.prepared",
  "gates.finished",
  "gates.verdict",
  "diff.captured",
  "report.parsed",
  "review.parsed",
  "policy.denied",
  "evaluation.recorded",
  "decision.answered",
  "delivery.decided",
  "delivery.reviewed",
  "delivery.finished",
  "branch.push_requested",
  "branch.pushed",
  "ticket.commented",
  "memory.served",
  "run.state_changed",
]);

export function evidenceCursor(events: readonly FeedEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e && !isUnknownEvent(e) && EVIDENCE_EVENTS.has(e.envelope.event.type)) return e.cursor;
  }
  return 0;
}

function EvidenceSkeleton() {
  return (
    <div className="max-w-3xl" aria-busy="true" aria-label="Loading the evidence" data-testid="evidence-loading">
      <div className="space-y-4">
        <Skeleton className="h-6 w-2/3" />
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-5" />
        ))}
      </div>
      <p className="sr-only">Loading the evidence…</p>
    </div>
  );
}

// The evidence of a run that has no page of its own to answer on: read only, one request for both views.
function useEvidence(run: Run, events: readonly FeedEvent[]) {
  const refresh = useMemo(() => evidenceCursor(events), [events]);
  const query = useQuery({ queryKey: ["evidence", run.id, run.updated_at, refresh], queryFn: () => fetchEvidence(run.id), placeholderData: keepPreviousData, retry: 1 });
  const last = useRef<EvidencePack | undefined>(undefined);
  if (query.data !== undefined) last.current = query.data;
  const pack = useMemo(() => visibleDeep(last.current), [last.current]);
  return { pack, error: query.error };
}

// What the reviewer found, without the decision about it.
export function ReviewView({ run, events }: { run: Run; events: readonly FeedEvent[] }) {
  const { pack, error } = useEvidence(run, events);
  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto" data-testid="review">
      <div className="w-full max-w-[86rem] space-y-6 min-[1680px]:max-w-[176rem] px-6 py-6 max-sm:px-4">
        {error && <Notice>Cannot load the review: {error.message}</Notice>}
        {pack ? <FindingsSection pack={pack} missing={missingReview(run, pack)} links={false} /> : !error && <EvidenceSkeleton />}
      </div>
    </div>
  );
}

// The ticket as the runner fetched it, and the instructions of the person who started the run.
export function TicketOf({ run, events }: { run: Run; events: readonly FeedEvent[] }) {
  const ticket = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e && !isUnknownEvent(e) && e.envelope.event.type === "ticket.fetched") return visibleDeep(e.envelope.event);
    }
    return undefined;
  }, [events]);
  const instructions = run.instructions?.trim();
  if (run.task !== undefined) return <TicketSection open pack={{ ticket: visibleDeep({ repo: run.repo, title: run.task.title, body: run.task.text, labels: [] }), ...(instructions ? { instructions: visibleDeep(instructions) } : {}) }} />;
  // The form that started the run can know the title before: then it is in the header already.
  if (ticket === undefined && !instructions && isLive(run.state) && run.ticket_title) return null;
  if (ticket === undefined && !instructions) return <p className="text-body text-muted">{isLive(run.state) ? "The ticket is not fetched yet." : "The run ended before its ticket was fetched."}</p>;
  return <TicketSection open pack={{ ...(ticket === undefined ? {} : { ticket }), ...(instructions ? { instructions: visibleDeep(instructions) } : {}) }} />;
}

export function EvaluationView({ run, events }: { run: Run; events: readonly FeedEvent[] }) {
  const refresh = useMemo(() => evidenceCursor(events), [events]);
  const approved = useMemo(() => runPeople(events).approved, [events]);
  const client = useQueryClient();
  const queryKey = ["evidence", run.id, run.updated_at, refresh];
  const query = useQuery({
    queryKey,
    queryFn: () => fetchEvidence(run.id),
    placeholderData: keepPreviousData,
    retry: 1,
  });
  // A load that failed gives no data. The page keeps the last evidence, and with it an open question and its focus.
  const last = useRef<EvidencePack | undefined>(undefined);
  if (query.data !== undefined) last.current = query.data;
  const pack = last.current;
  const subscribe = useCallback((changed: () => void) => client.getQueryCache().subscribe(changed), [client]);
  const invalidated = useSyncExternalStore(subscribe, () => client.getQueryState(queryKey)?.isInvalidated === true);
  // The pack on screen is older than the last event that can change it, or the server refused it as too old: no
  // approval on it. The mark of a refusal stays until a load succeeds.
  const refreshing = query.data === undefined || query.isPlaceholderData || invalidated;
  // Copied once per load: a pack can hold a large patch.
  const shownRun = useMemo(() => visibleDeep(run), [run]);
  const shownPack = useMemo(() => visibleDeep(pack), [pack]);
  const head = (warnings: readonly Warning[]) => (
    <>
      {run.state === "needs_attention" && <AttentionBanner run={shownRun} />}
      <LateDelivery run={shownRun} />
      <DeliveryStatus run={shownRun} pack={shownPack} refreshing={refreshing} loading={query.isFetching} cursor={refresh} warnings={warnings} />
      {pack && query.error && <Notice>Cannot refresh the evidence: {query.error.message}. You cannot approve until it loads.</Notice>}
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="evaluation">
      {pack ? (
        <Evidence run={run} pack={pack} approvedBy={approved?.by} refreshing={refreshing} loading={query.isFetching} head={head} />
      ) : (
        <EvaluationScroll>
          {hasResult(run) ? (
            <>
              <h2 className="text-lead font-extrabold text-ink">
                <ResultTitle run={run} />
              </h2>
              <Result run={run}>{head([])}</Result>
            </>
          ) : (
            head([])
          )}
          {query.error ? <Notice>Cannot load the evidence: {query.error.message}</Notice> : <EvidenceSkeleton />}
        </EvaluationScroll>
      )}
    </div>
  );
}
