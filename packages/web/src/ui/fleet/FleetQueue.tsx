import { ticketLabel, type Machine, type Run } from "@brt/protocol";
import { useState, type ReactNode } from "react";
import { otherAgent } from "../../agents/title.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { queueAction } from "../../fleet/queue-action.ts";
import { firstLine, sentence } from "../../format.ts";
import { runHref } from "../../route.ts";

const WAIT_CUT = 5;

export function runTitle(run: Run): ReactNode {
  const ticket = run.kind === "ticket" && run.ticket ? ticketLabel(run.ticket) : null;
  const text = run.prompt ? firstLine(run.prompt) : run.kind === "ticket" ? (run.ticket_title ?? "") : run.id;
  return (
    <>
      {ticket && <span className="mr-0.5 font-medium text-muted">{ticket}{" "}</span>}
      <bdi>{text}</bdi>
    </>
  );
}

// The runs that wait for a slot, in the order the scheduler serves them, each with its reason.
export function Waiting({ runs: queued, machines }: { runs: readonly Run[]; machines: readonly Machine[] }) {
  const [all, setAll] = useState(false);
  const [how, setHow] = useState(false);
  const shown = all || queued.length <= WAIT_CUT + 1 ? queued : queued.slice(0, WAIT_CUT);
  return (
    <section aria-labelledby="fleet-queue" data-testid="fleet-queue" className="min-w-0 bg-floor px-6 py-6 max-sm:px-4 max-lg:py-4 lg:col-start-1 lg:row-span-2 lg:row-start-1">
      <h2 id="fleet-queue" className="text-lead font-extrabold">
        {queued.length === 0 ? "No run waits for a slot" : `${queued.length} ${queued.length === 1 ? "run waits" : "runs wait"} for a slot`}
      </h2>
      {queued.length > 0 && (
        <ul className="mt-3 divide-y divide-line border-t border-line">
          {shown.map((r) => {
            const action = queueAction(r, machines);
            return (
              <li key={r.id} className="py-2.5">
                <a href={runHref(r.id)} className="block rounded-sm text-body hover:bg-hover focus-visible:-outline-offset-2">
                  <span className="line-clamp-2 font-semibold [overflow-wrap:anywhere] text-ink">{runTitle(r)}</span>
                  {otherAgent(r) !== null && (
                    <span className="block text-muted">
                      <span className="sr-only">Agent </span>
                      {otherAgent(r)}
                    </span>
                  )}
                  <span className="mt-0.5 block [overflow-wrap:anywhere] text-fg">
                    <IsolatedText value={sentence(r.queued_reason ?? "waiting for a machine")} />
                  </span>
                </a>
                {action && (
                  <a href={action.href} className="link mt-0.5 inline-block text-body [overflow-wrap:anywhere]">
                    {action.label}
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {queued.length > WAIT_CUT + 1 && (
        <Button type="button" variant="link" size="xs" className="mt-1 px-0 text-body" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : `Show ${queued.length - WAIT_CUT} more`}
        </Button>
      )}
      <Disclosure label="How the queue works" open={how} onOpenChange={setHow} className="mt-3">
        <div className="space-y-2 text-body text-muted">
          <Sentence>Runs get a machine by priority, then oldest first. The machine must be online, enabled, not draining, have the repo and every label of the run, and have a free slot. A run limit of a repo or project in Settings counts too.</Sentence>
          <Sentence>A run uses a slot while it is preparing, running or delivering. Runs that wait for you (To evaluate, Needs attention) and terminal sessions use no slot. Only the slots of online, enabled machines count.</Sentence>
        </div>
      </Disclosure>
    </section>
  );
}
