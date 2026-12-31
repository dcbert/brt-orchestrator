import { CONSTRAINT_GATE_PREFIX, CONSTRAINT_UNCOVERED_GATE, CONSTRAINT_UNLISTED_GATE, CONSTRAINT_UNREAD_GATE, type GateVerdict } from "@brt/protocol";
import { memoryHref } from "../../memory/model.ts";

export const isConstraintRow = (v: { gate_id: string }): boolean => v.gate_id.startsWith(CONSTRAINT_GATE_PREFIX);

const CONSTRAINT_CHECK: { label: string; about: string } = {
  label: "constraint of the memory",
  about: "Checked by the orchestrator: the changed files against a check that a person saved in the memory. The text of the note has no effect on the result.",
};
// The rows that are about no single constraint: something was not checked. `text`: what happened and what to do.
const NOT_CHECKED: Record<string, { label: string; about: string; text: (repo: string | undefined) => string }> = {
  [CONSTRAINT_UNREAD_GATE]: {
    label: "constraints could be read",
    about: "Checked by the orchestrator: the constraints of the memory could be read when the first gate round began. They could not, so no constraint was checked in this run.",
    text: () => "The constraints could not be read when the first gate round began, so none was checked in this run. Check them yourself.",
  },
  [CONSTRAINT_UNLISTED_GATE]: {
    label: "repos of the workspace known",
    about: "Checked by the orchestrator: it knows which repos this run may use. It does not, so the constraints of single repos were not checked.",
    text: () =>
      "The constraints of single repos were not checked: the runner did not say which repos its workspace has. Check them yourself. For the next run, update the runner, or pick the repos when you start the run.",
  },
  [CONSTRAINT_UNCOVERED_GATE]: {
    label: "changed repo belongs to the run",
    about: "Checked by the orchestrator: every changed repo is one that was known or picked when the run started. This one is not, so its constraints were not checked.",
    text: (repo) =>
      `The constraints of the repo ${repo} were not checked: it changed, but it was not in the list of repos when the run started. A constraint that blocks may be among them. Check them yourself. For the next run, pick the repos when you start it, or restart the runner so that it reports the repo.`,
  },
};
export const notCheckedText = (v: { gate_id: string; repo?: string | undefined }): string | undefined => NOT_CHECKED[v.gate_id]?.text(v.repo);
// The label of a row about one constraint needs the id of the note after it.
export const isOneConstraint = (gateId: string): boolean => gateId.startsWith(CONSTRAINT_GATE_PREFIX) && NOT_CHECKED[gateId] === undefined;
export const constraintCheckOf = (gateId: string): { label: string; about: string } | undefined => NOT_CHECKED[gateId] ?? (gateId.startsWith(CONSTRAINT_GATE_PREFIX) ? CONSTRAINT_CHECK : undefined);

export const constraintHref = (c: { node_id: string; repo?: string | undefined; workspace?: string | undefined }): string | undefined =>
  c.repo !== undefined ? memoryHref({ scope: { repo: c.repo }, node: c.node_id }) : c.workspace !== undefined ? memoryHref({ scope: { workspace: c.workspace }, node: c.node_id }) : undefined;

const WHY = { protected_paths: "These files changed and must not", paired_paths: "These files changed without the files that belong with them" } as const;

// Why a constraint row failed. The paths are text of the runner.
export function ConstraintPaths({ verdict }: { verdict: GateVerdict }) {
  const c = verdict.constraint;
  if (c?.too_large) return <p className="text-body text-muted">Not checked: the change has too many files to compare them with this rule. It counts as broken.</p>;
  if (c === undefined || c.paths.length === 0) return null;
  return (
    <div className="text-body" data-testid="constraint-paths">
      <p className="text-muted">{WHY[c.type]}:</p>
      <ul className="font-mono text-fg">
        {c.paths.map((path) => (
          <li key={path} className="break-all">
            {path}
          </li>
        ))}
      </ul>
      {c.paths_left_out !== undefined && <p className="text-muted">and {c.paths_left_out} more</p>}
    </div>
  );
}

export function ConstraintLink({ verdict }: { verdict: GateVerdict }) {
  const href = verdict.constraint && constraintHref(verdict.constraint);
  return href === undefined ? null : (
    <a href={href} className="link">
      Open the constraint in the memory
    </a>
  );
}
