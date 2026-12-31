import { askedDecisionIndexes, changeRequestWords, continuedBranchText, evidenceWarnings, fewerPassed, notSent, remoteBranchPushText, sameTreeText, type BlockersSentToFix, type EnvironmentNote, type EvidencePack, type EvidenceWarning, type Run, type WarningKind } from "@brt/protocol";
import { useId, type ReactNode } from "react";
import { Mark } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { issueNotPicked, sentence, webUrl } from "../../format.ts";
import { matchPatch, splitPatch, type MatchedPatch } from "../../pipeline/patch.ts";
import { shortSha } from "../../transcript/build.ts";
import type { CheckItem } from "./checkItems.ts";
import { InfoIcon } from "lucide-react";
import { ChangedDuringGates, FileName, REPO_NOTE_KINDS, repoNoteText, unreadableText } from "./change.tsx";
import { placeInRepo } from "./details.tsx";
import { MISSING_REVIEW, missingReview, reviewPending } from "./review-state.ts";
import { plural, useReveal } from "./shared.tsx";
import { visible, visibleDeep } from "./shown.tsx";
import { scopeOf, uncheckedText } from "../../pipeline/evidence.ts";
import { AsWritten, MarkdownLine } from "../shared/Markdown.tsx";

type Tone = "failed" | "attention" | "info";

export type Warning = {
  key: string;
  tone: Tone;
  kind?: string;
  target?: string;
  body: ReactNode;
  // The words of the item in the steps. A row without one reads its body there.
  name?: string;
  detail?: string;
  // The kind of a row that has none, for the words about what a person can do.
  about?: string;
  // A small remark: it shows as a count, and an approval still names it.
  remark?: true;
  // The entry of open_decisions, or of the earlier blockers, that the row is about.
  decision?: number;
  // The page keeps the answer of an earlier round for it.
  kept?: true;
  fix?: number;
  // What a person chose or typed about the row and did not send, in words. Empty when the body says it.
  unsent?: string;
};

export const CREDENTIAL_ADVICE = "BRT's database and backups already hold it: change the credential where it was made, then ask for changes.";

// Kinds of checkItems that have a fuller note of their own below; the list shows that note instead.
const NOTED: ReadonlySet<CheckItem["kind"]> = new Set(["no_gates", "unfetched_base", "remote_branch"]);

const OtherBranch = ({ branch, other }: { branch: string | undefined; other: NonNullable<EvidencePack["other_branch"]> }) => (
  <span data-testid="other-branch" className="[overflow-wrap:anywhere]">
    The machine prepared the run on the branch <code className="font-mono">{branch}</code>, not on <code className="font-mono">{other.expected}</code>, {other.sent === true ? "the one the server sent" : "the one the ticket gives"}. An approval delivers to <code className="font-mono">{branch}</code>.
  </span>
);

const lostEventsText = (count: number): string =>
  `${count === 1 ? "One event of this run is" : `${count} events of this run are`} missing: the server lost ${count === 1 ? "it" : "them"}, probably because its database was restored from a backup. A gate result, a refused command or a commit can be missing on this page. Look at the change on the forge too.`;

const roundsText = (rounds: readonly number[]) => (rounds.length === 1 ? `round ${rounds[0]}` : `rounds ${rounds.join(", ")}`);

// Where the page shows each warning kind of the protocol. Adding a kind there fails the type check here until the
// page says where it shows it.
const SHOWN: Readonly<Record<WarningKind, string>> = {
  blocker_finding: "checklist item",
  major_finding: "checklist item",
  disputed_blocker: "row disputed",
  no_review: "checklist item",
  open_decision: "checklist item",
  no_gates: "row no-gates",
  repo_no_gates: "repo note",
  baseline_broken: "checklist item",
  constraint_failed: "checklist item and gates section",
  check_incomplete: "row unchecked",
  fewer_tests_passed: "row fewer-tests",
  environment_changed: "row environment",
  change_got_smaller: "row smaller",
  changed_during_gates: "checklist item, or row during for one repo",
  touched_during_gates: "row touched",
  unreadable_change: "row unreadable",
  binary_file: "file row and report problems",
  gitattributes_changed: "report problems",
  ignored_paths: "repo note, or report problems for one repo",
  repo_setup_error: "repo note",
  repo_sandbox_opened: "repo note",
  issue_not_picked: "row not-picked",
  report_problems: "row problems",
  unfetched_base: "row unfetched",
  remote_branch: "row remote",
  branch_choice: "row remote",
  other_branch: "row other-branch",
  sandbox_opened: "row sandbox",
  gate_sandbox_off: "row sandbox",
  gate_sandbox_unreported: "row sandbox-unreported",
  gate_net_fallback: "row net-fallback",
  gate_net_host: "row sandbox",
  gate_cache_shared: "row sandbox",
  gate_allow_opened: "row gate-allow",
  policy_denials: "row denials",
  events_lost: "row lost",
  credential_in_change: "checklist item",
};
export const shownAt = (kind: WarningKind): string => SHOWN[kind];

