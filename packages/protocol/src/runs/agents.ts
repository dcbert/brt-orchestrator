import { z } from "zod";
import type { RunKind, RunMode } from "../models.ts";

// The coding agents a run can use. A new one is added here, in the profiles of the runner and in the runner image.

export const AGENT_NAMES = ["claude", "grok", "opencode"] as const;
export const AgentName = z.enum(AGENT_NAMES);
export type AgentName = z.infer<typeof AgentName>;

// The agent of a run that names none, and of every run stored before the field existed.
export const DEFAULT_AGENT: AgentName = "claude";

export const AGENT_TITLES: Readonly<Record<AgentName, string>> = { claude: "Claude", grok: "Grok Build", opencode: "opencode" };
export const EXPERIMENTAL_AGENTS: readonly AgentName[] = ["grok", "opencode"];

// An agent of a worker, as its runner says it in the hello. The name is free text: a newer runner can have an agent that
// this server does not know, and its hello must still be read.
export const MachineAgent = z.object({
  name: z.string().min(1).max(40),
  version: z.string().max(100).optional(),
  // false: it is installed but cannot start a run now, and `problem` says why.
  ready: z.boolean(),
  problem: z.string().max(500).optional(),
});
export type MachineAgent = z.infer<typeof MachineAgent>;
export const MAX_MACHINE_AGENTS = 20;

// What agentRefusal reads of a run or of a request for one.
export type AgentRun = { kind?: RunKind | undefined; typed?: boolean | undefined; mode?: RunMode | undefined };

// Why this agent cannot do this run, or null. Only Claude does everything.
export function agentRefusal(agent: AgentName, run: AgentRun): string | null {
  if (agent === "claude") return null;
  return run.kind === "ticket" && run.typed === true ? null : `${AGENT_TITLES[agent]} can only do typed tasks for now`;
}

// The agent of a new run: the one the person chose, else the default of the settings when it can do the run, else Claude.
export const agentForRun = (chosen: AgentName | undefined, preferred: AgentName | undefined, run: AgentRun): AgentName =>
  chosen ?? (preferred !== undefined && agentRefusal(preferred, run) === null ? preferred : DEFAULT_AGENT);

// A machine that lists no agents has an older runner, which has Claude only.
export function agentProblem(agent: AgentName, machine: { agents?: readonly MachineAgent[] | undefined }): string | null {
  if (agent === "claude") return null;
  const found = machine.agents?.find((one) => one.name === agent);
  if (found === undefined) return `it has no ${AGENT_TITLES[agent]}`;
  return found.ready ? null : (found.problem ?? `its ${AGENT_TITLES[agent]} is not ready`);
}
