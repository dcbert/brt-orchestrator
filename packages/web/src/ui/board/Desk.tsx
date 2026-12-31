import { hasNoPlan, changeRequestWords, hasAutomaticMerge, askedDecisionIndexes, type EvidencePack, type Project, type Run } from "@brt/protocol";
import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { fetchEvidence } from "../../api.ts";
import { CHECK_FAILED, checkFailedToo, firstForMe, gateWords, notPassedWords, passedWords, planAction, needsYouHref, needsYouParts, needsYouWhy, opensEvaluate, runTitle, waitingMark, waitsSince } from "../../board/model.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Mark, MarkGlyph } from "../../components/app/mark.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { atLeast, cost, count, sentence, webUrl } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { changeSummary } from "../../pipeline/evidence.ts";
import { runHref, runTabHref } from "../../route.ts";
import { useFeed } from "../../feed/react.tsx";
import { ClaimMark } from "../shared/Claim.tsx";
import { useAuth } from "../shared/useAuth.ts";
import { blockersOf, decisionsOf } from "../evaluate/path.ts";
import { AgentText } from "../evaluate/shown.tsx";
import { Hint } from "../shared/Hint.tsx";
import { ChangeRequestStatus, changeRequestsDone, prLabel, PrStatus } from "../shared/PrState.tsx";
import { COVER, ExternalLink, LongText, RunMarks, RunName, When, Where } from "./parts.tsx";

// Why the run waits, in one sentence. Nothing for a run that is ready and has no news: its group says that.
function whyText(run: Run): string | null {
  if (run.state === "to_evaluate" && run.kind === "ticket") return run.gates_passed === false ? notPassedWords(run) : null;
  if (run.state === "needs_input") return hasNoPlan(run) ? "The agent gave no plan that can be read. Ask again, go on without one, or stop the run." : "No code is written before you approve it.";
  return sentence(needsYouWhy(run).cause ?? "");
}

// What the run cost so far. The change is not part of a run, so its size is known only for the open one.
function Cost({ run }: { run: Run }) {
  const price = cost(run.usage?.cost_usd_estimate);
  return price === null ? null : (
    <span className="whitespace-nowrap tabular-nums" data-testid="card-cost">
      <span className="sr-only">Cost </span>
      {atLeast(run.usage)}~{price}
      <span className="sr-only"> (estimate)</span>
    </span>
  );
}

const Notes = ({ notes }: { notes: readonly string[] }) =>
  notes.map((note) => (
    <p key={note} className="text-fg" data-testid="card-note">
      {note}
    </p>
  ));

function Title({ run }: { run: Run }) {
  return (
    <>
      {opensEvaluate(run) && <span className="sr-only">Open the evaluation:</span>}
      {opensEvaluate(run) && " "}
      <RunName run={run} />
    </>
  );
}

// What the person has to answer or know first; the evaluation has the rest.
const POINTS = 4;

type Point = { key: string; label: string; text: string };

export function pointsOf(pack: EvidencePack): Point[] {
  const open = new Set(askedDecisionIndexes(pack));
  return [
    ...blockersOf(pack).map((b) => ({ key: b.id, label: "Blocker", text: b.name })),
    ...decisionsOf(pack).flatMap((d) => (open.has(Number(d.id.split(":")[1])) ? [{ key: d.id, label: "Decision", text: d.short ?? d.text }] : [])),
    ...(["blocker", "major"] as const).flatMap((severity) =>
      (pack.review?.findings ?? []).flatMap((f, i) => (f.severity === severity ? [{ key: `${severity}-${i}`, label: severity === "major" ? "Major" : "Blocker", text: f.title }] : [])),
    ),
  ];
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <>
    <dt className="font-medium text-muted">{label}</dt>
    <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
  </>
);

