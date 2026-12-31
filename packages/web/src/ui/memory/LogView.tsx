import { MEMORY_LIMITS } from "@brt/protocol";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { fetchMemoryLog, type MemoryLogLine, type MemoryScopeRef } from "../../api.ts";
import { EmptyState, ListSkeleton } from "../../components/app/empty-state.tsx";
import { FilterChip, Toolbar } from "../../components/app/toolbar.tsx";
import { Button } from "../../components/ui/button.tsx";
import { actionLabel, actorLabel, isMarkAction, logDetail, scopeKey, scopeName, scopeNoun } from "../../memory/model.ts";
import { runHref } from "../../route.ts";
import { cn } from "../../lib/utils.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";
import { exactTime } from "./NodePanel.tsx";

const LOG_GRID = "grid grid-cols-2 items-baseline gap-x-4 gap-y-1 md:grid-cols-[10.5rem_minmax(0,12rem)_minmax(0,1fr)_minmax(0,14rem)]";

// The audit log of one repo or workspace. It holds no node text: the server sends ids, actions, times and field names.
export function LogView({ scope, node, onNode, onClearNode }: { scope: MemoryScopeRef; node: string | null; onNode: (id: string) => void; onClearNode: () => void }) {
  // The runs that saw notes can be many lines; hiding them is asked from the server, so a page is never empty.
  const [showServed, setShowServed] = useState(true);
  const query = useInfiniteQuery({
    queryKey: ["memory", scopeKey(scope), "log", node, showServed],
    queryFn: ({ pageParam }) =>
      fetchMemoryLog(scope, { limit: MEMORY_LIMITS.pageMax, ...(node ? { node } : {}), ...(showServed ? {} : { served: false }), ...(pageParam !== undefined ? { before: pageParam } : {}) }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.next_before ?? undefined,
  });
  const entries = query.data?.pages.flatMap((p) => p.entries) ?? [];

  return (
    <div className="space-y-3">
      <p className="text-body text-muted">
        Every change to the memory of {scopeNoun(scope)} <span className="font-mono">{scopeName(scope)}</span>, newest first. The log never holds the words of a note, and nothing removes a line.
      </p>
      <Toolbar label="Log filter">
        {node && (
          <FilterChip label="Show the log of every note" onRemove={onClearNode}>
            Only note <span className="font-mono">{node}</span>
          </FilterChip>
        )}
        {showServed ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setShowServed(false)}>
            Hide the runs that saw notes
          </Button>
        ) : (
          <FilterChip label="Show the runs that saw notes again" onRemove={() => setShowServed(true)}>
            Only the changes of people
          </FilterChip>
        )}
      </Toolbar>
      {query.error && <Notice>Could not load the log: {query.error.message}</Notice>}
      {query.isPending ? (
        <ListSkeleton rows={4} label="Loading the log" />
      ) : entries.length === 0 && !query.error ? (
        <EmptyState title="Nothing in the log yet" body="A line appears when a person switches memory on or off, or adds, edits, retires, restores or deletes a note, and when a run gets a note in its prompt." />
      ) : entries.length > 0 ? (
        <div className="border-y border-line">
          <div aria-hidden="true" className={cn(LOG_GRID, "border-b border-line py-2 text-body text-muted")}>
            <span>When</span>
            <span>What</span>
            <span>Note</span>
            <span>Who</span>
          </div>
          <ol className="divide-y divide-line" aria-label="Memory log">
            {entries.map((e) => (
              <LogRow key={e.seq} entry={e} onNode={onNode} />
            ))}
          </ol>
        </div>
      ) : null}
      {query.hasNextPage && (
        <Button type="button" variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {query.isFetchingNextPage && <SpinnerIcon size={14} />}
          Show older lines
        </Button>
      )}
    </div>
  );
}

function LogRow({ entry: e, onNode }: { entry: MemoryLogLine; onNode: (id: string) => void }) {
  const detail = logDetail(e);
  const run = (e.action === "served" || isMarkAction(e.action)) && typeof e.detail.run_id === "string" ? e.detail.run_id : undefined;
  return (
    <li className={cn(LOG_GRID, "py-2.5 text-body", e.action === "served" && "bg-raised")} data-action={e.action}>
      <time dateTime={e.at} className="text-count text-muted tabular-nums">
        {exactTime(e.at)}
      </time>
      <span className="min-w-0">
        <span className={cn("block truncate", e.action === "deleted" ? "font-medium text-failed" : e.action === "served" ? "text-muted" : "font-medium text-fg")}>{actionLabel(e.action)}</span>
        {run !== undefined ? (
          <span className="block truncate text-body text-muted">
            <a href={runHref(run)} className="font-mono link">
              {run}
            </a>
            {detail && ` · ${detail}`}
          </span>
        ) : (
          detail && <span className="block truncate text-body text-muted">{detail}</span>
        )}
      </span>
      <span className="min-w-0 truncate">
        {e.node_id ? (
          <Button type="button" variant="link" size="xs" className="h-auto max-w-full px-0 font-mono" aria-label={`Show the log of note ${e.node_id}`} onClick={() => onNode(e.node_id ?? "")}>
            <span className="truncate">{e.node_id}</span>
          </Button>
        ) : (
          <span className="text-muted">the switch</span>
        )}
      </span>
      <span className="min-w-0 truncate text-muted">{actorLabel(e.actor, e.user)}</span>
    </li>
  );
}
