import { projectIdOf, ticketLabel } from "@brt/protocol";
import { useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { cleanText } from "../../auto-delivery/text.ts";
import { EmptyState, ListSkeleton } from "../../components/app/empty-state.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Page, PageBody, PageHeader } from "../../components/app/page.tsx";
import { Button } from "../../components/ui/button.tsx";
import { needsYouHref, opensEvaluate, runTitle, waitingMark, waitsSince } from "../../board/model.ts";
import { useFeed, useNow } from "../../feed/react.tsx";
import { count, relativeTime, sentence } from "../../format.ts";
import { ClaimMark } from "../shared/Claim.tsx";
import { cn } from "../../lib/utils.ts";
import { ALL_PROJECTS, withProject } from "../../projects/focus.ts";
import { hasGoneGroup, liveRows, needsYouGroups, needsYouLine, steadyRows, type ShownGroup, type ShownRow } from "../../projects/needs-you.ts";
import { needYou } from "../../status/line.ts";
import { ProjectMark, ProjectName } from "./ProjectSwitcher.tsx";
import { useRovingFocus } from "../shared/roving.ts";
import { switchFocus, useProjectFocus } from "./useProjectFocus.ts";

// Every run that waits for a person, in every project: the one view across projects. Opening a run moves the focus
// to its project, as a navigation, so Back returns here and to the focus before.
export function NeedsYouPage() {
  const runs = useFeed((s) => s.runs);
  const ready = useFeed((s) => s.ready);
  const { projects, focus } = useProjectFocus();
  const live = useMemo(() => needsYouGroups(Object.values(runs), projects), [runs, projects]);
  const total = live.reduce((n, g) => n + g.runs.length, 0);

  // The rows as they were when the person came into the list; null: the list follows the feed.
  const [frozen, setFrozen] = useState<ShownGroup[] | null>(null);
  const steady = useMemo(() => (frozen ? steadyRows(frozen, live, projects) : { groups: liveRows(live), held: 0, left: 0 }), [frozen, live, projects]);
  const { groups, held, left } = steady;
  const shown = useRef(groups);
  const pointerIn = useRef(false);
  const keyboardIn = useRef(false);
  const lastRow = useRef<string | null>(null);
  const restore = useRef(false);
  const listRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    shown.current = groups;
    if (frozen !== null && hasGoneGroup(frozen, projects)) setFrozen(liveRows(live));
    if (!restore.current) return;
    restore.current = false;
    const row = (lastRow.current && listRef.current?.querySelector<HTMLElement>(`li[data-run-id="${CSS.escape(lastRow.current)}"] > a`)) || listRef.current?.querySelector<HTMLElement>("li[data-run-id] > a");
    row?.focus();
  });

  const hold = () => setFrozen((f) => f ?? shown.current);
  // A row that got the focus by a click (a Ctrl+click that opened a tab) does not hold the list; only a focus the
  // keyboard moved there does, as only it shows a focus ring.
  const release = () => {
    if (!pointerIn.current && !keyboardIn.current) setFrozen(null);
  };
  const showChanges = () => {
    restore.current = true;
    setFrozen((f) => f && liveRows(live));
  };

  const keys = useMemo(() => groups.flatMap((g) => g.rows.map((r) => r.run.id)), [groups]);
  const roving = useRovingFocus(keys);
  const now = useNow(30_000);
  const listId = useId();
  const grouped = projects.length > 0;
  const changes = changesText(held, left);

  return (
    <Page>
      <PageHeader title="Needs you" {...(ready && total === 0 ? {} : { summary: <Summary total={total} groups={live.length} grouped={grouped} /> })} />
      <PageBody className="relative">
        <p role="status" className="sr-only">
          {held > 0 ? changes : ""}
        </p>
        {!ready && total === 0 ? (
          <ListSkeleton rows={4} label="Loading the runs that need you" />
        ) : groups.length === 0 ? (
          <EmptyState title="Nothing needs you." body="A run that asks a question, is ready for your evaluation or stopped shows here, in every project." />
        ) : (
          <div
            ref={(el) => {
              roving.ref(el);
              listRef.current = el;
            }}
            role="region"
            aria-label={`Runs that need you: ${count(total)}`}
            id={listId}
            className="max-w-4xl space-y-10"
            data-testid="needs-you-list"
            onKeyDown={roving.onKeyDown}
            onPointerEnter={() => {
              pointerIn.current = true;
              hold();
            }}
            onPointerLeave={() => {
              pointerIn.current = false;
              if (!byKeyboard(document.activeElement)) keyboardIn.current = false;
              release();
            }}
            onFocus={(e) => {
              keyboardIn.current = byKeyboard(e.target);
              if (keyboardIn.current) hold();
            }}
            onBlur={(e) => {
              roving.onBlur(e);
              if (e.currentTarget.contains(e.relatedTarget)) return;
              keyboardIn.current = false;
              release();
            }}
          >
            {groups.map((g) => (
              <Group
                key={g.id}
                group={g}
                grouped={grouped}
                inFocus={focus !== ALL_PROJECTS && focus === g.id}
                now={now}
                itemProps={roving.itemProps}
                onRowFocus={(id) => (lastRow.current = id)}
              />
            ))}
            {changes !== null && (
              // Sticky at the bottom of the page box, under the rows: it stays in sight with many rows and moves none.
              <div className="sticky bottom-0 z-10 flex items-center gap-3 border-t border-line bg-canvas py-2" data-testid="needs-you-held">
                <p className="min-w-0 flex-1 text-body text-muted" aria-hidden="true">
                  {changes}
                </p>
                <Button type="button" variant="outline" size="sm" onClick={showChanges}>
                  Show changes
                </Button>
              </div>
            )}
          </div>
        )}
      </PageBody>
    </Page>
  );
}

