import { hasAutomaticMerge, isVerifyOnly, type AutoDeliveryActor, type EvidencePack, type Run } from "@brt/protocol";
import { turnOpen } from "../../format.ts";
import { Fragment, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isMixed, repoStates } from "../../auto-delivery/repos.ts";
import { SettledMarks } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { cn } from "../../lib/utils.ts";
import { changeSummary, emptyChange, isWorkspacePack, noChangeText, sizeOnly } from "../../pipeline/evidence.ts";
import { matchPatch, safeName, splitPatch } from "../../pipeline/patch.ts";
import { runTabHref } from "../../route.ts";
import { checkItems } from "./checkItems.ts";
import { ArrowLeftIcon } from "lucide-react";
import { AfterAnswers } from "./after-answers.tsx";
import { BlockerItem, DecisionItem, type SavePath } from "./answer.tsx";
import { ChangeCard, FileName, FileView, RepoChanges } from "./change.tsx";
import { fileSource } from "./file-body.tsx";
import { DecisionBar, DecisionPanel } from "./decision.tsx";
import {
  FactsSection,
  FindingsSection,
  GatesSection,
  ReportSection,
  TicketSection,
} from "./details.tsx";
import { useDraft } from "./draft.ts";
import { useMediaQuery } from "../shared/useMediaQuery.ts";
import { useWide } from "../shared/wide.ts";
import { ItemSide, hasSide, type SideOf } from "./item-side.tsx";
import {
  blockerAnswer,
  blockersOf,
  changesOf,
  checksLine,
  contentHash,
  decisionKey,
  decisionsOf,
  filesOf,
  firstStop,
  gatesProblem,
  isWorking,
  hasSession,
  missingProof,
  answeredBlocker,
  writtenChanges,
  nextStop,
  openForApproval,
  staleNotes,
  type PathDraft,
  type Stop,
} from "./path.ts";
import { entryMark, withReopened } from "./kept-answer.tsx";
import { PlanAndChange, PlanAnswerNote } from "./plan-change.tsx";
import { GATES_ROW, ProblemItem } from "./problem.tsx";
import { Leaf, Steps, type PointLeaf } from "./steps.tsx";
import {
  NO_LINES,
  RevealContext,
  canDecide,
  plural,
  scrollToId,
  shownLines,
  type Reveal,
} from "./shared.tsx";
import { hasResult, Result, resultLine, ResultTitle } from "./result.tsx";
import { TryIt, hasTryIt } from "./try.tsx";
import { BAR_TITLE_ID, RefreshingLine, settleAll, subjectOf, useOnScreen } from "./confirm.tsx";
import { useNow } from "../../feed/react.tsx";
import { ClaimLine, ClaimMark } from "../shared/Claim.tsx";
import { LazyBoundary } from "../shared/LazyBoundary.tsx";
import { isFinal } from "../shared/state.tsx";
import { missingReview } from "./review-state.ts";
import { AgentText, Shown, visible, visibleDeep } from "./shown.tsx";
import { Verdict, gatesState } from "./verdict.tsx";
import { hasChangeRequest } from "../../board/model.ts";
import { WARNINGS_ID, Warnings, buildWarnings, groupOf, NOTHING_OPEN, openCount, openText, type Warning } from "./warnings.tsx";

// Loaded only for a run that waits with a recorded decision.
const WhyWaits = lazy(() => import("../auto-delivery/WhyWaits.tsx").then((m) => ({ default: m.WhyWaits })));

// Loaded only for a run that was delivered without a person.
const RepoStates = lazy(() => import("../auto-delivery/RepoStates.tsx").then((m) => ({ default: m.RepoStates })));
const AutomaticEvidence = lazy(() => import("../auto-delivery/AutomaticEvidence.tsx").then((m) => ({ default: m.AutomaticEvidence })));

// Loaded only for a run whose base branch moved during its automatic delivery.
const BaseMerges = lazy(() => import("../auto-delivery/BaseMerges.tsx").then((m) => ({ default: m.BaseMerges })));

const FILE_TARGET = /^(.*-file-\d+)(?:-L(\d+))?$/;
// Views that fill the sheet by themselves: two texts, a table or code.
const FULL: ReadonlySet<string> = new Set(["report", "plan", "checks", "all-files"]);
// Up to this width the list and the item do not fit side by side.
const SLIM = "(max-width: 820px)";

function Claimed({ run }: { run: Run }) {
  const now = useNow(1000);
  return <ClaimLine run={run} now={now} />;
}

// The item that holds the target of a "Show" link.
export function itemOf(target: string): string | undefined {
  const file = FILE_TARGET.exec(target)?.[1];
  if (file !== undefined) return `file:${file}`;
  if (target === "evidence-review" || target === "evidence-gates" || target === WARNINGS_ID) return "checks";
  if (target === "evidence-report") return "report";
  return target === "evidence-change" ? "all-files" : undefined;
}

// The evidence can be many Tab presses long; the decision comes after all of it.
function SkipToDecision({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" variant="default" onClick={onClick} className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50">
      Skip to the decision
    </Button>
  );
}

