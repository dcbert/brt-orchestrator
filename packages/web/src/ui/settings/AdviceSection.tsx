import { ADVICE_RULES, adviceRuleOn, type AdviceKey, type AdviceSettings } from "@brt/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { fetchAdviceLog, showAdviceAgain } from "../../api.ts";
import { ADVICE_LOG_QUERY } from "../../advice/use-advice.ts";
import { toggleAdvice } from "../../advice/settings.ts";
import { cleanText } from "../../auto-delivery/text.ts";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { Section } from "../../components/app/section.tsx";
import { UntrustedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { relativeTime } from "../../format.ts";
import { useNow } from "../../feed/react.tsx";
import { Notice } from "../shared/Notice.tsx";

const NAMES = new Map(ADVICE_RULES.flatMap(({ rules }) => rules.map((r) => [r.id, r.name] as const)));
const NONE = { shown: 0, accepted: 0, dismissed: 0, expired: 0 };

// The switches are part of the form and wait for Save. "Show again" is stored at once.
export function AdviceSection({ draft, base, disabled, onChange }: { draft: AdviceSettings | undefined; base: AdviceSettings | undefined; disabled: boolean; onChange: (next: AdviceSettings | undefined) => void }) {
  const now = useNow(60_000);
  const client = useQueryClient();
  const log = useQuery({ queryKey: ADVICE_LOG_QUERY, queryFn: fetchAdviceLog, retry: false });
  const again = useMutation({ mutationFn: (key: AdviceKey) => showAdviceAgain(key), onSettled: () => client.invalidateQueries({ queryKey: ADVICE_LOG_QUERY }) });
  const allOn = draft?.enabled ?? true;
  const [choosing, setChoosing] = useState(false);
  return (
    <Section title="Suggestions" description="One hint on a page, from fixed rules over your runs and machines. It changes nothing by itself.">
      <div className="flex items-center gap-3">
          <Switch id="advice-all" checked={allOn} disabled={disabled} onCheckedChange={(on) => onChange(toggleAdvice(draft, base, null, on))} />
          <Label htmlFor="advice-all" className="text-body font-normal text-fg">
            Show suggestions
          </Label>
      </div>
      {log.error && (
        <Notice live={false} tone="warning">
          Could not load the counts and the hidden suggestions: {log.error.message} Without them no page shows a suggestion.
        </Notice>
      )}
      <Disclosure label="Choose" open={choosing} onOpenChange={setChoosing}>
        <div className="space-y-4">
        <div className="divide-y divide-line border-y border-line">
        {ADVICE_RULES.map(({ page, rules }) => (
          <ul key={page} className="divide-y divide-line" aria-label={`Rules of the page ${page}`}>
            {rules.map((rule) => {
              const id = `advice-${rule.id}`;
              const n = log.data?.counts[rule.id] ?? NONE;
              return (
                <li key={rule.id} className="flex items-start gap-3 py-3">
                  <Switch
                    id={id}
                    className="mt-0.5"
                    checked={adviceRuleOn(draft === undefined ? undefined : { ...draft, enabled: true }, rule.id)}
                    disabled={disabled || !allOn}
                    aria-describedby={`${id}-counts`}
                    onCheckedChange={(on) => onChange(toggleAdvice(draft, base, rule.id, on))}
                  />
                  <div className="min-w-0">
                    <Label htmlFor={id} className="text-body leading-snug font-normal text-fg">
                      {rule.name}
                    </Label>
                    <p id={`${id}-counts`} className="mt-1 text-body text-muted tabular-nums">
                      {page}
                      {!allOn && " · off with all suggestions"}
                      {log.data !== undefined && (n.shown === 0 ? " · never shown" : ` · shown ${n.shown}, used ${n.accepted}, not useful ${n.dismissed}, no answer ${n.expired}`)}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        ))}
      </div>
        {log.data !== undefined && !log.error && (
          <div className="space-y-2">
            <p className="text-body text-muted">
              The same suggestion for the same repo or workspace counts once. {log.data.dismissed.length === 0 ? "No suggestion is hidden." : "Hidden with “Not useful”:"}
            </p>
            {log.data.dismissed.length > 0 && (
              <ul className="divide-y divide-line border-y border-line" aria-label="Hidden suggestions">
                {log.data.dismissed.map((d) => (
                  <li key={`${d.rule} ${d.subject}`} className="flex items-center justify-between gap-4 py-3">
                    <div className="min-w-0">
                      <p className="text-body break-words text-fg">
                        <UntrustedText value={d.subject} />
                      </p>
                      <p className="mt-0.5 text-body break-words text-muted">
                        {NAMES.get(d.rule) ?? d.rule} · {relativeTime(d.at, now)}
                      </p>
                    </div>
                    <Button type="button" variant="outline" size="sm" className="text-body" disabled={again.isPending} aria-label={`Show again: ${NAMES.get(d.rule) ?? d.rule}, ${cleanText(d.subject)}`} onClick={() => again.mutate({ rule: d.rule, subject: d.subject })}>
                      Show again
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {again.error && <Notice>{again.error.message}</Notice>}
          </div>
        )}
        </div>
      </Disclosure>
    </Section>
  );
}
