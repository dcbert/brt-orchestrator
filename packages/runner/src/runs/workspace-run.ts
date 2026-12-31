import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { REPO_ALIAS_PATTERN, WORKSPACE_NAME_PATTERN, type RepoGates } from "@brt/protocol";
import { sessionGateCommands } from "../gates/gates.ts";
import { MAX_CLAUDE_WALK, claudeState, keyBelow, snapshot } from "../workspace/guard.ts";
import type { WorkflowRepo } from "../workspace/workflow-env.ts";
import { filtersOff, git, removeTree } from "../workspace/workspace.ts";

// The folder of the run directory that holds the base copy.
export const BASE_DIR = "base";

// BRT_WORKSPACE_NAME, else the name of the workspace folder. null when the name is not a valid workspace name.
export function workspaceNameOf(workspaceRoot: string, configured: string | undefined): string | null {
  let name = configured;
  if (name === undefined || name === "") {
    try {
      name = basename(realpathSync(workspaceRoot));
    } catch {
      name = basename(workspaceRoot);
    }
  }
  return WORKSPACE_NAME_PATTERN.test(name) ? name : null;
}

/**
 * The entries of REPOS that a person picked for a workspace run, in the order of REPOS. A picked name only selects an
 * entry of REPOS; it never becomes a path. Refused: no name, a name twice, a name that is not an alias of REPOS.
 */
export function pickWorkspaceRepos(entries: readonly WorkflowRepo[], picked: readonly string[] | undefined): WorkflowRepo[] | { error: string } {
  if (picked === undefined) return [...entries];
  if (picked.length === 0) return { error: "the run picked no repo of the workspace" };
  const twice = picked.find((name, i) => picked.indexOf(name) !== i);
  if (twice !== undefined) return { error: `the run picked the repo "${twice}" twice` };
  const aliases = new Set(entries.map((entry) => entry.alias));
  const unknown = picked.filter((name) => !aliases.has(name));
  if (unknown.length > 0) {
    const names = unknown.map((name) => (REPO_ALIAS_PATTERN.test(name) ? `"${name}"` : JSON.stringify(name).slice(0, 120))).join(", ");
    return { error: `the run picked ${unknown.length === 1 ? "a repo that is" : "repos that are"} not in REPOS of workflow.env: ${names}` };
  }
  const want = new Set(picked);
  return entries.filter((entry) => want.has(entry.alias));
}

// Claude Code makes this folder in the folder a session starts in (measured with 2.1.346), in a workspace run ws/
// itself. Nothing can run from an empty folder, so it is no change; with anything in it, it counts.
const SESSION_FOLDER = ".claude/.cc-writes";

const emptyFolder = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
};

/**
 * The root of ws/ and the folders between it and the clones: one hash per entry that is not a clone (kit files and
 * anything else), "dir" for a folder on the way to a clone, "clone" for a clone folder. A clone's content is not
 * part of it. Any change from the state at the preparation means a command wrote there.
 */
export function rootState(ws: string, rels: readonly string[]): Record<string, string> {
  const state: Record<string, string> = {};
  const realFolder = (path: string) => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    return info !== undefined && info.isDirectory() && !info.isSymbolicLink();
  };
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(join(ws, dir)).sort();
    } catch {
      state[dir === "" ? "." : dir] = "unreadable";
      return;
    }
    for (const name of names) {
      const child = dir === "" ? name : `${dir}/${name}`;
      if (rels.includes(child)) state[child] = realFolder(join(ws, child)) ? "clone" : "not a folder";
      else if (rels.some((rel) => rel.startsWith(`${child}/`))) {
        const folder = realFolder(join(ws, child));
        state[child] = folder ? "dir" : "not a folder";
        if (folder && depth < 32) walk(child, depth + 1);
      } else if (child === ".claude" && realFolder(join(ws, child))) {
        // An empty .claude counts as a missing one, and so does one that holds only the folder of the session.
        const left = emptyFolder(join(ws, SESSION_FOLDER)) ? SESSION_FOLDER : undefined;
        if (!emptyFolder(join(ws, child)) && !(left !== undefined && readdirSync(join(ws, child)).length === 1)) Object.assign(state, snapshot(ws, [child], left));
      } else Object.assign(state, snapshot(ws, [child]));
    }
  };
  walk("", 0);
  return state;
}

/**
 * The .claude entries of every clone, keyed by the path from ws/. A session starts in ws/, so for Claude Code the
 * top-level .claude of a clone is nested too and is kept here; .mcp.json is in the settings guard of the clone.
 * Each clone is walked with its own limit, so many clones together do not stop the walk. The root of ws/ is
 * covered by rootState.
 */
export function clonesClaudeState(clones: readonly { rel: string; path: string }[], limit = MAX_CLAUDE_WALK): Record<string, string> {
  return Object.fromEntries(
    clones.flatMap((clone) =>
      Object.entries(claudeState(clone.path, limit))
        .filter(([rel]) => rel !== ".mcp.json")
        .map(([rel, hash]) => [keyBelow(clone.rel, rel), hash]),
    ),
  );
}

/**
 * The commands a session of a workspace run may run with Bash: for every repo with an entry in gates.json, its setup
 * commands and its gates that have no cwd, each as `(cd <clone> && <command>)` with the real path of the clone, so the
 * folder the shell is in does not matter and does not change. Exact strings; nothing is parsed.
 */
export function workspaceSessionCommands(repos: readonly { path: string; gates: RepoGates | null }[]): string[] {
  return repos.flatMap((repo) => {
    if (repo.gates === null) return [];
    const setup = repo.gates.setup.filter((step) => step.cwd === undefined).map((step) => step.cmd.trim());
    return [...new Set([...setup, ...sessionGateCommands(repo.gates)])].map((cmd) => `(cd ${shellWord(repo.path)} && ${cmd})`);
  });
}

const shellWord = (text: string): string => (/^[A-Za-z0-9_./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/**
 * Makes the base copy new: every clone as a local clone of itself, checked out at its base commit with no branch, at
 * the same path below base/ as below ws/. A baseline command then finds a sibling repo at its base commit too.
 * Returns the real path of base/.
 */
export async function makeBaseCopy(runDir: string, clones: readonly { rel: string; path: string; base_sha: string }[]): Promise<string> {
  const base = join(runDir, BASE_DIR);
  removeBaseCopy(runDir);
  mkdirSync(base);
  for (const clone of clones) {
    const target = join(base, ...clone.rel.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    await git(["clone", "--quiet", "--local", "--no-checkout", clone.path, target], { cwd: base });
    await git(["checkout", "--quiet", "--detach", clone.base_sha], { cwd: target, config: await filtersOff(target) });
  }
  return realpathSync(base);
}

const LEFT_PREFIX = `${BASE_DIR}.left-`;

// Removes the base copies that earlier rounds moved aside. The names of the ones still left.
export function removeLeftBaseCopies(runDir: string): string[] {
  const left: string[] = [];
  for (const name of readdirSync(runDir).filter((entry) => entry.startsWith(LEFT_PREFIX))) {
    try {
      removeTree(join(runDir, name));
    } catch {
      left.push(name);
    }
  }
  return left;
}

// false when base/ could not be removed completely. Then what is left is moved aside, so a new base copy can be made.
export function removeBaseCopy(runDir: string): boolean {
  const base = join(runDir, BASE_DIR);
  try {
    removeTree(base);
    return true;
  } catch {
    try {
      renameSync(base, join(runDir, `${LEFT_PREFIX}${Date.now()}-${process.pid}`));
    } catch {
      // mkdirSync of the next base copy then fails with a clear error.
    }
    return false;
  }
}
