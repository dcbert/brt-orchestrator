import { hasNoPlan, ACTIVITY_RUN_STATES, hasAutomaticMerge, isVerifyOnly, revertText, revertsEarlier, ticketLabel, type PlanState, type Run, type Usage } from "@brt/protocol";
import { ArrowLeftIcon, BoxIcon, ChartColumnIcon, ChevronDownIcon, ListChecksIcon, ScrollTextIcon, ShieldBanIcon, WorkflowIcon, type LucideIcon } from "lucide-react";
import { lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { otherAgent } from "../../agents/title.ts";
import { mergeHistory, NO_PERSON_APPROVED } from "../../auto-delivery/merge.ts";
import { planAction, hasChangeRequest, needsYou, needsYouWhy, runTitle, workedMs } from "../../board/model.ts";
import { personText, runPeople } from "../../people/model.ts";
import { cleanText } from "../../auto-delivery/text.ts";
import { presetLabel } from "../../presets/model.ts";
import { Tabs as TabsPrimitive } from "radix-ui";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Panel } from "../../components/app/panel.tsx";
import { FactList, type Fact as DetailFact } from "../../components/app/fact-list.tsx";
import { Mark, SettledMarks } from "../../components/app/mark.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { Tabs, TabsContent } from "../../components/ui/tabs.tsx";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { isUnknownEvent, type FeedEvent } from "../../feed/feed-event.ts";
import { useMachineName } from "../../fleet/useMachineName.ts";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { COST_NOT_COUNTED, TURN_NOT_COUNTED, agoLong, atLeast, cost, duration, incompleteNote, sentence, shownFolder, tokens, turnOpen, withOpenTurn } from "../../format.ts";
import { createGraphBuilder } from "../../graph/build.ts";
import { cn } from "../../lib/utils.ts";
import { stationName, stationNow, stationsOf } from "../../line/model.ts";
import { buildStageTimeline } from "../../pipeline/build.ts";
import { buildTimeline, cursorAt } from "../../replay/clock.ts";
import { navigate, replaceHash, runHref, runTabHref, type RunTab } from "../../route.ts";
import { queueAction } from "../../fleet/queue-action.ts";
import { queuePositions } from "../../fleet/queue.ts";
import { buildTranscript, shortSha } from "../../transcript/build.ts";
import { LookMark, MergeMarks } from "../auto-delivery/Marks.tsx";
import { LazyBoundary } from "../shared/LazyBoundary.tsx";
import { DrillDown } from "../graph/DrillDown.tsx";
import { useFollowScroll } from "./follow.ts";
import { atWork, SendBackContext, useFocusAfterMove, useFollowWork } from "./follow-work.ts";
import { DenialsPanel } from "./Denials.tsx";
import { StatsPanel } from "./Stats.tsx";
import { ChangeRequests } from "../shared/ChangeRequests.tsx";
import { mergeReadOf } from "../shared/PrState.tsx";
import { ClaimLine } from "../shared/Claim.tsx";
import { Composer } from "./Composer.tsx";
import { CostLimitFact } from "./CostLimit.tsx";
import { CostComes } from "../shared/openTurnCost.ts";
import { EvaluationView, ReviewView, TicketOf } from "../evaluate/Evaluate.tsx";
import { hasResult } from "../evaluate/result.tsx";
import { Hint } from "../shared/Hint.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { FollowUpLinks } from "./FollowUp.tsx";
import { GatesPanel } from "./Pipeline.tsx";
import { PriorityControl } from "../shared/Priority.tsx";
import { LIVE, ReplayBadge, ReplayBar, useReplayPlayer, type ReplayState } from "../graph/ReplayBar.tsx";
import { AsWritten, Markdown } from "../shared/Markdown.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { PromptAnswer } from "./PromptAnswer.tsx";
import { PlanStatus } from "../plan/PlanStatus.tsx";
import { PlanView } from "../plan/PlanView.tsx";
import { planOf, planOpen, planStage, type PlanStage } from "../../plan/model.ts";
import { useWide } from "../shared/wide.ts";
import { OutputText } from "./tool-body.tsx";
import { usePlanChange } from "../plan/usePlanChange.ts";
import { RunActions } from "./RunActions.tsx";
import { RunLine, STATION_TAB, useRunLine, viewOf } from "./RunLine.tsx";
import { SceneHost } from "../graph/SceneHost.tsx";
import { ActivityLine } from "./RunActivity.tsx";
import { RunProject } from "../shell/ProjectSwitcher.tsx";
import { Count } from "../shared/Count.tsx";
import { useCountTo } from "../shared/useCountTo.ts";
import { AgentBadge, NO_PLAN_LABEL, isFinal, isLive, PresetBadge, StateBadge, TerminalBadge, VerifyBadge } from "../shared/state.tsx";
import { countItems, NewActivityButton, Transcript } from "./Transcript.tsx";
import { useHeaderSize } from "./useHeaderSize.ts";

const NO_EVENTS: readonly FeedEvent[] = [];

const GraphView = lazy(() => import("../graph/GraphView.tsx").then((m) => ({ default: m.GraphView })));

export { composerState } from "./Composer.tsx";

