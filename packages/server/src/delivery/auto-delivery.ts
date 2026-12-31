import {
  AUTO_DELIVERY_DEFAULTS,
  AUTO_DELIVERY_LIMITS,
  AUTO_DELIVERY_RELEASE_CONFIRM,
  BUILTIN_PROTECTED_PATHS,
  RepoAlias,
  SettingsLogScope,
  WorkspaceName,
  conditionOf,
  isLooserCondition,
  PROTECTION_CHECK_EVERY_MS,
  sameForgeProject,
  type AddBoundMachineRequest,
  type AutoDeliveryRepo,
  type BindingCandidate,
  type BoundMachine,
  type RepoBinding,
  type WorkspaceBinding,
  type AutoDeliveryState,
  type AutoDeliveryWorkspace,
  type AutomaticDeliveries,
  type AutomaticDelivery,
  type ReleaseAutoDeliveryRequest,
  type SetAutoDeliveryConditionRequest,
  type SetAutoDeliveryEnabledRequest,
  type SettingsLogPage,
  type BoundMachine as Bound,
  type ForgeProject,
  type ProtectionCheckResult,
  type ProtectionClaim,
  automaticDeliveryOf,
  brtMergeOf,
} from "@brt/protocol";
import { serverLog } from "../log.ts";
import type { Auth } from "../access/auth.ts";
import { measuredSize } from "../runs/evidence.ts";
import { HttpError } from "../http-error.ts";
import type { Orchestrator } from "../orchestrator/orchestrator.ts";
import type { AutoDeliveryWho as Who } from "../store/store.ts";

// The pipeline reads Settings.auto_delivery for the decision and before each step that acts on it. The routes below are the only writers.

export type AutoDeliveryScope = { scope: "repo" | "workspace"; name: string };

// Who comes only from request-login.ts, from an HTTP request of a person (see whoFromRequest there).
export const NEEDS_LOGIN = "automatic delivery needs the login: with BRT_AUTH=off it can only be switched off or stopped";

export function scopeFromPath(collection: string | undefined, name: string | undefined): AutoDeliveryScope {
  if (collection === "repos") {
    if (!RepoAlias.safeParse(name).success) throw new HttpError(400, "the repo must be a repo alias: letters, digits, _ . or -, at most 100 characters");
    return { scope: "repo", name: name as string };
  }
  if (collection === "workspaces") {
    if (!WorkspaceName.safeParse(name).success) throw new HttpError(400, "the workspace must be a workspace name: letters, digits, _ . or -, at most 100 characters");
    return { scope: "workspace", name: name as string };
  }
  throw new HttpError(404, "not found");
}

export function logOptionsFromUrl(url: URL): { scope?: SettingsLogScope; name?: string; before?: number; limit: number } {
  const options: { scope?: SettingsLogScope; name?: string; before?: number; limit: number } = { limit: AUTO_DELIVERY_LIMITS.logPageDefault };
  const repo = url.searchParams.get("repo");
  const workspace = url.searchParams.get("workspace");
  const project = url.searchParams.get("project");
  const scope = url.searchParams.get("scope");
  if ([repo, workspace, project, scope].filter((value) => value !== null).length > 1) throw new HttpError(400, "give at most one of repo, workspace, project and scope");
  if (repo !== null) Object.assign(options, scopeFilter(scopeFromPath("repos", repo)));
  if (workspace !== null) Object.assign(options, scopeFilter(scopeFromPath("workspaces", workspace)));
  if (project !== null) Object.assign(options, { scope: "project", name: project });
  if (scope !== null) {
    const parsed = SettingsLogScope.safeParse(scope);
    if (!parsed.success) throw new HttpError(400, "scope must be repo, workspace, project or stop");
    options.scope = parsed.data;
  }
  const limit = url.searchParams.get("limit");
  if (limit !== null) options.limit = intParam("limit", limit, 1, AUTO_DELIVERY_LIMITS.logPageMax);
  const before = url.searchParams.get("before");
  if (before !== null) options.before = intParam("before", before, 1, Number.MAX_SAFE_INTEGER);
  return options;
}

const scopeFilter = (target: AutoDeliveryScope) => ({ scope: target.scope, name: target.name });

