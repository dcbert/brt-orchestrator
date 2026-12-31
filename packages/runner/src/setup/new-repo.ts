import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
  GATE_TEMPLATES,
  RESTART_RUNNER_COMMAND,
  isForgeHost,
  isNewRepoForge,
  newRepoAliasProblem,
  newRepoProjectProblem,
  newRepoPushCommand,
  newRepoReposLine,
  type NewRepoForge,
  inCompose,
  newRepoComposeAdd,
  COMPOSE_WORKER_SHELL_COMMAND,
  RESTART_COMPOSE_WORKER_COMMAND,
} from "@brt/protocol";
import { initGates, planGates } from "./gate-templates.ts";
import { gatesInitCommand, runnerCommand } from "./preflight.ts";
import { readReposFolder, type RepoMap } from "../workspace/repos.ts";
import { readWorkflowEnv, type WorkflowInfo } from "../workspace/workflow-env.ts";

const STARTERS = join(import.meta.dirname, "starters");
const JAVA_FILES = ["src/main/java/sample/Add.java", "src/test/java/sample/AddTest.java"];
// By name, so a file that a tool left in a starter folder (a cache, a build) never gets into a new repo.
export const STARTER_FILES: Readonly<Record<string, readonly string[]>> = {
  "node-npm": [".gitignore", "index.js", "index.test.js", "package-lock.json", "package.json"],
  "python-pytest": [".gitignore", "pyproject.toml", "sample/__init__.py", "tests/test_sample.py"],
  go: ["go.mod", "sample.go", "sample_test.go"],
  rust: [".gitignore", "Cargo.lock", "Cargo.toml", "src/lib.rs"],
  "java-maven": [".gitignore", "pom.xml", ...JAVA_FILES],
  "java-gradle": [".gitignore", "build.gradle", "settings.gradle", ...JAVA_FILES],
};
const WRAPPER_FILES = ["gradlew", "gradlew.bat", "gradle/wrapper/gradle-wrapper.jar", "gradle/wrapper/gradle-wrapper.properties"];
const GRADLE_STARTER = "java-gradle";

export interface NewRepoOptions {
  alias: string;
  project: string;
  template: string;
  // The folder with agent-docs/.
  workspace_root: string | null;
  // The repos this worker knows, from BRT_REPOS or REPOS.
  repos: RepoMap;
  // The worker takes its repos from BRT_REPOS, not from REPOS.
  repos_from_env: boolean;
  env: NodeJS.ProcessEnv;
}

export type NewRepoResult =
  // Refused: nothing was written.
  | { refused: string }
  // Stopped half way: `left` is what is there now.
  | { stopped: string; left: string }
  | { path: string; text: string };

// The files of a starter by their path in the repo.
export function readStarter(template: string): Map<string, Buffer> {
  const files = STARTER_FILES[template];
  if (files === undefined) throw new Error(`no starter for the template ${template}`);
  return new Map(files.map((path) => [path, readFileSync(join(STARTERS, template, path))]));
}

// The variables that point git at another repository. All others stay: the first commit is a commit of the person, with
// their own configuration and hooks.
const LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE"];
const personsEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !LOCATION_VARIABLES.includes(name)));

const onPath = (tool: string, env: NodeJS.ProcessEnv): boolean =>
  (env.PATH ?? "").split(delimiter).some((dir) => {
    try {
      accessSync(join(dir, tool), constants.X_OK);
      return statSync(join(dir, tool)).isFile();
    } catch {
      return false;
    }
  });

const writable = (dir: string): boolean => {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

// Also for a path that does not exist: then its folder is resolved.
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const dir = dirname(path);
    return dir === path ? path : join(realPath(dir), basename(path));
  }
}