export function RunView({
  runId,
  tab = "transcript",
  node = null,
  tabChosen = true,
}: {
  runId: string;
  tab?: RunTab;
  node?: string | null;
  // false: the URL names no tab, so a ticket run that waits for the human opens on Evaluate.
  tabChosen?: boolean;
}) {
  const store = useFeedStore();
  const run = useFeed((s) => s.runs[runId]);
  const ready = useFeed((s) => s.ready);
  const events = useFeed((s) => s.events[runId] ?? NO_EVENTS);

  useEffect(() => {
    store.watchRun(runId);
    return () => store.unwatchRun(runId);
  }, [store, runId]);

  const plan = useMemo(() => planOf(events), [events]);
  const replayed = useFeed((s) => s.replayed[runId]);
  const stage: PlanStage = run === undefined ? "none" : planStage(run, plan, replayed);

  // Whoever decides on this page stays on the last station: what came of the decision shows there, not another view.
  // An action that gives the run back to the agent ends that: see useFollowWork.
  const decidedOn = useRef<string | null>(null);
  // The same for a plan: the run works again after the decision, and the page says what it does.
  const plannedOn = useRef<string | null>(null);
  // The event of the decision can arrive before the run that works again.
  const goesOn = run?.state === "preparing" || run?.state === "running" || run?.state === "queued" || (run?.state === "needs_input" && run.stage === "prepare");
  // The events of a plan decision can come after the move: until the run waits again, nothing holds the page on the plan.
  const sentBack = useRef(false);
  const moved = useRef(false);
  const staysOnPlan = !tabChosen && plannedOn.current === runId && goesOn;
  // The events come after the run: a plan that shows then still takes its page.
  const shown = run && decidedOn.current === runId && !tabChosen && !planOpen(stage) ? "evaluate" : run && (staysOnPlan ? "prepare" : effectiveTab(run, tab, tabChosen, planOpen(stage)));
  useEffect(() => {
    decidedOn.current = shown === "evaluate" ? runId : null;
    if (!atWork(run?.state)) sentBack.current = moved.current = false;
    // While it loads nothing is known yet that the page should stay for.
    plannedOn.current = !sentBack.current && shown === "prepare" && ((planOpen(stage) && stage !== "loading") || plannedOn.current === runId) ? runId : null;
  }, [shown, runId, stage, run?.state]);
  // After the effect above: what it holds from the view of before the move is released here.
  const { sendBack, went } = useFollowWork(runId, run?.state, moved, () => {
    decidedOn.current = null;
    plannedOn.current = null;
    sentBack.current = moved.current = true;
  });
  useFocusAfterMove(shown, went, moved);

  if (!run || shown === undefined) {
    return ready ? (
      <EmptyState title="Run not found" body={`There is no run with id “${runId}”. It may belong to another server.`}>
        <a href="#/" className="link">
          Back to the overview
        </a>
      </EmptyState>
    ) : (
      <EmptyState title="Loading run…" body="Waiting for the server." />
    );
  }
  return (
    <SendBackContext.Provider value={sendBack}>
      <RunDetail key={run.id} run={run} events={events} tab={shown} node={node} plan={plan} stage={stage} />
    </SendBackContext.Provider>
  );
}

export const waitsForHuman = (run: Run) => run.state === "to_evaluate" || run.state === "needs_attention";

const OUT: ReadonlySet<Run["state"]> = new Set(["delivering", "merging", "delivered"]);

// The tab a run opens on when the URL names none: a run that waits for the person opens on the last station, where its
// decision or its answer is, and a ticket run that is approved or delivered too, where its result is; every other run
// opens on the transcript.
export function effectiveTab(run: Run, tab: RunTab, tabChosen: boolean, planning = false): RunTab {
  // No plan is approved yet: there is nothing to evaluate, and the plan is on the first station.
  if (planning && (!tabChosen || tab === "evaluate")) return "prepare";
  // No session yet: what the run waits for, its task and its setup say more than an empty transcript.
  if (!tabChosen && run.kind !== "terminal" && (run.state === "queued" || run.state === "preparing")) return "prepare";
  if (run.kind === "terminal") return tab === "evaluate" || tab === "gates" || tab === "review" || tab === "prepare" ? "transcript" : tab;
  if (!tabChosen && (waitsForHuman(run) || (run.kind === "ticket" && OUT.has(run.state)))) return "evaluate";
  if (run.kind === "prompt" && (tab === "gates" || tab === "review")) return "transcript";
  return tab;
}

function ticketCode(events: readonly FeedEvent[]): string | null {
  for (const e of events) {
    if (!isUnknownEvent(e) && e.envelope.event.type === "ticket.fetched") return `${e.envelope.event.ticket_key}-${e.envelope.event.number}`;
  }
  return null;
}

// The folder and model of a terminal session, from its first session.started event.
function sessionStart(events: readonly FeedEvent[]): { cwd: string; model: string } | null {
  for (const e of events) {
    if (!isUnknownEvent(e) && e.envelope.event.type === "session.started") return { cwd: e.envelope.event.cwd, model: e.envelope.event.model };
  }
  return null;
}

function latestUsage(run: Run, events: readonly FeedEvent[]): Usage | undefined {
  if (run.usage) return run.usage;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || isUnknownEvent(e)) continue;
    if (e.envelope.event.type === "usage.updated") return e.envelope.event.usage;
  }
  return undefined;
}

const VIEW_LABEL: Record<RunTab, string> = { prepare: "Prepare", transcript: "Transcript", gates: "Check", review: "Review", evaluate: "Evaluate", denials: "Denials", stats: "Stats", graph: "Graph", scene: "Scene" };

// The views that belong to the whole run, and those of a station that this run does not have.
function otherViews(run: Run): RunTab[] {
  const stations = new Set(stationsOf(run).map((s) => STATION_TAB[s.id]));
  const own: RunTab[] = run.kind === "ticket" ? ["transcript", "gates"] : ["transcript"];
  return [...own.filter((t) => !stations.has(t)), "denials", "stats", "graph", "scene"];
}

const tabHref = (run: Run, tab: RunTab, node: string | null) => runTabHref(run.id, tab, node);

function RunDetail({ run, events, tab, node, plan, stage }: { run: Run; events: readonly FeedEvent[]; tab: RunTab; node: string | null; plan: PlanState; stage: PlanStage }) {
  const terminal = run.kind === "terminal";
  // Kept here, so that they outlive the page of the plan: a newer plan can come while another view is open.
  const [read, setRead] = useState<number | null>(null);
  const [asked, setAsked] = useState<number | null>(null);
  const said = usePlanChange(run, plan, stage, tab === "prepare");
  const loaded = useFeed((s) => s.replayed[run.id]) !== undefined;
  const prepared = useMemo(() => preparedOf(events), [events]);
  const [left, setLeft] = useState<RunTab | null>(null);
  if (left !== tab && stationsOf(run).some((s) => STATION_TAB[s.id] === tab)) setLeft(tab);
  // A person who came by a link left no station: then it is the one where the run is.
  const at = stationNow(run)?.id;
  const back = left ?? (at === undefined ? null : STATION_TAB[at]);
  const size = useHeaderSize(tab, !terminal && tab === "evaluate");
  return (
    <TooltipProvider>
      <Tabs value={tab} activationMode="manual" onValueChange={(next) => navigate(tabHref(run, next as RunTab, node))} className="flex h-full min-w-0 flex-col gap-0 bg-floor">
        <header ref={size.header} className="shrink-0" data-compact={size.compact ? "" : undefined}>
          <RunTop run={run} events={events} tab={tab} node={node} prepared={prepared} compact={size.compact} back={back} toggle={size.toggle} />
          {size.compact && tab !== "evaluate" ? <SmallNotice run={run} /> : <Notices run={run} tab={tab} prepared={prepared} stage={stage} />}
        </header>
        <TabsContent value={tab} className="brt-content flex min-h-0 flex-1 flex-col bg-canvas" {...size.watch}>
          {/* The last step of the evaluation still can ask for a person, for the pull request, so that page decides itself. */}
          <SettledMarks value={isFinal(run.state) && tab !== "evaluate"}>
            {tab === "evaluate" ? (
              run.kind === "prompt" ? (
                <PromptAnswer run={run} events={events} />
              ) : (
                <EvaluationView run={run} events={events} />
              )
            ) : tab === "prepare" && stage === "decide" ? (
              <PlanView run={run} events={events} state={plan} base={prepared === null ? null : baseText(prepared.baseRef, prepared.baseSha)} ticket={<PlanTicket run={run} events={events} />} read={read} onRead={setRead} asked={asked} onAsked={setAsked} />
            ) : tab === "prepare" ? (
              <PrepareView run={run} events={events} base={basesOf(prepared)} plan={<PlanStatus run={run} state={plan} stage={stage} />} />
            ) : tab === "gates" ? (
              <GatesPanel events={events} loaded={loaded} />
            ) : tab === "review" ? (
              <ReviewView run={run} events={events} />
            ) : tab === "denials" ? (
              <DenialsPanel events={events} />
            ) : tab === "stats" ? (
              <StatsPanel run={run} events={events} />
            ) : tab === "transcript" ? (
              <>
                <TranscriptPane run={run} events={events} />
                {!terminal && <Composer run={run} unplanned={run.state === "needs_attention" && planOpen(stage)} />}
              </>
            ) : (
              <VisualPane run={run} events={events} tab={tab} node={node} />
            )}
          </SettledMarks>
        </TabsContent>
      </Tabs>
      {run.plan === true && (
        <p className="sr-only" role="status" data-testid="plan-said">
          {said}
        </p>
      )}
    </TooltipProvider>
  );
}

