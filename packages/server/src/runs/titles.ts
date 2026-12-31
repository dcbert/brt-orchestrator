import { ChangeType, ticketChangeType, type Run } from "@brt/protocol";
import type { Facts } from "./facts.ts";
import { subjectOf } from "./task.ts";

export const MAX_SUBJECT = 72;
// Longer than this is not a subject but a text.
const MAX_FULL_SUBJECT = 500;
const CUT = "…";

// full: the whole subject, when the one in the title is cut.
type Subject = { subject: string; full?: string };
export type CommitText = { title: string; full?: string };

const LEADING_TYPE = new RegExp(`^(?:${[...ChangeType.options, "feature", "bug"].join("|")})(?:\\([^)]*\\))?!?:\\s*`, "i");

// On the forge these could mention someone, link or close an issue, or become markup.
const UNSAFE_CHARS = /[#@`<>\p{Cc}]/u;
// Bidi controls and zero-width characters can make a subject read differently from what it is.
const FORMAT_CHARS = /\p{Cf}/gu;
const WEB_LINK = /\b(?:https?:\/\/|www\.)\S*/i;
// A ticket code with the run's own key, or with one of `others`, in any case (GH-99, gh-99). Only the run's own
// code may appear in a subject, so a commit cannot claim or close another ticket. Other KEY-n words (UTF-8) are
// left alone.
function ticketCodes(own: string | undefined, others: readonly string[] = []): RegExp {
  const anyCase = (key: string): string =>
    [...key]
      .filter((c) => /[\p{L}\p{N}_]/u.test(c))
      .map((c) => `[${c.toLowerCase()}${c.toUpperCase()}]`)
      .join("");
  const keys = [own?.replace(/-\d+$/, "") ?? "", ...others].map(anyCase).filter((k) => k !== "");
  return new RegExp(keys.length === 0 ? "(?!)" : `\\b(?:${keys.join("|")})-\\p{Nd}+\\b`, "gu");
}

const isOwn = (code: string, own: string | undefined): boolean => own !== undefined && code.toUpperCase() === own.toUpperCase();

const foreignCodes = (subject: string, own: string | undefined, others: readonly string[]): string[] =>
  [...subject.matchAll(ticketCodes(own, others))].map((m) => m[0]).filter((code) => !isOwn(code, own));

// The kit's commit-msg hook wants a subject that starts with a lowercase letter or a digit.
// `others`: keys whose codes the forge links too, such as GH for a run whose ticket is named by a Jira key.
export const isValidSubject = (subject: string, ownCode?: string, others: readonly string[] = []): boolean => subject.length <= MAX_SUBJECT && isSafeSubject(subject, ownCode, others);

const isSafeSubject = (subject: string, ownCode: string | undefined, others: readonly string[]): boolean =>
  subject.length > 0 &&
  !UNSAFE_CHARS.test(subject) &&
  !new RegExp(FORMAT_CHARS.source, "u").test(subject) &&
  foreignCodes(subject, ownCode, others).length === 0 &&
  !WEB_LINK.test(subject) &&
  subject.trim() === subject &&
  !/[\r\n]/.test(subject) &&
  !subject.endsWith(".") &&
  !LEADING_TYPE.test(subject) &&
  // The whole subject can stand on a line of its own in the message, where git would read a trailer.
  !/^[\p{L}-]+-by:/iu.test(subject) &&
  /^[\p{Ll}\p{Nd}]/u.test(subject);

// A title is in English; the prompt is the main rule. Found here: a word in another script, and two lowercase words with
// letters such as é or ü. One of them can be English (café), and so can a unit or a sign (µs, kΩ, π) or a name (Müller).
function notEnglish(text: string): boolean {
  const words = text.normalize("NFC").match(/[\p{L}\p{M}]+/gu) ?? [];
  const otherScript = (word: string): boolean => {
    const letters = word.match(/[^\P{L}\p{Script=Latin}\p{Script=Common}]/gu) ?? [];
    return letters.length > 0 && (word.match(/\p{L}/gu) ?? []).length > 1 && !(letters.length === 1 && /\p{Script=Greek}/u.test(word));
  };
  const accented = words.filter((word, i) => /(?!\p{ASCII})\p{Script=Latin}/u.test(word) && (i === 0 || word === word.toLowerCase()));
  return words.some(otherScript) || new Set(accented).size > 1;
}

// Cut at a word, or at a letter when there is no word to cut at and `anywhere` allows it.
function fitted(full: string, anywhere: boolean): Subject | undefined {
  if (full.length <= MAX_SUBJECT) return { subject: full };
  const room = MAX_SUBJECT - CUT.length;
  const space = full.lastIndexOf(" ", room);
  if (space <= 20 && !anywhere) return undefined;
  const cut = full.slice(0, space > 20 ? space : room).replace(/[\s.,;:\uD800-\uDBFF]+$/, "");
  return { subject: `${cut}${CUT}`, full };
}

// `name`: the issue number, or the key of a ticket named by a key; the fallback subject names it.
export function subjectFromIssueTitle(title: string, name: number | string, ownCode?: string, others: readonly string[] = []): Subject {
  let subject = title
    .replace(FORMAT_CHARS, "")
    .replace(ticketCodes(ownCode, others), (code) => (isOwn(code, ownCode) ? code : " "))
    .replace(new RegExp(WEB_LINK.source, "gi"), " ").replace(new RegExp(UNSAFE_CHARS.source, "gu"), " ").replace(/\s+/g, " ").trim().replace(LEADING_TYPE, "");
  subject = subject.replace(/^[^\p{L}\p{N}]+/u, "");
  const [first = ""] = subject.split(" ");
  // An acronym such as "API" becomes "api"; any other word only loses its capital first letter.
  const lowered = first.length > 1 && first === first.toUpperCase() ? first.toLowerCase() : first.charAt(0).toLowerCase() + first.slice(1);
  subject = (lowered + subject.slice(first.length)).replace(/[\s.]+$/u, "");
  const fit = isSafeSubject(subject, ownCode, others) && !notEnglish(title) ? fitted(subject, true) : undefined;
  return fit ?? { subject: `resolve issue ${name}` };
}

// The subject of the agent, or undefined when the title of the issue must do. One that is only too long is cut: the title
// of the issue can be in another language.
function reportedSubject(reported: string | undefined, own: string | undefined, others: readonly string[]): Subject | undefined {
  if (reported === undefined || notEnglish(reported)) return undefined;
  if (reported.length <= MAX_SUBJECT) return isValidSubject(reported, own, others) ? { subject: reported } : undefined;
  const full = reported.replace(/[\s.]+$/u, "");
  return full.length <= MAX_FULL_SUBJECT && isSafeSubject(full, own, others) ? fitted(full, false) : undefined;
}

const typeOfBranch = (branch: string | undefined): ChangeType | undefined => {
  const prefix = branch?.split("/")[0];
  if (prefix === "feature") return "feat";
  const parsed = ChangeType.safeParse(prefix);
  return parsed.success ? parsed.data : undefined;
};

// The runner chooses the type when the request has none (ticketChangeType).
// The branch it created says which one it chose.
export function changeTypeOf(run: Run, facts: Facts): ChangeType | undefined {
  if (run.change_type !== undefined) return run.change_type;
  const fromBranch = typeOfBranch(facts.workspace?.branch);
  if (fromBranch !== undefined) return fromBranch;
  const subject = subjectOf(run, facts);
  return subject === undefined ? undefined : ticketChangeType(subject.labels);
}

export function commitType(run: Run, facts: Facts): { type: ChangeType; from: "chosen" | "label" | "default" | "branch" } | undefined {
  const type = changeTypeOf(run, facts);
  const subject = subjectOf(run, facts);
  if (type === undefined || subject === undefined) return undefined;
  if (run.change_type_chosen === true) return { type, from: "chosen" };
  if (type !== ticketChangeType(subject.labels)) return { type, from: "branch" };
  return { type, from: type === "feat" ? "default" : "label" };
}

const withPrefix = (prefix: string, { subject, full }: Subject): CommitText => ({ title: `${prefix}: ${subject}`, ...(full === undefined ? {} : { full }) });

// The title of a typed task is free text, so it may name no ticket of the forge at all.
function typedText(type: ChangeType, title: string, reported: string | undefined): CommitText {
  const others = ["GH"];
  const own = reportedSubject(reported, undefined, others);
  if (own !== undefined) return withPrefix(type, own);
  const fromTitle = subjectFromIssueTitle(title, "", undefined, others);
  return withPrefix(type, fromTitle.subject === "resolve issue " ? { subject: "apply the typed task" } : fromTitle);
}

/** The title that an approval delivers now, and the whole subject when the title holds only a part of it. */
export function commitText(run: Run, facts: Facts): CommitText | undefined {
  const ticket = facts.ticket;
  const type = changeTypeOf(run, facts);
  if (run.task !== undefined) return type === undefined ? undefined : typedText(type, run.task.title, facts.report?.commit_subject);
  if (ticket === undefined || type === undefined) return undefined;
  const key = run.ticket?.key;
  const own = key ?? `${ticket.ticket_key}-${ticket.number}`;
  // GitHub links gh-7 to issue 7 of the repo, which is not the ticket of a run named by a key.
  const others = key !== undefined ? ["GH"] : [];
  return withPrefix(`${type}(${own})`, reportedSubject(facts.report?.commit_subject, own, others) ?? subjectFromIssueTitle(ticket.title, key ?? ticket.number, own, others));
}

export const commitTitle = (run: Run, facts: Facts): string | undefined => commitText(run, facts)?.title;

/** For a delivery command: one that goes out again has the title that was stored when its stage started. */
export function deliveryText(run: Run, facts: Facts, as_it_is = false): CommitText | undefined {
  const now = commitText(run, facts);
  const stored = facts.stage?.stage === "deliver" && facts.stage.open ? facts.delivery_title : as_it_is ? facts.delivered_title : undefined;
  return stored === undefined || stored === now?.title ? now : { title: stored };
}

/** What the page shows: the title of the delivery when there is one, else what an approval delivers. */
export function shownTitle(run: Run, facts: Facts): string | undefined {
  const stored = facts.stage?.stage === "deliver" && facts.stage.open ? facts.delivery_title : facts.delivery?.ok === true ? facts.delivered_title : undefined;
  return stored ?? commitTitle(run, facts);
}