const SANDBOX_ROW: ReadonlySet<WarningKind> = new Set(["sandbox_opened", "gate_sandbox_off", "gate_net_host", "gate_cache_shared"]);

// The rounds, or the setup steps without an index, of the pack or of one repo of it.
const sandboxOf = (pack: EvidencePack, repo: string | undefined) => (repo === undefined ? pack : pack.repos?.find((r) => r.repo === repo));

// Gates that reached the worker's network because the proxy was not there. Nobody chose that.
const fellBack = (pack: EvidencePack, w: EvidenceWarning): boolean => {
  const from = sandboxOf(pack, w.repo);
  if (w.index === undefined) return from?.setup_sandbox?.gate_net === "host" && from.setup_sandbox.gate_net_fallback === true;
  const round = from?.sandbox_rounds?.[w.index];
  return round?.gate_net === "host" && round.gate_net_fallback === true && !round.network_off && round.gate_sandbox !== false;
};

// A kept answer is a choice of the person: the row stays and asks for nothing.
const decisionRow = (index: number, asked: ReadonlySet<number>): Partial<Warning> => ({ decision: index, ...(asked.has(index) ? {} : { tone: "info", kept: true as const }) });

const NOT_COMPARED: Record<NonNullable<EnvironmentNote["not_compared"]>, string> = {
  too_large: "it is too large",
  no_state: "it was there before BRT saw the gates make it",
  unreadable: "a part of it cannot be read",
};

// The page shows a row as Markdown, which would take the underscores of __init__.py away.
const asCode = (path: string): string => (path.includes("`") ? path : `\`${path}\``);

function environmentText({ files, more, not_compared, ...note }: EnvironmentNote): string {
  const folder = asCode(note.folder);
  const names = files.map((file) => (file === "" ? folder : asCode(file))).join(", ");
  const changed = files.length === 0 ? "" : `Files changed in ${folder} after the first gates: ${names}${more === true ? ", and more" : ""}.`;
  if (not_compared === undefined) return changed;
  return `${changed === "" ? "" : `${changed} `}BRT could not check ${folder} for changes: ${NOT_COMPARED[not_compared]}.`;
}

/**
 * Every warning of the evidence, in the order of the decision: what the review and the agent said, what the gates
 * could not check, what the change hides, where the run started from, what the sandbox let through, and what the
 * policy refused. The rows come from evidenceWarnings, the list the automatic delivery decision reads. The list and
 * its count are the same for the verdict line and the warnings section.
 */
