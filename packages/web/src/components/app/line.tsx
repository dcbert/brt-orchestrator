import type { ReactNode } from "react";
import { bandFilled, lineWords, stationName, stationWord, type Station, type StationId, type StationState } from "../../line/model.ts";
import { cn } from "../../lib/utils.ts";
import { Mark, MARK_STYLE, MarkGlyph } from "./mark.tsx";

// The line: the sign of the product. A run goes from station to station, and the last one is the person.

const QUIET: ReadonlySet<StationState> = new Set(["past", "hold", "back"]);

// The line of one run inside a row of a list. `label` false: the row says the state of the run in words already, so only
// a check that did not pass is said.
export function Line({ stations, label = true, className }: { stations: readonly Station[]; label?: boolean; className?: string }) {
  if (stations.length === 0) return null;
  const said = lineWords(label ? stations : stations.filter((s) => s.id === "check" && s.state === "failed"));
  return (
    <span data-slot="line" className={cn("inline-flex h-3.5 shrink-0 items-center gap-0.5", className)}>
      {stations.map((s, i) => (
        <span key={s.id} className="contents" aria-hidden="true">
          {i > 0 && <span className={cn("w-2.5", bandFilled(stations[i - 1], s) ? "h-1 bg-past" : "h-[1.5px] bg-idle")} />}
          {QUIET.has(s.state) ? (
            <span data-station={s.id} data-state={s.state} className="size-2 rounded-[2px] bg-past" />
          ) : s.state === "todo" || s.state === "none" ? (
            <span data-station={s.id} data-state={s.state} className="size-2 rounded-[2px] border-[1.5px] border-idle" />
          ) : (
            <span data-station={s.id} data-state={s.state} className="flex">
              <Mark kind={s.state} />
            </span>
          )}
        </span>
      ))}
      {said !== "" && <span className="sr-only">{said}</span>}
    </span>
  );
}

// The line of a run across its page. `note` says what each station found, `loop` draws the way back of a fix round
// from Check to Build and names it. The size of a station is the CSS variable --station.
export function BigLine({
  stations,
  note,
  loop,
  className,
}: {
  stations: readonly Station[];
  note?: (id: StationId) => ReactNode;
  loop?: ReactNode;
  className?: string;
}) {
  const hasLoop = loop !== undefined && stations.some((s) => s.id === "check");
  return (
    <ol
      aria-label="Stations of the run"
      data-slot="big-line"
      className={cn("flex [--station:3.5rem] max-lg:[--station:2.75rem] max-sm:[--station:2.25rem]", hasLoop && "pt-10", className)}
    >
      {stations.map((s, i) => {
        const next = stations[i + 1];
        const last = next === undefined;
        return (
          <li key={s.id} data-station={s.id} data-state={s.state} className={cn("relative min-w-0", last ? "shrink-0" : "flex-1")}>
            {hasLoop && s.id === "build" && (
              <span className="absolute -top-2 left-[calc(var(--station)/2)] h-4 w-full -translate-y-2 rounded-t-lg border-[5px] border-b-0 border-past">
                <span className="absolute bottom-4 left-1/2 -translate-x-1/2 text-count whitespace-nowrap text-muted">{loop}</span>
              </span>
            )}
            <span aria-hidden="true" className="flex items-center gap-[calc(var(--station)/4)]">
              <span className={cn("grid size-(--station) shrink-0 place-items-center rounded-[25%] p-[calc(var(--station)/6)]", MARK_STYLE[s.state])}>
                <MarkGlyph kind={s.state} />
              </span>
              {!last && (
                <span className={cn("mr-[calc(var(--station)/4)] flex-1", bandFilled(s, next) ? "h-[calc(var(--station)/2)] bg-past" : "h-0.5 bg-idle")} />
              )}
            </span>
            <span className={cn("mt-3 block pr-3 text-title max-sm:text-body", s.state === "todo" ? "font-medium text-muted" : "font-bold text-ink")}>
              {stationName(s)}
              <span className="sr-only">{`: ${stationWord(s)}`}</span>
            </span>
            {note && <span className="mt-1 block pr-3 text-body text-fg max-sm:hidden">{note(s.id)}</span>}
          </li>
        );
      })}
    </ol>
  );
}

// Something loads or connects: the stations of the line fill one after the other, and stand still when motion is off.
export function LineLoading({ label, className }: { label: string; className?: string }) {
  return (
    <div role="status" aria-busy="true" data-slot="line-loading" className={cn("flex flex-col items-center gap-3 text-body text-muted", className)}>
      <span aria-hidden="true" className="flex items-center gap-1">
        {[0, 1, 2, 3, 4].map((i) => (
          <span key={i} className="contents">
            {i > 0 && <span className="brt-fill h-1.5 w-5 bg-past" style={{ animationDelay: `${i * 160 - 80}ms` }} />}
            <span className="brt-fill size-4 rounded-sm bg-past" style={{ animationDelay: `${i * 160}ms` }} />
          </span>
        ))}
      </span>
      <span key={label}>{label}</span>
    </div>
  );
}