function prepareNote(run: Run, prepared: Prepared | null): string | null {
  if (run.plan === true && run.state === "needs_input") return hasNoPlan(run) ? NO_PLAN_LABEL : "Plan to approve";
  if (prepared === null) return run.state === "preparing" ? "Copies the repo" : null;
  return prepared.repos.length > 1 ? `${prepared.repos.length} repos` : baseText(prepared.baseRef ?? prepared.repos[0]?.baseRef, prepared.baseSha ?? prepared.repos[0]?.baseSha);
}

const OTHER_VIEW: Partial<Record<RunTab, { icon: LucideIcon; hint: string }>> = {
  transcript: { icon: ScrollTextIcon, hint: "What the agent said and did" },
  gates: { icon: ListChecksIcon, hint: "The results of the gates" },
  denials: { icon: ShieldBanIcon, hint: "The calls that the policy refused" },
  stats: { icon: ChartColumnIcon, hint: "The tokens, the cost and the time of this run" },
  graph: { icon: WorkflowIcon, hint: "The agents of this run and their tools, as a graph" },
  scene: { icon: BoxIcon, hint: "The agents of this run, in 3D" },
};

// The views of the whole run, one click away from every station. All of them open in this page.
function OtherViews({ run, tab, node, back }: { run: Run; tab: RunTab; node: string | null; back: RunTab | null }) {
  const denied = run.denied_count ?? 0;
  const views = otherViews(run);
  const station = views.includes(tab) ? stationsOf(run).find((s) => STATION_TAB[s.id] === back) : undefined;
  // The way back is gone after its press, so the focus goes on to the station.
  const went = useRef(false);
  useEffect(() => {
    if (went.current) document.querySelector<HTMLElement>("[data-testid=run-line] [aria-selected=true]")?.focus({ preventScroll: true });
    went.current = false;
  }, [tab]);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 max-sm:w-full sm:ml-auto">
      {station !== undefined && (
        <Button asChild variant="ghost" size="sm" className="max-sm:order-last max-sm:-ml-2.5 max-sm:h-11 pointer-coarse:h-11">
          <a href={tabHref(run, STATION_TAB[station.id], node)} onClick={() => (went.current = true)}>
            <ArrowLeftIcon aria-hidden="true" />
            Back to {station.id === "you" ? `the ${viewOf(run, "you")}` : stationName(station)}
          </a>
        </Button>
      )}
      <TabsPrimitive.List aria-label="Views of the whole run" className="flex max-sm:w-full">
        {views.map((t) => {
          const { icon: Icon, hint } = OTHER_VIEW[t] ?? { icon: ScrollTextIcon, hint: null };
          return (
            <Hint key={t} side="bottom" text={hint}>
              <TabsPrimitive.Trigger value={t} asChild>
                <Button asChild variant="outline" size="sm" className="relative -ml-px rounded-none first:ml-0 first:rounded-l-md last:rounded-r-md focus-visible:z-10 active:bg-raised aria-selected:border-ink aria-selected:bg-ink aria-selected:text-canvas max-sm:h-11 max-sm:flex-1 max-sm:gap-1 max-sm:px-1.5 pointer-coarse:h-11">
                  <a href={tabHref(run, t, node)}>
                    <Icon aria-hidden="true" />
                    <span>{VIEW_LABEL[t]}</span>
                    {t === "denials" && denied > 0 && (
                      <>
                        {" "}
                        <span className="tabular-nums" aria-label={`${denied} denied`}>
                          {denied}
                        </span>
                      </>
                    )}
                  </a>
                </Button>
              </TabsPrimitive.Trigger>
            </Hint>
          );
        })}
      </TabsPrimitive.List>
    </div>
  );
}

// The value of a label-value pair, or null when it is missing or only spaces: such a pair is not shown.
export function known(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

// "main @ 4f2a1c9", or the part that is known, or null.
export function baseText(ref: string | null | undefined, sha: string | null | undefined): string | null {
  const r = known(ref);
  const s = known(sha);
  if (r && s) return `${r} @ ${shortSha(s)}`;
  return r ?? (s ? shortSha(s) : null);
}

interface PreparedRepoView {
  repo: string;
  baseRef: string | null;
  baseSha: string | null;
  fetched: boolean;
}

export interface Prepared {
  baseRef: string | null;
  baseSha: string | null;
  fetched: boolean;
  baseDate?: string | null;
  // Workspace runs: one item per clone. Their base is here; the event's own base is empty.
  repos: PreparedRepoView[];
}

export function preparedOf(events: readonly FeedEvent[]): Prepared | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || isUnknownEvent(e) || e.envelope.event.type !== "workspace.prepared") continue;
    const w = e.envelope.event;
    return {
      baseRef: known(w.base_ref),
      baseSha: known(w.base_sha),
      fetched: w.fetched,
      baseDate: known(w.base_date),
      repos: (w.repos ?? []).map((r) => ({ repo: r.repo, baseRef: known(r.base_ref), baseSha: known(r.base_sha), fetched: r.fetched })),
    };
  }
  return null;
}

