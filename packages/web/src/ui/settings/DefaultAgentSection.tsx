import { AGENT_NAMES, AGENT_TITLES, agentRefusal, DEFAULT_AGENT, EXPERIMENTAL_AGENTS, type AgentName, type Machine } from "@brt/protocol";
import { notReadyText } from "../../agents/model.ts";
import { agentOption } from "../../agents/title.ts";
import { Section } from "../../components/app/section.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";

export function DefaultAgentSection({ value, machines, disabled, onChange }: { value: AgentName | undefined; machines: readonly Machine[]; disabled: boolean; onChange: (agent: AgentName) => void }) {
  const agent = value ?? DEFAULT_AGENT;
  const refusal = agentRefusal(agent, { kind: "ticket" });
  const waits = disabled ? null : notReadyText(agent, machines);
  return (
    <Section title="Default agent" description="The coding agent of a run that names none. A person can choose another one for each run.">
      <div className="space-y-3">
        <div>
          <Label htmlFor="default-agent" className="mb-2 text-body text-muted">
            Agent
          </Label>
          <NativeSelect id="default-agent" value={agent} disabled={disabled} aria-describedby="default-agent-help" onChange={(e) => onChange(e.target.value as AgentName)}>
            {AGENT_NAMES.map((name) => (
              <NativeSelectOption key={name} value={name}>
                {agentOption(name)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {waits !== null && <MarkedLine testId="default-agent-waits">{waits} A run that follows the default waits in the queue until one is ready.</MarkedLine>}
        <p id="default-agent-help" className="text-body text-muted">
          {refusal === null
            ? "Every run without a choice of its own follows it, also a run from a schedule, the API or MCP."
            : `Typed tasks without a choice of their own follow it, also from the API. ${refusal}: every other run uses ${AGENT_TITLES[DEFAULT_AGENT]}, also a run from a schedule.`}
          {EXPERIMENTAL_AGENTS.includes(agent) && ` ${AGENT_TITLES[agent]} is experimental, and a cost limit is checked only after each of its turns.`}
        </p>
      </div>
    </Section>
  );
}