export function intParam(name: string, raw: string, min: number, max: number): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) throw new HttpError(400, `${name} must be an integer from ${min} to ${max}`);
  return value;
}

// A claim read for the confirmation of switching on is stored with the entry only when the person switches on within
// this time, with that machine bound.
export const PROTECTION_PREVIEW_MS = 10 * 60 * 1000;

export class AutoDelivery {
  readonly #orchestrator: Orchestrator;
  readonly #auth: Auth;
  // The claim read for the confirmation of a repo that is not on yet, per alias.
  readonly #previews = new Map<string, ProtectionClaim>();
  // Repos whose protection is being read now: one read per repo at a time.
  readonly #reading = new Set<string>();
  // When a person last started a read of a repo's protection.
  readonly #lastRead = new Map<string, number>();

  constructor(orchestrator: Orchestrator, auth: Auth) {
    this.#orchestrator = orchestrator;
    this.#auth = auth;
  }

  state(): AutoDeliveryState {
    return {
      auto_delivery: this.#orchestrator.settings.auto_delivery ?? { repos: {}, workspaces: {} },
      builtin_protected_paths: [...BUILTIN_PROTECTED_PATHS],
      login_required: this.#auth.required,
      mode: this.#orchestrator.autoDeliveryMode,
    };
  }

  deliveries(alias: string): AutomaticDeliveries {
    const { runs, not_looked_at } = this.#orchestrator.store.automaticDeliveries(alias, AUTO_DELIVERY_LIMITS.deliveries);
    const deliveries = runs.map((run): AutomaticDelivery => {
      // Newer work of a run on one repo has its own decisions, after that merge step began.
      const since = run.workspace === undefined ? brtMergeOf(run, alias)?.merge : undefined;
      const started = since !== undefined && "since" in since ? since.since : undefined;
      const events = this.#orchestrator.store.orchestratorEvents(run.id).filter((e) => started === undefined || e.ts <= started);
      const { changed_lines, files } = measuredSize(events, run.workspace === undefined ? undefined : alias);
      return { ...automaticDeliveryOf(run, alias), ...(changed_lines === undefined ? {} : { changed_lines }), ...(files === undefined ? {} : { files }) };
    });
    return { deliveries, not_looked_at };
  }

  // What switching on would bind now. The person sees it in the confirmation and sends its `bind` back.
  candidate(target: AutoDeliveryScope): BindingCandidate {
    return this.#orchestrator.bindingCandidate(target.scope, target.name);
  }

  // Switching on binds the entry to what the person saw (request.bind), and only when that is still what would be
  // bound now. Switching off removes the binding, so the next switch-on binds again.
  setEnabled(who: Who, target: AutoDeliveryScope, request: SetAutoDeliveryEnabledRequest): AutoDeliveryState {
    if (request.enabled) {
      if (!this.#auth.required) throw new HttpError(409, NEEDS_LOGIN);
      if (request.confirm !== target.name) throw new HttpError(400, `type the ${target.scope} name “${target.name}” again in confirm to switch automatic delivery on`);
      if (who.actor.name === undefined) throw new HttpError(400, "give your name to switch automatic delivery on");
      if (request.if_changed_at === undefined) throw new HttpError(400, "give if_changed_at: the changed_at you read, or null when there was no entry");
    }
    this.#orchestrator.store.setAutoDeliveryField(who.person, who.actor, target, "enabled", request.enabled, (stored) => {
      if (!request.enabled) {
        if (stored === undefined) this.#requireReported(target);
        return { binding: null };
      }
      this.#requireReported(target);
      this.#requireRoom(target, stored);
      this.#requireUnchanged(stored, request.if_changed_at ?? null);
      if (request.bind === undefined) throw new HttpError(400, `give bind: the bind of GET /api/auto-delivery/${target.scope === "repo" ? "repos" : "workspaces"}/${target.name}/binding, as you read it`);
      return { binding: this.#confirmed(target, request.bind) };
    });
    if (request.enabled && target.scope === "repo") this.#protectionAfterSwitchOn(who, target.name);
    return this.#changed();
  }

