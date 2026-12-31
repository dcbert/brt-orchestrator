import { z } from "zod";
import { ReviewDate } from "./memory-staleness.ts";
import { MemoryAnchor, MemoryAnchors, MemoryBody, MemoryConcept, MemoryKind, MemoryTextOrigin, MemoryTitle } from "./memory.ts";
import { Timestamp } from "../models.ts";

// Memory nodes that code proposes from the stored events of finished runs. Nothing is stored before a person accepts one.

export const MEMORY_SUGGESTION_LIMITS = {
  // One read of a repo or workspace.
  suggestions: 50,
  // Runs that ended in the last `days` days, and of those the newest `runs`.
  days: 30,
  runs: 500,
  // Review blockers of one run, and open decisions of one run: the first ones.
  perRun: 100,
} as const;

// <run id>:<suggested kind>:<cursor of the stored event>[.<index in it>]. It holds no text.
export const MemorySuggestionKey = z.string().regex(/^[\w-]{1,100}:(finding|decision|change_request|rejection):[1-9]\d{0,15}(\.\d{1,6})?$/, "this is not the key of a suggestion");

// What a suggestion was made from. Not an enum: a page must be able to read the word of a newer server.
export const MEMORY_SUGGESTION_FROM = ["review_blocker", "open_decision", "override", "request_changes", "discard"] as const;
export type MemorySuggestionFrom = (typeof MEMORY_SUGGESTION_FROM)[number];

export const MemorySuggestion = z.object({
  key: MemorySuggestionKey,
  from: z.string(),
  kind: MemoryKind,
  title: z.string(),
  body: z.string(),
  // true: the text was longer than a node keeps, so its end is missing.
  cut: z.literal(true).optional(),
  anchors: z.array(MemoryAnchor),
  // Who wrote the words. An accepted node keeps it, also when the person changed the text.
  text_origin: MemoryTextOrigin,
  run_id: z.string(),
  ticket: z.string().optional(),
  // When the event was stored.
  at: Timestamp,
});
export type MemorySuggestion = z.infer<typeof MemorySuggestion>;

export const MemorySuggestionList = z.object({
  // false: memory is off for this repo or workspace, and the list is empty.
  enabled: z.boolean(),
  // Newest run first.
  suggestions: z.array(MemorySuggestion).max(MEMORY_SUGGESTION_LIMITS.suggestions),
  // true: there are more than these.
  more: z.boolean(),
  // true: the limit of runs left out older runs of the time window.
  runs_left_out: z.literal(true).optional(),
  // true: a run has more blockers or open decisions than `perRun`, and the rest is not suggested.
  entries_left_out: z.literal(true).optional(),
});
export type MemorySuggestionList = z.infer<typeof MemorySuggestionList>;

// What the person saved in the form. The server takes the scope, the source and the origin of the text from the run.
export const AcceptMemorySuggestionRequest = z
  .object({
    key: MemorySuggestionKey,
    kind: MemoryKind,
    title: MemoryTitle,
    body: MemoryBody.default(""),
    anchors: MemoryAnchors.default([]),
    concept: MemoryConcept.optional(),
    review_after: ReviewDate.optional(),
  })
  .strict();
export type AcceptMemorySuggestionRequest = z.infer<typeof AcceptMemorySuggestionRequest>;

export const DismissMemorySuggestionRequest = z.object({ key: MemorySuggestionKey }).strict();
export type DismissMemorySuggestionRequest = z.infer<typeof DismissMemorySuggestionRequest>;