function outerRepo(folder: string): string | null {
  for (let dir = realpathSync(folder); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

function capture(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const done = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (done.error) throw new Error(`${command} could not be started: ${done.error.message}`);
  if (done.status !== 0) throw new Error(`${command} ${args[0]}: ${done.stderr.trim() || `ended with ${done.status ?? done.signal}`}`);
  return done.stdout;
}

// With the terminal of the person: a hook or a signing key can ask something, and says itself why it refuses.
function run(step: string, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const done = spawnSync(command, args, { cwd, env, stdio: ["inherit", 2, 2] });
  if (done.error) throw new Error(`${command} could not be started: ${done.error.message}`);
  if (done.status !== 0) throw new Error(`"${step}" ended with ${done.status ?? done.signal}; its own message is above`);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// The installed Gradle writes the wrapper, because its jar is binary and brt ships none.
export function writeGradleWrapper(repo: string, env: NodeJS.ProcessEnv): string[] {
  run("gradle wrapper", "gradle", ["--no-daemon", "--quiet", "wrapper"], repo, env);
  const missing = WRAPPER_FILES.filter((path) => !existsSync(join(repo, path)));
  if (missing.length > 0) throw new Error(`gradle wrapper did not write ${missing.join(", ")}`);
  return WRAPPER_FILES;
}

interface Plan {
  path: string;
  workspace_root: string;
  info: WorkflowInfo;
  forge: NewRepoForge;
  files: Map<string, Buffer>;
  env: NodeJS.ProcessEnv;
}

function plan(options: NewRepoOptions): Plan | { refused: string } {
  const { alias, project, template } = options;
  const env = personsEnv(options.env);
  const badAlias = newRepoAliasProblem(alias);
  if (badAlias !== null) return { refused: `${JSON.stringify(alias)} cannot be the alias: ${badAlias}` };
  if (!GATE_TEMPLATES.some((item) => item.name === template)) return { refused: `unknown template ${JSON.stringify(template)}; the templates are ${GATE_TEMPLATES.map((item) => item.name).join(", ")}` };
  if (options.workspace_root === null) return { refused: "no workspace root (BRT_WORKSPACE_ROOT): the new repo and its gates go there" };
  const root = resolve(options.workspace_root);
  const info = readWorkflowEnv(root);
  const forge = info.forge ?? "github";
  if (!isNewRepoForge(forge)) return { refused: `FORGE ${JSON.stringify(forge)} of workflow.env is not supported (github, gitlab)` };
  if (info.forge_host !== undefined && !isForgeHost(info.forge_host)) return { refused: `FORGE_HOST ${JSON.stringify(info.forge_host)} of workflow.env is not a host name (host or host:port)` };
  const badProject = newRepoProjectProblem(project, forge);
  if (badProject !== null) return { refused: `${JSON.stringify(project)} cannot be the project: ${badProject}` };

  const folder = existsSync(join(root, "agent-docs", "lib", "lib.sh")) ? resolve(readReposFolder(root)) : root;
  const path = join(folder, alias);
  // A format character can turn the direction of the text, so a printed command would look like another one.
  const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  if (hidden.test(path) || hidden.test(root)) return { refused: "the path of the workspace folder has a control character or an invisible format character" };
  if (options.repos_from_env && path.includes(",")) return { refused: `BRT_REPOS cannot hold the path ${path}: it has a comma` };
  const known = [...options.repos.keys(), ...info.repos.map((repo) => repo.alias)].find((name) => name.toLowerCase() === alias);
  if (known !== undefined) return { refused: `this worker knows a repo "${known}" already` };
  const target = realPath(path);
  const there = [...options.repos, ...info.repos.map((repo) => [repo.alias, join(folder, repo.path)] as const)].find(([, known]) => realPath(resolve(known)) === target);
  if (there !== undefined) return { refused: `${path} is the path of the repo "${there[0]}" that this worker knows already` };
  const taken = info.repos.find((repo) => repo.project.toLowerCase() === project.toLowerCase());
  if (taken !== undefined) return { refused: `the project ${taken.project} is the repo "${taken.alias}" of workflow.env already` };
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return { refused: `${path} exists already` };
  if (!writable(folder)) return { refused: `${folder} is not a folder that you can write to` };
  const outer = outerRepo(folder);
  if (outer !== null) return { refused: `the workspace folder is inside the git repo ${outer}: a new repo there would be a repo in a repo` };
  if (!writable(join(root, "agent-docs"))) return { refused: `${join(root, "agent-docs")} is not a folder that you can write to` };
  const gates = planGates(root, alias, template);
  if ("error" in gates) return { refused: gates.error };

  try {
    capture("git", ["check-ref-format", "--branch", info.default_branch], folder, env);
  } catch {
    return { refused: `DEFAULT_BRANCH ${JSON.stringify(info.default_branch)} of workflow.env is not a branch name, or git is missing` };
  }
  try {
    for (const name of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) capture("git", ["-c", "user.useConfigOnly=true", "var", name], folder, env);
  } catch (err) {
    return { refused: `git has no identity for the first commit (set user.name and user.email in your git config): ${messageOf(err)}` };
  }
  if (template === GRADLE_STARTER && !onPath("gradle", env)) return { refused: `the starter ${GRADLE_STARTER} needs gradle on the PATH of this worker: it writes the Gradle wrapper` };
  return { path, workspace_root: root, info, forge, files: readStarter(template), env };
}

function stepsText(options: NewRepoOptions, { path, workspace_root, info, forge }: Plan, gatesPath: string): string {
  const repo = { alias: options.alias, project: options.project };
  const compose = inCompose(options.env);
  const add = compose ? newRepoComposeAdd(repo, forge) : null;
  const steps: [string, string][] = [
    ...(compose ? [["Open a shell in the worker for the next step:", COMPOSE_WORKER_SHELL_COMMAND] as [string, string]] : []),
    [`Make the private remote repo and push the first commit, with your own ${forge === "github" ? "gh" : "glab"} login:`, newRepoPushCommand(repo, forge, info.forge_host, path) ?? ""],
    add === null
      ? [`Add this line to REPOS in ${join(workspace_root, "agent-docs", "workflow.env")}:`, newRepoReposLine(repo) ?? ""]
      : [add.where === "host" ? "Leave the shell with exit. On the host, add the repo to the worker:" : "In the same shell, add the repo to REPOS of workflow.env:", add.command],
    ...(options.repos_from_env ? [[`This worker takes its repos from BRT_REPOS, so add this entry there too, after a comma:`, `${options.alias}=${path}`] as [string, string]] : []),
    compose ? ["On the host, start the worker again:", RESTART_COMPOSE_WORKER_COMMAND] : ["Start the runner again. For the user service:", RESTART_RUNNER_COMMAND],
    ["Check the repo and its gates:", runnerCommand("doctor", options.alias) ?? ""],
  ];
  return [
    `made ${path} from the starter ${options.template}: one commit on ${info.default_branch}, nothing pushed`,
    `added the gates of ${options.alias} to ${gatesPath}`,
    "",
    "These steps are left for you:",
    ...steps.flatMap(([title, command], i) => ["", `${i + 1}. ${title}`, `   ${command}`]),
    "",
    "Then write the first issue in the project and start a ticket run.",
    "",
  ].join("\n");
}

/**
 * Makes a local repo from a starter, with one commit and its entry in gates.json. Everything that can be refused is
 * checked before the first write. It makes no remote, pushes nothing and calls no forge. It never deletes: after a stop
 * half way the person decides about what is there.
 */
export function newRepo(options: NewRepoOptions): NewRepoResult {
  let planned: Plan | { refused: string };
  try {
    planned = plan(options);
  } catch (err) {
    return { refused: messageOf(err) };
  }
  if ("refused" in planned) return planned;
  const { path, info, files, env } = planned;
  try {
    mkdirSync(path);
  } catch (err) {
    return { refused: `${path} could not be made: ${messageOf(err)}` };
  }
  const again = `Nothing was deleted. Correct the cause, remove that folder yourself, then run the command again`;
  let left = `the folder ${path} without a commit, and no gates entry. ${again}`;
  try {
    for (const [file, content] of files) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      writeFileSync(join(path, file), content, { flag: "wx" });
    }
    const wrapper = options.template === GRADLE_STARTER ? writeGradleWrapper(path, env) : [];
    run("git init", "git", ["init", "--quiet", `--initial-branch=${info.default_branch}`], path, env);
    // Without the global ignore file of the person: a rule such as *.jar or *.lock would stop the add.
    run("git add", "git", ["-c", "core.excludesFile=/dev/null", "add", "--", ...files.keys(), ...wrapper], path, env);
    run("git commit", "git", ["commit", "--quiet", "-m", `feat: start from the ${options.template} starter`], path, env);
    left = `the repo ${path} with its commit, and no gates entry. ${again}`;
    const commits = capture("git", ["rev-list", "--count", "HEAD"], path, env).trim();
    const changes = capture("git", ["status", "--porcelain", "--untracked-files=all"], path, env).trim();
    if (commits !== "1" || changes !== "") throw new Error(`the repo has ${commits} commits and ${changes === "" ? "no" : "these"} changes after the first commit; a hook or a setting of your git did that${changes === "" ? "" : `:\n${changes}`}`);
    const gates = initGates(planned.workspace_root, options.alias, options.template);
    if ("error" in gates) {
      left = `the repo ${path} with its commit, and no gates entry. Nothing was deleted. Correct the cause and add the line ${newRepoReposLine(options)} to REPOS, then run: ${gatesInitCommand(options.alias)} ${options.template}`;
      throw new Error(gates.error);
    }
    return { path, text: stepsText(options, planned, gates.path) };
  } catch (err) {
    return { stopped: messageOf(err), left };
  }
}
