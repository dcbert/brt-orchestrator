import { baseMergeCodeText, DECISION_CHECKS, DECISION_VERSION, FINAL_RUN_STATES, isFinalRunState, MERGE_CODES, mergeCodeText, redactTokens, REVERT_STEPS, type RunState } from "@brt/protocol";
import { AUTOMATIC, CHOICES, costs, newerVersions, notApproved, NOT_APPROVED, REVERT_RESULTS, spread, type Action, type Changed, type Choice, type DecisionRow, type ForgeEnd, type Numbers, type Result, type RevertResult, type RevertRow } from "./delivery-numbers.ts";

// The numbers as Markdown. Each number says what it counts; there is no percentage, because a trial has few runs.

const TITLE_LENGTH = 80;
const REASON_LENGTH = 200;
// PR_POLL_DAYS of the orchestrator, which this command does not load.
export const FORGE_READ_DAYS = 14;

// A code span: it makes no link, no mention and no HTML of a text that somebody else wrote. A code span has no escape,
// and a table cell ends at every |, so the two characters that could end it are replaced.
export function code(text: string, length = TITLE_LENGTH): string {
  const flat = redactTokens(text).replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, " ").trim().replaceAll("`", "'").replaceAll("|", "¦");
  const all = [...flat];
  const cut = all.length > length ? `${all.slice(0, length).join("")}…` : flat;
  return cut === "" ? "-" : `\`${cut}\``;
}

const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]): string[] => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)];
const list = (map: ReadonlyMap<string, number>): string => [...map].map(([name, n]) => `${code(name)} ${n}`).join(", ");
const tally = (values: readonly string[]): Map<string, number> => {
  const out = new Map<string, number>();
  for (const value of values) out.set(value, (out.get(value) ?? 0) + 1);
  return out;
};
const count = <T>(items: readonly T[], match: (item: T) => boolean): number => items.filter(match).length;
const runsOf = (rows: readonly DecisionRow[]): number => new Set(rows.map((row) => row.run.id)).size;
const minutes = (ms: number): string => `${(ms / 60_000).toFixed(1)} min`;
const usd = (value: number): string => `$${value.toFixed(2)}`;
const ticketOf = (row: { run: DecisionRow["run"] }): string => {
  const { ticket } = row.run;
  return code(ticket?.key ?? (ticket?.number === undefined ? "" : `#${ticket.number}`));
};

const CHOICE_TEXT: Record<Choice, string> = {
  approve: "approve",
  approve_override: "approve with override",
  request_changes: "request changes",
  discard: "discard",
  stop: "stop the run",
  more_work: "send it back to work with a message or a higher cost limit",
  accept_decision: "accept an open decision, and neither approve nor send it back",
  other_change: "approve another change than the decided one, or somebody changed the change request on the forge, or merged it there so",
  closed_on_forge: "nothing first: the change request was closed on the forge without a merge",
  merged_on_forge: "nothing first: the change request was merged on the forge, not by BRT",
  switched_off: "nothing first: automatic delivery was switched off on the way",
  server_off: "nothing first: the server was started with automatic delivery off on the way",
  nothing_yet: "nothing yet",
  decided_again: "nothing before the next decision",
  by_server: "nothing: the server started the delivery",
  run_failed: "nothing: the run failed",
  not_known: "not known",
};

const OFF_TEXT: Readonly<Record<string, string>> = {
  "stop stopped": "a person stopped all automatic deliveries",
  "repo enabled": "a person switched automatic delivery off for the repo",
  "repo binding": "a person removed the machine of the run from the repo",
  "project enabled": "a person switched automatic delivery off for a project of the run",
  "project deleted": "a person deleted a project of the run",
  "project members": "a person took the repo out of a project of the run",
};
const offText = (line: DecisionRow["switched_off"][number]): string => `${line.by_server ? "the server was started with automatic delivery off" : (OFF_TEXT[`${line.scope} ${line.what}`] ?? "a person switched automatic delivery off")} on ${line.at}`;

const codeText = (reason: string): string => (Object.hasOwn(MERGE_CODES, reason) ? mergeCodeText(reason) : "a code this version does not know");

