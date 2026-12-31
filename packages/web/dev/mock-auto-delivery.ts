// The automatic delivery routes of the mock, shaped like the server's (packages/server/src/delivery/auto-delivery.ts): person-only
// writes, 409 on a changed binding or an old version, the refusals without login, the stop switch and the log.
// MOCK_SEED=1 adds a bound repo (billing), a repo switched on before bindings (design-system), a repo switched off
// (website), a bound workspace (work) and a log with a name that looks like markup. Machines that cannot be bound:
// kestrel (shared token), orion (origin pushes elsewhere), lynx (mobile-app: project unknown; web-shop:
// another project than vega, so nothing binds there).
// With MOCK_PROJECTS=1 also the switch of a project: Tools is on for billing and work (design-system joined later), the
// others are not set. A save that takes a member that is on out of a project is refused, as on the server.
//   MOCK_AUTO_STOPPED=1  start stopped by a person
//   MOCK_AUTO_ENV_OFF=1  start as with BRT_AUTO_DELIVERY=off on the server
//   MOCK_AUTO_ON=1       as with BRT_AUTO_DELIVERY=on: one seeded run is merged after 20 s, one merge is refused
//   MOCK_STOP_FAILS=1    the stop answers 500 ("disk full"), to see a failed stop
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AddBoundMachineRequest,
  AUTO_DELIVERY_DEFAULTS,
  AUTO_DELIVERY_RELEASE_CONFIRM,
  AUTO_DELIVERY_UNREADABLE_STOP,
  BUILTIN_PROTECTED_PATHS,
  conditionOf,
  isLooserCondition,
  ORCHESTRATOR_ACTOR,
  AUTO_DELIVERY_LIMITS,
  AutomaticDeliveries,
  ReleaseAutoDeliveryRequest,
  SetAutoDeliveryConditionRequest,
  SetAutoDeliveryEnabledRequest,
  StopAutoDeliveryRequest,
  DeleteProjectRequest,
  RemoveProjectMemberRequest,
  SetProjectDeliveryEnabledRequest,
  looseningText,
  type LooseningRemoval,
  type Project,
  type ProjectBinding,
  type AutoDeliveryActor,
  type AutoDeliveryMode,
  type AutoDeliveryRepo,
  type AutoDeliverySettings,
  type AutoDeliveryWorkspace,
  type BindingCandidate,
  type BindingCandidateMachine,
  type ForgeProject,
  type Machine,
  type Run,
  type ProtectionClaim,
  type SettingsLogEntry,
  DECISION_CHECKS,
  automaticDeliveryOf,
  brtMergeOf,
  inDeliveriesOf,
  DECISION_VERSION,
  type DecisionCheck,
  type DecisionCheckId,
  type DecisionReason,
  type DeliveryDecision,
  type EvidencePack,
} from "@brt/protocol";

export type AutoContext = {
  machines: () => readonly Machine[];
  get: () => AutoDeliverySettings | undefined;
  // Stores and sends the settings frame.
  set: (next: AutoDeliverySettings) => void;
  projects: () => readonly Project[];
  // Stores the projects with a new version and sends the settings frame.
  setProjects: (projects: Project[], auto: AutoDeliverySettings) => void;
  version: () => number;
  loginRequired: boolean;
  // The user of the login; without one the login and the typed name.
  actor: (req: IncomingMessage, name?: string) => AutoDeliveryActor;
  runs: () => Iterable<Run>;
  // The size of the change as the decision of the run measured it.
  size: (runId: string) => { changed_lines?: number | undefined; files?: number | undefined } | undefined;
};

class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const envOff = process.env.MOCK_AUTO_ENV_OFF === "1";
export const mockMode: AutoDeliveryMode = envOff ? "off" : process.env.MOCK_AUTO_ON === "1" ? "on" : "shadow";
const stopFails = process.env.MOCK_STOP_FAILS === "1";
// The mock's machines have no enrolment time: one for all.
const ENROLLED = "2026-12-01T09:00:00.000Z";
const envOffSince = new Date().toISOString();
const log: SettingsLogEntry[] = [];
let seq = 1;
const now = () => new Date().toISOString();
const github = (path: string): ForgeProject => ({ forge: "github", host: "github.com", path });