export function buildWarnings(run: Run, pack: EvidencePack, items: readonly CheckItem[], matched: MatchedPatch | null): Warning[] {
  const out: Warning[] = [];
  const list = evidenceWarnings(pack, run);
  const of = (kind: WarningKind, repo?: string) => list.filter((w) => w.kind === kind && w.repo === repo);
  const single = pack.repos === undefined;
  const missing = missingReview(run, pack);
  // The bodies only show it.
  const said = visibleDeep(pack);
  for (const w of of("disputed_blocker")) {
    const sent = said.blockers_sent_to_fix?.[w.index ?? -1];
    if (sent !== undefined) out.push({ key: `disputed-${sent.fix}`, fix: sent.fix, tone: w.tone, kind: w.kind, target: "evidence-review", body: <DisputedBlockers sent={sent} workspace={!single} /> });
  }
  const serious = [...(pack.review?.findings ?? []).filter((f) => f.severity === "blocker"), ...(pack.review?.findings ?? []).filter((f) => f.severity === "major")];
  const openDecisions = of("open_decision");
  const asked = new Set(askedDecisionIndexes(pack));
  let finding = 0;
  let decision = 0;
  items.forEach((item, i) => {
    if (NOTED.has(item.kind) || (item.kind === "changed_during_gates" && single)) return;
    if (item.kind === "no_review" && reviewPending(missing)) return;
    const body = item.kind === "no_review" && (missing === "invalid" || missing === "stopped") ? `${MISSING_REVIEW[missing].headline} Nobody but you reads this change.` : item.text;
    const detail = item.kind === "finding" ? serious[finding++]?.detail : undefined;
    out.push({
      key: `item-${i}`,
      tone: item.tone,
      kind: item.kind,
      ...(item.target !== undefined ? { target: item.target } : {}),
      body: item.kind === "credential" ? `${body}. ${CREDENTIAL_ADVICE}` : body,
      name: body,
      ...(detail ? { detail } : {}),
      ...(item.kind === "decision" ? decisionRow(openDecisions[decision++]?.index ?? 0, asked) : {}),
      // A check that the base commit fails too says nothing about this change.
      ...(item.kind === "changed_during_gates" || item.old === true ? { remark: true as const } : {}),
    });
  });
  if (of("no_gates").length > 0) out.push({ key: "no-gates", tone: "attention", kind: "no_gates", name: "No gates are configured: nothing checked this change", body: <NoGates /> });
  // When nothing was checked, the row about the gates is the problem and says it already.
  if (of("check_incomplete").length > 0) {
    const text = `Not all of the change was checked: ${visible(uncheckedText(pack, true))}`;
    out.push({ key: "unchecked", tone: "attention", kind: "check_incomplete", target: "evidence-gates", name: text, body: text, ...(scopeOf(pack) === "none" ? { remark: true as const } : {}) });
  }
  const fewer = of("fewer_tests_passed")[0];
  if (fewer !== undefined) {
    const text = `Fewer tests passed than before the change: ${visible(fewerPassed(pack.latest, pack.baseline?.results).map((f) => f.text).join("; "))}.`;
    out.push({ key: "fewer-tests", tone: fewer.tone, kind: fewer.kind, target: "evidence-gates", name: text, body: text });
  }
  for (const w of list.filter((row) => row.kind === "environment_changed")) {
    const from = w.repo === undefined ? pack : pack.repos?.find((r) => r.repo === w.repo);
    const notes = from?.environments ?? [];
    const place = `${notes.map((note) => asCode(note.folder)).join(", ")}${w.repo === undefined ? "" : ` (repo ${w.repo})`}`;
    const name = notes.some((note) => note.files.length > 0) ? `The Python environment of the gates changed: ${place}` : `The Python environment of the gates was not compared: ${place}`;
    out.push({ key: w.repo === undefined ? "environment" : `environment-${w.repo}`, tone: w.tone, kind: w.kind, name, body: <p><MarkdownLine text={visible(`${w.repo === undefined ? "" : `Repo ${w.repo}: `}${notes.map(environmentText).join(" ")}`)} /></p> });
  }
  const large = of("change_got_smaller")[0]?.index;
  if (large !== undefined) out.push({ key: "smaller", tone: "attention", kind: "change_got_smaller", target: "evidence-gates", name: "The change was larger before: work can be missing", body: `In round ${large} the change was larger than the limit. It got smaller since, and no gate can tell whether something was left out.` });
  if (single && of("changed_during_gates").length > 0) out.push({ key: "during", tone: "attention", kind: "changed_during_gates", remark: true, name: "Files changed while the gates ran", body: <ChangedDuringGates paths={pack.changed_during_gates} /> });
  if (single) {
    const unreadable = of("unreadable_change")[0];
    const text = unreadable === undefined ? null : unreadableText(pack.diff, matched);
    if (unreadable !== undefined && text) out.push({ key: "unreadable", tone: unreadable.tone, target: "evidence-change", name: "Not the whole change can be shown", body: <span data-testid="unreadable-files">{text}</span> });
  } else {
    for (const repo of pack.repos ?? []) {
      const diff = repo.diff;
      const unreadable = of("unreadable_change", repo.repo)[0];
      const text = diff && unreadable !== undefined ? unreadableText(diff, matchPatch(diff.files, splitPatch(diff.patch))) : null;
      if (unreadable !== undefined && text) out.push({ key: `unreadable-${repo.repo}`, tone: unreadable.tone, name: `Repo ${repo.repo}: not the whole change can be shown`, body: <span data-testid="unreadable-files">Repo {repo.repo}: {text}</span> });
      const notes = REPO_NOTE_KINDS.filter((kind) => of(kind, repo.repo).length > 0).map((kind) => repoNoteText(kind, repo) ?? "");
      for (const [i, note] of notes.entries()) {
        const opened = note === repoNoteText("repo_sandbox_opened", repo);
        out.push({ key: `repo-${repo.repo}-${i}`, tone: "attention", about: REPO_NOTE_KINDS.find((kind) => repoNoteText(kind, repo) === note) ?? "", body: `Repo ${repo.repo}: ${note}`, name: `Repo ${repo.repo}: ${note}`, ...(opened ? { remark: true as const } : {}) });
      }
    }
  }
  const number = run.ticket?.number;
  if (of("issue_not_picked").length > 0 && number !== undefined) out.push({ key: "not-picked", tone: "attention", name: "The repo of the issue was not picked", body: issueNotPicked(run.repo, number) });
  if (of("report_problems").length > 0) out.push({ key: "problems", tone: "attention", name: pack.report_problems.length === 1 ? (pack.report_problems[0] ?? "") : `${pack.report_problems.length} report and change problems`, body: <ReportProblems problems={said.report_problems} /> });
  if (list.some((w) => w.kind === "unfetched_base")) out.push({ key: "unfetched", tone: "attention", kind: "unfetched_base", name: "Started from the local copy of the default branch", body: <UnfetchedBase pack={said} /> });
  if (pack.other_branch !== undefined && of("other_branch").length > 0) out.push({ key: "other-branch", tone: "attention", kind: "other_branch", name: "An approval delivers to another branch", body: <OtherBranch branch={said.branch} other={said.other_branch ?? pack.other_branch} /> });
  const remote = list.filter((w) => w.kind === "remote_branch");
  if (remote.length > 0) {
    const refused = remote.some((w) => w.tone === "failed");
    out.push({ key: "remote", tone: refused ? "failed" : "attention", kind: "remote_branch", name: refused ? "The push will be refused: the branch holds other commits" : "The branch already existed on the remote", body: <RemoteBranch run={run} pack={said} /> });
  } else if (of("branch_choice").length > 0) {
    out.push({ key: "remote", tone: "info", kind: "remote_branch", body: <RemoteBranch run={run} pack={said} /> });
  }
  // Gates that ran with no sandbox at all are not a small remark.
  const unconfined = list.some((w) => w.kind === "gate_sandbox_off");
  const fallbacks = list.filter((w) => w.kind === "gate_net_fallback" && fellBack(pack, w));
  if (fallbacks.length > 0) out.push({ key: "net-fallback", tone: "attention", name: "Gates reached the worker's network: the proxy was not available", body: <NetFallback pack={pack} warnings={fallbacks} /> });
  // A gate round that ran nothing, without gates, has nothing to report.
  const ran = (repo: string | undefined) => {
    if (repo === undefined) return pack.gates_configured;
    const entry = pack.repos?.find((r) => r.repo === repo);
    return entry?.gates_configured === true && entry.setup_error === undefined;
  };
  const silent = list.filter((w) => w.kind === "gate_sandbox_unreported" && ran(w.repo));
  if (silent.length > 0) out.push({ key: "sandbox-unreported", tone: "attention", name: "A gate round did not report its sandbox", body: <Unreported repos={silent.flatMap((w) => w.repo ?? [])} /> });
  // The host network of a fallback is the row above, not a choice.
  const chosen = list.filter((w) => SANDBOX_ROW.has(w.kind) && !(w.kind === "gate_net_host" && fellBack(pack, w)));
  if (chosen.length > 0) out.push({ key: "sandbox", tone: "attention", ...(unconfined ? { name: "Gates ran without the gate sandbox" } : { name: "The repo's settings changed the gate sandbox", remark: true as const }), body: <SandboxOpened pack={said} /> });
  if (list.some((w) => w.kind === "gate_allow_opened")) out.push({ key: "gate-allow", tone: "attention", remark: true, name: "The worker opens targets to setup and gates", body: <GateAllow pack={said} /> });
  const touched = list.filter((w) => w.kind === "touched_during_gates").flatMap((w) => w.repo ?? []);
  if (touched.length > 0) out.push({ key: "touched", tone: "attention", remark: true, name: "Gates wrote to a repo without a change", body: `Gates wrote to ${touched.length === 1 ? "a repo" : "repos"} without a change, and that is not delivered: ${touched.join(", ")}.` });
  if (of("policy_denials").length > 0) out.push({ key: "denials", tone: "attention", remark: true, name: `The policy refused ${plural(pack.policy_denials.length, "action", "actions")}`, body: <Denials pack={said} /> });
  const lost = of("events_lost")[0]?.count;
  if (lost !== undefined) out.push({ key: "lost", tone: "attention", name: "Events of this run are missing", body: lostEventsText(lost) });
  return out.map(shownRow).sort((a, b) => RANK[a.tone] - RANK[b.tone]);
}

