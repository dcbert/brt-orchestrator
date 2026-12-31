import { AUTO_DELIVERY_DEFAULTS, forgeProjectText, type AutoDeliveryActor, type BindingCandidate, type BindingCandidateMachine } from "@brt/protocol";
import { names } from "./model.ts";
import { isolate } from "./text.ts";

export const exactTime = (iso: string): string => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

// The id is always next to the name of a user: two names can look the same. A name that somebody typed never looks
// like a user.
export function actorText(actor: AutoDeliveryActor): string {
  if (actor.login === "orchestrator") return "the server (orchestrator)";
  if (actor.user !== undefined) return `${isolate(actor.name ?? "no name", 60)} (user ${actor.user})`;
  const login = actor.login === "no-login" ? "no login" : actor.login === "unknown" ? "unknown login" : `login ${actor.login}`;
  return actor.name === undefined ? login : `${actor.login === "no-login" || actor.login === "unknown" ? login : `shared ${login}`}, typed “${isolate(actor.name, 60)}”, not checked`;
}

// What changed between the binding a person saw and the one the server offers now, in words.
export function bindingChanges(seen: BindingCandidate, now: BindingCandidate): string[] {
  const out: string[] = [];
  const project = (c: BindingCandidate) => (c.bind?.project === undefined ? null : isolate(forgeProjectText(c.bind.project), 120));
  if (project(seen) !== project(now)) out.push(`forge project: ${project(seen) ?? "none"} before, ${project(now) ?? "none"} now`);
  const before = new Map((seen.bind?.machines ?? []).map((m) => [m.id, m.enrolled_at]));
  const after = new Map((now.bind?.machines ?? []).map((m) => [m.id, m.enrolled_at]));
  for (const [id, at] of after) {
    if (!before.has(id)) out.push(`machine ${id} can be bound now`);
    else if (before.get(id) !== at) out.push(`machine ${id} was enrolled again`);
  }
  for (const id of before.keys()) if (!after.has(id)) out.push(`machine ${id} can no longer be bound`);
  if (seen.bind === null && now.bind !== null) out.push("something can be bound now");
  if (seen.bind !== null && now.bind === null) out.push("nothing can be bound now");
  return out;
}

type CandidateReason = NonNullable<BindingCandidateMachine["reason"]>;

// Why a machine cannot be bound, and what to do.
export const MACHINE_REASON: Readonly<Record<CandidateReason, string>> = {
  shared_token: "It connects with the shared runner token, which any runner can hold. Enrol it with a token of its own on the Fleet page.",
  project_unknown: "Its report of this repo cannot be read for sure. Check the origin URL and the project in its workflow.env.",
  project_differs: "The machines report different forge projects for this repo, so none can be bound. Make their origin URLs agree.",
  origin_pushes_elsewhere: "Its git pushes origin to another address than it fetches from (a pushurl, a pushInsteadOf rule, or more than one push URL). Remove that from its git config.",
};

export const machineReasonText = (reason: string | undefined): string =>
  reason !== undefined && Object.hasOwn(MACHINE_REASON, reason) ? MACHINE_REASON[reason as CandidateReason] : `It cannot be bound (${reason ?? "no reason given"}).`;

export const repoDefaults = AUTO_DELIVERY_DEFAULTS;

function projectMembersText(b: { repos?: unknown; workspaces?: unknown }): string {
  const list = (x: unknown) => (Array.isArray(x) ? x.map((m) => isolate(String(m), 60)) : []);
  const [repos, workspaces] = [list(b.repos), list(b.workspaces)];
  return repos.length + workspaces.length === 0 ? "no member" : [repos.length > 0 ? `repos ${names(repos)}` : "", workspaces.length > 0 ? `workspaces ${names(workspaces)}` : ""].filter((p) => p !== "").join(", ");
}

// A value of a log line in words. The values come from the server; anything this page does not know shows as JSON text.
export function logValue(field: string, value: unknown): string {
  if (value === null || value === undefined) return field === "binding" ? "not bound" : field === "members" ? "removed" : field === "deleted" ? "deleted" : "no entry";
  if (field === "enabled") return value === true ? "on" : value === false ? "off" : JSON.stringify(value);
  if (field === "stopped") return value === true ? "stopped" : value === false ? "not stopped" : JSON.stringify(value);
  if (field === "protected_paths" && Array.isArray(value)) return value.length === 0 ? "none" : value.map((p) => isolate(String(p), 120)).join(", ");
  if (field === "binding" && typeof value === "object") {
    const members = value as { repos?: unknown; workspaces?: unknown };
    if (Array.isArray(members.repos)) return projectMembersText(members);
    const b = value as { project?: { host?: unknown; path?: unknown }; machines?: { id?: unknown }[] };
    const machines = Array.isArray(b.machines) ? b.machines.map((m) => isolate(String(m.id), 60)) : [];
    const project = b.project !== undefined ? isolate(`${String(b.project.host)}/${String(b.project.path)}`, 120) : null;
    return [project === null ? "" : `project ${project}`, machines.length === 0 ? "no machine" : `machines ${names(machines)}`].filter((p) => p !== "").join(", ");
  }
  if (field === "members" && typeof value === "object") {
    const m = value as { repo?: unknown; workspace?: unknown };
    return m.repo !== undefined ? `repo ${isolate(String(m.repo), 100)}` : `workspace ${isolate(String(m.workspace), 100)}`;
  }
  if (field === "deleted" && typeof value === "object") return `project ${isolate(String((value as { name?: unknown }).name), 60)}`;
  return isolate(typeof value === "string" || typeof value === "number" ? String(value) : JSON.stringify(value), 120);
}

export const LOG_FIELD: Readonly<Record<string, string>> = {
  enabled: "Switch",
  binding: "Binding",
  max_changed_lines: "Line limit",
  max_files: "File limit",
  protected_paths: "Protected paths",
  merge_method: "Merge method",
  stopped: "Stop switch",
  members: "Member",
  deleted: "Project",
};
export const logFieldText = (field: string): string => (Object.hasOwn(LOG_FIELD, field) ? (LOG_FIELD[field] as string) : isolate(field, 60));

