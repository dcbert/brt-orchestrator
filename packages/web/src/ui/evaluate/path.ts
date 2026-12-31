import { fewerPassed, gateKey, isVerifyOnly, openDecisionIndexes, planQuestionsOf, type AnswerDecisionsRequest, type BlockersSentToFix, type DecisionEntry, type DiffFile, type EvidencePack, type PlanAnswer, type Run } from "@brt/protocol";
import { ofBrtGates } from "../../board/model.ts";
import { findingWords } from "../../line/facts.ts";
import { changeSummary, emptyChange, isWorkspacePack, scopeOf, sizeOnly, uncheckedSentence, uncheckedText } from "../../pipeline/evidence.ts";
import { matchPatch, rowReasons, splitPatch, type ChangeRow, type MatchedPatch, type RowReason } from "../../pipeline/patch.ts";
import { fileAnchor } from "./checkItems.ts";
import { missingReview, type MissingReview } from "./review-state.ts";
import { plural } from "./shared.tsx";
import { visible } from "./shown.tsx";
import { gatesState } from "./verdict.tsx";
import { NOTHING_OPEN, openText, type OpenCount, type Warning } from "./warnings.tsx";

// The path of an evaluation: what needs an answer, what to read, then the decision. No step is locked.

// What a person said on this page and did not send, and what they opened. It is kept with the draft of the run.
export type PathDraft = {
  // The item the person was on, so that another tab or page does not lose the place.
  at?: string;
  // The evidence that `at` was chosen on.
  atFor?: string;
  // The evidence that `seen` belongs to: with another change everything is unread again.
  seenFor?: string;
  seen?: string[];
  // Kept answers that the person opened again, by decisionKey.
  reopened?: string[];
  // Changes asked for an open decision, by decisionKey.
  changes?: Record<string, string>;
  // Answers to earlier blockers, by the number of the entry. They hold for the evidence they were given on.
  blockers?: Record<string, { subject: string; answer: "solved" | "still"; text: string }>;
  // The change and the report that `settled` belongs to: the problems a person marked as seen. It is a note for the
  // reader and never an approval, so nothing of it is sent.
  settledFor?: string;
  settled?: string[];
  // Changes asked for a problem, by the id of its item. `on` is the change and the report it was asked on.
  problems?: Record<string, { on: string; row: string; name: string; text: string }>;
};

export type Decision = {
  id: string;
  number: number;
  text: string;
  // The one sentence of the agent. It stands above the text and never replaces it.
  short?: string;
  // Present when the server takes an answer for it.
  open?: Pick<DecisionEntry, "report" | "entry" | "decision">;
  answered?: DecisionEntry;
  // The answer of an earlier round that the page keeps. Absent once the person opened it again.
  kept?: NonNullable<DecisionEntry["kept"]>;
  since?: DecisionEntry["since"];
  // The question of the approved plan that the agent says this is about.
  plan?: PlanAnswer & { id: string };
};

export const decisionKey = (d: Pick<DecisionEntry, "report" | "entry" | "decision">): string => `${d.report}:${d.entry}:${d.decision}`;

export function shortTexts(report: EvidencePack["report"]): readonly (string | undefined)[] {
  const short = report?.open_decisions_short;
  if (short === undefined || short.length !== report?.open_decisions.length) return [];
  return short.map((text) => (text.trim() === "" ? undefined : text));
}

// New and changed choices come first, then what was not answered before, then the kept answers.
const rank = (d: Decision): number => (d.kept !== undefined ? 2 : d.since !== undefined ? 0 : 1);

export function decisionsOf(pack: EvidencePack, reopened: readonly string[] = []): Decision[] {
  const all = pack.decisions;
  // The entries of the latest report have the highest number.
  const report = Math.max(0, ...(all ?? []).map((d) => d.report));
  const open = new Set(openDecisionIndexes(pack));
  const short = shortTexts(pack.report);
  const questions = planQuestionsOf(pack.report, pack.plan_step?.answers);
  const list = (pack.report?.open_decisions ?? []).map((text, entry) => {
    const one: Decision = { id: `decision:${entry}`, number: entry + 1, text };
    const title = short[entry];
    if (title !== undefined) one.short = title;
    const question = questions[entry];
    if (question !== undefined) one.plan = question;
    // A server without answers sends no `decisions`: the entry is read only.
    if (all === undefined) return one;
    const stored = all.find((d) => d.report === report && d.entry === entry);
    if (!open.has(entry) && stored !== undefined) one.answered = stored;
    else {
      one.open = { report, entry, decision: text };
      if (stored?.since !== undefined) one.since = stored.since;
      if (stored?.kept !== undefined && !reopened.includes(decisionKey(one.open))) one.kept = stored.kept;
    }
    return one;
  });
  return list.sort((a, b) => rank(a) - rank(b) || a.number - b.number).map((d, i) => ({ ...d, number: i + 1 }));
}

