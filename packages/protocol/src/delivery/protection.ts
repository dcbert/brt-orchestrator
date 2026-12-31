import { z } from "zod";
import type { BoundMachine, RepoBinding } from "./auto-delivery.ts";
import { ForgeProject, sameForgeProject } from "./forge-project.ts";
import { Id, Timestamp } from "../models.ts";

// Whether the default branch of a repo is protected on the forge with at least one required check, as the runner of a
// bound machine read it through its own forge login. It is that runner's claim: the server stores it with the machine
// and the time the server received it, never the runner's clock. protected: at least one required check that the
// runner's login cannot skip. unprotected: the forge said there is none. unknown: anything else, never read as either.

// A runner that answers the forge.protection frame says this capability in its hello.
export const FORGE_PROTECTION = "forge_protection";

export const ProtectionState = z.enum(["protected", "unprotected", "unknown"]);
export type ProtectionState = z.infer<typeof ProtectionState>;

export const PROTECTION_LIMITS = {
  checks: 20,
  check: 200,
  detail: 300,
  branch: 255,
} as const;

// Strict default, for the owner: a "protected" claim older than this counts as not known. The design gives no value.
export const PROTECTION_OLD_MS = 24 * 60 * 60 * 1000;

// How long the server waits for a runner's answer; the runner's own deadline for all its forge calls is shorter.
export const PROTECTION_SERVER_WAIT_MS = 60 * 1000;

// One read of a repo's protection per this time, so a page or a script cannot make the runners call the forge in a loop.
export const PROTECTION_CHECK_EVERY_MS = 60 * 1000;

// A fixed word that says why a claim is not "protected". A code that a reader does not know is shown as one generic text.
export const ProtectionReason = z.string().regex(/^[a-z_]{1,40}$/);

// Why the answer is "unprotected" (the forge said so) or "unknown" (it could not be read for sure), in a person's words.
export const PROTECTION_REASONS: Readonly<Record<string, string>> = {
  no_required_check: "the forge lists no required check for the default branch",
  checks_not_enforced: "the forge lists required checks, but does not enforce them",
  login_can_skip: "the forge lists required checks, but the forge login of this runner may skip them",
  pipeline_not_required: "the project does not require a successful pipeline before a merge",
  skipped_pipeline_allowed: "the project allows a merge when the pipeline is skipped",
  forge_refused: "the forge refused the read",
  not_found: "the forge answered “not found”",
  unreadable: "the forge's answer could not be read",
  answer_changed_project: "the forge answered for another project (it may have moved or been renamed)",
  branch_unknown: "the forge did not name a default branch that can be read",
  rules_unreadable: "the branch rules could not be read",
  too_many_rules: "the branch has more rules than this runner reads",
  skip_unknown: "it could not be read whether the forge login of this runner may skip the required checks",
  failed: "the forge could not be asked",
  other_forge: "this runner reads the protection only on GitHub and GitLab",
  project_differs: "the runner reports another forge project for this repo than the bound one",
  not_this_repo: "the runner does not have this repo",
  busy: "the runner had too many reads waiting",
  too_old: "the runner of this machine is too old to read it",
  no_answer: "the runner did not answer in time",
  offline: "the runner was not connected",
  answer_invalid: "the runner's answer did not hold what it must",
  not_asked: "the runner of this machine has not answered yet",
  old: "the answer is older than a day: check again",
  gitlab_not_verified: "reading the protection is not verified for GitLab yet",
  timed_out: "the forge did not answer in time",
};
export const PROTECTION_REASON_UNKNOWN = "no known reason was given";

export const protectionReasonText = (code: string | undefined): string =>
  code !== undefined && Object.hasOwn(PROTECTION_REASONS, code) ? (PROTECTION_REASONS[code] as string) : PROTECTION_REASON_UNKNOWN;

// What the runner read. required_checks: the names of the checks, the first PROTECTION_LIMITS.checks. detail: the
// forge's own message when it refused, untrusted text.
export const ProtectionAnswer = z.object({
  state: ProtectionState,
  required_checks: z.array(z.string().max(PROTECTION_LIMITS.check)).max(PROTECTION_LIMITS.checks).optional(),
  checks_left_out: z.number().int().positive().optional(),
  reason: ProtectionReason.optional(),
  detail: z.string().max(PROTECTION_LIMITS.detail).optional(),
  branch: z.string().max(PROTECTION_LIMITS.branch).optional(),
});
export type ProtectionAnswer = z.infer<typeof ProtectionAnswer>;

// The stored claim. read_at: when the server received the answer. machine_id and enrolled_at: the machine that was
// asked, as it is bound. project: the forge project it was asked about, which is the bound one. by_server: the runner
// gave no answer (offline, too old, silent); the server wrote "unknown" with the reason itself.
export const ProtectionClaim = ProtectionAnswer.extend({
  required_checks: z.array(z.string().max(PROTECTION_LIMITS.check)).max(PROTECTION_LIMITS.checks),
  read_at: Timestamp,
  machine_id: Id,
  enrolled_at: Timestamp,
  project: ForgeProject,
  by_server: z.literal(true).optional(),
});
export type ProtectionClaim = z.infer<typeof ProtectionClaim>;

