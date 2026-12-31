import {
  CreatedMcpToken,
  McpTokenList,
  Schedule,
  ScheduleHistory,
  ScheduleList,
  type ScheduleInput,
  type ScheduleReplace,
  type CreateMcpTokenRequest,
  ApiError,
  EvaluateAnswer,
  EvaluationMemory,
  EvidencePack,
  FileReadResult,
  MemoryMatches,
  Machine,
  MachineToken,
  Run,
  AdviceLog,
  FetchFailures,
  RunDigests,
  type RunDigest,
  Settings,
  type AdviceKey,
  type RecordAdviceRequest,
  TicketLookupResult,
  MemoryLogEntry,
  MemoryLogPage,
  MemoryMarks,
  MemoryNodeAnswer,
  MemoryNodeList,
  MemoryScopes,
  MemoryStats,
  MemorySuggestionList,
  type AcceptMemorySuggestionRequest,
  type MemoryMark,
  type CreateMemoryNodeRequest,
  type MemoryKind,
  type UpdateMemoryNodeRequest,
  type RunTemplate,
  type TicketLookupRequest,
  type SettingsUpdate,
  type CostLimitRequest,
  type PlanDecisionRequest,
  type CreateRunRequest,
  type EnrolMachineRequest,
  type AnswerDecisionsRequest,
  type PushBranchRequest,
  type EvaluateRequest,
  type MemoryMatchRequest,
  type RememberEvaluationRequest,
  type UpdateMachineRequest,
  type UpdateRunRequest,
  type ClaimRunRequest,
  AutoDeliveryActor,
  AutoDeliveryState,
  BindingCandidate,
  ProtectionCheckResult,
  SettingsLogEntry,
  SettingsLogPage,
  AutomaticDeliveries,
  type LookedAtRequest,
  RevertPreview,
  type RevertRequest,
  type AddBoundMachineRequest,
  type ReleaseAutoDeliveryRequest,
  type SetAutoDeliveryConditionRequest,
  type SetAutoDeliveryEnabledRequest,
  ProjectBindingCandidate,
  type DeleteProjectRequest,
  PresetLogPage,
  type RemoveProjectMemberRequest,
  type SetProjectDeliveryEnabledRequest,
} from "@brt/protocol";
import { z } from "zod";
import { signalUnauthorized } from "./auth.ts";

export class HttpError extends Error {
  status: number;
  code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request(path: string, init: RequestInit = {}): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, credentials: "same-origin", headers: { "content-type": "application/json" } });
  } catch {
    throw new HttpError(0, "Cannot reach the server.");
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401) signalUnauthorized();
    const parsed = ApiError.safeParse(body);
    throw new HttpError(res.status, parsed.success ? parsed.data.error : `The server answered ${res.status}.`, parsed.success ? parsed.data.code : undefined);
  }
  return body;
}

export type NewRun = z.input<typeof CreateRunRequest>;

export async function createRun(body: NewRun): Promise<Run> {
  const json = await request("/api/runs", { method: "POST", body: JSON.stringify(body) });
  return Run.parse(json);
}

// The title of a ticket before the run is created. The server asks a runner; see TicketLookupResult.
export async function lookupTicket(body: TicketLookupRequest, signal?: AbortSignal): Promise<TicketLookupResult> {
  const init: RequestInit = { method: "POST", body: JSON.stringify(body) };
  if (signal !== undefined) init.signal = signal;
  return TicketLookupResult.parse(await request("/api/tickets/lookup", init));
}

const post = (path: string, body?: unknown) =>
  request(path, { method: "POST", body: JSON.stringify(body ?? {}) }).then(() => undefined);

const runPath = (runId: string, action: string) => `/api/runs/${encodeURIComponent(runId)}/${action}`;

export async function downloadChange(runId: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(runPath(runId, "change"), { credentials: "same-origin" });
  } catch {
    throw new HttpError(0, "Cannot reach the server.");
  }
  if (!res.ok) {
    if (res.status === 401) signalUnauthorized();
    const parsed = ApiError.safeParse(await res.json().catch(() => null));
    throw new HttpError(res.status, parsed.success ? parsed.data.error : `The server answered ${res.status}.`);
  }
  return res.blob();
}

