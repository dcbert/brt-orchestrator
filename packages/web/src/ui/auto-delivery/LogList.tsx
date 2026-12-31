import { useInfiniteQuery } from "@tanstack/react-query";
import { fetchAutoDeliveryLog, type AutoDeliveryLogTarget } from "../../api.ts";
import { actorText, exactTime, logFieldText, logValue } from "../../auto-delivery/settings-model.ts";
import { isolate } from "../../auto-delivery/text.ts";
import { Button } from "../../components/ui/button.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";
import { Block } from "./Conditions.tsx";

// The change log of one repo, workspace or project, newest first. Loaded only while its part is open.
export function AutoDeliveryLog({ target, label = target.name, version, open }: { target: AutoDeliveryLogTarget; label?: string; version: string; open: boolean }) {
  const query = useInfiniteQuery({
    queryKey: ["auto-delivery", "log", target.scope, target.name, version],
    queryFn: ({ pageParam }) => fetchAutoDeliveryLog(target, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.next_before ?? undefined,
    enabled: open,
    staleTime: 0,
  });
  const entries = query.data?.pages.flatMap((p) => p.entries) ?? [];
  return (
    <Block title="Log">
      <p className="text-body text-muted">Who: the short id of the browser login and the name the person typed. Nobody checks that name.</p>
      {query.error && <Notice>Could not load the log: {query.error.message}</Notice>}
      {query.isPending && open ? (
        <p className="flex items-center gap-2 text-body text-muted">
          <SpinnerIcon size={13} /> Loading the log…
        </p>
      ) : entries.length === 0 && !query.error ? (
        <p className="text-body text-muted">No change yet.</p>
      ) : entries.length > 0 ? (
        <ul className="divide-y divide-line border-y border-line" aria-label={`Log of ${label}`} data-testid="auto-log">
          {entries.map((e) => (
            <li key={e.seq} className="grid gap-x-4 py-2 text-body sm:grid-cols-[10rem_minmax(0,1fr)]">
              <span className="text-count text-muted tabular-nums">{exactTime(e.at)}</span>
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium text-fg">{logFieldText(e.field)}</span>: <span className="text-muted">{logValue(e.field, e.old_value)}</span> → <span className="text-fg">{logValue(e.field, e.new_value)}</span>
                <span className="block text-body text-muted">by {actorText(e.actor)}</span>
                {e.reason !== undefined && <span className="block text-body text-muted">Why: {isolate(e.reason, 400)}</span>}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {query.hasNextPage && (
        <Button type="button" variant="outline" size="sm" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          {query.isFetchingNextPage && <SpinnerIcon size={13} />}
          Show older changes
        </Button>
      )}
    </Block>
  );
}