export type Blocker = { id: string; sent: BlockersSentToFix; name: string };

export function blockerName(sent: BlockersSentToFix): string {
  const first = sent.blockers[0];
  if (first === undefined) return `Review ${sent.review}: its report could not be read`;
  return `Earlier blocker: ${first.title}${sent.blockers.length > 1 ? ` and ${sent.blockers.length - 1} more` : ""}`;
}

export const blockersOf = (pack: EvidencePack): Blocker[] => (pack.blockers_sent_to_fix ?? []).map((sent) => ({ id: `blocker:${sent.fix}`, sent, name: blockerName(sent) }));

export const blockerAnswer = (draft: PathDraft, fix: number, subject: string) => {
  const stored = draft.blockers?.[String(fix)];
  return stored?.subject === subject ? stored : undefined;
};

// "Still a problem" without a text says nothing to the agent yet.
export const answeredBlocker = (answer: ReturnType<typeof blockerAnswer>): boolean => answer !== undefined && (answer.answer === "solved" || answer.text.trim() !== "");

export type FileEntry = {
  id: string;
  repo?: string;
  path: string;
  file: DiffFile | null;
  row: ChangeRow;
  reason: RowReason | null;
  added: number;
  removed: number;
};

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+$|_test\.[^/]+$/;
const OTHER_FILE = /\.(?:md|txt|rst|json|ya?ml|toml|lock|csv|svg|png|jpe?g|gif|ico)$|(?:^|\/)docs\//i;
export const fileRank = (path: string): number => (TEST_FILE.test(path) ? 1 : OTHER_FILE.test(path) ? 2 : 0);

function entriesOf(diff: NonNullable<EvidencePack["diff"]>, matched: MatchedPatch, anchor: string, repo: string | undefined): FileEntry[] {
  const reasons = rowReasons(diff, matched);
  return matched.rows
    .map((row, i): FileEntry => {
      const file = i < diff.files.length ? (diff.files[i] ?? null) : null;
      const entry: FileEntry = {
        id: fileAnchor(anchor, i),
        path: file?.path ?? row.block?.path ?? "",
        file,
        row,
        reason: reasons[i] ?? null,
        added: file?.added ?? row.block?.added ?? 0,
        removed: file?.removed ?? row.block?.removed ?? 0,
      };
      if (repo !== undefined) entry.repo = repo;
      return entry;
    })
    .sort((a, b) => fileRank(a.path) - fileRank(b.path));
}

// The files in reading order: source, tests, the rest; in a workspace run repo by repo.
export function filesOf(pack: EvidencePack): FileEntry[] {
  const of = (diff: EvidencePack["diff"], anchor: string, repo?: string) => (diff ? entriesOf(diff, matchPatch(diff.files, splitPatch(diff.patch)), anchor, repo) : []);
  if (!isWorkspacePack(pack)) return of(pack.diff, "patch");
  return (pack.repos ?? []).flatMap((r) => of(r.diff, `patch-${r.repo}`, r.repo));
}

// A short mark of a text, so that what a person opened counts only for the same words.
export function contentHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

// The run had an implement session, so there is something to send a change to.
// plan: a run with a plan step spends on planning before it has a session to send a change to.
export const hasSession = (pack: EvidencePack, plan = false): boolean => pack.baseline !== undefined || pack.rounds.length > 0 || pack.report !== undefined || (!plan && pack.usage !== undefined);

const WORKING: ReadonlySet<Run["state"]> = new Set(["queued", "preparing", "running", "needs_input"]);
export const isWorking = (run: Run): boolean => WORKING.has(run.state);

const REVIEW_WORD: Record<MissingReview, string> = { running: "review running", later: "no review yet", invalid: "no valid review", stopped: "review not finished", off: "no review", none: "no review" };
export const reviewWord = (missing: MissingReview | null): string | null => (missing === null ? null : REVIEW_WORD[missing]);

export const VERIFY_WORDS = "Verify only: no check and no review";
const GATES_WORD: Record<string, string> = { "Not checked": "Nothing was checked", Failed: "Check did not pass", "Out of date": "Check out of date", "Not run yet": "Check did not run", "Not ended": "Check still runs", "Large change": "Large change, you decide about the size" };

// What is missing before the page may say that nothing is wrong. `pending` ends by itself; `other` does not.
export function missingProof(run: Run, pack: EvidencePack): { pending: string[]; other: string[] } {
  const gates = gatesState(pack);
  const missing = missingReview(run, pack);
  const pending: string[] = [];
  const other: string[] = [];
  if (!gates.passed) (gates.value === "Not ended" ? pending : other).push((GATES_WORD[gates.value] ?? "Check did not run").toLowerCase());
  // It runs no gate and no review, so nothing is on its way.
  if (isVerifyOnly(run) && !isWorking(run)) return { pending: [], other: [VERIFY_WORDS.toLowerCase()] };
  const review = reviewWord(missing);
  if (review !== null) (missing === "running" || missing === "later" ? pending : other).push(review);
  else if (isWorking(run)) pending.push("the run is still working");
  return { pending, other };
}

