import type { CheckScope, Stage } from "@brt/protocol";
import type { MarkKind } from "../components/app/mark.tsx";
import type { TranscriptItem } from "./build.ts";

type StageItem = Extract<TranscriptItem, { kind: "stage" }>;

// One station in one round. "person": what a person did between two stations.
export type Chapter = {
  key: string;
  stage: Stage | "person" | null;
  round: number | undefined;
  start: StageItem | undefined;
  end: StageItem | undefined;
  items: TranscriptItem[];
  durationMs: number | undefined;
  costUsd: number | undefined;
  // In a few words, and the mark a line of stations has for it.
  result: string;
  mark: MarkKind;
};

const PERSON: ReadonlySet<TranscriptItem["kind"]> = new Set(["decision_answer", "cost_limit", "evaluation", "looked_at", "stop_requested", "branch_push_requested"]);
const WAITS: ReadonlySet<string> = new Set(["needs_attention", "to_evaluate", "needs_input"]);
const BUILDS: ReadonlySet<string> = new Set(["implement", "fix"]);

const byPerson = (item: TranscriptItem) => PERSON.has(item.kind) || (item.kind === "state" && WAITS.has(item.state)) || (item.kind === "revert" && item.person === true);

const CHECKED: Record<CheckScope, { result: string; mark: MarkKind }> = {
  all: { result: "Passed", mark: "past" },
  part: { result: "Passed in part", mark: "past" },
  unknown: { result: "Did not fail", mark: "past" },
  none: { result: "Not checked", mark: "none" },
};

const saidAbove = (end: StageItem, c: Chapter): boolean =>
  (end.outcome === "passed" && end.reason === undefined && end.unchecked !== true) || (end.outcome === "failed" && end.stage === "review" && c.items.some((i) => i.kind === "review" && i.review !== undefined));

// The transcript of a run, cut where a station starts. `live`: the run still works or waits.
export function chaptersOf(items: readonly TranscriptItem[], live = false): Chapter[] {
  const out: Chapter[] = [];
  const open = (key: string, stage: Chapter["stage"], start?: StageItem) => {
    const chapter: Chapter = { key, stage, round: start?.round, start, end: undefined, items: [], durationMs: undefined, costUsd: undefined, result: "", mark: "none" };
    out.push(chapter);
    return chapter;
  };
  let at: Chapter | undefined;
  for (const item of items) {
    if (item.kind === "stage" && item.outcome === "started") {
      at = open(item.key, item.stage, item);
      continue;
    }
    if (at?.end !== undefined && at.stage !== "person" && byPerson(item)) at = open(`you-${item.key}`, "person");
    at ??= open("start", null);
    if (item.kind === "stage") {
      if (item.stage === at.stage) {
        at.end = item;
        // The head of the chapter says how it ended.
        if (saidAbove(item, at)) continue;
      }
    } else if (item.kind === "turn" && item.costUsd !== undefined) at.costUsd = (at.costUsd ?? 0) + item.costUsd;
    at.items.push(item);
  }
  // What came before the first station is part of it.
  const [first, second] = out;
  if (first?.stage === null && second !== undefined) {
    second.items.unshift(...first.items);
    out.shift();
  }
  const lastBuild = out.findLastIndex((c) => BUILDS.has(c.stage ?? ""));
  out.forEach((chapter, i) => {
    if (chapter.start && chapter.end) {
      const ms = Date.parse(chapter.end.ts) - Date.parse(chapter.start.ts);
      if (Number.isFinite(ms) && ms >= 0) chapter.durationMs = ms;
    }
    Object.assign(chapter, resultOf(chapter, i === out.length - 1 && live, i < lastBuild));
  });
  return out;
}

const DECISION: Record<string, { result: string; mark: MarkKind }> = {
  approve: { result: "Approved", mark: "approved" },
  request_changes: { result: "Changes asked for", mark: "back" },
  discard: { result: "Discarded", mark: "past" },
};

function resultOf(c: Chapter, now: boolean, builtAgain: boolean): { result: string; mark: MarkKind } {
  if (c.stage === "person" || c.stage === "evaluate") {
    const last = c.items.findLast((i) => i.kind === "evaluation");
    if (last !== undefined) return DECISION[last.decision] ?? { result: "Decided", mark: "past" };
    return now ? { result: "Waits for you", mark: "need" } : { result: "", mark: "past" };
  }
  const outcome = c.end?.outcome;
  if (outcome === undefined) {
    const waits = now && c.items.findLast((i) => i.kind === "state");
    if (waits && WAITS.has(waits.state)) return { result: "Waits for you", mark: "need" };
    return now ? { result: "Now", mark: "works" } : { result: "Not finished", mark: "none" };
  }
  if (outcome === "skipped") return { result: "Skipped", mark: "none" };
  const failed: MarkKind = builtAgain ? "back" : "failed";
  if (c.stage === "gates") {
    if (outcome === "failed") return c.end?.overSize === true ? { result: "Over the size limit", mark: builtAgain ? "back" : "none" } : { result: "Failed", mark: failed };
    return CHECKED[c.end?.unchecked ? "none" : (c.end?.scope ?? "all")];
  }
  if (c.stage === "review") {
    const review = c.items.findLast((i) => i.kind === "review");
    const n = review?.blockers.length ?? 0;
    const mark = outcome === "failed" ? failed : "past";
    if (review?.review === undefined) return { result: outcome === "failed" ? "Failed" : "No review", mark };
    return { result: n === 0 ? "No blocker" : `${n} ${n === 1 ? "blocker" : "blockers"}`, mark };
  }
  if (outcome === "failed") return { result: "Failed", mark: failed };
  return c.stage === "deliver" ? { result: "Delivered", mark: "approved" } : { result: "Done", mark: "past" };
}