// One sentence per clone that is based on its local copy because the remote could not be reached.
export function localCopyWarnings(prepared: Prepared | null): string[] {
  if (!prepared) return [];
  const where = (ref: string | null) => (ref ? `the local copy of ${ref}` : "the local copy");
  if (prepared.repos.length > 0) {
    const local = prepared.repos.filter((r) => !r.fetched);
    if (local.length > 0) return local.map((r) => `Repo ${r.repo} is based on ${where(r.baseRef)}: the remote could not be reached.`);
  }
  return prepared.fetched ? [] : [`Based on ${where(prepared.baseRef)}: the remote could not be reached.`];
}

// A typed task fetches nothing by design, so its local copy is no failure.
export function typedTaskBase(run: Pick<Run, "task">, prepared: Prepared | null): string | null {
  if (run.task === undefined || prepared === null || prepared.fetched) return null;
  const { baseRef, baseSha, baseDate } = prepared;
  const commit = baseSha === null ? "" : ` (commit ${shortSha(baseSha)}${baseDate == null ? "" : ` of ${baseDate}`})`;
  const update = baseRef?.startsWith("origin/") === true ? " For a newer start, run git fetch in the repo on the worker, then start a new run." : "";
  return `Starts from the worker's copy of ${baseRef ?? "the default branch"}${commit}. A typed task fetches nothing.${update}`;
}

const basesOf = (prepared: Prepared | null): DetailFact[] => {
  const local = <span className="ml-0.5 font-sans text-muted"> (local copy)</span>;
  const base = (label: string, ref: string | null, sha: string | null, fetched: boolean) =>
    fact(label, baseText(ref, sha), (v) => (
      <span className="font-mono">
        {v}
        {!fetched && local}
      </span>
    ));
  if (prepared === null) return [];
  return prepared.repos.length > 0 ? prepared.repos.flatMap((r) => base(`Base of ${r.repo}`, r.baseRef, r.baseSha, r.fetched)) : base("Base", prepared.baseRef, prepared.baseSha, prepared.fetched);
};

interface HeaderProps {
  run: Run;
  events: readonly FeedEvent[];
  tab: RunTab;
  node: string | null;
  prepared: Prepared | null;
  // One row: the title, the marks of the stations and the state.
  compact: boolean;
  // The view of the station that a person left for a view of the whole run.
  back: RunTab | null;
  // Given while a person can choose the size.
  toggle: (() => void) | null;
}

function RunTop({ run, events, tab, node, prepared, compact, back, toggle }: HeaderProps) {
  const line = useRunLine(run, events, prepareNote(run, prepared));
  return (
    <div className={cn(compact && "flex items-center gap-x-5 border-b border-line-strong px-6 py-2 max-sm:flex-wrap max-sm:gap-x-3 max-sm:px-4 max-sm:py-1.5")}>
      <RunHeader run={run} events={events} tab={tab} node={node} prepared={prepared} compact={compact} back={back} toggle={toggle} note={line.hereNote} />
      <RunLine run={run} line={line} hrefOf={(t) => tabHref(run, t, node)} compact={compact} className={compact ? "order-2" : undefined} />
    </div>
  );
}

function RunHeader({ run, events, tab, node, prepared, compact, back, toggle, note }: HeaderProps & { note: ReactNode }) {
  // Its page offers Stop itself, so the header does not say it a second time.
  const replayed = useFeed((s) => s.replayed[run.id]);
  const stuck = useMemo(() => planStage(run, planOf(events), replayed) === "stuck", [run, events, replayed]);
  const now = useNow(1000);
  const usage = latestUsage(run, events);
  const ticket = run.kind === "ticket";
  const terminal = run.kind === "terminal";
  const code = useMemo(() => (ticket ? ticketCode(events) : null), [ticket, events]);
  const started = useMemo(() => (terminal ? sessionStart(events) : null), [terminal, events]);
  const folder = known(run.cwd ?? started?.cwd);
  const machineText = useMachineName(run.machine_id) ?? known(run.machine_id) ?? "unassigned";
  const pinnedName = useMachineName(run.pinned_machine_id);
  const pinnedText = known(pinnedName ?? run.pinned_machine_id);
  const queue = useQueuePosition(run);
  const reconnecting = useFeed((s) => s.status === "reconnecting");
  const branch = known(run.branch);
  const label = ticket ? (run.task !== undefined ? "Typed task" : run.ticket ? ticketLabel(run.ticket) : (code ?? "#?")) : null;
  const title = ticket ? (known(run.ticket_title) ?? "") : runTitle(run);

  // Its badge names the delivery, so "Delivered" is not said twice.
  const automatic = run.delivered_by === "auto";
  const preset = presetLabel(run);

  return (
    <div className={compact ? "contents" : "px-6 pt-4 pb-4 max-sm:px-4 max-sm:pt-2 max-sm:pb-3 [@media(max-height:760px)]:pt-1 [@media(max-height:760px)]:pb-2"} data-tab={tab}>
      <div className={compact ? "contents" : "flex items-start justify-between gap-6 max-sm:gap-3"}>
        <h1
          className={compact ? cn("order-1 min-w-0 flex-1 truncate text-title font-bold", !terminal && "max-sm:basis-[calc(100%-3.5rem)]") : cn("line-clamp-2 min-w-0 font-extrabold break-words max-sm:text-lead", title.length > 70 ? "text-lead" : "text-page")}
          data-testid={ticket ? "ticket-title" : "run-title"}
        >
          {label && <span className={cn("font-medium text-muted", title !== "" && "mr-2")}>{label}</span>}
          {label && title !== "" && " "}
          {title}
        </h1>
        {(!terminal || toggle) && (
          <div className={cn("flex shrink-0 items-center gap-2", compact && "order-4 justify-end max-sm:contents sm:min-w-24")}>
            {/* The answer of a prompt run has its own button to end the run. */}
            {!terminal && <RunActions run={run} stop={!(tab === "evaluate" && run.kind === "prompt" && needsYou(run.state)) && !(tab === "prepare" && stuck)} compact={compact} />}
            {toggle && (
              <Hint side="bottom" text={compact ? "Show the stations" : "Hide the stations"}>
                <Button type="button" variant="ghost" size="icon-sm" onClick={toggle} aria-expanded={!compact} aria-label={compact ? "Show the stations" : "Hide the stations"} className={cn("-mr-2", compact && (terminal ? "max-sm:order-4" : "max-sm:order-1"))}>
                  <ChevronDownIcon className={cn("transition-transform", !compact && "rotate-180")} />
                </Button>
              </Hint>
            )}
          </div>
        )}
      </div>
      {compact && (
        <span className={cn("order-3 flex min-w-36 shrink-0 items-center gap-x-2 text-body text-fg max-lg:max-w-56 max-lg:flex-wrap max-sm:max-w-none max-sm:min-w-0 lg:min-w-60", !terminal && "max-sm:flex-1 max-sm:shrink")}>
          {automatic ? <MergeMarks run={run} /> : <StateBadge run={run} />}
          {!terminal && note && <span className="max-w-56 min-w-0 truncate text-muted max-lg:hidden">{note}</span>}
        </span>
      )}
      <div hidden={compact} className="mt-1 flex flex-wrap items-center justify-between gap-x-8 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 text-body text-fg">
          <span className="flex min-w-0 items-center gap-x-2">
            {automatic ? <MergeMarks run={run} /> : <StateBadge run={run} />}
            {!terminal && note && (
              <span aria-hidden="true" className="min-w-0 truncate sm:hidden">
                {note}
              </span>
            )}
          </span>
          {!automatic && <MergeMarks run={run} />}
          {terminal && <TerminalBadge long />}
          {isVerifyOnly(run) ? <VerifyBadge gates={run.verify_gates === true} /> : preset !== null && <PresetBadge name={preset} />}
          <AgentBadge run={run} />
          <dl className="contents">
            <RunProject run={run} />
            <div className="flex min-w-0 items-baseline gap-x-1">
              <dt className="sr-only">Repo</dt>
              <dd className="whitespace-nowrap">{run.repo}</dd>
              {run.state === "queued" && !run.machine_id ? null : <span aria-hidden="true">on</span>}
              <dt className="sr-only">Machine</dt>
              {run.state === "queued" && !run.machine_id ? (
                <dd className="ml-4">
                  {queue ? `waiting, #${queue.position} of ${queue.total} in the queue` : "waiting in the queue"}
                  {pinnedText !== null && <span data-testid="pinned-machine">{`, pinned to ${pinnedText}`}</span>}
                </dd>
              ) : (
                <dd className="whitespace-nowrap">{machineText}</dd>
              )}
            </div>
            {branch && (
              <div className="min-w-0 max-sm:hidden">
                <dt className="sr-only">Branch</dt>
                <dd className="max-w-[16rem] truncate font-mono" data-testid="header-branch">
                  {branch}
                </dd>
              </div>
            )}
            {terminal && folder !== null && (
              <div>
                <dt className="sr-only">Folder</dt>
                <dd className="font-mono whitespace-nowrap">{shownFolder(folder)}</dd>
              </div>
            )}
          </dl>
          <Money run={run} usage={usage} />
          <RunDetails run={run} events={events} usage={usage} now={now} title={label ? `${label} ${title}` : title} prepared={prepared} started={started} folder={folder} />
          {terminal && ACTIVITY_RUN_STATES.has(run.state) && <ActivityLine runId={run.id} now={now} className="max-w-80" testId="header-activity" />}
          {reconnecting && (
            <span className="flex items-center gap-1.5 text-muted" role="status" data-testid="run-reconnecting">
              <SpinnerIcon size={12} aria-hidden="true" />
              Reconnecting…
            </span>
          )}
        </div>
        <OtherViews run={run} tab={tab} node={node} back={back} />
      </div>
    </div>
  );
}

