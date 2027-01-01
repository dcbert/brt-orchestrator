import { ticketLabel, type Project, type Run } from "@brt/protocol";
import { ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { otherAgent } from "../../agents/title.ts";
import { mergeMarks } from "../../auto-delivery/merge.ts";
import { cleanText } from "../../auto-delivery/text.ts";
import { runTitle } from "../../board/model.ts";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { useMachineName } from "../../fleet/useMachineName.ts";
import { duration, relativeTime } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { presetLabel } from "../../presets/model.ts";
import { LookMark, MergeMarks } from "../auto-delivery/Marks.tsx";
import { Hint } from "../shared/Hint.tsx";
import { ProjectMark, ProjectName } from "../shell/ProjectSwitcher.tsx";

// The number of a ticket and its title, or what the person asked for.
export function RunName({ run }: { run: Run }) {
  if (run.kind !== "ticket" || !run.ticket) return <>{runTitle(run)}</>;
  return (
    <>
      <span className="font-normal text-muted">{ticketLabel(run.ticket)}</span> {run.ticket_title}
    </>
  );
}

// The link of a run. It covers the whole row; what has an action of its own in the row stands over it (z-10).
export const COVER = "after:absolute after:inset-0 after:rounded-md focus-visible:outline-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ink";

// Where a run belongs and works: its project while every project shows, its repo, its machine, and its agent and preset when
// they are not the usual ones.
export function Where({ run, project, machine = true, className }: { run: Run; project?: Project | null | undefined; machine?: boolean | "wide"; className?: string }) {
  const name = useMachineName(run.machine_id);
  const preset = presetLabel(run);
  const agent = otherAgent(run);
  return (
    <span className={cn("block min-w-0 truncate text-muted", className)}>
      {project !== undefined && (
        <span data-slot="card-project">
          <ProjectMark project={project} className="mr-1.5 size-2" />
          <ProjectName project={project} className="max-w-32" />
          {", "}
        </span>
      )}
      <span data-slot="card-repo">{run.repo}</span>
      {machine !== false && (
        <span className={machine === "wide" ? "hidden @5xl/floor:inline" : undefined}>
          {run.machine_id ? (
            <>
              {" on "}
              <span>{name ?? run.machine_id}</span>
            </>
          ) : (
            <>
              {", "}
              <span>no machine</span>
            </>
          )}
        </span>
      )}
      {agent !== null && (
        <span data-slot="card-agent">
          , <span className="sr-only">agent </span>
          {agent}
        </span>
      )}
      {preset !== null && (
        <span data-slot="card-preset">
          , <span className="sr-only">preset </span>
          <IsolatedText value={preset} />
        </span>
      )}
    </span>
  );
}

export const When = ({ words, at, now, className }: { words: string; at: string; now: number; className?: string }) => (
  <span className={cn("shrink-0 text-count whitespace-nowrap text-muted tabular-nums", className)}>
    <span className="sr-only">{words} </span>
    <time dateTime={at}>{relativeTime(at, now)}</time>
  </span>
);

// A long reason is cut; its full text is in a tooltip that opens on keyboard focus too.
export function LongText({ text, className }: { text: string; className?: string }) {
  if (text.length <= 140) {
    return (
      <span className={cn("[overflow-wrap:anywhere]", className)}>
        <IsolatedText value={text} />
      </span>
    );
  }
  return (
    <Hint text={cleanText(text)}>
      <span tabIndex={0} className={cn("relative z-10 line-clamp-4 [overflow-wrap:anywhere]", className)}>
        <IsolatedText value={text} />
      </span>
    </Hint>
  );
}

// What the automatic merge step did with the run, and whether a person looked at it.
export function RunMarks({ run }: { run: Run }) {
  const merged = mergeMarks(run).length > 0;
  if (!merged && run.schedule === undefined) return null;
  return (
    <>
      {run.schedule !== undefined && (
        <span className="block text-muted [overflow-wrap:anywhere]" data-testid="card-schedule">
          Started by schedule <IsolatedText value={run.schedule.name} />
        </span>
      )}
      {merged && (
        <span className="flex flex-wrap items-center gap-x-4 gap-y-0.5" data-testid="card-merge-marks">
          <MergeMarks run={run} inRow />
          <LookMark run={run} inRow />
        </span>
      )}
    </>
  );
}

export function ExternalLink({ url, children }: { url: string; children: ReactNode }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="relative z-10 inline-flex items-center gap-0.5 font-medium link">
      {children}
      <ArrowUpRightIcon className="size-3" aria-hidden="true" />
    </a>
  );
}

// A list that draws itself every 15 seconds shows no seconds after the first minute.
export const spent = (ms: number): string => duration(ms).replace(/m \d\ds$/, "m");
