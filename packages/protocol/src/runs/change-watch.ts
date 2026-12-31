import { z } from "zod";
import { changeRequestWords } from "../models.ts";

export const WATCH_LIMITS = { checks: 20, check_name: 100 } as const;

// Why the checks of a change request are not known. no_access: the forge said that the login may not read them.
// Never read as passed or as failed.
export const ChecksUnknown = z.enum(["no_access", "not_read"]).catch("not_read");
export type ChecksUnknown = z.infer<typeof ChecksUnknown>;
// GitHub's answer to a token that has no permission for its Checks API, as every fine-grained token.
export const NO_CHECKS_ACCESS = /not accessible by (personal access token|integration)/i;
export const CHECKS_ACCESS_HELP = "A fine-grained GitHub token cannot read checks. Log gh in on the worker in the browser, or with a classic token with the scope repo.";
export const CHECKS_UNKNOWN_WORDS: Readonly<Record<ChecksUnknown, string>> = {
  no_access: "The login of the worker may not read them.",
  not_read: "The forge did not answer that question.",
};
// The preflight check of a repo whose checks the worker cannot read.
export const CHECKS_PREFLIGHT_ID = "checks_read";

// What the forge says about an open change request next to its state and checks, as the runner read it. A field that is
// absent is not known. Never the text of a comment or a review. Only for people: no stage, gate or delivery reads it.
export const ChangeFacts = z.object({
  // Names of the failing checks, the first ones only. Untrusted text of the forge.
  failing_checks: z.array(z.string().max(WATCH_LIMITS.check_name)).max(WATCH_LIMITS.checks).optional(),
  // unknown: the forge has not computed it yet.
  mergeable: z.enum(["yes", "conflict", "unknown"]).optional(),
  // How many reviewers ask for changes now.
  changes_requested: z.number().int().nonnegative().optional(),
  comments: z.number().int().nonnegative().optional(),
});
export type ChangeFacts = z.infer<typeof ChangeFacts>;

// Why an open change request of a delivered run needs a look, in the order a page names them.
export const LookReason = z.enum(["checks", "conflict", "changes_requested"]);
export type LookReason = z.infer<typeof LookReason>;

export interface ChangeRead {
  state?: "open" | "merged" | "closed" | undefined;
  checks?: "none" | "pending" | "passing" | "failing" | undefined;
  facts?: ChangeFacts | undefined;
}

/**
 * The reasons after a new read. A fact that this read does not know keeps its reason of before: the forge forgets
 * whether a change can be merged each time the base branch moves, and the mark must not go and come back with it.
 * Without any facts (an older runner) only the checks count.
 */
export function nextLook(before: readonly LookReason[] | undefined, { state, checks, facts }: ChangeRead): LookReason[] {
  if (state !== "open") return [];
  const holds: Record<LookReason, boolean | undefined> = {
    checks: checks === undefined ? undefined : checks === "failing",
    conflict: facts === undefined ? false : facts.mergeable === undefined || facts.mergeable === "unknown" ? undefined : facts.mergeable === "conflict",
    changes_requested: facts === undefined ? false : facts.changes_requested === undefined ? undefined : facts.changes_requested > 0,
  };
  return LookReason.options.filter((reason) => holds[reason] ?? before?.includes(reason) ?? false);
}

export const LOOK_WORDS: Readonly<Record<LookReason, string>> = {
  checks: "checks fail",
  conflict: "it conflicts with its base branch",
  changes_requested: "a review asks for changes",
};

export const lookTitle = (forge: string | undefined): string => `The ${changeRequestWords(forge).long} needs a look`;

// For the notices. Fixed words only: no name of a check and no other text of the forge.
export const lookText = (look: readonly LookReason[], forge: string | undefined): string => `${lookTitle(forge)}: ${look.map((reason) => LOOK_WORDS[reason]).join(", ")}.`;
