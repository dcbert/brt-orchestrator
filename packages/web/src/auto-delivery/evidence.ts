import { AUTO_DELIVERY_LIMITS, isOldClaim, protectionReasonText, type DecisionCheckId, type DecisionLimits, type DeliveryDecision, type EvidencePack, type Run } from "@brt/protocol";
import { agoLong, duration } from "../format.ts";
import { NEVER_READ, PROTECTED_HEAD, UNKNOWN_HEAD, UNPROTECTED_HEAD } from "./protection.ts";
import { actorText, exactTime } from "./settings-model.ts";
import { isolate } from "./text.ts";

// What the evidence of an automatic delivery says, from the recorded decision (delivery.decided) and the merge.

const count = (n: number | undefined, one: string) => (n === undefined ? "?" : `${n} ${one}${n === 1 ? "" : "s"}`);

// Under which setting the server delivered. changed_at is the last change of any part of that setting, so the text
// does not call it the moment it was switched on.
export function settingText(decision: DeliveryDecision | undefined, repo: string): string {
  const workspace = decision?.policy?.levels.find((l) => l.level === "workspace");
  if (workspace !== undefined) return `under the settings of ${levelRows(decision).map((l) => l.label).join(", ")}`;
  const level = decision?.policy?.levels.find((l) => l.level === "repo");
  const base = `under the setting of repo ${isolate(level?.name ?? repo, 100)}`;
  if (level?.changed_at === undefined) return base;
  return `${base}, last changed ${exactTime(level.changed_at)}${level.changed_by === undefined ? "" : ` by ${actorText(level.changed_by)}`}`;
}

// Each level of a workspace run with the last change of its setting.
export function levelRows(decision: DeliveryDecision | undefined): { label: string; changed: string }[] {
  return (decision?.policy?.levels ?? []).map((l) => ({
    label: `${l.level} ${isolate(l.name, 100)}`,
    changed: l.changed_at === undefined ? "" : `last changed ${exactTime(l.changed_at)}${l.changed_by === undefined ? "" : ` by ${actorText(l.changed_by)}`}`,
  }));
}

// One line per repo of a workspace run.
export function sizeRows(decision: DeliveryDecision | undefined): { repo: string; text: string }[] {
  return (decision?.policy?.limits ?? []).flatMap((l) => (l.repo === undefined ? [] : [{ repo: l.repo, text: limitText(l) }]));
}

export function sizeText(decision: DeliveryDecision | undefined): string | null {
  const size = decision?.policy?.limits.length === 1 ? decision.policy.limits[0] : undefined;
  if (size?.changed_lines === undefined && size?.files === undefined) return null;
  return limitText(size);
}

function limitText(size: DecisionLimits): string {
  return `${count(size.changed_lines, "changed line")} (limit ${size.max_changed_lines ?? "?"}), ${count(size.files, "file")} (limit ${size.max_files ?? "?"})`;
}

// The values a passed check was decided on, where the decision keeps them.
export function checkValue(decision: DeliveryDecision, id: DecisionCheckId | string): string | null {
  const limits = decision.policy?.limits ?? [];
  if (id === "size") return sizeText(decision) ?? (limits.length > 1 ? sizeRows(decision).map((r) => `${r.repo}: ${r.text}`).join("; ") : null);
  if (id === "protected_paths") {
    const own = decision.policy?.limits[0]?.protected_paths?.length;
    const builtin = decision.policy?.builtin_protected_paths.length;
    if (builtin !== undefined && limits.length > 0 && limits.every((l) => l.repo !== undefined)) return `${count(builtin, "built-in path")}, and ${limits.map((l) => `${l.protected_paths.length} of ${l.repo}`).join(", ")}`;
    return own === undefined || builtin === undefined ? null : `${count(builtin, "built-in path")} and ${own} of the repo`;
  }
  if (id === "setting") {
    const place = decision.policy?.levels.some((l) => l.level === "workspace") ? (decision.policy.place?.projects ?? []) : [];
    if (place.length > 0) return place.map((p) => `${isolate(p.repo, 60)} bound to ${isolate(p.project, 120)}`).join(", ");
    const project = decision.policy?.levels.find((l) => l.level === "repo")?.bound_project;
    return project === undefined ? null : `bound to ${isolate(project, 120)}`;
  }
  return null;
}

export interface ClaimText {
  protected: boolean;
  text: string;
}

const ageAtDecision = (readAt: string, at: number): string => {
  const ago = agoLong(readAt, at);
  return ago === "just now" ? "right before the decision" : `${ago.replace(/ ago$/, "")} before the decision`;
};

// The claim about the default branch as it was when the server decided, with its age then and who said it.
export function claimText(decision: DeliveryDecision, decidedAt: string | undefined, repo?: string): ClaimText {
  const claim = repo === undefined ? decision.forge_protection_claims?.[0] : decision.forge_protection_claims?.find((c) => c.repo === repo);
  const state = repo === undefined ? decision.forge_protection : claim?.state;
  const head = state === "protected" ? PROTECTED_HEAD : state === "unprotected" ? UNPROTECTED_HEAD : UNKNOWN_HEAD;
  const at = decidedAt === undefined ? NaN : Date.parse(decidedAt);
  const parts = [head];
  if (state === "protected" && claim?.required_checks !== undefined && claim.required_checks > 1) parts.push(` (${claim.required_checks} required checks)`);
  if (state !== "protected") parts.push(`: ${claim?.reason !== undefined ? protectionReasonText(claim.reason) : NEVER_READ}`);
  parts.push(".");
  if (claim?.read_at !== undefined) {
    const who = claim.machines !== undefined && claim.machines.length > 0 ? ` by the runner of ${claim.machines.map((m) => isolate(m, 60)).join(", ")}` : "";
    const old = Number.isFinite(at) && isOldClaim(claim.read_at, at) ? " That answer was old." : "";
    parts.push(` Read ${exactTime(claim.read_at)}${who}${Number.isFinite(at) ? `, ${ageAtDecision(claim.read_at, at)}` : ""}.${old}`);
  }
  return { protected: state === "protected", text: parts.join("") };
}

export function mergeDelay(pack: Pick<EvidencePack, "delivery_decided_at">, run: Pick<Run, "merge">): string | null {
  const ms = Date.parse(run.merge?.at ?? "") - Date.parse(pack.delivery_decided_at ?? "");
  return Number.isFinite(ms) && ms >= 0 ? duration(ms) : null;
}

export function noteProblem(note: string): string | null {
  const over = note.trim().length - AUTO_DELIVERY_LIMITS.lookNote;
  return over > 0 ? `The note is ${over} character${over === 1 ? "" : "s"} too long (at most ${AUTO_DELIVERY_LIMITS.lookNote}).` : null;
}
