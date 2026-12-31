import type { Machine } from "@brt/protocol";
import { Mark } from "../../components/app/mark.tsx";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import type { HealthMarker } from "../../fleet/health.ts";
import { neverConnected } from "../../fleet/queue.ts";
import { agoLong } from "../../format.ts";
import { cn } from "../../lib/utils.ts";

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function MachineBadges({ machine, now, quiet = false }: { machine: Machine; now: number; quiet?: boolean }) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
      {machine.online ? (
        // Online is the normal state: a row of the list leaves it to the screen reader.
        <StatusBadge tone="ok" className={cn(quiet && "sr-only")}>
          Online
        </StatusBadge>
      ) : neverConnected(machine) ? (
        <StatusBadge tone="neutral">Never connected</StatusBadge>
      ) : (
        <StatusBadge tone="neutral" className="max-w-full shrink flex-wrap whitespace-normal">
          Offline
          <span className="font-normal">· {machine.last_seen ? `last seen ${agoLong(machine.last_seen, now)}` : "never connected"}</span>
        </StatusBadge>
      )}
      {!machine.enabled && <StatusBadge tone="neutral">Disabled</StatusBadge>}
      {machine.draining && <StatusBadge tone="neutral">Draining</StatusBadge>}
    </span>
  );
}

// `capacity` is the number of slots that count: the smaller of the runner's capacity and the user's limit.
export function SlotMeter({ used, capacity }: { used: number; capacity: number }) {
  return (
    <span className="text-body text-fg tabular-nums" role="meter" aria-valuemin={0} aria-valuemax={capacity} aria-valuenow={used} aria-label="Slots in use">
      {used > capacity ? (
        `${plural(used, "run")} on ${plural(capacity, "slot")}, ${used - capacity} over the limit`
      ) : (
        <>
          {used} of {capacity} {capacity === 1 ? "slot" : "slots"}
          {used === capacity && ", full"}
        </>
      )}
    </span>
  );
}

// A new object for each click, so the control gets the focus again.
export type Asked = { what: "slots" | "preflight" | "resume" };

export type Confirm = "drain" | "disable" | "token" | "remove" | "labels";
export type Busy = Confirm | "resume" | "enable" | "slots";

export interface MachineActions {
  busy: Busy | null;
  canRemove: boolean;
  resume: () => void;
  enable: () => void;
  ask: (kind: Confirm) => void;
  editSlots: () => void;
}

export function Marker({ marker }: { marker: HealthMarker }) {
  return (
    <span className={cn("flex min-w-0 items-start gap-2 text-body", marker.tone === "neutral" ? "text-muted" : "text-fg")} data-marker={marker.id}>
      {marker.tone !== "neutral" && marker.id !== "preflight_warn" && <Mark kind={marker.tone === "danger" ? "failed" : "need"} className="mt-0.5" />}
      <span className="min-w-0 [overflow-wrap:anywhere]">{marker.short}</span>
    </span>
  );
}