function append(at: string, actor: AutoDeliveryActor, scope: SettingsLogEntry["scope"], name: string | undefined, field: SettingsLogEntry["field"], old: unknown, value: unknown, reason?: string) {
  log.push({ seq: seq++, at, actor, scope, ...(name !== undefined ? { name } : {}), field, old_value: old, new_value: value, ...(reason !== undefined ? { reason } : {}) });
}

// What each seeded machine reports for a repo: its project, or why it cannot be bound.
function reportOf(m: Machine, repo: string): { reason?: BindingCandidateMachine["reason"]; project?: ForgeProject } {
  if (m.id === "m-kestrel") return { reason: "shared_token", project: github(`acme/${repo}`) };
  if (m.id === "m-orion") return { reason: "origin_pushes_elsewhere" };
  if (m.id === "m-lynx" && repo === "mobile-app") return { reason: "project_unknown" };
  if (m.id === "m-lynx" && repo === "web-shop") return { project: { forge: "gitlab", host: "gitlab.example.org", path: "other/web-shop" } };
  if (repo === "web-shop") return { project: { forge: "gitlab", host: "gitlab.example.org", path: "data/web-shop" } };
  return { project: github(`acme/${repo}`) };
}

function candidate(ctx: AutoContext, scope: "repo" | "workspace", name: string): BindingCandidate {
  const reporting = ctx.machines().filter((m) => m.online && m.enabled && (scope === "repo" ? m.repos.includes(name) : m.workspace === name));
  const machines: BindingCandidateMachine[] = reporting.map((m) => {
    const report = scope === "repo" ? reportOf(m, name) : m.id === "m-kestrel" ? { reason: "shared_token" as const } : {};
    return { id: m.id, hostname: m.hostname, enrolled_at: ENROLLED, bindable: report.reason === undefined, ...(report.reason ? { reason: report.reason } : {}), ...(report.project ? { project: report.project } : {}) };
  });
  if (scope === "repo") {
    const projects = new Set(machines.filter((m) => m.bindable && m.project).map((m) => JSON.stringify(m.project)));
    if (projects.size > 1) {
      for (const m of machines) if (m.bindable) Object.assign(m, { bindable: false, reason: "project_differs" });
      return { scope, name, machines, bind: null, problem: `the machines report different forge projects for the repo ${name}` };
    }
  }
  const bindable = machines.filter((m) => m.bindable).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (bindable.length === 0) return { scope, name, machines, bind: null, problem: `no online machine with a token of its own reports the ${scope} ${name} in a form that can be bound` };
  const project = scope === "repo" ? bindable[0]?.project : undefined;
  return { scope, name, machines, bind: { ...(project ? { project } : {}), machines: bindable.map((m) => ({ id: m.id, enrolled_at: m.enrolled_at })) } };
}

const settingsOf = (ctx: AutoContext): AutoDeliverySettings => {
  const stored = ctx.get() ?? { repos: {}, workspaces: {} };
  return envOff ? { ...stored, stopped: { at: envOffSince, by: { env: "BRT_AUTO_DELIVERY" } } } : stored;
};
const state = (ctx: AutoContext) => ({ auto_delivery: settingsOf(ctx), builtin_protected_paths: [...BUILTIN_PROTECTED_PATHS], login_required: ctx.loginRequired, mode: mockMode });

const NEEDS_LOGIN = "automatic delivery needs the login: with BRT_AUTH=off it can only be switched off or stopped";

function parse<T>(schema: { safeParse: (x: unknown) => { success: true; data: T } | { success: false; error: { issues: { message: string }[] } } }, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Refusal(400, parsed.error.issues[0]?.message ?? "the request is not valid");
  return parsed.data;
}

