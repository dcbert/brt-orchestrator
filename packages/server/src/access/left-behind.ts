import { brtCommand, inCompose, isFinalRunState, type RunRevert, type SettingsLogEntry } from "@brt/protocol";
import { accessActorText, accessUser, type AccessLine } from "./access-log.ts";
import type { Store } from "../store/store.ts";

const main = (args: string): string => brtCommand("server", args, inCompose(process.env));
// A repo of a run can be any text of any length.
const cut = (text: string): string => (text.length > 100 ? `${text.slice(0, 100)}…` : text);

// One thing that outlives the login of a user, and how a person ends it. Both are plain text: the caller escapes them.
export type LeftItem = { what: string; next: string };

const lastOf = <T>(list: readonly T[], test: (item: T) => boolean): T | undefined => list.findLast(test);

function machineItems(store: Store, user: string, log: readonly AccessLine[]): LeftItem[] {
  const [own, unknown]: [LeftItem[], LeftItem[]] = [[], []];
  for (const { id, enabled, token_hash, created_at } of store.listMachines()) {
    const token = store.machineTokenBy(id);
    const state = enabled ? "" : " (disabled now)";
    if (token_hash === null) {
      unknown.push({ what: `machine ${id}${state} has no token of its own: it connects with BRT_RUNNER_TOKEN, which this user may know`, next: `${main(`machine-token ${id}`)}, and remove or change BRT_RUNNER_TOKEN` });
      continue;
    }
    if (token === undefined) unknown.push({ what: `machine ${id}${state}: who got its token is not recorded`, next: `if this user may have it: ${main(`machine-token ${id}`)}` });
    else if (accessUser(token.actor) === user) {
      own.push({ what: `machine ${id}${state}: this user got its token`, next: `${main(`machine-token ${id}`)}, or ${main(`machine-disable ${id}`)}` });
      continue;
    }
    // A machine with the same id can have been deleted before.
    const switched = lastOf(log, (l) => l.target === `machine ${id}` && l.at >= created_at && (l.action === "machine.enable" || l.action === "machine.disable"));
    if (enabled && switched?.action === "machine.enable" && accessUser(switched.actor) === user) own.push({ what: `machine ${id}: this user enabled it`, next: `${main(`machine-disable ${id}`)}, unless it is meant to work` });
  }
  return [...own, ...unknown];
}

function urlItems(user: string, log: readonly AccessLine[]): LeftItem[] {
  const urls = [
    ["webhook_url", "the webhook URL", "set the URL again on the Settings page; the page shows it masked, so looking at it is not enough"],
    ["public_url", "the public URL", "set the URL again on the Settings page"],
  ] as const;
  return urls.flatMap(([field, name, next]) => {
    const line = lastOf(log, (l) => l.action === "settings.save" && l.detail.includes(field));
    return line !== undefined && accessUser(line.actor) === user ? [{ what: `${name}: this user changed it last, at ${line.at}`, next }] : [];
  });
}

const FIELD_TEXT: Partial<Record<SettingsLogEntry["field"], string>> = {
  enabled: "the switch",
  binding: "the binding",
  max_changed_lines: "the line limit",
  max_files: "the file limit",
  protected_paths: "the protected paths",
  merge_method: "the merge method",
};

