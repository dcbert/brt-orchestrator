import { checkScope, onlyTooLarge, type CheckScope, type Event, type Finding, type GateResult, type Run, type Stage } from "@brt/protocol";
import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";
import { STAGE_LABEL, type StageAttempt, type StageView } from "../pipeline/build.ts";
import { NOT_CHECKED, OVER_SIZE, type Station, type StationId } from "./model.ts";

// What a station found, from the events of the run: one short line under it, and the rounds behind it.
export interface StationFact {
  note: string | null;
  // Undefined: no stage of it started, or the run has no stages.
  spent: number | undefined;
  rounds: string[];
}

const STAGES_OF: Record<StationId, readonly Stage[]> = {
  prepare: ["prepare", "baseline"],
  build: ["implement", "fix"],
  check: ["gates"],
  review: ["review"],
  you: ["evaluate", "deliver"],
};

export const NO_GATES = "No gate is configured for this repo: nothing mechanical checked the change.";

const OUTCOME: Record<StageAttempt["status"], string> = { passed: "passed", failed: "failed", running: "running", skipped: "skipped", stopped: "stopped" };

const spentIn = (a: StageAttempt, now: number) => Math.max(0, (a.endedAt === undefined ? now : Date.parse(a.endedAt)) - Date.parse(a.startedAt));

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// The change of the newest round: a workspace run sends one part per repo.
function changeNote(events: readonly FeedEvent[]): string | null {
  let round = -1;
  let parts = new Map<string, { files: number; added: number; removed: number }>();
  for (const e of events) {
    if (isUnknownEvent(e) || e.envelope.event.type !== "diff.captured") continue;
    const d = e.envelope.event;
    if (d.round !== round) {
      round = d.round;
      parts = new Map();
    }
    parts.set(d.repo ?? "", { files: d.files.length, added: d.files.reduce((n, f) => n + (f.added ?? 0), 0), removed: d.files.reduce((n, f) => n + (f.removed ?? 0), 0) });
  }
  if (parts.size === 0) return null;
  const all = [...parts.values()].reduce((a, b) => ({ files: a.files + b.files, added: a.added + b.added, removed: a.removed + b.removed }));
  return all.files === 0 ? "No change" : `${plural(all.files, "file")}, +${all.added} −${all.removed}`;
}

// The findings of a review in words, the most severe first. Every page names them so.
export function findingWords(findings: readonly Pick<Finding, "severity">[]): string[] {
  const n = (s: Finding["severity"]) => findings.filter((f) => f.severity === s).length;
  return (["blocker", "major", "minor", "note"] as const).flatMap((s) => (n(s) === 0 ? [] : [s === "major" || s === "minor" ? `${n(s)} ${s}` : plural(n(s), s)]));
}

type Parsed = Extract<Event, { type: "review.parsed" }>;

// The last review that the run used.
function lastReview(events: readonly FeedEvent[]): Parsed | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e && !isUnknownEvent(e) && e.envelope.event.type === "review.parsed" && e.envelope.event.unused_review === undefined) return e.envelope.event;
  }
  return undefined;
}

function reviewNote(parsed: Parsed | undefined): string | null {
  if (parsed === undefined) return null;
  const { review } = parsed;
  if (review === undefined) return "No valid report";
  const words = findingWords(review.findings);
  return words.length === 0 ? "No finding" : words.slice(0, 2).join(", ");
}

// How much the last judged round checked. The events say it also for runs that ended before the server stored it.
function lastCheck(run: Pick<Run, "gates_checked" | "only_too_large">, events: readonly FeedEvent[]): { scope: CheckScope; large: boolean } {
  let verdict: Extract<Event, { type: "gates.verdict" }> | undefined;
  const results: GateResult[] = [];
  for (const e of events) {
    if (isUnknownEvent(e)) continue;
    const { event } = e.envelope;
    if (event.type === "gates.verdict") verdict = event;
    else if (event.type === "gate.finished") results.push(event);
  }
  if (verdict === undefined) return { scope: run.gates_checked ?? "all", large: run.only_too_large === true };
  const { round, verdicts, trees } = verdict;
  return { scope: checkScope({ verdicts, results: results.filter((r) => r.round === round) }, trees?.map((t) => t.repo)), large: onlyTooLarge(verdict) };
}

const PASSED: Record<Exclude<CheckScope, "none">, string> = { all: "passed", part: "passed in part", unknown: "did not fail" };

function gatesNote(view: StageView, passed: boolean | undefined, { scope, large }: ReturnType<typeof lastCheck>): string | null {
  const last = view.attempts.at(-1);
  if (last === undefined) return null;
  const earlier = passed === false ? ", on an earlier change" : "";
  switch (last.status) {
    case "running":
      return `Round ${last.round} runs`;
    case "passed":
      if (view.unchecked === true) return "No gates configured";
      if (scope === "none") return `Nothing was checked${earlier}`;
      return `${PASSED[scope].charAt(0).toUpperCase()}${PASSED[scope].slice(1)} in round ${last.round}${earlier}`;
    case "failed":
      return `${large ? "Over the size limit" : "Failed"} in round ${last.round}`;
    case "stopped":
      return `Stopped in round ${last.round}`;
    case "skipped":
      return "Skipped";
  }
}

