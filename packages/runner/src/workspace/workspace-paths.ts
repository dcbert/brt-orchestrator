import { existsSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { REPO_ALIAS_PATTERN } from "@brt/protocol";
import { gitIgnores } from "../session/policy.ts";
import type { RepoMap } from "./repos.ts";
import type { WorkflowRepo } from "./workflow-env.ts";
import { checkPathSegment, checkRelPath, isInside, type WorkspaceRepoSpec } from "./workspace.ts";

// Names the runner writes at the root of ws/. A repo folder there cannot have one of them.
const KIT_ROOT_NAMES = ["agents.md", "claude.md", "claude.local.md"];

export interface PlannedRepo extends WorkspaceRepoSpec {
  // The project on the forge, from REPOS of workflow.env.
  project: string;
}

/**
 * The repos of a workspace run, from the runner's own workflow.env and repo list, never from a command. Every alias
 * and every segment of every path is checked before any folder is made. Refused: two repos with the same alias,
 * path, source or project; an alias equal to the path of another repo; a repo inside another repo; a repo folder
 * with the name of a kit document.
 */
export function planWorkspaceRepos(
  entries: readonly WorkflowRepo[],
  workspaceRoot: string,
  repos: RepoMap,
  forge: { project_pattern: RegExp; project_hint: string },
): PlannedRepo[] | { error: string } {
  if (entries.length === 0) return { error: "REPOS of workflow.env is empty" };
  let root: string;
  try {
    root = realpathSync(workspaceRoot);
  } catch {
    return { error: `the workspace root ${workspaceRoot} does not exist` };
  }
  const planned: (PlannedRepo & { real: string })[] = [];
  for (const entry of entries) {
    const alias = entry.alias;
    const badAlias = REPO_ALIAS_PATTERN.test(alias) ? checkPathSegment("repo alias", alias) : `repo alias "${alias}" is not letters, digits, _ . or -`;
    if (badAlias) return { error: badAlias };
    if (!forge.project_pattern.test(entry.project)) return { error: `forge project "${entry.project}" of repo "${alias}" is not ${forge.project_hint}` };
    const source = repos.get(alias);
    if (source === undefined) return { error: `repo "${alias}" of workflow.env is not a repo of this runner` };
    if (!existsSync(source)) return { error: `repo "${alias}": path ${source} does not exist` };
    const real = realpathSync(source);
    const rel = isInside(root, real) ? relative(root, real).split(sep).join("/") : alias;
    const badRel = checkRelPath(rel);
    if (badRel) return { error: `repo "${alias}": ${badRel}` };
    if (KIT_ROOT_NAMES.includes((rel.split("/")[0] ?? "").toLowerCase())) return { error: `repo "${alias}": its folder ${rel} has the name of a kit document` };
    planned.push({ alias, source: real, rel, project: entry.project, real });
  }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  for (const [i, a] of planned.entries()) {
    for (const b of planned.slice(i + 1)) {
      const pair = `repos "${a.alias}" and "${b.alias}"`;
      if (a.alias === b.alias) return { error: `two repos have the alias "${a.alias}"` };
      if (same(a.rel, b.rel) || a.real === b.real) return { error: `${pair} have the same path ${a.rel}` };
      if (same(a.project, b.project)) return { error: `${pair} have the same project ${a.project}` };
      if (isInside(a.real, b.real) || isInside(b.real, a.real) || b.rel.toLowerCase().startsWith(`${a.rel.toLowerCase()}/`) || a.rel.toLowerCase().startsWith(`${b.rel.toLowerCase()}/`)) {
        return { error: `${pair}: one is inside the other` };
      }
    }
    const other = planned.find((b) => b !== a && same(b.rel, a.alias));
    if (other) return { error: `the alias "${a.alias}" is the path of repo "${other.alias}"` };
  }
  return planned.map(({ alias, source, rel, project }) => ({ alias, source, rel, project }));
}

// gitIgnores for a workspace run: the path is relative to ws/ and is checked in the clone that holds it.
export function gitIgnoresIn(root: string, clones: readonly string[]): (relativePath: string) => boolean | "error" {
  const checks = new Map(clones.map((clone) => [clone, gitIgnores(clone)]));
  return (relativePath) => {
    const path = join(root, relativePath);
    const clone = clones.find((dir) => isInside(dir, path));
    const check = clone === undefined ? undefined : checks.get(clone);
    return clone === undefined || check === undefined ? "error" : check(relative(clone, path));
  };
}

// The folders between the root of ws/ and the clones (apps for apps/web), relative to the root.
export function foldersBetween(rels: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const rel of rels) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }
  return [...folders].filter((folder) => !rels.includes(folder)).sort();
}
