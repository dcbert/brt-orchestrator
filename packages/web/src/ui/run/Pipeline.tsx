import { CONSTRAINT_GATE_PREFIX, checkScope, gateKey, isSizeCheck, noBaselineReason, nothingPassed, onlyTooLarge, sameGate, uncheckedReasons, type GateResult, type GateRound, type GateVerdict, type SandboxHint, type SandboxSetting } from "@brt/protocol";
import { useMemo, useState, type ReactNode } from "react";
import { EmptyState } from "../../components/app/empty-state.tsx";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import { Panel } from "../../components/app/panel.tsx";
import { Button } from "../../components/ui/button.tsx";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table.tsx";
import type { FeedEvent } from "../../feed/feed-event.ts";
import { cn } from "../../lib/utils.ts";
import { useWide } from "../shared/wide.ts";
import { duration } from "../../format.ts";
import { gateRoundsFromEvents, gateRows, type GateRow, type LiveGateRound } from "../../pipeline/gates.ts";
import { ConstraintLink, ConstraintPaths, constraintCheckOf, isOneConstraint } from "../shared/ConstraintRow.tsx";
import { Hint } from "../shared/Hint.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { ChevronRightIcon, InfoIcon } from "lucide-react";

const NONE: readonly string[] = [];

const RESULT_MARK = { passed: null, failed: "failed", error: "failed" } as const;

// Checks the orchestrator does itself on the captured change. They run no command, so they have no result cells.
const OWN_CHECKS: Record<string, { label: string; about: string }> = {
  "brt:empty-diff": { label: "change is not empty", about: "Checked by the orchestrator: the run changed at least one file." },
  "brt:diff-size": { label: "change size", about: "Checked by the orchestrator: at most 5,000 changed lines." },
  "brt:diff-capture": { label: "change captured", about: "Checked by the orchestrator: the runner could read the change of this round." },
  "brt:diff-truncated": { label: "change shown in full", about: "Checked by the orchestrator: the patch was not cut, so the whole change can be shown." },
  "brt:setup": { label: "setup and gates ran", about: "Checked by the orchestrator: the setup of the repo passed and its gates ran in this round." },
};

// Every row the orchestrator computed itself: its own checks and the constraints of the memory.
const ownCheckOf = (gateId: string) => OWN_CHECKS[gateId] ?? constraintCheckOf(gateId);

// Two constraints of a round have the same label, so the note id follows it.
const rowName = (gateId: string, key: string): string => {
  const own = ownCheckOf(gateId);
  return own === undefined ? key : isOneConstraint(gateId) ? `${own.label} ${gateId.slice(CONSTRAINT_GATE_PREFIX.length)}` : own.label;
};

// A state in words, with the mark of its meaning when it has one.
function State({ mark, children }: { mark: MarkKind | null; children: ReactNode }) {
  return (
    <span className="inline-flex items-start gap-1.5">
      {mark && <Mark kind={mark} className="mt-[3px]" />}
      <span className="min-w-0">{children}</span>
    </span>
  );
}

function ResultCell({ result, running, own }: { result: GateResult | undefined; running?: boolean; own?: boolean }) {
  if (running) return <State mark="works">running</State>;
  if (!result) return <span className="text-muted">{own ? "no command" : "not run"}</span>;
  const failing = result.failing_tests?.length;
  return (
    <span className="text-fg" data-testid="gate-result">
      <State mark={RESULT_MARK[result.status]}>
        {result.status}
        {failing ? `, ${failing} failing` : ""}
        {result.sandbox_hints?.length ? ", sandbox" : ""}
      </State>
    </span>
  );
}

export const VERDICT_TEXT: Record<GateVerdict["verdict"], string> = {
  passed: "Passed: no failure that the base commit did not have.",
  failed: "Failed: this round has a failure that the base commit did not have.",
  baseline_broken:
    "Broken before the change: this gate also failed on the base commit, and it names no failing test, so old and new failures look the same, or no test passes with or without the change. It does not block, and it proves nothing about this change. Check its output yourself.",
};

