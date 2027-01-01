import { AGENT_TITLES, DEFAULT_AGENT, EXPERIMENTAL_AGENTS, type AgentName } from "@brt/protocol";
import { cutText } from "../auto-delivery/text.ts";

// The title of the agent of a run or session that does not use Claude, else null: pages name only the other agents.
export const otherAgent = (of: { agent?: AgentName | undefined }): string | null => ((of.agent ?? DEFAULT_AGENT) === DEFAULT_AGENT ? null : agentTitle(of.agent ?? DEFAULT_AGENT));

// What reports the turns, the tokens and the cost of a run.
export const agentProgram = (of: { agent?: AgentName | undefined }): string => otherAgent(of) ?? "Claude Code";

export const agentOption = (agent: AgentName): string => `${agentTitle(agent)}${EXPERIMENTAL_AGENTS.includes(agent) ? " (experimental)" : ""}`;

// A newer runner or a newer server can name an agent that this page does not know.
export const agentTitle = (name: string): string => (Object.hasOwn(AGENT_TITLES, name) ? AGENT_TITLES[name as AgentName] : cutText(name, 40).shown);