// A claim of "protected" must name a check; anything else is not a claim of protection.
export function claimFromAnswer(answer: ProtectionAnswer, asked: { machine: BoundMachine; project: ForgeProject; at: string }): ProtectionClaim {
  const checks = answer.required_checks ?? [];
  const base = { read_at: asked.at, machine_id: asked.machine.id, enrolled_at: asked.machine.enrolled_at, project: asked.project };
  if (answer.state === "protected" && checks.length === 0) return { state: "unknown", required_checks: [], reason: "answer_invalid", ...base };
  const claim: ProtectionClaim = { state: answer.state, required_checks: answer.state === "protected" ? checks : [], ...base };
  if (answer.state === "protected" && answer.checks_left_out !== undefined) claim.checks_left_out = answer.checks_left_out;
  if (answer.state !== "protected" && answer.reason !== undefined) claim.reason = answer.reason;
  if (answer.state !== "protected" && answer.detail !== undefined) claim.detail = answer.detail;
  if (answer.branch !== undefined) claim.branch = answer.branch;
  return claim;
}

// A claim the server made itself, for a runner that could not be asked or did not answer.
export const serverClaim = (reason: string, asked: { machine: BoundMachine; project: ForgeProject; at: string }): ProtectionClaim => ({
  state: "unknown",
  required_checks: [],
  reason,
  read_at: asked.at,
  machine_id: asked.machine.id,
  enrolled_at: asked.machine.enrolled_at,
  project: asked.project,
  by_server: true,
});

// A claim counts only from a machine that is bound now, as it was enrolled then, about the bound project.
export function boundClaims(claims: readonly ProtectionClaim[] | undefined, binding: RepoBinding | undefined): ProtectionClaim[] {
  if (binding === undefined || claims === undefined) return [];
  return claims.filter((c) => sameForgeProject(c.project, binding.project) && binding.machines.some((m) => m.id === c.machine_id && m.enrolled_at === c.enrolled_at));
}

// The strict answer wins: protected only when every claim says so; a claim that cannot be read beats one of the forge.
const STRICTNESS: Readonly<Record<ProtectionState, number>> = { protected: 0, unprotected: 1, unknown: 2 };
export const stricterState = (a: ProtectionState, b: ProtectionState): ProtectionState => (STRICTNESS[b] > STRICTNESS[a] ? b : a);

// What one bound machine says. claim: its stored claim, absent when it never answered. state and reason: what counts,
// so a machine without a claim and an old "protected" claim are not known.
export type MachineProtection = { machine_id: string; claim?: ProtectionClaim; state: ProtectionState; reason?: string };

export type ProtectionSummary = {
  state: ProtectionState;
  // One per bound machine, in the order of the binding.
  machines: MachineProtection[];
  // The stored claims that count.
  claims: ProtectionClaim[];
  // The machines do not all say the same.
  differ: boolean;
  // The oldest read_at of the claims that count; absent without a claim.
  read_at?: string;
  // The machine that gave the state: the first one with the strictest state.
  deciding?: MachineProtection;
};

// Protected only when every bound machine has a "protected" claim younger than PROTECTION_OLD_MS: whether a check binds
// depends on each machine's forge login.
export function protectionSummary(
  entry: { binding?: RepoBinding | undefined; protection?: readonly ProtectionClaim[] | undefined } | undefined,
  nowMs: number,
): ProtectionSummary {
  const binding = entry?.binding;
  const claims = boundClaims(entry?.protection, binding);
  const machines: MachineProtection[] = (binding?.machines ?? []).map((m) => {
    const claim = claims.find((c) => c.machine_id === m.id);
    if (claim === undefined) return { machine_id: m.id, state: "unknown", reason: "not_asked" };
    if (claim.state === "protected" && isOldClaim(claim.read_at, nowMs)) return { machine_id: m.id, claim, state: "unknown", reason: "old" };
    return { machine_id: m.id, claim, state: claim.state, ...(claim.reason !== undefined ? { reason: claim.reason } : {}) };
  });
  if (machines.length === 0) return { state: "unknown", machines, claims, differ: false };
  const state = machines.map((m) => m.state).reduce(stricterState);
  const summary: ProtectionSummary = { state, machines, claims, differ: new Set(machines.map((m) => m.state)).size > 1 };
  if (claims.length > 0) summary.read_at = claims.map((c) => c.read_at).reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
  const deciding = machines.find((m) => m.state === state);
  if (deciding !== undefined) summary.deciding = deciding;
  return summary;
}

// A time more than this after now is a clock that was set back: the claim counts as old.
export const PROTECTION_FUTURE_MS = 5 * 60 * 1000;

// Old: older than PROTECTION_OLD_MS, too far in the future, or a time that cannot be read.
export function isOldClaim(readAt: string | undefined, nowMs: number): boolean {
  const at = typeof readAt === "string" ? Date.parse(readAt) : Number.NaN;
  if (!Number.isFinite(at)) return true;
  return !(nowMs - at <= PROTECTION_OLD_MS && at - nowMs <= PROTECTION_FUTURE_MS);
}
