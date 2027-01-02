import { AGENT_TITLES, DEFAULT_AGENT, EXPERIMENTAL_AGENTS, type AgentName } from "@brt/protocol";
import type { AgentChoice } from "../../agents/model.ts";
import { agentOption } from "../../agents/title.ts";
import { Button } from "../../components/ui/button.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint } from "../shared/Notice.tsx";

const ended = (text: string): string => (text.endsWith(".") ? text : `${text}.`);

// Which coding agent does the run. onTypeTask: switches the form to a typed task, absent when it cannot have one.
export function AgentField({ choice, chosen, onChange, onTypeTask, disabled }: { choice: AgentChoice; chosen: AgentName | null; onChange: (agent: AgentName | null) => void; onTypeTask: (() => void) | undefined; disabled: boolean }) {
  const { agent, refused, passed, waits } = choice;
  const other = refused === null && agent !== DEFAULT_AGENT;
  const off = choice.options.flatMap((o) => (o.off === null || o.off === refused || o.off === passed || (other && o.name === agent) ? [] : [o.off]));
  // The button stands once, after the last agent that it is for.
  const lastTyped = off.findLast((reason) => !reason.endsWith("."));
  const typed = onTypeTask !== undefined && (
    <Button type="button" variant="link" className="h-auto p-0 align-baseline text-body" onClick={onTypeTask} disabled={disabled}>
      Type the task
    </Button>
  );
  return (
    <div className="mt-4" data-testid="agent-field">
      <Label htmlFor="new-run-agent" className="mb-2 text-body text-muted">
        Agent
      </Label>
      <NativeSelect
        id="new-run-agent"
        wrapperClassName="w-full"
        value={chosen ?? ""}
        onChange={(e) => onChange(e.target.value === "" ? null : (e.target.value as AgentName))}
        disabled={disabled}
        aria-invalid={refused !== null}
        aria-describedby="agent-hint"
      >
        <NativeSelectOption value="">Default ({AGENT_TITLES[choice.fallback]})</NativeSelectOption>
        {choice.options.map((o) => (
          <NativeSelectOption key={o.name} value={o.name} disabled={o.off !== null}>
            {agentOption(o.name)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <div id="agent-hint">
        {refused !== null && (
          <FieldHint error>
            {ended(refused)} {typed ? <>{typed} or pick another agent.</> : "Pick another agent."}
          </FieldHint>
        )}
        {passed !== null && (
          <FieldHint className="text-fg">
            This run uses {AGENT_TITLES[agent]}: {ended(passed)} {typed}
          </FieldHint>
        )}
        {EXPERIMENTAL_AGENTS.includes(agent) && <FieldHint>{AGENT_TITLES[agent]} is experimental.</FieldHint>}
        {other && waits !== null && <MarkedLine className="mt-1.5">{waits}</MarkedLine>}
        {off.map((reason) => (
          <FieldHint key={reason}>
            {ended(reason)} {reason === lastTyped ? typed : null}
          </FieldHint>
        ))}
      </div>
    </div>
  );
}