// Texts hold file names, gate names and words of the agent.
const shownRow = (w: Warning): Warning => ({
  ...w,
  ...(typeof w.body === "string" ? { body: visible(w.body) } : {}),
  ...(w.name !== undefined ? { name: visible(w.name) } : {}),
  ...(w.detail !== undefined ? { detail: visible(w.detail) } : {}),
});

// The four groups of what is open. Every row is in one of them, so the step, the bar, the decision and the dialog count
// the same things. An info row repeats a choice of the person and asks for nothing: it is in none.
export type OpenGroup = "questions" | "problems" | "unsent" | "remarks";
export type OpenCount = Record<OpenGroup, number>;
export const NOTHING_OPEN: OpenCount = { questions: 0, problems: 0, unsent: 0, remarks: 0 };
const GROUPS: readonly OpenGroup[] = ["problems", "questions", "unsent", "remarks"];

export function groupOf(w: Warning): OpenGroup | null {
  if (w.tone === "info") return null;
  if (w.unsent !== undefined) return "unsent";
  if (w.decision !== undefined || w.fix !== undefined) return "questions";
  return w.remark === true ? "remarks" : "problems";
}

// The warnings that an approval must confirm.
export const openItems = (warnings: readonly Warning[]): Warning[] => GROUPS.flatMap((group) => warnings.filter((w) => groupOf(w) === group));