// The questions of the open run. They are not part of the feed, so the page asks for the evidence of this one run. After
// a change of the run the old ones stay, marked as older, until the new ones are here.
function Questions({ run, children }: { run: Run; children: ReactNode }) {
  const query = useQuery({ queryKey: ["evidence", run.id, run.updated_at, "board"], queryFn: () => fetchEvidence(run.id), retry: 1, staleTime: 60_000 });
  const last = useRef<EvidencePack | undefined>(undefined);
  if (query.data !== undefined) last.current = query.data;
  const pack = last.current;
  const older = query.data === undefined && pack !== undefined;
  const [asked, setAsked] = useState(false);
  const asking = asked && query.isFetching;
  const block = useRef<HTMLDivElement>(null);
  // The button goes away with the error, so the focus moves to what it brought.
  const again = async () => {
    setAsked(true);
    const { isSuccess } = await query.refetch();
    setAsked(false);
    if (isSuccess) block.current?.focus();
  };
  const points = pack ? pointsOf(pack) : [];
  const headline = pack?.report?.headline?.trim();
  const change = pack && !older ? changeSummary(pack) : null;
  const round = older ? undefined : pack?.latest?.round;
  // In the place of the line about the round, so that nothing under it moves when the run changes.
  const said = older && query.isPending && !asking ? ["From before the last change of the run. Loading again."] : [
    run.gates_passed === true && round !== undefined ? gateWords(run, run.gates_checked === "none" ? `${passedWords(run)} in round ${round}.` : `${passedWords(run)}${run.gates_checked === undefined ? "" : ","} in round ${round}.`) : "",
    change && change.files > 0 ? `${count(change.files)} ${change.files === 1 ? "file" : "files"}, +${change.added} −${change.removed}.` : "",
  ].filter((p) => p !== "");
  return (
    <div ref={block} tabIndex={-1} className="space-y-3 outline-none" data-testid="desk-questions">
      {query.isPending && pack === undefined && !asking && (
        <div className="space-y-2 py-1" aria-busy="true" aria-label="Loading the questions">
          <Skeleton className="h-4 w-11/12" />
          <Skeleton className="h-4 w-3/4" />
        </div>
      )}
      {(query.isError || asking) && (
        <p className="text-fg">
          {older ? "The questions did not load again. These are from before the last change of the run." : "The questions of this run did not load. The evaluation shows them."}{" "}
          <Button type="button" variant="link" size="xs" className="h-auto px-0 aria-disabled:cursor-not-allowed aria-disabled:text-muted" aria-disabled={asking} onClick={() => !asking && void again()}>
            {asking ? "Loading…" : "Try again"}
          </Button>
        </p>
      )}
      {(headline || points.length > 0) && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5" aria-busy={older && query.isFetching} data-testid="desk-points">
          {headline && (
            <Row label="Agent">
              <AgentText text={headline} />
            </Row>
          )}
          {points.slice(0, POINTS).map((p) => (
            <Row key={p.key} label={p.label}>
              <AgentText text={p.text} />
            </Row>
          ))}
        </dl>
      )}
      {points.length > POINTS && <p className="text-muted">And {points.length - POINTS} more in the evaluation.</p>}
      <p className="flex flex-wrap gap-x-3 text-muted tabular-nums empty:hidden">
        {said.length > 0 && <span>{said.join(" ")}</span>}
        {children}
      </p>
    </div>
  );
}

const actionOf = (run: Run): string => (run.state === "needs_input" ? planAction(run) : run.kind === "prompt" ? "Read the answer" : run.state === "to_evaluate" ? "Evaluate" : "Decide what happens");

// The reason itself is the failed check, not something beside it.
const failedAsSaid = (run: Run): boolean => waitingMark(run) === "failed" && !checkFailedToo(run);

// Why the run waits, with the sign of a failure in front of it. Any other cause has no sign: the heading says that the
// run needs a person, and an empty square looks like a checkbox.
const Cause = ({ failed, children }: { failed: boolean; children: ReactNode }) => (
  <div className="flex items-start gap-2">
    {failed && <Mark kind="failed" className="mt-[3px]" />}
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

// The one run that is open on the desk.
function OpenRun({ run, now, project, focus }: { run: Run; now: number; project: Project | null | undefined; focus: boolean }) {
  const { notes } = needsYouWhy(run);
  const why = whyText(run);
  const facts = (
    <>
      <Cost run={run} />
      {run.denied_count !== undefined && (
        <a href={runTabHref(run.id, "denials")} className="link">
          {run.denied_count} denied
        </a>
      )}
    </>
  );
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (focus) link.current?.focus();
  }, [focus]);
  return (
    <article className="space-y-3 pt-4 pb-6" data-run-id={run.id} data-open="">
      <div>
        <h4 className="text-lead font-bold [overflow-wrap:anywhere]">
          <a ref={link} href={needsYouHref(run)} className="hover:underline">
            <Title run={run} />
          </a>
        </h4>
        <div className="mt-0.5 flex items-baseline gap-4">
          <Where run={run} project={project} className="flex-1" />
          <When words="Waits since" at={waitsSince(run)} now={now} />
        </div>
      </div>
      <div className="space-y-1 empty:hidden">
        {why !== null && (
          <Cause failed={failedAsSaid(run)}>
            <p className="font-medium text-fg" data-testid="card-why">
              <LongText text={why} />
            </p>
          </Cause>
        )}
        {checkFailedToo(run) && <Cause failed>{CHECK_FAILED}</Cause>}
        <Notes notes={notes} />
      </div>
      {opensEvaluate(run) ? <Questions key={run.id} run={run}>{facts}</Questions> : <p className="flex flex-wrap gap-x-3 text-muted tabular-nums empty:hidden">{facts}</p>}
      <RunMarks run={run} />
      <div className="empty:hidden">
        <ClaimMark run={run} />
      </div>
      <Button asChild>
        <a href={needsYouHref(run)}>
          {actionOf(run)}
          <span className="sr-only">
            : <RunName run={run} />
          </span>
        </a>
      </Button>
    </article>
  );
}

