import { PLAN_STEP, PLAN_WORKSPACE, type Machine } from "@brt/protocol";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { Label } from "../../components/ui/label.tsx";
import { neverConnected } from "../../fleet/queue.ts";

// Why a ticket run of this shape cannot have a plan step, or null when it can.
export const planUnavailable = ({ verifyOnly }: { verifyOnly: boolean }): string | null => (verifyOnly ? "A verify-only run changes nothing, so it has no plan to approve." : null);

// A fact about the text of the ticket, never advice. null with a worker that does not report it.
export function ticketFact({ body_chars: chars, body_list: list }: { body_chars?: number | undefined; body_list?: boolean | undefined }): string | null {
  const facts = [
    ...(chars === undefined ? [] : [`${chars.toLocaleString("en-US")} character${chars === 1 ? "" : "s"}`]),
    ...(list === undefined ? [] : [list ? "a list" : "no list"]),
  ];
  return facts.length === 0 ? null : `This ticket has ${facts.join(" and ")}.`;
}

export function PlanOption({
  checked,
  onChange,
  fromPreset,
  presetAsks,
  ticket,
  unavailable,
  machines,
  workspace,
  disabled,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  // The preset ticked the box and the person has not touched it.
  fromPreset: boolean;
  presetAsks: boolean;
  ticket: { body_chars?: number | undefined; body_list?: boolean | undefined } | undefined;
  unavailable: string | null;
  machines: readonly Machine[];
  workspace: boolean;
  disabled: boolean;
}) {
  if (unavailable !== null)
    return (
      <p className="mt-5 text-body text-muted">
        {unavailable}
        {presetAsks && " The plan step of the preset is left out."}
      </p>
    );
  const fact = ticket === undefined ? null : ticketFact(ticket);
  const known = machines.filter((m) => !neverConnected(m));
  const older = known.length > 0 && !known.some((m) => m.capabilities.includes(workspace ? PLAN_WORKSPACE : PLAN_STEP));
  return (
    <Label className="mt-5 items-start gap-2.5 text-body font-normal text-fg">
      <Checkbox className="mt-0.5" checked={checked} onCheckedChange={(on) => onChange(on === true)} disabled={disabled} aria-describedby="plan-hint" />
      <span className="leading-snug">
        <span className="font-medium">Approve a plan first</span>
        <span id="plan-hint" className="mt-1 block text-body text-muted">
          The agent reads the ticket and the code and writes a short plan. It writes no code before you approve the plan. Leave this off when the ticket already says what to do.
          {fromPreset && " The preset ticked this box."}
        </span>
        {fact !== null && (
          <span className="mt-1.5 block text-body text-fg" data-testid="plan-ticket-fact">
            {fact}
          </span>
        )}
        {older && (
          <span className="mt-1.5 block text-body text-fg" data-testid="plan-older-worker">
            No worker for this repo can run a plan step yet. Update the worker; until then a run with this box waits in the queue.
          </span>
        )}
      </span>
    </Label>
  );
}