export function stationFacts(run: Pick<Run, "state" | "mode" | "gates_passed" | "gates_checked" | "only_too_large">, events: readonly FeedEvent[], stages: readonly StageView[], now: number): Record<StationId, StationFact> {
  // The gates of a verify-only run run once, on the base commit: its Check station.
  const onBase = run.mode === "verify";
  const stagesOf = (id: StationId): readonly Stage[] => (onBase && id === "check" ? ["baseline"] : onBase && id === "prepare" ? ["prepare"] : STAGES_OF[id]);
  const view = (stage: Stage) => stages.find((s) => s.stage === stage);
  const fact = (id: StationId, note: string | null): StationFact => {
    const views = stagesOf(id).flatMap((s) => view(s) ?? []);
    const attempts = views.flatMap((v) => v.attempts.map((a) => ({ stage: v.stage, a })));
    const only = views.length === 1;
    return {
      note,
      spent: attempts.length === 0 ? undefined : attempts.reduce((n, { a }) => n + spentIn(a, now), 0),
      rounds: attempts.map(({ stage, a }) => `${only ? "round" : `${STAGE_LABEL[stage]}, round`} ${a.round}: ${OUTCOME[a.status]}${a.reason ? `: ${a.reason}` : ""}`),
    };
  };
  const gates = view("gates");
  const baseline = view("baseline");
  const baseNote = !onBase || !baseline?.attempts.length ? null : baseline.status === "running" ? "Runs on the base" : baseline.status === "failed" ? "Failed on the base" : "Ran on the base";
  const check = fact("check", baseNote ?? (gates && gatesNote(gates, run.gates_passed, lastCheck(run, events))) ?? (run.gates_passed === false ? "Not passed" : null));
  if (gates?.unchecked === true && gates.status === "passed") check.rounds.push(NO_GATES);
  const reviewed = view("review");
  const review = fact("review", reviewed?.status === "running" ? "Reads the change" : reviewed?.status === "skipped" ? "Skipped" : reviewNote(lastReview(events)));
  const you = fact("you", null);
  // The wait of the person is not work of the run.
  you.spent = undefined;
  const prepare = fact("prepare", baseline?.status === "running" ? "Checks the base commit" : baseline?.status === "failed" ? "Base commit did not pass" : null);
  // The same for the wait at a plan, which leaves the stage of preparing open.
  if (run.state === "needs_input") prepare.spent = undefined;
  return {
    prepare,
    build: fact("build", run.state === "running" && (view("implement")?.status === "running" || view("fix")?.status === "running") ? null : changeNote(events)),
    check,
    review,
    you,
  };
}

type SeenRun = Pick<Run, "mode" | "gates_passed" | "gates_checked" | "only_too_large" | "nothing_to_change">;

// The stations as the run page shows them. The run alone says less (stationsOf); its events say what each one found.
export function seenStations(run: SeenRun, stations: readonly Station[], events: readonly FeedEvent[], stages: readonly StageView[]): Station[] {
  const view = (stage: Stage) => stages.find((s) => s.stage === stage);
  const last = (...of: Stage[]) => of.flatMap((stage) => view(stage)?.attempts ?? []).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1)?.status;
  const seen: Record<StationId, (s: Station) => Station> = {
    prepare: (s) => {
      if (run.mode !== "verify" && last("baseline") === "failed") return { id: s.id, state: "failed", word: "base commit did not pass" };
      return s.state === "past" && last("prepare") === "passed" ? { ...s, word: "done" } : s;
    },
    build: (s) => (s.state === "past" && last("implement", "fix") === "passed" ? { ...s, word: "done" } : s),
    check: (s) => (run.mode === "verify" ? seenOnBase(s, last("baseline")) : seenGates(s, run, last("gates"), view("gates")?.unchecked === true, lastCheck(run, events))),
    review: (s) => seenReview(s, last("review"), lastReview(events), last("evaluate", "deliver") !== undefined),
    you: (s) => s,
  };
  return stations.map((s) => (s.state === "works" ? s : seen[s.id](s)));
}

type Last = StageAttempt["status"] | undefined;

function seenOnBase(s: Station, last: Last): Station {
  if (last === "failed") return { id: s.id, state: "failed", word: "failed on the base" };
  return last === "passed" ? { id: s.id, state: s.state === "none" ? "past" : s.state, word: "ran on the base" } : s;
}

function seenGates(s: Station, run: SeenRun, last: Last, unchecked: boolean, { scope, large }: ReturnType<typeof lastCheck>): Station {
  const { id, state } = s;
  if (last === "passed" && unchecked) return { id, state: "none", word: "no gates" };
  if (last === "passed" && scope === "none") return { id, state: "none", word: NOT_CHECKED };
  if (last === "failed" && large) return { id, state: "none", word: OVER_SIZE };
  if (last === "failed") return state === "hold" && run.nothing_to_change === true ? s : { id, state: "failed" };
  if (last === "passed" && (state === "past" || state === "none")) return { id, state: "past", word: PASSED[scope as keyof typeof PASSED] };
  if (last === "passed" && (state === "back" || state === "failed")) return { id, state, word: `${PASSED[scope as keyof typeof PASSED]} on an earlier change` };
  return last === "skipped" && (state === "past" || state === "none") ? { id, state: "none", word: "skipped" } : s;
}

function seenReview(s: Station, last: Last, parsed: Parsed | undefined, over: boolean): Station {
  const { id, state } = s;
  if (last === "failed") return { id, state: "failed", word: parsed !== undefined && parsed.review === undefined ? "no valid report" : parsed?.review?.findings.some((f) => f.severity === "blocker") ? "blockers found" : "failed" };
  if (last === "passed") return state === "past" ? { id, state, word: "done" } : state === "todo" ? { id, state: "back", word: "read an earlier change" } : s;
  if (state !== "past") return s;
  if (last === "skipped") return { id, state: "none", word: "skipped" };
  return last === undefined && over ? { id, state: "none", word: "no review" } : s;
}
