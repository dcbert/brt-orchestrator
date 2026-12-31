import { createForge, type Forge, type ForgeOptions } from "../forge/adapters.ts";
import type { RepoMap } from "../workspace/repos.ts";
import type { RepoRecord, TicketRecord } from "./run-record.ts";
import { originHost } from "../setup/preflight.ts";
import { readWorkflowEnv } from "../workspace/workflow-env.ts";
import type { Log } from "../workspace/workspace.ts";
import { forgeOptions } from "./run-state.ts";

export interface RunForgePorts {
  workspaceRoot: string | null;
  repos: RepoMap;
  tools: NonNullable<Parameters<typeof createForge>[1]>;
  log: Log;
}

export type RunForges = ReturnType<typeof runForges>;

export function runForges(ports: RunForgePorts) {
  const { workspaceRoot, repos, tools, log } = ports;

  // The forge of one repo of a workspace run: the forge kind of the run at the host recorded for that repo.
  function repoForge(record: TicketRecord, repo: RepoRecord): Promise<Forge | { error: string }> {
    const one: TicketRecord = { ...record, project: repo.project };
    if (repo.forge_host === undefined) delete one.forge_host;
    else one.forge_host = repo.forge_host;
    return runForge(one);
  }

  const refusedHostWarned = new Set<string>();

  // The forge a run was prepared with (GitHub for a record that names none), at its recorded host. A recorded host
  // that the forge refuses now (an ssh alias from before that check) and a record without one use the host of
  // workflow.env instead.
  async function runForge(record: TicketRecord): Promise<Forge | { error: string }> {
    if ("error" in createForge(record.forge, tools)) return { error: `the forge "${record.forge}" of run ${record.run_id} is not supported on this runner` };
    if (record.forge_host !== undefined) {
      const forge = createForge(record.forge, tools, forgeOptions(record.forge_host, "origin"));
      if (!("error" in forge)) return forge;
      if (!refusedHostWarned.has(record.run_id)) {
        refusedHostWarned.add(record.run_id);
        log("warn", `run ${record.run_id}: its recorded forge host "${record.forge_host}" is not used (${forge.error}); it uses the host of workflow.env instead`, record.run_id);
      }
    }
    const forge = createForge(record.forge, tools, await workflowHost(record.project));
    return "error" in forge ? { error: `run ${record.run_id}: ${forge.error}` } : forge;
  }

  // FORGE_HOST of workflow.env, else the host of the origin of the repo that has `project`.
  async function workflowHost(project: string): Promise<ForgeOptions> {
    const info = workflowInfo();
    if (!info) return {};
    if (info.forge_host !== undefined) return forgeOptions(info.forge_host, "FORGE_HOST");
    const source = repos.get(info.repos.find((repo) => repo.project === project)?.alias ?? "");
    return forgeOptions(source ? ((await originHost(source)) ?? undefined) : undefined, "origin");
  }

  function workflowInfo(): ReturnType<typeof readWorkflowEnv> | null {
    try {
      return workspaceRoot ? readWorkflowEnv(workspaceRoot) : null;
    } catch {
      return null;
    }
  }

  // FORGE of workflow.env now, at workflowHost; GitHub when there is none or workflow.env cannot be read.
  async function workflowForge(project: string): Promise<Forge | { error: string }> {
    const info = workflowInfo();
    if (!info) return createForge(undefined, tools);
    return createForge(info.forge, tools, await workflowHost(project));
  }

  return { runForge, workflowInfo, workflowForge, repoForge };
}
