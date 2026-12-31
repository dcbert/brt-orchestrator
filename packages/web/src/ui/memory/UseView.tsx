import type { MemoryMeasure, MemoryNumbers, MemoryRunGroup, MemoryStats } from "@brt/protocol";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { fetchMemoryStats, type MemoryScopeRef } from "../../api.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { EmptyState, ListSkeleton } from "../../components/app/empty-state.tsx";
import { FactList } from "../../components/app/fact-list.tsx";
import { Section } from "../../components/app/section.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table.tsx";
import { count } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { KIND_LABEL, KIND_ORDER, scopeKey, scopeName, scopeNoun } from "../../memory/model.ts";
import { Notice } from "../shared/Notice.tsx";
import { exactTime } from "./NodePanel.tsx";

const NO_DATA = "no data";

const some = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;
const day = (iso: string): string => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
// The weeks are cut in UTC, so their names are too.
const weekName = (iso: string): string => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", timeZone: "UTC" });

// "1.4", "0", and "<0.1" for a rate that would round to 0 although something happened.
export function perRun(measure: MemoryMeasure): string {
  const rate = measure.total / measure.runs;
  if (rate > 0 && rate < 0.05) return "<0.1";
  return String(Math.round(rate * 10) / 10);
}

const th = "h-auto px-3 py-2 align-bottom text-body text-muted whitespace-normal";
const td = "px-3 py-2.5 align-top whitespace-normal tabular-nums";

// What memory was used for in one repo or workspace, and its runs before and after. Every number is a count of stored
// events; the page never says that one thing caused another.
export function UseView({ scope }: { scope: MemoryScopeRef }) {
  const query = useQuery({ queryKey: ["memory", scopeKey(scope), "stats"], queryFn: () => fetchMemoryStats(scope), staleTime: 30_000 });
  const stats = query.data;
  if (query.isPending) return <ListSkeleton rows={4} label="Counting" />;
  return (
    <>
      {query.error && <Notice>Could not load the numbers: {query.error.message}</Notice>}
      {stats &&
        (stats.numbers ? (
          <Numbers scope={scope} stats={stats} numbers={stats.numbers} refreshing={query.isFetching} onRefresh={() => void query.refetch()} />
        ) : (
          <EmptyState
            title={stats.enabled ? "The log has no line yet" : `Memory was never on for ${scopeName(scope)}`}
            body={
              stats.enabled
                ? "Memory is on, but the log does not say since when, so there is nothing to count from. The numbers start with the first note."
                : "The numbers start when you switch it on. Runs that finished until then are the “before” side of the comparison."
            }
          />
        ))}
    </>
  );
}