const REVERT_TEXT: Record<RevertResult, string> = {
  merged_brt: "merged by BRT",
  merged_forge: "merged on the forge, not by BRT",
  merged_not_known: "merged, not known whether by BRT or on the forge",
  waiting: "open, BRT waits for the checks of the forge",
  open: "open, BRT does not merge it",
  closed: "closed on the forge without a merge",
  making: "not answered yet by the runner",
  failed: "not made",
  unknown: "not known whether it is merged",
  other: "a result this version does not know",
  unread: "not known: the run has no reading of it that this version knows",
};
const revertText = (row: RevertRow): string => `${REVERT_TEXT[row.result]}${row.word === undefined ? "" : `: ${code(row.word)}`}`;

const ABOUT: Record<Action["about"], string> = { decided: "", newer: " (about a newer change)", not_known: " (not known which change)" };
const actionText = (action: Action): string => (action.kind === "other" ? `an action this version does not know: ${code(action.word ?? "")}` : `${CHOICE_TEXT[action.kind]}${ABOUT[action.about]}`);

const CHANGED_TEXT: Record<Changed, string> = {
  draft: "the change request was set back to draft on the forge",
  base_branch_differs: "the change request got another base branch on the forge",
  head_moved: "the change request or its branch got another commit on the forge",
  branch_deleted: "the branch of the change request was deleted on the forge",
};

function forgeText({ read, other_commit, other_branch, word, code: refused, changed, before_new_work, later }: ForgeEnd): string {
  if (read.kind === "closed") return "the change request was closed on the forge without a merge";
  if (changed !== undefined) return CHANGED_TEXT[changed];
  if (refused !== undefined && Object.hasOwn(MERGE_CODES, refused)) return `BRT stopped before it delivered again: ${codeText(refused)}`;
  if (refused !== undefined) return `the merge was refused with a code this version does not know: ${code(refused)}`;
  if (read.kind === "unknown") {
    const end = later === "closed" ? "it was closed without a merge" : later === "merged" ? "it is merged, not known at which commit and by whom" : later === undefined ? undefined : `the forge said ${code(later)}`;
    return `the change request was not open any more, and ${word === undefined ? "the forge did not say why" : `the forge said ${code(word)}, a word this version does not know`}${end === undefined ? "" : `; read later: ${end}`}`;
  }
  const where = [read.kind === "unproven" ? "not known at which commit" : other_commit ? "at another commit than the delivered one" : before_new_work ? "at the commit delivered before the new work" : "at the delivered commit", ...(other_branch ? ["into another branch"] : [])].join(", ");
  return `the change request was merged ${read.by === "forge" ? "on the forge, not by BRT" : "and it is not known whether BRT did it"}, ${where}`;
}

function personText(row: DecisionRow): string {
  const acted = row.actions.map((action) => ({ at: action.at, text: actionText(action) }));
  const actions = [...row.switched_off.map((line) => ({ at: line.at, text: offText(line) })), ...acted.slice(0, row.forge?.after), ...(row.forge === undefined ? [] : [{ at: row.forge.at, text: forgeText(row.forge) }]), ...acted.slice(row.forge?.after ?? acted.length), ...row.reverts.map((revert) => ({ at: revert.at, text: `a person asked for a revert on ${revert.at} (${revertText(revert)})` }))]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((item) => item.text)
    .filter((text, i, all) => text !== all[i - 1]);
  if (actions.length === 0) return row.choice === "not_known" ? "not known: the run ended, and no stored event says by whom" : CHOICE_TEXT[row.choice];
  return `${row.delivery_started ? "the server started the delivery; then " : ""}${actions.join("; then ")}`;
}

const resultText = (row: DecisionRow): string => {
  if (row.result === "not_known") return row.version === undefined ? "not readable" : "not known: stored as automatic, with a check that failed";
  if (row.result === "automatic_own") return "**automatic by the rules of its own version**";
  if (row.result === "person") return row.error ? "a person approves (the decision code failed)" : "a person approves";
  return row.shadow === true ? "**automatic** (only recorded)" : "**automatic**";
};
const modeText = (row: DecisionRow): string => (row.shadow === undefined ? "not known" : row.shadow ? "shadow" : "on");
const failedText = (row: DecisionRow): string => {
  if (row.version === undefined || row.error) return "not known";
  const missing = row.not_known.length === 0 ? "" : `; not known: ${row.not_known.map(code).join(", ")}`;
  return `${row.failed.length === 0 ? "none" : row.failed.map((id) => (id === "no_open_warnings" && row.warnings.length > 0 ? `${code(id)} (${row.warnings.map(code).join(", ")})` : code(id))).join(", ")}${missing}`;
};

