import { EARLIER_BLOCKERS, entryText, gateKey, notSent, notSentLabel, presetText, runPreset, sentToFixState, ticketLabel, type EvidencePack, type Finding, type GateRound, type Run, askedDecisionIndexes, planQuestionsOf, type DecisionEntry } from "@brt/protocol";
import { useId, useMemo, useState } from "react";
import { FactList, type Fact } from "../../components/app/fact-list.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { StatusBadge, type Tone } from "../../components/app/status-badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { atLeast, cost, incompleteNote, turnOpen, webUrl, withOpenTurn } from "../../format.ts";
import { otherAgent } from "../../agents/title.ts";
import { changeSummary, findingGroups, isWorkspacePack, reposOfRounds, reviewFixes, roundOfRepo } from "../../pipeline/evidence.ts";
import { roundsAfterBaseline } from "../../pipeline/gates.ts";
import { AgentContextList, contextSummary } from "./AgentContext.tsx";
import { findingTarget } from "./checkItems.ts";
import { decisionKey, shortTexts } from "./path.ts";
import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { FailedDetail, GatesTable, RoundNotChecked, RoundPicker } from "../run/Pipeline.tsx";
import { AsWritten, Markdown, MarkdownLine } from "../shared/Markdown.tsx";
import { isConstraintRow } from "../shared/ConstraintRow.tsx";
import { ConstraintRows } from "./constraints.tsx";
import { MemoryServedPart } from "./memory-served.tsx";
import { MISSING_REVIEW, reviewPending, type MissingReview } from "./review-state.ts";
import { Excerpt, excerptsOf, type Excerpts } from "./excerpt.tsx";
import { EvidenceSection, NO_LINES, plural, shownLines, useReveal } from "./shared.tsx";
import { visible } from "./shown.tsx";
import { useWide } from "../shared/wide.ts";
import { cn } from "../../lib/utils.ts";

const SEVERITY: Record<string, { label: string; tone: Tone } | undefined> = {
  blocker: { label: "Blocker", tone: "danger" },
  major: { label: "Major", tone: "attention" },
  minor: { label: "Minor", tone: "neutral" },
  note: { label: "Note", tone: "neutral" },
};
const ORDER = ["blocker", "major", "minor", "note"] as const;
// Defensive: the protocol parse refuses an unknown severity today, so this only guards against a looser schema.
const severityOf = (f: Finding) => SEVERITY[f.severity] ?? { label: String(f.severity), tone: "neutral" as const };
const rank = (f: Finding) => {
  const i = (ORDER as readonly string[]).indexOf(f.severity);
  return i === -1 ? ORDER.length : i;
};
const serious = (f: Finding) => f.severity === "blocker" || f.severity === "major";
const byOrder = (findings: readonly Finding[]) => [...findings].sort((a, b) => rank(a) - rank(b));

// A finding's file and line: a button to that line of the change when the change shows it, else to the file.
function FindingPlace({ finding, target }: { finding: Finding; target: string | undefined }) {
  const reveal = useReveal();
  const text = `${finding.file ?? ""}${finding.line !== undefined ? `:${finding.line}` : ""}`;
  if (target === undefined) return <span className="font-mono text-body break-words text-muted">{text}</span>;
  return (
    <button type="button" className="font-mono text-body link" onClick={() => reveal.reveal(target)} data-target={target}>
      {text}
    </button>
  );
}