export function seedAutoDelivery(ctx: AutoContext) {
  const t = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  const ann: AutoDeliveryActor = { login: "3f9a0c21", name: "Ann" };
  const odd: AutoDeliveryActor = { login: "77be14d0", name: "<img src=x onerror=alert(1)> Bob" };
  const atlas = ctx.machines().find((m) => m.id === "m-atlas");
  const vega = ctx.machines().find((m) => m.id === "m-vega");
  const billing: AutoDeliveryRepo = {
    enabled: true,
    max_changed_lines: 400,
    max_files: 15,
    protected_paths: ["pyproject.toml", "docs/<b>x</b>.md"],
    merge_method: "squash",
    changed_at: t(90),
    changed_by: ann,
    binding: { project: github("acme/billing"), machines: atlas ? [{ id: atlas.id, enrolled_at: ENROLLED }] : [] },
  };
  if (atlas) billing.protection = [protectionClaim(atlas.id, github("acme/billing"), t(90))];
  const movedReason = "the default merge method changed from squash to merge, and no person had chosen this repo's method in the log; a person who chose squash before must choose it again";
  const brt: AutoDeliveryRepo = {
    ...AUTO_DELIVERY_DEFAULTS,
    protected_paths: [],
    enabled: true,
    changed_at: t(600),
    changed_by: odd,
    merge_method_changed_by_server: { at: t(10), from: "squash", reason: movedReason },
  };
  const website: AutoDeliveryRepo = { ...AUTO_DELIVERY_DEFAULTS, protected_paths: [], merge_method: "squash", max_changed_lines: 200, enabled: false, changed_at: t(300), changed_by: ann };
  const work: AutoDeliveryWorkspace = { enabled: true, changed_at: t(80), changed_by: ann, binding: { machines: vega ? [{ id: vega.id, enrolled_at: ENROLLED }] : [] } };
  append(t(600), odd, "repo", "design-system", "enabled", null, true);
  append(t(10), ORCHESTRATOR_ACTOR, "repo", "design-system", "merge_method", "squash", "merge", movedReason);
  append(t(300), ann, "repo", "website", "enabled", null, false);
  append(t(300), ann, "repo", "website", "max_changed_lines", 400, 200);
  append(t(95), ann, "repo", "billing", "protected_paths", [], ["pyproject.toml", "docs/<b>x</b>.md"]);
  append(t(90), ann, "repo", "billing", "enabled", null, true);
  append(t(90), ann, "repo", "billing", "binding", null, billing.binding);
  append(t(80), ann, "workspace", "work", "enabled", null, true);
  append(t(80), ann, "workspace", "work", "binding", null, work.binding);
  const stopped = process.env.MOCK_AUTO_STOPPED === "1" ? { at: t(5), by: odd } : undefined;
  if (stopped) append(stopped.at, odd, "stop", undefined, "stopped", false, true);
  const tools = ctx.projects().find((p) => p.id === "tools-k3f9");
  const binding: ProjectBinding = { repos: ["billing"], workspaces: ["work"] };
  if (tools) {
    append(t(70), ann, "project", tools.id, "enabled", null, true);
    append(t(70), ann, "project", tools.id, "binding", null, binding);
  }
  const projects = tools ? { projects: { [tools.id]: { enabled: true, changed_at: t(70), changed_by: ann, binding } } } : {};
  ctx.set({ repos: { billing, "design-system": brt, website }, workspaces: { work }, ...projects, ...(stopped ? { stopped } : {}) });
}

// MOCK_PROTECTION=protected|unprotected|unknown picks what the runner of a bound machine answers; not protected by default.
function protectionClaim(machine: string, project: ForgeProject, at: string): ProtectionClaim {
  const base = { read_at: at, machine_id: machine, enrolled_at: ENROLLED, project, branch: "main" };
  const state = process.env.MOCK_PROTECTION;
  if (state === "protected") return { ...base, state: "protected", required_checks: ["check", "<b>e2e</b>"] };
  if (state === "unknown") return { ...base, state: "unknown", required_checks: [], reason: "rules_unreadable", detail: "Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)" };
  return { ...base, state: "unprotected", required_checks: [], reason: "no_required_check" };
}

