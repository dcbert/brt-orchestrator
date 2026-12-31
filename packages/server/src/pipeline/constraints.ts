import { CONSTRAINT_GATE_PREFIX, CONSTRAINT_LIMITS, CONSTRAINT_UNCOVERED_GATE, CONSTRAINT_UNLISTED_GATE, CONSTRAINT_UNREAD_GATE, changedPaths, checkRule, checkWork, isComputed, judgeConstraint, type ChangedPath, type ComputedCheck, type DiffFile, type FixedConstraint, type GateVerdict, type VerdictConstraint } from "@brt/protocol";
import type { EventOf } from "../runs/facts.ts";
import type { PromptConstraint } from "../runs/prompts.ts";

// The constraint checks of a run as rows of its gate rounds. Pure: the rows depend on the checks fixed for the run and on
// the files of the captures of the round, on nothing else.

// The files of the captures of a round. One-repo run: one entry without `repo`. files undefined: not captured.
export type CapturedFiles = { repo: string | undefined; files: readonly DiffFile[] | undefined }[];

// Not required: the session cannot repair it. It stops a delivery without a person all the same.
const notChecked = (gate_id: string): GateVerdict => ({ gate_id, required: false, verdict: "failed", new_failures: [], fixed: [] });

function missedRows(repos: string[] | null | undefined, captured: CapturedFiles): GateVerdict[] {
  if (repos === null) return [notChecked(CONSTRAINT_UNLISTED_GATE)];
  if (repos === undefined) return [];
  return captured.flatMap(({ repo }) => (repo === undefined || repos.includes(repo) ? [] : [{ repo, ...notChecked(CONSTRAINT_UNCOVERED_GATE) }]));
}

export function constraintRows(fixed: EventOf<"constraints.fixed"> | undefined, captured: CapturedFiles): GateVerdict[] {
  if (fixed === undefined) return [];
  if (fixed.error !== undefined) return [notChecked(CONSTRAINT_UNREAD_GATE)];
  const paths = pathsOf(captured);
  let work = 0;
  const rows = fixed.constraints.flatMap(({ check, ...node }) => {
    if (!isComputed(check)) return [];
    const about = paths(node);
    if (about === undefined) return [];
    work += checkWork(check, about);
    return [constraintRow(check, node, about, work > CONSTRAINT_LIMITS.work, captured)];
  });
  return [...missedRows(fixed.repos, captured), ...rows];
}

const isOneRepo = (captured: CapturedFiles): boolean => captured.length === 1 && captured[0]?.repo === undefined;

// The changed paths a constraint is about, prepared once per scope. undefined: no row. Its repo has no change, or a
// change it is about was not captured, which fails the round by itself.
function pathsOf(captured: CapturedFiles): (node: Pick<FixedConstraint, "repo" | "workspace">) => ChangedPath[] | undefined {
  const known = new Map<string, ChangedPath[] | undefined>();
  return (node) => {
    const all = node.workspace !== undefined;
    const key = all ? "" : (node.repo ?? "");
    if (!known.has(key)) {
      const about = all || isOneRepo(captured) ? captured : captured.filter((c) => c.repo === node.repo);
      const missing = (!all && about.length === 0) || about.some((c) => c.files === undefined);
      known.set(key, missing ? undefined : about.flatMap(({ repo, files }) => changedPaths(files ?? [], all ? `${repo}/` : "")));
    }
    return known.get(key);
  };
}

function constraintRow(check: ComputedCheck, node: Omit<FixedConstraint, "check">, about: ChangedPath[], tooLarge: boolean, captured: CapturedFiles): GateVerdict {
  const { failed, paths } = tooLarge ? { failed: true, paths: [] } : judgeConstraint(check, about);
  const constraint: VerdictConstraint = { ...node, type: check.type, mode: check.mode, paths: paths.slice(0, CONSTRAINT_LIMITS.paths) };
  if (paths.length > CONSTRAINT_LIMITS.paths) constraint.paths_left_out = paths.length - CONSTRAINT_LIMITS.paths;
  if (tooLarge) constraint.too_large = true;
  const row: GateVerdict = { gate_id: `${CONSTRAINT_GATE_PREFIX}${node.node_id}`, required: check.mode === "block", verdict: failed ? "failed" : "passed", new_failures: [], fixed: [], constraint };
  if (!isOneRepo(captured) && node.repo !== undefined) row.repo = node.repo;
  return row;
}

// The failed constraint rows for the fix prompt. `title`: the words of the node now; undefined when it is gone.
export function promptConstraints(verdicts: readonly GateVerdict[], fixed: EventOf<"constraints.fixed"> | undefined, title: (id: string) => string | undefined): PromptConstraint[] {
  return verdicts.flatMap((v) => {
    if (v.verdict !== "failed" || v.constraint === undefined) return [];
    const { node_id, mode, paths, paths_left_out, too_large } = v.constraint;
    const check = fixed?.constraints.find((c) => c.node_id === node_id)?.check;
    return [{ id: node_id, mode, repo: v.repo, title: title(node_id), rule: check === undefined ? "" : checkRule(check), paths, left_out: paths_left_out ?? 0, too_large: too_large === true }];
  });
}