export const sendMessage = (runId: string, text: string) => post(runPath(runId, "messages"), { text });
export const interruptRun = (runId: string) => post(runPath(runId, "interrupt"));
export const stopRun = (runId: string) => post(runPath(runId, "stop"));

export async function updateRun(runId: string, body: UpdateRunRequest): Promise<Run> {
  return Run.parse(await request(`/api/runs/${encodeURIComponent(runId)}`, { method: "PATCH", body: JSON.stringify(body) }));
}

export const claimRun = (runId: string, body: ClaimRunRequest) => request(runPath(runId, "claim"), { method: "POST", body: JSON.stringify(body) });
export const releaseRun = (runId: string) => request(runPath(runId, "claim"), { method: "DELETE" });

export async function markLookedAt(runId: string, body: LookedAtRequest): Promise<Run> {
  return Run.parse(await request(runPath(runId, "looked-at"), { method: "POST", body: JSON.stringify(body) }));
}

export async function fetchRevertPreview(runId: string, repo?: string): Promise<RevertPreview> {
  return RevertPreview.parse(await request(`${runPath(runId, "revert")}${repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`}`));
}

export async function requestRevert(runId: string, body: RevertRequest): Promise<Run> {
  return Run.parse(await request(runPath(runId, "revert"), { method: "POST", body: JSON.stringify(body) }));
}

export const retryComment = (runId: string) => post(runPath(runId, "retry-comment"));

export async function updateCostLimit(runId: string, body: CostLimitRequest): Promise<Run> {
  return Run.parse(await request(runPath(runId, "cost-limit"), { method: "POST", body: JSON.stringify(body) }));
}

export async function decidePlan(runId: string, body: PlanDecisionRequest): Promise<Run> {
  return Run.parse(await request(runPath(runId, "plan"), { method: "POST", body: JSON.stringify(body) }));
}

export async function fetchSettings(): Promise<Settings> {
  return Settings.parse(await request("/api/settings"));
}

// The server refuses a template of kind terminal; the server never sends one either.
export async function saveSettings(body: Omit<z.input<typeof SettingsUpdate>, "templates"> & { templates?: RunTemplate[] }): Promise<Settings> {
  const templates = body.templates?.flatMap((t) => (t.kind === "terminal" ? [] : [{ ...t, kind: t.kind }]));
  return Settings.parse(await request("/api/settings", { method: "PUT", body: JSON.stringify({ ...body, templates }) }));
}

export async function fetchAdviceLog(): Promise<AdviceLog> {
  return AdviceLog.parse(await request("/api/advice"));
}

export async function fetchRunDigests(query: { kind: "ticket" | "prompt"; repo?: string; workspace?: string; ticket?: string; review?: string; follow_up?: string }): Promise<RunDigest[]> {
  return RunDigests.parse(await request(`/api/advice/runs?${new URLSearchParams(query).toString()}`)).runs;
}

export async function fetchFetchFailures(): Promise<FetchFailures["machines"]> {
  return FetchFailures.parse(await request("/api/advice/fetch-failures")).machines;
}

export const recordAdvice = (body: RecordAdviceRequest) => post("/api/advice/log", body);
export const showAdviceAgain = (body: AdviceKey) => post("/api/advice/show-again", body);

export async function fetchEvidence(runId: string): Promise<EvidencePack> {
  return EvidencePack.parse(await request(runPath(runId, "evidence")));
}

// The page asks for the file of every diff a person has in view, so only a few are read at once.
const FILE_READS_AT_ONCE = 2;
let reading = 0;
const waiting: (() => void)[] = [];

export async function fetchFile(runId: string, file: { repo?: string | undefined; path: string; tree: string }, signal?: AbortSignal): Promise<FileReadResult> {
  if (reading >= FILE_READS_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  else reading++;
  try {
    signal?.throwIfAborted();
    const query = new URLSearchParams({ path: file.path, tree: file.tree, ...(file.repo === undefined ? {} : { repo: file.repo }) });
    return FileReadResult.parse(await request(`${runPath(runId, "file")}?${query}`, signal ? { signal } : {}));
  } finally {
    const next = waiting.shift();
    if (next) next();
    else reading--;
  }
}

export async function evaluateRun(runId: string, body: z.input<typeof EvaluateRequest>): Promise<Run> {
  return Run.parse(await request(runPath(runId, "evaluate"), { method: "POST", body: JSON.stringify(body) }));
}

export async function pushBranch(runId: string, body: PushBranchRequest): Promise<Run> {
  return Run.parse(await request(runPath(runId, "push-branch"), { method: "POST", body: JSON.stringify(body) }));
}

export async function answerDecisions(runId: string, body: AnswerDecisionsRequest): Promise<Run> {
  return Run.parse(await request(runPath(runId, "answers"), { method: "POST", body: JSON.stringify(body) }));
}

// The decision with "Remember this": `memory` says what became of the memory node. The decision is recorded either way.
export async function evaluateRunRemember(runId: string, body: z.input<typeof EvaluateRequest>): Promise<{ run: Run; memory?: EvaluationMemory }> {
  const { memory, ...run } = EvaluateAnswer.parse(await request(runPath(runId, "evaluate"), { method: "POST", body: JSON.stringify(body) }));
  return memory === undefined ? { run } : { run, memory };
}

export async function rememberEvaluation(runId: string, body: RememberEvaluationRequest): Promise<EvaluationMemory> {
  return EvaluationMemory.parse(await request(runPath(runId, "remember"), { method: "POST", body: JSON.stringify(body) }));
}

export async function fetchMemoryMatches(runId: string, body: z.input<typeof MemoryMatchRequest>, signal?: AbortSignal): Promise<MemoryMatches> {
  const init: RequestInit = { method: "POST", body: JSON.stringify(body) };
  if (signal !== undefined) init.signal = signal;
  return MemoryMatches.parse(await request(runPath(runId, "memory-matches"), init));
}

export async function fetchMemoryMarks(runId: string): Promise<MemoryMarks> {
  return MemoryMarks.parse(await request(runPath(runId, "memory-marks")));
}

export async function markMemoryNode(runId: string, nodeId: string, mark: MemoryMark | null): Promise<MemoryMarks> {
  return MemoryMarks.parse(await request(runPath(runId, "memory-marks"), { method: "POST", body: JSON.stringify({ node_id: nodeId, mark }) }));
}

const machinePath = (id: string) => `/api/machines/${encodeURIComponent(id)}`;

export async function fetchMachines(): Promise<Machine[]> {
  return Machine.array().parse(await request("/api/machines"));
}

export async function enrolMachine(body: EnrolMachineRequest): Promise<MachineToken> {
  return MachineToken.parse(await request("/api/machines", { method: "POST", body: JSON.stringify(body) }));
}

export async function updateMachine(id: string, body: UpdateMachineRequest): Promise<Machine> {
  return Machine.parse(await request(machinePath(id), { method: "PATCH", body: JSON.stringify(body) }));
}

export async function newMachineToken(id: string): Promise<MachineToken> {
  return MachineToken.parse(await request(`${machinePath(id)}/token`, { method: "POST", body: "{}" }));
}

export async function runMachinePreflight(id: string): Promise<Machine> {
  return Machine.parse(await request(`${machinePath(id)}/preflight`, { method: "POST", body: "{}" }));
}

export const removeMachine = (id: string) => request(machinePath(id), { method: "DELETE" }).then(() => undefined);

// Shared memory. Every route names its scope in the query; writes need the login cookie of a person.
export type MemoryScopeRef = { repo: string } | { workspace: string };

export interface MemoryListQuery {
  kinds?: readonly MemoryKind[];
  status?: "active" | "retired" | "all";
  q?: string;
  path?: string;
  // Only notes with a "needs review" mark or a review date that has passed.
  needsReview?: boolean;
  // The notes that most delivered runs touched first.
  mostTouched?: boolean;
  limit?: number;
  offset?: number;
  // With memory off: the ids and kinds of the nodes, without their words, so a person can delete one.
  hidden?: boolean;
}

function memoryPath(path: string, scope: MemoryScopeRef, params: Record<string, string | undefined> = {}): string {
  const query = new URLSearchParams("repo" in scope ? { repo: scope.repo } : { workspace: scope.workspace });
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, value);
  return `/api/memory/${path}?${query.toString()}`;
}

const nodePath = (scope: MemoryScopeRef, id: string, action = "", ifUpdatedAt?: string) =>
  memoryPath(`nodes/${encodeURIComponent(id)}${action}`, scope, { if_updated_at: ifUpdatedAt });

export async function fetchMemoryNodes(scope: MemoryScopeRef, query: MemoryListQuery, signal?: AbortSignal): Promise<MemoryNodeList> {
  const init: RequestInit = signal ? { signal } : {};
  const path = memoryPath("nodes", scope, {
    kind: query.kinds && query.kinds.length > 0 ? query.kinds.join(",") : undefined,
    status: query.status,
    q: query.q,
    path: query.path,
    limit: query.limit === undefined ? undefined : String(query.limit),
    offset: query.offset ? String(query.offset) : undefined,
    hidden: query.hidden ? "1" : undefined,
    needs_review: query.needsReview ? "1" : undefined,
    sort: query.mostTouched ? "touched" : undefined,
  });
  return MemoryNodeList.parse(await request(path, init));
}

export async function fetchMemoryScopes(): Promise<MemoryScopes> {
  return MemoryScopes.parse(await request("/api/memory/scopes"));
}

// A log line as a newer server may send it: an action or actor this page does not know still loads and shows plainly,
// instead of failing the whole log.
export const MemoryLogLine = MemoryLogEntry.extend({ action: z.string(), actor: z.string() });
export type MemoryLogLine = z.infer<typeof MemoryLogLine>;
const LogPage = MemoryLogPage.extend({ entries: z.array(MemoryLogLine) });
export type MemoryLogLines = z.infer<typeof LogPage>;
const NodeAnswer = MemoryNodeAnswer.extend({ log: z.array(MemoryLogLine) });
export type MemoryNodeView = z.infer<typeof NodeAnswer>;

export async function fetchMemoryNode(scope: MemoryScopeRef, id: string): Promise<MemoryNodeView> {
  return NodeAnswer.parse(await request(nodePath(scope, id)));
}

export async function fetchMemoryLog(scope: MemoryScopeRef, options: { node?: string; before?: number; limit?: number; served?: boolean } = {}): Promise<MemoryLogLines> {
  const path = memoryPath("log", scope, {
    node: options.node,
    served: options.served === false ? "hide" : undefined,
    before: options.before === undefined ? undefined : String(options.before),
    limit: options.limit === undefined ? undefined : String(options.limit),
  });
  return LogPage.parse(await request(path));
}

export async function fetchMemoryStats(scope: MemoryScopeRef): Promise<MemoryStats> {
  return MemoryStats.parse(await request(memoryPath("stats", scope)));
}

export async function fetchMemorySuggestions(scope: MemoryScopeRef, signal?: AbortSignal): Promise<MemorySuggestionList> {
  return MemorySuggestionList.parse(await request(memoryPath("suggestions", scope), signal ? { signal } : {}));
}

export async function acceptMemorySuggestion(scope: MemoryScopeRef, body: z.input<typeof AcceptMemorySuggestionRequest>): Promise<MemoryNodeView> {
  return NodeAnswer.parse(await request(memoryPath("suggestions/accept", scope), { method: "POST", body: JSON.stringify(body) }));
}

export const dismissMemorySuggestion = (scope: MemoryScopeRef, key: string) => request(memoryPath("suggestions/dismiss", scope), { method: "POST", body: JSON.stringify({ key }) });

// supersededAt: the updated_at of the note that `supersedes` names, as the person saw it.
export async function createMemoryNode(body: z.input<typeof CreateMemoryNodeRequest>, supersededAt?: string): Promise<MemoryNodeView> {
  const query = supersededAt === undefined ? "" : `?if_updated_at=${encodeURIComponent(supersededAt)}`;
  return NodeAnswer.parse(await request(`/api/memory/nodes${query}`, { method: "POST", body: JSON.stringify(body) }));
}

export async function updateMemoryNode(scope: MemoryScopeRef, id: string, body: UpdateMemoryNodeRequest, ifUpdatedAt: string): Promise<MemoryNodeView> {
  return NodeAnswer.parse(await request(nodePath(scope, id, "", ifUpdatedAt), { method: "PATCH", body: JSON.stringify(body) }));
}

export async function retireMemoryNode(scope: MemoryScopeRef, id: string, reason: string, ifUpdatedAt: string): Promise<MemoryNodeView> {
  return NodeAnswer.parse(await request(nodePath(scope, id, "/retire", ifUpdatedAt), { method: "POST", body: JSON.stringify({ reason }) }));
}

export async function restoreMemoryNode(scope: MemoryScopeRef, id: string, ifUpdatedAt: string): Promise<MemoryNodeView> {
  return NodeAnswer.parse(await request(nodePath(scope, id, "/restore", ifUpdatedAt), { method: "POST", body: "{}" }));
}

// "Still true". touchedSince: the count the person saw.
export async function confirmMemoryNode(scope: MemoryScopeRef, id: string, touchedSince: number, ifUpdatedAt: string): Promise<MemoryNodeView> {
  return NodeAnswer.parse(await request(nodePath(scope, id, "/confirm", ifUpdatedAt), { method: "POST", body: JSON.stringify({ touched_since: touchedSince }) }));
}

export const deleteMemoryNode = (scope: MemoryScopeRef, id: string, ifUpdatedAt: string) =>
  request(nodePath(scope, id, "", ifUpdatedAt), { method: "DELETE" }).then(() => undefined);

// Automatic delivery. Every write is a route of its own that only a person with the login cookie may call.
export type AutoDeliveryTarget = { scope: "repo" | "workspace"; name: string };

const autoPath = (target: AutoDeliveryTarget, rest: string) => `/api/auto-delivery/${target.scope === "repo" ? "repos" : "workspaces"}/${encodeURIComponent(target.name)}/${rest}`;
const autoState = async (path: string, init: RequestInit): Promise<AutoDeliveryState> => AutoDeliveryState.parse(await request(path, init));

// A log line as a newer server may send it: a field, scope or kind of actor this page does not know still loads and
// shows plainly.
export const AutoDeliveryLogLine = SettingsLogEntry.extend({ scope: z.string(), field: z.string(), actor: AutoDeliveryActor.extend({ login: z.string().max(60) }) });
export type AutoDeliveryLogLine = z.infer<typeof AutoDeliveryLogLine>;
const AutoDeliveryLogPage = SettingsLogPage.extend({ entries: z.array(AutoDeliveryLogLine) });

export async function fetchAutoDeliveryBinding(target: AutoDeliveryTarget): Promise<BindingCandidate> {
  return BindingCandidate.parse(await request(autoPath(target, "binding")));
}

export const setAutoDeliveryEnabled = (target: AutoDeliveryTarget, body: z.input<typeof SetAutoDeliveryEnabledRequest>) =>
  autoState(autoPath(target, "enabled"), { method: "PUT", body: JSON.stringify(body) });

// Asks the runners whether the default branch of the repo is protected: stored when the repo is on and bound, else only
// shown in the confirmation.
export const checkAutoDeliveryProtection = async (alias: string): Promise<ProtectionCheckResult> =>
  ProtectionCheckResult.parse(await request(autoPath({ scope: "repo", name: alias }, "protection"), { method: "POST", body: "{}" }));

export const setAutoDeliveryCondition = (alias: string, body: z.input<typeof SetAutoDeliveryConditionRequest>) =>
  autoState(autoPath({ scope: "repo", name: alias }, "condition"), { method: "PUT", body: JSON.stringify(body) });

export const addAutoDeliveryMachine = (target: AutoDeliveryTarget, body: AddBoundMachineRequest) =>
  autoState(autoPath(target, "machines"), { method: "POST", body: JSON.stringify(body) });

export const removeAutoDeliveryMachine = (target: AutoDeliveryTarget, machineId: string) =>
  autoState(autoPath(target, `machines/${encodeURIComponent(machineId)}`), { method: "DELETE" });

export const fetchProjectBinding = async (id: string): Promise<ProjectBindingCandidate> => ProjectBindingCandidate.parse(await request(`/api/auto-delivery/projects/${encodeURIComponent(id)}/binding`));

export const setProjectDeliveryEnabled = (id: string, body: SetProjectDeliveryEnabledRequest) => autoState(`/api/auto-delivery/projects/${encodeURIComponent(id)}/enabled`, { method: "PUT", body: JSON.stringify(body) });

export const removeProjectMember = async (id: string, body: RemoveProjectMemberRequest): Promise<Settings> =>
  Settings.parse(await request(`/api/projects/${encodeURIComponent(id)}/members/remove`, { method: "POST", body: JSON.stringify(body) }));

export const deleteProject = async (id: string, body: DeleteProjectRequest): Promise<Settings> => Settings.parse(await request(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE", body: JSON.stringify(body) }));

export const stopAutoDelivery = () => autoState("/api/auto-delivery/stop", { method: "POST", body: "{}" });

export const releaseAutoDelivery = (body: ReleaseAutoDeliveryRequest) => autoState("/api/auto-delivery/release", { method: "POST", body: JSON.stringify(body) });

export async function fetchPresetLog(before?: number): Promise<PresetLogPage> {
  return PresetLogPage.parse(await request(`/api/presets/log${before === undefined ? "" : `?before=${before}`}`));
}

// name is the id of a project.
export type AutoDeliveryLogTarget = AutoDeliveryTarget | { scope: "project"; name: string };

export async function fetchAutoDeliveryLog(target: AutoDeliveryLogTarget, before?: number): Promise<z.infer<typeof AutoDeliveryLogPage>> {
  const query = new URLSearchParams({ [target.scope]: target.name, limit: "50" });
  if (before !== undefined) query.set("before", String(before));
  return AutoDeliveryLogPage.parse(await request(`/api/auto-delivery/log?${query.toString()}`));
}

export async function fetchAutomaticDeliveries(repo: string): Promise<AutomaticDeliveries> {
  return AutomaticDeliveries.parse(await request(`/api/auto-delivery/repos/${encodeURIComponent(repo)}/deliveries`));
}

export async function fetchMcpTokens(): Promise<McpTokenList> {
  return McpTokenList.parse(await request("/api/mcp-tokens"));
}

export async function createMcpToken(body: CreateMcpTokenRequest): Promise<CreatedMcpToken> {
  return CreatedMcpToken.parse(await request("/api/mcp-tokens", { method: "POST", body: JSON.stringify(body) }));
}

export const endMcpToken = (id: string) => request(`/api/mcp-tokens/${encodeURIComponent(id)}`, { method: "DELETE" }).then(() => undefined);

export async function fetchSchedules(): Promise<Schedule[]> {
  return ScheduleList.parse(await request("/api/schedules")).schedules;
}

export async function createSchedule(body: ScheduleInput): Promise<Schedule> {
  return Schedule.parse(await request("/api/schedules", { method: "POST", body: JSON.stringify(body) }));
}

const scheduleUrl = (id: string): string => `/api/schedules/${encodeURIComponent(id)}`;

export async function replaceSchedule(id: string, body: ScheduleReplace): Promise<Schedule> {
  return Schedule.parse(await request(scheduleUrl(id), { method: "PUT", body: JSON.stringify(body) }));
}

export const switchSchedule = (id: string, enabled: boolean) => request(scheduleUrl(id), { method: "PATCH", body: JSON.stringify({ enabled }) }).then(() => undefined);

export const deleteSchedule = (id: string) => request(scheduleUrl(id), { method: "DELETE" }).then(() => undefined);

export const runSchedule = (id: string) => request(`${scheduleUrl(id)}/run`, { method: "POST" }).then(() => undefined);

export async function fetchScheduleHistory(id: string) {
  return ScheduleHistory.parse(await request(`${scheduleUrl(id)}/history`)).entries;
}
