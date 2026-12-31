import { ticketLabel, type TicketLookupRequest, type TicketLookupResult } from "@brt/protocol";
import { useEffect, useState } from "react";
import { lookupTicket } from "../../api.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Mark } from "../../components/app/mark.tsx";

// How long the form waits after the last key press before it asks for the title.
export const LOOKUP_DELAY_MS = 400;

type Shown = { key: string } & ({ state: "loading" } | { state: "done"; result: TicketLookupResult } | { state: "error"; message: string });

export type LookupAnswer = { key: string; result: TicketLookupResult };

export const lookupKey = (request: TicketLookupRequest | null): string => (request === null ? "" : JSON.stringify(request));

const webLink = (url: string | undefined): string | undefined => (url !== undefined && /^https?:\/\//i.test(url) ? url : undefined);

// The title of the ticket under the issue field, before the run is queued. A machine reads it with its tracker;
// when none can, the line says so and the run can still start. `request` is null while the field holds no ticket.
// onResult gets each answer with the key of its request (lookupKey), and null as soon as the request changes.
export function TicketLookupLine({ request, onResult }: { request: TicketLookupRequest | null; onResult?: (answer: LookupAnswer | null) => void }) {
  const key = lookupKey(request);
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    onResult?.(null);
    if (request === null) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      setShown({ key, state: "loading" });
      lookupTicket(request, abort.signal).then(
        (result) => {
          if (abort.signal.aborted) return;
          setShown({ key, state: "done", result });
          onResult?.({ key, result });
        },
        (err: unknown) => {
          if (!abort.signal.aborted) setShown({ key, state: "error", message: err instanceof Error ? err.message : String(err) });
        },
      );
    }, LOOKUP_DELAY_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
    // `key` stands for `request`: a new object with the same fields asks nothing new.
  }, [key]);

  if (request === null || shown === null || shown.key !== key) return null;
  const label = ticketLabel({ number: request.ticket_number, key: request.ticket_key });
  const line = "mt-1.5 flex min-w-0 items-start gap-1.5 text-body";
  if (shown.state === "loading") {
    return (
      <span className={`${line} text-muted`} data-testid="ticket-lookup" data-status="loading">
        <SpinnerIcon size={12} className="mt-0.5 shrink-0" />
        Looking up {label}…
      </span>
    );
  }
  if (shown.state === "error") {
    return (
      <span className={`${line} text-muted`} data-testid="ticket-lookup" data-status="error">
        The title could not be looked up: {shown.message} The run can still start.
      </span>
    );
  }
  const { result } = shown;
  if (result.status === "found") {
    const url = webLink(result.url);
    return (
      <span className={`${line} flex-wrap text-fg`} data-testid="ticket-lookup" data-status="found">
        <span className="font-mono text-muted">{label}</span>
        {url !== undefined ? (
          <a href={url} target="_blank" rel="noreferrer" className="min-w-0 break-words hover:underline">
            {result.title}
          </a>
        ) : (
          <span className="min-w-0 break-words">{result.title}</span>
        )}
        <span className="text-muted" data-testid="ticket-lookup-machine">
          read by machine <span className="font-mono">{result.machine_id}</span>
        </span>
      </span>
    );
  }
  if (result.status === "not_found") {
    return (
      <span className={`${line} gap-2 text-fg`} data-testid="ticket-lookup" data-status="not_found" role="status">
        <Mark kind="need" className="mt-[3px]" />
        <span>{result.message}. Check the number or key; the run can still start.</span>
      </span>
    );
  }
  return (
    <span className={`${line} text-muted`} data-testid="ticket-lookup" data-status={result.status}>
      {result.message}
    </span>
  );
}