const byKeyboard = (el: Element | null): boolean => {
  if (!el) return false;
  try {
    return el.matches(":focus-visible");
  } catch {
    return true;
  }
};

function changesText(held: number, left: number): string | null {
  const parts: string[] = [];
  if (held > 0) parts.push(`${count(held)} more ${held === 1 ? "run needs" : "runs need"} you`);
  if (left > 0) parts.push(held > 0 ? `${count(left)} no longer ${left === 1 ? "does" : "do"}` : `${count(left)} no longer ${left === 1 ? "needs" : "need"} you`);
  if (parts.length === 0) return null;
  return `${parts.join(", ")}. The list changes when the pointer and the focus leave it.`;
}

function Summary({ total, groups, grouped }: { total: number; groups: number; grouped: boolean }) {
  if (total === 0) return <span>Loading</span>;
  const runs = `${count(total)} ${total === 1 ? "run waits" : "runs wait"} for you`;
  if (!grouped)
    return (
      <span className="inline-flex items-center gap-2">
        <Mark kind="need" />
        {runs}.
      </span>
    );
  return (
    <span>
      {runs} in {count(groups)} {groups === 1 ? "project" : "projects"}. Opening a run moves the focus to its project.
    </span>
  );
}

type ItemProps = ReturnType<typeof useRovingFocus>["itemProps"];

function Group({
  group,
  grouped,
  inFocus,
  now,
  itemProps,
  onRowFocus,
}: {
  group: ShownGroup;
  grouped: boolean;
  inFocus: boolean;
  now: number;
  itemProps: ItemProps;
  onRowFocus: (id: string) => void;
}) {
  const headingId = useId();
  const waiting = group.rows.filter((r) => r.waiting).length;
  return (
    <section aria-labelledby={grouped ? headingId : undefined} data-testid="needs-you-group" data-group={group.id}>
      {grouped && (
        <h2 id={headingId} className="mb-2 flex min-w-0 items-center gap-2 text-title font-bold">
          <ProjectMark project={group.project} />
          <ProjectName project={group.project} className="min-w-0" />
          {waiting > 0 && <Mark kind="need" />}
          <span className="shrink-0 text-body font-normal text-muted tabular-nums">
            {needYou(waiting)}
            {inFocus && ", in focus"}
          </span>
        </h2>
      )}
      <ul className="divide-y divide-line border-y border-line">
        {group.rows.map((row) => (
          <Row key={row.run.id} row={row} now={now} itemProps={itemProps} onRowFocus={onRowFocus} />
        ))}
      </ul>
    </section>
  );
}

function Row({ row, now, itemProps, onRowFocus }: { row: ShownRow; now: number; itemProps: ItemProps; onRowFocus: (id: string) => void }) {
  const { run, waiting } = row;
  const { projects } = useProjectFocus();
  // The project of the run now, not of its group: a held group can be older than a change of the projects.
  const projectId = projects.length === 0 ? null : projectIdOf(run, projects);
  const roving = itemProps(run.id);
  const ticket = run.kind === "ticket" ? run.ticket : undefined;
  const since = waitsSince(run);
  const target = needsYouHref(run);
  const href = projectId === null ? target : withProject(target, projectId);
  const open = (e: MouseEvent<HTMLAnchorElement>) => {
    if (projectId === null || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    switchFocus(projectId, target);
  };
  const why = needsYouLine(run);
  return (
    <li data-run-id={run.id} data-waiting={waiting || undefined}>
      <a
        href={href}
        onClick={open}
        {...roving}
        onFocus={() => {
          roving.onFocus();
          onRowFocus(run.id);
        }}
        className="relative -mx-3 grid min-w-0 scroll-mb-16 grid-cols-[14px_minmax(0,1fr)] gap-x-2.5 rounded-md px-3 py-3 hover:bg-hover focus-visible:-outline-offset-2"
      >
        <span className="pt-[3px]">{waiting && <Mark kind={waitingMark(run)} />}</span>
        <span className="min-w-0 space-y-0.5">
          <span className="flex min-w-0 items-baseline gap-3">
            <span className={cn("min-w-0 flex-1 truncate text-body", waiting ? "font-semibold text-ink" : "text-muted")}>
              {opensEvaluate(run) && <span className="sr-only">Open the evaluation: </span>}
              {ticket && <span className="font-normal text-muted">{ticketLabel(ticket)} </span>}
              <bdi>{cleanText(ticket ? (run.ticket_title ?? "") : runTitle(run))}</bdi>
            </span>
            {waiting && <ClaimMark run={run} short className="max-w-28 shrink-0 sm:max-w-48" />}
            <span className="shrink-0 text-count whitespace-nowrap text-muted tabular-nums">
              <span className="sr-only">Waits since </span>
              <time dateTime={since}>{relativeTime(since, now)}</time>
            </span>
          </span>
          <span className="flex min-w-0 items-baseline gap-3 text-body">
            {waiting ? (
              <span className="min-w-0 flex-1 truncate text-fg" data-testid="needs-you-why">
                <IsolatedText value={sentence(why.text)} testId="needs-you-reason" />
                {why.notes.map((note) => (
                  <span key={note}>
                    {", "}
                    <bdi data-testid="needs-you-note">{note}</bdi>
                  </span>
                ))}
              </span>
            ) : (
              <span className="min-w-0 flex-1 truncate text-muted" data-testid="needs-you-why">
                No longer needs you
              </span>
            )}
            <bdi className="max-w-48 shrink-0 truncate text-muted">{cleanText(run.repo)}</bdi>
          </span>
        </span>
      </a>
    </li>
  );
}
