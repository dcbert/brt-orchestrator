import { z } from "zod";
import { protectedPathProblem } from "../delivery/auto-delivery.ts";
import { matchesPrepared, prepareGlob, preparePath, unjudgedPathReason, type PreparedPath } from "./globs.ts";
import { RepoAlias, Timestamp, WorkspaceName } from "../models.ts";

// A check on a constraint of the shared memory. The server computes it from the files of the captured change and these
// fields only. The words of the node never have an effect on the result.

export const CONSTRAINT_LIMITS = {
  globs: 20,
  // Active constraints with a computed check, per repo or workspace.
  active: 50,
  // Paths a row keeps of those that made it fail.
  paths: 20,
  // checkWork of all checks of one round. The checks after it are not computed and fail.
  work: 1_000_000,
} as const;

export const CONSTRAINT_GATE_PREFIX = "brt:constraint:";
// The row of a round whose constraints could not be read. No node id is spelled like this.
export const CONSTRAINT_UNREAD_GATE = `${CONSTRAINT_GATE_PREFIX}unread`;
// Workspace runs, the same kind of row. unlisted: the server does not know the repos of the run, so it read no check of
// a repo. uncovered: the change has a repo that is not one of the run; the row names it.
export const CONSTRAINT_UNLISTED_GATE = `${CONSTRAINT_GATE_PREFIX}unlisted`;
export const CONSTRAINT_UNCOVERED_GATE = `${CONSTRAINT_GATE_PREFIX}uncovered`;

// The patterns of the protected paths of automatic delivery: `*`, `?` and `**` against the whole path, no case.
export const constraintGlobProblem = (glob: string): string | null => protectedPathProblem(glob)?.replace("protected path", "pattern").replace(" to protect", "") ?? null;

const Globs = z
  .array(
    z.string().superRefine((glob, ctx) => {
      const problem = constraintGlobProblem(glob);
      if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
    }),
  )
  .min(1, "the check needs at least one pattern")
  .max(CONSTRAINT_LIMITS.globs, `a check has at most ${CONSTRAINT_LIMITS.globs} patterns in a list`);

// warn: the row is shown and does not fail the round. block: it does. Both stop a delivery without a person.
export const ConstraintMode = z.enum(["warn", "block"]);
export type ConstraintMode = z.infer<typeof ConstraintMode>;

/**
 *   protected_paths   fails when a changed file matches one of `paths`
 *   paired_paths      fails when a changed file matches `when` and none matches `then`
 *   gate              never computed: the node explains a gate of gates.json
 */
export const ConstraintCheck = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("protected_paths"), mode: ConstraintMode.default("warn"), paths: Globs }),
  z.strictObject({ type: z.literal("paired_paths"), mode: ConstraintMode.default("warn"), when: Globs, then: Globs }),
  z.strictObject({ type: z.literal("gate"), gate_id: z.string().regex(/^[\w.-]{1,60}$/, "a gate id has 1 to 60 letters, digits, _ . or -") }),
]);
export type ConstraintCheck = z.infer<typeof ConstraintCheck>;
export type ComputedCheck = Exclude<ConstraintCheck, { type: "gate" }>;

export const isComputed = (check: ConstraintCheck): check is ComputedCheck => check.type !== "gate";

export const CHECK_NEEDS_CONSTRAINT = "only a note of the kind constraint can have a check; remove the check first";

export const checkTexts = (check: ConstraintCheck): string[] => (check.type === "gate" ? [check.gate_id] : check.type === "protected_paths" ? check.paths : [...check.when, ...check.then]);

export function checkRule(check: ConstraintCheck): string {
  if (check.type === "gate") return `Explains the gate ${check.gate_id}`;
  if (check.type === "protected_paths") return `These paths must not change: ${check.paths.join(", ")}`;
  return `When ${check.when.join(", ")} changes, ${check.then.join(", ")} must change too`;
}

// A constraint as a run uses it, fixed when the first gate round after a change starts. No words of the node: they must
// not stay in the event store when the node is deleted.
export const FixedConstraint = z.object({
  node_id: z.string(),
  // Exactly one: the scope of the node.
  repo: RepoAlias.optional(),
  workspace: WorkspaceName.optional(),
  // The updated_at of the node: the version used.
  node_updated_at: Timestamp,
  check: ConstraintCheck,
});
export type FixedConstraint = z.infer<typeof FixedConstraint>;

// What a gate row says about the constraint it was computed from.
export const VerdictConstraint = z.object({
  node_id: z.string(),
  repo: RepoAlias.optional(),
  workspace: WorkspaceName.optional(),
  node_updated_at: Timestamp,
  type: z.enum(["protected_paths", "paired_paths"]),
  mode: ConstraintMode,
  // The changed files that made it fail, sorted, at most CONSTRAINT_LIMITS.paths. A constraint of a workspace names the
  // repo first. The text comes from the runner.
  paths: z.array(z.string()).default([]),
  paths_left_out: z.number().int().positive().optional(),
  // The check was not computed: the round has too many changed files for its patterns. The row failed.
  too_large: z.literal(true).optional(),
});
export type VerdictConstraint = z.infer<typeof VerdictConstraint>;

type ChangedFile = { path: string; status: string; old_path?: string | undefined };
// prepared undefined: the matcher cannot judge the path, or the path before a rename is missing.
export type ChangedPath = { path: string; prepared: PreparedPath | undefined };

// The paths of a change, prepared once for every check of a round. `folder`: what the patterns see before each path: ""
// for a constraint of the repo itself, `<alias>/` for one of the workspace. Both paths of a rename count.
export function changedPaths(files: readonly ChangedFile[], folder = ""): ChangedPath[] {
  const paths = new Map<string, boolean>();
  for (const file of files) {
    const add = (path: string, known: boolean): void => {
      const full = `${folder}${path}`;
      paths.set(full, (paths.get(full) ?? true) && known && unjudgedPathReason(path) === null);
    };
    add(file.path, file.status !== "renamed" || file.old_path !== undefined);
    if (file.old_path !== undefined) add(file.old_path, true);
  }
  return [...paths].map(([path, known]) => ({ path, prepared: known ? preparePath(path) : undefined }));
}

// What a check costs: patterns times paths, where a path counts once per 100 characters.
export const checkWork = (check: ComputedCheck, paths: readonly ChangedPath[]): number => checkTexts(check).length * paths.reduce((sum, { path }) => sum + Math.ceil(path.length / 100), 0);

/**
 * Whether a change breaks a check, and the paths that do. A deleted file is a changed file. A path that cannot be judged
 * counts against the change: as a match of `paths` and `when`, and as no match of `then`.
 */
export function judgeConstraint(check: ComputedCheck, paths: readonly ChangedPath[]): { failed: boolean; paths: string[] } {
  const matcher = (texts: readonly string[]): ((path: PreparedPath) => boolean) => {
    const globs = texts.map(prepareGlob);
    return (path) => globs.some((glob) => matchesPrepared(glob, path));
  };
  const broken = matcher(check.type === "protected_paths" ? check.paths : check.when);
  const hit = paths.filter(({ prepared }) => prepared === undefined || broken(prepared)).map(({ path }) => path);
  if (hit.length === 0) return { failed: false, paths: [] };
  if (check.type === "paired_paths") {
    const paired = matcher(check.then);
    if (paths.some(({ prepared }) => prepared !== undefined && paired(prepared))) return { failed: false, paths: [] };
  }
  return { failed: true, paths: hit.sort() };
}