// What the run costs so far, out of its limit. Every other number of the run is in Details and in Stats.
function Money({ run, usage }: { run: Run; usage: Usage | undefined }) {
  const price = useCountTo(usage?.cost_usd_estimate, cost);
  const open = turnOpen(run);
  const counted = price.final !== null && (!open || !!usage?.cost_usd_estimate);
  if (!counted && !open && run.kind !== "ticket") return null;
  return (
    <dl className="flex flex-wrap items-center gap-x-1 tabular-nums" data-testid="live-numbers">
      {counted && (
        <>
          <dt className="sr-only">Cost</dt>
          <dd>
            {atLeast(usage)}~<Count counted={price} />
            <span className="sr-only"> estimate</span>
          </dd>
        </>
      )}
      {run.kind === "ticket" && (
        <>
          <dt className="sr-only">Cost limit</dt>
          <dd>
            <CostLimitFact run={run} spent={counted} />
          </dd>
        </>
      )}
      {open && (
        <>
          <dt className="sr-only">Open turn</dt>
          <dd className="text-muted" data-testid="cost-open-turn">
            {counted ? TURN_NOT_COUNTED : COST_NOT_COUNTED}
          </dd>
        </>
      )}
    </dl>
  );
}

const tokenTotal = (u: Usage) => u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_creation_tokens;
const tokenFigure = (n: number) => tokens({ input_tokens: Math.round(n), output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 })?.replace(/ tokens$/, "") ?? null;

// What a person must not lose from sight while the header is one row: one line, in full when the header is whole.
function SmallNotice({ run }: { run: Run }) {
  const cause = needsYou(run.state) ? needsYouWhy(run).cause : run.state === "failed" ? known(run.attention_reason) : null;
  const automatic = hasAutomaticMerge(run) && !needsYou(run.state) ? (run.delivered_by === "auto" ? NO_PERSON_APPROVED : mergeHistory(run)?.text) : null;
  const text = cause ? `${run.state === "failed" ? "Failed: " : ""}${sentence(cause)}` : (automatic ?? null);
  if (text === null) return null;
  return (
    <p className="flex items-center gap-2 border-b border-line bg-canvas px-6 py-1.5 text-body text-fg max-sm:px-4" data-testid="small-notice">
      {cause && <Mark kind={run.state === "failed" ? "failed" : "need"} />}
      <span className="min-w-0 truncate">
        <IsolatedText value={text} />
      </span>
    </p>
  );
}