const SECTIONS: readonly ((numbers: Numbers) => string[])[] = [runsSection, decisionsSection, checksSection, tableSection, againSection, stopRuleSection, revertsSection, mergesSection, baseMergesSection, costSection, limitsSection];

export function numbersMarkdown(numbers: Numbers, readAt: string): string {
  const { repo, period } = numbers;
  const head = [
    `## Numbers of automatic delivery: ${code(repo)}`,
    "",
    `Runs created from ${period.from} up to, and not including, ${period.to}. Read on ${readAt}. The newest event in the file is from ${numbers.newest_event ?? "no time: it has none"}; when that is long ago, the file can be an old or incomplete copy.`,
    "",
    "- A run belongs to the period in which it was created. Everything that happened to it until the time of reading counts, also after the end of the period.",
    ...(numbers.after_end > 0 ? [`- ${numbers.after_end} of the runs had a decision, an action of a person or a merge after the end of the period.`] : []),
    "- The numbers are counts of stored events. There are no percentages: a trial has too few runs for a rate.",
    "- All times are UTC, from the clock of the server.",
  ];
  return `${[head, ...SECTIONS.map((section) => section(numbers))].map((lines) => lines.join("\n")).join("\n\n")}\n`;
}

function runsSection(numbers: Numbers): string[] {
  const { runs, left_out } = numbers;
  const none = runs.filter((row) => row.decisions === 0);
  const kinds: Record<string, string> = { prompt: "Prompt runs", terminal: "Terminal runs", verify: "Verify-only runs" };
  return [
    "### Runs",
    "",
    ...table(
      ["What", "Runs"],
      [
        ["Ticket runs on this repo alone, created in the period", runs.length],
        ["- with at least one decision", runs.length - none.length],
        ["- that never reached a decision (a decision comes only after a review without blockers)", none.length],
        ["- still in work or waiting for a person at the time of reading, so their numbers can change", count(runs, (row) => !isFinalRunState(row.state as RunState))],
      ],
    ),
    "",
    ...(none.length > 0 ? [`State of the runs without a decision: ${list(tally(none.map((row) => row.state)))}.`, ""] : []),
    "Left out of every number:",
    "",
    `- Workspace runs that include this repo: ${left_out.workspace_runs}, of which ${left_out.workspace_runs_decided} have a decision. These numbers leave them out, also those the server delivered automatically.`,
    ...(left_out.workspace_runs_reverted > 0 ? [`- **Workspace runs for which a person asked for a revert: ${left_out.workspace_runs_reverted}.** They are in no list here: look at them yourself.`] : []),
    ...[...left_out.kinds].map(([kind, n]) => `- ${kinds[kind] ?? `Runs of the kind ${code(kind)}`}: ${n}. They have no decision about a delivery.`),
    `- Runs created before the period with a decision inside it: ${left_out.decided_from_before}.`,
    ...(left_out.reverted_from_before > 0 ? [`- **Runs created before the period with a request for a revert inside it: ${left_out.reverted_from_before}.** They are in no list here: run the command with an earlier start.`] : []),
    `- Runs whose stored data this version cannot read: ${left_out.unreadable}.`,
  ];
}

function decisionsSection({ decisions }: Numbers): string[] {
  const rows = (["automatic", "automatic_own", "person", "not_known"] as const satisfies readonly Result[]).map((result) => {
    const of = decisions.filter((row) => row.result === result);
    const last = of.filter((row) => row.number === row.of);
    return [{ automatic: "Automatic", automatic_own: "Automatic by the rules of its own version (a check that this version knows is not stored)", person: "A person approves", not_known: "Not known (this version cannot read the stored decision for sure)" }[result], count(of, (r) => r.shadow === true), count(of, (r) => r.shadow === false), count(of, (r) => r.shadow === undefined), of.length, last.length];
  });
  const errors = count(decisions, (row) => row.error);
  const held = count(decisions, (row) => AUTOMATIC.has(row.result) && row.shadow === false && !row.delivery_started);
  return [
    "### Decisions",
    "",
    `${decisions.length} decisions about ${runsOf(decisions)} runs. A run can be decided more than once, so the last column counts each run once, by its last decision.`,
    "",
    ...table(["Result", "Decisions in shadow mode", "Decisions with automatic delivery on", "Mode not known", "All decisions", "Runs, by the last decision"], rows),
    "",
    "In shadow mode “automatic” means that the run would have been delivered without a person. It was not.",
    `With automatic delivery on: the server started ${count(decisions, (row) => row.delivery_started)} deliveries after an automatic decision; for ${held} automatic decisions no start is stored (a check right before the delivery stopped it, or it had not started yet).`,
    ...(errors > 0 ? [`In ${errors} decisions the decision code failed. They count as “a person approves”, and their checks are not known.`] : []),
  ];
}

