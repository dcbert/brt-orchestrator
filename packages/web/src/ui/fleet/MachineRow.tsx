import type { Machine, MachineToken, Project, Run } from "@brt/protocol";
import { useRef, useState, type Ref } from "react";
import { Ellipsis as IconEllipsis } from "lucide-react";
import { otherAgent } from "../../agents/title.ts";
import { fetchMachines, newMachineToken, removeMachine, updateMachine } from "../../api.ts";
import { Line } from "../../components/app/line.tsx";
import type { SuggestionProps } from "../../components/app/suggestion.tsx";
import { Button } from "../../components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui/dropdown-menu.tsx";
import { useFeedStore, useNow } from "../../feed/react.tsx";
import type { MachineHealth } from "../../fleet/health.ts";
import { candidatesFor, effectiveSlots, machineName, neverConnected, runsHolding, type ReposOf } from "../../fleet/queue.ts";
import { useMachineName } from "../../fleet/useMachineName.ts";
import { STATION_LABEL, stationsOf } from "../../line/model.ts";
import { cn } from "../../lib/utils.ts";
import { runHref } from "../../route.ts";
import { runTitle } from "./FleetQueue.tsx";
import { MachineDetails } from "./MachineDetails.tsx";
import { ConfirmDialog, LabelsDialog } from "./MachineDialogs.tsx";
import { MachineBadges, Marker, SlotMeter, type Asked, type Busy, type Confirm, type MachineActions } from "./MachineParts.tsx";
import { stateLabel, isFinal } from "../shared/state.tsx";

const FREE_CUT = 3;

// One place for each slot: the run that holds it, or an empty place. A machine that takes no new run says so there.
function Bays({ machine: m, holding, runsById }: { machine: Machine; holding: readonly string[]; runsById: Readonly<Record<string, Run>> }) {
  const takes = m.online && m.enabled;
  const free = takes ? Math.max(0, effectiveSlots(m) - holding.length) : 0;
  if (holding.length === 0 && free === 0) return null;
  const empty = m.draining ? "Closed, the machine drains" : "Free slot";
  return (
    <ul aria-label="Slots" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-2">
      {holding.map((id) => (
        <Bay key={id} id={id} run={runsById[id]} />
      ))}
      {Array.from({ length: Math.min(free, FREE_CUT) }, (_, i) => (
        <li key={i} className="flex min-h-16 items-center rounded-lg border border-dashed border-line-strong px-3 text-body text-muted">
          {empty}
          {i === FREE_CUT - 1 && free > FREE_CUT && `, and ${free - FREE_CUT} more`}
        </li>
      ))}
    </ul>
  );
}

function Bay({ id, run }: { id: string; run: Run | undefined }) {
  const stations = run ? stationsOf(run) : [];
  const at = stations.find((s) => s.state === "works");
  const agent = run ? otherAgent(run) : null;
  const word = run === undefined ? "Running" : at && (run.state === "running" || run.state === "preparing") ? STATION_LABEL[at.id] : stateLabel(run);
  return (
    <li className="min-w-0">
      <a href={runHref(id)} className="block h-full min-h-16 rounded-lg bg-surface px-3 py-2 text-body hover:bg-hover">
        <span className="block truncate font-semibold text-ink">{run ? runTitle(run) : id}</span>
        <span className="mt-1.5 flex min-w-0 items-center gap-2">
          <Line stations={stations} label={false} />
          <span className="shrink-0 text-fg">{word}</span>
          {run && <span className="ml-auto min-w-0 truncate font-mono text-muted">{run.repo}</span>}
        </span>
        {agent !== null && (
          <span className="block text-muted">
            <span className="sr-only">Agent </span>
            {agent}
          </span>
        )}
      </a>
    </li>
  );
}

