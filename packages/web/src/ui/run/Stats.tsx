import { runStats, type Run, type RunStats, type StageStats, type Usage } from "@brt/protocol";
import { useId, useMemo, useState, type ReactNode } from "react";
import { Sentence } from "../../components/app/sentence.tsx";
import { EmptyState } from "../../components/app/empty-state.tsx";
import { Panel } from "../../components/app/panel.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table.tsx";
import { agentProgram } from "../../agents/title.ts";
import { isUnknownEvent, type FeedEvent } from "../../feed/feed-event.ts";
import { useNow } from "../../feed/react.tsx";
import { useWide } from "../shared/wide.ts";
import { COST_NOT_COUNTED, atLeast, cost, duration, incompleteNote, turnOpen, withOpenTurn } from "../../format.ts";
import { STAGE_LABEL } from "../../pipeline/build.ts";
import { ChevronRightIcon } from "lucide-react";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { isFinal } from "../shared/state.tsx";

export function buildRunStats(events: readonly FeedEvent[], now?: number): RunStats {
  return runStats(
    events.flatMap((e) => (isUnknownEvent(e) ? [] : [e.envelope])),
    now,
  );
}

const tokenSum = (usage: Usage): number => usage.input_tokens + usage.output_tokens + usage.cache_read_tokens + usage.cache_creation_tokens;

const NOT_REPORTED = "not reported";