function checksSection({ decisions }: Numbers): string[] {
  const readable = decisions.filter((row) => row.version !== undefined);
  const others = [...new Set(readable.flatMap((row) => row.failed))].filter((id) => !(DECISION_CHECKS as readonly string[]).includes(id));
  const checks = [...DECISION_CHECKS, ...others].map((id) => {
    const failed = readable.filter((row) => row.failed.includes(id));
    return [code(id), failed.length, runsOf(failed), count(readable, (row) => row.alone === id), others.includes(id) ? "-" : count(decisions, (row) => row.not_known.includes(id))];
  });
  // The report of the trial asks for the first two by name, so they are listed with 0 too.
  const kinds = [...new Set(["policy_denials", "open_decision", ...readable.flatMap((row) => row.warnings)])];
  const cut = count(readable, (row) => row.warnings_left_out);
  return [
    "### Checks that stopped automatic delivery",
    "",
    `Over ${decisions.length} decisions. “Failed”: the stored check says not ok, also when it stopped because a fact could not be read. “Alone”: the only failed check of a decision in which every check is stored. “Not known”: the stored decision does not have the check.`,
    "",
    ...table(["Check", "Failed (decisions)", "Failed (runs)", "Alone (decisions)", "Not known (decisions)"], checks),
    ...(others.length > 0 ? ["", `This version does not know the check ${others.map(code).join(", ")}: a newer server stored it.`] : []),
    "",
    `${count(readable, (row) => row.acted_on_forge)} of the decisions stopped at ${code("run")} because a change request of the run had been closed, merged or changed on the forge before (${code("acted_on_forge")}).`,
    "",
    `The warnings behind ${code("no_open_warnings")}. ${code("policy_denials")}: the policy refused a tool call. ${code("open_decision")}: “decided without you” in the report of the session. “Alone”: the only kind of warning, in a decision that no other check stopped.`,
    "",
    ...table(["Warning", "Decisions", "Alone (decisions)"], kinds.map((kind) => [code(kind), count(readable, (row) => row.warnings.includes(kind)), count(readable, (row) => row.warning_alone === kind)])),
    ...(cut > 0 ? ["", `${cut} decisions have more warnings than were stored: they are not counted under “alone”, and the counts of the kinds can be too low.`] : []),
  ];
}

function tableSection({ decisions }: Numbers): string[] {
  const results: Result[] = ["automatic", "automatic_own", "person", "not_known"];
  const reverted = count(decisions, (row) => row.reverts.length > 0);
  const used = CHOICES.filter((choice) => decisions.some((row) => row.choice === choice));
  return [
    "### Decision against the person's choice",
    "",
    "One row per decision. The last column is what a person did after that decision and before the next one, from the stored actions, never from the state of the run now.",
    "",
    ...(decisions.length === 0
      ? ["No decision."]
      : [
          ...table(
            ["Run", "Ticket", "Decision", "Decided at", "Mode", "Result", "Failed checks", "What the person did after it"],
            decisions.map((row) => [code(row.run.id), ticketOf(row), `${row.number} of ${row.of}`, row.at, modeText(row), resultText(row), failedText(row), personText(row)]),
          ),
          "",
          "The same as counts of decisions. Only the first action after a decision counts here.",
          ...(reverted > 0 ? [`A request for a revert comes after the delivery and is no choice about the decision. ${reverted} of the decisions led to a delivery that a person asked to take back: see “Reverts”.`] : []),
          "",
          ...table(["What the person did first", "Automatic", "Automatic by its own version", "A person approves", "Result not known"], used.map((choice) => [CHOICE_TEXT[choice], ...results.map((result) => count(decisions, (row) => row.choice === choice && row.result === result))])),
        ]),
  ];
}