// One row per machine: who it is, what its slots hold and what is wrong with it. Everything else is in the detail panel.
export function MachineRow({
  machine: m,
  machines,
  runs,
  runsById,
  reposOf,
  projects,
  health,
  onToken,
  suggestion,
  asked,
  onAskedEnd,
}: {
  machine: Machine;
  machines: readonly Machine[];
  runs: readonly Run[];
  runsById: Readonly<Record<string, Run>>;
  reposOf: ReposOf;
  projects: readonly Project[];
  health: MachineHealth;
  onToken: (result: MachineToken) => void;
  suggestion: SuggestionProps | null;
  // The page asks for the panel with this control, until the person closes one of them.
  asked: Asked | null;
  onAskedEnd: () => void;
}) {
  const store = useFeedStore();
  const now = useNow(15_000);
  const [opened, setOpened] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [editing, setEditing] = useState(false);
  const slotsAsked = asked?.what === "slots";
  const open = opened || asked !== null;
  const editingSlots = editing || slotsAsked;
  const setOpen = (on: boolean) => {
    setOpened(on);
    if (!on && asked !== null) onAskedEnd();
  };
  const setEditingSlots = (on: boolean) => {
    setEditing(on);
    if (on || !slotsAsked) return;
    // Only the edit ends; the panel stays.
    setOpened(true);
    onAskedEnd();
  };
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLLIElement>(null);
  const afterRemove = useRef<HTMLElement | null>(null);
  // A removed row is gone with its menu: the focus goes to the next row's menu, else to the page.
  const dialogFocus = () => {
    const target = afterRemove.current;
    if (target === null) return menuRef.current;
    return target.isConnected ? target : document.getElementById("page");
  };

  const shownName = useMachineName(m.id) ?? machineName(m);
  const openRuns = runs.filter((r) => r.machine_id === m.id && !isFinal(r.state));
  const holding = runsHolding(m, runs);
  const fresh = neverConnected(m);
  const canRemove = !m.online && openRuns.length === 0 && m.active_runs.length === 0;
  // Runs that could go elsewhere if this machine stops taking work.
  const queuedHere = runs.filter((r) => r.state === "queued" && candidatesFor(machines, r.repo, r.labels, reposOf, r.kind).some((c) => c.id === m.id)).length;

  const act = async (kind: Busy, work: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await work();
      setConfirm(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  const patch = (kind: Busy, body: Parameters<typeof updateMachine>[1]) => act(kind, async () => store.upsertMachine(await updateMachine(m.id, body)));

  const actions: MachineActions = {
    busy,
    canRemove,
    resume: () => void patch("resume", { draining: false }),
    enable: () => void patch("enable", { enabled: true }),
    ask: (kind) => {
      setError(null);
      setConfirm(kind);
    },
    editSlots: () => {
      setOpen(true);
      setEditingSlots(true);
    },
  };
  return (
    // Below the @3xl width of the list the name column and the slots do not fit side by side.
    <li ref={rowRef} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-6 gap-y-3 py-4 @3xl:grid-cols-[12rem_minmax(0,1fr)_2rem]" data-machine-id={m.id}>
      <div className="min-w-0">
        <h3 className={cn("text-title font-bold [overflow-wrap:anywhere]", !m.online && "text-muted")}>
          <button ref={nameRef} type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className="rounded-sm text-left hover:underline hover:underline-offset-4">
            {shownName}
          </button>
        </h3>
        <MachineBadges machine={m} now={now} quiet />
        <div className="text-body text-muted">
          {fresh ? (
            <span className="block">Slots: not known yet</span>
          ) : (
            <span className="block">
              <SlotMeter used={holding.length} capacity={effectiveSlots(m)} />
              {effectiveSlots(m) < m.capacity && (
                <span className="block" data-testid="slot-limit-note">
                  limit {effectiveSlots(m)} of {m.capacity}
                </span>
              )}
            </span>
          )}
          {m.labels.length > 0 && <span className="block truncate font-mono">{m.labels.join(", ")}</span>}
        </div>
      </div>

      <div className="col-span-2 row-start-2 min-w-0 space-y-3 empty:hidden @3xl:col-span-1 @3xl:col-start-2 @3xl:row-start-1">
        {!fresh && <Bays machine={m} holding={holding} runsById={runsById} />}
        <HealthList health={health} fresh={fresh} />
      </div>

      <div className="col-start-2 row-start-1 flex justify-end @3xl:col-start-3">
        <ActionsMenu machine={m} name={shownName} actions={actions} triggerRef={menuRef} />
      </div>

      <MachineDetails
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setEditing(false);
        }}
        returnFocus={() => nameRef.current}
        machine={m}
        name={shownName}
        now={now}
        runs={runs}
        runsById={runsById}
        holding={holding}
        reposOf={reposOf}
        projects={projects}
        machines={machines}
        health={health}
        actions={actions}
        error={confirm === null ? error : null}
        suggestion={suggestion}
        preflightAsked={asked?.what === "preflight" ? asked : null}
        resumeAsked={asked?.what === "resume"}
        slots={{
          editing: editingSlots,
          setEditing: (on) => {
            setEditingSlots(on);
            if (!on) setError(null);
          },
          save: (limit) =>
            void act("slots", async () => {
              store.upsertMachine(await updateMachine(m.id, { slot_limit: limit }));
              setEditingSlots(false);
            }),
        }}
      />

      {confirm === "labels" && (
        <LabelsDialog
          machine={m}
          busy={busy === "labels"}
          fallbackFocus={dialogFocus}
          error={error}
          onClose={() => {
            setConfirm(null);
            setError(null);
          }}
          onSave={(labels) => void patch("labels", { labels })}
        />
      )}
      {confirm !== null && confirm !== "labels" && (
        <ConfirmDialog
          kind={confirm}
          fallbackFocus={dialogFocus}
          machine={m}
          activeRuns={holding.length}
          queuedHere={queuedHere}
          busy={busy === confirm}
          error={error}
          onCancel={() => {
            setConfirm(null);
            setError(null);
          }}
          onConfirm={() => {
            if (confirm === "drain") void patch("drain", { draining: true });
            else if (confirm === "disable") void patch("disable", { enabled: false });
            else if (confirm === "token") void act("token", async () => onToken(await newMachineToken(m.id)));
            else
              void act("remove", async () => {
                await removeMachine(m.id);
                afterRemove.current = removeFocusTarget(rowRef.current);
                store.removeMachine(m.id);
                await fetchMachines().then(store.setMachines, () => undefined);
              });
          }}
        />
      )}
    </li>
  );
}