// What the server's guard refuses in PUT /api/settings; null: nothing.
export function guardText(ctx: AutoContext, next: readonly Pick<Project, "id" | "repos" | "workspaces">[]): string | null {
  const auto = ctx.get();
  const removals: LooseningRemoval[] = ctx.projects().flatMap((p) => {
    const after = next.find((x) => x.id === p.id);
    const gone = (level: "repo" | "workspace", names: readonly string[], left: readonly string[] | undefined, on: (name: string) => boolean): LooseningRemoval[] =>
      names.filter((name) => on(name) && left?.includes(name) !== true).map((name) => ({ project: { id: p.id, name: p.name }, deleted: after === undefined, member: { level, name } }));
    return [...gone("repo", p.repos, after?.repos, (n) => auto?.repos[n]?.enabled === true), ...gone("workspace", p.workspaces, after?.workspaces, (n) => auto?.workspaces[n]?.enabled === true)];
  });
  return removals.length === 0 ? null : looseningText(removals);
}

// The bindings after a change of the projects: members that left are no longer bound, a deleted project has no entry.
export function followProjects(auto: AutoDeliverySettings, next: readonly Project[]): AutoDeliverySettings {
  const kept = Object.entries(auto.projects ?? {}).flatMap(([id, entry]) => {
    const p = next.find((x) => x.id === id);
    if (p === undefined) return [];
    const binding = entry.binding && { repos: entry.binding.repos.filter((r) => p.repos.includes(r)), workspaces: entry.binding.workspaces.filter((w) => p.workspaces.includes(w)) };
    return [[id, { ...entry, ...(binding ? { binding } : {}) }]];
  });
  return { ...auto, projects: Object.fromEntries(kept) };
}

// POST /api/projects/:id/members/remove and DELETE /api/projects/:id.
export async function projectRoute(req: IncomingMessage, res: ServerResponse, url: URL, ctx: AutoContext, body: () => Promise<unknown>, send: (res: ServerResponse, status: number, json: unknown) => void, settings: () => unknown): Promise<void> {
  const parts = url.pathname.split("/").filter(Boolean).slice(2);
  try {
    const project = ctx.projects().find((p) => p.id === decodeURIComponent(parts[0] ?? ""));
    if (project === undefined) throw new Refusal(404, "no project has this id");
    if (!ctx.loginRequired) throw new Refusal(409, "this change can make automatic delivery less strict, so it needs the login: the server runs with BRT_AUTH=off");
    const auto = ctx.get() ?? { repos: {}, workspaces: {} };
    const stale = (version: number) => {
      if (version !== ctx.version()) throw new Refusal(409, "another save changed the settings first; reload them and make your change again");
    };
    let next: Project[];
    if (req.method === "DELETE" && parts.length === 1) {
      const request = parse(DeleteProjectRequest, await body());
      stale(request.version);
      if (request.confirm !== project.name) throw new Refusal(400, `type the project name “${project.name}” again in confirm to delete it`);
      next = ctx.projects().filter((p) => p.id !== project.id);
      append(now(), ctx.actor(req, request.name), "project", project.id, "deleted", { name: project.name, repos: project.repos, workspaces: project.workspaces }, null);
    } else if (req.method === "POST" && parts[1] === "members" && parts[2] === "remove") {
      const request = parse(RemoveProjectMemberRequest, await body());
      stale(request.version);
      if (request.confirm !== (request.repo ?? request.workspace)) throw new Refusal(400, "type the name again in confirm to remove it from the project");
      next = ctx.projects().map((p) => (p.id !== project.id ? p : { ...p, repos: p.repos.filter((r) => r !== request.repo), workspaces: p.workspaces.filter((w) => w !== request.workspace) }));
      append(now(), ctx.actor(req, request.name), "project", project.id, "members", request.repo !== undefined ? { repo: request.repo } : { workspace: request.workspace }, null);
    } else throw new Refusal(405, "method not allowed");
    ctx.setProjects(next, followProjects(auto, next));
    return send(res, 200, settings());
  } catch (err) {
    if (err instanceof Refusal) return send(res, err.status, { error: err.message });
    throw err;
  }
}