// A run that waits behind the open one. The row is the link to its decision; the button opens it here.
function WaitingRun({ run, now, project, onOpen }: { run: Run; now: number; project: Project | null | undefined; onOpen: () => void }) {
  const { notes } = needsYouWhy(run);
  const why = whyText(run);
  return (
    <article className="relative -mr-2 grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-3 rounded-md py-2 hover:bg-hover" data-run-id={run.id}>
      <div className="min-w-0">
        <a href={needsYouHref(run)} className={cn("block truncate font-semibold text-ink", COVER)}>
          <Title run={run} />
        </a>
        <span className="flex min-w-0 items-baseline gap-2">
          <Where run={run} project={project} machine={false} />
          <span className="text-muted">
            <Cost run={run} />
          </span>
        </span>
        {why !== null && (
          <Cause failed={failedAsSaid(run)}>
            <span className="line-clamp-2 [overflow-wrap:anywhere]" data-testid="card-why">
              <IsolatedText value={why} />
            </span>
          </Cause>
        )}
        {checkFailedToo(run) && <Cause failed>{CHECK_FAILED}</Cause>}
        <Notes notes={notes} />
        <RunMarks run={run} />
        <ClaimMark run={run} />
      </div>
      <When words="Waits since" at={waitsSince(run)} now={now} className="mt-0.5" />
      <Button type="button" variant="ghost" size="icon-xs" className="relative z-10" aria-label={`Open ${runTitle(run)} here`} aria-expanded={false} onClick={onOpen}>
        <ChevronDownIcon aria-hidden="true" />
      </Button>
    </article>
  );
}

// The first runs to decide in each group; its heading says how many there are, and the rest is one step away.
const GROUP_SHOWN = 5;

interface DeskContext {
  runs: readonly Run[];
  now: number;
  projectOf: ((run: Run) => Project | null) | null;
}

// One run is open, and it stays open while others arrive, so nothing moves under a click.
export function DeskRuns({ runs, now, projectOf }: DeskContext) {
  const { user } = useAuth();
  // The runs of the first list come one by one.
  const ready = useFeed((s) => s.ready);
  const [picked, setPicked] = useState<{ id: string; byPerson: boolean } | null>(null);
  const first = firstForMe(runs, user?.id);
  const open = runs.some((r) => r.id === picked?.id) ? picked : first ? { id: first.id, byPerson: false } : null;
  if (ready && open?.id !== picked?.id) setPicked(open);
  return (
    <div className="space-y-6">
      {needsYouParts(runs).map((g) => (
        <DeskGroup key={g.id} label={g.label} runs={g.runs} openId={open?.id}>
          {(run) =>
            run.id === open?.id ? (
              <OpenRun run={run} now={now} project={projectOf?.(run)} focus={open.byPerson} />
            ) : (
              <WaitingRun run={run} now={now} project={projectOf?.(run)} onOpen={() => setPicked({ id: run.id, byPerson: true })} />
            )
          }
        </DeskGroup>
      ))}
    </div>
  );
}