// `why`: from noBaselineReason. A stored run can have baseline_broken for a gate that never ran on the base commit.
function verdictText(row: GateRow, verdict: GateVerdict, why: string | undefined): string {
  if (verdict.verdict === "passed" && nothingPassed(row.latest)) return "No test passed in this gate, so it proves nothing about this change. It does not block.";
  if (verdict.verdict === "failed" && isSizeCheck(verdict)) return "Over the limit. A person decides whether this size is right.";
  if (ownCheckOf(row.gateId)) return verdict.verdict !== "failed" ? "Passed." : verdict.required ? "Failed." : "Failed. It does not block the round.";
  if (why === undefined || verdict.verdict === "passed") return VERDICT_TEXT[verdict.verdict];
  if (verdict.verdict === "failed") return `Failed. The gate ${why}, so there is nothing to compare this failure with.`;
  return `It does not block, because an older rule judged this run. The gate ${why}, so nothing shows that this failure is old. Check its output yourself.`;
}

const rowNoBaseline = (row: GateRow): string | undefined =>
  row.verdict === undefined || row.verdict.verdict === "passed" ? undefined : noBaselineReason(row.verdict, row.baseline ? [row.baseline] : []);

function VerdictCell({ verdict, running, uncompared, empty }: { verdict: GateVerdict | undefined; running: boolean; uncompared: boolean; empty: boolean }) {
  if (!verdict) return <span className="text-muted">{running ? "not judged yet" : "no verdict"}</span>;
  if (verdict.verdict === "passed" && empty) return <State mark="need">No test passed</State>;
  if (verdict.verdict === "passed") return <span className="font-medium text-ink">Passed</span>;
  if (verdict.verdict === "failed" && isSizeCheck(verdict)) return <State mark="need">Over the limit</State>;
  return (
    <span className="font-medium text-ink">
      {verdict.verdict === "baseline_broken" ? (
        <State mark="need">{uncompared ? "Not compared with the base commit" : "Broken on the base commit"}</State>
      ) : (
        <State mark={verdict.required ? "failed" : "need"}>{verdict.required ? "Failed" : "Failed, not required"}</State>
      )}
    </span>
  );
}

const SHOWN_NAMES = 3;