// What needs the person, every warning on the run, and where its change request is. Nothing here folds.
function Notices({ run, tab, prepared, stage }: { run: Run; tab: RunTab; prepared: Prepared | null; stage: PlanStage }) {
  const now = useNow(1000);
  const machineText = useMachineName(run.machine_id) ?? known(run.machine_id) ?? "unassigned";
  const ticket = run.kind === "ticket";
  const lines: ReactNode[] = [];

  if (needsYou(run.state)) {
    const why = needsYouWhy(run);
    const full = !ticket && run.attention_reason && run.attention_reason !== why.cause ? run.attention_reason : null;
    const toPlan = planOpen(stage);
    // The page of the plan and the last station say the same thing themselves; only the warnings stay above them.
    const saidBelow = toPlan ? tab === "prepare" : tab === "evaluate" && run.kind !== "terminal";
    const link = toPlan
      ? { href: runTabHref(run.id, "prepare"), text: run.state === "needs_input" ? planAction(run) : "See what you can do" }
      : run.kind !== "terminal" && tab !== "evaluate" && { href: runTabHref(run.id, "evaluate"), text: ticket ? "Open the evaluation" : "Open the answer" };
    if (!saidBelow) {
      lines.push(
        <MarkedLine className="basis-full" key="needs" kind="need" testId="needs-you-line">
          <IsolatedText value={sentence(why.cause ?? "")} className="font-semibold" />
          {full && <IsolatedText value={full} className="ml-1.5" />}
          {link && (
            <a href={link.href} className="ml-3 font-medium whitespace-nowrap link">
              {link.text}
            </a>
          )}
        </MarkedLine>,
      );
    }
    for (const note of why.notes) {
      lines.push(
        <MarkedLine className="basis-full" key={`note-${note}`} kind="need">
          {note}
        </MarkedLine>,
      );
    }
  } else if (run.state === "failed" && known(run.attention_reason)) {
    lines.push(
      <MarkedLine className="basis-full" key="failed" kind="failed" testId="failed-line">
        <span className="font-semibold">Failed:</span> <IsolatedText value={sentence(run.attention_reason ?? "")} />
      </MarkedLine>,
    );
  }

  // The Evaluate tab says it in its own banner.
  const crs = run.change_requests ?? [];
  if (hasAutomaticMerge(run) && run.state !== "needs_attention" && tab !== "evaluate") {
    lines.push(
      <p key="automatic" className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="automatic-line">
        <span className="font-medium text-fg">{run.delivered_by === "auto" ? NO_PERSON_APPROVED : mergeHistory(run)?.text}</span>
        <LookMark run={run} />
        {run.revert !== undefined && <span className="min-w-0 [overflow-wrap:anywhere]">{revertText(run.revert, run.forge, revertsEarlier(run)).title}.</span>}
        {crs.map((cr) => cr.revert !== undefined && <span key={cr.repo} className="min-w-0 [overflow-wrap:anywhere]">{`${cr.repo}: ${revertText(cr.revert, run.forge, revertsEarlier(run, cr.repo)).title}.`}</span>)}
        <a href={runTabHref(run.id, "evaluate")} className="font-medium whitespace-nowrap link">
          Open the evidence
        </a>
      </p>,
    );
  }

  // The evidence of a ticket run lists it as a problem.
  const typedBase = typedTaskBase(run, prepared);
  if (typedBase !== null && tab !== "evaluate") {
    lines.push(
      <p className="basis-full" key="typed-base" data-testid="typed-base">
        {typedBase}
      </p>,
    );
  }
  for (const warning of (ticket && tab === "evaluate") || typedBase !== null ? [] : localCopyWarnings(prepared)) {
    lines.push(
      isFinal(run.state) ? (
        <p className="basis-full" key={warning} data-testid="local-copy">
          {warning}
        </p>
      ) : (
        <MarkedLine className="basis-full" key={warning} kind="need" testId="local-copy">
          {warning}
        </MarkedLine>
      ),
    );
  }

  if (run.kind === "terminal") {
    lines.push(
      <p key="terminal" className="text-muted" data-testid="read-only-line">
        A person started this session in a terminal on {machineText}. The orchestrator only watches it.
      </p>,
    );
  }

  // The last station shows them itself, with the result.
  if (hasChangeRequest(run) && !(tab === "evaluate" && hasResult(run))) lines.push(<ChangeRequests key="cr" run={run} now={now} />);

  if (run.kind === "ticket") lines.push(<FollowUpLinks key="follow-up" run={run} />);
  // The last station has it under its steps, where nothing moves when it goes.
  if (!(tab === "evaluate" && run.kind === "ticket")) lines.push(<ClaimLine key="claim" run={run} now={now} />);
  return (
    <div className="bg-canvas text-body text-fg">
      <div className="flex flex-wrap items-baseline gap-x-8 gap-y-1.5 border-b border-line px-6 pt-4 pb-3 empty:hidden max-sm:px-4">{lines}</div>
    </div>
  );
}

// A detail row, or nothing when its value is not known.
const fact = (label: string, value: string | null | undefined, render: (v: string) => ReactNode = (v) => v, testId?: string): DetailFact[] => {
  const v = known(value);
  return v === null ? [] : [{ label, value: render(v), ...(testId ? { testId } : {}) }];
};

// Setup and history of the run, one click away: model, base, run id, times, the token split, labels.
function startedByText(run: Run): string {
  if (run.schedule !== undefined) return `schedule “${cleanText(run.schedule.name)}”${run.started_by === undefined ? "" : `, run now by ${personText(run.started_by)}`}`;
  return `${personText(run.started_by)}${run.started_through === "mcp" ? ", through MCP" : ""}`;
}