function DeskGroup({ label, runs, openId, children }: { label: string; runs: readonly Run[]; openId: string | undefined; children: (run: Run) => ReactNode }) {
  const id = useId();
  const [all, setAll] = useState(false);
  const n = runs.length;
  const folds = n > GROUP_SHOWN + 1;
  const shown = all || !folds ? runs : runs.filter((r, i) => i < GROUP_SHOWN || r.id === openId);
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="pb-2 text-body font-bold">
        {label} <span className="font-normal text-muted tabular-nums">{count(n)}</span>
      </h3>
      <ul className="divide-y divide-line border-t border-line">
        {shown.map((run) => (
          <li key={run.id} className="relative">
            {children(run)}
          </li>
        ))}
      </ul>
      {folds && (
        <Button type="button" variant="link" className="px-0" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${count(n)}`}
          <span className="sr-only">: {label}</span>
        </Button>
      )}
    </section>
  );
}

const BigMark = ({ waits, className }: { waits: boolean; className: string }) => (
  <span aria-hidden="true" data-slot="desk-mark" className={cn("grid size-14 shrink-0 place-items-center rounded-lg p-2.5", waits ? "bg-need text-on-need" : "border-2 border-idle bg-canvas text-muted", className)}>
    <MarkGlyph kind="need" />
  </span>
);

// The station of the person. On a wide page its mark stands on the edge to the floor, at the end of the line, and
// scrolls away with the page: over the floor it would hide the times of the runs.
export function Desk({ runs, now, projectOf, next, aside }: DeskContext & { next: ReactNode; aside?: ReactNode }) {
  const headingId = useId();
  const n = runs.length;
  return (
    <section aria-labelledby={headingId} data-column="needs_you" className="relative px-6 max-sm:px-4 @[72rem]/board:pl-10">
      <BigMark waits={n > 0} className="absolute top-6 -left-7 z-30 hidden @[72rem]/board:grid" />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 bg-canvas py-6 @[72rem]/board:sticky @[72rem]/board:top-0 @[72rem]/board:z-20 @[72rem]/board:h-26 @[72rem]/board:flex-nowrap">
        <BigMark waits={n > 0} className="max-sm:size-11 max-sm:p-2 @[72rem]/board:hidden" />
        <h2 id={headingId} className="flex-1 text-page font-extrabold whitespace-nowrap max-sm:text-lead">
          {n === 0 ? (
            "Nothing needs you"
          ) : (
            <>
              <span data-testid="column-count">{count(n)}</span> {n === 1 ? "needs" : "need"} you
            </>
          )}
        </h2>
        {aside}
      </div>
      {n === 0 ? (
        <div className="space-y-1 pb-6">
          <Sentence className="text-fg">A run that asks, stops or is ready to evaluate shows here.</Sentence>
          {next}
        </div>
      ) : (
        <DeskRuns runs={runs} now={now} projectOf={projectOf} />
      )}
    </section>
  );
}

// Every change request of a delivered workspace run, each with its state.
function ChangeRequestList({ run, now }: { run: Run; now: number }) {
  return (
    <ul className="space-y-0.5" data-testid="card-change-requests">
      {(run.change_requests ?? []).map((cr) => {
        const url = webUrl(cr.url);
        return (
          <li key={cr.repo} className="flex flex-wrap items-center gap-x-3 gap-y-0.5" data-testid={`card-cr-${cr.repo}`}>
            <span className="text-muted">{cr.repo}</span>
            {url ? <ExternalLink url={url}>{prLabel(url, run.forge)}</ExternalLink> : <span className="text-muted">{changeRequestWords(run.forge).short} link not shown</span>}
            <ChangeRequestStatus run={run} cr={cr} now={now} showChecked={false} />
            {cr.no_longer_changed && (
              <Hint text="Not part of the change that was approved last. Nothing closes it; a human does.">
                <span tabIndex={0} className="relative z-10 inline-flex items-center gap-1.5 text-fg">
                  <Mark kind="need" />
                  not part of the change any more
                </span>
              </Hint>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Outcome({ run, now }: { run: Run; now: number }) {
  if (run.workspace !== undefined && (run.change_requests?.length ?? 0) > 0) return <ChangeRequestList run={run} now={now} />;
  const url = webUrl(run.pr_url);
  if (!url) return run.kind === "ticket" ? <p className="text-muted">No {changeRequestWords(run.forge).long} recorded.</p> : null;
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
      <ExternalLink url={url}>{prLabel(url, run.forge)}</ExternalLink>
      <PrStatus run={run} now={now} showChecked={false} />
    </p>
  );
}

export function DeliveredRow({ run, now, project }: { run: Run; now: number; project: Project | null | undefined }) {
  const done = run.workspace === undefined ? run.pr_state === "merged" || run.pr_state === "closed" : changeRequestsDone(run);
  return (
    <article className="relative -mx-2 rounded-md px-2 py-2 hover:bg-hover" data-run-id={run.id} data-finished={done || undefined}>
      <div className="flex items-baseline gap-3">
        <a href={hasAutomaticMerge(run) ? runTabHref(run.id, "evaluate") : runHref(run.id)} className={cn("block min-w-0 flex-1 truncate font-semibold", done ? "text-muted" : "text-ink", COVER)}>
          <RunName run={run} />
        </a>
        <When words="Created" at={run.created_at} now={now} />
      </div>
      <Where run={run} project={project} />
      <Outcome run={run} now={now} />
      <RunMarks run={run} />
    </article>
  );
}