// The last row leaves the empty state in place of the list, so then the page (main) takes the focus.
function removeFocusTarget(row: HTMLElement | null): HTMLElement | null {
  const next = row?.nextElementSibling ?? row?.previousElementSibling;
  return next?.querySelector<HTMLElement>('button[aria-label^="Actions for"]') ?? document.getElementById("page");
}

// Every problem is named. A machine that is offline or disabled shows its last report in a calm tone.
function HealthList({ health, fresh }: { health: MachineHealth; fresh: boolean }) {
  const quiet = !fresh && health.live && health.markers.length === 0;
  const lead = fresh ? "Waits for the runner to connect" : !health.live ? (health.markers.length > 0 ? "Last report:" : "No problem in the last report") : null;
  return (
    // A machine without a problem has no line; only a screen reader is told.
    <div className={cn("flex min-w-0 flex-col gap-1 text-body", quiet && "sr-only")} data-testid="machine-health">
      {quiet && <span>Ready</span>}
      {lead && <span className="text-muted">{lead}</span>}
      {health.markers.map((marker) => (
        <Marker key={marker.id} marker={marker} />
      ))}
    </div>
  );
}

function ActionsMenu({
  machine: m,
  name,
  actions,
  triggerRef,
}: {
  machine: Machine;
  name: string;
  actions: MachineActions;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const off = actions.busy !== null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={triggerRef} type="button" variant="ghost" size="icon-sm" aria-label={`Actions for ${name}`}>
          <IconEllipsis className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {m.draining ? (
          <DropdownMenuItem disabled={off} onSelect={actions.resume}>
            Resume
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem disabled={off || !m.enabled} onSelect={() => actions.ask("drain")}>
            Drain
          </DropdownMenuItem>
        )}
        {m.enabled ? (
          <DropdownMenuItem disabled={off} onSelect={() => actions.ask("disable")}>
            Disable
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem disabled={off} onSelect={actions.enable}>
            Enable
          </DropdownMenuItem>
        )}
        <DropdownMenuItem disabled={off} onSelect={() => actions.ask("labels")}>
          Edit labels
        </DropdownMenuItem>
        <DropdownMenuItem disabled={off} onSelect={actions.editSlots}>
          Change the slot limit
        </DropdownMenuItem>
        <DropdownMenuItem disabled={off} onSelect={() => actions.ask("token")}>
          New token
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={off || !actions.canRemove} onSelect={() => actions.ask("remove")}>
          {actions.canRemove ? "Remove" : m.online ? "Remove: when offline" : "Remove: after its runs end"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