export function openCount(warnings: readonly Warning[]): OpenCount {
  const count = { ...NOTHING_OPEN };
  for (const w of warnings) {
    const group = groupOf(w);
    if (group !== null) count[group] += 1;
  }
  return count;
}

const WORDS: Record<OpenGroup, readonly [string, string]> = {
  questions: ["question", "questions"],
  problems: ["problem", "problems"],
  unsent: ["change not sent", "changes not sent"],
  remarks: ["remark", "remarks"],
};

// "3 problems, 2 questions, 1 remark": the same words wherever the count shows.
export const openText = (count: OpenCount): string => GROUPS.flatMap((group) => (count[group] > 0 ? [plural(count[group], ...WORDS[group])] : [])).join(", ");

const GROUP_TITLE: Record<OpenGroup, string> = { questions: "Not answered", problems: "Problems", unsent: "Not sent", remarks: "Remarks" };

const Words = ({ w }: { w: Warning }) => (
  <>
    {w.unsent !== undefined && w.unsent !== "" && <p className="font-medium text-ink">{w.unsent}</p>}
    {w.tone === "failed" && <span className="font-semibold text-ink">Problem:{" "}</span>}
    {typeof w.body === "string" ? <MarkdownLine text={w.body} /> : w.body}
  </>
);

const textsOf = (items: readonly Warning[]) => items.map((w) => (typeof w.body === "string" ? w.body : undefined));