function againSection({ decisions }: Numbers): string[] {
  const again = decisions.filter((row) => row.of > 1);
  const rows = decisions.filter((row) => row.of > 1 && row.number === 1).map((first) => {
    const all = again.filter((row) => row.run.id === first.run.id);
    const acted = all.filter((row) => row.actions.some((action) => action.about === "decided"));
    return [code(first.run.id), first.of, all.map(resultText).join("; then "), acted.length === 0 ? "none" : acted.map((row) => row.number).join(", ")];
  });
  return ["### Runs decided more than once", "", ...(rows.length === 0 ? ["None."] : table(["Run", "Decisions", "Results, in order", "Decisions the person acted on"], rows))];
}

function stopRuleSection(numbers: Numbers): string[] {
  const automatic = numbers.decisions.filter((row) => AUTOMATIC.has(row.result));
  const hits = notApproved(numbers);
  const other = hits.filter((row) => !AUTOMATIC.has(row.result)).length;
  const orphans = numbers.reverts.filter((revert) => revert.decision === 0);
  const of = (...choices: Choice[]): number => count(automatic, (row) => choices.includes(row.choice));
  return [
    "### Automatic, and the person did not approve or took it back",
    "",
    "The stop rule of the trial: each line is an automatic decision after which the first action of a person was not to approve that change, or whose change request was closed on the forge, merged there at another commit or into another branch, or, before BRT delivered to it again, changed there (another commit, another base branch, back to draft, the branch deleted). The file does not say who did that on the forge. An approval that came later does not take the line away. A line that says that automatic delivery was switched off or stopped while the run was on its way is one to look at: the settings log does not say which run the person meant. A delivery that a person asked to take back is a line too, whatever became of the revert: the file does not say whether there was a defect. It has one line, also with several reasons.",
    "",
    ...(hits.length + orphans.length === 0 ? ["No line."] : hits.map((row) => `- ${code(row.run.id)}, ticket ${ticketOf(row)}, decision ${row.number} of ${row.of} on ${row.at}, mode ${modeText(row)}: ${personText(row)}.${row.reverts.length > 0 ? " Look at why." : ""}`)),
    ...orphans.map((revert) => `- ${code(revert.run.id)}, ticket ${ticketOf(revert)}, no stored decision: a person asked for a revert on ${revert.at} (${revertText(revert)}). Look at why.`),
    "",
    `Of ${automatic.length} automatic decisions: approved ${of("approve", "approve_override")}, merged on the forge, not by BRT ${of("merged_on_forge")}, not approved or closed on the forge ${of(...NOT_APPROVED)}, automatic delivery switched off on the way ${of("switched_off")}, server started with it off ${of("server_off")}, no action of a person until the delivery ${of("nothing_yet", "decided_again", "by_server", "run_failed")}, not known ${of("not_known")}${of("accept_decision") > 0 ? `, only accepted an open decision ${of("accept_decision")}` : ""}. Each decision is in one of these groups.`,
    `Deliveries that a person asked to take back: ${count(hits, (row) => row.reverts.length > 0) + new Set(orphans.map((revert) => revert.run.id)).size}. They stay in their group above, and stay automatic deliveries.${other + orphans.length > 0 ? ` For ${other + orphans.length} lines this version reads no automatic decision, so they are in none of the groups.` : ""}`,
  ];
}

const revertCode = (reason: string): string =>
  // The common text of this code speaks of the base of the run.
  `${code(reason)}: ${reason === "base_moved" ? "the base branch moved after the revert was made" : codeText(reason)}`;

function revertDetail(row: RevertRow): string {
  const { result, failed_step, held, forge } = row;
  // After this text the server quotes the runner.
  const quoted = held?.match(/^the runner did not take the command/)?.[0];
  const parts = [
    ...(row.code === undefined ? [] : [`${result === "merged_brt" ? "not as expected, " : "last answer of the runner "}${revertCode(row.code)}`]),
    ...(failed_step === undefined ? [] : [`the runner failed at the step “${REVERT_STEPS[failed_step] ?? code(failed_step)}”`]),
    ...(held === undefined ? [] : [`ended by BRT: ${code(quoted ?? held, REASON_LENGTH)}`]),
    ...(result === "failed" && failed_step === undefined && held === undefined ? ["the runner named no step"] : []),
    ...(forge === undefined ? [] : [`the forge said ${code(forge.said)}, read on ${forge.at ?? "a time that is not stored"}`]),
  ];
  if (row.may_exist !== undefined) parts.push(`a revert may exist: look for the branch ${code(row.may_exist, REASON_LENGTH)} on the forge`);
  return parts.length === 0 ? "-" : parts.join("; ");
}

