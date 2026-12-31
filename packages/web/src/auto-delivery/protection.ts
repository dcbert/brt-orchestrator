import {
  PROTECTION_CHECK_EVERY_MS,
  isOldClaim,
  protectionReasonText,
  protectionSummary,
  type AutoDeliveryRepo,
  type ProtectionClaim,
  type ProtectionState,
  type ProtectionSummary,
} from "@brt/protocol";
import { agoLong } from "../format.ts";

// The protection of the default branch as the runners of the bound machines read it: one of three lines, never folded
// into one another. Unknown is never shown as protected, and for the warning it counts as not protected.

export const PROTECTED_HEAD = "Protected on the forge with a required check";
export const UNPROTECTED_HEAD = "Not protected on the forge with a required check";
export const UNKNOWN_HEAD = "Not known whether the default branch is protected with a required check";
export const NO_INDEPENDENT_CHECK = "No independent check: the runner's word is the only check before a merge.";
export const NEVER_READ = "no runner has answered yet";
export const OLD_ANSWER = "This answer is old: check again.";
export const DIFFER_TEXT = "The bound machines do not agree. The strict answer counts.";
export const MACHINES_TEXT = "Each bound machine counts: the forge login of each runner decides whether a check binds it.";
export const STATE_WORDS: Readonly<Record<ProtectionState, string>> = { protected: "protected", unprotected: "not protected", unknown: "not known" };

export type MachineView = { machine_id: string; state: ProtectionState; reason?: string; ago?: string };

export type ProtectionView = {
  state: ProtectionState;
  // warn: the permanent warning of a repo without a known required check.
  warn: boolean;
  head: string;
  // Fixed words for the reason; never runner text.
  reason?: string;
  // Text from the runner or the forge: shown only as untrusted text.
  detail?: string;
  branch?: string;
  checks: string[];
  checks_left_out: number;
  // Who said it and when; absent when no runner answered.
  said?: { machine_id: string; ago: string; old: boolean; by_server: boolean };
  // Each bound machine and what counts for it, when they differ or one has not answered.
  machines?: MachineView[];
  differ: boolean;
};

export function summaryView(summary: ProtectionSummary, now: number): ProtectionView {
  const deciding = summary.deciding;
  const head = summary.state === "protected" ? PROTECTED_HEAD : summary.state === "unprotected" ? UNPROTECTED_HEAD : UNKNOWN_HEAD;
  const view: ProtectionView = { state: summary.state, warn: summary.state !== "protected", head, checks: [], checks_left_out: 0, differ: summary.differ };
  const claim = deciding?.claim;
  if (deciding === undefined) {
    view.reason = NEVER_READ;
    return view;
  }
  if (summary.state === "protected" && claim !== undefined) {
    view.checks = claim.required_checks;
    view.checks_left_out = claim.checks_left_out ?? 0;
  } else {
    view.reason = protectionReasonText(deciding.reason);
    if (claim?.detail !== undefined && claim.detail !== "" && deciding.reason === claim.reason) view.detail = claim.detail;
  }
  if (claim?.branch !== undefined) view.branch = claim.branch;
  if (claim !== undefined) view.said = { machine_id: claim.machine_id, ago: agoLong(claim.read_at, now), old: isOldClaim(claim.read_at, now), by_server: claim.by_server === true };
  if (summary.machines.length > 1 || summary.machines.some((m) => m.claim === undefined)) {
    view.machines = summary.machines.map((m) => ({
      machine_id: m.machine_id,
      state: m.state,
      ...(m.state !== "protected" && m.reason !== undefined ? { reason: protectionReasonText(m.reason) } : {}),
      ...(m.claim !== undefined ? { ago: agoLong(m.claim.read_at, now) } : {}),
    }));
  }
  return view;
}

export const entryProtectionView = (entry: AutoDeliveryRepo | undefined, now: number): ProtectionView => summaryView(protectionSummary(entry, now), now);

// One claim read for the confirmation, before the repo is bound.
export const claimView = (claim: ProtectionClaim, now: number): ProtectionView =>
  summaryView(
    protectionSummary({ binding: { project: claim.project, machines: [{ id: claim.machine_id, enrolled_at: claim.enrolled_at }] }, protection: [claim] }, now),
    now,
  );

// When the repo's protection can be read again: the server allows one read per PROTECTION_CHECK_EVERY_MS.
export function checkReadyAt(entry: AutoDeliveryRepo | undefined): number {
  const newest = Math.max(...(entry?.protection ?? []).map((c) => Date.parse(c.read_at)).filter(Number.isFinite), Number.NEGATIVE_INFINITY);
  return newest + PROTECTION_CHECK_EVERY_MS;
}
