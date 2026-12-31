import { brtCommand } from "./install.ts";
import { GATE_TEMPLATES } from "./gate-templates.ts";

// The rules and the texts of `new-repo`, for the command on the worker and for the page that explains it: a value one
// of them takes is never refused by the other, and both show the same commands.

// The rule of the workspace kit for an alias in REPOS, which is narrower than RepoAlias. The alias is also the folder.
const ALIAS = /^[a-z0-9][a-z0-9-]{0,99}$/;

// Why `alias` cannot be the alias and the folder of a new repo, or null.
export const newRepoAliasProblem = (alias: string): string | null =>
  ALIAS.test(alias) ? null : "an alias has 1 to 100 small letters (a to z), digits or -, and starts with a letter or a digit";

const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

// Why `project` cannot be the project on the forge, or null. Forge "github": exactly owner/name.
export function newRepoProjectProblem(project: string, forge?: string): string | null {
  const parts = project.split("/");
  if (parts.length < 2 || parts.length > 10 || project.length > 300 || !parts.every((part) => SEGMENT.test(part))) {
    return `a project is ${forge === "github" ? "owner/name" : "owner/name (on GitLab also group/subgroup/name)"}, with letters, digits, _ . or - in each part`;
  }
  if (project.startsWith("-")) return "a project does not start with -";
  if (project.includes("..") || parts.includes(".")) return 'a project has no ".." and no part that is only "."';
  if (parts.some((part) => /\.git$/i.test(part))) return 'no part of a project ends with ".git"';
  if (forge === "github" && parts.length !== 2) return "a project on GitHub is owner/name, with one /";
  return null;
}

// One word of a POSIX shell command, whatever the value holds.
export const shellWord = (value: string): string => (/^[\w.:/@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`);

export interface NewRepo {
  alias: string;
  project: string;
}

const isGood = ({ alias, project }: NewRepo, forge?: string): boolean => newRepoAliasProblem(alias) === null && newRepoProjectProblem(project, forge) === null;

// null for a value that is refused, so it never gets into a command that a person copies. The same for the texts below.
// forge: the one of the worker, when it is known; its command refuses a project that this forge cannot have.
export const newRepoCommand = (repo: NewRepo, template: string, forge?: NewRepoForge, compose = false): string | null =>
  isGood(repo, forge) && GATE_TEMPLATES.some((item) => item.name === template) ? brtCommand("runner", `new-repo ${repo.alias} --project ${repo.project} --template ${template}`, compose) : null;

// The entry for REPOS of agent-docs/workflow.env.
export const newRepoReposLine = (repo: NewRepo): string | null => (isGood(repo) ? `"${repo.alias}|${repo.alias}|${repo.project}"` : null);

// The Docker install has no editor. The setup step adds the line itself, but it knows GitHub only and takes the alias
// from the name of the project; else the line is added in a shell of the worker.
export function newRepoComposeAdd(repo: NewRepo, forge: NewRepoForge): { where: "host" | "worker"; command: string } | null {
  const line = newRepoReposLine(repo);
  if (line === null || newRepoProjectProblem(repo.project, forge) !== null) return null;
  const named = (repo.project.split("/").at(-1) ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "");
  return forge === "github" && named === repo.alias
    ? { where: "host", command: brtCommand("runner", `setup ${repo.project}`, true) }
    : { where: "worker", command: `sed -i '/^REPOS=($/a ${line}' /var/lib/brt/workspace/agent-docs/workflow.env` };
}

export const NEW_REPO_FORGES = ["github", "gitlab"] as const;
export type NewRepoForge = (typeof NEW_REPO_FORGES)[number];
export const isNewRepoForge = (forge: string | undefined): forge is NewRepoForge => NEW_REPO_FORGES.some((name) => name === forge);

const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;
export const isForgeHost = (host: string): boolean => host.length <= 255 && HOST.test(host);

/**
 * The command with which a person makes the private remote repo and pushes the first commit, with their own login.
 * host: FORGE_HOST of workflow.env. folder: the new repo; without it the command is for a shell in that folder.
 */
export function newRepoPushCommand(repo: NewRepo, forge: NewRepoForge, host?: string, folder?: string): string | null {
  if (!isGood(repo, forge) || (host !== undefined && !isForgeHost(host))) return null;
  const steps =
    forge === "github"
      ? [`${host === undefined ? "" : `GH_HOST=${host} `}gh repo create ${repo.project} --private --source=. --remote=origin --push`]
      : [
          `${host === undefined ? "" : `GITLAB_HOST=${host} `}glab repo create ${repo.project} --private --skipGitInit`,
          `git remote add origin https://${host ?? "gitlab.com"}/${repo.project}.git`,
          "git push --set-upstream origin HEAD",
        ];
  return [...(folder === undefined ? [] : [`cd ${shellWord(folder)}`]), ...steps, "git remote set-head origin --auto"].join(" && ");
}

// For the user service of deploy/install-runner.sh.
export const RESTART_RUNNER_COMMAND = "systemctl --user restart brt-runner";