  // Reads whether the default branch of the repo is protected with a required check, through the forge login of the
  // runners. Only a person starts it, here or by switching on; no run, session or runner frame can. On an entry that is
  // on and bound every online bound machine is asked and the claims are stored and logged; otherwise one machine that
  // switching on would bind is asked, for the confirmation, and nothing is stored.
  async checkProtection(who: Who, alias: string): Promise<ProtectionCheckResult> {
    const entry = this.#orchestrator.settings.auto_delivery?.repos[alias];
    const binding = entry?.enabled === true ? entry.binding : undefined;
    let project: ForgeProject;
    let machines: Bound[];
    if (binding !== undefined) {
      project = binding.project;
      machines = this.#orchestrator.onlineBoundMachines(binding.machines);
      if (machines.length === 0) throw new HttpError(409, `no machine bound to the repo ${alias} is online: its runner reads the protection`);
    } else {
      const candidate = this.candidate({ scope: "repo", name: alias });
      if (candidate.bind === null || candidate.bind.project === undefined) throw new HttpError(409, candidate.problem ?? `nothing can be bound to the repo ${alias}`);
      project = candidate.bind.project;
      machines = this.#orchestrator.onlineBoundMachines(candidate.bind.machines).slice(0, 1);
      if (machines.length === 0) throw new HttpError(409, `no machine that reports the repo ${alias} is online`);
    }
    if (this.#reading.has(alias)) throw new HttpError(409, `the protection of the repo ${alias} is being read now; wait for that answer`);
    const preview = this.#previews.get(alias);
    const since = Date.now() - (this.#lastRead.get(alias) ?? Number.NEGATIVE_INFINITY);
    if (since < PROTECTION_CHECK_EVERY_MS) {
      // The confirmation opened again: the answer it got is still fresh.
      if (binding === undefined && preview !== undefined && sameForgeProject(preview.project, project)) return { stored: false, claims: [preview], state: this.state() };
      throw new HttpError(429, `the protection of the repo ${alias} was read less than a minute ago; check again in ${Math.ceil((PROTECTION_CHECK_EVERY_MS - since) / 1000)} s`);
    }
    this.#lastRead.set(alias, Date.now());
    this.#reading.add(alias);
    let claims: ProtectionClaim[];
    try {
      claims = await Promise.all(machines.map((machine) => this.#orchestrator.askProtection(alias, project, machine)));
    } finally {
      this.#reading.delete(alias);
    }
    // The answers took a while: the login may have ended since.
    who.person.check();
    if (binding === undefined) {
      if (claims[0] !== undefined) this.#previews.set(alias, claims[0]);
      return { stored: false, claims, state: this.state() };
    }
    const stored = this.#orchestrator.store.setAutoDeliveryProtection(who.person, who.actor, alias, claims);
    return { stored: stored.length > 0, claims, state: this.#changed() };
  }

  // The claim shown in the confirmation is stored when its machine is bound now; every other bound machine that is
  // online is asked now, and its answer is stored when it comes. A bound machine without a claim counts as not known.
  #protectionAfterSwitchOn(who: Who, alias: string): void {
    const preview = this.#previews.get(alias);
    this.#previews.delete(alias);
    let stored: ProtectionClaim[] = [];
    if (preview !== undefined && Date.now() - Date.parse(preview.read_at) <= PROTECTION_PREVIEW_MS) {
      stored = this.#orchestrator.store.setAutoDeliveryProtection(who.person, who.actor, alias, [preview]);
    }
    const binding = this.#orchestrator.store.getSettings().auto_delivery?.repos[alias]?.binding;
    if (binding === undefined) return;
    this.#askInBackground(who, alias, binding.project, this.#orchestrator.onlineBoundMachines(binding.machines).filter((m) => !stored.some((c) => c.machine_id === m.id)));
  }

  #askInBackground(who: Who, alias: string, project: ForgeProject, machines: Bound[]): void {
    if (machines.length === 0 || this.#reading.has(alias)) return;
    this.#reading.add(alias);
    // Each answer is stored when it comes, so a silent machine does not hold back the others.
    const store = (claim: ProtectionClaim) => {
      if (this.#orchestrator.store.setAutoDeliveryProtection(who.person, who.actor, alias, [claim]).length > 0) this.#orchestrator.reloadSettings();
    };
    void Promise.all(machines.map((machine) => this.#orchestrator.askProtection(alias, project, machine).then(store)))
      .catch((error: unknown) => serverLog("warn", `the protection of the repo ${alias} could not be stored: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.#reading.delete(alias));
  }

  // As deliberate as switching on: login, the name typed again, a name, the version read, and the machine exactly as
  // the confirmation listed it, reporting the bound project now.
  addMachine(who: Who, target: AutoDeliveryScope, request: AddBoundMachineRequest): AutoDeliveryState {
    if (!this.#auth.required) throw new HttpError(409, NEEDS_LOGIN);
    if (request.confirm !== target.name) throw new HttpError(400, `type the ${target.scope} name “${target.name}” again in confirm to add a machine`);
    this.#orchestrator.store.setAutoDeliveryBinding(who.person, who.actor, target, (stored) => {
      const binding = this.#boundEntry(target, stored);
      this.#requireUnchanged(stored, request.if_changed_at);
      if (binding.machines.some((m) => m.id === request.machine.id)) throw new HttpError(409, `machine ${request.machine.id} is bound already`);
      if (binding.machines.length >= AUTO_DELIVERY_LIMITS.boundMachines) throw new HttpError(409, `at most ${AUTO_DELIVERY_LIMITS.boundMachines} machines can be bound`);
      const offered = this.candidate(target).machines.find((m) => m.id === request.machine.id);
      if (offered === undefined) throw new HttpError(409, `machine ${request.machine.id} is not online, or does not report the ${target.scope} ${target.name}`);
      if (offered.enrolled_at !== request.machine.enrolled_at) throw new HttpError(409, `machine ${request.machine.id} was enrolled again since you read it; reload and try again`);
      if (!offered.bindable) throw new HttpError(409, `machine ${request.machine.id} cannot be bound (${offered.reason ?? "unknown"})`);
      if ("project" in binding && (offered.project === undefined || !sameForgeProject(offered.project, binding.project))) {
        throw new HttpError(409, `machine ${request.machine.id} reports another forge project for the repo ${target.name} than the bound one`);
      }
      const machines = [...binding.machines, { id: request.machine.id, enrolled_at: request.machine.enrolled_at }].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { ...binding, machines };
    });
    const entry = target.scope === "repo" ? this.#orchestrator.store.getSettings().auto_delivery?.repos[target.name] : undefined;
    if (entry?.binding !== undefined) this.#askInBackground(who, target.name, entry.binding.project, this.#orchestrator.onlineBoundMachines(entry.binding.machines.filter((m) => m.id === request.machine.id)));
    return this.#changed();
  }

  // Needs nothing, as switching off: it only narrows. An entry with no machine left counts as off.
  removeMachine(who: Who, target: AutoDeliveryScope, machineId: string): AutoDeliveryState {
    this.#orchestrator.store.setAutoDeliveryBinding(who.person, who.actor, target, (stored) => {
      const binding = this.#boundEntry(target, stored);
      if (!binding.machines.some((m) => m.id === machineId)) throw new HttpError(404, `machine ${machineId} is not bound to the ${target.scope} ${target.name}`);
      return { ...binding, machines: binding.machines.filter((m) => m.id !== machineId) };
    });
    return this.#changed();
  }

  // A change that loosens a condition needs what switching on needs; one that tightens needs only the version read.
  setCondition(who: Who, alias: string, request: SetAutoDeliveryConditionRequest): AutoDeliveryState {
    if (!this.#auth.required) throw new HttpError(409, NEEDS_LOGIN);
    const field = conditionOf(request);
    const target: AutoDeliveryScope = { scope: "repo", name: alias };
    this.#orchestrator.store.setAutoDeliveryField(who.person, who.actor, target, field, request[field], (stored) => {
      if (stored === undefined) this.#requireReported(target);
      this.#requireRoom(target, stored);
      this.#requireUnchanged(stored, request.if_changed_at);
      const old = (stored as AutoDeliveryRepo | undefined)?.[field] ?? AUTO_DELIVERY_DEFAULTS[field];
      if (!isLooserCondition(field, old, request[field])) return;
      if (request.confirm !== alias) throw new HttpError(400, `this change loosens ${field}: type the repo name “${alias}” again in confirm`);
      if (who.actor.name === undefined) throw new HttpError(400, `this change loosens ${field}: give your name`);
    });
    return this.#changed();
  }

  // Needs nothing: no name, no precondition, no known repo, and it works with BRT_AUTH=off.
  stop(who: Who): AutoDeliveryState {
    this.#orchestrator.store.stopAutoDelivery(who.person, who.actor);
    return this.#changed();
  }

  release(who: Who, request: ReleaseAutoDeliveryRequest): AutoDeliveryState {
    if (this.#orchestrator.autoDeliveryOff) throw new HttpError(409, "the server runs with BRT_AUTO_DELIVERY=off: only its operator can start automatic delivery again, by removing that variable");
    if (!this.#auth.required) throw new HttpError(409, NEEDS_LOGIN);
    if (request.confirm !== AUTO_DELIVERY_RELEASE_CONFIRM) throw new HttpError(400, `type “${AUTO_DELIVERY_RELEASE_CONFIRM}” in confirm`);
    this.#orchestrator.store.releaseAutoDelivery(who.person, who.actor, (stoppedAt) => {
      if (stoppedAt === undefined) throw new HttpError(409, "automatic delivery is not stopped");
      if (stoppedAt !== request.if_stopped_at) throw new HttpError(409, "the stop switch changed since you read it; reload and try again");
    });
    return this.#changed();
  }

  log(options: { scope?: SettingsLogScope; name?: string; before?: number; limit: number }): SettingsLogPage {
    const entries = this.#orchestrator.store.settingsLog(options);
    const last = entries.at(-1);
    return { entries, next_before: entries.length === options.limit && last !== undefined ? last.seq : null };
  }

  #changed(): AutoDeliveryState {
    this.#orchestrator.reloadSettings();
    return this.state();
  }

  #requireReported(target: AutoDeliveryScope): void {
    const reported = this.#orchestrator.reportedScopes();
    if (!(target.scope === "repo" ? reported.repos : reported.workspaces).has(target.name)) {
      throw new HttpError(404, `no machine reports the ${target.scope} ${target.name}`);
    }
  }

  #boundEntry(target: AutoDeliveryScope, stored: AutoDeliveryRepo | AutoDeliveryWorkspace | undefined): RepoBinding | WorkspaceBinding {
    if (stored === undefined) throw new HttpError(404, `the ${target.scope} ${target.name} has no automatic delivery entry`);
    if (stored.binding === undefined) throw new HttpError(409, `the ${target.scope} ${target.name} is not bound: switch it on again`);
    return stored.binding;
  }

  #confirmed(target: AutoDeliveryScope, seen: { project?: RepoBinding["project"] | undefined; machines: BoundMachine[] }): RepoBinding | WorkspaceBinding {
    const now = this.candidate(target);
    if (now.bind === null) throw new HttpError(409, now.problem ?? `nothing can be bound to the ${target.scope} ${target.name}`);
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const machines = seen.machines.map((m) => ({ id: m.id, enrolled_at: m.enrolled_at }));
    const project = seen.project === undefined ? undefined : { forge: seen.project.forge, host: seen.project.host, path: seen.project.path };
    if (!same(project, now.bind.project) || !same(machines, now.bind.machines)) {
      throw new HttpError(409, "the forge project or the machines that would be bound changed since you read them; reload, check them and try again");
    }
    return now.bind.project === undefined ? { machines: now.bind.machines } : { project: now.bind.project, machines: now.bind.machines };
  }

  #requireRoom(target: AutoDeliveryScope, stored: AutoDeliveryRepo | AutoDeliveryWorkspace | undefined): void {
    if (stored === undefined && this.#orchestrator.store.countAutoDeliveryScopes(target.scope) >= AUTO_DELIVERY_LIMITS.scopes) {
      throw new HttpError(409, `at most ${AUTO_DELIVERY_LIMITS.scopes} ${target.scope === "repo" ? "repos" : "workspaces"} can have an automatic delivery entry`);
    }
  }

  #requireUnchanged(stored: AutoDeliveryRepo | AutoDeliveryWorkspace | undefined, ifChangedAt: string | null): void {
    if ((stored?.changed_at ?? null) !== ifChangedAt) throw new HttpError(409, "the setting changed since you read it; reload and try again");
  }
}
