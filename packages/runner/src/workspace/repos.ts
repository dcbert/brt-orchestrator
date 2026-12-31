import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type RepoMap = Map<string, string>;

// BRT_REPOS="alias=/abs/path,alias2=/abs/path2"
export function parseRepoList(value: string): RepoMap {
  const repos: RepoMap = new Map();
  for (const item of value.split(",")) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const at = trimmed.indexOf("=");
    if (at <= 0) throw new Error(`BRT_REPOS entry "${trimmed}" is not alias=/abs/path`);
    const path = trimmed.slice(at + 1).trim();
    if (!isAbsolute(path)) throw new Error(`BRT_REPOS path for "${trimmed.slice(0, at)}" is not absolute`);
    repos.set(trimmed.slice(0, at).trim(), path);
  }
  return repos;
}

export function findWorkspaceRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "agent-docs", "workflow.env"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The kit's own parser reads workflow.env (it refuses anything that could run code); we never source it.
const LIST_REPOS = `
set -euo pipefail
source "$1/agent-docs/lib/lib.sh"
wf_load "$1/agent-docs"
printf '%s\\n' "\${WORKSPACE_ROOT:-$1}"
wf_repos
`;

function listRepos(workspaceRoot: string): { root: string; lines: string[] } {
  const out = execFileSync("bash", ["-c", LIST_REPOS, "brt-repos", workspaceRoot], { encoding: "utf8", timeout: 10_000 });
  const [root = workspaceRoot, ...lines] = out.split("\n");
  return { root, lines };
}

// WORKSPACE_ROOT of workflow.env: the folder that the paths of REPOS start from.
export const readReposFolder = (workspaceRoot: string): string => listRepos(workspaceRoot).root;

export function readWorkspaceRepos(workspaceRoot: string): RepoMap {
  const { root, lines } = listRepos(workspaceRoot);
  const repos: RepoMap = new Map();
  for (const line of lines) {
    const [path, alias] = line.split("\t");
    if (!path || !alias) continue;
    repos.set(alias, isAbsolute(path) ? path : join(root, path));
  }
  return repos;
}

export function resolveRepos(env: NodeJS.ProcessEnv, cwd: string): RepoMap {
  if (env.BRT_REPOS) return parseRepoList(env.BRT_REPOS);
  const root = env.BRT_WORKSPACE_ROOT ?? findWorkspaceRoot(cwd);
  if (!root) return new Map();
  return readWorkspaceRepos(root);
}