function NameList({ names, onMore }: { names: readonly string[]; onMore: () => void }) {
  if (names.length === 0) return null;
  return (
    <div className="font-mono text-body break-all text-fg">
      <ul>
        {names.slice(0, SHOWN_NAMES).map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
      {names.length > SHOWN_NAMES && (
        <Button type="button" variant="link" size="xs" className="h-auto p-0 font-sans text-body" onClick={(e) => (e.stopPropagation(), onMore())}>
          and {names.length - SHOWN_NAMES} more
        </Button>
      )}
    </div>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const isFailed = (row: GateRow): boolean => row.verdict?.verdict === "failed" && !isSizeCheck(row.verdict);

export function GatesTable({
  baseline,
  round,
  running = NONE,
  baselineRunning = NONE,
  first = false,
  loaded = true,
  beside = false,
}: {
  baseline: GateRound | undefined;
  round: GateRound | undefined;
  running?: readonly string[];
  baselineRunning?: readonly string[];
  // Opens the row that a person reads first: the gate that failed, else one that checked nothing, else one with an output.
  first?: boolean;
  // Whether all that happened so far is here: before it, the choice of `first` can still change.
  loaded?: boolean;
  // The details of one gate stand beside the table, not under its row.
  beside?: boolean;
}) {
  const rows = useMemo(() => gateRows(baseline, round, [...running, ...baselineRunning]), [baseline, round, running, baselineRunning]);
  const [chosen, setOpen] = useState<string | null | undefined>(undefined);
  const start = first ? (rows.find(isFailed) ?? rows.find((r) => r.verdict?.verdict === "baseline_broken" || nothingPassed(r.latest)) ?? rows.find((r) => (r.latest ?? r.baseline)?.output_tail)) : undefined;
  // The gate that opened by itself gives way only to a failed one, and a failed one to none.
  const [pinned, setPinned] = useState<string | null>(null);
  const kept = rows.find((r) => r.key === pinned);
  const stays = kept !== undefined && (isFailed(kept) || !rows.some(isFailed));
  const opens = stays ? kept.key : (start?.key ?? (beside ? rows[0]?.key : undefined));
  if (first && loaded && opens !== undefined && opens !== pinned) setPinned(opens);
  const gone = typeof chosen === "string" && !rows.some((r) => r.key === chosen);
  const open = chosen === undefined || gone ? (opens ?? null) : chosen;
  if (rows.length === 0) return <p className="py-3 text-body text-muted">No gate has run yet.</p>;
  const hasNew = rows.some((r) => (r.verdict?.new_failures.length ?? 0) > 0);
  const hasFixed = rows.some((r) => (r.verdict?.fixed.length ?? 0) > 0);
  // "No new failures" is said only when every gate of the round passed: a gate that failed, errored, skipped every test, did not run or
  // has no verdict yet may have new failures that no test names.
  const allPassed = rows.length > 0 && rows.every((r) => r.verdict?.verdict === "passed" && !r.running && r.latest?.status !== "error" && !nothingPassed(r.latest));
  const none = allPassed ? [!hasNew && "no new failures", !hasFixed && "no fixed tests"].filter(Boolean).join(" and ") : "";
  const unnamed = rows.filter((r) => r.verdict?.verdict === "failed" && r.verdict.new_failures.length === 0 && !isSizeCheck(r.verdict));
  const repos = new Set(rows.map((r) => r.repo));
  const only = repos.size === 1 ? [...repos][0] : undefined;
  const roundName = `${round ? `Round ${round.round}` : "This round"}${only !== undefined ? ` in repo ${only}` : ""}`;
  const columns = 5 + (hasNew ? 1 : 0) + (hasFixed ? 1 : 0);
  const chosenRow = rows.find((r) => r.key === open) ?? rows[0];
  return (
    <div className={cn(beside && "grid grid-cols-[minmax(42rem,5fr)_minmax(0,8fr)] items-start gap-x-8")}>
      <div className="min-w-0">
        <Table className="min-w-2xl table-fixed text-body" data-testid="gates-table">
          <TableHeader>
            <TableRow className="border-line hover:bg-transparent">
              <TableHead className="h-8 w-11 px-2">
                <span className="sr-only">Details</span>
              </TableHead>
              <TableHead className={`h-8 px-2 text-body text-muted ${hasNew || hasFixed ? "w-[22%]" : ""}`}>Gate</TableHead>
              <TableHead className="h-8 w-[15%] px-2 text-body text-muted">Base commit</TableHead>
              <TableHead className="h-8 w-[15%] px-2 text-body text-muted">{round ? `Round ${round.round}` : "This round"}</TableHead>
              <TableHead className="h-8 w-[19%] px-2 text-body text-muted">
                <span className="inline-flex items-center gap-1">
                  Verdict
                  <TooltipProvider>
                    <Hint text="A failure that the base commit also had does not block. The verdict compares this round with the base commit.">
                      <Button type="button" variant="ghost" size="icon-xs" className="text-muted" aria-label="About the verdict: a failure that the base commit also had does not block">
                        <InfoIcon />
                      </Button>
                    </Hint>
                  </TooltipProvider>
                </span>
              </TableHead>
              {hasNew && <TableHead className="h-8 px-2 text-body text-muted">New failures</TableHead>}
              {hasFixed && <TableHead className="h-8 px-2 text-body text-muted">Fixed</TableHead>}
              <TableHead className="h-8 w-16 px-3 text-right text-body text-muted">Time</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <GateRowView
                key={row.key}
                row={row}
                columns={columns}
                hasNew={hasNew}
                hasFixed={hasFixed}
                baselineRunning={baselineRunning.includes(row.key)}
                beside={beside}
                open={(beside ? chosenRow?.key : open) === row.key}
                onToggle={(next) => setOpen(next || beside ? row.key : null)}
              />
            ))}
          </TableBody>
        </Table>
        {none !== "" && (
          <p className="px-2 pt-2 text-body text-muted" data-testid="gates-none">
            {roundName}: {none}.
          </p>
        )}
        {unnamed.length > 0 && (
          <ul className="space-y-0.5 px-2 pt-2 text-body" data-testid="gates-unnamed">
            {unnamed.map((r) => (
              <li key={r.key} className="flex items-start gap-2 text-fg">
                <Mark kind="failed" className="mt-[3px]" />
                <span className="min-w-0">
                  <span className="font-mono">{rowName(r.gateId, r.key)}</span>{" "}
                  {r.latest?.status === "error"
                    ? "gave no result (error): open its row for the reason."
                    : `failed with no named test: ${ownCheckOf(r.gateId) ? "open its row for what the orchestrator checked" : "read its output"}.`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {beside && chosenRow && (
        <section aria-label={`Details of ${chosenRow.key}`} className="min-w-0 space-y-2 border-l border-line py-1 pr-2 pl-8" data-testid="gate-beside">
          <h3 className="font-mono text-title font-bold [overflow-wrap:anywhere]">{rowName(chosenRow.gateId, chosenRow.key)}</h3>
          <GateDetails key={chosenRow.key} row={chosenRow} beside />
        </section>
      )}
    </div>
  );
}

function GateRowView({
  row,
  beside,
  columns,
  hasNew,
  hasFixed,
  baselineRunning,
  open,
  onToggle,
}: {
  row: GateRow;
  beside: boolean;
  columns: number;
  hasNew: boolean;
  hasFixed: boolean;
  baselineRunning: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
}) {
  const latest = row.latest;
  const own = ownCheckOf(row.gateId);
  const timed = latest ?? row.baseline;
  // A gate the runner refused to run has an error and no time of its own.
  const time = timed && !(timed.status === "error" && timed.duration_ms === 0) ? duration(timed.duration_ms) : null;
  return (
    <>
      <TableRow
        className={cn("cursor-pointer border-line hover:bg-hover [&>td]:align-top", beside && open && "bg-raised")}
        onClick={() => onToggle(!open)}
        data-gate={row.key}
        data-verdict={row.verdict?.verdict ?? "none"}
      >
        <TableCell className="px-2 py-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-expanded={open}
            aria-label={`${open && !beside ? "Hide" : "Show"} the details of ${row.key}`}
            className="-my-0.5 text-muted"
            onClick={(e) => (e.stopPropagation(), onToggle(!open))}
          >
            <ChevronRightIcon className={`transition-transform ${open && !beside ? "rotate-90" : ""}`} />
          </Button>
        </TableCell>
        <TableCell className="px-2 py-2 whitespace-normal">
          {row.repo !== undefined && (
            <span className="block text-body break-all text-muted" data-testid="gate-repo">
              repo {row.repo}
            </span>
          )}
          <span className="block font-mono font-medium break-all text-fg">{own?.label ?? row.gateId}</span>
          {row.verdict?.constraint && <span className="block font-mono text-body break-all text-muted">{row.verdict.constraint.node_id}</span>}
          {!row.required && <span className="text-body text-muted">not required</span>}
        </TableCell>
        <TableCell className="px-2 py-2 whitespace-normal">
          <ResultCell result={row.baseline} running={baselineRunning} own={own !== undefined} />
        </TableCell>
        <TableCell className="px-2 py-2 whitespace-normal">
          <ResultCell result={latest} running={row.running && !baselineRunning} own={own !== undefined} />
        </TableCell>
        <TableCell className="px-2 py-2 whitespace-normal">
          <VerdictCell empty={nothingPassed(row.latest)} verdict={row.verdict} running={row.running} uncompared={rowNoBaseline(row) !== undefined} />
        </TableCell>
        {hasNew && (
          <TableCell className="min-w-0 px-2 py-2 whitespace-normal">
            {(row.verdict?.new_failures.length ?? 0) > 0 && rowNoBaseline(row) !== undefined && <p className="text-body text-muted">nothing to compare with:</p>}
            <NameList names={row.verdict?.new_failures ?? []} onMore={() => onToggle(true)} />
          </TableCell>
        )}
        {hasFixed && (
          <TableCell className="min-w-0 px-2 py-2 whitespace-normal">
            <NameList names={row.verdict?.fixed ?? []} onMore={() => onToggle(true)} />
          </TableCell>
        )}
        <TableCell className="px-3 py-2 text-right text-muted tabular-nums">
          {time ?? (own ? <span className="sr-only">no command, no time</span> : "not run")}
        </TableCell>
      </TableRow>
      {open && !beside && (
        <TableRow className="border-line hover:bg-transparent">
          <TableCell />
          <TableCell colSpan={columns} className="py-3 pr-3 whitespace-normal">
            {/* Stays in the window while the table scrolls sideways. */}
            <div className="max-sm:sticky max-sm:left-2 max-sm:w-[calc(100vw-6.5rem)]">
              <GateDetails row={row} />
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

function GateDetails({ row, beside = false }: { row: GateRow; beside?: boolean }) {
  const shown = row.latest ?? row.baseline;
  const base = beside && row.latest?.output_tail && row.baseline?.output_tail ? row.baseline : undefined;
  const which = row.latest ? `round ${row.latest.round}` : "the base commit";
  const newFailures = row.verdict?.new_failures ?? [];
  const fixed = row.verdict?.fixed ?? [];
  const own = ownCheckOf(row.gateId);
  return (
    <div className="space-y-2 text-body">
      {own ? <p className="text-muted">{own.about}</p> : row.gateId !== row.key && <p className="font-mono text-body break-all text-muted">{row.key}</p>}
      {row.verdict && <p className="text-fg">{verdictText(row, row.verdict, rowNoBaseline(row))}</p>}
      {row.verdict?.constraint && (
        <>
          <ConstraintPaths verdict={row.verdict} />
          <p className="text-body">
            <ConstraintLink verdict={row.verdict} />
          </p>
        </>
      )}
      {newFailures.length > 0 && (
        <div>
          <p className="mb-0.5 font-medium text-fg">
            {rowNoBaseline(row) === undefined ? "New failing tests" : "Failing tests"} ({newFailures.length})
          </p>
          <ul className="space-y-px font-mono text-body text-fg">
            {newFailures.map((n) => (
              <li key={n} className="break-all">
                {n}
              </li>
            ))}
          </ul>
        </div>
      )}
      {fixed.length > 0 && (
        <div>
          <p className="mb-0.5 font-medium text-fg">Fixed tests ({fixed.length})</p>
          <ul className="space-y-px font-mono text-body text-ink">
            {fixed.map((n) => (
              <li key={n} className="break-all">
                {n}
              </li>
            ))}
          </ul>
        </div>
      )}
      {shown?.sandbox_hints && shown.sandbox_hints.length > 0 && <SandboxHints hints={shown.sandbox_hints} round={shown.round} baseline={row.baseline} />}
      {shown?.error && (
        <MarkedLine kind="failed">{shown.error}</MarkedLine>
      )}
      {shown && (
        <div className={cn(base && "grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-4 min-[2400px]:grid-cols-2")}>
          <div className="min-w-0">
            <p className="mb-0.5 text-body text-muted">
              Last lines of the output, {which}
              {shown.tests_total !== undefined && `, ${shown.tests_total} tests`}
              {shown.failing_tests?.length ? `, ${plural(shown.failing_tests.length, "failing test")}` : ""}
              {shown.exit_code === null ? ", no exit code" : `, exit code ${shown.exit_code}`}
            </p>
            {shown.output_tail ? (
              <pre className={cn("overflow-auto rounded-md bg-raised px-3 py-2 font-mono text-body whitespace-pre-wrap break-words text-fg", !beside && "max-h-[28rem]")}>{shown.output_tail}</pre>
            ) : (
              <p className="text-muted">No output.</p>
            )}
          </div>
          {base && (
            <div className="min-w-0">
              <p className="mb-0.5 text-body text-muted">
                The same gate on the base commit{base.exit_code === null ? "" : `, exit code ${base.exit_code}`}
              </p>
              <pre className="overflow-auto rounded-md bg-raised px-3 py-2 font-mono text-body break-words whitespace-pre-wrap text-fg">{base.output_tail}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// What the runner itself checked, per kind and certainty. It never checked that the gate used the path or host.
function checkedText(hint: SandboxHint): string {
  if (hint.kind === "no_network") return "Checked by the runner: the gate ran without the network.";
  if (hint.certainty === "rule") return "The gate sandbox always hides this folder. The runner did not check what exists inside it.";
  if (hint.certainty === "guess") return hint.kind === "hidden" ? "The error text says it is missing." : "The error text says it is read-only.";
  return hint.kind === "hidden"
    ? "Checked by the runner after the failure: it exists on the worker and is missing in the gate sandbox."
    : "Checked by the runner after the failure: it is writable on the worker and read-only in the gate sandbox.";
}

function settingText(setting: SandboxSetting): string {
  if (setting.where === "worker") return `set ${setting.name}=${setting.value} in the runner's environment on the worker`;
  if (setting.name === "sandbox.network") return `set ${setting.name} to ${setting.value} (or remove it) in this repo's entry of agent-docs/gates.json`;
  if (setting.move_from !== undefined) return `move "${setting.value}" from ${setting.move_from} to ${setting.name} in this repo's entry of agent-docs/gates.json`;
  return `add "${setting.value}" to ${setting.name} in this repo's entry of agent-docs/gates.json`;
}

const sameHint = (a: SandboxHint, b: SandboxHint) => a.kind === b.kind && a.target === b.target;

/**
 * The target is text from the gate's output, which agent-written code can print: it is shown as data, never as
 * advice. A setting is shown only for a hint of the base commit, or of a later round when the base commit named
 * the same thing: the base commit's code was not written by this run. The runner drops such settings too.
 */
function SandboxHints({ hints, round, baseline }: { hints: readonly SandboxHint[]; round: number; baseline: GateResult | undefined }) {
  return (
    <div data-testid="sandbox-hints">
      <MarkedLine kind="need" className="font-medium">
        The gate sandbox may have caused this failure. This note does not change the result of the gate.
      </MarkedLine>
      <ul className="mt-1.5 space-y-1.5">
        {hints.map((hint, i) => {
          const onBase = round === 0 || baseline?.sandbox_hints?.some((b) => sameHint(b, hint)) === true;
          return (
            <li key={i} className="text-muted" data-hint={hint.kind} data-certainty={hint.certainty}>
              <p>
                {hint.certainty === "guess" && <span className="font-semibold text-ink">Guess, from the error text only:{" "}</span>}
                {hint.target !== undefined && (
                  <>
                    <span className="rounded-sm bg-raised px-1 py-px font-mono text-body break-all text-fg">{hint.target}</span>{" "}
                  </>
                )}
                {hint.kind === "no_network" && hint.target !== undefined ? "The output names this host. " : ""}
                {checkedText(hint)}
              </p>
              {!onBase && <p className="text-fg">The name comes from agent-written output; the gate may never have touched it.</p>}
              {hint.settings.length > 0 &&
                (onBase ? (
                  hint.settings.map((setting) => <p key={`${setting.where}:${setting.name}`}>Would allow it: {settingText(setting)}.</p>)
                ) : (
                  <p>No setting is offered, because the base commit did not name it.</p>
                ))}
              {hint.settings.length === 0 && hint.no_setting && <p>No setting opens it: {hint.no_setting}.</p>}
              {round > 0 && onBase && <p className="text-muted">The base commit named it too.</p>}
            </li>
          );
        })}
      </ul>
      <p className="mt-1.5 text-body text-muted">
        The path or host comes from the gate's output, which code written by the agent can print. The runner checked that the sandbox denies it, not that the gate needs it. Open a folder or the
        network only when the repo needs it.
      </p>
    </div>
  );
}

// unchecked: the repo has no gates, so a round that "passed" checked nothing.
export function roundStatus(round: GateRound, unchecked = false): { label: string; mark: MarkKind | null } {
  if (unchecked && round.passed !== false) return { label: "not checked", mark: "need" };
  if (round.passed === true) {
    const scope = round.verdicts === undefined ? "all" : checkScope(round);
    return scope === "none" ? { label: "not checked", mark: "need" } : { label: scope === "part" ? "passed in part" : scope === "unknown" ? "did not fail" : "passed", mark: null };
  }
  if (round.passed === false && onlyTooLarge(round)) return { label: "over the size limit", mark: "need" };
  if (round.passed === false) return { label: "failed", mark: "failed" };
  return { label: "running", mark: "works" };
}

export function RoundPicker({
  rounds,
  selected,
  onSelect,
  unchecked = false,
}: {
  rounds: readonly GateRound[];
  selected: number;
  onSelect: (round: number) => void;
  unchecked?: boolean;
}) {
  if (rounds.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Gate rounds">
      {rounds.map((r, i) => {
        const s = roundStatus(r, unchecked);
        const on = r.round === selected;
        return (
          <Button key={r.round} type="button" variant="outline" size="sm" aria-pressed={on} onClick={() => onSelect(r.round)} className={on ? "border-ink bg-raised" : "border-control"}>
            Round {r.round}
            <span className="inline-flex items-center gap-1 font-normal">
              {s.mark && <Mark kind={s.mark} />}
              {s.label}
              {i === rounds.length - 1 && ", latest"}
            </span>
          </Button>
        );
      })}
    </div>
  );
}

export function NoGatesWarning() {
  return (
    <div role="alert" className="flex items-start gap-2 text-body" data-testid="no-gates">
      <Mark kind="need" className="mt-[3px]" />
      <div className="max-w-prose">
        <p className="font-semibold text-ink">No gates are configured for this repo: nothing mechanical checked this run.</p>
        <p className="mt-0.5 text-fg">No test, lint or build ran. "Passed" only means that nothing was checked. Add the repo to agent-docs/gates.json on the worker to get checks.</p>
      </div>
    </div>
  );
}

// A round whose change the runner did not capture: the gates cannot judge it, and the reason says why.
export function RoundNotChecked({ round }: { round: GateRound | undefined }) {
  if (round?.capture_error === undefined) return null;
  return (
    <MarkedLine kind="failed" role="alert" data-testid="round-not-checked">
      Round {round.round} could not be checked: {round.capture_error}
    </MarkedLine>
  );
}

// The same words as the gate summary of the Evaluate page.
function roundSummary(round: GateRound): string {
  const verdicts = round.verdicts ?? [];
  const passed = verdicts.filter((v) => v.verdict === "passed");
  const empty = passed.filter((v) => nothingPassed(round.results.find((r) => sameGate(r, v)))).length;
  const failed = verdicts.filter((v) => v.verdict === "failed" && !isSizeCheck(v)).length;
  const large = verdicts.filter((v) => v.verdict === "failed" && isSizeCheck(v)).length;
  const broken = verdicts.filter((v) => v.verdict === "baseline_broken").length;
  const parts = [`${passed.length - empty} passed`, empty > 0 ? `${empty} in which no test passed` : "", large > 0 ? `${large} over the limit` : "", failed > 0 ? `${failed} failed` : "", broken > 0 ? `${broken} broken on the base commit` : ""].filter((p) => p !== "");
  return `Round ${round.round}: ${plural(verdicts.length, "check")}, ${parts.join(", ")}.`;
}

// What follows "<gate> failed" in the summary of a round.
export function FailedDetail({ verdict, baseline, otherwise }: { verdict: GateVerdict; baseline: GateRound | undefined; otherwise: string }) {
  const why = noBaselineReason(verdict, baseline?.results ?? []);
  const names = verdict.new_failures.length > 0 && (
    <>
      {why === undefined ? ": new failures " : ": failing tests "}
      <span className="font-mono break-all">{verdict.new_failures.join(", ")}</span>
    </>
  );
  return (
    <>
      {names || otherwise}
      {why !== undefined && `. The gate ${why}, so there is nothing to compare this failure with.`}
    </>
  );
}

function RoundSummary({ round, baseline, unchecked }: { round: LiveGateRound; baseline: GateRound | undefined; unchecked: boolean }) {
  const { mark, label } = roundStatus(round, unchecked);
  // The result in one large line, and what it counts under it.
  const line = (result: string, rest: ReactNode) => (
    <>
      <p className="flex items-start gap-3 text-lead font-extrabold text-ink">
        {mark && <Mark kind={mark} className="mt-1 size-4.5" />}
        <span className="min-w-0">{result}</span>
      </p>
      {rest && <p className="text-body text-fg">{rest}</p>}
    </>
  );
  if (unchecked && round.passed !== false) {
    return (
      <div data-testid="gates-summary">
        {line("Not checked", `No gate is configured for this repo, so nothing ran in round ${round.round}.`)}
      </div>
    );
  }
  if (round.verdicts === undefined) return <div data-testid="gates-summary">{line(round.finished ? `Round ${round.round} has no verdict` : `The gates of round ${round.round} are running`, null)}</div>;
  const failing = round.verdicts.filter((v) => v.verdict === "failed" && v.required);
  const gaps = uncheckedReasons(round, baseline?.results).map((r) => r.text);
  return (
    <div className="space-y-1.5" data-testid="gates-summary">
      {line(`${label.charAt(0).toUpperCase() + label.slice(1)} in round ${round.round}`, roundSummary(round))}
      {gaps.length > 0 && <p className="text-body text-fg [overflow-wrap:anywhere]">{gaps.join("; ")}.</p>}
      {failing.length > 0 && (
        <ul className="space-y-1 text-body text-fg">
          {failing.map((v) => (
            <li key={gateKey(v)} className="min-w-0">
              <span className="font-mono">{rowName(v.gate_id, gateKey(v))}</span> {isSizeCheck(v) ? "is over the limit" : "failed"}
              <FailedDetail
                verdict={v}
                baseline={baseline}
                otherwise={ownCheckOf(v.gate_id) ? `. ${ownCheckOf(v.gate_id)?.about ?? ""}` : " with no named test: read its output in the table"}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// The Gates view of a ticket run: the rounds as they happen, from the run's events.
export function GatesPanel({ events, loaded = true }: { events: readonly FeedEvent[]; loaded?: boolean }) {
  const wide = useWide();
  const gates = useMemo(() => gateRoundsFromEvents(events), [events]);
  const [picked, setPicked] = useState<number | null>(null);
  const latest = gates.rounds.at(-1);
  const selected = gates.rounds.find((r) => r.round === picked) ?? latest;
  const baseline = gates.baseline;
  const unchecked = gates.configured === false;
  const empty = (baseline?.results.length ?? 0) === 0 && (selected?.results.length ?? 0) === 0 && (selected?.verdicts?.length ?? 0) === 0;
  const base = baseline ? (baseline.finished ? `${plural(baseline.results.length, "gate")} ran` : "running") : "not run yet";

  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto" data-testid="gates-panel">
      <div className="w-full max-w-[100rem] space-y-6 px-6 py-6 max-sm:px-4 min-[1680px]:max-w-[176rem]">
        {gates.configured === false && <NoGatesWarning />}
        {!baseline && gates.rounds.length === 0 ? (
          <EmptyState
            className="px-0 text-left"
            title="The gates have not run yet"
            body="The baseline runs on the base commit after the workspace is ready. Each round after a change is compared with it."
          />
        ) : (
          <>
            <div className={cn("flex flex-wrap items-start gap-x-8 gap-y-4", wide ? "gap-x-16" : "justify-between")}>
              {selected && <RoundSummary round={selected} baseline={baseline} unchecked={unchecked} />}
              <RoundPicker rounds={gates.rounds} selected={selected?.round ?? -1} onSelect={setPicked} unchecked={unchecked} />
            </div>
            <RoundNotChecked round={selected} />
            <Panel title="Gates against the base commit" level={2} flush aside={<span data-testid="gates-base">Base commit (round 0): {base}</span>} className="pb-3">
              {!(unchecked && empty) && (
                <div className="px-3 max-sm:px-2">
                  <GatesTable key={picked ?? "latest"} first loaded={loaded} beside={wide} baseline={baseline} round={selected} running={selected?.running ?? NONE} baselineRunning={baseline?.running ?? NONE} />
                </div>
              )}
            </Panel>
          </>
        )}
      </div>
    </div>
  );
}
