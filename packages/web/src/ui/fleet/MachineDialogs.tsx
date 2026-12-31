import type { Machine } from "@brt/protocol";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { machineName } from "../../fleet/queue.ts";
import { cn } from "../../lib/utils.ts";
import { Dialog, useReturnFocus, DIALOG_ACTIONS } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { LabelsInput } from "../shared/LabelsInput.tsx";
import type { Confirm } from "./MachineParts.tsx";
import { Notice } from "../shared/Notice.tsx";

const runs = (n: number) => (n === 1 ? "the 1 run it has" : `the ${n} runs it has`);

export function ConfirmDialog({
  kind,
  machine: m,
  activeRuns,
  queuedHere,
  busy,
  error,
  onCancel,
  onConfirm,
  fallbackFocus,
}: {
  kind: Exclude<Confirm, "labels">;
  machine: Machine;
  activeRuns: number;
  queuedHere: number;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const name = machineName(m);
  const text = {
    drain: {
      title: `Drain ${name}?`,
      body: [
        activeRuns > 0 ? `${name} finishes ${runs(activeRuns)} and then takes no new run.` : `${name} takes no new run.`,
        queuedHere > 0 ? `Queued runs go to other machines, or wait if no other machine fits them.` : "New runs go to other machines.",
        "You can resume it at any time.",
      ],
      action: "Drain",
      danger: false,
    },
    disable: {
      title: `Disable ${name}?`,
      body: [
        "Disabling disconnects the runner, and it cannot connect again until you enable the machine.",
        activeRuns > 0
          ? `${activeRuns === 1 ? "The session of its run keeps" : `The sessions of its ${activeRuns} runs keep`} going on the machine, but nothing reaches the server (no events, no messages, no stop) until it is enabled again.`
          : "Sessions that run on it would keep going on the machine, but nothing reaches the server until it is enabled again.",
        "No new run goes to it.",
      ],
      action: "Disable",
      danger: true,
    },
    token: {
      title: `Make a new token for ${name}?`,
      body: [
        "The current runner stops being accepted: it is disconnected and cannot connect with its old token.",
        activeRuns > 0 ? `${activeRuns === 1 ? "The session of its run keeps" : "The sessions of its runs keep"} going, but nothing reaches the server until the runner has the new token.` : "",
        "The new token is shown once, with the steps to install it.",
      ].filter(Boolean),
      action: "Make a new token",
      danger: true,
    },
    remove: {
      title: `Remove ${name}?`,
      body: ["The machine and its token are deleted from the server. Finished runs keep their history.", "To use the machine again, enrol it again."],
      action: "Remove",
      danger: true,
    },
  }[kind];

  const returnFocus = useReturnFocus(fallbackFocus);

  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent
        aria-modal="true"
        onCloseAutoFocus={returnFocus}
        className={cn("gap-0 rounded-lg bg-pop p-0 shadow-pop sm:max-w-md", text.danger ? "border-failed" : "border-line-strong")}
        onOpenAutoFocus={(e) => {
          // A safe action takes the focus; for one that breaks something, Cancel keeps it.
          if (text.danger) return;
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
        }}
      >
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-title leading-snug">{text.title}</AlertDialogTitle>
        </AlertDialogHeader>
        <div className="px-5 py-4">
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-body leading-relaxed text-muted">
              {text.body.map((p) => (
                <p key={p}>{p}</p>
              ))}
            </div>
          </AlertDialogDescription>
          {error && <Notice className="mt-3">{error}</Notice>}
          <AlertDialogFooter className="mt-5">
            <AlertDialogCancel variant="ghost" onClick={onCancel}>
              Cancel
            </AlertDialogCancel>
            <Button type="button" variant={text.danger ? "destructive" : "default"} onClick={onConfirm} disabled={busy} data-autofocus>
              {busy && <SpinnerIcon size={14} />}
              {text.action}
            </Button>
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function LabelsDialog({
  machine,
  busy,
  error,
  onClose,
  onSave,
  fallbackFocus,
}: {
  machine: Machine;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (labels: string[]) => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const [labels, setLabels] = useState<string[]>(machine.labels);
  return (
    <Dialog title={`Labels of ${machineName(machine)}`} onClose={onClose} fallbackFocus={fallbackFocus}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSave(labels);
        }}
        className="space-y-4"
      >
        <LabelsInput label="Labels" labels={labels} onChange={setLabels} hint="A run that asks for labels goes only to machines that have all of them. The runner may add labels it reports itself." />
        {error && <Notice>{error}</Notice>}
        <div className={DIALOG_ACTIONS}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy && <SpinnerIcon size={14} />}
            Save labels
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
