import { hasNoPlan, ticketLabel, type Run, type RunState } from "@brt/protocol";
import { mergeMarks, revertMark } from "../auto-delivery/merge.ts";
import { matchesAuto, type RunFilter } from "../fleet/filters.ts";
import { byQueueOrder } from "../fleet/queue.ts";
import { runHref, runTabHref } from "../route.ts";
import { webUrl } from "../format.ts";

export const COLUMNS = ["queued", "working", "needs_you", "delivered", "ended"] as const;
export type ColumnId = (typeof COLUMNS)[number];

// needs_input waits for the human like the two evaluation states, so it is shown with them.
const COLUMN_OF: Record<RunState, ColumnId> = {
  queued: "queued",
  preparing: "working",
  running: "working",
  delivering: "working",
  merging: "working",
  needs_attention: "needs_you",
  needs_input: "needs_you",
  to_evaluate: "needs_you",
  delivered: "delivered",
  discarded: "ended",
  failed: "ended",
  ended: "ended",
};

export const columnOf = (state: RunState): ColumnId => COLUMN_OF[state];

export const needsYou = (state: RunState): boolean => COLUMN_OF[state] === "needs_you";

// Columns that can grow without end show the newest ones first, this many at a time.
export const PAGE_SIZE = 30;
const PAGED: ReadonlySet<ColumnId> = new Set(["delivered", "ended"]);

export interface BoardColumn {
  id: ColumnId;
  // Of a paged column: the newest ones, and every one that needs a look.
  runs: Run[];
  // Runs in the column before the page limit.
  total: number;
}

export interface Board {
  columns: Record<ColumnId, BoardColumn>;
  // Queue position of each queued run, 1 = placed first. Counted before the filter, as the scheduler sees it.
  positions: ReadonlyMap<string, number>;
  // Ended runs that failed, before the page limit.
  failed: number;
}

const URGENCY: Partial<Record<RunState, number>> = { needs_attention: 0, needs_input: 1, to_evaluate: 2 };
// By creation, not by last change: a PR read every few minutes would move the cards around.
const newestFirst = (a: Run, b: Run) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);
// When the run began to wait for a person. The field counts only while the state needs a person: a value left on a
// run in another state is stale. Runs stored before the server kept waits_since fall back to updated_at.
export const waitsSince = (run: Pick<Run, "state" | "waits_since" | "updated_at">): string =>
  needsYou(run.state) && run.waits_since !== undefined ? run.waits_since : run.updated_at;

// Undefined for runs that started before the server counted it.
export const workedMs = (run: Pick<Run, "worked_ms" | "works_since">, now: number): number | undefined =>
  run.worked_ms === undefined ? undefined : run.worked_ms + (run.works_since === undefined ? 0 : Math.max(0, now - Date.parse(run.works_since)));

// The one order of the runs that need a person, on the Board, on Needs you and behind "Next run": what stopped, then what
// is ready, and in both the run that has waited longest first.
export const byUrgency = (a: Run, b: Run) => (URGENCY[a.state] ?? 9) - (URGENCY[b.state] ?? 9) || waitsSince(a).localeCompare(waitsSince(b)) || a.id.localeCompare(b.id);

// The card shows the time since the start, so the oldest start comes first.
const byStart = (a: Run, b: Run) => (a.started_at ?? a.created_at).localeCompare(b.started_at ?? b.created_at) || a.id.localeCompare(b.id);

const ORDER: Record<ColumnId, (a: Run, b: Run) => number> = {
  queued: byQueueOrder,
  working: byStart,
  needs_you: byUrgency,
  delivered: newestFirst,
  ended: newestFirst,
};

interface OnForge {
  state?: Run["pr_state"];
  checks?: Run["pr_checks"];
  look?: Run["pr_look"];
  not_found_since?: string | undefined;
  no_longer_changed?: boolean | undefined;
}

const asks = ({ state, checks, look, not_found_since, no_longer_changed }: OnForge): boolean =>
  not_found_since !== undefined || ((state === undefined || state === "open") && (checks === "failing" || (look?.length ?? 0) > 0 || no_longer_changed === true));

