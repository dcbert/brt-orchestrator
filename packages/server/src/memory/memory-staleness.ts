import type { DiffFile, MemoryAnchor, MemoryNeedsReview, MemoryScope, Run } from "@brt/protocol";
import { deliveredTrees, memoryRunRepos, type EventOf, type Facts } from "../runs/facts.ts";

// The marks of memory nodes after a delivered run, from the stored file list of the delivered tree only.

export type ChangedFile = Pick<DiffFile, "path" | "status" | "old_path">;
export type ScopeChange = { scope: MemoryScope; files: ChangedFile[] };

// The runner can send a list for another tree at any time, also after the decision: only the tree says what was delivered.
const diffOf = (facts: Facts, tree: string, repo?: string): EventOf<"diff.captured"> | undefined =>
  [...facts.rounds.values()].flatMap((round) => (repo === undefined ? (round.diff ?? []) : round.diffs)).findLast((d) => d.repo === repo && d.tree === tree);

// What a delivered run changed, per memory scope. A run on one repo: that repo. A workspace run: each delivered repo
// whose memory the run may read, with its own paths, and the workspace with paths that start with the alias of the repo,
// like its anchors. A delivered tree without a stored list says nothing.
export function deliveredChanges(run: Pick<Run, "repo" | "workspace" | "picked_repos">, facts: Facts): ScopeChange[] {
  if (run.workspace === undefined) {
    const diff = facts.delivered_tree === undefined ? undefined : diffOf(facts, facts.delivered_tree);
    return diff === undefined ? [] : [{ scope: { repo: run.repo }, files: diff.files }];
  }
  const repos = deliveredTrees(facts).flatMap(({ repo, tree }) => {
    const diff = diffOf(facts, tree, repo);
    return diff === undefined ? [] : [{ repo, files: diff.files }];
  });
  if (repos.length === 0) return [];
  const inWorkspace = repos.flatMap(({ repo, files }) =>
    files.map((f): ChangedFile => ({ path: `${repo}/${f.path}`, status: f.status, ...(f.old_path === undefined ? {} : { old_path: `${repo}/${f.old_path}` }) })),
  );
  // The runner names the repos of a capture, so a name alone gives no reach into the notes of a repo.
  const own = memoryRunRepos(run, facts);
  return [...repos.filter(({ repo }) => own.includes(repo)).map(({ repo, files }) => ({ scope: { repo }, files })), { scope: { workspace: run.workspace }, files: inWorkspace }];
}

export type Touch = { gone?: MemoryNeedsReview["cause"] };

// Empty and "." segments say nothing: src//a and ./src/a name src/a, and "./" names the whole repo.
const plainPath = (path: string): string =>
  path
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");

// A test for the anchors of a node. undefined: no changed file is under one of them. gone: an anchor names a file that
// the change took away. An anchor on a folder never says so: other files may still be there.
export function touchTest(files: readonly ChangedFile[]): (anchors: readonly MemoryAnchor[]) => Touch | undefined {
  const paths = new Set<string>();
  const folders = new Set<string>();
  const gone = new Map<string, MemoryNeedsReview["cause"]>();
  const add = (path: string): void => {
    paths.add(path);
    folders.add("");
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
  };
  for (const file of files) {
    add(file.path);
    if (file.status === "deleted") gone.set(file.path, "deleted");
    if (file.status === "renamed" && file.old_path !== undefined && file.old_path !== file.path) {
      add(file.old_path);
      gone.set(file.old_path, "renamed");
    }
  }
  for (const file of files) if (file.status !== "deleted") gone.delete(file.path);
  return (anchors) => {
    let touch: Touch | undefined;
    for (const anchor of anchors) {
      const path = plainPath(anchor.path);
      const file = !anchor.path.endsWith("/") && paths.has(path);
      if (!file && !folders.has(path)) continue;
      touch ??= {};
      const cause = file ? gone.get(path) : undefined;
      if (cause !== undefined) touch.gone ??= cause;
    }
    return touch;
  };
}