// What stops a delivery stands out: its text has the size for reading and its lines of the change are beside it. Minor
// findings and notes are one click away, or, with `all`, calmer rows under it. roomy: the lines stand beside every finding.
function FindingList({ findings, targetOf, excerptOf, all = false, slim = false, roomy = false }: { findings: readonly Finding[]; targetOf: (f: Finding) => string | undefined; excerptOf?: Excerpts | undefined; all?: boolean; slim?: boolean; roomy?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const sorted = useMemo(() => byOrder(findings).map((f) => ({ f, lines: serious(f) || roomy ? excerptOf?.(f) : undefined })), [findings, excerptOf, roomy]);
  const shown = sorted.filter(({ f }) => serious(f));
  const more = sorted.length - shown.length;
  const rows = open || all ? sorted : shown;
  return (
    <div>
      {rows.length > 0 && (
        <ul id={id} className="divide-y divide-line rounded-lg border border-line bg-surface px-5 max-sm:px-4">
          {rows.map(({ f, lines }, i) => (
            <li key={i} className={cn("flex items-start gap-x-3 gap-y-1.5 py-4 max-sm:flex-col", slim && "flex-col")} data-severity={f.severity}>
              <StatusBadge tone={severityOf(f).tone} className="w-20">
                {severityOf(f).label}
              </StatusBadge>
              <div className={cn("min-w-0 flex-1 max-sm:w-full", roomy ? "grid grid-cols-[clamp(28rem,27vw,44rem)_minmax(0,1fr)] items-start gap-x-8" : "space-y-2")}>
                <div className="min-w-0 space-y-2">
                  <p className={cn("max-w-prose text-ink", serious(f) && !slim ? "text-title font-bold" : "text-body font-semibold")}>
                    <MarkdownLine text={f.title} />
                  </p>
                  {f.file && <FindingPlace finding={f} target={targetOf(f)} />}
                  {f.detail && <Markdown by="reviewer" size={serious(f) && !slim ? "read" : "body"} text={f.detail} />}
                </div>
                {lines ? <Excerpt block={lines} /> : roomy && f.file !== undefined && <p className="text-body text-muted">The change does not show this line.</p>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {shown.length === 0 && !open && <p className={cn("text-body text-muted", all && rows.length > 0 && "mt-2")}>No blocker or major finding.</p>}
      {more > 0 && !all && (
        <Button type="button" variant="link" size="xs" className="mt-2 px-0" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {open ? "Show less" : `Show ${more} more (${plural(more, "minor finding or note", "minor findings and notes")})`}
        </Button>
      )}
    </div>
  );
}

// Their lines are those of the change that the earlier review read, so they do not link to the change of now.
export const placeInRepo = (f: Finding): Finding => (f.repo === undefined ? f : { ...f, file: f.file === undefined ? f.repo : `${f.repo}/${f.file}` });

function SentToFix({ pack, beside = false }: { pack: EvidencePack; beside?: boolean }) {
  if (!pack.blockers_sent_to_fix?.length) return null;
  return (
    <div className={cn("space-y-3", beside ? "max-xl:pt-3" : "pt-3")} data-testid="sent-to-fix">
      <h3 className="text-title font-bold">{EARLIER_BLOCKERS}</h3>
      {pack.blockers_sent_to_fix.map((sent) => {
        const state = sentToFixState(pack, sent);
        return (
          <div key={sent.fix} className="space-y-2" data-state={state}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <StatusBadge tone="attention">{notSent(sent) ? notSentLabel(sent) : `${state === "no_blocker_since" ? "No blocker after" : "Sent to"} review fix round ${sent.fix}`}</StatusBadge>
              <p className="min-w-0 text-body text-muted">
                {notSent(sent) ? "" : `Found by review ${sent.review}. `}
                {entryText(pack, sent)}
              </p>
            </div>
            {sent.blockers.length > 0 && <FindingList findings={isWorkspacePack(pack) ? sent.blockers.map(placeInRepo) : sent.blockers} targetOf={() => undefined} slim={beside} />}
          </div>
        );
      })}
    </div>
  );
}

// `raw` is the pack with the names as they are, which the change is matched by; `pack` is what is shown.
// links false: the page of the review itself, without the change. A place in a file is only text there, its lines of the
// change stand under the finding, and every finding is on the page.
export function FindingsSection({ pack, raw = pack, missing = "none", links = true }: { pack: EvidencePack; raw?: EvidencePack; missing?: MissingReview | null; links?: boolean }) {
  const roomy = useWide() && !links;
  const shown = useMemo(() => shownLines(raw), [raw]);
  const names = useMemo(() => new Map((raw.review?.findings ?? []).flatMap((f) => (f.file === undefined ? [] : [[visible(f.file), f.file] as const]))), [raw]);
  const findings = pack.review?.findings ?? [];
  const excerpts = useMemo(() => (links ? undefined : excerptsOf(raw, roomy ? 12 : undefined)), [links, raw, roomy]);
  const excerptOf = excerpts && ((f: Finding) => excerpts(f.file === undefined ? f : { ...f, file: names.get(f.file) ?? f.file }));
  const counts = ORDER.flatMap((sev) => {
    const n = findings.filter((f) => f.severity === sev).length;
    return n === 0 ? [] : [`${n} ${sev === "blocker" || sev === "note" ? plural(n, sev, `${sev}s`).slice(String(n).length + 1) : `${sev} ${n === 1 ? "finding" : "findings"}`}`];
  });
  // What became of the earlier blockers has its own column where the page is only about the review.
  const beside = !links && Boolean(pack.blockers_sent_to_fix?.length);
  if (!pack.review) {
    return (
      <EvidenceSection title="Review" testId="review">
        <p className="flex items-start gap-2 text-body text-fg">
          {!reviewPending(missing) && <Mark kind="need" className="mt-[3px]" />}
          <span className="min-w-0">{MISSING_REVIEW[missing ?? "none"].section}</span>
        </p>
        <SentToFix pack={pack} />
      </EvidenceSection>
    );
  }
  const targetOf = (f: Finding) => (!links ? undefined : findingTarget(raw, f.file === undefined ? f : { ...f, file: names.get(f.file) ?? f.file }, (id) => shown.get(id) ?? NO_LINES));
  return (
    <EvidenceSection title="Review" testId="review" aside={plural(findings.length, "finding", "findings")}>
      {!links && counts.length > 0 && (
        <p className="flex items-start gap-3 text-lead font-extrabold text-ink" data-testid="review-lead">
          {findings.some((f) => f.severity === "blocker") && <Mark kind="failed" className="mt-1 size-4.5" />}
          The reviewer found {counts.length > 1 ? `${counts.slice(0, -1).join(", ")} and ${counts.at(-1)}` : counts[0]}
        </p>
      )}
      <div className={cn(beside && "grid grid-cols-[minmax(0,1fr)] items-start gap-x-10 gap-y-3 xl:grid-cols-[minmax(0,1fr)_23rem]")}>
        <AsWritten texts={[pack.review.summary, ...findings.map((f) => f.detail)]} lines={findings.map((f) => f.title)}>
          {pack.review.summary && <Markdown by="reviewer" size="read" className="mb-5" text={pack.review.summary} />}
          {findings.length === 0 ? (
            <p className="text-body text-fg">
              {pack.blockers_sent_to_fix?.length ? "The last review found nothing." : "The reviewer found nothing."}
            </p>
          ) : isWorkspacePack(pack) ? (
            findingGroups(pack).map((group) => (
              <div key={group.repo ?? ""} className="space-y-2" data-testid={group.repo === undefined ? "findings-whole-run" : `findings-repo-${group.repo}`}>
                <h3 className="text-body font-semibold text-ink">{group.repo === undefined ? "The whole change" : `Repo ${group.repo}`}</h3>
                <FindingList findings={group.findings} targetOf={targetOf} excerptOf={excerptOf} all={!links} roomy={roomy} />
              </div>
            ))
          ) : (
            <FindingList findings={findings} targetOf={targetOf} excerptOf={excerptOf} all={!links} roomy={roomy} />
          )}
        </AsWritten>
        <SentToFix pack={pack} beside={beside} />
      </div>
    </EvidenceSection>
  );
}

// Why a round failed when every gate verdict passed: the two checks of the orchestrator itself.
function orchestratorCheck(pack: EvidencePack): string | null {
  const verdicts = pack.latest?.verdicts;
  if (pack.gates_passed || pack.latest?.passed === true || !verdicts || verdicts.some((v) => v.verdict === "failed" && v.required)) return null;
  const change = changeSummary(pack);
  if (change && change.files === 0) return "The change is empty. The orchestrator fails a round without a change.";
  if (change && change.added + change.removed > 5000) return "The change has more than 5,000 changed lines. The orchestrator fails a round with a change this large.";
  if (change?.truncated) return "The change is too large to show in full. The orchestrator fails a round whose patch was cut.";
  return "The round failed on a check of the orchestrator, not on a gate.";
}

// A workspace run: one table per repo with rows, then the checks about the whole run.
function RepoGates({ pack, round }: { pack: EvidencePack; round: GateRound | undefined }) {
  const repos = reposOfRounds(pack, [pack.baseline, round]);
  const whole = roundOfRepo(round, undefined);
  return (
    <div className="space-y-3">
      {repos.map((repo) => (
        <div key={repo} data-testid={`gates-repo-${repo}`}>
          <h3 className="mb-0.5 text-body font-semibold text-ink">Repo {repo}</h3>
          <GatesTable baseline={roundOfRepo(pack.baseline, repo)} round={roundOfRepo(round, repo)} />
        </div>
      ))}
      {(whole?.verdicts ?? []).length > 0 && (
        <div data-testid="gates-whole-run">
          <h3 className="mb-0.5 text-body font-semibold text-ink">The whole change</h3>
          <GatesTable baseline={undefined} round={whole} />
        </div>
      )}
    </div>
  );
}

function roundSummary(round: GateRound): string {
  const verdicts = round.verdicts ?? [];
  const passed = verdicts.filter((v) => v.verdict === "passed").length;
  const failed = verdicts.filter((v) => v.verdict === "failed").length;
  const broken = verdicts.filter((v) => v.verdict === "baseline_broken").length;
  const parts = [`${passed} passed`, failed > 0 ? `${failed} failed` : "", broken > 0 ? `${broken} broken on the base commit` : ""].filter((p) => p !== "");
  return `Round ${round.round}: ${plural(verdicts.length, "check", "checks")}, ${parts.join(", ")}.`;
}

// The verdict and the new failures always; the whole table and the older rounds one click away. A round that did
// not pass opens with its table.
export function GatesSection({ pack }: { pack: EvidencePack }) {
  const rounds = useMemo(() => roundsAfterBaseline(pack.rounds, pack.latest), [pack.rounds, pack.latest]);
  const [picked, setPicked] = useState<number | null>(null);
  // The person's choice; a close holds only for the round it was made on, so a new failing round opens the table again.
  const [chosen, setChosen] = useState<{ open: boolean; round: number | undefined } | null>(null);
  const tableId = useId();
  const selected = rounds.find((r) => r.round === picked) ?? rounds.at(-1);
  const latest = rounds.at(-1);
  const open = chosen?.open === true || (chosen?.round !== latest?.round && latest?.passed !== true);
  const setOpen = (next: boolean) => setChosen({ open: next, round: latest?.round });
  const extra = orchestratorCheck(pack);
  const failing = (selected?.verdicts ?? []).filter((v) => v.verdict === "failed" && v.required && !isConstraintRow(v));
  return (
    <EvidenceSection
      title="Gates against the base commit"
      testId="gates"
      actions={
        pack.gates_configured &&
        selected !== undefined && (
          <Button type="button" variant="ghost" size="xs" aria-expanded={open} aria-controls={tableId} onClick={() => setOpen(!open)}>
            <ChevronRightIcon size={11} className={open ? "rotate-90" : ""} />
            {open ? "Hide the gate table" : `Show the gate table${rounds.length > 1 ? ` and ${plural(rounds.length - 1, "older round", "older rounds")}` : ""}`}
          </Button>
        )
      }
    >
      <div className="space-y-2">
        {!pack.gates_configured ? (
          <p className="flex items-start gap-2 text-body text-fg">
            <Mark kind="need" className="mt-[3px]" />
            No gates are configured for this repo. No test, lint or build ran.
          </p>
        ) : selected === undefined ? (
          <p className="text-body text-muted">No gate round ran after the change.</p>
        ) : (
          <>
            <p className="text-body text-fg" data-testid="gates-summary">
              {roundSummary(selected)}
            </p>
            {failing.length > 0 && (
              <ul className="space-y-1 text-body">
                {failing.map((v) => (
                  <li key={gateKey(v)} className="flex items-start gap-2 text-fg">
                    <Mark kind="failed" className="mt-[3px]" />
                    <span className="min-w-0">
                      <span className="font-mono">{gateKey(v)}</span> failed
                      <FailedDetail verdict={v} baseline={pack.baseline} otherwise="" />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <ConstraintRows pack={pack} round={selected} />
        {extra && (
          <p className="flex items-start gap-2 text-body text-fg">
            <Mark kind="failed" className="mt-[3px]" />
            {extra}
          </p>
        )}
        <RoundNotChecked round={selected} />
      </div>
      {open && pack.gates_configured && selected !== undefined && (
        <div id={tableId} className="space-y-2">
          <RoundPicker rounds={rounds} selected={selected.round} onSelect={setPicked} />
          {isWorkspacePack(pack) ? <RepoGates pack={pack} round={selected} /> : <GatesTable baseline={pack.baseline} round={selected} />}
        </div>
      )}
    </EvidenceSection>
  );
}

function Decided({ entries }: { entries: readonly DecisionEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div data-testid="decided-by-you">
      <p className="text-body font-semibold text-ink">Decided by a person ({entries.length})</p>
      <ul className="mt-1.5 space-y-1.5 text-body">
        {entries.map((d) => (
          <li key={decisionKey(d)}>
            <span className="text-muted">
              <MarkdownLine text={d.decision} />
            </span>
            <p className="text-body text-fg">
              <Answered entry={d} />
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Answered({ entry }: { entry: DecisionEntry }) {
  return (
    <>
      {entry.answer === "change" ? "Change asked" : "Accepted"}
      {entry.by?.name !== undefined && ` by ${entry.by.name}`}
      {entry.text !== undefined && <span className="whitespace-pre-wrap">: {entry.text}</span>}
    </>
  );
}

export function ReportSection({ pack }: { pack: EvidencePack }) {
  const report = pack.report;
  const all = report?.open_decisions ?? [];
  const open = askedDecisionIndexes(pack);
  const short = shortTexts(report);
  const questions = planQuestionsOf(report, pack.plan_step?.answers);
  const decided = (pack.decisions ?? []).filter((d) => !d.open);
  const kept = (pack.decisions ?? []).filter((d) => d.kept !== undefined);
  return (
    <EvidenceSection title="What the agent says it did" testId="report">
      {report ? (
        <AsWritten className="max-w-3xl" texts={[report.summary, ...all]} lines={[report.headline, ...short, ...decided.map((d) => d.decision)]}>
          <div className="space-y-4">
            {report.headline?.trim() && (
              <p className="max-w-prose text-title font-semibold text-ink">
                <MarkdownLine text={report.headline} />
              </p>
            )}
            <Markdown by="agent" size="read" text={report.summary} />
            <div data-testid="open-decisions" className="pt-3">
              <p className="flex items-start gap-2 text-title font-bold text-ink">
                {open.length > 0 && <Mark kind="need" className="mt-[3px]" />}
                <span className="min-w-0">
                  Open decisions{open.length > 0 && ` (${open.length})`}
                  <span className="font-normal text-muted">: choices the agent made alone, where it would have asked you</span>
                </span>
              </p>
              {open.length === 0 ? (
              <p className="mt-1 text-body text-muted">{decided.length + kept.length > 0 ? "None. Every one was decided by a person." : "None. The agent reports no choice that needed you."}</p>
              ) : (
                <ol className="mt-1 list-decimal divide-y divide-line pl-6 text-body text-fg marker:text-muted">
                  {open.map((i) => (
                    <li key={i} value={i + 1} className="space-y-0.5 py-3 pl-1">
                      {short[i] !== undefined && (
                        <span className="block font-semibold text-ink">
                          <MarkdownLine text={short[i]} />
                        </span>
                      )}
                      <Markdown by="agent" text={all[i] ?? ""} />
                      {questions[i] !== undefined && (
                        <span className="block text-muted">
                          The agent says it is about a question answered in the plan: <bdi>{questions[i].answer}</bdi>
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>
            <Decided entries={decided} />
          {kept.length > 0 && (
            <p className="text-body text-muted" data-testid="kept-count">
              {plural(kept.length, "choice stands", "choices stand")} in this report with the same text as before, so the answer from the earlier round stays.
            </p>
          )}
            <p className="text-body text-muted">The agent wrote these texts. Nothing here was checked by a machine.</p>
          </div>
        </AsWritten>
      ) : (
        <p className="flex items-start gap-2 text-body text-fg">
          <Mark kind="need" className="mt-[3px]" />
          The implement session gave no valid report. See the problems above.
        </p>
      )}
    </EvidenceSection>
  );
}

function Instructions({ text, title = "Instructions given when the run started", testId = "instructions" }: { text: string; title?: string; testId?: string }) {
  return (
    <div className="max-w-3xl" data-testid={testId}>
      <p className="text-body font-semibold text-ink">{title}</p>
      <AsWritten texts={[text]}>
        <Markdown by="person" className="mt-1" text={text} />
      </AsWritten>
    </div>
  );
}

// open: the text of the ticket is on the page at once, for the view that is about the ticket.
export function TicketSection({ pack, open = false }: { pack: Pick<EvidencePack, "ticket" | "instructions">; open?: boolean }) {
  const t = pack.ticket;
  if (!t) {
    return pack.instructions ? (
      <EvidenceSection title="Ticket">
        <Instructions text={pack.instructions} />
      </EvidenceSection>
    ) : null;
  }
  const url = webUrl(t.url);
  const typed = t.number === undefined && t.key === undefined;
  return (
    <EvidenceSection title={typed ? "Task" : "Ticket"} aside={t.key === undefined ? <span className="font-mono">{t.repo}</span> : undefined}>
      <div className="space-y-3">
        <p className={cn("max-w-prose text-ink", open ? "text-lead font-bold" : "text-body font-medium")}>
          {!typed && <span className="text-muted">{ticketLabel(t)} </span>}
          <MarkdownLine text={t.title} />
          {url && (
            <a href={url} target="_blank" rel="noreferrer" className="ml-2 inline-flex items-center gap-0.5 text-body font-normal link">
              open
              <ArrowUpRightIcon size={11} />
            </a>
          )}
        </p>
        {!t.body.trim() ? (
          <p className="text-body text-muted">{typed ? "The task has no text." : "The ticket has no text."}</p>
        ) : open ? (
          <AsWritten texts={[t.body]}>
            <Markdown by={typed ? "person" : "ticket"} size="read" text={t.body} />
          </AsWritten>
        ) : (
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1 text-body text-muted hover:text-fg">
              <ChevronRightIcon size={11} className="transition-transform group-open:rotate-90" />
              {typed ? "Task text" : "Ticket text"}
            </summary>
            <AsWritten className="mt-2" texts={[t.body]}>
              <Markdown by={typed ? "person" : "ticket"} size="read" text={t.body} />
            </AsWritten>
          </details>
        )}
        {pack.instructions && <Instructions text={pack.instructions} />}
      </div>
    </EvidenceSection>
  );
}

const tokens = (n: number) => n.toLocaleString("en");

// Cost and the other facts that support the decision but do not decide it.
// What the run used and, when that is not it, what the preset says: the request can give its own value, and a person can
// change the cost limit later.
const usedFrom = (used: string | undefined, preset: string): string => (used === preset ? `${preset}, from the preset` : `${used ?? "none"} instead of ${preset}, the value of the preset`);

export function FactsSection({ pack, run }: { pack: EvidencePack; run: Pick<Run, "model" | "limits" | "kind" | "state" | "stage" | "agent"> }) {
  const usage = pack.usage;
  const price = cost(usage?.cost_usd_estimate);
  const facts: Fact[] = [
    { label: "Cost", value: withOpenTurn(price ? `${atLeast(usage) ? atLeast(usage) : "~"}${price}, an estimate, not a bill` : null, turnOpen(run), usage?.cost_usd_estimate) ?? "Not known yet", testId: "fact-cost" },
    { label: "Fix rounds", value: `${pack.fix_rounds} of ${runPreset(pack).fix_rounds}${reviewFixes(pack) > 0 ? ` for gate failures, and ${reviewFixes(pack)} after a review` : ""}` },
  ];
  const preset = pack.preset;
  if (preset !== undefined) {
    facts.push({ label: "Preset", value: `${preset.name}. ${presetText(preset)}`, testId: "fact-preset" });
    if (preset.max_cost_usd !== undefined) facts.push({ label: "Cost limit", value: usedFrom(cost(run.limits?.max_cost_usd) ?? undefined, cost(preset.max_cost_usd) ?? ""), testId: "fact-cost-limit" });
    // The models of a preset are for Claude.
    if (preset.model !== undefined && otherAgent(run) === null) facts.push({ label: "Model", value: usedFrom(run.model, preset.model), testId: "fact-model" });
    if (preset.review_model !== undefined && otherAgent(run) === null) facts.push({ label: "Model of the review", value: preset.review_model });
  }
  if (usage?.incomplete) facts.push({ label: "Usage", value: incompleteNote(run) });
  const more: Fact[] = usage
    ? [
        { label: "Input tokens", value: <span className="tabular-nums">{tokens(usage.input_tokens)}</span> },
        { label: "Output tokens", value: <span className="tabular-nums">{tokens(usage.output_tokens)}</span> },
        { label: "Cache read", value: <span className="tabular-nums">{tokens(usage.cache_read_tokens)}</span> },
        { label: "Cache write", value: <span className="tabular-nums">{tokens(usage.cache_creation_tokens)}</span> },
      ]
    : [];
  return (
    <EvidenceSection title="Facts" testId="facts">
      <div className="space-y-4">
        <FactList facts={facts} more={more} />
        {preset?.implement_instructions && <Instructions title="Instructions of the preset for the implement session" text={preset.implement_instructions} testId="preset-implement" />}
        {preset?.review_instructions && <Instructions title="Instructions of the preset for the review" text={preset.review_instructions} testId="preset-review" />}
      </div>
      {pack.agent_context && (
        <details className="group border-t border-line" data-testid="agent-context">
          <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-x-3 py-3 text-body font-medium text-fg select-none hover:text-ink">
            <span className="flex items-center gap-2">
              <ChevronRightIcon size={11} className="text-muted transition-transform group-open:rotate-90" />
              What the agent was told
            </span>
            <span className="text-body font-normal text-muted">{contextSummary(pack.agent_context)}</span>
          </summary>
          <div className="pb-3">
            <AgentContextList context={pack.agent_context} />
          </div>
        </details>
      )}
      <MemoryServedPart pack={pack} />
    </EvidenceSection>
  );
}
