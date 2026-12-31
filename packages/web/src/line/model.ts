import { runPreset, type Run, type Stage } from "@brt/protocol";

export type StationId = "prepare" | "build" | "check" | "review" | "you";

// past: the run went past it. works: busy now. need: waits for a person. approved: a person approved. merged: the change
// was merged and nobody approved it here. hold: the run stopped here and a person decides at the last station. back: it
// ran before the last work on the change. none: the run went past it and it has no result. todo: not reached.
export type StationState = "past" | "works" | "need" | "failed" | "approved" | "merged" | "hold" | "back" | "none" | "todo";

export interface Station {
  id: StationId;
  state: StationState;
  // What the state means here, where the general word would say too much or too little.
  word?: string;
}

export const STATION_LABEL: Record<StationId, string> = { prepare: "Prepare", build: "Build", check: "Check", review: "Review", you: "You" };

export const OVER_SIZE = "over the size limit";
export const NOT_CHECKED = "nothing checked";
const BEING_MERGED = "being merged";

// Nobody is at the last station of a change that BRT merges by itself, or that was merged without an approval here.
export const stationName = (s: Station): string => (s.state === "merged" ? "Merged" : s.word === BEING_MERGED ? "Deliver" : STATION_LABEL[s.id]);

// Only what the run itself can say: that it went past a station does not say that the station found nothing.
const STATE_LABEL: Record<StationState, string> = {
  past: "reached",
  works: "working",
  need: "needs you",
  failed: "failed",
  approved: "approved",
  merged: "merged",
  hold: "stopped here",
  back: "ran on an earlier change",
  none: "no result",
  todo: "not reached",
};

export const stationWord = (s: Station): string => s.word ?? STATE_LABEL[s.state];

const STATION_OF: Record<Stage, StationId> = {
  prepare: "prepare",
  baseline: "prepare",
  implement: "build",
  fix: "build",
  gates: "check",
  review: "review",
  evaluate: "you",
  deliver: "you",
};

type LineRun = Pick<Run, "kind" | "state" | "stage" | "mode" | "verify_gates" | "preset" | "fix_rounds" | "gates_passed" | "gates_checked" | "only_too_large" | "nothing_to_change" | "delivered_by" | "merge">;

function placed(run: LineRun): { ids: StationId[]; at: number } {
  const ids: StationId[] = ["prepare", "build"];
  if (run.kind === "ticket") {
    if (run.mode !== "verify" || run.verify_gates) ids.push("check");
    if (run.mode !== "verify" && runPreset(run).review) ids.push("review");
  }
  ids.push("you");
  return { ids, at: Math.max(0, ids.indexOf(run.stage ? STATION_OF[run.stage] : run.kind === "prompt" && run.state !== "preparing" && run.state !== "queued" ? "build" : "prepare")) };
}

// A prompt run has no gates and no review, and a verify-only run or a preset without a review leaves stations out.
// A session that a person started in a terminal is not on the line.
export function stationsOf(run: LineRun): Station[] {
  if (run.kind === "terminal") return [];
  const { ids, at } = placed(run);
  // A waiting plan belongs to the first station: nothing is built yet, so nothing waits at the last one.
  if (run.state === "needs_input" && ids[at] === "prepare") return ids.map((id) => ({ id, state: id === "prepare" ? "need" : "todo" }));
  return ids.map((id, i) => ({ id, ...(id === "you" ? youAt(run, i === at) : stationAt(run, id, i, at)) }));
}

type At = Omit<Station, "id">;

const WORKS: ReadonlySet<Run["state"]> = new Set(["preparing", "running"]);
const WAITS: ReadonlySet<Run["state"]> = new Set(["needs_attention", "needs_input"]);

function stationAt(run: LineRun, id: StationId, i: number, at: number): At {
  if (run.state === "queued") return { state: "todo" };
  if (i === at && WORKS.has(run.state)) return { state: "works" };
  if (i === at && run.state === "failed") return { state: "failed" };
  if (id === "check") return checkAt(run, i - at);
  // The review starts only after gates that passed.
  if (i > at || (id === "review" && i < at && run.gates_passed !== true)) return { state: "todo" };
  return { state: i === at && WAITS.has(run.state) ? "hold" : "past" };
}

