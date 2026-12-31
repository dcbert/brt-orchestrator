import { useId } from "react";
import { runTitle } from "../../board/model.ts";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { useFeed } from "../../feed/react.tsx";
import { cn } from "../../lib/utils.ts";
import { runHref } from "../../route.ts";
import { MAX_CHANGES, type ChangeKind, type ReplayChanges, type RunChange } from "../../scene/fleet/changes.ts";
import { useRecentChanges } from "../../scene/fleet/recent.ts";
import { stateLabel } from "../shared/state.tsx";
import { clock, useStaleSince } from "../shell/StatusLine.tsx";

const WORDS: Record<Exclude<ChangeKind, "placed">, string> = {
  needs_attention: "Waits for you: needs attention",
  needs_input: "Waits for you: plan to approve",
  to_evaluate: "Waits for you: to evaluate",
  delivered: "Delivered",
  failed: "Failed",
  discarded: "Discarded",
};

// A start and a discard are normal: they get no mark.
const MARKS: Partial<Record<RunChange["what"], MarkKind>> = { needs_attention: "need", needs_input: "need", to_evaluate: "need", delivered: "approved", failed: "failed" };

// The day only when it is not the day of the newest moment: a replay can go back over midnight.
function when(at: number, ref: number): string {
  const day = (ms: number) => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
  return day(at) === day(ref) ? clock(at) : `${day(at)}, ${clock(at)}`;
}

// What changed in the fleet, in words, next to the scene. It is not a live region: runs can change many times a
// minute, and "needs you" already has the document title and the notifications.
export function RecentChanges({ replay = null, className }: { replay?: ReplayChanges | null; className?: string }) {
  const id = useId();
  const recent = useRecentChanges();
  const staleSince = useStaleSince(useFeed((s) => s.status === "live" && s.ready));
  const lines = replay ? replay.changes : recent.lines;
  const ref = replay ? replay.at : Date.now();
  return (
    <section aria-labelledby={id} data-slot="recent-changes" className={cn("flex min-h-0 flex-col border-line bg-surface", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-2">
        <h2 id={id} className="text-title font-semibold">
          Recent changes
        </h2>
        <p className={cn("text-count tabular-nums", replay ? "font-medium text-ink" : "text-muted")}>
          {replay
            ? `Showing ${when(replay.at, Date.now())}, not live`
            : recent.since === null
              ? "Waiting for the server"
              : staleSince !== null
                ? `Reconnecting. As of ${clock(staleSince)}`
                : recent.cut
                  ? `Newest ${MAX_CHANGES}`
                  : `Since ${when(recent.since, ref)}`}
        </p>
      </div>
      {lines.length === 0 ? (
        <p className="px-4 pb-3 text-body text-muted">
          {replay ? "No change in the chosen range up to this moment." : "No change yet. A line appears when a run starts, needs you or ends."}
        </p>
      ) : (
        <ol className="min-h-0 flex-1 divide-y divide-line overflow-y-auto border-t border-line">
          {lines.map((line) =>
            "reconnectedAt" in line ? (
              <li key={line.id} className="flex items-center gap-1.5 px-4 py-2 text-count text-muted tabular-nums">
                Reconnected at {when(line.reconnectedAt, ref)}
              </li>
            ) : (
              <ChangeLine key={line.id} change={line} at={when(line.at, ref)} live={!replay} />
            ),
          )}
        </ol>
      )}
    </section>
  );
}

function ChangeLine({ change: c, at, live }: { change: RunChange; at: string; live: boolean }) {
  // The title of a ticket arrives after the run started.
  const title = useFeed((s) => {
    const run = live ? s.runs[c.runId] : undefined;
    return run ? runTitle(run) : c.title;
  });
  const kind = useFeed((s) => s.runs[c.runId]?.kind);
  const mark = MARKS[c.what];
  return (
    <li className="px-4 py-2">
      <div className="flex min-w-0 items-baseline gap-2">
        <time dateTime={new Date(c.at).toISOString()} className="shrink-0 text-count text-muted tabular-nums">
          {at}
        </time>
        <a href={runHref(c.runId)} className="min-w-0 truncate text-body font-medium hover:underline">
          <IsolatedText value={title} />
        </a>
      </div>
      <p className="mt-0.5 flex min-w-0 items-start gap-1.5 text-body text-muted">
        {mark !== undefined && <Mark kind={mark} className="mt-[3px]" />}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {c.what === "placed" ? (
            <>
              Started on <IsolatedText value={c.machine ?? "a machine"} />
            </>
          ) : (
            c.what === "discarded" && kind !== undefined ? stateLabel({ kind, state: c.what }) : c.noPlan ? "Waits for you: no plan to read" : WORDS[c.what]
          )}
          {c.repo !== null && (
            <>
              {" · "}
              <IsolatedText value={c.repo} className="font-mono" />
            </>
          )}
        </span>
      </p>
    </li>
  );
}
