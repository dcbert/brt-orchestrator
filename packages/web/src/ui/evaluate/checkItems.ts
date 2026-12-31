import { askedDecisionIndexes, continuedBranchText, evidenceWarnings, planQuestionsOf, redactTokens, type EvidencePack, type Finding, type WarningKind, noBaselineReason } from "@brt/protocol";
import { isConstraintRow, notCheckedText } from "../shared/ConstraintRow.tsx";

// What a person should look at before an approval, as items, not counts. The pipeline decided nothing here:
// these are the facts of the evidence pack that an approval would carry along unseen.
export type CheckItem = {
  kind: "credential" | "finding" | "no_review" | "decision" | "no_gates" | "broken_on_base" | "constraint" | "changed_during_gates" | "unfetched_base" | "remote_branch";
  // failed: a blocker; attention: the rest.
  tone: "failed" | "attention";
  text: string;
  // The id of the element that shows the item in full: a line or a file of the change for a finding.
  target?: string;
  // broken_on_base: the failure is known to be older than the change.
  old?: true;
};

const SAME_PATH = (a: string, b: string) => a.replace(/^\.\//, "") === b.replace(/^\.\//, "");

// The id of a file block of the change, and of one line in it. ChangeCard and DiffView use the same ids.
export const fileAnchor = (anchor: string, index: number) => `${anchor}-file-${index}`;
export const lineAnchor = (fileId: string, line: number) => `${fileId}-L${line}`;

/** Where a finding with a file points in the change: the line when it is shown, else the file, else nothing. */
export function findingTarget(pack: EvidencePack, finding: Finding, shownLines?: (fileId: string) => ReadonlySet<number>): string | undefined {
  if (finding.file === undefined) return undefined;
  const file = finding.file;
  const pick = (anchor: string, files: readonly { path: string }[] | undefined): string | undefined => {
    const index = (files ?? []).findIndex((f) => SAME_PATH(f.path, file));
    if (index < 0) return undefined;
    const id = fileAnchor(anchor, index);
    if (finding.line !== undefined && (shownLines === undefined || shownLines(id).has(finding.line))) return lineAnchor(id, finding.line);
    return id;
  };
  if (pack.repos === undefined) return pick("patch", pack.diff?.files);
  const repos = finding.repo !== undefined ? pack.repos.filter((r) => r.repo === finding.repo) : pack.repos;
  for (const repo of repos) {
    const target = pick(`patch-${repo.repo}`, repo.diff?.files);
    if (target !== undefined) return target;
  }
  return undefined;
}

const where = (f: Finding) => (f.file === undefined ? "" : ` (${f.file}${f.line !== undefined ? `:${f.line}` : ""})`);

// forge: of the run, for the words "pull request" or "merge request". The items are the warnings of the pack
// (evidenceWarnings) that a person should look at before an approval.
export function checkItems(pack: EvidencePack, shownLines?: (fileId: string) => ReadonlySet<number>, forge?: string): CheckItem[] {
  const items: CheckItem[] = [];
  // The run decides only issue_not_picked, which is not an item.
  const list = evidenceWarnings(pack, { repo: "" });
  const of = (kind: WarningKind) => list.filter((w) => w.kind === kind);
  for (const w of of("credential_in_change")) {
    const hit = pack.credentials?.found[w.index ?? -1];
    if (hit === undefined) continue;
    // A file name can hold such a text too, and the warning repeats none.
    const place = `${hit.repo === undefined ? "" : `${hit.repo}: `}${redactTokens(hit.path)}, line ${hit.line}`;
    const target = hit.earlier_round === undefined ? findingTarget(pack, { severity: "blocker", title: "", detail: "", file: hit.path, line: hit.line, ...(hit.repo === undefined ? {} : { repo: hit.repo }) }, shownLines) : undefined;
    const when = hit.earlier_round === undefined ? "" : ` (in gate round ${hit.earlier_round}, not in the change now)`;
    items.push({ kind: "credential", tone: "failed", text: `Credential in a changed line (${hit.kind}): ${place}${when}`, ...(target ? { target } : {}) });
  }
  const more = pack.credentials?.left_out;
  if (more !== undefined) items.push({ kind: "credential", tone: "failed", text: `Credentials in ${more} more changed ${more === 1 ? "line" : "lines"}, not listed here` });
  const findings = pack.review?.findings ?? [];
  for (const kind of ["blocker_finding", "major_finding"] as const) {
    for (const w of of(kind)) {
      const f = findings[w.index ?? -1];
      if (f === undefined) continue;
      const target = findingTarget(pack, f, shownLines);
      items.push({ kind: "finding", tone: w.tone === "failed" ? "failed" : "attention", text: `${kind === "blocker_finding" ? "Blocker" : "Major"} finding: ${f.title}${where(f)}`, ...(target ? { target } : {}) });
    }
  }
  if (of("no_review").length > 0) items.push({ kind: "no_review", tone: "attention", text: pack.preset?.review === false ? `No review: preset ${pack.preset.name}. Nobody but you reads this change.` : "No review: nobody but you reads this change.", target: "evidence-review" });
  const decisions = pack.report?.open_decisions ?? [];
  const questions = planQuestionsOf(pack.report, pack.plan_step?.answers);
  const asked = new Set(askedDecisionIndexes(pack));
  for (const w of of("open_decision")) {
    const lead = !asked.has(w.index ?? -1) ? "Accepted in an earlier round" : questions[w.index ?? -1] === undefined ? "Decided without you" : "Listed for a question answered in the plan";
    items.push({ kind: "decision", tone: "attention", text: `${lead}: ${decisions[w.index ?? -1] ?? ""}`, target: "evidence-report" });
  }
  if (of("no_gates").length > 0) items.push({ kind: "no_gates", tone: "attention", text: "No gates are configured: no test, lint or build checked this change." });
  if (of("baseline_broken").length > 0) {
    const broken = (pack.latest?.verdicts ?? []).filter((v) => v.verdict === "baseline_broken");
    const byReason = new Map<string | undefined, string[]>();
    for (const v of broken) {
      const why = noBaselineReason(v, pack.baseline?.results ?? []);
      byReason.set(why, [...(byReason.get(why) ?? []), v.repo !== undefined ? `${v.repo}: ${v.gate_id}` : v.gate_id]);
    }
    for (const [why, names] of byReason) {
      const text = why === undefined ? "Failed before the change too, so not a check of this change" : `Nothing shows that the failure is old, because a gate ${why}`;
      items.push({ kind: "broken_on_base", tone: "attention", text: `${text}: ${names.join(", ")}.`, target: "evidence-gates", ...(why === undefined ? { old: true as const } : {}) });
    }
  }
  if (of("constraint_failed").length > 0) {
    for (const v of (pack.latest?.verdicts ?? []).filter((x) => isConstraintRow(x) && x.verdict !== "passed")) {
      const missed = notCheckedText(v);
      if (missed !== undefined) {
        items.push({ kind: "constraint", tone: "attention", text: missed, target: "evidence-gates" });
        continue;
      }
      const name = pack.constraints?.find((c) => c.node_id === v.constraint?.node_id)?.title ?? v.constraint?.node_id ?? v.gate_id;
      const paths = v.constraint?.paths ?? [];
      const more = paths.length - 3 + (v.constraint?.paths_left_out ?? 0);
      const text = `Constraint ${v.required ? "broken" : "broken, as a warning"}: ${name} (${v.constraint?.too_large ? "not checked: too many changed files" : `${paths.slice(0, 3).join(", ")}${more > 0 ? ` and ${more} more` : ""}`}).`;
      items.push({ kind: "constraint", tone: v.required ? "failed" : "attention", text, target: "evidence-gates" });
    }
  }
  if (of("changed_during_gates").length > 0) {
    const during = [...pack.changed_during_gates, ...(pack.repos ?? []).flatMap((r) => r.changed_during_gates.map((p) => `${r.repo}/${p}`))];
    items.push({ kind: "changed_during_gates", tone: "attention", text: `Changed while the gates ran, and not delivered: ${during.join(", ")}.` });
  }
  for (const w of of("unfetched_base")) {
    const base = pack.unfetched_bases?.[w.index ?? -1];
    if (base === undefined) continue;
    items.push({ kind: "unfetched_base", tone: "attention", text: `Started from the local copy${base.repo !== undefined ? ` of ${base.repo}` : ""}: origin/${base.base_ref.replace(/^origin\//, "")} could not be fetched.` });
  }
  for (const w of of("remote_branch")) {
    const branch = pack.remote_branches?.[w.index ?? -1];
    if (branch === undefined || !branch.found) continue;
    if (branch.continued === true) {
      items.push({ kind: "remote_branch", tone: "attention", text: `The run continues the branch that was on the remote${branch.repo !== undefined ? ` in ${branch.repo}` : ""}, as a person chose. ${continuedBranchText(branch, forge)}` });
      continue;
    }
    const push = branch.fast_forward === false ? " It holds other commits, so the push will be refused." : "";
    items.push({ kind: "remote_branch", tone: w.tone === "failed" ? "failed" : "attention", text: `The branch already existed on the remote${branch.repo !== undefined ? ` in ${branch.repo}` : ""}.${push}` });
  }
  return items;
}
