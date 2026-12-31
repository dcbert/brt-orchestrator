import type { Run } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { claimRun, HttpError, releaseRun } from "../../api.ts";
import { needsYou } from "../../board/model.ts";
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
import { agoLong } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { claimantText } from "../../people/model.ts";
import { ApiErrorLine } from "../evaluate/shared.tsx";
import { SpinnerIcon } from "./icons.tsx";
import { useAuth } from "./useAuth.ts";

// A run that waits no more has no claim, also when an older server left one on it.
const openClaim = (run: Run) => (needsYou(run.state) ? run.claimed_by : undefined);

const errorText = (error: Error): string => (error instanceof HttpError && error.status === 404 ? "The server has no such run, or it is older than this page and keeps no claims." : error.message);

// Who looks at a run, in a list. short: only the id, which is the part that is never the same for two users.
export function ClaimMark({ run, short = false, className }: { run: Run; short?: boolean; className?: string }) {
  const { user } = useAuth();
  const claim = openClaim(run);
  if (claim === undefined) return null;
  const mine = claim.user === user?.id;
  return (
    <span className={cn("inline-flex min-w-0 text-body text-muted", className)} data-testid="claim-mark">
      {short ? (
        <>
          <span className="truncate" aria-hidden="true">
            {mine ? "you look" : `${claim.user} looks`}
          </span>
          <span className="sr-only">{mine ? "You look at this" : `${claimantText(claim)} looks at this`}</span>
        </>
      ) : (
        <span className="min-w-0 [overflow-wrap:anywhere]">{mine ? "You look at this" : `${claimantText(claim)} looks at this`}</span>
      )}
    </span>
  );
}

/**
 * Who looks at a run that waits, and the way to say so. It is a sign for other people: every action on the run stays
 * possible for everybody. The new claim comes with the feed, so an answer that is late cannot show an older owner.
 */
export function ClaimLine({ run, now }: { run: Run; now: number }) {
  const { user } = useAuth();
  const [asked, setAsked] = useState<{ user: string; text: string } | null>(null);
  // The run stopped waiting under the open question.
  const [ended, setEnded] = useState(false);
  const takeOver = useRef<HTMLButtonElement>(null);
  const answered = useRef(false);
  const line = useRef<HTMLParagraphElement>(null);
  const claim = openClaim(run);
  const change = useMutation({
    mutationFn: (what: { release: true } | { takeOver: string | undefined }) => ("release" in what ? releaseRun(run.id) : claimRun(run.id, what.takeOver === undefined ? {} : { take_over: what.takeOver })),
    // Also after a refusal: the question names an owner who is not the owner any more. The button that was pressed goes
    // away, so the keyboard goes to this line; after a question the closing dialog puts it there.
    onSettled: () => {
      answered.current = true;
      setAsked(null);
      line.current?.focus();
    },
  });
  const waits = needsYou(run.state);
  if (!waits && asked !== null) {
    setAsked(null);
    setEnded(true);
  }
  if (waits && ended) setEnded(false);
  if (!waits && (ended || asked !== null)) {
    return (
      <p ref={line} tabIndex={-1} role="status" className="rounded-sm text-body text-muted" data-testid="claim-ended">
        This run no longer waits for a person, so there is nothing to take over.
      </p>
    );
  }
  if (!waits || (claim === undefined && user === undefined)) return null;
  const mine = claim !== undefined && claim.user === user?.id;
  const send = (what: Parameters<typeof change.mutate>[0]) => {
    if (!change.isPending) change.mutate(what);
  };
  const button = (label: string, onClick: () => void, ref?: typeof takeOver) => (
    <Button key={label} ref={ref} type="button" variant="outline" size="xs" onClick={onClick} disabled={change.isPending}>
      {change.isPending && <SpinnerIcon size={12} />}
      {label}
    </Button>
  );
  return (
    <div data-testid="claim-line">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p ref={line} tabIndex={-1} role="status" className="min-w-0 rounded-sm text-body [overflow-wrap:anywhere]">
          {claim === undefined ? (
            <span className="text-muted">Nobody has said that they look at this run.</span>
          ) : (
            <>
              <span className="font-medium text-fg">{mine ? "You look at this run" : `${claimantText(claim)} looks at this run`}</span>
              <span className="text-muted">
                . Claimed {agoLong(claim.at, now)}.{!mine && " You can still decide."}
              </span>
            </>
          )}
        </p>
        {user !== undefined &&
          (claim === undefined
            ? button("I look at this", () => send({ takeOver: undefined }))
            : mine
              ? button("Release", () => send({ release: true }))
              : button("Take over", () => (change.reset(), (answered.current = false), setAsked({ user: claim.user, text: claimantText(claim) })), takeOver))}
      </div>
      {change.error !== null && asked === null && <ApiErrorLine message={errorText(change.error)} />}
      {asked !== null && (
        <AlertDialog open onOpenChange={(open) => !open && setAsked(null)}>
          <AlertDialogContent
            aria-modal="true"
            className="bg-raised"
            data-testid="take-over"
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              (answered.current ? line.current : (takeOver.current ?? line.current))?.focus();
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="[overflow-wrap:anywhere]">Take over from {asked.text}?</AlertDialogTitle>
              <AlertDialogDescription>They may be reading this run now. After this, every page shows that you look at it. Nothing they wrote is sent or lost.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel variant="ghost">Cancel</AlertDialogCancel>
              <Button type="button" onClick={() => send({ takeOver: asked.user })} disabled={change.isPending}>
                {change.isPending && <SpinnerIcon size={14} />}
                Take over
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
