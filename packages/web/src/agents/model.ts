import { AGENT_NAMES, AGENT_TITLES, agentForRun, agentProblem, agentRefusal, DEFAULT_AGENT, type AgentName, type AgentRun, type Machine } from "@brt/protocol";
import { cutText } from "../auto-delivery/text.ts";
import { machineName } from "../fleet/queue.ts";

const NAMED_MACHINES = 3;

// Why no enabled machine can start this agent now, or null.
export function notReadyText(agent: AgentName, machines: readonly Machine[]): string | null {
  const enabled = machines.filter((m) => m.enabled);
  if (enabled.some((m) => agentProblem(agent, m) === null) || agent === DEFAULT_AGENT) return null;
  const listed = enabled.filter((m) => m.agents?.some((one) => one.name === agent));
  if (listed.length === 0) return `No machine has ${AGENT_TITLES[agent]}.`;
  const why = listed.slice(0, NAMED_MACHINES).map((m) => `${cutText(machineName(m), 60).shown}: ${cutText(agentProblem(agent, m) ?? "", 160).shown.replace(/\.$/, "")}`);
  const rest = listed.length - why.length;
  return `${AGENT_TITLES[agent]} is not ready on any machine. ${why.join("; ")}${rest > 0 ? `; and ${rest} more` : ""}.`;
}

export interface AgentChoice {
  // false: Claude is the only agent there is, so the form has no field for it.
  shown: boolean;
  // The agent the run would get, and the one it would get without a choice.
  agent: AgentName;
  fallback: AgentName;
  // The chosen agent cannot do this run: the form waits for another choice.
  refused: string | null;
  // The default agent of the settings cannot do this run, so Claude does it.
  passed: string | null;
  // The run would wait, because no machine can start its agent.
  waits: string | null;
  options: { name: AgentName; off: string | null }[];
}

export function agentChoice({ machines, preferred, chosen, run }: { machines: readonly Machine[]; preferred: AgentName | undefined; chosen: AgentName | null; run: AgentRun }): AgentChoice {
  const agent = agentForRun(chosen ?? undefined, preferred, run);
  // An agent that nobody installed would only be one more line that cannot be chosen.
  const names = AGENT_NAMES.filter((name) => [DEFAULT_AGENT, preferred, chosen].includes(name) || machines.some((m) => m.agents?.some((one) => one.name === name)));
  return {
    shown: names.some((name) => name !== DEFAULT_AGENT),
    agent,
    fallback: agentForRun(undefined, preferred, run),
    refused: chosen === null ? null : agentRefusal(chosen, run),
    passed: chosen !== null || preferred === undefined ? null : agentRefusal(preferred, run),
    waits: notReadyText(agent, machines),
    options: names.map((name) => ({ name, off: agentRefusal(name, run) ?? notReadyText(name, machines) })),
  };
}