export async function autoDeliveryRoute(req: IncomingMessage, res: ServerResponse, url: URL, ctx: AutoContext, body: () => Promise<unknown>, send: (res: ServerResponse, status: number, json: unknown) => void): Promise<void> {
  const method = req.method ?? "GET";
  const parts = url.pathname.split("/").filter(Boolean).slice(2);
  try {
    if (method !== "GET" && req.headers.authorization !== undefined) throw new Refusal(401, "automatic delivery is changed with the login cookie of a person, not with a token");
    const actor = (name?: string): AutoDeliveryActor => ctx.actor(req, name);
    const changed = () => {
      send(res, 200, state(ctx));
    };
    if (parts.length === 0 && method === "GET") return send(res, 200, state(ctx));
    if (parts[0] === "log" && method === "GET") {
      const repo = url.searchParams.get("repo");
      const workspace = url.searchParams.get("workspace");
      const project = url.searchParams.get("project");
      const scope = url.searchParams.get("scope");
      const before = url.searchParams.get("before");
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const entries = [...log]
        .reverse()
        .filter((e) => (repo === null || (e.scope === "repo" && e.name === repo)) && (workspace === null || (e.scope === "workspace" && e.name === workspace)) && (project === null || (e.scope === "project" && e.name === project)) && (scope === null || e.scope === scope) && (before === null || e.seq < Number(before)))
        .slice(0, limit);
      const last = entries.at(-1);
      return send(res, 200, { entries, next_before: entries.length === limit && last ? last.seq : null });
    }
    const s = settingsOf(ctx);
    const store = (next: AutoDeliverySettings) => {
      const { stopped, ...rest } = next;
      ctx.set(envOff ? { ...rest, ...(ctx.get()?.stopped ? { stopped: ctx.get()?.stopped } : {}) } : { ...rest, ...(stopped ? { stopped } : {}) });
    };
    if (parts[0] === "stop" && method === "POST") {
      if (stopFails) throw new Refusal(500, "disk full");
      const request = parse(StopAutoDeliveryRequest, await body());
      if (s.stopped === undefined) {
        const at = now();
        const who = actor(request.name);
        append(at, who, "stop", undefined, "stopped", false, true);
        store({ ...s, stopped: { at, by: who } });
      }
      return changed();
    }
    if (parts[0] === "release" && method === "POST") {
      if (envOff) throw new Refusal(409, "the server runs with BRT_AUTO_DELIVERY=off: only its operator can start automatic delivery again, by removing that variable");
      if (!ctx.loginRequired) throw new Refusal(409, NEEDS_LOGIN);
      const request = parse(ReleaseAutoDeliveryRequest, await body());
      if (request.confirm !== AUTO_DELIVERY_RELEASE_CONFIRM) throw new Refusal(400, "type “start” in confirm");
      if (s.stopped === undefined) throw new Refusal(409, "automatic delivery is not stopped");
      const at = s.stopped.unreadable === true ? AUTO_DELIVERY_UNREADABLE_STOP : s.stopped.at;
      if (at !== request.if_stopped_at) throw new Refusal(409, "the stop switch changed since you read it; reload and try again");
      append(now(), actor(request.name), "stop", undefined, "stopped", true, false);
      const { stopped, ...rest } = s;
      void stopped;
      ctx.set(rest);
      return changed();
    }
    if (parts[0] === "projects" && parts[1] !== undefined) {
      const project = ctx.projects().find((p) => p.id === decodeURIComponent(parts[1] ?? ""));
      if (project === undefined) throw new Refusal(404, "no project has this id");
      const old = s.projects?.[project.id];
      const bind = project.repos.length + project.workspaces.length === 0 ? null : { repos: project.repos, workspaces: project.workspaces };
      if (parts[2] === "binding" && method === "GET") return send(res, 200, { scope: "project", id: project.id, name: project.name, bind, ...(bind === null ? { problem: `the project ${project.name} has no repo and no workspace` } : {}) });
      if (parts[2] !== "enabled" || method !== "PUT") throw new Refusal(404, "not found");
      const request = parse(SetProjectDeliveryEnabledRequest, await body());
      const at = now();
      const who = actor(request.name);
      if (request.enabled) {
        if (!ctx.loginRequired) throw new Refusal(409, NEEDS_LOGIN);
        if (request.confirm !== project.name) throw new Refusal(400, `type the project name “${project.name}” again in confirm to switch automatic delivery on`);
        if ((old?.changed_at ?? null) !== request.if_changed_at) throw new Refusal(409, "the setting changed since you read it; reload and try again");
        if (bind === null || JSON.stringify(request.bind) !== JSON.stringify(bind)) throw new Refusal(409, "the members of the project changed since you read them; reload, check them and try again");
      }
      append(at, who, "project", project.id, "enabled", old?.enabled ?? null, request.enabled);
      append(at, who, "project", project.id, "binding", old?.binding ?? null, request.enabled ? bind : null);
      store({ ...s, projects: { ...s.projects, [project.id]: { enabled: request.enabled, changed_at: at, changed_by: who, ...(request.enabled && bind ? { binding: bind } : {}) } } });
      return changed();
    }
    const scope = parts[0] === "repos" ? "repo" : parts[0] === "workspaces" ? "workspace" : null;
    const name = parts[1] === undefined ? undefined : decodeURIComponent(parts[1]);
    if (scope === null || name === undefined) throw new Refusal(404, "not found");
    const list = scope === "repo" ? s.repos : s.workspaces;
    const entry = Object.hasOwn(list, name) ? list[name] : undefined;
    const reported = ctx.machines().some((m) => (scope === "repo" ? m.repos.includes(name) : m.workspace === name));
    const put = (next: AutoDeliveryRepo | AutoDeliveryWorkspace) => store(scope === "repo" ? { ...s, repos: { ...s.repos, [name]: next as AutoDeliveryRepo } } : { ...s, workspaces: { ...s.workspaces, [name]: next } });
    const fresh = (who: AutoDeliveryActor, at: string): AutoDeliveryRepo | AutoDeliveryWorkspace =>
      scope === "repo" ? { ...AUTO_DELIVERY_DEFAULTS, protected_paths: [], enabled: false, changed_at: at, changed_by: who } : { enabled: false, changed_at: at, changed_by: who };
    const unchanged = (ifChangedAt: string | null | undefined) => {
      if ((entry?.changed_at ?? null) !== (ifChangedAt ?? null)) throw new Refusal(409, "the setting changed since you read it; reload and try again");
    };
    if (parts[2] === "deliveries" && method === "GET" && scope === "repo") {
      const all = [...ctx.runs()].filter((r) => inDeliveriesOf(r, name)).sort((a, b) => (brtMergeOf(b, name)?.merge.at ?? "").localeCompare(brtMergeOf(a, name)?.merge.at ?? ""));
      const deliveries = all.slice(0, AUTO_DELIVERY_LIMITS.deliveries).map((r) => ({ ...automaticDeliveryOf(r, name), ...ctx.size(r.id) }));
      return send(res, 200, AutomaticDeliveries.parse({ deliveries, not_looked_at: all.filter((r) => r.looked_at === undefined).length }));
    }
    if (parts[2] === "binding" && method === "GET") return send(res, 200, candidate(ctx, scope, name));
    if (parts[2] === "protection" && method === "POST" && scope === "repo") {
      const offer = candidate(ctx, scope, name);
      const bound = entry?.enabled === true ? (entry as AutoDeliveryRepo).binding : undefined;
      const online = new Set(ctx.machines().filter((m) => m.online).map((m) => m.id));
      const machines = (bound?.machines.map((m) => m.id) ?? offer.machines.filter((m) => m.bindable).slice(0, 1).map((m) => m.id)).filter((id) => online.has(id));
      const project = bound?.project ?? (offer.bind && "project" in offer.bind ? offer.bind.project : undefined);
      if (machines.length === 0 || project === undefined) throw new Refusal(409, `no machine online reports the repo ${name}`);
      const claims = machines.map((id) => protectionClaim(id, project, now()));
      if (bound === undefined) return send(res, 200, { stored: false, claims, state: state(ctx) });
      put({ ...(entry as AutoDeliveryRepo), protection: claims });
      return send(res, 200, { stored: true, claims, state: state(ctx) });
    }
    if (parts[2] === "enabled" && method === "PUT") {
      const request = parse(SetAutoDeliveryEnabledRequest, await body());
      const at = now();
      const who = actor(request.name);
      if (!request.enabled) {
        if (entry === undefined && !reported) throw new Refusal(404, `no machine reports the ${scope} ${name}`);
        const base = entry ?? fresh(who, at);
        append(at, who, scope, name, "enabled", entry?.enabled ?? null, false);
        if (base.binding !== undefined) append(at, who, scope, name, "binding", base.binding, null);
        const next = { ...base, enabled: false, changed_at: at, changed_by: who };
        delete next.binding;
        put(next);
        return changed();
      }
      if (!ctx.loginRequired) throw new Refusal(409, NEEDS_LOGIN);
      if (request.confirm !== name) throw new Refusal(400, `type the ${scope} name “${name}” again in confirm to switch automatic delivery on`);
      if (request.name === undefined) throw new Refusal(400, "give your name to switch automatic delivery on");
      if (!reported) throw new Refusal(404, `no machine reports the ${scope} ${name}`);
      unchanged(request.if_changed_at);
      if (request.bind === undefined) throw new Refusal(400, "give bind: the bind of GET .../binding, as you read it");
      const offered = candidate(ctx, scope, name);
      if (offered.bind === null) throw new Refusal(409, offered.problem ?? `nothing can be bound to the ${scope} ${name}`);
      if (JSON.stringify(request.bind.project) !== JSON.stringify(offered.bind.project) || JSON.stringify(request.bind.machines) !== JSON.stringify(offered.bind.machines)) {
        throw new Refusal(409, "the forge project or the machines that would be bound changed since you read them; reload, check them and try again");
      }
      const binding = offered.bind.project !== undefined ? { project: offered.bind.project, machines: offered.bind.machines } : { machines: offered.bind.machines };
      append(at, who, scope, name, "enabled", entry?.enabled ?? null, true);
      append(at, who, scope, name, "binding", entry?.binding ?? null, binding);
      put({ ...(entry ?? fresh(who, at)), enabled: true, changed_at: at, changed_by: who, binding } as AutoDeliveryRepo);
      return changed();
    }
    if (parts[2] === "condition" && method === "PUT" && scope === "repo") {
      if (!ctx.loginRequired) throw new Refusal(409, NEEDS_LOGIN);
      const request = parse(SetAutoDeliveryConditionRequest, await body());
      if (entry === undefined && !reported) throw new Refusal(404, `no machine reports the repo ${name}`);
      unchanged(request.if_changed_at);
      const field = conditionOf(request);
      const old = (entry as AutoDeliveryRepo | undefined)?.[field] ?? AUTO_DELIVERY_DEFAULTS[field];
      if (isLooserCondition(field, old, request[field])) {
        if (request.confirm !== name) throw new Refusal(400, `this change loosens ${field}: type the repo name “${name}” again in confirm`);
        if (request.name === undefined) throw new Refusal(400, `this change loosens ${field}: give your name`);
      }
      const at = now();
      const who = actor(request.name);
      const moved = field === "merge_method" && (entry as AutoDeliveryRepo | undefined)?.merge_method_changed_by_server !== undefined;
      if (JSON.stringify(old) === JSON.stringify(request[field]) && !moved) return changed();
      append(at, who, "repo", name, field, old, request[field]);
      const next: AutoDeliveryRepo = { ...((entry as AutoDeliveryRepo | undefined) ?? (fresh(who, at) as AutoDeliveryRepo)), [field]: request[field], changed_at: at, changed_by: who };
      if (field === "merge_method") delete next.merge_method_changed_by_server;
      put(next);
      return changed();
    }
    if (parts[2] === "machines") {
      if (entry === undefined) throw new Refusal(404, `the ${scope} ${name} has no automatic delivery entry`);
      if (entry.binding === undefined) throw new Refusal(409, `the ${scope} ${name} is not bound: switch it on again`);
      const binding = entry.binding;
      const at = now();
      if (method === "DELETE" && parts[3] !== undefined) {
        const id = decodeURIComponent(parts[3]);
        if (!binding.machines.some((m) => m.id === id)) throw new Refusal(404, `machine ${id} is not bound to the ${scope} ${name}`);
        const next = { ...binding, machines: binding.machines.filter((m) => m.id !== id) };
        const who = actor();
        append(at, who, scope, name, "binding", binding, next);
        put({ ...entry, binding: next, changed_at: at, changed_by: who } as AutoDeliveryRepo);
        return changed();
      }
      if (method === "POST" && parts.length === 3) {
        if (!ctx.loginRequired) throw new Refusal(409, NEEDS_LOGIN);
        const request = parse(AddBoundMachineRequest, await body());
        if (request.confirm !== name) throw new Refusal(400, `type the ${scope} name “${name}” again in confirm to add a machine`);
        unchanged(request.if_changed_at);
        if (binding.machines.some((m) => m.id === request.machine.id)) throw new Refusal(409, `machine ${request.machine.id} is bound already`);
        const offered = candidate(ctx, scope, name).machines.find((m) => m.id === request.machine.id);
        if (offered === undefined) throw new Refusal(409, `machine ${request.machine.id} is not online, or does not report the ${scope} ${name}`);
        if (offered.enrolled_at !== request.machine.enrolled_at) throw new Refusal(409, `machine ${request.machine.id} was enrolled again since you read it; reload and try again`);
        if (!offered.bindable) throw new Refusal(409, `machine ${request.machine.id} cannot be bound (${offered.reason ?? "unknown"})`);
        if ("project" in binding && JSON.stringify(offered.project) !== JSON.stringify(binding.project)) throw new Refusal(409, `machine ${request.machine.id} reports another forge project for the repo ${name} than the bound one`);
        const next = { ...binding, machines: [...binding.machines, request.machine].sort((a, b) => (a.id < b.id ? -1 : 1)) };
        const who = actor(request.name);
        append(at, who, scope, name, "binding", binding, next);
        put({ ...entry, binding: next, changed_at: at, changed_by: who } as AutoDeliveryRepo);
        return changed();
      }
    }
    throw new Refusal(404, "not found");
  } catch (err) {
    if (err instanceof Refusal) return send(res, err.status, { error: err.message });
    throw err;
  }
}