// The gates as a problem of its own, when they are configured and do not stand behind this change.
export function gatesProblem(run: Run, pack: EvidencePack): string | null {
  if ((!pack.gates_configured && !sizeOnly(pack)) || isVerifyOnly(run)) return null;
  if (run.nothing_to_change === true && emptyChange(pack)) return null;
  const gates = gatesState(pack);
  if (gates.passed) return null;
  if (gates.value === "Not run yet") return "Check did not run after the change";
  if (gates.value === "Not ended") return isWorking(run) ? null : `Check round ${pack.latest?.round} did not end`;
  if (gates.value === "Not checked") return `Nothing was checked: ${uncheckedText(pack)}`;
  if (gates.value === "Large change") {
    const change = changeSummary(pack);
    return `Large change${change === undefined ? "" : `: ${(change.added + change.removed).toLocaleString("en-US")} changed lines in ${plural(change.files, "file", "files")}`}${scopeOf(pack) === "all" ? "" : `. ${uncheckedSentence(pack).slice(0, -1)}`}`;
  }
  if (gates.value === "Out of date") return "Check did not run on this change";
  const failed = (pack.latest?.verdicts ?? []).filter((v) => v.verdict === "failed" && v.required).map((v) => (v.constraint ? "a constraint" : gateKey(v)));
  return `Check did not pass${failed.length > 0 ? `: ${[...new Set(failed)].join(", ")}` : ""}`;
}

// What the machines and the reviewer said, in one line. What is open is counted in step 1, not here.
export function checksLine(
  pack: EvidencePack,
  open: OpenCount,
  more: { missing?: MissingReview | null; working?: boolean; verify?: boolean; forge?: boolean } = {},
): { mark: "ok" | "failed" | "pending" | "unchecked"; text: string } {
  const { missing = null, working = false, verify = false, forge = false } = more;
  const unchecked = verify && !working;
  const gates = gatesState(pack);
  const whole = gates.value === "Passed";
  const why = gates.value === "Not checked" && pack.gates_configured ? `: ${uncheckedText(pack)}` : gates.value === "Large change" && scopeOf(pack) === "none" ? ", nothing was checked" : "";
  const first = gates.passed ? gates.short.charAt(0).toUpperCase() + gates.short.slice(1) : `${GATES_WORD[gates.value] ?? "Check did not run"}${why}`;
  const small = findingWords((pack.review?.findings ?? []).filter((f) => f.severity === "minor" || f.severity === "note"));
  const proven = gates.passed && whole && pack.review !== undefined && !working;
  const fewer = gates.passed && !unchecked && fewerPassed(pack.latest, pack.baseline?.results).length > 0;
  const parts = [
    unchecked ? VERIFY_WORDS : first,
    unchecked ? "" : (reviewWord(missing) ?? (working ? "the run is still working" : "")),
    fewer ? "fewer tests passed than before" : proven && open.questions + open.problems + open.unsent === 0 ? "no problem found" : "",
    small.length > 0 ? `review: ${small.join(", ")}` : "",
    openText({ ...NOTHING_OPEN, remarks: open.remarks }),
  ];
  const mark = gates.tone === "danger" && !unchecked ? "failed" : proven ? "ok" : !unchecked && (working || missing === "running" || missing === "later") ? "pending" : "unchecked";
  const text = parts.filter((p) => p !== "").join(", ");
  return { mark, text: forge ? ofBrtGates(text) : text };
}

// question: waits for an answer of the person. read: was opened, or has its answer.
export type Stop = { id: string; name: string; question: boolean; done: boolean };

// "Next" only goes forward, so it always ends at the decision. An item that a person passed without an answer stays
// open in the list, and the decision names it again.
export function nextStop(current: string, stops: readonly Stop[]): string {
  const at = stops.findIndex((s) => s.id === current);
  return stops.slice(at + 1).find((s) => !s.done)?.id ?? "decide";
}

export const firstStop = (stops: readonly Stop[]): string => stops.find((s) => !s.done && /^(point|decision|blocker):/.test(s.id))?.id ?? "report";

// What was typed for a decision or a blocker that the page does not ask about any more, so it cannot be sent as it is.
export type Stale = { kind: "change" | "blocker" | "problem"; key: string; label: string; text: string };

