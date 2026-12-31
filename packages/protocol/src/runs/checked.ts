import { gateKey, noBaselineReason, sameGate, type GateResult, type GateRound, type GateVerdict } from "./pipeline.ts";

/**
 * How much of a change the required gates of the repos really checked. "Passed" alone does not say it: a gate that fails
 * on the base commit too does not block, and checks nothing.
 *   all    every required gate judged the change
 *   part   at least one did, and another one, or a changed repo, was not judged
 *   none   no required gate judged it, also when no gate is configured
 *   unknown  a gate passed, and its older worker does not say whether any of its tests ran
 */
export type CheckScope = "all" | "part" | "none" | "unknown";

type Judged = Pick<GateRound, "verdicts"> & { results?: readonly GateResult[] | undefined };

// No test of the gate passed (all failed, or were skipped): such a run cannot tell a good change from a bad one.
export function nothingPassed(result: Pick<GateResult, "status" | "tests_total" | "tests_passed" | "failing_tests"> | undefined): boolean {
  if (result === undefined || result.status === "error" || result.tests_total === undefined || result.tests_total === 0) return false;
  return result.tests_passed === undefined ? (result.failing_tests ?? []).length >= result.tests_total : result.tests_passed === 0;
}

// Tests ran without a failure, and nobody knows whether all of them were skipped: a worker from before tests_passed.
export const skipsUnknown = (result: GateResult | undefined): boolean =>
  result !== undefined && result.status !== "error" && result.tests_passed === undefined && (result.tests_total ?? 0) > 0 && !nothingPassed(result);

const ownRows = (round: Judged | undefined): GateVerdict[] => (round?.verdicts ?? []).filter((v) => !v.gate_id.startsWith("brt:") && v.required);
const resultOf = (round: Judged, v: GateVerdict): GateResult | undefined => round.results?.find((r) => sameGate(r, v));

// The gates that said nothing about the change although they do not block it.
export const uncheckedGates = (round: Judged): GateVerdict[] =>
  ownRows(round).filter((v) => v.verdict === "baseline_broken" || (v.verdict === "passed" && nothingPassed(resultOf(round, v))));

export const unknownGates = (round: Judged): GateVerdict[] => ownRows(round).filter((v) => v.verdict === "passed" && skipsUnknown(resultOf(round, v)));

// The changed repos without a required gate; [undefined] for a run on one repo. Every captured repo has a row of its own.
export function withoutRequired(round: Judged | undefined, repos: readonly string[] = []): (string | undefined)[] {
  const own = ownRows(round);
  const changed = [...new Set([...repos, ...(round?.verdicts ?? []).flatMap((v) => v.repo ?? [])])];
  if (changed.length === 0) return own.length === 0 ? [undefined] : [];
  return changed.filter((repo) => !own.some((v) => v.repo === repo));
}

// repos: the changed repos of a workspace run, where the rows do not name them.
export function checkScope(round: Judged | undefined, repos: readonly string[] = []): CheckScope {
  const without = new Set((round === undefined ? [] : uncheckedGates(round)).map(gateKey));
  const judged = ownRows(round).filter((v) => !without.has(gateKey(v)));
  if (round === undefined || judged.length === 0) return "none";
  if (unknownGates(round).length > 0) return "unknown";
  return without.size > 0 || withoutRequired(round, repos).length > 0 ? "part" : "all";
}

// What kept the required gates from checking all of the change, one entry for each reason.
export function uncheckedReasons(round: Judged | undefined, baseline: readonly GateResult[] = [], repos: readonly string[] = []): { broken: boolean; text: string }[] {
  if (round === undefined) return [];
  const groups = new Map<string, { broken: boolean; names: string[] }>();
  const add = (v: GateVerdict, broken: boolean, text: string) => {
    const group = groups.get(text) ?? { broken, names: [] };
    group.names.push(gateKey(v));
    groups.set(text, group);
  };
  for (const v of uncheckedGates(round)) {
    const result = resultOf(round, v);
    const before = baseline.find((r) => sameGate(r, v));
    if (v.verdict === "baseline_broken") add(v, true, noBaselineReason(v, baseline) === undefined ? "failed before the change too" : "failed, and nothing can be compared with it");
    else if (result?.status === "failed") add(v, false, "failed before the change too, and no test of it passes");
    else add(v, false, `skipped every test${(before?.tests_passed ?? 0) > 0 ? `, and ${before?.tests_passed} passed before the change` : ""}`);
  }
  for (const v of unknownGates(round)) add(v, false, "found no new failure, but its older worker does not say whether tests were skipped");
  const out = [...groups].map(([text, { broken, names }]) => ({ broken, text: `${names.join(", ")} ${text}` }));
  const missing = withoutRequired(round, repos);
  if (missing.length > 0) out.push({ broken: false, text: missing[0] === undefined ? "no gate that ran is required" : `no required gate in ${missing.join(", ")}` });
  return out;
}

export type FewerPassed = { gate: GateVerdict; clear: boolean; text: string };

/**
 * The required gates that did not fail and in which clearly fewer tests passed than on the base commit: at least 2 fewer,
 * and that is more than a tenth of the tests that passed before, or more than 10 tests. `clear`: fewer than half passed.
 * Why they are gone (skipped, removed, not found) is not known. A gate in which no test passes is in uncheckedGates.
 */
export function fewerPassed(round: Judged | undefined, baseline: readonly GateResult[] = []): FewerPassed[] {
  if (round === undefined) return [];
  return ownRows(round).flatMap((gate) => {
    const result = resultOf(round, gate);
    const now = result?.tests_passed;
    const first = baseline.find((r) => sameGate(r, gate));
    const before = first?.tests_passed;
    if (gate.verdict !== "passed" || now === undefined || now === 0 || before === undefined) return [];
    const fewer = before - now;
    if (fewer < 2 || (fewer * 10 <= before && fewer <= 10)) return [];
    return [{ gate, clear: now * 2 < before, text: `${gateKey(gate)} ${now} of ${result?.tests_total ?? now}, before ${before} of ${first?.tests_total ?? before}` }];
  });
}

export const CHANGE_SIZE_GATE = "brt:diff-size";
export const CHANGE_CUT_GATE = "brt:diff-truncated";
const SIZE_GATES: ReadonlySet<string> = new Set([CHANGE_SIZE_GATE, CHANGE_CUT_GATE]);

// The size of a change is a question for a person: a session that is told to make it smaller leaves work out.
export const isSizeCheck = (v: Pick<GateVerdict, "gate_id">): boolean => SIZE_GATES.has(v.gate_id);

const failedRows = (round: Pick<GateRound, "verdicts"> | undefined): GateVerdict[] => (round?.verdicts ?? []).filter((v) => v.required && v.verdict === "failed");

export const tooLarge = (round: Pick<GateRound, "verdicts"> | undefined): boolean => failedRows(round).some(isSizeCheck);

// Nothing but the size keeps the round from passing.
export const onlyTooLarge = (round: Pick<GateRound, "verdicts"> | undefined): boolean => tooLarge(round) && failedRows(round).every(isSizeCheck);

// The last earlier round whose change was too large, when the change of the last round is not.
export function shrunkSince(rounds: readonly Pick<GateRound, "round" | "verdicts">[], latest: Pick<GateRound, "round" | "verdicts"> | undefined): number | undefined {
  if (latest?.verdicts === undefined || tooLarge(latest)) return undefined;
  return rounds.findLast((r) => r.round > 0 && r.round < latest.round && tooLarge(r))?.round;
}
