import type { MergedBy, MergeRepoResult } from "@brt/protocol";
import type { StateChange } from "./run-state.ts";

// A person merges or closes the change request while the server waits to merge it: what the answer `not_open` of the
// runner makes of it. One entry of the answer at a time, so every repo of a delivery can be read alone. The caller has
// checked that the entry answers for the commit of its target.

type Entry = Pick<MergeRepoResult, "commit_sha" | "change_request" | "head_sha_now" | "other_base" | "earlier_call">;

export type NotOpen =
  | { kind: "delivered" | "elsewhere" | "unproven"; by: MergedBy }
  | { kind: "closed" }
  // No word of the forge, or one the server does not know.
  | { kind: "unknown" };

export function readNotOpen(entry: Entry): NotOpen {
  if (entry.change_request === "closed") return { kind: "closed" };
  if (entry.change_request !== "merged") return { kind: "unknown" };
  if (entry.head_sha_now === undefined) return { kind: "unproven", by: "not_known" };
  // A merge call of brt is bound to the delivered commit, so another commit was not merged by it.
  if (entry.head_sha_now !== entry.commit_sha) return { kind: "elsewhere", by: "forge" };
  const by = entry.earlier_call === true ? "not_known" : "forge";
  return { kind: entry.other_base === undefined ? "delivered" : "elsewhere", by };
}

const WHO: Readonly<Record<MergedBy, string>> = {
  forge: "It was merged on the forge, not by BRT",
  not_known: "It is not known whether BRT or a person merged it",
};

// cr: names the change request, with its link. null: nothing more is known than that it is not open.
export function notOpenChange(cr: string, entry: Entry): (StateChange & { reason: string }) | null {
  const read = readNotOpen(entry);
  const attention = (cause: "merge_refused" | "merge_unconfirmed", reason: string) => ({ state: "needs_attention", cause, reason }) as const;
  switch (read.kind) {
    case "delivered":
      return { state: "delivered", reason: `${cr} is merged at the delivered commit. ${WHO[read.by]}.` };
    case "elsewhere": {
      const commit = entry.head_sha_now === entry.commit_sha ? `at the delivered commit ${entry.commit_sha}` : `at the commit ${entry.head_sha_now}, not at the delivered commit ${entry.commit_sha}`;
      const base = entry.other_base === undefined ? "" : `, into the branch ${JSON.stringify(entry.other_base)}, not into the base branch of the run`;
      return attention("merge_unconfirmed", `${cr} is merged ${commit}${base}. ${WHO[read.by]}. Check what is on the default branch`);
    }
    case "unproven":
      return attention("merge_unconfirmed", `${cr} is merged. The runner did not say at which commit, so it is not known whether that is the delivered change. ${WHO[read.by]}. Check what is on the default branch`);
    case "closed":
      return attention("merge_refused", `not merged automatically: ${cr} was closed on the forge without a merge`);
    case "unknown":
      return null;
  }
}

// The forge said nothing with the answer, and a later read did.
export const laterWord = (cr: string, state: "open" | "merged" | "closed"): string =>
  state === "merged"
    ? `Read later: ${cr} is merged on the forge. It is not known at which commit, and not whether BRT or a person merged it. Check what is on the default branch`
    : state === "closed"
      ? `Read later: ${cr} was closed on the forge without a merge`
      : `Read later: ${cr} is open`;