function revertsSection({ reverts }: Numbers): string[] {
  const kinds = [...tally(reverts.map((row) => JSON.stringify([row.result, row.word ?? ""])))].map(([key, n]) => ({ key: JSON.parse(key) as [RevertResult, string], n })).sort((a, b) => REVERT_RESULTS.indexOf(a.key[0]) - REVERT_RESULTS.indexOf(b.key[0]));
  const merged = (row: RevertRow): string => {
    if (row.until_merge_ms !== undefined) return `${minutes(row.until_merge_ms)} (by the clock of the runner)`;
    if (row.until_seen_ms !== undefined) return `not known, at most ${minutes(row.until_seen_ms)}`;
    return row.result.startsWith("merged_") ? "not known" : "-";
  };
  return [
    "### Reverts",
    "",
    "One row per time a person asked BRT to take an automatic delivery back. A revert that was not made can be asked for again, so a run can have more than one row. For the last request of a run it is the result that the run page shows.",
    "",
    ...(reverts.length === 0
      ? ["No person asked for a revert."]
      : [
          ...table(
            ["Run", "Ticket", "Request", "Asked at", "Result", "What is stored about it", "From the delivery to the request", "From the delivery to the merge of the revert"],
            reverts.map((row) => [code(row.run.id), ticketOf(row), `${row.number} of ${row.of}`, row.at, revertText(row), revertDetail(row), row.until_request_ms === undefined ? "not known" : minutes(row.until_request_ms), merged(row)]),
          ),
          "",
          ...table(["Result", "Requests"], kinds.map(({ key: [result, word], n }) => [`${REVERT_TEXT[result]}${word === "" ? "" : `: ${code(word)}`}`, n])),
        ]),
    "",
    "What the file cannot say:",
    "",
    "- Why the person asked, and whether the delivery had a defect.",
    "- A delivery that somebody reverted by hand on the forge, without the button of BRT. It is not counted here, and is no line of the stop rule.",
    "- Who merged or closed a revert on the forge, and when. “Not by BRT” means that no merge command of BRT can have done it. The time shown is when the server learned of it.",
    `- What happened on the forge after the server last read it. It asks only while the machine of the run is connected and for ${FORGE_READ_DAYS} days after the request, and never again after a revert was closed. So a revert shown as open or closed can be merged by now.`,
    "- When BRT merged a revert, by the clock of the server. The file has only the time that the runner gave, so the number in the table can be wrong by the difference between the two clocks.",
  ];
}

function mergesSection({ merges }: Numbers): string[] {
  const words: Record<string, string> = { merged: "Merged", forge: "Merged on the forge, not by BRT", not_known: "Merged on the forge, not known whether by BRT or a person", refused: "Refused", stopped: "Not merged: the server ended the wait (a switch, the time limit or a person)", unknown: "Not known whether it is merged", waiting: "Waiting now" };
  const groups = tally(merges.map(({ merge }) => JSON.stringify([merge.merged_by ?? merge.state, merge.code ?? ""])));
  const order = Object.keys(words);
  const rows = [...groups]
    .map(([key, n]) => ({ key: JSON.parse(key) as [string, string], n }))
    .sort((a, b) => order.indexOf(a.key[0]) - order.indexOf(b.key[0]) || (a.key[1] < b.key[1] ? -1 : 1))
    .map(({ key: [state, reason], n }) => [words[state] ?? code(state), reason === "" ? "-" : `${code(reason)}: ${codeText(reason)}`, n]);
  const merged = merges.filter(({ merge }) => merge.state === "merged");
  const waited = spread(merged.flatMap((row) => row.waited_ms ?? []));
  return [
    "### Merges",
    "",
    "Each time a run began to wait for its merge counts once; a run can do so more than once. The result is what the runner reported to the server. A merge that a person made on the forge is known only when the runner found it while the run waited or before it delivered again; BRT counts it as no merge of its own. An answer that came after the server had stopped waiting counts here too: it says what became of the merge, gives no waiting time, and changes no choice and no line of the stop rule.",
    "",
    ...(merges.length === 0 ? ["No run waited for a merge."] : table(["Result", "Last code of the runner", "Merges"], rows)),
    "",
    `Merged on another base than the runner checked (${code("merged_other_base")}): ${count(merged, ({ merge }) => merge.code === "merged_other_base")} of ${merged.length} merged.`,
    waited === undefined
      ? "Waiting time: not known, no merge has one."
      : `Waiting time of ${waited.n} merged changes: median ${minutes(waited.median)}, longest ${minutes(waited.max)}. It is the time from the start of the wait, after the change request was open, until the server learned of the merge. The server asks once a minute, first after one minute.`,
    ...((waited?.n ?? 0) < merged.length ? [`Merged without a usable time: ${merged.length - (waited?.n ?? 0)}.`] : []),
  ];
}

