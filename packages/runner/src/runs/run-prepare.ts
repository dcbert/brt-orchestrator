import { realpathSync } from "node:fs";
import { DEFAULT_AGENT, isLocalProject, localRepoRefusal, BASE_NOT_FETCHED, BASE_NOT_FETCHED_HINT, REMOTE_BRANCH_FOUND, type AgentContext, branchPrefix, ticketChangeType, changeRequestWords, splitTicketKey, type Command, type Event, type PreparedRepo, type RemoteBranch, remoteBranchPushText, type RepoGates, type TryCommands, PUSH_LIMITS, cutCommand, taskBranch, type TypedTask } from "@brt/protocol";
import { DEFAULT_TRACKER, createForge, trackerRefusal, type Forge, type ForgeOptions, type TicketRef, type Tracker } from "../forge/adapters.ts";
import type { RunnerConfig } from "../config.ts";
import { gitIdentityProblem } from "../delivery/deliver.ts";
import { repoGatesEntry, type RoundGuard } from "../gates/gates.ts";
import { instructionPaths } from "../agents/profiles.ts";
import { GIT_GUARDED, SETTINGS_GUARDED, snapshot, topClaudeHash } from "../workspace/guard.ts";
import type { RepoMap } from "../workspace/repos.ts";
import { saveRecord, type RepoRecord, type TicketRecord } from "./run-record.ts";
import { describeSandboxOpened, repoSandboxOpened, type ResolvedSandbox } from "../sandbox/sandbox.ts";
import { originHost } from "../setup/preflight.ts";
import { readEffectiveOrigin, repoRemote, type EffectiveOrigin } from "../workspace/repo-remote.ts";
import { readWorkflowEnv } from "../workspace/workflow-env.ts";
import { BaseNotFetchedError, type CopiedSkill, type SkippedSkill, type WorkspaceManager } from "../workspace/workspace.ts";
import { captureProblem } from "../workspace/diff.ts";
import { missingContent, missingContentTexts } from "../workspace/repo-content.ts";
import { collectAgentContext } from "../session/agent-context.ts";
import { pickWorkspaceRepos, rootState } from "./workspace-run.ts";
import { planWorkspaceRepos, type PlannedRepo } from "../workspace/workspace-paths.ts";
import { type EmitFor, type TicketRun, errorText, forgeOptions, type CommandResult, type TicketPlan, nestedNow, SHUT_DOWN, type Preparing, refusedByShutdown, type TaskPlan } from "./run-state.ts";

export interface RunPreparePorts {
  config: Pick<RunnerConfig, "machine_id" | "tracker">;
  repos: RepoMap;
  workspaceRoot: string | null;
  tools: { gh: string; glab: string; twg: string };
  sandbox: ResolvedSandbox | null;
  workspaces: Pick<WorkspaceManager, "prepare" | "prepareRun" | "remove">;
  trackerFor: (name: string | undefined, trackerOptions?: ForgeOptions) => Tracker | { error: string };
  emitFor: EmitFor;
  // The runner's runs: a prepared run leaves the first map and enters the second.
  preparing: Map<string, Preparing>;
  tickets: Map<string, TicketRun>;
  ticketRun: (record: TicketRecord) => TicketRun;
  enqueue: (run: TicketRun, op: () => Promise<void>) => Promise<void>;
  beforeRound: (run: TicketRun) => RoundGuard;
  // false when the clone is not to be trusted any more.
  afterRound: (run: TicketRun, guard: RoundGuard, what: string) => boolean;
  runSetup: (run: TicketRun, protect: string[]) => Promise<string | null>;
}

// setup and start of gates.json, which the evaluation shows. They can hold a value that looks like a credential.
function tryCommands(entries: readonly { repo?: string; gates: RepoGates | null }[]): { try_commands?: TryCommands[] } {
  const found = entries.flatMap(({ repo, gates }): TryCommands[] => {
    if (gates === null || (gates.setup.length === 0 && gates.start === undefined)) return [];
    return [{ ...(repo === undefined ? {} : { repo }), setup: gates.setup.slice(0, PUSH_LIMITS.commands).map((step) => cutCommand(step.cwd === undefined ? step.cmd : `(cd ${step.cwd} && ${step.cmd})`)), ...(gates.start === undefined ? {} : { start: cutCommand(gates.start) }) }];
  });
  return found.length === 0 ? {} : { try_commands: found };
}

