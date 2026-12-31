import type { Machine, NewRunFacts, Run, RunDigest } from "@brt/protocol";
import { machineNames, machinesFor, predictPlacement, type FleetView, type Placement, type PlacementRequest } from "../fleet/queue.ts";
import { confines } from "../fleet/sandbox.ts";
import { cutText } from "../auto-delivery/text.ts";

export interface NewRunForm {
  request: PlacementRequest;
  placement: Placement | null;
  has_cost_limit: boolean;
  review: boolean;
  cost_limit: number | null;
  uses_gates: boolean;
  ticket_without_instructions: string | null;
  digests: readonly RunDigest[];
  ticket_digests: readonly RunDigest[];
  cost_digests: readonly RunDigest[];
  // Machines that are no good choice for this run for another reason, such as a failed preflight.
  avoid: (m: Machine) => boolean;
}

// What the advisor rules of the New run page read, from what the page knows.
export function newRunFacts({ request, placement, avoid, ...form }: NewRunForm, machines: readonly Machine[], runs: readonly Run[], view: FleetView, now: number): NewRunFacts {
  const names = machineNames(machines);
  const named = (m: Machine) => ({ id: m.id, name: cutText(names.get(m.id) ?? m.id, 60).shown });
  const guess = placement?.kind === "start" && request.machineId === undefined && !confines(placement.machine.sandbox) ? placement.machine : null;
  const free =
    guess === null
      ? undefined
      : machinesFor(request, machines, view.repos).find((m) => confines(m.sandbox) && !avoid(m) && predictPlacement({ ...request, machineId: m.id }, machines, view).kind === "start");
  return {
    now,
    target: { kind: request.kind ?? "prompt", repo: request.repo, workspace: request.workspace },
    verify: request.verify === true,
    follow_up: request.followUp === true,
    ...form,
    runs,
    unconfined_guess: guess === null ? null : { ...named(guess), sandbox_reported: guess.sandbox !== undefined },
    confined_free: free === undefined ? null : named(free),
  };
}