// Every open item in full, for the question before an approval. Only a problem and an earlier blocker have a mark.
export function OpenItems({ items }: { items: readonly Warning[] }) {
  return (
    <AsWritten lines={textsOf(items)}>
      <div className="mt-3 space-y-4 text-body text-fg" data-testid="open-items" aria-label="Open items" role="group">
        {GROUPS.map((group) => {
          const rows = items.filter((w) => groupOf(w) === group);
          if (rows.length === 0) return null;
          return (
            <section key={group} aria-label={GROUP_TITLE[group]} data-group={group}>
              <p className="font-bold text-ink">
                {GROUP_TITLE[group]} <span className="font-normal text-muted tabular-nums">{rows.length}</span>
              </p>
              <ul className="mt-1.5 space-y-1.5">
                {rows.map((w) => (
                  <li key={w.key} className="flex items-start gap-2" data-tone={w.tone}>
                    {(group === "problems" || w.fix !== undefined) && <Mark kind={w.tone === "failed" ? "failed" : "need"} className="mt-[3px]" />}
                    <div className="min-w-0 flex-1 break-words">
                      <Words w={w} />
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </AsWritten>
  );
}

export const WARNINGS_ID = "evaluation-warnings";

const RANK: Record<Tone, number> = { failed: 0, attention: 1, info: 2 };

const TONE_WORD = { failed: "Problem", attention: "Warning", info: "Note" } as const;

function RowMark({ w, settled }: { w: Warning; settled: boolean }) {
  const group = groupOf(w);
  if (group === null || group === "remarks") return <InfoIcon size={14} className="mt-[3px] text-muted" />;
  return <Mark kind={settled ? "past" : w.tone === "failed" ? "failed" : "todo"} className="mt-[3px]" />;
}

// `settled`: the rows that the person has seen or answered, by key.
export function Warnings({ warnings, open, settled }: { warnings: readonly Warning[]; open: boolean; settled: ReadonlySet<string> }) {
  const heading = useId();
  const reveal = useReveal();
  if (warnings.length === 0) return null;
  const text = openText(openCount(warnings));
  const rows = [...openItems(warnings), ...warnings.filter((w) => groupOf(w) === null)];
  return (
    <section id={WARNINGS_ID} tabIndex={-1} aria-labelledby={heading} className="scroll-mt-4 space-y-3 outline-none" data-testid="check-before">
      <h2 id={heading} className="flex flex-wrap items-baseline gap-x-2 text-title font-bold">
        {open ? "Check before you approve" : "Warnings"}
        {text !== "" && (
          <span className="text-body font-normal text-muted tabular-nums" data-testid="warning-counts">
            {text}
          </span>
        )}
      </h2>
      <AsWritten lines={textsOf(rows)}>
        <ul className="divide-y divide-line border-y border-line">
          {rows.map((w) => (
            <li key={w.key} className="flex items-start gap-3 py-3 text-body text-fg" data-kind={w.kind} data-tone={w.tone}>
              <span className="shrink-0">
                <RowMark w={w} settled={settled.has(w.key)} />
              </span>
              <div id={`${heading}-${w.key}`} className="max-w-3xl min-w-0 flex-1 break-words">
                {w.tone !== "failed" && <span className="sr-only">{TONE_WORD[w.tone]}: </span>}
                <Words w={w} />
              </div>
              {w.target !== undefined && (
                <Button type="button" variant="link" size="xs" className="h-5 shrink-0 px-0" onClick={() => reveal.reveal(w.target ?? "")} aria-describedby={`${heading}-${w.key}`}>
                  Show
                </Button>
              )}
            </li>
          ))}
        </ul>
      </AsWritten>
    </section>
  );
}

function DisputedBlockers({ sent, workspace }: { sent: BlockersSentToFix; workspace: boolean }) {
  const one = sent.blockers.length === 1;
  return (
    <div data-testid="disputed-blockers">
      <p>
        {sent.unreadable === true ? (
          <>
            Review {sent.review}: {sameTreeText(sent)} Read its messages in the transcript.
          </>
        ) : (
          <>
            Review {sent.review} found {plural(sent.blockers.length, "blocker", "blockers")}{notSent(sent) ? "" : `, sent to review fix round ${sent.fix}`}. {sameTreeText(sent)} {one ? "It" : "They"} may still be open, and no later review was told about {one ? "it" : "them"}:
          </>
        )}
      </p>
      {sent.blockers.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          {(workspace ? sent.blockers.map(placeInRepo) : sent.blockers).map((f, i) => (
            <li key={i}>
              <MarkdownLine text={f.title} />
              {f.file !== undefined && <span className="font-mono text-body text-muted">{` ${f.file}${f.line === undefined ? "" : `:${f.line}`}`}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function NoGates() {
  return (
    <div data-testid="no-gates">
      <p className="font-medium">No gates are configured for this repo: nothing mechanical checked this run.</p>
      <p className="mt-0.5 text-body text-muted">No test, lint or build ran. "Passed" only means that nothing was checked. Add the repo to agent-docs/gates.json on the worker to get checks.</p>
    </div>
  );
}

function ReportProblems({ problems }: { problems: readonly string[] }) {
  return (
    <div data-testid="report-problems">
      <p>
        Report and change problems ({problems.length}): a report the pipeline could not read, or something in the change to check with care.
      </p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-body">
        {problems.map((p, i) => (
          <li key={i}>{p}</li>
        ))}
      </ul>
    </div>
  );
}

function Denials({ pack }: { pack: EvidencePack }) {
  return (
    <div data-testid="denials">
      <p>Refused by the policy ({pack.policy_denials.length}):</p>
      <ul className="mt-1 space-y-0.5 text-body">
        {pack.policy_denials.map((d, i) => (
          <li key={i} className="min-w-0">
            <span className="font-mono text-fg">{d.name}</span>
            {d.stage && <span className="text-muted">, {d.stage}</span>}
            <span className="text-muted">: {d.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function UnfetchedBase({ pack }: { pack: EvidencePack }) {
  return (
    <div data-testid="unfetched-base">
      <p>The run started from the local copy of the default branch, because origin could not be fetched. How far behind origin that copy is cannot be known.</p>
      <ul className="mt-1 space-y-0.5 text-body">
        {(pack.unfetched_bases ?? []).map((entry) => (
          <li key={entry.repo ?? ""}>
            {entry.repo !== undefined && <span className="font-mono">{entry.repo}: </span>}
            <span className="font-mono">{entry.base_ref}</span> at <span className="font-mono">{shortSha(entry.base_sha)}</span>
            {entry.error !== undefined && <span className="text-muted"> ({entry.error})</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function BranchChoices({ pack }: { pack: EvidencePack }) {
  const choices = pack.branch_choices ?? [];
  if (choices.length === 0) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-body" data-testid="branch-choices">
      {choices.map((choice, i) => (
        <li key={i}>
          A person chose {choice.decision === "use_remote_branch" ? "to continue the branch on the remote" : "to use another branch name"}
          {choice.branch !== undefined && <span className="font-mono"> {choice.branch}</span>}
        </li>
      ))}
    </ul>
  );
}

// The branch of the run was already on origin when it was prepared. The push of the delivery moves it forward when
// it is in the history of the base, and is refused otherwise.
function RemoteBranch({ run, pack }: { run: Run; pack: EvidencePack }) {
  const entries = (pack.remote_branches ?? []).filter((entry) => entry.found || entry.error !== undefined);
  if (entries.length === 0) {
    return (
      <div data-testid="remote-branch">
        <p>The ticket branch already existed on the remote, so the run asked a person first.</p>
        <BranchChoices pack={pack} />
      </div>
    );
  }
  const words = changeRequestWords(run.forge);
  const found = entries.some((entry) => entry.found);
  return (
    <div data-testid="remote-branch">
      {found && (
        <p>
          The branch{pack.branch ? <span className="font-mono"> {pack.branch}</span> : null} already existed on the remote when the run was prepared.{" "}
          {entries.some((entry) => entry.continued === true) ? "A person chose to continue it: the run started from its commits." : "The run started from the default branch."}
        </p>
      )}
      {entries
        .filter((entry) => entry.continued === true)
        .map((entry) => (
          <p key={`continued-${entry.repo ?? ""}`} className="mt-1 font-medium" data-testid="continued-branch">
            {continuedBranchText({ ...entry, ...(webUrl(entry.change_request_url) ? {} : { change_request_url: undefined }) }, run.forge)}
          </p>
        ))}
      <BranchChoices pack={pack} />
      <ul className="mt-1 space-y-0.5 text-body">
        {entries.map((entry) => {
          const url = webUrl(entry.change_request_url);
          return (
            <li key={entry.repo ?? ""}>
              {entry.repo !== undefined && <span className="font-mono">{entry.repo}: </span>}
              {entry.found ? (
                <>
                  on the remote{entry.sha ? <span className="font-mono"> at {shortSha(entry.sha)}</span> : null}
                  {url ? (
                    <>
                      , open {words.long}{" "}
                      <a href={url} target="_blank" rel="noreferrer" className="break-all link">
                        {url}
                      </a>
                    </>
                  ) : null}
                  . {sentence(remoteBranchPushText(entry, run.forge))}.
                </>
              ) : (
                "not checked"
              )}
              {entry.error !== undefined && <span className="text-muted"> ({entry.error})</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function NetFallback({ pack, warnings }: { pack: EvidencePack; warnings: readonly EvidenceWarning[] }) {
  const lines = new Map<string, number[]>();
  for (const w of warnings) {
    const where = w.repo === undefined ? "" : ` in repo ${w.repo}`;
    const round = w.index === undefined ? undefined : sandboxOf(pack, w.repo)?.sandbox_rounds?.[w.index]?.round;
    const key = `${round === undefined ? "setup" : "gates"}${where}`;
    lines.set(key, [...(lines.get(key) ?? []), ...(round === undefined ? [] : [round])]);
  }
  return (
    <div data-testid="sandbox-net-fallback">
      {[...lines].map(([key, rounds]) => (
        <p key={key} className="[overflow-wrap:anywhere]">
          Gate network: host (proxy unavailable). {key.startsWith("setup") ? `The setup steps${key.slice(5)}` : `The gates of ${roundsText(rounds)}${key.slice(5)}`} could reach the services on the worker's loopback address.
        </p>
      ))}
    </div>
  );
}

function Unreported({ repos }: { repos: readonly string[] }) {
  return (
    <p data-testid="sandbox-unreported" className="[overflow-wrap:anywhere]">
      The last gate round{repos.length > 0 ? ` of ${repos.join(", ")}` : ""} did not say that it ran in the gate sandbox, so nothing shows that the gates were confined.
    </p>
  );
}

function GateAllow({ pack }: { pack: EvidencePack }) {
  const all = [pack, ...(pack.repos ?? [])].flatMap((from) => [...(from.setup_sandbox?.gate_allow ?? []), ...(from.sandbox_rounds ?? []).flatMap((round) => (round.network_off ? [] : (round.gate_allow ?? [])))]);
  return (
    <div data-testid="gate-allow">
      <p>Besides the public internet, the code of this change could reach what the owner of the worker opened:</p>
      <ul className="mt-0.5 space-y-0.5">
        {[...new Set(all)].map((target) => (
          <li key={target} className="font-mono text-body break-all text-fg">
            {target}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SandboxOpened({ pack }: { pack: EvidencePack }) {
  const opened = pack.sandbox_opened;
  const rounds = pack.sandbox_rounds;
  const setup = pack.setup_sandbox;
  // Without round reports (an older runner) the note is what the run was prepared with.
  const where = (pick: (row: NonNullable<typeof rounds>[number]) => boolean) => (rounds ?? []).filter(pick).map((row) => row.round);
  const rows: [string, readonly string[], "home_ro" | "home_rw"][] = [
    ["Gate code could read", opened?.home_ro ?? [], "home_ro"],
    ["Gate code could write (files stay on the worker after the run)", opened?.home_rw ?? [], "home_rw"],
  ];
  const unconfined = where((row) => row.gate_sandbox === false);
  const offline = where((row) => row.network_off);
  const confined = (row: NonNullable<typeof rounds>[number]) => row.gate_sandbox !== false;
  // A round whose gates ran without the network reached nothing.
  const hostNet = where((row) => confined(row) && !row.network_off && row.gate_net === "host" && row.gate_net_fallback !== true);
  const shared = where((row) => confined(row) && row.gate_cache === "shared");
  return (
    <div data-testid="sandbox-opened">
      {opened && <p>gates.json changes the gate sandbox for this repo.</p>}
      {opened && rounds === undefined && <p className="mt-0.5 text-body text-muted">As the run was prepared.</p>}
      {rows.map(
        ([label, paths, list]) =>
          paths.length > 0 && (
            <div key={label} className="mt-1">
              <p className="text-body text-muted">{label}:</p>
              <ul className="mt-0.5 space-y-0.5">
                {paths.map((p) => {
                  const seen = where((row) => row[list].includes(p));
                  return (
                    <li key={p} className="font-mono text-body break-all text-fg">
                      <FileName name={`~/${p}`} />
                      {seen.length > 0 && <span className="font-sans text-body text-muted"> ({roundsText(seen)})</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          ),
      )}
      {opened?.network_off && <p className="mt-1 text-body text-muted">{offline.length > 0 ? `The gates of ${roundsText(offline)} ran without the network.` : "The gates of this repo ran without the network."}</p>}
      {setup?.gate_net === "host" && !setup.gate_net_fallback && (
        <p className="mt-1 text-body" data-testid="sandbox-setup-net">
          Gate network: host. The setup steps could reach the services on the worker's loopback address.
        </p>
      )}
      {setup?.gate_cache === "shared" && <p className="mt-1 text-body">Tool caches: shared. The setup steps could leave files in the worker's tool caches for later runs.</p>}
      {hostNet.length > 0 && <p className="mt-1 text-body">Gate network: host. The gates of {roundsText(hostNet)} could reach the services on the worker's loopback address.</p>}
      {shared.length > 0 && <p className="mt-1 text-body">Tool caches: shared. The gates of {roundsText(shared)} could leave files in the worker's tool caches for later runs.</p>}
      {unconfined.length > 0 && (
        <p className="mt-1 text-body">{unconfined.length === rounds?.length ? "This worker ran the gates without the gate sandbox." : `The gates of ${roundsText(unconfined)} ran without the gate sandbox.`}</p>
      )}
    </div>
  );
}