// A delivered run with something open: on its change request, in a revert that is not done, or in a merge that did not go
// as expected and that nobody marked as looked at.
export function needsLook(run: Run): boolean {
  if (run.state !== "delivered") return false;
  const crs = run.change_requests ?? [];
  return (
    asks({ state: run.pr_state, checks: run.pr_checks, look: run.pr_look, not_found_since: run.pr_not_found_since }) ||
    crs.some((cr) => asks(cr)) ||
    [run.revert, ...crs.map((cr) => cr.revert)].some((revert) => revert !== undefined && revertMark(revert).tone !== "neutral") ||
    (run.looked_at === undefined && mergeMarks(run).some((mark) => mark.tone === "attention"))
  );
}

export interface BoardOptions {
  // The runs of the project in focus; the queue positions stay those of the whole queue.
  inScope?: ((run: Run) => boolean) | undefined;
  repo?: string | null;
  machine?: string | null;
  auto?: RunFilter["auto"];
  // How many runs the paged columns show; default PAGE_SIZE.
  shown?: Partial<Record<ColumnId, number>>;
}

export function buildBoard(all: Iterable<Run>, options: BoardOptions = {}): Board {
  const runs = [...all];
  const positions = new Map(runs.filter((r) => r.state === "queued").sort(byQueueOrder).map((r, i) => [r.id, i + 1]));
  const buckets: Record<ColumnId, Run[]> = { queued: [], working: [], needs_you: [], delivered: [], ended: [] };
  for (const run of runs) {
    if (options.inScope && !options.inScope(run)) continue;
    if (options.repo && run.repo !== options.repo) continue;
    if (options.machine && run.machine_id !== options.machine) continue;
    if (!matchesAuto(run, options.auto ?? null)) continue;
    buckets[columnOf(run.state)].push(run);
  }
  const columns = {} as Record<ColumnId, BoardColumn>;
  for (const id of COLUMNS) {
    const sorted = buckets[id].sort(ORDER[id]);
    let left = PAGED.has(id) ? (options.shown?.[id] ?? PAGE_SIZE) : Infinity;
    columns[id] = { id, runs: sorted.filter((run) => needsLook(run) || left-- > 0), total: sorted.length };
  }
  return { columns, positions, failed: buckets.ended.filter((r) => r.state === "failed").length };
}

export function runTitle(run: Run): string {
  if (run.kind === "terminal") return firstLine(run.prompt ?? "") || `Terminal session in ${run.repo}`;
  if (run.kind === "ticket") {
    const n = run.ticket ? ticketLabel(run.ticket) : "";
    return `${n} ${run.ticket_title ?? ""}`.trim();
  }
  return firstLine(run.prompt ?? "") || run.id;
}

const firstLine = (text: string) => text.trim().split("\n", 1)[0] ?? "";

// The server appends this note to the reason of a run (pipeline.ts, attentionReason) when the session changed files
// after the last gate round. A test checks it against the server's text.
export const UNCAPTURED_NOTE = "The session changed files after the last gate round. Those changes are not in the tree that would be delivered.";

export interface ReasonParts {
  // What stopped the run, without the notes.
  cause: string | undefined;
  // Warnings the server added to the cause, in short words for a card.
  notes: string[];
}

export function reasonParts(reason: string | undefined): ReasonParts {
  if (reason === undefined) return { cause: undefined, notes: [] };
  if (reason === UNCAPTURED_NOTE) return { cause: undefined, notes: [UNCAPTURED_SHORT] };
  if (reason.endsWith(`. ${UNCAPTURED_NOTE}`)) return { cause: reason.slice(0, -UNCAPTURED_NOTE.length - 2), notes: [UNCAPTURED_SHORT] };
  return { cause: reason, notes: [] };
}

export const UNCAPTURED_SHORT = "Changes after the last gate round are not in the delivery.";

const costLimit = (cause: string | undefined) => /cost limit of (\$[\d.]+)/.exec(cause ?? "")?.[1];

// Why a run in Needs you waits for a person, short enough for a card, and every warning the server added to it.
// A stop with a known cause gets fixed words; the full reason is in the run view.
export function needsYouWhy(run: Run): ReasonParts {
  const why = waitingWhy(run);
  return run.credential_found === true ? { ...why, notes: [CREDENTIAL_SHORT, ...why.notes] } : why;
}

export const CREDENTIAL_SHORT = "A credential is in a changed line.";