// gates_passed is false after a round that failed, and from the moment new work starts after any round. It is true for a
// repo without gates too: only the events of the run can say more.
function checkAt(run: LineRun, from: number): At {
  const passed = run.gates_passed;
  if (from > 0) return { state: passed === undefined && (run.fix_rounds ?? 0) === 0 ? "todo" : "back" };
  if (passed === false && run.only_too_large === true) return { state: "none", word: OVER_SIZE };
  if (passed === false) return run.state === "to_evaluate" && run.nothing_to_change ? { state: "hold" } : { state: "failed", word: "not passed" };
  if (passed === true && run.gates_checked === "none") return { state: "none", word: NOT_CHECKED };
  if (from === 0) return { state: WAITS.has(run.state) ? "hold" : "past" };
  return passed === undefined ? { state: "none" } : { state: "past", word: "did not fail" };
}

function youAt(run: LineRun, here: boolean): At {
  switch (run.state) {
    case "preparing":
    case "running":
      return { state: here ? "works" : "todo" };
    case "needs_attention":
    case "needs_input":
    case "to_evaluate":
      return { state: "need" };
    case "delivering":
      return { state: "works", word: "being delivered" };
    case "merging":
      return { state: "works", word: BEING_MERGED };
    case "delivered":
      return endOf(run);
    case "failed":
      return { state: here ? "failed" : "todo" };
    case "queued":
    case "discarded":
    case "ended":
      return { state: "todo" };
  }
}

// Who ended a delivered run. Only a ticket run that did not end by its own merge step has an approval behind it, and
// where the run cannot tell, it says only that it is delivered.
export function endOf(run: Pick<LineRun, "kind" | "mode" | "delivered_by" | "merge">): At {
  if (run.delivered_by === "auto") return { state: "merged", word: "automatically" };
  const { merge } = run;
  if (merge?.merged_by === "forge") return { state: "merged", word: "on the forge" };
  const unclear = merge?.merged_by === "not_known" || (merge?.state === "merged" && merge.code === undefined) || merge?.repos?.every((r) => r.state === "merged" || r.change_request === "merged") === true;
  if (run.kind !== "ticket" || run.mode === "verify" || unclear) return { state: "past", word: "delivered" };
  return { state: "approved" };
}

// The band before a station is full when the run has passed it.
export const bandFilled = (before: Station | undefined, station: Station) => before !== undefined && before.state !== "todo" && before.state !== "hold" && station.state !== "todo";

// The part of a loop that a fix round draws from Check back to Build, while the run has both.
export const hasLoop = (run: LineRun) => run.kind === "ticket" && (run.fix_rounds ?? 0) > 0;

// The whole line in words, for a screen reader: only the stations that say something. The last one speaks for the run.
export function lineWords(stations: readonly Station[]): string {
  return stations
    .filter((s) => s.state !== "todo")
    .map((s) => (s.id !== "you" ? `${STATION_LABEL[s.id]} ${stationWord(s)}` : s.state === "merged" ? `merged ${s.word ?? ""}`.trim() : stationWord(s)))
    .join(", ");
}

export const STATIONS: readonly StationId[] = ["prepare", "build", "check", "review", "you"];

// Where a run stands now. Null for a run that waits in the queue and for a session of a person.
export function stationNow(run: LineRun): Station | null {
  const here = stationsOf(run)[placed(run).at];
  return here === undefined || here.state === "todo" ? null : here;
}

export interface LaneGroup<T> {
  // Null: sessions of a person in a terminal, which are not on the line.
  station: StationId | null;
  runs: T[];
}

// The working runs by the station they are at, the nearest to the person first. Inside a station the order stays.
export function laneGroups<T extends LineRun>(runs: readonly T[]): LaneGroup<T>[] {
  const by = new Map<StationId | null, T[]>();
  for (const run of runs) {
    const station = stationNow(run)?.id ?? null;
    by.set(station, [...(by.get(station) ?? []), run]);
  }
  const order: (StationId | null)[] = [...STATIONS.toReversed(), null];
  return order.flatMap((station) => {
    const at = by.get(station);
    return at === undefined ? [] : [{ station, runs: at }];
  });
}