function baseMergesSection({ base_merges }: Numbers): string[] {
  const failed = base_merges.filter((row) => row.state === "failed");
  const merged = base_merges.filter((row) => row.state === "merged");
  const gave = (...results: (Result | undefined)[]): number => count(merged, (row) => results.includes(row.result));
  return [
    "### Base merges",
    "",
    `The base branch moved while a run waited for its merge, and the server asked the runner to merge the new base into the run branch: ${base_merges.length} times, for ${new Set(base_merges.map((row) => row.run.id)).size} runs. Done ${merged.length}, failed ${failed.length} (conflicts: ${count(failed, (row) => row.code === "conflict")}), no answer stored ${count(base_merges, (row) => row.state === "no_answer")}.`,
    ...[...tally(failed.map((row) => row.code ?? "failed"))].map(([reason, n]) => `- ${code(reason)}: ${baseMergeCodeText(reason)}: ${n}`),
    ...(merged.length === 0 ? [] : ["", `New decisions after the ${merged.length} that were done: automatic ${gave("automatic", "automatic_own")}, a person approves ${gave("person")}, not known ${gave("not_known")}, no new decision before other work or until now ${gave(undefined)}.`]),
  ];
}

function costSection(numbers: Numbers): string[] {
  const cost = costs(numbers);
  const at = cost.spread;
  return [
    "### Estimated cost per run",
    "",
    ...(numbers.runs.length === 0
      ? ["No run."]
      : table(
          ["Run", "Ticket", "Title", "Created", "State when read", "Decisions", "Estimated cost"],
          numbers.runs.map((row) => {
            const { usage } = row.run;
            const value = usage?.cost_usd_estimate === undefined ? "not known" : `${usage.incomplete === true ? "at least " : ""}${usd(usage.cost_usd_estimate)}${FINAL_RUN_STATES.has(row.state as RunState) ? "" : " so far"}`;
            return [code(row.run.id), ticketOf(row), code(row.run.ticket_title ?? ""), row.run.created_at, code(row.state), row.decisions, value];
          }),
        )),
    "",
    at === undefined
      ? `No run that ended has an estimate (${cost.ended} ended).`
      : `Over the ${at.n} runs that ended and have an estimate (${cost.ended} ended): median ${usd(at.median)}, lowest ${usd(at.min)}, highest ${usd(at.max)}, sum ${usd(at.sum)}.${cost.incomplete > 0 ? ` In ${cost.incomplete} of them the usage of a turn was lost, so the real cost is higher.` : ""}`,
    "",
    "This is the estimate of Claude Code for all sessions of a run, not an invoice. Tickets differ in size, so a difference between two periods does not show an effect of automatic delivery. For the runs before the trial, run the command again with an earlier period.",
  ];
}

function limitsSection(numbers: Numbers): string[] {
  const versions = tally(numbers.decisions.map((row) => (row.version === undefined ? "not readable" : String(row.version))));
  const newer = newerVersions(numbers);
  return [
    "### What these numbers rest on",
    "",
    `- Decisions by the version of their rules: ${versions.size === 0 ? "none" : [...versions].map(([version, n]) => `${version === "not readable" ? version : `version ${version}`}: ${n}`).join(", ")}. This command knows the rules up to version ${DECISION_VERSION}.`,
    ...(newer.length > 0 ? [`- **Version ${newer.join(", ")} is newer than this command.** The results and checks are counted as they are stored; a check can mean something else there.`] : []),
    ...(numbers.unknown_types.size > 0 ? [`- **Events this version does not know**, by type: ${list(numbers.unknown_types)}. No number includes them. Use the command of the BRT version that wrote the file.`] : []),
    "- Not counted here: whether a person agrees with a delivery that no person approved.",
    "- A stop while the machine was offline is stored only as the reason why the run ended; it counts as a stop. When a run ended and nothing says by whom, the choice is “not known”.",
  ];
}