function RunDetails({
  run,
  events,
  usage,
  now,
  title,
  prepared,
  started,
  folder,
}: {
  run: Run;
  events: readonly FeedEvent[];
  usage: Usage | undefined;
  now: number;
  title: string;
  prepared: Prepared | null;
  started: { cwd: string; model: string } | null;
  folder: string | null;
}) {
  const model = run.kind === "terminal" ? (run.model ?? started?.model) : (known(run.model) ?? "default");
  const people = useMemo(() => runPeople(events), [events]);
  const person = (v: string) => <span className="[overflow-wrap:anywhere]">{v}</span>;
  const mono = (v: string) => <span className="font-mono break-all">{v}</span>;
  const worked = workedMs(run, now);
  const time = worked ?? (isLive(run.state) ? now : Date.parse(run.updated_at)) - Date.parse(run.started_at ?? run.created_at);
  const price = cost(usage?.cost_usd_estimate);
  const amount = price === null ? null : `${atLeast(usage) || "about "}${price}, an estimate and not a bill${usage?.incomplete ? `. ${incompleteNote(run)}` : ""}`;
  const costFact = withOpenTurn(amount, turnOpen(run), usage?.cost_usd_estimate);
  const forgeRead = [run.pr_checked_at, mergeReadOf(run, run.merge)?.checked_at, ...(run.change_requests ?? []).flatMap((cr) => [cr.checked_at, mergeReadOf(run, cr.merge)?.checked_at])].flatMap((at) => at ?? []).sort().at(-1);
  const facts: DetailFact[] = [
    ...fact("Title", title, (v) => <span className="break-words">{v}</span>),
    ...fact("Run", run.id, (v) => <span className="font-mono">{v}</span>, "detail-run-id"),
    ...fact("Agent", otherAgent(run)),
    ...fact("Model", model, (v) => <span className="font-mono">{v}</span>),
    ...basesOf(prepared),
    ...fact("Branch", run.branch, mono, "detail-branch"),
    ...fact("Folder", folder, mono),
    ...(time >= 1000 ? [{ label: worked !== undefined ? "Working time" : "Duration", value: <span className="tabular-nums">{duration(time)}</span> }] : []),
    { label: "Created", value: `${agoLong(run.created_at, now)} (${duration(Math.max(0, now - Date.parse(run.created_at)))} since creation)` },
    // A person in a terminal started it, and the runner does not say who.
    ...(run.kind === "terminal" ? [] : fact("Started by", startedByText(run), person, "detail-started-by")),
    ...(people.evaluated === null ? [] : fact("Last evaluation by", personText(people.evaluated.by), person, "detail-evaluated-by")),
    ...(people.stopped === null ? [] : fact("Stopped by", personText(people.stopped.by), person, "detail-stopped-by")),
    ...fact("Labels", run.labels.filter((l) => known(l) !== null).join(", "), (v) => <span className="font-mono">{v}</span>),
    ...(usage
      ? [
          {
            label: "Tokens",
            value: (
              <span className="tabular-nums">
                {atLeast(usage)}
                {tokenFigure(tokenTotal(usage))}
              </span>
            ),
          },
          {
            label: "Token split",
            value: (
              <span className="tabular-nums" data-testid="token-split">
                input {usage.input_tokens}, output {usage.output_tokens}, cache read {usage.cache_read_tokens}, cache write {usage.cache_creation_tokens}
              </span>
            ),
          },
        ]
      : []),
    ...(costFact === null ? [] : [{ label: "Cost", value: costFact }]),
    ...(forgeRead === undefined ? [] : [{ label: "Forge read", value: agoLong(forgeRead, now) }]),
    ...(isVerifyOnly(run)
      ? [{ label: "Verify only", value: `The session is read-only, and nothing is fixed or delivered.${run.verify_gates === true ? " The gates run once on the base." : ""}` }]
      : []),
    ...fact("Continues", run.continues_run_id, (v) => (
      <a href={runHref(v)} className="font-mono link" data-testid="continues-run">
        {v}
      </a>
    )),
  ];
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="link" size="xs" className="px-0" data-testid="run-details">
          Details
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-(--radix-popover-content-available-height) w-[30rem] max-w-[calc(100vw-2rem)] overflow-y-auto p-5" aria-label="Details of the run">
        <FactList facts={facts} />
      </PopoverContent>
    </Popover>
  );
}

function useQueuePosition(run: Run): { position: number; total: number } | null {
  const runs = useFeed((s) => s.runs);
  return useMemo(() => {
    if (run.state !== "queued") return null;
    const { positions, total } = queuePositions(Object.values(runs));
    const position = positions.get(run.id);
    return position === undefined ? null : { position, total };
  }, [runs, run.id, run.state]);
}

function QueuedPanel({ run }: { run: Run }) {
  const queue = useQueuePosition(run);
  const machines = useFeed((s) => s.machines);
  const [how, setHow] = useState(false);
  const action = queueAction(run, Object.values(machines));
  const reason = known(run.queued_reason);
  return (
    <section className="space-y-3 text-body" data-testid="queued-panel">
      <div className="space-y-1">
        <h2 className="text-lead font-bold">Waiting in the queue{queue && `, #${queue.position} of ${queue.total}`}</h2>
        <p className="max-w-prose [overflow-wrap:anywhere] text-ink" data-testid="queued-reason">
          <IsolatedText value={reason === null ? "Waiting for a machine that can take it." : `${sentence(reason).replace(/\.$/, "")}.`} />
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {action && (
          <Button asChild>
            <a href={action.href}>{action.label}</a>
          </Button>
        )}
        <PriorityControl run={run} />
      </div>
      <Disclosure label="How the queue works" open={how} onOpenChange={setHow}>
        <p className="max-w-prose text-muted">
          Runs get a machine by priority, then oldest first. The machine must be online, enabled, not draining, have the repo <span className="font-mono text-fg">{run.repo}</span>
          {run.labels.length > 0 && (
            <>
              {" "}and the label{run.labels.length === 1 ? "" : "s"} <span className="font-mono text-fg">{run.labels.join(", ")}</span>
            </>
          )}
          , and have a free slot. A run limit of the repo or the project in Settings counts too. Nothing runs until then.
        </p>
      </Disclosure>
    </section>
  );
}

function PreparingLine({ run, ready }: { run: Run; ready: boolean }) {
  const name = useMachineName(run.machine_id) ?? run.machine_id ?? "the machine";
  return (
    <div className="mt-4 flex flex-wrap items-center gap-2 text-body text-fg" data-testid="preparing">
      <SpinnerIcon size={13} />
      {ready ? `Starting the session on ${name}…` : `Preparing the workspace on ${name}…`}
      {!ready && <span className="text-muted">The runner makes the run's own copy of the repo; the session starts after it.</span>}
    </div>
  );
}

// What the run was asked for, and the machine, base and branch it got. The place of a run that has not started.
function PrepareView({ run, events, base, plan }: { run: Run; events: readonly FeedEvent[]; base: readonly DetailFact[]; plan: ReactNode }) {
  const machine = useMachineName(run.machine_id) ?? known(run.machine_id);
  const preset = presetLabel(run);
  const facts: DetailFact[] = [
    { label: "Repo", value: run.repo },
    ...(machine === null ? [] : [{ label: "Machine", value: machine }]),
    ...base,
    ...fact("Branch", run.branch, (v) => <span className="font-mono break-all">{v}</span>),
    ...fact("Agent", otherAgent(run)),
    ...fact("Model", run.model, (v) => <span className="font-mono">{v}</span>),
    ...(preset === null ? [] : [{ label: "Preset", value: <IsolatedText value={preset} /> }]),
  ];
  const baseline = useMemo(() => buildStageTimeline(events, run.state).find((s) => s.stage === "baseline")?.attempts.at(-1), [events, run.state]);
  if (baseline !== undefined) {
    const said = baseline.status === "running" ? "The gates run on the base commit now." : baseline.status === "passed" ? "The gates ran on the base commit." : baseline.status === "failed" ? "Failed" : "Not run";
    facts.push({ label: "Baseline", value: <span className="[overflow-wrap:anywhere]">{said}{baseline.reason ? ` ${baseline.reason}` : ""}</span> });
  }
  const wide = useWide();
  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto" data-testid="prepare">
      <div className="w-full max-w-6xl space-y-8 px-6 py-6 max-sm:px-4 min-[1680px]:max-w-[160rem]">
        {run.state === "queued" && <QueuedPanel run={run} />}
        {run.state === "preparing" && <PreparingLine run={run} ready={preparedOf(events) !== null} />}
        {plan}
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-x-14 gap-y-8 min-[1000px]:grid-cols-[minmax(0,1fr)_24rem] min-[1680px]:grid-cols-[minmax(0,52rem)_minmax(0,1fr)]">
          {run.kind === "ticket" ? (
            <TicketOf run={run} events={events} />
          ) : (
            <section className="space-y-2">
              <h2 className="text-title font-bold">Prompt</h2>
              <AsWritten texts={[run.prompt ?? ""]}>
                <Markdown by="person" size="read" text={run.prompt ?? ""} />
              </AsWritten>
            </section>
          )}
          <div className="min-w-0 space-y-6 min-[1000px]:col-start-2">
            <Panel title="Setup" level={2}>
              <FactList facts={facts} />
            </Panel>
            {wide && <PrepareOutputs events={events} />}
          </div>
        </div>
      </div>
    </div>
  );
}

