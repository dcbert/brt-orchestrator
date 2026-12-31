import { changeRequestWords, stopRefusal, type Run } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { interruptRun, stopRun } from "../../api.ts";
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
import { useFeed } from "../../feed/react.tsx";
import { cn } from "../../lib/utils.ts";
import { Hint } from "../shared/Hint.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { isFinal, useRunnerRefusal } from "../shared/state.tsx";

// While it is on its way a person can want to end it at once; everywhere else Stop can be one press away on a phone.
const ON_ITS_WAY: ReadonlySet<Run["state"]> = new Set(["preparing", "running", "delivering", "merging"]);

const BUTTON = "text-body aria-disabled:cursor-not-allowed aria-disabled:text-muted";

// Why the server or the runner would refuse to stop it now.
function useStopRefusal(run: Run): string | null {
  const machineOnline = useFeed((s) => (run.machine_id ? s.machines[run.machine_id]?.online === true : false));
  return stopRefusal(run, machineOnline);
}

// The actions on a run that works. In a header of one row the reason of one that is off is a tooltip: a line of its own
// would move the page when the run changes its state.
export function RunActions({ run, stop = true, compact = false }: { run: Run; stop?: boolean; compact?: boolean }) {
  const interrupt = useMutation({ mutationFn: () => interruptRun(run.id) });
  const blocked = useRunnerRefusal(run, "interrupt");
  const reasonId = useId();
  const showInterrupt = run.state === "running";
  const showStop = stop && !isFinal(run.state);
  const stopBlocked = useStopRefusal(run);
  const stopReasonId = useId();
  const reason = compact ? "sr-only" : "text-right text-body text-muted";
  if (!showInterrupt && !showStop) return null;
  return (
    <div className={cn("flex shrink-0 flex-col items-end gap-1", compact ? cn("max-sm:order-4 max-sm:ml-auto", !ON_ITS_WAY.has(run.state) && run.state !== "needs_input" && "max-sm:hidden") : "max-w-64 max-sm:max-w-40")}>
      <div className="flex items-center gap-2">
        {showInterrupt && (
          <Hint side="bottom" text={compact ? blocked : null}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn(BUTTON, compact && "max-sm:hidden")}
              onClick={() => {
                if (!interrupt.isPending && blocked === null) interrupt.mutate();
              }}
              aria-disabled={interrupt.isPending || blocked !== null}
              aria-describedby={blocked !== null ? reasonId : undefined}
            >
              {interrupt.isPending && <SpinnerIcon size={14} />}
              Interrupt
            </Button>
          </Hint>
        )}
        {showStop && <StopRun run={run} reasonId={stopReasonId} hint={compact} />}
      </div>
      {showInterrupt && blocked !== null && (
        <span id={reasonId} className={reason}>
          {blocked}
        </span>
      )}
      {showStop && stopBlocked !== null && (
        <span id={stopReasonId} className={reason}>
          {stopBlocked}
        </span>
      )}
      {interrupt.error && (
        <MarkedLine kind="failed" role="alert">
          {interrupt.error.message}
        </MarkedLine>
      )}
    </div>
  );
}

// The words of a refusal stand beside the button, in the element that reasonId names.
export function StopRefusal({ run, id }: { run: Run; id: string }) {
  const blocked = useStopRefusal(run);
  return blocked === null ? null : (
    <span id={id} className="text-body text-muted">
      {blocked}
    </span>
  );
}

// The only way to end a run. The question names what is lost; Cancel has the focus.
export function StopRun({ run, label = "Stop", reasonId, hint = false }: { run: Run; label?: string; reasonId: string; hint?: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const stopButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  // The second click of a double click on Stop lands on the overlay; without this it moves the focus off Cancel.
  useEffect(() => {
    if (!confirming) return;
    const keepFocus = (e: MouseEvent) => {
      if (e.target instanceof Node && !dialog.current?.contains(e.target)) e.preventDefault();
    };
    document.addEventListener("mousedown", keepFocus, true);
    return () => document.removeEventListener("mousedown", keepFocus, true);
  }, [confirming]);
  // A second activation before React renders the pending state must not send a second request.
  const stopSent = useRef(false);
  const stop = useMutation({
    mutationFn: () => stopRun(run.id),
    onSuccess: () => setConfirming(false),
    onSettled: () => {
      stopSent.current = false;
    },
  });
  const blocked = useStopRefusal(run);
  const confirmReasonId = useId();
  const prompt = run.kind === "prompt";
  const answered = prompt && run.state === "to_evaluate";
  return (
    <AlertDialog
      open={confirming}
      onOpenChange={(open) => {
        setConfirming(open);
        if (!open) stop.reset();
      }}
    >
      <Hint side="bottom" text={hint ? blocked : null}>
        <Button
          ref={stopButton}
          type="button"
          variant="outline"
          size="sm"
          className={BUTTON}
          // Only opens: a second click or Enter never closes the dialog or confirms, so a double press is harmless.
          onClick={() => {
            if (blocked === null) setConfirming(true);
          }}
          aria-disabled={blocked !== null}
          aria-describedby={blocked !== null ? reasonId : undefined}
          aria-haspopup="dialog"
        >
          {label}
        </Button>
      </Hint>
      <AlertDialogContent
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          stopButton.current?.focus();
        }}
        ref={dialog}
        className="sm:max-w-md"
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{answered ? "End this run for good?" : "Stop this run for good?"}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-left">
              <p>
                {run.state === "queued"
                  ? `The run leaves the queue and ${prompt ? "ends" : "becomes Discarded"}. It never starts.`
                  : run.state === "merging"
                    ? `The server asks for no merge any more, and the run becomes Discarded. A merge that already began cannot be taken back: check the ${changeRequestWords(run.forge).long} on the forge.`
                    : answered
                      ? "The session and the run end. The answer and the history of the run stay."
                      : prompt
                        ? "The session and the run end."
                        : run.plan === true && (run.stage === undefined || run.stage === "prepare")
                          ? "No code is written yet. The run ends as Discarded, and the plan stays readable."
                          : "The session ends and the run becomes Discarded. Nothing of it is delivered."}
              </p>
              <p>{answered ? "A run that ended takes no more messages." : "The history of the run stays. A stopped run cannot be started again."}</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {blocked !== null && (
          <p id={confirmReasonId} className="text-body text-fg">
            {blocked}
          </p>
        )}
        {stop.error && (
          <MarkedLine kind="failed" role="alert">
            {stop.error.message}
          </MarkedLine>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">Cancel</AlertDialogCancel>
          <Button
            type="button"
            variant="destructive"
            className="aria-disabled:cursor-not-allowed aria-disabled:text-muted"
            onClick={() => {
              if (stopSent.current || stop.isPending || blocked !== null) return;
              stopSent.current = true;
              stop.mutate();
            }}
            aria-disabled={stop.isPending || blocked !== null}
            aria-describedby={blocked !== null ? confirmReasonId : undefined}
          >
            {stop.isPending && <SpinnerIcon size={14} />}
            {answered ? "End the run" : "Stop run"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
