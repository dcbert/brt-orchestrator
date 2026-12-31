import { AUTO_DELIVERY_RELEASE_CONFIRM, AutoDeliveryPersonName, BUILTIN_PROTECTED_PATHS, forgeProjectText, type AutoDeliveryState, type BindingCandidate, type BindingCandidateMachine, type BoundMachine, type ProtectionClaim } from "@brt/protocol";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { addAutoDeliveryMachine, checkAutoDeliveryProtection, fetchAutoDeliveryBinding, HttpError, releaseAutoDelivery, setAutoDeliveryEnabled } from "../../api.ts";
import { useFeed } from "../../feed/react.tsx";
import { NAME_HINT, userHint, modeWords, type Entry, type Target } from "../../auto-delivery/model.ts";
import { claimView, NO_INDEPENDENT_CHECK, UNKNOWN_HEAD } from "../../auto-delivery/protection.ts";
import { ProtectionLine } from "./Protection.tsx";
import { bindingChanges, machineReasonText } from "../../auto-delivery/settings-model.ts";
import { MachineName, UntrustedText } from "../../components/app/untrusted.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { useReturnFocus } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { useAuth } from "../shared/useAuth.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";

// A single-line field never submits with Enter: the person presses the confirm button.
const noEnter = (e: KeyboardEvent) => {
  if (e.key === "Enter") e.preventDefault();
};

export const scopeWord = (target: Target) => (target.scope === "repo" ? "repo" : "workspace");

export type Refusal = { conflict: boolean; text: string };

export const refusalOf = (err: unknown): Refusal => ({ conflict: err instanceof HttpError && err.status === 409, text: err instanceof Error ? err.message : String(err) });

