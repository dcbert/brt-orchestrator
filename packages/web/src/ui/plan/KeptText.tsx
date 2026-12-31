import { Button } from "../../components/ui/button.tsx";
import { typedOf, without, type PlanDrafts } from "../../plan/draft.ts";
import { useDraft } from "../evaluate/draft.ts";
import { Notice } from "../shared/Notice.tsx";

// Text typed for a plan that is not the one to decide any more: it was never sent, and stays until the person drops it.
export function KeptText({ runId, waiting, latest, decided = false }: { runId: string; waiting: number | undefined; latest: number; decided?: boolean }) {
  const [draft, change] = useDraft(runId);
  const drafts: PlanDrafts = draft.plan ?? {};
  const kept = Object.entries(drafts).flatMap(([number, entry]) => {
    const typed = Number(number) === waiting ? [] : typedOf(entry);
    return typed.length === 0 ? [] : [{ number, typed }];
  });
  return kept.map(({ number, typed }) => (
    <Notice key={number} tone="warning" live={false}>
      <div className="space-y-2" data-testid="kept-text">
        <p>
          {Number(number) < latest ? "There is a newer plan." : decided ? "This plan was already decided." : "A new plan was asked for."} What you typed for plan {number} was not sent:
        </p>
        <dl className="space-y-1.5">
          {typed.map((t, i) => (
            <div key={i}>
              <dt className="text-muted">
                <bdi>{t.label}</bdi>
              </dt>
              <dd className="whitespace-pre-wrap [overflow-wrap:anywhere] text-ink">{t.text}</dd>
            </div>
          ))}
        </dl>
        <Button type="button" variant="link" size="xs" className="px-0" onClick={() => change((now) => ({ plan: without(now.plan ?? {}, number) }))}>
          Discard this text
        </Button>
      </div>
    </Notice>
  ));
}
