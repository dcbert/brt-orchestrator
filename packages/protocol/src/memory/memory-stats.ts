import { z } from "zod";
import { MemoryKind, MemoryNodeId } from "./memory.ts";
import { Timestamp } from "../models.ts";

// GET /api/memory/stats: what the memory of one repo or workspace was used for, counted from the memory log and the
// stored events of its ticket runs. Only counts and times: no word of a note, a ticket or a report.

// The weekly rows go back at most this many weeks.
export const MEMORY_STATS_WEEKS = 12;

const Count = z.number().int().nonnegative();

// How often something happened in the runs that can tell it. runs: the runs with data for it; hit: those with at least
// one; total: the sum. runs 0 means "no data", never "none happened".
export const MemoryMeasure = z.object({ runs: Count, hit: Count, total: Count });
export type MemoryMeasure = z.infer<typeof MemoryMeasure>;

export const MemoryRunGroup = z.object({
  // Finished runs: delivered, discarded or failed. Only these are measured.
  runs: Count,
  delivered: Count,
  discarded: Count,
  failed: Count,
  // Runs of the group that are not finished yet.
  open: Count,
  // Finished runs of the group that got at least one note.
  got_notes: Count,
  // The start of the first and of the last finished run. Absent: no finished run.
  first_at: Timestamp.optional(),
  last_at: Timestamp.optional(),
  // Fix stages after a gate round that did not pass. Data: a gate round got a verdict.
  fix_rounds: MemoryMeasure,
  // Requests for changes of a person. Data: a person approved, requested changes or discarded.
  request_changes: MemoryMeasure,
  // Blockers over all reviews of the run; one that a later review names again counts again. Data: a review was read.
  review_blockers: MemoryMeasure,
});
export type MemoryRunGroup = z.infer<typeof MemoryRunGroup>;

export const MemoryComparison = z.object({
  // Memory was switched on for the first time.
  switched_on_at: Timestamp,
  before: MemoryRunGroup,
  on: MemoryRunGroup,
  // Runs while memory was off again. Absent: it was never switched off.
  off_again: MemoryRunGroup.optional(),
  // Runs in no group: the switch changed while they were in work, or they got notes although memory was off here (a
  // workspace run gets those of its repos).
  changed_during: Count,
  notes_while_off: Count,
});
export type MemoryComparison = z.infer<typeof MemoryComparison>;

export const MemoryStatsWeek = z.object({
  // Monday 00:00 UTC.
  start: Timestamp,
  // Runs that started in the week, from `since` on, and those of them that got a note.
  runs: Count,
  runs_with_notes: Count,
  recorded: Count,
  repeats: Count,
  marked_useful: Count,
  marked_wrong: Count,
});
export type MemoryStatsWeek = z.infer<typeof MemoryStatsWeek>;

export const MemoryNumbers = z.object({
  // The first line of the memory log. Every number but the comparison counts from here to `at`.
  since: Timestamp,
  recorded: z.object({
    nodes: Count,
    by_kind: z.partialRecord(MemoryKind, Count),
    // unknown: made before the log said how.
    by_way: z.object({ remember: Count, by_hand: Count, suggestion: Count.optional(), unknown: Count }),
    repeats: Count,
    // What became of the recorded nodes.
    active: Count,
    retired: Count,
    deleted: Count,
  }),
  served: z.object({
    // Runs that got at least one note, their prompts with notes, and the characters of the notes in them.
    runs: Count,
    prompts: Count,
    chars: Count,
    // Different notes in those prompts. For a workspace also the notes of its repos.
    nodes: Count,
    // Runs of a workspace that got a note of this repo. They are counted under the workspace, not in `runs`.
    other_runs: Count,
  }),
  // Runs that started with memory on, also when the switch changed later, and those of them that got a note. Absent: the log does not say when it was on.
  with_memory: z.object({ runs: Count, got_notes: Count }).optional(),
  // Runs whose report or review names the id of a note the run got, and those notes.
  named: z.object({ runs: Count, nodes: Count }),
  // Marks of people on the Evaluate page, for the runs of `served`. shown: every note counted once per run that got it.
  // A note of a repo that a workspace run got counts for the workspace only.
  marks: z.object({ shown: Count, useful: Count, wrong: Count }),
  // Oldest first, without gaps, ending with the current week.
  weeks: z.array(MemoryStatsWeek).max(MEMORY_STATS_WEEKS),
  // Absent: the log does not say when memory was switched on.
  comparison: MemoryComparison.optional(),
});
export type MemoryNumbers = z.infer<typeof MemoryNumbers>;

export const MemoryStats = z.object({
  enabled: z.boolean(),
  // When the numbers were counted.
  at: Timestamp,
  // Every change of the switch, oldest first.
  switches: z.array(z.object({ at: Timestamp, on: z.boolean() })),
  // Absent: memory was never used here.
  numbers: MemoryNumbers.optional(),
});
export type MemoryStats = z.infer<typeof MemoryStats>;

// What a person says about a note that a run got.
export const MemoryMark = z.enum(["useful", "wrong"]);
export type MemoryMark = z.infer<typeof MemoryMark>;

// POST /api/runs/:id/memory-marks. null takes the mark away.
export const MemoryMarkRequest = z.object({ node_id: MemoryNodeId, mark: MemoryMark.nullable() }).strict();
export type MemoryMarkRequest = z.infer<typeof MemoryMarkRequest>;

// The marks of one run, by note.
export const MemoryMarks = z.object({ marks: z.record(MemoryNodeId, MemoryMark) });
export type MemoryMarks = z.infer<typeof MemoryMarks>;