function deliveryItems(store: Store, user: string): LeftItem[] {
  const log = store.settingsLog({ limit: Number.MAX_SAFE_INTEGER });
  const projects = new Map((store.getSettings().projects ?? []).map((p) => [p.id, p]));
  const seen = new Set<string>();
  const changed = new Map<string, string[]>();
  const items: LeftItem[] = [];
  // Newest first: the first line about a thing says who changed it last.
  for (const line of log) {
    const name = line.name ?? "";
    const member = line.field === "members" ? JSON.stringify(line.old_value) : "";
    const key = JSON.stringify([line.scope, name, line.field, member]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (line.actor.user !== user) continue;
    if (line.field === "stopped" && line.new_value === false) {
      items.push({ what: `"Stop all" of automatic delivery: this user released it last, at ${line.at}`, next: `press "Stop all" on the Settings page, unless automatic delivery is meant to work` });
    } else if (line.field === "deleted") {
      const { name: title } = (line.old_value ?? {}) as { name?: string };
      items.push({ what: `project ${name} (${cut(title ?? "no name")}): this user deleted it, so its members have one condition less for an automatic delivery`, next: "make a new project on the Settings page if it is still needed" });
    } else if (line.field === "members") {
      const { repo, workspace } = (line.old_value ?? {}) as { repo?: string; workspace?: string };
      const project = projects.get(name);
      if (project === undefined || (repo !== undefined ? project.repos.includes(repo) : project.workspaces.includes(workspace ?? ""))) continue;
      const what = repo !== undefined ? `repo ${cut(repo)}` : `workspace ${cut(workspace ?? "")}`;
      items.push({ what: `project ${name} (${cut(project.name)}): this user removed the ${what}, which has one condition less for an automatic delivery`, next: "add it again on the Settings page if it belongs there" });
    } else if (FIELD_TEXT[line.field] !== undefined && (line.scope !== "project" || projects.has(name))) {
      const target = `${line.scope} ${name}`;
      changed.set(target, [...(changed.get(target) ?? []), `${FIELD_TEXT[line.field]}${line.field === "enabled" ? ` (now ${line.new_value === true ? "on" : "off"})` : ""}`]);
    }
  }
  for (const [target, fields] of changed) items.push({ what: `automatic delivery of ${target}: this user changed ${fields.join(", ")} last`, next: "check it in Automatic delivery on the Settings page, and switch it off if it is not meant" });
  return items;
}

const DID: Partial<Record<AccessLine["action"], string>> = { "run.start": "started it", "run.message": "wrote to it", "run.cost-limit": "changed its cost limit", "run.push-branch": "pushed its branch" };

function runItems(store: Store, user: string, log: readonly AccessLine[]): LeftItem[] {
  const did = new Map<string, Set<string>>();
  for (const line of log) {
    if (accessUser(line.actor) !== user) continue;
    const what = line.action === "run.evaluate" ? (line.detail[0] === "approve" ? "approved it" : "answered its evaluation") : DID[line.action];
    if (what !== undefined) did.set(line.target, (did.get(line.target) ?? new Set()).add(what));
  }
  const ended = (revert: RunRevert): boolean => revert.state === "merged" || revert.state === "failed";
  return store.listRuns().flatMap((run) => {
    const name = runText(store, run.id);
    const acts = did.get(`run ${run.id}`);
    const reverts = [run.revert, ...(run.change_requests ?? []).map((cr) => cr.revert)].filter((r) => r !== undefined && r.requested_by.user === user && !ended(r));
    return [
      ...(acts === undefined || isFinalRunState(run.state) ? [] : [{ what: `${name} is ${run.state}: this user ${[...acts].join(", ")}`, next: "open the run on the page; stop or discard it if it is not meant" }]),
      ...(reverts.length === 0 ? [] : [{ what: `${name}: this user asked for a revert that did not end`, next: "open the run on the page; look at the revert, and close its change request on the forge if it is not meant" }]),
    ];
  });
}

export function runText(store: Store, id: string): string {
  const run = store.getRun(id);
  return run === undefined ? `run ${id}` : `run ${id} (${run.kind} on ${cut(run.repo)})`;
}

// What a user leaves behind after the end of the logins, besides the shared token. Nothing here stops anything.
export function leftBehind(store: Store, user: string): LeftItem[] {
  const log = store.accessLog();
  return [...machineItems(store, user, log), ...urlItems(user, log), ...deliveryItems(store, user), ...runItems(store, user, log)];
}

export function accessLogText(store: Store, line: AccessLine): string[] {
  const target = line.target.startsWith("run ") ? runText(store, line.target.slice(4)) : line.target;
  const detail = line.action === "settings.save" ? (line.detail.length === 0 ? "no value changed" : `changed: ${line.detail.join(", ")}`) : line.detail.map(cut).join(", ");
  return [line.at, accessActorText(line.actor), line.action, target, ...(detail === "" ? [] : [detail])];
}

// What `after-restore` prints: what the copy holds, then the commands for what was done since it was made.
export function restoredState(store: Store, envToken: boolean): string[][] {
  const url = lastOf(store.accessLog(), (l) => l.action === "settings.save" && l.detail.includes("webhook_url"));
  return [
    ["shared login", store.sharedLoginOn() ? "on" : "off"],
    ["shared token", envToken ? "set by the variable BRT_UI_TOKEN" : `made ${store.uiTokenAt() ?? "never"}`],
    ["webhook URL", url === undefined ? "the last change is not recorded" : `changed last ${url.at} by ${accessActorText(url.actor)}`],
    ...store.listUsers().map((u) => ["user", u.id, u.name, u.disabled_at === null ? "enabled" : `disabled ${u.disabled_at}`, `token of ${u.token_at}`]),
    ...store.listMachines().map((m) => {
      const token = store.machineTokenBy(m.id);
      const made = m.token_hash === null ? "no token of its own" : token === undefined ? `time of the token not recorded, enrolled ${m.created_at}` : `token of ${token.at}`;
      return ["machine", m.id, m.enabled ? "enabled" : "disabled", made];
    }),
  ];
}

export const AFTER_RESTORE: readonly (readonly [string, string])[] = [
  [main("ui-token"), "the shared token was replaced (with BRT_UI_TOKEN: set the newest value)"],
  [main("shared-login off"), "the shared login was switched off"],
  [main("user token <id>"), "the token of a user was replaced"],
  [main("user disable <id>"), "a user was disabled"],
  [main("machine-token <id>"), "the token of a machine was replaced"],
  [main("machine-disable <id>"), "a machine was disabled or deleted"],
];
