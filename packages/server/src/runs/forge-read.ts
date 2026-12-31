import type { MergeForgeRead, MergeRepoResult } from "@brt/protocol";

// The runner stops with these, and with head_moved, only after it saw the change request open.
const SAW_OPEN: ReadonlySet<string> = new Set(["conflict", "review_required", "forge_refused", "method_differs", "merge_queue", "no_protection", "too_large", "binary_file", "protected_path", "draft", "base_branch_differs", "auto_merge_on", "base_moved"]);

function checksWord({ total, passed, failed, pending, suites_pending = 0, suites_failed = 0 }: NonNullable<MergeRepoResult["checks"]>): NonNullable<MergeForgeRead["checks"]> {
  if (failed > 0 || suites_failed > 0) return "failing";
  if (pending > 0 || suites_pending > 0 || passed !== total) return "pending";
  return total === 0 ? "none" : "passing";
}

/** A read says nothing once the server does not know whether the change is merged: it may be older than the merge. */
export const shownRead = (state: string, read: MergeForgeRead | undefined): MergeForgeRead | undefined => (state === "unknown" || state === "not_known" ? undefined : read);

/** What one entry of merge.finished says of its change request. undefined: nothing new. null: what was read before may not be true any more. */
export function forgeRead(entry: MergeRepoResult, at: string): MergeForgeRead | null | undefined {
  if (entry.state === "unknown") return null;
  const checks = entry.checks === undefined ? {} : { checks: checksWord(entry.checks) };
  if (entry.state === "merged") return { state: "merged", ...checks, checked_at: at };
  // Its check counts are of the delivered commit, which is not the head any more.
  if (entry.code === "head_moved") return { state: "open", head_moved: true, checked_at: at };
  if (entry.code === "not_open") return entry.change_request === "merged" || entry.change_request === "closed" ? { state: entry.change_request, checked_at: at } : null;
  // The checks are read only from an open change request.
  if (entry.checks !== undefined || entry.state === "waiting" || SAW_OPEN.has(entry.code ?? "")) return { state: "open", ...checks, checked_at: at };
  return undefined;
}
