import { useMemo } from "react";
import { EmptyState } from "../../components/app/empty-state.tsx";
import { Section } from "../../components/app/section.tsx";
import { Button } from "../../components/ui/button.tsx";
import type { FeedEvent } from "../../feed/feed-event.ts";
import { buildDenials, denialsAsText, type Denial } from "../../transcript/denials.ts";
import { useCopied } from "../shared/use-copied.ts";

// Day and time in the browser's zone; the copied text keeps the exact time of the event.
const timeOf = (ts: string): string => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

function byTool(denials: readonly Denial[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const d of denials) counts.set(d.tool, (counts.get(d.tool) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// What the runner refused. A security view: the summary sits on top of the full list, never in its place.
export function DenialsPanel({ events }: { events: readonly FeedEvent[] }) {
  const denials = useMemo(() => buildDenials(events), [events]);
  const tools = useMemo(() => byTool(denials), [denials]);
  const [copied, copy] = useCopied();

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="denials">
      <div className="w-full max-w-5xl px-6 py-6 max-sm:px-4 min-[1680px]:max-w-[100rem]">
        {denials.length === 0 ? (
          <EmptyState className="px-0 py-0 text-left [&>div]:mx-0 [&>div]:max-w-prose" title="No denials" body="The policy refused no tool call in this run. A refused call shows here with what was asked and why." />
        ) : (
          <Section
            title={`${denials.length} tool ${denials.length === 1 ? "call was" : "calls were"} denied by the policy`}
            description={
              <span data-testid="denials-by-tool">
                {tools.map(([tool, n], i) => (
                  <span key={tool}>
                    {i > 0 && ", "}
                    <span className="font-medium text-fg">{tool}</span> <span className="tabular-nums">{n}</span>
                  </span>
                ))}
              </span>
            }
            actions={
              <Button type="button" variant="outline" size="sm" onClick={() => void copy(denialsAsText(denials))} aria-label="Copy the list of denials as text">
                {copied ? "Copied" : "Copy as text"}
              </Button>
            }
          >
            <ul className="divide-y divide-line rounded-lg border border-line bg-surface px-5 max-sm:px-4">
              {denials.map((d) => (
                <li key={d.key} className="py-4 text-body" data-testid="denial">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-semibold text-ink">{d.tool}</span>
                    <span className="text-muted">{d.agent}</span>
                    <time dateTime={d.ts} className="text-count text-muted tabular-nums">
                      {timeOf(d.ts)}
                    </time>
                  </p>
                  {d.command !== "" ? (
                    <pre className="mt-1.5 rounded-md bg-raised px-3 py-2 font-mono text-body break-all whitespace-pre-wrap text-fg">{d.command}</pre>
                  ) : (
                    <p className="mt-1.5 text-muted">The command was not recorded.</p>
                  )}
                  <p className="mt-1.5 text-fg">
                    <span className="font-medium">Reason: </span>
                    <span>{d.reason}</span>
                  </p>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>
    </div>
  );
}