export function EvaluationScroll({ children }: { children: ReactNode }) {
  return (
    <div
      className="relative min-h-[max(240px,30vh)] flex-1 overflow-y-auto bg-floor max-md:min-h-30"
      data-testid="evaluation-scroll"
    >
      <div className="w-full max-w-[1500px] space-y-6 px-6 py-6 max-md:px-4">
        {children}
      </div>
    </div>
  );
}

function useFileList(onTarget: (target: string) => void): Reveal {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setOpened((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const setOpen = useCallback((ids: readonly string[], open: boolean) => {
    setOpened((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (open) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);
  return useMemo(() => ({ opened, toggle, setOpen, reveal: onTarget }), [opened, toggle, setOpen, onTarget]);
}

const without = <T,>(all: Record<string, T> | undefined, key: string): Record<string, T> => Object.fromEntries(Object.entries(all ?? {}).filter(([k]) => k !== key));

// The path of the decision: the steps beside one item. What needs an answer comes first, then what to read, then the
// decision. The actions are in a bar under the item, only in the last step.
export function Evidence({
  run,
  pack,
  approvedBy,
  refreshing,
  loading,
  head,
}: {
  run: Run;
  pack: EvidencePack;
  approvedBy?: AutoDeliveryActor | undefined;
  refreshing: boolean;
  loading: boolean;
  // Shown above the evidence, given the warnings of the pack.
  head: (warnings: readonly Warning[]) => ReactNode;
}) {
  const diff = pack.diff;
  const matched = useMemo(
    () => (diff ? matchPatch(diff.files, splitPatch(diff.patch)) : null),
    [diff],
  );
  const shown = useMemo(() => shownLines(pack), [pack]);
  const items = useMemo(
    () => checkItems(pack, (id) => shown.get(id) ?? NO_LINES, run.forge),
    [pack, shown, run.forge],
  );
  const built = useMemo(
    () => buildWarnings(run, pack, items, matched),
    [run, pack, items, matched],
  );
  const missing = missingReview(run, pack);
  // For the parts that only show it. What is sent back is read from `pack`.
  const said = useMemo(() => visibleDeep(pack), [pack]);
  const open = canDecide(run);
  const [draft, changeDraft] = useDraft(run.id);
  const path: PathDraft = draft.path ?? {};
  const subject = subjectOf(pack);
  const seen = new Set(path.seenFor === subject ? path.seen : []);
  const save: SavePath = (part) => changeDraft((now) => ({ path: { ...now.path, ...(typeof part === "function" ? part(now.path ?? {}) : part) } }));

  const reopened = path.reopened;
  const decisions = useMemo(() => decisionsOf(pack, open ? reopened : []), [pack, open, reopened]);
  const warnings = useMemo(() => withReopened(built, decisions), [built, decisions]);
  const blockers = useMemo(() => blockersOf(pack), [pack]);
  const files = useMemo(() => filesOf(pack), [pack]);
  const gateText = gatesProblem(run, pack);
  // Every row of the evaluation. The gates are a problem of their own, which the evidence does not list as a warning.
  const all: Warning[] = [...(gateText !== null ? [{ key: GATES_ROW, kind: "gates", tone: gatesState(pack).tone === "danger" ? "failed" : "attention", name: visible(gateText), body: visible(gateText) } satisfies Warning] : []), ...warnings];
  // An id from the words of the row, not from its place in the list: another row must not take over what was opened.
  const ids = new Map<string, number>();
  const pointId = (w: Warning) => {
    if (w.key === GATES_ROW) return "point:gates";
    const id = `point:${w.key.startsWith("item-") ? w.kind : w.key}:${contentHash(JSON.stringify([w.name, w.detail, w.key === "problems" ? pack.report_problems : null]))}`;
    const before = ids.get(id) ?? 0;
    ids.set(id, before + 1);
    return before === 0 ? id : `${id}:${before}`;
  };
  const problems = all.filter((w) => groupOf(w) === "problems").map((w) => ({ id: pointId(w), name: w.name ?? w.key, warning: w }));
  const questions = [...decisions.map((d) => ({ id: d.id, name: d.short ?? d.text, mark: entryMark(d) })), ...blockers.map((b) => ({ id: b.id, name: b.name }))];
  // The change and the report that a "Seen" and a change for a problem belong to.
  const on = contentHash(JSON.stringify([subject, pack.report ?? null]));
  const wantedFor = (id: string): string | undefined => (path.problems?.[id]?.on === on ? path.problems[id]?.text : undefined);
  const changes = changesOf(open ? decisions : [], open ? blockers : [], open ? path : {}, subject, on);
  const rows = open ? openForApproval(all, decisions, blockers, path, subject, draft.text, on) : all;
  const count = openCount(rows);
  const stale = open ? staleNotes(decisions, blockers, path, subject, on) : [];

  // What "opened" is kept by: the id and, where the words under it can change, those words.
  const seenKey = (id: string): string => {
    if (id === "report") return `report:${contentHash(JSON.stringify(pack.report ?? null))}`;
    if (id === "plan") return `plan:${contentHash(JSON.stringify([subject, pack.report ?? null, pack.review ?? null]))}`;
    // The same words can stand for other failures in the next round.
    if (id.startsWith("point:")) return `${id}:${contentHash(JSON.stringify([id === "point:gates" ? gateText : null, pack.latest?.round ?? null]))}`;
    const d = decisions.find((x) => x.id === id);
    return d ? `${id}:${contentHash(JSON.stringify([d.open?.report ?? d.answered?.report, d.text, d.short]))}` : id;
  };
  const settled = new Set(path.settledFor === on ? path.settled : []);
  const isSettled = (id: string) => settled.has(seenKey(id)) || (wantedFor(id) ?? "").trim() !== "";
  const points: PointLeaf[] = problems.map((p) => ({ id: p.id, name: p.name, failed: p.warning.tone === "failed" }));
  const asked = (id: string, name: string, done: boolean): Stop => ({ id, name, question: true, done });
  const read = (id: string, name: string): Stop => ({ id, name, question: false, done: seen.has(seenKey(id)) });
  const stops: Stop[] = [
    ...decisions.map((d): Stop => {
      if (d.kept) return { id: d.id, name: d.short ?? d.text, question: false, done: true };
      if (!d.answered && !(open && d.open)) return read(d.id, d.short ?? d.text);
      return asked(d.id, d.short ?? d.text, d.answered !== undefined || (d.open !== undefined && (path.changes?.[decisionKey(d.open)] ?? "").trim() !== ""));
    }),
    ...blockers.map((b): Stop => (open ? asked(b.id, b.name, answeredBlocker(blockerAnswer(path, b.sent.fix, subject))) : read(b.id, b.name))),
    ...points.map((p): Stop => (open ? { id: p.id, name: p.name, question: false, done: isSettled(p.id) } : read(p.id, p.name))),
    read("report", "Ticket and report"),
    ...(pack.plan_step === undefined ? [] : [read("plan", "Plan and change")]),
    ...files.map((f) => read(`file:${f.id}`, f.path)),
  ];

  const slim = useMediaQuery(SLIM, false);
  const roomy = useWide();
  // What a place was chosen on. A place from before another round, another change or another report is forgotten.
  const place = contentHash(JSON.stringify([open, subject, pack.report ?? null, pack.latest?.round, Math.max(0, ...(pack.decisions ?? []).map((d) => d.report))]));
  const stored = path.atFor === place ? path.at : undefined;
  // null: nobody chose a place, as while a person watches a run that still works.
  // After a delivery that failed the page opens on it, not on what was read before the approval.
  const begin = run.stage === "deliver" ? "decide" : firstStop(stops);
  const [picked, setPicked] = useState<string | null>(() => stored ?? (open ? begin : null));
  // A run that has its result opens on it, also where the list and the item do not fit side by side.
  const [opened, setOpened] = useState(() => hasResult(run));
  const known = picked !== null && (picked === "decide" || picked === "checks" || picked === "all-files" || stops.some((s) => s.id === picked));
  const current = known ? picked : open ? begin : "decide";
  const list = slim && !opened;
  const onPath = useRef<string | null>(null);
  onPath.current = stops.some((s) => s.id === current) ? current : onPath.current;
  const [chosenOn, setChosenOn] = useState({ place, open });
  if (chosenOn.place !== place) {
    setChosenOn({ place, open });
    // Left the deciding states, or came back to them: the next place is the first open question.
    if (chosenOn.open !== open) setPicked(null);
    else if (open) {
      const question = stops.find((s) => s.question && !s.done);
      if (question) setPicked(question.id);
    }
  }
  useEffect(() => {
    // Not from the evidence of the round before, which is on screen while the new one loads.
    if (picked !== current && open && !refreshing) setPicked(current);
  }, [picked, open, refreshing, current]);

  const scroller = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [move, setMove] = useState<{ target?: string } | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  // The item that a link to the checks was pressed on: the way back to it.
  const [from, setFrom] = useState<string | null>(null);
  const go = useCallback((id: string, target?: string) => {
    setFrom(id === "checks" || id === "all-files" ? onPath.current : null);
    setPicked(id);
    setOpened(true);
    setMove(target === undefined ? {} : { target });
  }, []);
  useEffect(() => {
    if (move === null) return;
    if (move.target === undefined) {
      if (scroller.current) scroller.current.scrollTop = 0;
      title.current?.focus({ preventScroll: true });
      return;
    }
    scrollToId(move.target);
    if (move.target === WARNINGS_ID || move.target === BAR_TITLE_ID) document.getElementById(move.target)?.focus({ preventScroll: true });
  }, [move]);
  // The button of the decision goes with it, and the focus would be nowhere.
  const wasOpen = useRef(open);
  useEffect(() => {
    const decided = wasOpen.current && !open;
    wasOpen.current = open;
    if (!decided) return;
    const timer = setTimeout(() => (document.activeElement ?? document.body) === document.body && title.current?.focus({ preventScroll: true }));
    return () => clearTimeout(timer);
  }, [open]);
  const onTarget = useCallback(
    (target: string) => {
      const item = itemOf(target);
      if (item !== undefined) go(item, target);
      else scrollToId(target);
    },
    [go],
  );
  const reveal = useFileList(onTarget);

  const here = stops.find((s) => s.id === current);
  const point = problems.find((p) => p.id === current);
  const key = seenKey(current);
  // Only the person settles a problem, by an answer.
  const seenHere = seen.has(key) || (open && point !== undefined);
  useEffect(() => {
    // An item that nobody chose yet is not opened: marking it would move the choice to the next one, and so on.
    const unseen = !list && here !== undefined && !seenHere && (picked === current || !open);
    const moved = picked !== null && (path.at !== current || path.atFor !== place);
    if (list || (!unseen && !moved)) return;
    save({ ...(picked !== null ? { at: current, atFor: place } : {}), ...(unseen ? { seenFor: subject, seen: [...seen, key] } : {}) });
  });

  const nav = useRef<HTMLElement>(null);
  const [backToList, setBackToList] = useState(false);
  useEffect(() => {
    if (!backToList || !list) return;
    [...(nav.current?.querySelectorAll<HTMLElement>("[data-stop]") ?? [])].find((el) => el.dataset.stop === current)?.focus();
    setBackToList(false);
  }, [backToList, list, current]);
  // A double click on "Next: Decide" must not press what appears under the pointer.
  const before = useRef(current);
  useLayoutEffect(() => {
    if (before.current !== current && current === "decide") settleAll();
    before.current = current;
  }, [current]);
  const bar = useOnScreen(`${current}:${list}`);

  const questionStops = stops.filter((s) => s.question);
  const nameOf = (id: string): string => {
    if (id === "decide") return hasResult(run) ? "Result" : "Decide";
    const stop = stops.find((s) => s.id === id);
    if (stop?.question) return questionStops.length > 1 ? `Question ${questionStops.indexOf(stop) + 1} of ${questionStops.length}` : "The open question";
    // A long text belongs to the item, not to a button.
    const at = points.findIndex((p) => p.id === id);
    if (at >= 0) return points.length > 1 ? `Problem ${at + 1} of ${points.length}` : "The problem";
    const decision = decisions.find((d) => d.id === id);
    if (decision) return `Decision ${decision.number} of ${decisions.length}`;
    const blocker = blockers.findIndex((b) => b.id === id);
    if (blocker >= 0) return `Earlier blocker ${blocker + 1} of ${blockers.length}`;
    return stop?.name ?? "";
  };
  // A path does not fit a button: its file name does.
  const buttonName = (id: string) => (id.startsWith("file:") ? safeName(nameOf(id).split("/").pop() ?? "").text : nameOf(id));
  const back = here === undefined && current !== "decide" ? from : null;
  const next = back ?? nextStop(current, stops);
  // The details have no name of their own in the list.
  const goesOn = here?.done === true || (here === undefined && current !== "decide");

  const change = changeSummary(pack);
  const changeLine = change && change.files > 0 ? `${plural(change.files, "file", "files")}${isWorkspacePack(pack) ? ` in ${plural(change.repos, "repo", "repos")}` : ""}, ${plural(change.added + change.removed, "line", "lines")}` : change ? "No file changed" : "No change captured";
  const lastStep = !open
    ? hasResult(run)
      ? { name: "Result", state: resultLine(run) }
      : { name: "Decide", state: "Not yet: the run is working" }
    : { name: "Decide", state: writtenChanges(changes) > 0 ? `${plural(writtenChanges(changes), "change", "changes")} to send` : changes.count > 0 ? "Write what must change" : isVerifyOnly(run) ? "Ask a question or close the run" : run.nothing_to_change === true && emptyChange(pack) ? "Accept, or request changes" : "Approve, request changes or discard" };
  const agentLine = pack.report?.headline?.trim() || pack.report?.summary;
  const headline = agentLine || pack.ticket?.title || "The agent gave no report yet";

  const file = files.find((f) => `file:${f.id}` === current);
  const decision = decisions.find((d) => d.id === current);
  const blocker = blockers.find((b) => b.id === current);
  const blockerRow = blocker && warnings.find((w) => w.fix === blocker.sent.fix);
  const at = FILE_TARGET.exec(point?.warning.target ?? "");
  const wanted: SideOf | null = !roomy
    ? null
    : decision
      ? { kind: "decision", text: [decision.short, decision.text].filter(Boolean).join("\n") }
      : blocker
        ? { kind: "blocker", findings: blocker.sent.blockers }
        : at !== null
          ? { kind: "place", file: at[1] ?? "", line: at[2] === undefined ? undefined : Number(at[2]) }
          : point?.warning.kind === "change_got_smaller" || (point?.id === "point:gates" && sizeOnly(pack))
            ? // The size of a change is judged against the task.
              { kind: "decide" }
            : point?.id === "point:gates" || point?.warning.target === "evidence-gates"
              ? { kind: "gates", ...(point?.warning.kind === "fewer_tests_passed" ? { fewer: true as const } : {}) }
            : file
              ? { kind: "file", file }
              : current === "decide"
                ? { kind: "decide" }
                : null;
  const side = hasSide(wanted, pack, files) ? wanted : null;
  // The full list of warnings is not built while one of its rows is shown alone, so each row is on the page once.
  const alone = point !== undefined || blocker !== undefined;
  const toNext = () => go(nextStop(current, stops));
  // An accept answers later, so it goes on from the evidence of then.
  const later = useRef(toNext);
  later.current = toNext;

  const kicker = decision
    ? decision.kept
      ? "This choice of the agent was accepted before."
      : open && decision.open
      ? decision.plan
        ? "The agent lists this for a question answered in the plan. Is it fine?"
        : "The agent decided this without you. Is it fine?"
      : decision.plan
        ? "The agent lists this for a question answered in the plan."
        : "The agent decided this without you."
    : blocker
      ? open
        ? "An earlier review stopped here. Is it solved?"
        : "An earlier review stopped here."
      : point
        ? nameOf(current)
        : file?.repo !== undefined
          ? `Repo ${file.repo}`
          : undefined;
  const heading = decision ? (
    <AgentText text={decision.short ?? `Open decision ${decision.number} of ${decisions.length}`} />
  ) : blocker ? (
    <AgentText text={blocker.name} />
  ) : point ? (
    <AgentText text={point.name} />
  ) : file ? (
    <span className="font-mono break-all">
      <FileName name={file.path} />
    </span>
  ) : current === "report" ? (
    "Ticket and what the agent did"
  ) : current === "plan" ? (
    "Plan and change"
  ) : current === "checks" ? (
    "Check, review and run details"
  ) : current === "all-files" ? (
    "The change"
  ) : hasResult(run) ? (
    <ResultTitle run={run} />
  ) : open ? (
    "Decide"
  ) : (
    "The run is working"
  );

  const unread = stops.filter((s) => !s.question && !s.done && !s.id.startsWith("point:"));
  const toRead = stops.filter((s) => !s.question && !s.done && s.id.startsWith("decision:")).length;
  const readOnly = decisions.filter((d) => !d.answered && !d.kept && !(open && d.open)).length;
  const keptBefore = decisions.filter((d) => d.kept).length;
  const settledPoints = points.filter((p) => stops.find((s) => s.id === p.id)?.done).length;
  const openNow = openText({ ...count, remarks: 0, questions: readOnly > 0 ? 0 : count.questions });
  // After the decision nothing asks for anything: the same count says with what it was made.
  const decidedWith = [openNow, readOnly > 0 ? plural(readOnly, "open decision", "open decisions") : ""].filter((p) => p !== "").join(", ");
  const firstState = (
    hasResult(run)
      ? [decidedWith && `Decided with ${decidedWith}`]
      : [
          readOnly > 0 ? (toRead > 0 ? `${plural(readOnly, "decision", "decisions")} to read` : "All decisions read") : questionStops.length > 0 && count.questions === 0 ? "All answered" : "",
          openNow,
          keptBefore > 0 ? `${keptBefore} accepted before` : "",
          open && points.length > 0 && settledPoints === points.length ? "all seen" : "",
        ]
  ).filter((p) => p !== "");

  // Where a row of the warnings is shown alone: its question, its problem, or the page with the checks.
  const placeOf = (w: Warning): string => (w.decision !== undefined ? `decision:${w.decision}` : w.fix !== undefined ? `blocker:${w.fix}` : (problems.find((p) => p.warning.key === w.key)?.id ?? "checks"));
  const settledRows = new Set(all.filter((w) => stops.find((s) => s.id === placeOf(w))?.done).map((w) => w.key));
  const named = (group: string) => rows.filter((w) => groupOf(w) === group && w.name !== undefined);
  const stillOpen = [...named("questions"), ...rows.filter((w) => w.fix !== undefined && groupOf(w) === "questions"), ...named("problems")];
  const notSettled = stillOpen.filter((w) => !settledRows.has(w.key));
  const seenProblems = stillOpen.filter((w) => settledRows.has(w.key));
  const remarks = named("remarks");
  const leaves = (title: string, list: readonly Warning[]) => (
    <div className="space-y-1">
      <h3 className="text-title font-bold">{title}</h3>
      <ul className="-mx-2">
        {list.map((w) => (
          <li key={w.key}>
            <Leaf id={placeOf(w)} current="" mark={settledRows.has(w.key) ? "done" : groupOf(w) === "problems" ? "problem" : "open"} tone={w.tone === "failed" ? "failed" : undefined} onGo={go}>
              <span className="line-clamp-2">
                <AgentText text={questions.find((q) => q.id === placeOf(w))?.name ?? w.name ?? ""} />
              </span>
            </Leaf>
          </li>
        ))}
      </ul>
    </div>
  );
  // Nothing is decided by an answer, and the page of the last one would not say so.
  const unsentCount = writtenChanges(changes) + stale.length + (draft.text.trim() === "" ? 0 : 1);
  const afterAnswers = open && current !== "decide" && questionStops.length > 0 && questionStops.every((s) => s.done) && (
    <AfterAnswers changes={unsentCount} stored={blockers.length === 0} onDecide={() => go("decide")} />
  );
  // A retry of a delivery confirms every earlier blocker itself, so it gets every warning, and what was not sent.
  const byKey = new Map(rows.map((w) => [w.key, w]));
  const banners = open ? head([...all.map((w) => byKey.get(w.key) ?? w), ...rows.filter((w) => !all.some((x) => x.key === w.key))]) : current === "decide" ? head(rows) : null;
  const proof = missingProof(run, pack);
  const checks = refreshing
    ? { mark: "pending" as const, text: loading ? "Not known yet: the run changed" : "Not known: the new evidence did not load" }
    : checksLine(pack, count, { missing, working: isWorking(run), verify: isVerifyOnly(run), forge: hasChangeRequest(run) });
  // The decision bar says it in the last step.
  const changed = refreshing && !(open && current === "decide" && !list) && <RefreshingLine loading={loading} approve={open} />;
  const steps = (
    <nav ref={nav} aria-label="Steps of this run" className={slim ? "relative min-h-0 flex-1 overflow-y-auto" : "relative w-72 shrink-0 overflow-y-auto border-r border-line min-[1100px]:w-[340px]"} hidden={slim && opened}>
      {list && (
        <div className="space-y-3 px-6 pt-4 empty:hidden max-md:px-4">
          {changed}
          {banners}
          {afterAnswers}
        </div>
      )}
      <Steps
        headline={<AgentText text={headline} />}
        byAgent={Boolean(agentLine)}
        missing={proof}
        verify={isVerifyOnly(run) && !isWorking(run)}
        stale={refreshing}
        waits={open}
        over={hasResult(run)}
        stops={stops}
        current={current}
        points={points}
        questions={questions}
        firstState={firstState}
        files={files}
        plan={pack.plan_step !== undefined}
        changeLine={changeLine}
        lastStep={lastStep}
        checks={checks}
        onGo={go}
      />
      <div className="px-4 pb-6 empty:hidden">
        <Claimed run={run} />
      </div>
    </nav>
  );
  return (
    <RevealContext.Provider value={reveal}>
      <div className="flex min-h-0 flex-1">
        {steps}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col [&:has(>[data-tight])>[data-testid=evaluation-scroll]]:min-h-0" hidden={list}>
          <div ref={scroller} className="relative min-h-[max(240px,30vh)] flex-1 overflow-y-auto bg-floor max-md:min-h-30 min-[1680px]:[container-type:size]" data-testid="evaluation-scroll">
            {open && <SkipToDecision onClick={() => go("decide", BAR_TITLE_ID)} />}
            <section className={cn("w-full px-6 py-6 max-md:px-0 max-md:pt-3 max-md:pb-0", roomy ? file === undefined && current !== "all-files" && "max-w-[168rem]" : "mx-auto", !roomy && (file !== undefined || current === "all-files" ? "max-w-[1500px]" : "max-w-[980px]"), side !== null && cn("grid items-start gap-6", side.kind === "file" ? "grid-cols-[minmax(0,1fr)_clamp(22rem,24vw,36rem)]" : "grid-cols-[clamp(40rem,36vw,58rem)_minmax(0,1fr)]"))} aria-labelledby="item-title" data-testid="item" data-item={current}>
              <div className={cn("space-y-4", roomy && side === null && file === undefined && !FULL.has(current) && "max-w-[64rem]")}>
                {slim && (
                  <Button type="button" variant="ghost" size="sm" className="max-md:ml-2" onClick={() => {
                    setOpened(false);
                    setBackToList(true);
                  }}>
                    <ArrowLeftIcon />
                    Back to the list
                  </Button>
                )}
                {!list && (
                  <div className="space-y-3 px-2 empty:hidden max-md:px-4">
                    {changed}
                    {open && banners}
                    <div className="empty:hidden md:-mx-2">{afterAnswers}</div>
                  </div>
                )}
                {/* The one thing that is open lies on its own sheet; the list beside it stays calm. */}
                <div className="flex flex-col gap-5 rounded-lg border border-line bg-canvas px-8 py-7 max-md:rounded-none max-md:border-x-0 max-md:px-4 max-md:py-5" data-slot="sheet">
                  <div className="space-y-1">
                    {kicker !== undefined && <p className="text-body text-muted">{kicker}</p>}
                    <h2 id="item-title" ref={title} tabIndex={-1} className={cn("text-lead font-extrabold [overflow-wrap:anywhere] text-ink outline-none")}>
                      {heading}
                    </h2>
                  </div>

                  <SettledMarks value={isFinal(run.state)}>
                    {decision?.plan && <PlanAnswerNote answer={decision.plan} />}
                    {current === "plan" && <PlanAndChange pack={said} raw={pack} onReview={() => onTarget("evidence-review")} />}
                    {decision && (
                      <DecisionItem
                        // A newer report is another question: nothing of the earlier request stays.
                        key={`${decision.id}:${decision.open?.report ?? decision.answered?.report}:${decision.text}`}
                        hidden={list}
                        runId={run.id}
                        decision={decision}
                        checked={gatesState(pack).passed ? gatesState(pack).short : null}
                        draft={path}
                        canAnswer={open}
                        refreshing={refreshing}
                        save={save}
                        onAnswered={() => later.current()}
                        toDecide={
                          <Button type="button" variant="link" size="xs" className="px-0" onClick={() => go("decide")}>
                            Open step 3
                          </Button>
                        }
                      />
                    )}
                    {blocker && <BlockerItem key={blocker.id} blocker={blocker} body={blockerRow?.body} draft={path} subject={subject} canAnswer={open} workspace={isWorkspacePack(pack)} hidden={list} save={save} onAnswered={toNext} />}
                    {point && (
                      <ProblemItem
                        key={point.id}
                        id={seenKey(point.id)}
                        warning={point.warning}
                        pack={pack}
                        single={point.warning.key === "problems" && pack.report_problems.length === 1}
                        canAnswer={open}
                        canChange={hasSession(pack, run.plan) && !isVerifyOnly(run)}
                        seen={settled.has(seenKey(point.id))}
                        wanted={wantedFor(point.id)}
                        hidden={list}
                        onSeen={() => {
                          save((now) => ({ settledFor: on, settled: [...new Set([...(now.settledFor === on ? (now.settled ?? []) : []), seenKey(point.id)])], problems: without(now.problems, point.id) }));
                          toNext();
                        }}
                        onWanted={(text) => save((now) => ({ problems: text === undefined ? without(now.problems, point.id) : { ...now.problems, [point.id]: { on, row: point.warning.key, name: point.name, text } } }))}
                        onShow={onTarget}
                        onFiles={files.length > 0 ? () => go("all-files") : undefined}
                      />
                    )}
                    {file && <FileView key={file.id} id={file.id} row={file.row} file={file.file} reason={file.reason} source={fileSource(run, pack, file.repo)} />}

                    <div hidden={current !== "report"} className={cn("space-y-8 [&>*+*]:border-t [&>*+*]:border-line [&>*+*]:pt-7", roomy && current === "report" && "grid grid-cols-2 gap-x-12 space-y-0 [&>*+*]:border-t-0 [&>*+*]:pt-0")}>
                      <ReportSection pack={said} />
                      <TicketSection pack={said} open={roomy} />
                    </div>
                    {file === undefined && (
                      <div hidden={current !== "all-files"}>
                        {isWorkspacePack(pack) ? <RepoChanges run={run} pack={pack} /> : <ChangeCard diff={pack.diff} matched={matched} empty={noChangeText(pack)} source={fileSource(run, pack)} />}
                      </div>
                    )}
                    <div hidden={current !== "checks"} className={cn("space-y-10", roomy && current === "checks" && "grid grid-cols-2 gap-x-12 space-y-0")} data-testid="checks">
                      <div className="min-w-0 space-y-10">
                        <Verdict pack={pack} matched={matched} counts={count} failed={rows.some((w) => w.tone === "failed")} open={open} missing={missing} forge={hasChangeRequest(run)} turnOpen={turnOpen(run)} />
                        {!alone && <Warnings warnings={rows} open={open} settled={settledRows} />}
                      </div>
                      <div className="min-w-0 space-y-10">
                        <FindingsSection pack={said} raw={pack} missing={missing} />
                        <GatesSection pack={said} />
                        <FactsSection pack={said} run={visibleDeep(run)} />
                      </div>
                    </div>
                  </SettledMarks>
                  <div hidden={current !== "decide"} className="space-y-8 [&>*+*]:border-t [&>*+*]:border-line [&>*+*]:pt-7" data-testid="decide">
                    {/* Beside the steps it is in sight all the time; on a phone the steps are away here. */}
                    {open && <ClaimMark run={run} className="flex min-[821px]:hidden" />}
                    {!open && !list && current === "decide" && (
                      <Result run={run}>
                        {isWorking(run) && (
                      <p className="max-w-3xl text-body text-fg">
                            {sent ?? "The agent or its checks work on this run."}{" "}
                            <a href={runTabHref(run.id, "transcript")} className="link">
                              Open the transcript
                            </a>
                          </p>
                        )}
                        {banners}
                      </Result>
                    )}
                    {open && (stillOpen.length > 0 || remarks.length > 0 || unread.length > 0) && (
                      <div className="space-y-4" data-testid="still-open">
                        {notSettled.length > 0 && leaves(`Still open: ${openText(openCount(notSettled))}`, notSettled)}
                        {seenProblems.length > 0 && leaves(`${openText(openCount(seenProblems))}${notSettled.length > 0 ? " seen" : ", all seen"}`, seenProblems)}
                        {remarks.length > 0 && (
                          <p className="text-body text-fg [overflow-wrap:anywhere]" data-testid="remarks">
                            <span className="font-semibold text-ink">{openText({ ...NOTHING_OPEN, remarks: remarks.length })}:</span> {remarks.map((w) => (w.name ?? "").replace(/\.$/, "")).join("; ")}.{" "}
                            <Button type="button" variant="link" size="xs" className="h-auto px-0" onClick={() => go("checks", WARNINGS_ID)}>
                              Show them in full
                            </Button>
                          </p>
                        )}
                        {unread.length > 0 && (
                          <p className="text-body text-muted [overflow-wrap:anywhere]" data-testid="not-opened">
                            Not opened yet:{" "}
                            {unread.slice(0, 8).map((s, i) => (
                              <Fragment key={s.id}>
                                {i > 0 && ", "}
                                <Shown value={s.id.startsWith("file:") ? safeName(nameOf(s.id)).text : nameOf(s.id)} />
                              </Fragment>
                            ))}
                            {unread.length > 8 && ` and ${unread.length - 8} more`}
                          </p>
                        )}
                      </div>
                    )}
                    {isMixed(repoStates(run)) && run.state !== "merging" && (
                      <LazyBoundary what="The state of each repo" fallback={null}>
                        <RepoStates run={run} />
                      </LazyBoundary>
                    )}
                    {stale.length > 0 && (
                      <div className="space-y-2" data-testid="stale-notes">
                        <h3 className="text-title font-bold">Not sent, written for an earlier version ({stale.length})</h3>
                        <ul className="space-y-2">
                          {stale.map((n) => (
                            <li key={`${n.kind}-${n.key}`} className="text-body [overflow-wrap:anywhere]">
                              <span className="text-muted">
                                <AgentText text={n.label} />
                              </span>
                              <p className="whitespace-pre-wrap text-fg">{n.text}</p>
                              <Button type="button" variant="link" size="xs" className="px-0" onClick={() => save(n.kind === "change" ? { changes: without(path.changes, n.key) } : n.kind === "blocker" ? { blockers: without(path.blockers, n.key) } : { problems: without(path.problems, n.key) })}>
                                Remove this text
                              </Button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {hasTryIt(run, said) && <TryIt run={run} pack={pack} refreshing={refreshing} />}
                    <div data-testid="decision-column">
                      <DecisionPanel run={run} pack={said} approvedBy={approvedBy} />
                    </div>
                    {run.state === "to_evaluate" && pack.delivery_decision !== undefined && (
                      <LazyBoundary what="Why this run waits" fallback={null}>
                        <WhyWaits run={run} pack={pack} />
                      </LazyBoundary>
                    )}
                    {(hasAutomaticMerge(run) || (run.workspace !== undefined && run.merge !== undefined)) && (
                      <LazyBoundary what="The evidence of the automatic delivery" fallback={null}>
                        <AutomaticEvidence run={run} pack={pack} />
                      </LazyBoundary>
                    )}
                    {(pack.base_merges?.length ?? 0) > 0 && (
                      <LazyBoundary what="The base merges of the run" fallback={null}>
                        <BaseMerges pack={pack} />
                      </LazyBoundary>
                    )}
                  </div>
                </div>
              </div>
              {side !== null && <ItemSide key={current} side={side} pack={said} raw={pack} files={files} onOpen={go} />}
            </section>
          </div>
          <DecisionBar run={run} pack={pack} refreshing={refreshing} loading={loading} warnings={rows} changes={changes} stale={stale} onSent={setSent} hidden={open && current !== "decide"} />
          {current !== "decide" && !list && (
            <PathBar next={next} name={buttonName(next)} word={back === null ? "Next" : "Back to"} waiting={open && !here?.done && (here?.question === true || point !== undefined)} result={hasResult(run)} onGo={go} quiet={bar.props} />
          )}
        </div>
      </div>
      {list && (
        <PathBar next={goesOn ? next : current} name={buttonName(goesOn ? next : current)} word={goesOn ? "Next" : "Start"} waiting={false} result={hasResult(run)} onGo={go} quiet={bar.props} />
      )}
    </RevealContext.Provider>
  );
}

function PathBar({ next, name, word, waiting, result, onGo, quiet }: { next: string; name: string; word: string; waiting: boolean; result: boolean; onGo: (id: string) => void; quiet: ReturnType<typeof useOnScreen>["props"] }) {
  const press = quiet(() => onGo(next));
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-surface px-6 py-3 max-md:px-4" data-testid="path-bar">
      <Button type="button" variant="link" className="shrink-0 px-0" onClick={() => onGo("decide")}>
        {result ? "Go to the result" : "Go to the decision"}
      </Button>
      <Button type="button" variant={waiting ? "outline" : "default"} {...press} className={cn("min-w-0 shrink", press.className)} data-next={next}>
        <span className="truncate">
          {word}: {name}
        </span>
      </Button>
    </div>
  );
}