// `on`: the change and the report that the problems on the page belong to.
export function staleNotes(decisions: readonly Decision[], blockers: readonly Blocker[], draft: PathDraft, subject: string, on = ""): Stale[] {
  const open = new Set(decisions.flatMap((d) => (d.open ? [decisionKey(d.open)] : [])));
  const changes = Object.entries(draft.changes ?? {}).flatMap(([key, text]): Stale[] => (open.has(key) || text.trim() === "" ? [] : [{ kind: "change", key, label: key.split(":").slice(2).join(":"), text }]));
  const still = Object.entries(draft.blockers ?? {}).flatMap(([key, a]): Stale[] => {
    const now = blockers.find((b) => String(b.sent.fix) === key);
    if (a.answer !== "still" || a.text.trim() === "" || (now !== undefined && a.subject === subject)) return [];
    return [{ kind: "blocker", key, label: now?.name ?? "An earlier blocker", text: a.text }];
  });
  const problems = Object.entries(draft.problems ?? {}).flatMap(([key, p]): Stale[] => (p.on === on || p.text.trim() === "" ? [] : [{ kind: "problem", key, label: p.name, text: p.text }]));
  return [...changes, ...still, ...problems];
}

export const UNSENT = "unsent-";

const notSentText = (text: string) => visible(`You asked for a change, and it was not sent: ${text.trim()}`);

// The warnings that an approval still has to name, each once: a solved blocker is not open any more, and what was typed
// and not sent is.
export function openForApproval(warnings: readonly Warning[], decisions: readonly Decision[], blockers: readonly Blocker[], draft: PathDraft, subject: string, reason = "", on = ""): Warning[] {
  const asked = new Map(Object.values(draft.problems ?? {}).flatMap((p) => (p.on === on ? [[p.row, p.text] as const] : [])));
  const answered = warnings.flatMap((w): Warning[] => {
    if (w.fix !== undefined) {
      const answer = blockerAnswer(draft, w.fix, subject);
      if (answer?.answer === "solved") return [];
      return [answer === undefined || answer.text.trim() === "" ? w : { ...w, unsent: visible(`You said that this is still a problem, and it was not sent: ${answer.text.trim()}`) }];
    }
    const open = w.decision === undefined ? undefined : decisions.find((d) => d.id === `decision:${w.decision}`)?.open;
    const text = open === undefined ? asked.get(w.key) : draft.changes?.[decisionKey(open)];
    return [text === undefined || text.trim() === "" ? w : { ...w, unsent: notSentText(text) }];
  });
  const typed: Warning[] = staleNotes(decisions, blockers, draft, subject, on).map((note) => ({
    key: `${UNSENT}${note.kind}-${note.key}`,
    tone: "attention",
    body: visible(`Not sent, written for an earlier version: ${note.label}: ${note.text}`),
    unsent: "",
  }));
  if (reason.trim() !== "") typed.push({ key: `${UNSENT}reason`, tone: "attention", body: visible(`You wrote a request for changes that was not sent: ${reason.trim()}`), unsent: "" });
  return [...answered, ...typed];
}

export type Changes = {
  count: number;
  // Items where a change is chosen and nothing is written yet.
  missing: { id: string; name: string }[];
  // The text for a request for changes that carries all of them.
  text: string;
  // Present when every change is an answer to an open decision, which the server takes as such.
  answers?: AnswerDecisionsRequest;
};

export const writtenChanges = (changes: Changes): number => changes.count - changes.missing.length;

export function changesOf(decisions: readonly Decision[], blockers: readonly Blocker[], draft: PathDraft, subject: string, on = ""): Changes {
  const missing: Changes["missing"] = [];
  const lines: string[] = [];
  const answers: AnswerDecisionsRequest["answers"] = [];
  let report = 0;
  for (const d of decisions) {
    const text = d.open && draft.changes?.[decisionKey(d.open)]?.trim();
    if (!d.open || text === undefined) continue;
    if (text === "") missing.push({ id: d.id, name: d.short ?? d.text });
    report = d.open.report;
    answers.push({ entry: d.open.entry, decision: d.open.decision, answer: "change", text });
    lines.push(`Change this decision: "${d.text}"\n${text}`);
  }
  let others = 0;
  for (const b of blockers) {
    const answer = blockerAnswer(draft, b.sent.fix, subject);
    if (answer?.answer !== "still") continue;
    others++;
    const text = answer.text.trim();
    if (text === "") missing.push({ id: b.id, name: b.name });
    lines.push(`This is still a problem: ${b.sent.blockers.map((f) => `"${f.title}"`).join(", ") || b.name}\n${text}`);
  }
  for (const [id, p] of Object.entries(draft.problems ?? {})) {
    if (p.on !== on) continue;
    others++;
    const text = p.text.trim();
    if (text === "") missing.push({ id, name: p.name });
    lines.push(`Solve this problem: "${p.name}"\n${text}`);
  }
  const changes: Changes = { count: lines.length, missing, text: lines.join("\n\n") };
  if (answers.length > 0 && others === 0) changes.answers = { report, answers };
  return changes;
}

