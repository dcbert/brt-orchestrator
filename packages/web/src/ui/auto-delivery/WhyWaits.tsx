import type { DecisionCheck, EvidencePack, Run } from "@brt/protocol";
import { useId, useMemo, useState } from "react";
import { checkLabel, decisionView, packFileName, reasonText, RUNNER_CLAIMED, type ReasonContext } from "../../auto-delivery/decision.ts";
import { RESULT_HELD, RESULT_PERSON, RESULT_WOULD_QUALIFY } from "../../auto-delivery/model.ts";
import { Mark } from "../../components/app/mark.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { AUTO_DELIVERY_SETTINGS_HREF } from "../../route.ts";

// The recorded delivery decision of a run that waits, in words. Evidence only: the decision bar and its buttons are as
// for every run. The pack carries a decision only for the tree and the gate round on screen.
export function WhyWaits({ run, pack }: { run: Run; pack: EvidencePack }) {
  const decision = pack.delivery_decision;
  const [open, setOpen] = useState(false);
  const headingId = useId();
  const view = useMemo(() => (decision === undefined ? null : decisionView(decision)), [decision]);
  const ctx = useMemo<ReasonContext>(() => ({ fileName: packFileName(pack) }), [pack]);
  if (run.state !== "to_evaluate" || view === null) return null;
  const summary =
    view.kind === "error"
      ? `${RESULT_PERSON}: the decision could not be computed (${view.error}).`
      : view.kind === "would_qualify"
        ? view.shadow
          ? RESULT_WOULD_QUALIFY
          : RESULT_HELD
        : view.stops === 0
          ? `${RESULT_PERSON}.`
          : `${RESULT_PERSON}: ${view.stops} of ${view.checks.length} checks stop automatic delivery.`;
  return (
    <section aria-labelledby={headingId} className="space-y-2" data-testid="why-waits">
      <h2 id={headingId} className="text-title font-bold text-ink">
        Why this run waits for you
      </h2>
      <p className="text-body text-fg" data-testid="why-waits-result">
        {summary}
      </p>
      {view.kind !== "error" && view.checks.length > 0 && (
        <Disclosure label={`Show the ${view.checks.length} checks`} open={open} onOpenChange={setOpen} testId="why-waits-checks">
          <ul className="divide-y divide-line border-y border-line" aria-label="Checks of the delivery decision">
            {view.checks.map((check) => (
              <CheckRow key={check.id} check={check} ctx={ctx} />
            ))}
          </ul>
          <p className="mt-2 text-body text-muted">
            The server decided from stored facts; no model took part. Checks marked “the runner's report” rest on what the runner of the machine reported. See the{" "}
            <a className="link" href={AUTO_DELIVERY_SETTINGS_HREF}>
              automatic delivery settings
            </a>
            .
          </p>
        </Disclosure>
      )}
    </section>
  );
}

// value: what the check was decided on, when the caller knows it.
export function CheckRow({ check, ctx, value = null }: { check: DecisionCheck; ctx: ReasonContext; value?: string | null }) {
  const reasons = check.reasons.map((r) => reasonText(r, ctx));
  const notes = (check.notes ?? []).map((r) => reasonText(r, ctx));
  return (
    <li className="py-2 text-body" data-testid={`check-${check.id}`} data-ok={check.ok}>
      <p className="flex flex-wrap items-center gap-x-2">
        <Mark kind={check.ok ? "past" : "hold"} />
        <span className="font-medium text-fg">{checkLabel(check.id)}</span>
        <span className={check.ok ? "text-muted" : "font-semibold text-ink"}>{check.ok ? "Passed" : "Stops"}</span>
        {RUNNER_CLAIMED.has(check.id) && <span className="text-body text-muted">the runner's report</span>}
      </p>
      {value !== null && <p className="text-body text-muted [overflow-wrap:anywhere]">{value}</p>}
      {reasons.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
          {reasons.map((text, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">
              {text}
            </li>
          ))}
          {check.reasons_left_out !== undefined && <li>and {check.reasons_left_out} more</li>}
        </ul>
      )}
      {notes.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-body text-muted" aria-label="Notes that do not stop">
          {notes.map((text, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">
              Note: {text}
            </li>
          ))}
          {check.notes_left_out !== undefined && <li>and {check.notes_left_out} more notes</li>}
        </ul>
      )}
    </li>
  );
}