// What the setup and the checks of the base commit wrote, which else is only in the Build view.
function PrepareOutputs({ events }: { events: readonly FeedEvent[] }) {
  const ran = useMemo(
    () =>
      buildTranscript(events).flatMap((i) =>
        i.kind === "setup"
          ? [{ key: i.key, name: i.cmd, facts: `${i.ok ? "done" : "failed"}, ${duration(i.durationMs)}`, text: i.outputTail }]
          : i.kind === "gate" && i.result.round === 0
            ? [{ key: i.key, name: `${i.result.repo === undefined ? "" : `${i.result.repo}: `}${i.result.gate_id}`, facts: `base commit, ${i.result.status}, ${duration(i.result.duration_ms)}`, text: [i.result.error, i.result.output_tail].filter(Boolean).join("\n") }]
            : [],
      ),
    [events],
  );
  return ran.map((r) => (
    <Panel key={r.key} level={2} title={<span className="font-mono">{r.name}</span>} aside={<span>{r.facts}</span>}>
      {r.text.trim() === "" ? <p className="text-body text-muted">No output.</p> : <OutputText text={r.text} className="overflow-hidden rounded-md bg-raised" />}
    </Panel>
  ));
}

function PlanTicket({ run, events }: { run: Run; events: readonly FeedEvent[] }) {
  const [open, setOpen] = useState(false);
  if (useWide()) return <TicketOf run={run} events={events} />;
  return (
    <Disclosure label={run.task !== undefined ? "Show the task" : "Show the ticket"} open={open} onOpenChange={setOpen}>
      <TicketOf run={run} events={events} />
    </Disclosure>
  );
}

function TranscriptPane({ run, events }: { run: Run; events: readonly FeedEvent[] }) {
  const items = useMemo(() => buildTranscript(events), [events]);
  const scroll = useFollowScroll(items);
  // What happens now, as the last thing of the text.
  const now =
    run.state === "preparing" ? (
      <PreparingLine run={run} ready={items.some((i) => i.kind === "workspace")} />
    ) : run.state === "running" && items.length > 0 ? (
      <div className="mt-4 flex items-center gap-2 text-body text-fg" data-testid="working">
        <SpinnerIcon size={13} />
        {run.kind === "terminal" ? "Watching. The session is open in the terminal." : "Working…"}
      </div>
    ) : null;

  return (
    <div className="relative min-h-0 flex-1 [container-type:size]">
      <div ref={scroll.ref} onScroll={scroll.onScroll} className="relative isolate h-full overflow-y-auto" data-testid="transcript">
        <div className="w-full px-6 pt-3 pb-8 max-sm:px-4 [&>:not(:has([data-chapter]),[data-wide])]:max-w-4xl">
          {run.state === "queued" && (
            <div className="mb-6">
              <QueuedPanel run={run} />
            </div>
          )}
          {items.length === 0 ? (
            run.state === "queued" || run.state === "preparing" ? null : (
              <div className="flex items-center gap-2 py-10 text-body text-muted">
                {isLive(run.state) ? <SpinnerIcon size={15} /> : null}
                {isLive(run.state) ? (run.kind === "terminal" ? "Watching. No event from the session yet." : "Waiting for the session to start…") : "No events recorded for this run."}
              </div>
            )
          ) : (
            <Transcript items={items} live={isLive(run.state) || needsYou(run.state)} runId={run.id} runKind={run.kind} turnOpen={turnOpen(run)} tail={now} />
          )}
          {items.length === 0 && now}
        </div>
      </div>
      <NewActivityButton count={countItems(items)} following={scroll.following} onFollow={scroll.follow} />
    </div>
  );
}

function VisualPane({ run, events, tab, node }: { run: Run; events: readonly FeedEvent[]; tab: RunTab; node: string | null }) {
  const [replay, setReplay] = useState<ReplayState>(LIVE);
  const timeline = useMemo(() => buildTimeline(events), [events]);
  useReplayPlayer(timeline, replay, setReplay);
  const upTo = replay.live ? null : cursorAt(timeline, replay.t);
  const visible = useMemo(() => (upTo === null ? events : events.filter((e) => e.cursor <= upTo)), [events, upTo]);
  const build = useMemo(() => createGraphBuilder(), []);
  const graph = useMemo(() => build(visible), [build, visible]);
  const select = useCallback((id: string | null) => replaceHash(runHref(run.id, { tab, node: id })), [run.id, tab]);

  return (
    <CostComes.Provider value={run.kind !== "terminal"}>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1">
          <div className="relative min-w-0 flex-1">
            {tab === "graph" ? (
              <LazyBoundary what="The graph" fallback={<p className="grid h-full place-items-center text-body text-muted">Loading the graph…</p>} >
                <GraphView graph={graph} selectedId={node} onSelect={select} />
              </LazyBoundary>
            ) : (
              <SceneHost graph={graph} selectedId={node} onSelect={select} onUseGraph={() => navigate(runHref(run.id, { tab: "graph", node }))} />
            )}
            {!replay.live && <ReplayBadge t={replay.t} onLive={() => setReplay({ ...replay, live: true, playing: false })} />}
          </div>
          {node && (
            <aside className="w-[min(460px,42%)] shrink-0 border-l border-line">
              <DrillDown
                events={visible}
                graph={graph}
                agent={run.agent}
                nodeId={node}
                onClose={() => select(null)}
                onSelect={select}
                {...(replay.live ? {} : { now: replay.t })}
              />
            </aside>
          )}
        </div>
        <ReplayBar timeline={timeline} state={replay} onChange={setReplay} />
      </div>
    </CostComes.Provider>
  );
}

export function EmptyState({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <div className="grid h-full place-items-center px-6">
      <div className="max-w-md text-center">
        <h1 className="text-lead font-bold">{title}</h1>
        <p className="mt-2 text-body text-muted">{body}</p>
        {children && <div className="mt-4 text-body">{children}</div>}
      </div>
    </div>
  );
}