// Recorded decisions for the seeded runs that wait: the kinds the Evaluate page must show.
export type SeededDecision = "one_stop" | "several_stops" | "would_qualify" | "unknown_code";

export function seededDecision(kind: SeededDecision, pack: EvidencePack, repo: string): DeliveryDecision {
  const ok = (id: DecisionCheckId): DecisionCheck => ({ id, ok: true, reasons: [] });
  const stop = (id: DecisionCheckId, reasons: DecisionReason[]): DecisionCheck => ({ id, ok: false, reasons });
  const checks: Record<DecisionCheckId, DecisionCheck> = Object.fromEntries(DECISION_CHECKS.map((id) => [id, ok(id)])) as Record<DecisionCheckId, DecisionCheck>;
  if (kind === "one_stop") checks.runner = stop("runner", [{ code: "runner_cannot_merge" }]);
  if (kind === "several_stops") {
    checks.setting = stop("setting", [{ code: "machine_not_bound", level: "repo", name: repo, detail: "not_listed" }]);
    checks.runner = stop("runner", [{ code: "runner_cannot_merge" }]);
    checks.no_open_warnings = { id: "no_open_warnings", ok: false, reasons: [{ code: "warning", kind: "major_finding" }, { code: "warning", kind: "open_decision" }, { code: "warning", kind: "policy_denials" }], notes: [] };
    checks.size = stop("size", [{ code: "too_many_lines", value: 612, limit: 400 }]);
    checks.protected_paths = stop("protected_paths", [{ code: "protected_path", file: 0, glob: "pyproject.toml" }]);
  }
  if (kind === "unknown_code") {
    checks.runner = stop("runner", [{ code: "runner_cannot_merge" }]);
    checks.real_gates = stop("real_gates", [{ code: "a_code_from_a_newer_server" }]);
    checks.no_open_warnings = stop("no_open_warnings", [{ code: "warning", kind: "a_kind_from_a_newer_server" }]);
  }
  const list = DECISION_CHECKS.map((id) => checks[id]);
  return {
    mode: list.every((c) => c.ok) ? "auto" : "person",
    shadow: true,
    version: DECISION_VERSION,
    checks: list,
    runner: { online: true, can_merge: kind === "would_qualify" },
    person_acted: false,
    forge_protection: "unknown",
    ...(pack.latest !== undefined ? { round: pack.latest.round } : {}),
    ...(pack.tree !== undefined ? { tree: pack.tree } : {}),
    ...(pack.trees !== undefined ? { trees: pack.trees } : {}),
  };
}
