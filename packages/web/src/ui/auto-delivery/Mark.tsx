import { useMemo, useRef, useState } from "react";
import { stopAutoDelivery } from "../../api.ts";
import { inShell, markState, markText, markWords, mayMerge, quietText, UNKNOWN_STATE, type MarkState } from "../../auto-delivery/model.ts";
import { Button } from "../../components/ui/button.tsx";
import { useFeed, useFeedStore } from "../../feed/react.tsx";
import { cn } from "../../lib/utils.ts";
import { AUTO_DELIVERY_SETTINGS_HREF } from "../../route.ts";
import { useAuth } from "../shared/useAuth.ts";
import { useStaleSince } from "../shell/StatusLine.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";

export function useMark(): MarkState {
  const settings = useFeed((s) => s.settings?.auto_delivery);
  const projects = useFeed((s) => s.settings?.projects);
  const { required } = useAuth();
  return useMemo(() => markState(settings, required, projects), [settings, required, projects]);
}

// Stop needs nothing: one request, and a second activation before the answer sends nothing. The mark says stopped only
// once the server answered so; a failed stop stays on screen until a retry works or the person dismisses it.
function useStop() {
  const store = useFeedStore();
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stop = () => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    stopAutoDelivery()
      .then((state) => {
        setError(null);
        const current = store.getState().settings;
        if (current) store.setSettings({ ...current, auto_delivery: state.auto_delivery });
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        sending.current = false;
        setPending(false);
      });
  };
  return { stop, pending, error, dismiss: () => setError(null) };
}

function StopFailed({ error, pending, onRetry, onDismiss }: { error: string; pending: boolean; onRetry: () => void; onDismiss: () => void }) {
  return (
    <div role="alert" className="space-y-1.5 text-body text-failed" data-testid="stop-failed">
      <p>
        <span className="font-medium">Stop failed: automatic delivery is still on.</span> <UntrustedText value={error} max={160} />
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button type="button" variant="outline" size="xs" className="text-body" onClick={onRetry} disabled={pending}>
          Try the stop again
        </Button>
        <Button type="button" variant="ghost" size="xs" className="text-body" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}

// A safety fact, under the top bar of every page while it matters there (see inShell) and always in the runs panel:
// words, never folded, never animated, and the stop is one click. Absent while nothing is on.
export function AutoDeliveryMark({ panel = false }: { panel?: boolean }) {
  const mark = useMark();
  const mode = useFeed((s) => s.autoDeliveryMode);
  const stale = useStaleSince(useFeed((s) => s.status === "live" && s.ready)) !== null;
  const words = markWords(mark, mode);
  const { stop, pending, error, dismiss } = useStop();
  if (mark.kind === "none" || !(panel || error !== null || inShell(mark, mode, stale))) return null;
  const stopped = mark.kind === "stopped";
  const quiet = !stale && !stopped && !mayMerge(mark, mode);
  return (
    <div
      className="shrink-0 border-t border-line bg-floor px-6 py-1.5 text-body max-sm:px-3"
      data-testid="auto-delivery-mark"
      data-mark={mark.kind}
      role="group"
      aria-label="Automatic delivery"
    >
      <div className="flex min-h-7 items-center gap-4 max-sm:gap-3">
        {/* One run of text, so that a phone needs two lines at most. */}
        <p className="min-w-0 flex-1 max-sm:text-count">
          <a href={AUTO_DELIVERY_SETTINGS_HREF} className={cn("text-ink hover:underline", !quiet && !stale && "font-semibold")} data-testid="mark-text">
            {stale ? UNKNOWN_STATE : quiet && (mark.kind === "on" || mark.kind === "inactive") ? quietText(mark, mode) : markText(mark)}
          </a>
          {!stopped && !quiet && !stale && (
            <span className="text-muted">
              <span aria-hidden="true">
                {" · "}
                {words.word}
              </span>
              <span className="sr-only">. {words.short}</span>
            </span>
          )}
        </p>
        {!stopped && (
          <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 max-sm:px-2" onClick={stop} disabled={pending} aria-label="Stop all automatic deliveries" data-testid="mark-stop">
            Stop all
          </Button>
        )}
      </div>
      {error !== null && !stopped && (
        <div className="pt-1 pb-1">
          <StopFailed error={error} pending={pending} onRetry={stop} onDismiss={dismiss} />
        </div>
      )}
    </div>
  );
}