export function runPreparation(ports: RunPreparePorts) {
  const { config, repos, workspaceRoot, tools, sandbox, workspaces, trackerFor, emitFor, preparing, tickets, ticketRun, enqueue, beforeRound, afterRound, runSetup } = ports;

  // What the sessions of the run are told, for workspace.prepared. A list that cannot be made never stops a run.
  function agentContextOf(
    runId: string,
    workspace: { path: string; kit_files: string[]; skills?: CopiedSkill[]; skipped_skills?: SkippedSkill[] },
    clones: { path: string; repo?: string }[],
    above?: string,
  ): { agent_context?: AgentContext } {
    const skipped = workspace.skipped_skills ?? [];
    for (const skill of skipped) {
      if (skill.source === "kit") continue;
      emitFor(runId, null, null, { type: "log", level: "warn", message: `the declared skill "${skill.name}" is not in this run${skill.repo === undefined ? "" : ` for repo "${skill.repo}"`}: ${skill.reason}` });
    }
    try {
      return { agent_context: collectAgentContext({ root: workspace.path, clones, kit_files: workspace.kit_files, skills: workspace.skills ?? [], skipped, ...(above === undefined ? {} : { above }) }) };
    } catch (err) {
      emitFor(runId, null, null, { type: "log", level: "warn", message: `the instruction files and skills of the run could not be listed: ${errorText(err)}` });
      return {};
    }
  }

  function warnUnfetched(runId: string, repo: string, workspace: { fetched: boolean; base_ref: string; fetch_error?: string }): void {
    if (workspace.fetched) return;
    emitFor(runId, null, null, {
      type: "log",
      level: "warn",
      message: `could not fetch ${workspace.base_ref} of ${repo} (${workspace.fetch_error ?? "unknown error"}); the run starts from the machine's local copy of it. How far behind origin that copy is cannot be known.`,
    });
  }

  async function warnMissingContent(runId: string, clone: { path: string; base_sha: string }, repo?: string): Promise<void> {
    try {
      for (const text of missingContentTexts(await missingContent(clone.path, clone.base_sha))) emitFor(runId, null, null, { type: "log", level: "warn", message: `${repo === undefined ? "" : `repo "${repo}": `}${text}` });
    } catch (err) {
      emitFor(runId, null, null, { type: "log", level: "warn", message: `submodules and Git LFS files of the repo could not be looked for: ${errorText(err)}` });
    }
  }

  // A base that cannot be fetched is not an error of the machine: the run waits for a person (code BASE_NOT_FETCHED).
  function prepareFailed(err: unknown, repo: string): CommandResult {
    if (!(err instanceof BaseNotFetchedError)) return { ok: false, error: `the run workspace could not be prepared: ${errorText(err)}` };
    const named = new BaseNotFetchedError(err.failures.map((failure) => ({ ...failure, repo: failure.repo ?? repo })));
    return {
      ok: false,
      code: BASE_NOT_FETCHED,
      error: `${named.message}. ${BASE_NOT_FETCHED_HINT}`,
    };
  }

  const stoppedInPrepare = (runId: string, state: Preparing): CommandResult =>
    state.stopped === SHUT_DOWN ? refusedByShutdown() : { ok: false, error: `run ${runId} was stopped while it was prepared` };

  // The delivery commits in the clone with the same check; without an identity it would fail only after the approval.
  // Each clone: a config rule per folder (includeIf gitdir) can give one repo an identity and not another.
  async function identityRefusal(clones: readonly { path: string; repo?: string }[]): Promise<CommandResult | null> {
    for (const clone of clones) {
      const problem = await gitIdentityProblem(clone.path);
      if (problem === null) continue;
      const where = clone.repo === undefined ? "" : `repo "${clone.repo}": `;
      return { ok: false, error: `${where}${problem}. The delivery of this run could not commit, so the run did not start. Set the identity on machine ${config.machine_id} and start the run again.` };
    }
    return null;
  }

  // When the branch of the run is already on origin, the open change request of that branch, if the forge has one.
  async function withChangeRequest(check: RemoteBranch, forge: Forge, project: string, branch: string, cwd: string, signal: AbortSignal): Promise<RemoteBranch> {
    if (!check.found) return check;
    try {
      const url = await forge.findOpen(project, branch, cwd, signal);
      return url === null ? check : { ...check, change_request_url: url };
    } catch (err) {
      const error = `could not look for an open ${changeRequestWords(forge.name).long} of ${branch}: ${errorText(err)}`;
      return { ...check, error: check.error === undefined ? error : `${check.error}; ${error}` };
    }
  }

  const remoteBranchFound = (repo: string, branch: string, forge: string, check: RemoteBranch): string => {
    const request = check.change_request_url === undefined ? "" : ` with the open ${changeRequestWords(forge).long} ${check.change_request_url}`;
    return `the branch ${branch} already exists on the origin of ${repo}${check.sha ? ` at ${check.sha.slice(0, 12)}` : ""}${request}`;
  };

  // The reason of a run that stopped in prepare because its branch is on origin. A person chooses how it goes on.
  function remoteBranchStop(repo: string, branch: string, forge: string, check: RemoteBranch): string {
    const state =
      check.fetched !== true
        ? "it could not be fetched, so the run cannot continue it now"
        : check.fast_forward === true
          ? "it holds no commit that the default branch does not have"
          : check.fast_forward === false
            ? check.ahead === undefined
              ? "it holds commits that the default branch does not have"
              : `it holds ${check.ahead} commit${check.ahead === 1 ? "" : "s"} that the default branch does not have`
            : "it could not be compared with the default branch";
    return `${remoteBranchFound(repo, branch, forge, check)}; ${state}. The run did not start. Continue from that branch, use another branch name, or discard the run.`;
  }

  function warnRemoteBranch(runId: string, repo: string, branch: string, base: string, forge: string, check: RemoteBranch | undefined): void {
    if (check === undefined) return;
    if (check.found) {
      const from = check.continued === true ? `the run continues that branch (it starts from ${base}), as a person chose` : `the run starts from ${base}, not from that branch`;
      emitFor(runId, null, null, {
        type: "log",
        level: "warn",
        message: `${remoteBranchFound(repo, branch, forge, check)}; ${from}, and ${remoteBranchPushText(check, forge)}`,
      });
    }
    if (check.error !== undefined) emitFor(runId, null, null, { type: "log", level: "warn", message: `repo ${repo}: ${check.error}` });
  }

  // Everything a ticket run.start can refuse before it touches the forge or the disk. A workspace run with a ticket key
  // gives the tracker the project of the first repo of REPOS: the key names the ticket, and `repo` is then the
  // workspace name.
  function planTicket(command: Extract<Command, { type: "run.start"; kind: "ticket" }>): TicketPlan | { error: string } {
    const wanted = command.ticket;
    if (wanted === undefined) return { error: "the command has no ticket" };
    if (!workspaceRoot) return { error: `machine ${config.machine_id} has no workspace root (BRT_WORKSPACE_ROOT with agent-docs/workflow.env); ticket runs need one` };
    let info;
    try {
      info = readWorkflowEnv(workspaceRoot, config.tracker);
    } catch (err) {
      return { error: `workflow.env could not be read: ${errorText(err)}` };
    }
    const forge = createForge(info.forge, tools, forgeOptions(info.forge_host, "FORGE_HOST"));
    if ("error" in forge) return forge;
    const refusal = trackerRefusal(info);
    if (refusal !== null) return { error: refusal };
    const tracker = trackerFor(info.tracker);
    if ("error" in tracker) return tracker;
    if (command.workspace === undefined && info.repos.some((repo) => repo.alias === command.repo && isLocalProject(repo.project))) return { error: localRepoRefusal(command.repo) };
    info = { ...info, repos: info.repos.filter((repo) => !isLocalProject(repo.project)) };
    const alias = command.workspace !== undefined && wanted.key !== undefined ? (info.repos[0]?.alias ?? command.repo) : command.repo;
    const entry = info.repos.find((repo) => repo.alias === alias);
    if (!entry) return { error: `repo "${alias}" is not in REPOS of ${workspaceRoot}/agent-docs/workflow.env` };
    if (!forge.project_pattern.test(entry.project)) {
      return { error: `forge project "${entry.project}" of repo "${alias}" is not ${forge.project_hint}` };
    }
    if (wanted.repo && wanted.repo !== entry.project) {
      return { error: `ticket repo ${wanted.repo} is not ${entry.project}, the project of "${alias}" in workflow.env` };
    }
    let ticket: TicketRef;
    if (wanted.key !== undefined) {
      const key = wanted.key;
      const parts = splitTicketKey(key);
      if (parts === null) return { error: `ticket key ${JSON.stringify(key)} is not like PROJ-123` };
      if (!tracker.reads_keys) {
        return { error: `ticket ${key} is named by a key, and the ${tracker.name} tracker of this worker reads only issue numbers (for Jira, set BRT_TRACKER=jira in the env file of the runner)` };
      }
      ticket = { project: entry.project, ticket_key: parts.project, number: parts.number, key };
    } else if (wanted.number !== undefined) {
      if (!/^[A-Z][A-Z0-9]*$/.test(info.ticket_key)) return { error: `TICKET_KEY "${info.ticket_key}" of workflow.env is not uppercase letters and digits` };
      ticket = { project: entry.project, ticket_key: info.ticket_key, number: wanted.number };
    } else {
      return { error: "the ticket has neither a number nor a key" };
    }
    const gates = repoGatesEntry(workspaceRoot, alias, sandbox);
    if ("error" in gates) return gates;
    const plan: TicketPlan = { project: entry.project, ticket, gates: gates.gates, forge, tracker, tracker_name: info.tracker ?? DEFAULT_TRACKER, workflow: info };
    if (info.forge_host) plan.forge_host = info.forge_host;
    return plan;
  }

  // A workspace run takes its repos from the runner's own workflow.env, never from the command. The command can only
  // narrow them to the picked aliases.
  function planWorkspace(plan: TicketPlan, picked: readonly string[] | undefined): (PlannedRepo & { gates: RepoGates | null })[] | { error: string } {
    if (!workspaceRoot) return { error: `machine ${config.machine_id} has no workspace root` };
    const entries = pickWorkspaceRepos(plan.workflow.repos, picked);
    if ("error" in entries) return entries;
    const planned = planWorkspaceRepos(entries, workspaceRoot, repos, plan.forge);
    if ("error" in planned) return planned;
    const out: (PlannedRepo & { gates: RepoGates | null })[] = [];
    for (const repo of planned) {
      const gates = repoGatesEntry(workspaceRoot, repo.alias, sandbox);
      if ("error" in gates) return gates;
      out.push({ ...repo, gates: gates.gates });
    }
    return out;
  }

  async function prepareWorkspaceTicket(
    command: Extract<Command, { type: "run.start"; kind: "ticket" }>,
    name: string,
    plan: TicketPlan,
    planned: (PlannedRepo & { gates: RepoGates | null })[],
  ): Promise<CommandResult> {
    const runId = command.run_id;
    const state = preparing.get(runId) as Preparing;
    const stopped = (): CommandResult => stoppedInPrepare(runId, state);
    const ticket = plan.ticket;
    // Each repo gets its own forge host, from its source as for a run on one repo, before anything is cloned.
    const hosts = new Map<string, string | undefined>();
    for (const repo of planned) {
      const host = plan.forge_host ?? (await originHost(repo.source)) ?? undefined;
      const hosted = createForge(plan.forge.name, tools, forgeOptions(host, plan.forge_host !== undefined ? "FORGE_HOST" : "origin"));
      if ("error" in hosted) {
        preparing.delete(runId);
        return state.stopped ? stopped() : { ok: false, error: `the forge host of repo "${repo.alias}" could not be used: ${hosted.error}` };
      }
      hosts.set(repo.alias, host);
    }
    // The tracker reads at the host of the repo whose project names the ticket.
    const ticketRepo = planned.find((repo) => repo.project === plan.project);
    const ticketSource = repos.get(plan.workflow.repos.find((repo) => repo.project === plan.project)?.alias ?? "");
    // The repo with the issue may be left out of the picked repos; its tracker is still read at its own host.
    const ticketHost = ticketRepo !== undefined ? hosts.get(ticketRepo.alias) : (plan.forge_host ?? (ticketSource === undefined ? undefined : ((await originHost(ticketSource)) ?? undefined)));
    const tracker = plan.tracker.name === plan.forge.name ? trackerFor(plan.tracker_name, forgeOptions(ticketHost, plan.forge_host !== undefined ? "FORGE_HOST" : "origin")) : plan.tracker;
    if ("error" in tracker) {
      preparing.delete(runId);
      return state.stopped ? stopped() : { ok: false, error: `the forge host could not be used: ${tracker.error}` };
    }
    let issue;
    try {
      issue = await tracker.read(ticket, state.abort.signal);
    } catch (err) {
      preparing.delete(runId);
      return state.stopped ? stopped() : { ok: false, error: `ticket ${tracker.label(ticket)} could not be read: ${errorText(err)}` };
    }
    if (state.stopped) {
      preparing.delete(runId);
      return stopped();
    }
    const fetched: Event = {
      type: "ticket.fetched",
      repo: plan.project,
      number: ticket.number,
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
      ticket_key: ticket.ticket_key,
    };
    if (issue.url) fetched.url = issue.url;
    if (ticket.key !== undefined) fetched.key = ticket.key;
    emitFor(runId, null, null, fetched);
    const changeType = command.change_type ?? ticketChangeType(issue.labels);
    const branch = `${branchPrefix(changeType)}/${ticket.ticket_key}-${ticket.number}`;
    let workspace;
    try {
      workspace = await workspaces.prepareRun(runId, planned, { branch, require_fetched_base: command.allow_unfetched_base !== true, signal: state.abort.signal });
      for (const [index, clone] of workspace.repos.entries()) {
        const spec = planned[index];
        const forge = spec === undefined ? undefined : createForge(plan.forge.name, tools, forgeOptions(hosts.get(spec.alias), plan.forge_host !== undefined ? "FORGE_HOST" : "origin"));
        if (clone.remote_branch !== undefined && spec !== undefined && forge !== undefined && !("error" in forge)) clone.remote_branch = await withChangeRequest(clone.remote_branch, forge, spec.project, branch, clone.path, state.abort.signal);
      }
    } catch (err) {
      preparing.delete(runId);
      return state.stopped ? stopped() : prepareFailed(err, command.repo);
    }
    if (state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return stopped();
    }
    const noIdentity = await identityRefusal(workspace.repos.map((clone) => ({ path: clone.path, repo: clone.alias })));
    if (noIdentity !== null || state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, state.stopped ? "the run was stopped while its workspace was prepared" : "the runner's user has no git identity");
      return noIdentity === null || state.stopped ? stopped() : noIdentity;
    }
    // Where origin of each clone fetches from and pushes to, as git resolves it now; the delivery checks it again.
    const origins = await Promise.all(workspace.repos.map((clone) => readEffectiveOrigin(clone.path)));
    if (state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return stopped();
    }
    const repoRecords: RepoRecord[] = [];
    const preparedRepos: PreparedRepo[] = [];
    for (const [index, clone] of workspace.repos.entries()) {
      const spec = planned[index] as PlannedRepo & { gates: RepoGates | null };
      warnUnfetched(runId, spec.alias, clone);
      warnRemoteBranch(runId, spec.alias, branch, clone.base_ref, plan.forge.name, clone.remote_branch);
      const forgeHost = hosts.get(spec.alias);
      const record: RepoRecord = {
        repo: spec.alias,
        project: spec.project,
        path: clone.path,
        rel: clone.rel,
        base_ref: clone.base_ref,
        base_branch: clone.base_ref.replace(/^origin\//, ""),
        base_sha: clone.base_sha,
        gates: spec.gates,
        git_guard: snapshot(clone.path, GIT_GUARDED),
        settings_guard: snapshot(clone.path, SETTINGS_GUARDED),
        instructions_guard: snapshot(clone.path, instructionPaths(command.agent)),
      };
      if (forgeHost) record.forge_host = forgeHost;
      if (!clone.fetched) record.unfetched = true;
      const reported = repoRemote(spec.alias, plan.workflow, origins[index] as EffectiveOrigin);
      if (reported?.origin !== undefined) record.origin = reported.origin;
      repoRecords.push(record);
      const prepared: PreparedRepo = { repo: spec.alias, project: spec.project, path: clone.path, base_ref: clone.base_ref, base_sha: clone.base_sha, fetched: clone.fetched };
      if (clone.fetch_error !== undefined) prepared.fetch_error = clone.fetch_error;
      if (forgeHost) prepared.forge_host = forgeHost;
      if (clone.remote_branch !== undefined) prepared.remote_branch = clone.remote_branch;
      if (reported !== undefined) prepared.repo_remote = { ...reported, forge: plan.forge.name, project: spec.project };
      const opened = sandbox?.gates ? repoSandboxOpened(spec.gates?.sandbox, sandbox.gate_network) : undefined;
      if (opened !== undefined) prepared.sandbox_opened = opened;
      preparedRepos.push(prepared);
    }
    emitFor(runId, null, null, {
      type: "workspace.prepared",
      path: workspace.path,
      repo: name,
      base_ref: "",
      base_sha: "",
      fetched: workspace.repos.every((clone) => clone.fetched),
      branch,
      forge: plan.forge.name,
      workspace: name,
      repos: preparedRepos,
      ...agentContextOf(runId, workspace, workspace.repos.map((clone) => ({ path: clone.path, repo: clone.alias }))),
      ...tryCommands(preparedRepos.map((prepared, i) => ({ repo: prepared.repo, gates: (planned[i] as { gates: RepoGates | null }).gates }))),
    });
    for (const prepared of preparedRepos) {
      if (prepared.sandbox_opened === undefined) continue;
      emitFor(runId, null, null, { type: "log", level: "warn", message: `gates.json changes the gate sandbox for repo "${prepared.repo}": ${describeSandboxOpened(prepared.sandbox_opened)}` });
    }
    for (const repo of repoRecords) await warnMissingContent(runId, repo, repo.repo);
    if (state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return stopped();
    }
    const record: TicketRecord = {
      run_id: runId,
      repo: command.repo,
      project: plan.project,
      forge: plan.forge.name,
      tracker: plan.tracker_name,
      ticket_key: ticket.ticket_key,
      number: ticket.number,
      change_type: changeType,
      branch,
      base_branch: "",
      base_sha: "",
      path: workspace.path,
      run_dir: workspace.run_dir,
      protected: workspace.kit_files,
      gates: null,
      rounds_done: [],
      delivery: {},
      workspace: name,
      repos: repoRecords,
      root_guard: rootState(workspace.path, repoRecords.map((repo) => repo.rel)),
    };
    if (command.model) record.model = command.model;
    if (ticket.key !== undefined) record.key = ticket.key;
    record.git_guard = snapshot(record.path, GIT_GUARDED);
    record.settings_guard = snapshot(record.path, SETTINGS_GUARDED);
    record.claude_nested = nestedNow(record);
    saveRecord(record);
    const run = ticketRun(record);
    run.abort = state.abort;
    tickets.set(runId, run);
    preparing.delete(runId);
    return state.stopped ? stopped() : { ok: true };
  }

  // Everything a run.start with a typed task can refuse before it touches the disk. No forge and no tracker is made.
  function planTask(command: Extract<Command, { type: "run.start"; kind: "ticket" }>): TaskPlan | { error: string } {
    if (command.ticket !== undefined || command.workspace !== undefined || command.branch !== undefined || command.from_remote_branch === true) {
      return { error: "a typed task has no ticket, runs on one repo and takes no branch of origin" };
    }
    if (!workspaceRoot) return { error: `machine ${config.machine_id} has no workspace root (BRT_WORKSPACE_ROOT with agent-docs/workflow.env); ticket runs need one` };
    let info;
    try {
      info = readWorkflowEnv(workspaceRoot);
    } catch (err) {
      return { error: `workflow.env could not be read: ${errorText(err)}` };
    }
    const entry = info.repos.find((repo) => repo.alias === command.repo);
    if (!entry) return { error: `repo "${command.repo}" is not in REPOS of ${workspaceRoot}/agent-docs/workflow.env` };
    const gates = repoGatesEntry(workspaceRoot, command.repo, sandbox);
    if ("error" in gates) return gates;
    return { project: entry.project, gates: gates.gates, workflow: info };
  }

  async function prepareTask(command: Extract<Command, { type: "run.start"; kind: "ticket" }>, source: string, plan: TaskPlan, task: TypedTask): Promise<CommandResult> {
    const runId = command.run_id;
    const state = preparing.get(runId) as Preparing;
    const stopped = (): CommandResult => stoppedInPrepare(runId, state);
    const changeType = command.change_type ?? "feat";
    const branch = taskBranch(branchPrefix(changeType), task.title, runId);
    let workspace;
    try {
      workspace = await workspaces.prepare(runId, source, { branch, local: true, alias: command.repo, signal: state.abort.signal });
    } catch (err) {
      preparing.delete(runId);
      return state.stopped ? stopped() : prepareFailed(err, command.repo);
    }
    if (state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return stopped();
    }
    const noIdentity = await identityRefusal([{ path: workspace.path }]);
    if (noIdentity !== null) {
      preparing.delete(runId);
      workspaces.remove(runId, "the runner's user has no git identity");
      return state.stopped ? stopped() : noIdentity;
    }
    const origin = await readEffectiveOrigin(workspace.path);
    if (state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return stopped();
    }
    emitFor(runId, null, null, { type: "log", level: "info", message: `typed task: nothing is fetched and nothing will be pushed; the run starts from the worker's copy of ${workspace.base_ref} at ${workspace.base_sha.slice(0, 12)}` });
    const prepared: Extract<Event, { type: "workspace.prepared" }> = {
      type: "workspace.prepared",
      path: workspace.path,
      repo: workspace.repo,
      base_ref: workspace.base_ref,
      base_sha: workspace.base_sha,
      fetched: false,
      branch,
      ...(workspace.base_date !== undefined ? { base_date: workspace.base_date } : {}),
    };
    if ("problem" in origin && origin.problem === "no_origin") prepared.local_source = realpathSync(source);
    const opened = sandbox?.gates ? repoSandboxOpened(plan.gates?.sandbox, sandbox.gate_network) : undefined;
    if (opened !== undefined) prepared.sandbox_opened = opened;
    Object.assign(prepared, agentContextOf(runId, workspace, [{ path: workspace.path }], workspace.run_dir), tryCommands([{ gates: plan.gates }]));
    emitFor(runId, null, null, prepared);
    if (opened !== undefined) emitFor(runId, null, null, { type: "log", level: "warn", message: `gates.json changes the gate sandbox for repo "${command.repo}": ${describeSandboxOpened(opened)}` });
    const record: TicketRecord = {
      run_id: runId,
      typed: true,
      repo: command.repo,
      project: plan.project,
      ticket_key: "TASK",
      number: 0,
      change_type: changeType,
      branch,
      base_branch: workspace.default_branch,
      base_sha: workspace.base_sha,
      path: workspace.path,
      run_dir: workspace.run_dir,
      protected: workspace.kit_files.filter((file) => file.startsWith(`${workspace.path}/`)),
      gates: plan.gates,
      rounds_done: [],
      delivery: {},
    };
    if (command.agent !== undefined && command.agent !== DEFAULT_AGENT) record.agent = command.agent;
    if (command.model) record.model = command.model;
    return startRecord(record, state);
  }

  // The end of the prepare stage of a run on one repo: the record with its guards, then the setup.
  async function startRecord(record: TicketRecord, state: Preparing): Promise<CommandResult> {
    const runId = record.run_id;
    record.git_guard = snapshot(record.path, GIT_GUARDED);
    record.settings_guard = snapshot(record.path, SETTINGS_GUARDED);
    record.instructions_guard = snapshot(record.path, instructionPaths(record.agent));
    record.claude_nested = nestedNow(record);
    record.claude_top = topClaudeHash(record.path);
    saveRecord(record);
    await warnMissingContent(runId, record);
    const run = ticketRun(record);
    run.abort = state.abort;
    tickets.set(runId, run);
    const setup: { failure: string | null } = { failure: "the setup did not run" };
    await enqueue(run, async () => {
      const guard = beforeRound(run);
      setup.failure = await runSetup(run, guard.protect);
      if (!afterRound(run, guard, "the setup")) setup.failure ??= run.record.tampered ?? "the setup changed protected files of the clone";
      if (setup.failure !== null) return;
      // Here and not after the first agent session, which costs money.
      const problem = await captureProblem(record.path, record.base_sha);
      if (problem !== null) setup.failure = `after the setup the change of this run could not be recorded, so no agent was started: ${problem}. Change the setup in agent-docs/gates.json`;
    });
    preparing.delete(runId);
    if (state.stopped === SHUT_DOWN) {
      // The same run.start comes again after the restart and prepares the run from the beginning.
      tickets.delete(runId);
      workspaces.remove(runId, "the runner shut down while the run was prepared");
    }
    if (state.stopped) return stoppedInPrepare(runId, state);
    return setup.failure === null ? { ok: true } : { ok: false, error: setup.failure };
  }

  async function prepareTicket(command: Extract<Command, { type: "run.start"; kind: "ticket" }>, source: string, plan: TicketPlan): Promise<CommandResult> {
    const runId = command.run_id;
    const state = preparing.get(runId) as Preparing;
    const stopped = (): CommandResult => stoppedInPrepare(runId, state);
    const ticket = plan.ticket;
    // The origin of the clone is the source's URL without its login, so its host is known before the clone.
    const forgeHost = plan.forge_host ?? (await originHost(source)) ?? undefined;
    const hostOptions = forgeOptions(forgeHost, plan.forge_host !== undefined ? "FORGE_HOST" : "origin");
    const hosted = createForge(plan.forge.name, tools, hostOptions);
    // GitHub issues of a GitHub forge are on the forge's host; another tracker keeps its own.
    const tracker = plan.tracker.name === plan.forge.name ? trackerFor(plan.tracker_name, hostOptions) : plan.tracker;
    const refused = "error" in hosted ? hosted.error : "error" in tracker ? tracker.error : null;
    if (refused !== null || "error" in tracker) {
      preparing.delete(runId);
      return state.stopped ? stopped() : { ok: false, error: `the forge host could not be used: ${refused}` };
    }
    let issue;
    try {
      issue = await tracker.read(ticket, state.abort.signal);
    } catch (err) {
      preparing.delete(runId);
      return state.stopped ? stopped() : { ok: false, error: `ticket ${tracker.label(ticket)} could not be read: ${errorText(err)}` };
    }
    if (state.stopped) {
      preparing.delete(runId);
      return stopped();
    }
    const fetched: Event = {
      type: "ticket.fetched",
      repo: plan.project,
      number: ticket.number,
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
      ticket_key: ticket.ticket_key,
    };
    if (issue.url) fetched.url = issue.url;
    if (ticket.key !== undefined) fetched.key = ticket.key;
    emitFor(runId, null, null, fetched);
    const changeType = command.change_type ?? ticketChangeType(issue.labels);
    const branch = command.branch ?? `${branchPrefix(changeType)}/${ticket.ticket_key}-${ticket.number}`;
    let workspace;
    try {
      workspace = await workspaces.prepare(runId, source, { branch, require_fetched_base: command.allow_unfetched_base !== true, alias: command.repo, from_remote_branch: command.from_remote_branch === true, signal: state.abort.signal });
      if (workspace.remote_branch !== undefined && !("error" in hosted)) workspace.remote_branch = await withChangeRequest(workspace.remote_branch, hosted, plan.project, branch, workspace.path, state.abort.signal);
    } catch (err) {
      preparing.delete(runId);
      return state.stopped ? stopped() : prepareFailed(err, command.repo);
    }
    if (state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return stopped();
    }
    const remote = workspace.remote_branch;
    if (remote?.found === true && remote.continued !== true && (command.ask_remote_branch === true || command.from_remote_branch === true)) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run branch is already on origin");
      return { ok: false, code: REMOTE_BRANCH_FOUND, error: remoteBranchStop(command.repo, branch, plan.forge.name, remote) };
    }
    const noIdentity = await identityRefusal([{ path: workspace.path }]);
    if (noIdentity !== null) {
      preparing.delete(runId);
      workspaces.remove(runId, "the runner's user has no git identity");
      return state.stopped ? stopped() : noIdentity;
    }
    warnUnfetched(runId, command.repo, workspace);
    warnRemoteBranch(runId, command.repo, branch, workspace.base_ref, plan.forge.name, workspace.remote_branch);
    if (command.from_remote_branch === true && remote?.found !== true) {
      emitFor(runId, null, null, { type: "log", level: "warn", message: `the branch ${branch} is no longer on the origin of ${command.repo}; the run starts from ${workspace.base_ref}` });
    }
    const prepared: Extract<Event, { type: "workspace.prepared" }> = {
      type: "workspace.prepared",
      path: workspace.path,
      repo: workspace.repo,
      base_ref: workspace.base_ref,
      base_sha: workspace.base_sha,
      fetched: workspace.fetched,
      branch,
      forge: plan.forge.name,
    };
    if (workspace.fetch_error !== undefined) prepared.fetch_error = workspace.fetch_error;
    if (workspace.remote_branch !== undefined) prepared.remote_branch = workspace.remote_branch;
    // Where origin of the clone fetches from and pushes to, as git resolves it now; the delivery checks it again.
    const origin = await readEffectiveOrigin(workspace.path);
    if (state.stopped) {
      preparing.delete(runId);
      workspaces.remove(runId, "the run was stopped while its workspace was prepared");
      return stopped();
    }
    const reported = repoRemote(command.repo, plan.workflow, origin);
    if (reported !== undefined) prepared.repo_remote = { ...reported, forge: plan.forge.name, project: plan.project };
    // Without the gate sandbox nothing confines the gates, so the settings change nothing.
    const opened = sandbox?.gates ? repoSandboxOpened(plan.gates?.sandbox, sandbox.gate_network) : undefined;
    if (opened !== undefined) prepared.sandbox_opened = opened;
    Object.assign(prepared, agentContextOf(runId, workspace, [{ path: workspace.path }], workspace.run_dir), tryCommands([{ gates: plan.gates }]));
    emitFor(runId, null, null, prepared);
    if (opened !== undefined) emitFor(runId, null, null, { type: "log", level: "warn", message: `gates.json changes the gate sandbox for repo "${command.repo}": ${describeSandboxOpened(opened)}` });
    const record: TicketRecord = {
      run_id: runId,
      repo: command.repo,
      project: plan.project,
      forge: plan.forge.name,
      tracker: plan.tracker_name,
      ticket_key: ticket.ticket_key,
      number: ticket.number,
      change_type: changeType,
      branch,
      base_branch: workspace.default_branch,
      base_sha: workspace.base_sha,
      path: workspace.path,
      run_dir: workspace.run_dir,
      protected: workspace.kit_files.filter((file) => file.startsWith(`${workspace.path}/`)),
      gates: plan.gates,
      rounds_done: [],
      delivery: {},
    };
    if (forgeHost) record.forge_host = forgeHost;
    if (!workspace.fetched) record.unfetched = true;
    if (workspace.remote_branch?.continued === true) record.continued = true;
    if ("origin" in origin) record.origin = origin.origin;
    if (command.model) record.model = command.model;
    if (ticket.key !== undefined) record.key = ticket.key;
    return startRecord(record, state);
  }

  return { warnUnfetched, agentContextOf, planTicket, planWorkspace, prepareWorkspaceTicket, prepareTicket, planTask, prepareTask };
}