const kilo = (n: number): string => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`);

export function tokenCount(usage: Usage | undefined): string {
  if (usage === undefined) return NOT_REPORTED;
  return `${atLeast(usage)}${kilo(tokenSum(usage))}`;
}

const tokenTotal = (usage: Usage | undefined): string => (usage === undefined ? "Tokens not reported," : `${atLeast(usage) && "At least "}${kilo(tokenSum(usage))} tokens`);

const costText = (usage: Usage | undefined): string => {
  const text = cost(usage?.cost_usd_estimate);
  if (text === null) return NOT_REPORTED;
  return `${atLeast(usage)}${text.startsWith("<") ? "" : "~"}${text}`;
};

const openCostText = (usage: Usage | undefined, open: boolean): string =>
  withOpenTurn(usage?.cost_usd_estimate === undefined ? null : costText(usage), open, usage?.cost_usd_estimate) ?? NOT_REPORTED;
// Rounded down, so a rate just under all is not shown as 100%.
const rate = (value: number | undefined): string => (value === undefined ? NOT_REPORTED : `${Math.floor(value * 100)}%`);

function stageName(stats: StageStats, run: Run): string {
  if (stats.stage === null) return run.kind === "ticket" ? "Outside a station" : "Session";
  const label = STAGE_LABEL[stats.stage];
  return stats.rounds > 1 ? `${label}, ${stats.rounds} rounds` : label;
}

function wallTime(stats: StageStats): string {
  if (stats.wall_ms === undefined) return NOT_REPORTED;
  return stats.open ? `${duration(stats.wall_ms)} so far` : duration(stats.wall_ms);
}

const callCount = (stats: StageStats): number => stats.tools.reduce((sum, t) => sum + t.calls, 0);

// A stage in which no session reported anything: no agent worked in it.
const noSession = (s: StageStats): boolean => s.turns === 0 && s.usage === undefined && s.tools.length === 0;

// A share of the whole as a length, so the eye finds the large one. The number stands beside it, and the word above.
function Share({ of, children }: { of: number; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <span aria-hidden="true" className="h-2 min-w-16 flex-1 overflow-hidden rounded-sm bg-raised max-sm:hidden">
        <span className="block h-full rounded-sm bg-idle" style={{ width: `${of > 0 ? Math.max(1, Math.round(of * 100)) : 0}%` }} />
      </span>
      <span className="min-w-16 shrink-0 max-sm:ml-auto">{children}</span>
    </div>
  );
}

const share = (part: number | undefined, all: number): number => (part === undefined || all <= 0 ? 0 : part / all);

const th = "h-8 px-2 text-body text-muted";
const thNumber = `${th} text-right`;
const td = "px-2 py-2 text-right tabular-nums";

export function StatsPanel({ run, events }: { run: Run; events: readonly FeedEvent[] }) {
  const live = !isFinal(run.state);
  const now = useNow(live ? 1000 : 60_000);
  const stats = useMemo(() => buildRunStats(events, live ? now : undefined), [events, live, now]);
  const wide = useWide();
  const [chosen, setMore] = useState<boolean | undefined>(undefined);
  const more = chosen ?? wide;
  const moreId = useId();
  const open = turnOpen(run);
  const uncounted = open && !stats.usage?.cost_usd_estimate;
  const allTime = stats.stages.reduce((n, s) => n + (s.wall_ms ?? 0), 0);
  const allCost = stats.stages.reduce((n, s) => n + (s.usage?.cost_usd_estimate ?? 0), 0);
  const mostCalls = Math.max(0, ...stats.tools.map((t) => t.calls));
  const calls = stats.tools.reduce((n, t) => n + t.calls, 0);
  const failed = stats.tools.reduce((n, t) => n + t.errors, 0);
  const denied = stats.tools.reduce((n, t) => n + t.denied, 0);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="stats">
      <div className="w-full max-w-[100rem] space-y-6 px-6 py-6 max-sm:px-4 min-[1680px]:max-w-[132rem]">
        {stats.stages.length === 0 && stats.tools.length === 0 ? (
          <EmptyState
            className="px-0 text-left"
            title="No numbers yet"
            body="No session has reported tokens, turns or tool calls in this run yet. They show here as soon as the first session reports them."
          />
        ) : (
          <>
            <p className="max-w-3xl text-lead text-ink" data-testid="stats-total">
              {uncounted ? `Tokens and ${COST_NOT_COUNTED}` : `${tokenTotal(stats.usage)} for ${costText(stats.usage) === NOT_REPORTED ? "a cost that is not reported" : withOpenTurn(`${costText(stats.usage)}, an estimate and not a bill`, open, stats.usage?.cost_usd_estimate)}`}
              {stats.cache_hit_rate !== undefined && `, with ${rate(stats.cache_hit_rate)} cache hits`}. {stats.turns > 0 ? `${stats.turns} ${stats.turns === 1 ? "turn" : "turns"} in ${duration(stats.turn_ms)}` : live ? "No turn ended yet" : "No turn ended"}
              {`, with ${calls} tool ${calls === 1 ? "call" : "calls"}: ${failed} failed, ${denied} denied.`}
            </p>
            {stats.usage?.incomplete && <MarkedLine kind="need">{incompleteNote(run)}</MarkedLine>}

            <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 min-[1680px]:grid-cols-[minmax(0,1fr)_clamp(28rem,26vw,40rem)]">
              <Panel title="Per station" level={2} aside="Time and cost with their share of the run">
                <Table className="text-body" data-testid="stats-stages">
                  <TableHeader>
                    <TableRow className="border-line hover:bg-transparent">
                      <TableHead className={th}>Station</TableHead>
                      <TableHead className={`${thNumber} w-1/5`}>Time</TableHead>
                      <TableHead className={`${thNumber} w-1/5`}>Cost</TableHead>
                      <TableHead className={thNumber}>Turn time</TableHead>
                      <TableHead className={thNumber}>Turns</TableHead>
                      <TableHead className={thNumber}>Tokens</TableHead>
                      <TableHead className={thNumber}>Cache hits</TableHead>
                      <TableHead className={thNumber}>Tool calls</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {stats.stages.map((s) => (
                      <TableRow key={s.stage ?? "none"} className="border-line hover:bg-transparent" data-testid="stats-stage">
                        <TableCell className="px-2 py-2 font-medium text-fg">{stageName(s, run)}</TableCell>
                        <TableCell className={td}>
                          <Share of={share(s.wall_ms, allTime)}>{wallTime(s)}</Share>
                        </TableCell>
                        {noSession(s) ? (
                          <TableCell colSpan={6} className="px-2 py-2 text-right text-muted">
                            No session at this station
                          </TableCell>
                        ) : (
                          <>
                            <TableCell className={td}>
                              <Share of={share(s.usage?.cost_usd_estimate, allCost)}>{openCostText(s.usage, open && s.stage === (run.stage ?? null))}</Share>
                            </TableCell>
                            <TableCell className={td}>{s.turns > 0 ? duration(s.turn_ms) : "no turn ended"}</TableCell>
                            <TableCell className={td}>{s.turns}</TableCell>
                            <TableCell className={td}>{tokenCount(s.usage)}</TableCell>
                            <TableCell className={td}>{rate(s.cache_hit_rate)}</TableCell>
                            <TableCell className={td}>{callCount(s)}</TableCell>
                          </>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                <p className="mt-4 max-w-3xl text-body text-muted">
                  Time runs from the start to the end of the station, all rounds together; turn time is the time of the turns as {agentProgram(run)} reports them. Tokens and cost go to the station that was
                  running when the session reported them; the fix rounds are apart from the first build. Cache hits are the cache read tokens out of all input tokens. The cost is the estimate of{" "}
                  {agentProgram(run)}, not a billing figure.
                </p>
                <div>
                  <Button type="button" variant="ghost" size="sm" aria-expanded={more} aria-controls={moreId} onClick={() => setMore(!more)} className="text-body">
                    <ChevronRightIcon size={12} className={more ? "rotate-90" : ""} />
                    {more ? "Hide tokens by kind and tools per station" : "Show tokens by kind and tools per station"}
                  </Button>
                  {more && (
                    <div id={moreId} className="mt-2">
                      <Table className="text-body" data-testid="stats-detail">
                      <TableHeader>
                        <TableRow className="border-line hover:bg-transparent">
                          <TableHead className={th}>Station</TableHead>
                            <TableHead className={thNumber}>Input</TableHead>
                            <TableHead className={thNumber}>Output</TableHead>
                            <TableHead className={thNumber}>Cache read</TableHead>
                            <TableHead className={thNumber}>Cache write</TableHead>
                            <TableHead className={th}>Tools</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                          {stats.stages
                            .filter((s) => !noSession(s))
                            .map((s) => (
                              <TableRow key={s.stage ?? "none"} className="border-line hover:bg-transparent">
                              <TableCell className="px-2 py-2 font-medium text-fg">{stageName(s, run)}</TableCell>
                                {s.usage === undefined ? (
                                  <TableCell colSpan={4} className="px-2 py-2 text-right text-muted">
                                    {NOT_REPORTED}
                                </TableCell>
                              ) : (
                                <>
                                    <TableCell className={td}>{kilo(s.usage.input_tokens)}</TableCell>
                                    <TableCell className={td}>{kilo(s.usage.output_tokens)}</TableCell>
                                    <TableCell className={td}>{kilo(s.usage.cache_read_tokens)}</TableCell>
                                    <TableCell className={td}>{kilo(s.usage.cache_creation_tokens)}</TableCell>
                                </>
                              )}
                                <TableCell className="px-2 py-2 whitespace-normal">
                                  {s.tools.length === 0 ? <span className="text-muted">no tool call</span> : s.tools.map((t) => `${t.name} ${t.calls}`).join(", ")}
                              </TableCell>
                            </TableRow>
                          ))}
                      </TableBody>
                    </Table>
                    </div>
                )}
                </div>
              </Panel>

              <Panel title="Tools" level={2} aside={`${calls} ${calls === 1 ? "call" : "calls"}`}>
                {stats.tools.length === 0 ? (
                  <p className="text-body text-muted">No tool was called.</p>
              ) : (
                  <div className="max-w-3xl">
                    <Table className="text-body" data-testid="stats-tools">
                    <TableHeader>
                      <TableRow className="border-line hover:bg-transparent">
                          <TableHead className={th}>Tool</TableHead>
                          <TableHead className={`${thNumber} w-1/2`}>Calls</TableHead>
                          <TableHead className={thNumber}>Failed</TableHead>
                          <TableHead className={thNumber}>Denied</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                        {stats.tools.map((t) => (
                          <TableRow key={t.name} className="border-line hover:bg-transparent" data-testid="stats-tool">
                            <TableCell className="px-2 py-2 font-mono text-fg">{t.name}</TableCell>
                            <TableCell className={td}>
                              <Share of={share(t.calls, mostCalls)}>{t.calls}</Share>
                          </TableCell>
                            <TableCell className={`${td} ${t.errors > 0 ? "font-semibold text-ink" : "text-muted"}`}>{t.errors}</TableCell>
                            <TableCell className={`${td} ${t.denied > 0 ? "font-semibold text-ink" : "text-muted"}`}>{t.denied}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  </div>
              )}
                <Sentence className="mt-4 text-body text-muted">Calls of subagents count too. Failed does not count the calls that the policy denied.</Sentence>
              </Panel>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