// The confirmation of a change that can let more through: the name typed again and the person's own name. The opener is
// not the confirm control, the focus starts on Cancel, and a second activation before the answer sends nothing.
export function DeliberateDialog({
  title,
  expected,
  expectedLabel,
  askName = true,
  confirmLabel,
  ready = true,
  children,
  refusal,
  onConfirm,
  onClose,
  testId,
  retypeAfter = 0,
  fallbackFocus,
}: {
  title: string;
  expected: string;
  expectedLabel: ReactNode;
  askName?: boolean;
  confirmLabel: string;
  ready?: boolean;
  children: ReactNode;
  refusal: ReactNode;
  onConfirm: (typed: string, name: string) => Promise<void>;
  onClose: () => void;
  testId?: string;
  retypeAfter?: number;
  // Where the focus goes when the opener is gone after the change.
  fallbackFocus?: () => HTMLElement | null;
}) {
  const [typed, setTyped] = useState("");
  // After a conflict the person types the name again against what is shown now; their own name stays.
  const [retypeSeen, setRetypeSeen] = useState(retypeAfter);
  if (retypeSeen !== retypeAfter) {
    setRetypeSeen(retypeAfter);
    setTyped("");
  }
  const [name, setName] = useState("");
  // The server takes the name from the login of a user.
  const { user } = useAuth();
  const typesName = askName && user === undefined;
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const returnFocus = useReturnFocus(fallbackFocus);
  const confirmId = useId();
  const nameId = useId();
  const parsedName = AutoDeliveryPersonName.safeParse(name);
  const nameProblem = name === "" ? null : parsedName.success ? null : (parsedName.error.issues[0]?.message ?? "the name is not valid");
  const can = ready && typed === expected && (!typesName || parsedName.success) && !busy;
  const confirm = () => {
    if (!can || sending.current) return;
    sending.current = true;
    setBusy(true);
    void onConfirm(typed, user !== undefined ? user.name : parsedName.success ? parsedName.data : "").finally(() => {
      sending.current = false;
      setBusy(false);
    });
  };
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent aria-modal="true" onCloseAutoFocus={returnFocus} className="gap-0 rounded-lg border-line-strong bg-pop p-0 shadow-pop sm:max-w-xl" data-testid={testId}>
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-title leading-snug [overflow-wrap:anywhere]">{title}</AlertDialogTitle>
        </AlertDialogHeader>
        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4">
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-body text-muted">{children}</div>
          </AlertDialogDescription>
          <div className="space-y-3">
            <div>
              <Label htmlFor={confirmId} className="mb-1.5 text-body text-muted">
                {/* One text: as items of the label's row, the name would stand in a column of its own. */}
                <span className="min-w-0 leading-snug [overflow-wrap:anywhere]">{expectedLabel}</span>
              </Label>
              <Input id={confirmId} value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={noEnter} autoComplete="off" spellCheck={false} className="font-mono" data-testid="confirm-name" />
            </div>
            {askName && user !== undefined && <p className="text-body text-muted [overflow-wrap:anywhere]">{userHint(user)}</p>}
            {typesName && (
              <div>
                <Label htmlFor={nameId} className="mb-1.5 text-body text-muted">
                  Your name
                </Label>
                <Input id={nameId} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={noEnter} autoComplete="off" maxLength={80} aria-invalid={nameProblem !== null} aria-describedby={`${nameId}-hint`} data-testid="person-name" />
                <FieldHint id={`${nameId}-hint`} error={nameProblem !== null} className={nameProblem === null ? "text-muted" : ""}>
                  {nameProblem ?? NAME_HINT}
                </FieldHint>
              </div>
            )}
          </div>
          {refusal}
          <AlertDialogFooter className="sticky -bottom-4 -mx-5 -mb-4 border-t border-line bg-pop px-5 py-3">
            <AlertDialogCancel variant="ghost" onClick={onClose}>
              Cancel
            </AlertDialogCancel>
            <Button type="button" onClick={confirm} disabled={!can} data-testid="deliberate-confirm">
              {busy && <SpinnerIcon size={14} />}
              {confirmLabel}
            </Button>
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function RefusalNotice({ refusal, changes, advice = "This page now shows what the server holds. Check it, then confirm again." }: { refusal: Refusal; changes?: readonly string[]; advice?: string }) {
  return (
    <Notice tone={refusal.conflict ? "warning" : "error"}>
      <p>
        The server did not accept it: <UntrustedText value={refusal.text} max={300} />.
      </p>
      {changes !== undefined && changes.length > 0 && (
        <ul className="mt-1 list-disc pl-4" data-testid="binding-changes">
          {changes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      {refusal.conflict && <p className="mt-1">{advice}</p>}
    </Notice>
  );
}

function MachineRows({ machines, bound }: { machines: readonly BindingCandidateMachine[]; bound?: ReadonlySet<string> }) {
  if (machines.length === 0) return <p>No online machine reports it now.</p>;
  return (
    <ul className="space-y-1.5" aria-label="Machines that report it now" data-testid="candidate-machines">
      {machines.map((m) => (
        <li key={m.id} className="flex items-start gap-2">
          <span className="min-w-0">
            <MachineName id={m.id} hostname={m.hostname} />
            {bound?.has(m.id) === true ? <span className="block text-body">Bound already.</span> : m.bindable ? <span className="block text-body">Can be bound.</span> : <span className="block text-body text-fg">{machineReasonText(m.reason)}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

function useCandidate(target: Target) {
  const [candidate, setCandidate] = useState<BindingCandidate | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const load = async (): Promise<BindingCandidate | null> => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchAutoDeliveryBinding(target);
      setCandidate(next);
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setLoading(false);
    }
  };
  // Read once when the dialog opens; a conflict reads again.
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void load();
  });
  return { candidate, error, loading, load };
}

function Conditions({ target, conditions }: { target: Target; conditions: { lines: number; files: number; paths: number } | null }) {
  return (
    <div>
      <p className="font-medium text-fg">Besides passing gates, a run must meet four conditions:</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5">
        <li>A required gate of the repo's own passed. The gates file of each worker is the duty of its operator: a gate such as “true” passes this check.</li>
        <li>No open warning on the Evaluate page.</li>
        {conditions !== null ? (
          <>
            <li>
              At most {conditions.lines} changed lines and {conditions.files} files.
            </li>
            <li>
              No protected path changed: {BUILTIN_PROTECTED_PATHS.length} built-in paths and {conditions.paths} of this repo.
            </li>
          </>
        ) : (
          <li>The size limit and the protected paths of each repo of the run, from that repo's own setting.</li>
        )}
      </ul>
      {target.scope === "workspace" && <p className="mt-1">A workspace run also needs the setting of each changed repo on.</p>}
    </div>
  );
}

// Switching on shows what will be bound and sends exactly that back. A refusal shows what changed and asks again.
export function SwitchOnDialog({
  target,
  entry,
  conditions,
  onDone,
  onClose,
}: {
  target: Target;
  entry: Entry | undefined;
  conditions: { lines: number; files: number; paths: number } | null;
  onDone: (state: AutoDeliveryState) => void;
  onClose: () => void;
}) {
  const words = modeWords(useFeed((s) => s.autoDeliveryMode));
  const { candidate, error, loading, load } = useCandidate(target);
  const [readAt, setReadAt] = useState<string | null>(entry?.changed_at ?? null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [changes, setChanges] = useState<string[]>([]);
  const [conflicts, setConflicts] = useState(0);
  const latest = useRef(entry);
  latest.current = entry;
  const word = scopeWord(target);
  const bind = candidate?.bind ?? null;
  return (
    <DeliberateDialog
      title={`Switch on automatic delivery for ${word} ${target.name}?`}
      expected={target.name}
      expectedLabel={
        <>
          Type the {word} name <span className="font-mono text-fg">{target.name}</span> to confirm
        </>
      }
      confirmLabel="Switch on"
      ready={!loading && bind !== null}
      testId="switch-on-dialog"
      retypeAfter={conflicts}
      refusal={refusal && <RefusalNotice refusal={refusal} changes={changes} />}
      onClose={onClose}
      onConfirm={async (typed, name) => {
        if (candidate === null || candidate.bind === null) return;
        const seen = candidate;
        try {
          onDone(await setAutoDeliveryEnabled(target, { enabled: true, confirm: typed, name, if_changed_at: readAt, bind: seen.bind ?? undefined }));
        } catch (err) {
          const r = refusalOf(err);
          setRefusal(r);
          if (!r.conflict) return;
          const now = await load();
          setChanges(now === null ? [] : bindingChanges(seen, now));
          setReadAt(latest.current?.changed_at ?? null);
          setConflicts((n) => n + 1);
        }
      }}
    >
      <p className="text-fg">{words.effect[target.scope]}</p>
      <div>
        <p className="font-medium text-fg">What will be bound</p>
        {loading && candidate === null ? (
          <p className="flex items-center gap-2">
            <SpinnerIcon size={13} /> Reading what the machines report…
          </p>
        ) : error !== null ? (
          <Notice>
            Could not read what would be bound: {error}
            <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void load()}>
              Read again
            </Button>
          </Notice>
        ) : candidate !== null ? (
          <div className="mt-1 space-y-2" data-testid="binding-shown">
            {target.scope === "repo" && (
              <p>
                Forge project:{" "}
                {bind?.project !== undefined ? (
                  <UntrustedText value={forgeProjectText(bind.project)} max={120} className="font-mono text-fg" testId="bound-project" />
                ) : (
                  "none"
                )}
                {bind?.project !== undefined && <span className="text-body"> ({bind.project.forge}, as the machines report it)</span>}
              </p>
            )}
            <MachineRows machines={candidate.machines} />
            {bind === null && (
              <MarkedLine data-testid="binding-problem">
                Nothing can be bound{candidate.problem !== undefined && (
                  <>
                    : <UntrustedText value={candidate.problem} max={200} />
                  </>
                )}
                . It cannot be switched on now.
              </MarkedLine>
            )}
            <p className="text-body">Only the machines marked “can be bound” count. Another machine, or another forge project behind the same name, counts as off until someone switches it on again.</p>
          </div>
        ) : null}
      </div>
      <Conditions target={target} conditions={conditions} />
      <p className="text-body">At merge time the forge must report at least one check, and every check must pass.</p>
      {target.scope === "repo" && bind !== null && <ProtectionPreview alias={target.name} machines={candidate?.machines ?? []} />}
      {target.scope === "repo" && bind === null && !loading && (
        <MarkedLine>
          {UNKNOWN_HEAD}. {NO_INDEPENDENT_CHECK}
        </MarkedLine>
      )}
    </DeliberateDialog>
  );
}

// The runner of one machine that switching on would bind reads the protection of the default branch, once, when the
// confirmation opens. The answer is stored with the entry when the person switches on with that machine bound.
function ProtectionPreview({ alias, machines }: { alias: string; machines: readonly BindingCandidateMachine[] }) {
  const [claim, setClaim] = useState<ProtectionClaim | null>(null);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    checkAutoDeliveryProtection(alias).then(
      (result) => setClaim(result.claims[0] ?? null),
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
  });
  const hostnames = new Map(machines.map((m) => [m.id, m.hostname]));
  if (claim !== null) return <ProtectionLine view={claimView(claim, Date.now())} hostnames={hostnames} />;
  if (error !== null) {
    return (
      <MarkedLine data-testid="row-protection" data-protection="unknown">
        {UNKNOWN_HEAD}: it could not be asked (<UntrustedText value={error} max={200} />). {NO_INDEPENDENT_CHECK}
      </MarkedLine>
    );
  }
  return (
    <p className="flex items-center gap-2 text-body" data-testid="protection-asking">
      <SpinnerIcon size={13} /> Asking a runner whether the default branch is protected with a required check…
    </p>
  );
}

// Adding a machine is as deliberate as switching on: only a machine listed as bindable, and for a repo one that
// reports the bound project.
export function AddMachineDialog({ target, entry, onDone, onClose }: { target: Target; entry: Entry; onDone: (state: AutoDeliveryState) => void; onClose: () => void }) {
  const { candidate, error, loading, load } = useCandidate(target);
  const [picked, setPicked] = useState<string | null>(null);
  const [readAt, setReadAt] = useState(entry.changed_at);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [conflicts, setConflicts] = useState(0);
  const latest = useRef(entry);
  latest.current = entry;
  const word = scopeWord(target);
  const bound = new Set((entry.binding?.machines ?? []).map((m) => m.id));
  const project = entry.binding !== undefined && "project" in entry.binding ? entry.binding.project : undefined;
  const offered = (candidate?.machines ?? []).filter(
    (m) => m.bindable && !bound.has(m.id) && (project === undefined || (m.project !== undefined && forgeProjectText(m.project) === forgeProjectText(project) && m.project.forge === project.forge)),
  );
  const machine: BoundMachine | undefined = offered.find((m) => m.id === picked);
  const groupId = useId();
  const [showAll, setShowAll] = useState(false);
  return (
    <DeliberateDialog
      title={`Add a machine to ${word} ${target.name}?`}
      expected={target.name}
      expectedLabel={
        <>
          Type the {word} name <span className="font-mono text-fg">{target.name}</span> to confirm
        </>
      }
      confirmLabel="Add the machine"
      ready={machine !== undefined}
      testId="add-machine-dialog"
      retypeAfter={conflicts}
      refusal={refusal && <RefusalNotice refusal={refusal} />}
      onClose={onClose}
      onConfirm={async (typed, name) => {
        if (machine === undefined) return;
        try {
          onDone(await addAutoDeliveryMachine(target, { machine: { id: machine.id, enrolled_at: machine.enrolled_at }, confirm: typed, name, if_changed_at: readAt }));
        } catch (err) {
          const r = refusalOf(err);
          setRefusal(r);
          if (!r.conflict) return;
          setPicked(null);
          await load();
          setReadAt(latest.current.changed_at);
          setConflicts((n) => n + 1);
        }
      }}
    >
      <p className="text-fg">Runs of this {word} on the added machine then count in what the server records, like runs on the machines bound already.</p>
      {loading && candidate === null ? (
        <p className="flex items-center gap-2">
          <SpinnerIcon size={13} /> Reading what the machines report…
        </p>
      ) : error !== null ? (
        <Notice>Could not read the machines: {error}</Notice>
      ) : candidate !== null ? (
        <>
          {offered.length === 0 ? (
            <p data-testid="no-machine-to-add">No other machine can be added now.</p>
          ) : (
            <div className="space-y-1.5">
              <p id={groupId} className="font-medium text-fg">
                Machine to add
              </p>
              <ToggleGroup type="single" aria-labelledby={groupId} value={picked ?? ""} onValueChange={(value) => setPicked(value === "" ? null : value)} className="flex flex-wrap justify-start gap-1.5" data-testid="pick-machine">
                {offered.map((m) => (
                  <ToggleGroupItem key={m.id} value={m.id} className="h-8 rounded-md border border-control px-2.5 text-body text-fg">
                    <MachineName id={m.id} hostname={m.hostname} max={30} />
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
          )}
          <Disclosure label="Every machine that reports it now" open={showAll} onOpenChange={setShowAll}>
            <MachineRows machines={candidate.machines} bound={bound} />
          </Disclosure>
        </>
      ) : null}
    </DeliberateDialog>
  );
}

export function ReleaseDialog({ stoppedAt, onDone, onClose }: { stoppedAt: string; onDone: (state: AutoDeliveryState) => void; onClose: () => void }) {
  const words = modeWords(useFeed((s) => s.autoDeliveryMode));
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  return (
    <DeliberateDialog
      title="Start automatic delivery again?"
      expected={AUTO_DELIVERY_RELEASE_CONFIRM}
      expectedLabel={
        <>
          Type <span className="font-mono text-fg">{AUTO_DELIVERY_RELEASE_CONFIRM}</span> to confirm
        </>
      }
      confirmLabel="Start again"
      testId="release-dialog"
      refusal={refusal && <RefusalNotice refusal={refusal} />}
      onClose={onClose}
      onConfirm={async (_typed, name) => {
        try {
          onDone(await releaseAutoDelivery({ confirm: AUTO_DELIVERY_RELEASE_CONFIRM, name, if_stopped_at: stoppedAt }));
        } catch (err) {
          setRefusal(refusalOf(err));
        }
      }}
    >
      <p className="text-fg">Every repo and workspace is then as it was before the stop: the ones that were on count as on again. {words.release}</p>
    </DeliberateDialog>
  );
}

// A change that loosens a condition: the same confirmation as switching on, without a binding.
export function LoosenDialog({ alias, what, before, after, onConfirm, onClose }: { alias: string; what: string; before: string; after: string; onConfirm: (typed: string, name: string) => Promise<void>; onClose: () => void }) {
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  return (
    <DeliberateDialog
      title={`Loosen a condition of repo ${alias}?`}
      expected={alias}
      expectedLabel={
        <>
          Type the repo name <span className="font-mono text-fg">{alias}</span> to confirm
        </>
      }
      confirmLabel="Save the change"
      testId="loosen-dialog"
      refusal={refusal && <RefusalNotice refusal={refusal} />}
      onClose={onClose}
      onConfirm={async (typed, name) => {
        try {
          await onConfirm(typed, name);
        } catch (err) {
          setRefusal(refusalOf(err));
        }
      }}
    >
      <p className="text-fg">
        {what}: <span className="font-mono [overflow-wrap:anywhere]">{before}</span> now, <span className="font-mono [overflow-wrap:anywhere]">{after}</span> after the change.
      </p>
      <p>This lets more changes qualify for automatic delivery, so it asks as switching on does. The log keeps the old and the new value.</p>
    </DeliberateDialog>
  );
}