function Numbers({ scope, stats, numbers: n, refreshing, onRefresh }: { scope: MemoryScopeRef; stats: MemoryStats; numbers: MemoryNumbers; refreshing: boolean; onRefresh: () => void }) {
  const [explained, setExplained] = useState(false);
  const base = n.with_memory;
  const others = base ? n.served.runs - base.got_notes : 0;
  const noRun = `no run of this ${scopeNoun(scope)} got a note`;
  return (
    <>
      <Section
        title="Is memory used?"
        description={`Counted from ${exactTime(n.since)} to ${exactTime(stats.at)}, from the memory log and the stored events of the ticket runs.`}
        actions={
          <Button type="button" variant="outline" size="sm" disabled={refreshing} aria-label="Count again" onClick={onRefresh}>
            Count again
          </Button>
        }
      >
        <dl aria-label="Use of memory" className="divide-y divide-line border-y border-line">
          <Count label="Notes recorded" value={count(n.recorded.nodes)}>
            {n.recorded.repeats > 0 ? `and ${some(n.recorded.repeats, "time")} “already known”` : "none said to be “already known”"}
          </Count>
          <Count label="Runs that got notes" value={base ? (base.runs === 0 ? "No run" : `${count(base.got_notes)} of ${count(base.runs)}`) : count(n.served.runs)}>
              {base ? "runs started with memory on" : "the runs without notes cannot be counted"}
              {others > 0 && `; and ${some(others, "other run")}`}
              {n.served.other_runs > 0 && `; and ${some(n.served.other_runs, "run")} of a workspace`}
          </Count>
          <Count label="Runs that named a note" value={n.served.runs === 0 ? "No data" : `${count(n.named.runs)} of ${count(n.served.runs)}`}>
            {n.served.runs === 0 ? noRun : "runs that got notes, in the report or a review"}
          </Count>
          <Count label="Marked useful by a person" value={n.marks.shown === 0 ? "No data" : `${count(n.marks.useful)} of ${count(n.marks.shown)}`}>
            {n.marks.shown === 0 ? noRun : `notes shown to runs; ${count(n.marks.wrong)} marked wrong or outdated, ${count(n.marks.shown - n.marks.useful - n.marks.wrong)} not marked`}
          </Count>
        </dl>
        <FactList
          facts={[]}
          more={[
            { label: "By kind", value: n.recorded.nodes === 0 ? "no note yet" : KIND_ORDER.flatMap((k) => (n.recorded.by_kind[k] ? [some(n.recorded.by_kind[k], KIND_LABEL[k].one.toLowerCase(), KIND_LABEL[k].many.toLowerCase())] : [])).join(", ") },
            {
              label: "How recorded",
              value: `${count(n.recorded.by_way.by_hand)} by hand, ${count(n.recorded.by_way.remember)} with “Remember this”${n.recorded.by_way.suggestion ? `, ${count(n.recorded.by_way.suggestion)} from a suggestion` : ""}${n.recorded.by_way.unknown > 0 ? `, ${count(n.recorded.by_way.unknown)} before the log said how` : ""}`,
            },
            { label: "Notes now", value: `${count(n.recorded.active)} active, ${count(n.recorded.retired)} retired, ${count(n.recorded.deleted)} deleted` },
            {
              label: "In prompts",
              value:
                n.served.runs === 0
                  ? noRun
                  : `${some(n.served.nodes, "different note")}, ${some(n.served.prompts, "prompt")} with notes, ${some(n.served.chars, "character")} in all, about ${count(Math.round(n.served.chars / n.served.runs))} per run`,
            },
            ...(n.served.other_runs > 0 ? [{ label: "Workspace runs", value: `${some(n.served.other_runs, "run")} of a workspace also got notes of this repo. They count on the page of the workspace from the moment memory was first on there; notes and marks from before that are on no page.` }] : []),
            { label: "Switch", value: <SwitchHistory switches={stats.switches} /> },
          ]}
        />
      </Section>

      <Comparison scope={scope} numbers={n} />

      <Section title="Per week" description={`${n.weeks.length === 1 ? "This week" : `The last ${count(n.weeks.length)} weeks`}. A week starts on Monday, 00:00 UTC, and a run counts in the week its work started.`}>
        <div className="border-y border-line">
          <Table className="text-body" aria-label="Use of memory per week">
            <TableHeader>
              <TableRow className="border-line hover:bg-transparent">
                <TableHead className={th}>Week of</TableHead>
                {["Runs started", "Got notes", "Notes recorded", "Already known", "Marked useful", "Marked wrong"].map((label) => (
                  <TableHead key={label} className={cn(th, "text-right")}>
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {n.weeks.toReversed().map((w) => (
                <TableRow key={w.start} className="border-line hover:bg-transparent">
                  <TableHead scope="row" className="h-auto px-3 py-2 text-body font-medium text-fg">
                    {weekName(w.start)}
                  </TableHead>
                  {[w.runs, w.runs_with_notes, w.recorded, w.repeats, w.marked_useful, w.marked_wrong].map((value, i) => (
                    <TableCell key={i} className={cn("px-3 py-2 text-right tabular-nums", value === 0 ? "text-muted" : "text-fg")}>
                      {count(value)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Section>

      <Disclosure label="How each number is counted" open={explained} onOpenChange={setExplained}>
        <FactList
          className="max-w-3xl"
          facts={[
            { label: "Runs", value: `Ticket runs of this ${scopeNoun(scope)} whose implement stage started. Verify-only runs do not count.${"repo" in scope ? " Runs of a workspace count on the page of the workspace." : " The notes of its repos that these runs got count here too."}` },
            { label: "Got notes", value: "The implement prompt or a review prompt had at least one note. The run then had the note; it does not mean that the agent used it." },
            { label: "Named a note", value: "The report or a review of the run has the id of a note the run got. An agent can use a note and not name it." },
            { label: "Marked", value: "“Useful” or “Wrong or outdated” on the Evaluate page of a run, under “Memory this run saw”. A note shown to two runs counts twice. “Not marked” means that nobody said anything about it." },
            { label: "Fix rounds", value: "Fix stages after gates that did not pass, over the whole run. A fix after a review is not in it." },
            { label: "Changes", value: "How often a person requested changes on the run. Corrections sent as a message do not count." },
            { label: "Blockers", value: "Blockers over all reviews of the run. A blocker that the next review names again counts again." },
            { label: "Not built yet", value: "Memory searches by agents and checks of constraints. They are not part of the product yet, so no number is shown for them." },
          ]}
        />
      </Disclosure>
    </>
  );
}

// The line beside a count may wrap: the base of a count must never be cut.
function Count({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-4 py-2.5 sm:grid-cols-[14rem_7rem_minmax(0,1fr)] sm:items-baseline">
      <dt className="text-body text-fg">{label}</dt>
      <dd className="text-title font-semibold text-ink tabular-nums">{value}</dd>
      <dd className="text-body break-words text-muted">{children}</dd>
    </div>
  );
}

const SHOWN_SWITCHES = 10;

function SwitchHistory({ switches }: { switches: MemoryStats["switches"] }) {
  if (switches.length === 0) return "the log has no line for the switch";
  return (
    <ul>
      {switches.slice(-SHOWN_SWITCHES).map((s, i) => (
        <li key={i}>
          {s.on ? "On" : "Off"} {exactTime(s.at)}
        </li>
      ))}
      {switches.length > SHOWN_SWITCHES && <li className="text-muted">The last {SHOWN_SWITCHES} of {count(switches.length)}. The log has them all.</li>}
    </ul>
  );
}

function Comparison({ scope, numbers }: { scope: MemoryScopeRef; numbers: MemoryNumbers }) {
  const c = numbers.comparison;
  if (c === undefined) {
    return (
      <Section title="Runs before and after">
        <p className="text-body text-muted">The log does not say when memory was switched on for {scopeName(scope)}, so its runs cannot be put before or after.</p>
      </Section>
    );
  }
  const groups: { name: string; group: MemoryRunGroup }[] = [
    { name: "Before", group: c.before },
    { name: "Memory on", group: c.on },
    ...(c.off_again ? [{ name: "Off again", group: c.off_again }] : []),
  ];
  const missing =
    c.before.runs === 0
      ? `No run of ${scopeName(scope)} finished that started before memory was switched on, so there is nothing to compare with.`
      : c.on.runs === 0
        ? "No run that started with memory on has finished yet, so there is nothing to compare yet."
        : null;
  return (
    <Section title="Runs before and after" description={`Memory was first switched on ${exactTime(c.switched_on_at)}. Only finished runs are measured, each in the group of the switch when its work started.`}>
      <Sentence role="note" className="text-body text-fg">This is a comparison, not a proof. Small numbers; other things changed too: the tickets are different, and models, gates and prompts change over time.</Sentence>
      {missing && <p className="text-body text-fg">{missing}</p>}
      <div className="border-y border-line">
        <Table className="text-body" aria-label="Runs before and after memory was switched on">
          <TableHeader>
            <TableRow className="border-line hover:bg-transparent">
              <TableHead className={th}>Runs</TableHead>
              {groups.map(({ name, group }) => (
                <TableHead key={name} className={th}>
                  <span className="block text-body font-medium text-fg">{name}</span>
                  <span className="font-normal">{group.first_at && group.last_at ? started(group.first_at, group.last_at) : "no finished run"}</span>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            <Row label="Finished" groups={groups} cell={(g) => ({ value: count(g.runs), note: outcome(g, g === c.on) })} />
            <Row label="Fix rounds per run" groups={groups} cell={(g) => measured(g.fix_rounds, "with a gate result")} />
            <Row label="Changes requested per run" groups={groups} cell={(g) => measured(g.request_changes, "a person decided on")} />
            <Row label="Review blockers per run" groups={groups} cell={(g) => measured(g.review_blockers, "with a review")} />
          </TableBody>
        </Table>
      </div>
      {c.changed_during > 0 && (
        <p className="text-body text-muted">
          {some(c.changed_during, "run")} {c.changed_during === 1 ? "was" : "were"} in work while the switch changed and {c.changed_during === 1 ? "is" : "are"} in no group.
        </p>
      )}
      {c.notes_while_off > 0 && (
        <p className="text-body text-muted">
          {some(c.notes_while_off, "run")} got notes although memory was off here, and {c.notes_while_off === 1 ? "is" : "are"} in no group.{"workspace" in scope && " A workspace run also gets the notes of its repos."}
        </p>
      )}
      {c.changed_during + c.notes_while_off > 0 && (
        <Sentence className="text-body text-muted">Leaving them out can move the averages in either direction: runs that got a note, or that were long enough to see a switch change, are not a random part.</Sentence>
      )}
      {c.off_again && <Sentence className="text-body text-muted">Memory was switched off since. Runs that started while it was off again have their own column; after every switch on, runs count under “Memory on” again.</Sentence>}
    </Section>
  );
}

const started = (first: string, last: string): string => (day(first) === day(last) ? `started ${day(first)}` : `started ${day(first)} to ${day(last)}`);

function outcome(g: MemoryRunGroup, on: boolean): string {
  const parts = [on && g.runs > 0 && `${count(g.got_notes)} of ${count(g.runs)} got a note`, g.delivered > 0 && `${count(g.delivered)} delivered`, g.discarded > 0 && `${count(g.discarded)} discarded`, g.failed > 0 && `${count(g.failed)} failed or stopped`, g.open > 0 && `${count(g.open)} not finished, not counted`];
  return parts.filter((p) => p !== false).join(", ");
}

const measured = (m: MemoryMeasure, base: string): { value: string; note: string } =>
  m.runs === 0 ? { value: NO_DATA, note: `no run ${base}` } : { value: perRun(m), note: m.total === 0 ? `none in ${some(m.runs, "run")} ${base}` : `${count(m.total)} in ${some(m.runs, "run")} ${base}; ${count(m.hit)} of them had one or more` };

function Row({ label, groups, cell }: { label: string; groups: readonly { name: string; group: MemoryRunGroup }[]; cell: (group: MemoryRunGroup) => { value: string; note: string } }) {
  return (
    <TableRow className="border-line hover:bg-transparent">
      <TableHead scope="row" className={cn(td, "h-auto text-body font-medium text-fg")}>
        {label}
      </TableHead>
      {groups.map(({ name, group }) => {
        const { value, note } = cell(group);
        return (
          <TableCell key={name} className={td}>
            <span className={cn("block", value === NO_DATA ? "text-muted" : "font-medium text-fg")}>{value}</span>
            {note && <span className="block text-body text-muted">{note}</span>}
          </TableCell>
        );
      })}
    </TableRow>
  );
}
