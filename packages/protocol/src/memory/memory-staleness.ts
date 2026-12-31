import { z } from "zod";

// How far the code has moved since a memory node was recorded. The marks come from the stored file list of each
// delivered run. They inform: nothing retires or blocks a node because of them.

export const ReviewDate = z.iso.date("the review date must be a date such as 2026-12-31");

// The newest delivered run that took away a file that an anchor of the node names.
export const MemoryNeedsReview = z.object({ run_id: z.string(), cause: z.enum(["deleted", "renamed"]) });
export type MemoryNeedsReview = z.infer<typeof MemoryNeedsReview>;

// Every field is optional: a node that no delivered run touched has none, and an older server sends none.
const staleness = z.object({
  // Delivered runs that changed a file under an anchor since the node was made or last confirmed.
  touched_since: z.number().int().positive().optional(),
  last_touched_run: z.string().optional(),
  needs_review: MemoryNeedsReview.optional(),
  // After this day (UTC) the node is in the "needs review" filter.
  review_after: ReviewDate.optional(),
  // When a person last said that the node is still true.
  confirmed_at: z.iso.datetime({ offset: true }).optional(),
});
export const memoryStalenessFields = staleness.shape;
export type MemoryStaleness = z.infer<typeof staleness>;

// POST /api/memory/nodes/:id/confirm. touched_since: the count the person saw, 0 for none. The server refuses another
// one, so a delivery that the person did not see is never confirmed.
export const ConfirmMemoryNodeRequest = z.object({ touched_since: z.number().int().nonnegative() }).strict();
export type ConfirmMemoryNodeRequest = z.infer<typeof ConfirmMemoryNodeRequest>;

export const utcDay = (ms: number = Date.now()): string => new Date(ms).toISOString().slice(0, 10);

export const reviewIsDue = (node: Pick<MemoryStaleness, "review_after">, today: string = utcDay()): boolean => node.review_after !== undefined && node.review_after < today;

// The staleness of a node as one short line without a line break, for an agent and for a person. It holds only
// counts, dates and a commit, never text of the node. undefined: nothing to say.
export function stalenessText(node: MemoryStaleness & { source: { base_sha?: string | undefined } }, today: string = utcDay()): string | undefined {
  const parts: string[] = [];
  if (node.needs_review !== undefined) parts.push(`needs review: an anchored file was ${node.needs_review.cause}`);
  if (reviewIsDue(node, today)) parts.push(`needs review: its review date ${node.review_after} has passed`);
  const touched = node.touched_since ?? 0;
  if (touched > 0) {
    const base = node.source.base_sha;
    const since = node.confirmed_at !== undefined ? `a person confirmed it on ${node.confirmed_at.slice(0, 10)}` : `it was recorded${base === undefined ? "" : ` at base ${base.slice(0, 7)}`}`;
    parts.push(`${touched} delivered ${touched === 1 ? "change" : "changes"} touched its paths since ${since}`);
  }
  return parts.length === 0 ? undefined : parts.join("; ");
}