function waitingWhy(run: Run): ReasonParts {
  if (run.state === "needs_input") return { cause: hasNoPlan(run) ? "No plan can be read." : "Plan to approve.", notes: [] };
  const { cause, notes } = reasonParts(run.attention_reason);
  if (run.state === "to_evaluate") return { cause: run.kind === "prompt" ? "The answer is ready." : "Ready for your evaluation.", notes };
  if (run.cost_limit_reached) {
    const limit = costLimit(cause);
    return { cause: limit ? `Stopped at its cost limit of ${limit}.` : "Stopped at its cost limit.", notes };
  }
  if (run.base_not_fetched) return { cause: "The base branch could not be fetched.", notes };
  if (run.remote_branch_found) return { cause: "The branch already exists on the remote.", notes };
  return { cause: cause ?? "The run needs your attention.", notes };
}

// The page of the decision: where the evaluation or the answer is. A run with a waiting plan opens on itself.
export const needsYouHref = (run: Run): string => (run.state === "needs_input" ? runHref(run.id) : runTabHref(run.id, "evaluate"));

export const planAction = (run: Run): string => (hasNoPlan(run) ? "Decide how to go on" : "Read the plan");

// Whether its page opens on the evaluation of a change; a prompt run has an answer, and a waiting plan has no change yet.
export const opensEvaluate = (run: Run): boolean => run.kind === "ticket" && run.state !== "needs_input";

// The one way to say that the check passed: a gate that is broken on the base commit too checked nothing.
export const passedWords = (run: Pick<Run, "gates_checked">): string => (run.gates_checked === "none" ? "Nothing was checked" : run.gates_checked === "part" ? "Check passed in part" : run.gates_checked === "unknown" ? "Check did not fail" : "Check passed");

export const CHECK_FAILED = "Check did not pass";
export const OVER_SIZE = "Over the size limit";
// For a run whose gates_passed is false.
export const notPassedWords = (run: Pick<Run, "only_too_large">): string => (run.only_too_large === true ? OVER_SIZE : CHECK_FAILED);

export const hasChangeRequest = (run: Run): boolean => webUrl(run.pr_url) !== undefined || (run.change_requests?.length ?? 0) > 0;

// Beside a change request, the words about BRT's gates must not read as the checks of the forge.
export const ofBrtGates = (text: string): string => `BRT's gates: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
export const gateWords = (run: Run, text: string): string => (hasChangeRequest(run) ? ofBrtGates(text) : text);
// A stop with another cause does not say that the check failed too.
export const checkFailedToo = (run: Run): boolean => run.state === "needs_attention" && run.gates_passed === false && run.only_too_large !== true && !/gate/i.test(needsYouWhy(run).cause ?? "");

// The sign of a run in a list whose heading says that the runs need a person: open until it is decided, red for a failure.
export const waitingMark = (run: Run): "failed" | "todo" => (run.gates_passed === false && run.nothing_to_change !== true && run.only_too_large !== true ? "failed" : "todo");

// The runs that need a person, in groups. The order in each is the one they come in.
export function needsYouParts(runs: readonly Run[]): { id: "stopped" | "plan" | "ready"; label: string; runs: Run[] }[] {
  const stopped = runs.filter((r) => r.state !== "to_evaluate" && r.state !== "needs_input");
  const plans = runs.filter((r) => r.state === "needs_input");
  const ready = runs.filter((r) => r.state === "to_evaluate");
  return [
    { id: "stopped" as const, label: "Stopped", runs: stopped },
    { id: "plan" as const, label: plans.some(hasNoPlan) ? "Waiting at the plan" : "Plan to approve", runs: plans },
    { id: "ready" as const, label: "Ready to evaluate", runs: ready },
  ].filter((g) => g.runs.length > 0);
}

// The run to open first: one that nobody else looks at. When others look at all of them, the first one.
export function firstForMe(ordered: readonly Run[], me: string | undefined): Run | undefined {
  return ordered.find((run) => run.claimed_by === undefined || run.claimed_by.user === me) ?? ordered[0];
}

export const countNeedsYou = (runs: Iterable<Run>): number => {
  let n = 0;
  for (const r of runs) if (needsYou(r.state)) n += 1;
  return n;
};
