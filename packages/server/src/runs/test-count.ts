import { sameGate, type GateResult } from "@brt/protocol";

/**
 * A junit gate that ran no tests, or less than half of the tests of the baseline, says nothing about the change.
 * Returns the reason in words, or undefined when the count is plausible.
 */
export function testCountProblem(result: GateResult, baseline: GateResult | undefined): string | undefined {
  const now = result.tests_total;
  if (now === undefined || result.status === "error") return undefined;
  const before = baseline?.tests_total;
  const of = before === undefined ? "" : `; the baseline ran ${before}`;
  if (now === 0) return `gate ${result.gate_id} ran 0 tests${of}`;
  if (before !== undefined && now * 2 < before) return `gate ${result.gate_id} ran ${now} tests${of}`;
  return undefined;
}

export function testCountProblems(results: readonly GateResult[], baseline: readonly GateResult[]): string[] {
  return results.flatMap((r) => {
    const problem = testCountProblem(r, baseline.find((b) => sameGate(b, r)));
    return problem === undefined ? [] : [r.repo === undefined ? problem : `repo ${r.repo}: ${problem}`];
  });
}
