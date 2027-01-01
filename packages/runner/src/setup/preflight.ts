import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { brtCommand, claudeLoginFix, ghLoginCommand, inCompose, CHECKS_ACCESS_HELP, CHECKS_PREFLIGHT_ID, CONTENT_PREFLIGHT_ID, MAX_PREFLIGHT_CHECKS, MAX_PREFLIGHT_MESSAGE, RepoAlias, gatesAliasProblem, splitTicketKey, type Preflight, type PreflightCheck, isLocalProject, AGENT_TITLES, AgentName, type MachineAgent } from "@brt/protocol";
import { DEFAULT_FORGE, DEFAULT_TRACKER, createForge, createTracker, trackerRefusal, type AdapterTools, type ForgeOptions, type TicketRef, type Tracker } from "../forge/adapters.ts";
import { bundledClaudeBinary, bundledClaudeCodeVersion, claudeLogin } from "./claude-check.ts";
import { gitIdentityProblem } from "../delivery/deliver.ts";
import { readGatesFile } from "../gates/gates.ts";
import { GITHUB_HOST, ghLoginStored } from "../forge/forge.ts";
import { terminalText } from "./terminal-text.ts";
import { TwgError } from "../forge/jira.ts";
import { hostOfRemote } from "../forge/gitlab.ts";
import type { RepoMap } from "../workspace/repos.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { readWorkflowEnv, type WorkflowInfo } from "../workspace/workflow-env.ts";
import { planWorkspaceRepos } from "../workspace/workspace-paths.ts";
import { missingContent, missingContentTexts, plainPath } from "../workspace/repo-content.ts";
import { git, hideUrlLogins, originLoginOf, pickDefaultBranch, sourceBase, splitRemoteUrl } from "../workspace/workspace.ts";

export const PREFLIGHT_TIMEOUT_MS = 15_000;
export const PREFLIGHT_CONCURRENCY = 4;

export interface PreflightOptions {
  repos: RepoMap;
  // The folder with agent-docs/workflow.env.
  workspace_root: string | null;
  // A folder outside every checkout: the git identity is read there, so no repo config of a checkout counts.
  state_dir: string;
  tools: AdapterTools;
  // Default: the tracker that workflow.env names. Tests pass a fake.
  tracker_for?: (name: string | undefined, options: ForgeOptions) => Tracker | { error: string };
  // BRT_PREFLIGHT_TICKET: a ticket the tracker can read (PROJ-123, or an issue number of the first repo of REPOS).
  ticket?: string;
  // BRT_TRACKER.
  tracker?: string;
  // For each network call.
  timeout_ms?: number;
  concurrency?: number;
  // Default: remoteChecks. Tests pass a stub.
  remote_check?: typeof remoteChecks;
  // Default: claudeCheck with the SDK's own binary. Tests pass a stub.
  claude_check?: (timeoutMs: number) => Promise<LocalCheck>;
  // The coding agents of the worker besides Claude. Absent: none is looked for.
  agents_check?: () => Promise<readonly MachineAgent[]>;
  // Default: gitVersionCheck with the git of PATH. Tests pass a fake git.
  git_version_check?: (stateDir: string, timeoutMs: number) => Promise<LocalCheck>;
  // The runner's sandbox, to check the sandbox settings of each repo in gates.json as a run does.
  sandbox?: ResolvedSandbox | null;
}

// `message` goes to the server and the Fleet page: short, without a login, an account or a local path. `detail` is the
// full text, for the runner's log and the doctor only.
export type LocalCheck = PreflightCheck & { detail?: string };
export interface LocalPreflight extends Omit<Preflight, "checks"> {
  checks: LocalCheck[];
}

const doctorHint = (): string => `run \`${inCompose(process.env) ? brtCommand("runner", "doctor", true) : "brt-runner doctor"}\` on the worker for the details`;

// The host of the origin URL of a checkout, without its login; null when it has no origin or a local one.
export const originHost = (cwd: string): Promise<string | null> =>
  git(["config", "--get", "remote.origin.url"], { cwd }).then(
    (url) => hostOfRemote(url.trim()),
    () => null,
  );

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function check(id: string, status: PreflightCheck["status"], message: string, repo?: string, detail?: string): LocalCheck {
  let text = hideUrlLogins(message);
  if (text.length > MAX_PREFLIGHT_MESSAGE) text = `${text.slice(0, MAX_PREFLIGHT_MESSAGE - 3)}...`;
  const out: LocalCheck = { id, status, message: text };
  if (repo !== undefined) out.repo = repo;
  if (detail !== undefined && detail !== message) out.detail = hideUrlLogins(detail);
  return out;
}

// What the server gets: no detail.
export const forServer = (preflight: LocalPreflight): Preflight => ({
  ...preflight,
  checks: preflight.checks.map((item) => {
    const out: PreflightCheck = { id: item.id, status: item.status, message: item.message };
    if (item.repo !== undefined) out.repo = item.repo;
    if (item.left_out === true) out.left_out = true;
    return out;
  }),
});

// Discovery stops at the folder itself: a checkout above it does not lend its config.
const outsideCheckouts = (dir: string): Record<string, string> => ({ GIT_CEILING_DIRECTORIES: dirname(dir) });

// The capture of a run's changes uses `git --attr-source`, which came with 2.41, and `git check-attr --source` (2.40).
export const MIN_GIT = { major: 2, minor: 41 };

export async function gitVersionCheck(stateDir: string, timeoutMs: number, env: Record<string, string> = {}): Promise<LocalCheck> {
  const needed = `the runner needs git ${MIN_GIT.major}.${MIN_GIT.minor} or later to capture the changes of a run`;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let said: string;
  try {
    said = await git(["--version"], { cwd: stateDir, timeoutMs, env: { ...outsideCheckouts(stateDir), ...env } });
  } catch (err) {
    return check("git_version", "failed", `git could not be started, and ${needed}; ${doctorHint()}`, undefined, `git could not be started, and ${needed}: ${errorText(err)}`);
  }
  const parts = /^git version (\d{1,4})\.(\d{1,4})(?:\.\d{1,4})?(?!\d)/m.exec(said);
  if (parts === null) {
    const unknown = "the version of git could not be read";
    return check("git_version", "warn", `${unknown}, and ${needed}; ${doctorHint()}`, undefined, `${unknown} from ${JSON.stringify(said.trim().slice(0, 200))}, and ${needed}`);
  }
  const version = parts[0].slice("git version ".length);
  const major = Number(parts[1]);
  const enough = major > MIN_GIT.major || (major === MIN_GIT.major && Number(parts[2]) >= MIN_GIT.minor);
  if (enough) return check("git_version", "ok", `git ${version} is new enough`);
  return check("git_version", "failed", `git ${version} is too old: ${needed}. Install a newer git on the worker`);
}

export const NO_IDENTITY = "the runner's user has no git identity (set user.name and user.email in its git config)";

export async function identityCheck(stateDir: string): Promise<LocalCheck> {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const problem = await gitIdentityProblem(stateDir, outsideCheckouts(stateDir));
  return problem === null ? check("git_identity", "ok", "git has a user name and an e-mail for the commits of a delivery") : check("git_identity", "failed", NO_IDENTITY, undefined, problem);
}

export const noClaudeLogin = (env: Record<string, string | undefined>): string => `Claude Code has no login for the runner's user. ${claudeLoginFix(env)}`;

/**
 * Whether the sessions of this runner can start: the Claude Code binary that the Agent SDK runs is there, and the
 * runner's user has a login (`claude auth status`, no model call). Without it every run fails at its first session.
 */
export async function claudeCheck(timeoutMs: number, bin: string | null = bundledClaudeBinary() ?? null, version: string | undefined = bundledClaudeCodeVersion()): Promise<LocalCheck> {
  const name = `Claude Code${version !== undefined ? ` ${version}` : ""}`;
  if (bin === null) return check("claude_code", "failed", "the Claude Code binary of the Agent SDK is missing for this platform; run `npm ci` in the runner's checkout");
  const login = await claudeLogin(bin, timeoutMs);
  if (login.ok) return check("claude_code", "ok", `${name} has a login (${login.method})`);
  return check("claude_code", "failed", noClaudeLogin(process.env), undefined, `${name}: ${login.reason}`);
}

// One check per agent that is installed, so a worker without another agent shows nothing. Claude has claudeCheck. A
// warning and not a failure: a run with Claude does not need it.
export const agentChecks = (agents: readonly MachineAgent[]): LocalCheck[] =>
  agents.flatMap((agent) => {
    const name = AgentName.safeParse(agent.name);
    if (!name.success || name.data === "claude") return [];
    const title = `${AGENT_TITLES[name.data]}${agent.version !== undefined ? ` ${agent.version}` : ""}`;
    return [agent.ready ? check(`agent_${name.data}`, "ok", `${title} is ready`) : check(`agent_${name.data}`, "warn", agent.problem ?? `${title} is not ready`)];
  });

// deploy/worker-setup.sh writes the file when a person answers no. A login that is there but does not work is a problem.
export function githubLeftOut(env: NodeJS.ProcessEnv): boolean {
  if (env.GH_TOKEN || env.GITHUB_TOKEN || env.GH_ENTERPRISE_TOKEN || env.GITHUB_ENTERPRISE_TOKEN || ghLoginStored(env)) return false;
  return existsSync(join(env.HOME || homedir(), ".config", "brt", "github-skipped"));
}

function readInfo(root: string | null, tracker?: string): WorkflowInfo | { error: string } | null {
  if (!root || !existsSync(join(root, "agent-docs", "workflow.env"))) return null;
  try {
    return readWorkflowEnv(root, tracker);
  } catch (err) {
    return { error: errorText(err) };
  }
}

const onForge = (info: WorkflowInfo) => info.repos.filter((repo) => !isLocalProject(repo.project));

function probeRef(ticket: string, info: WorkflowInfo, tracker: Tracker): TicketRef | { error: string } {
  const project = onForge(info)[0]?.project;
  if (project === undefined) return { error: "REPOS of workflow.env is empty, so the ticket has no project" };
  const parts = splitTicketKey(ticket);
  if (parts !== null) {
    if (!tracker.reads_keys) return { error: `BRT_PREFLIGHT_TICKET ${ticket} is a key, and the ${tracker.name} tracker reads only issue numbers` };
    return { project, ticket_key: parts.project, number: parts.number, key: ticket };
  }
  if (/^[1-9][0-9]{0,15}$/.test(ticket)) return { project, ticket_key: info.ticket_key, number: Number(ticket) };
  return { error: `BRT_PREFLIGHT_TICKET "${ticket}" is neither a key like PROJ-123 nor an issue number` };
}

async function trackerCheck(options: PreflightOptions, info: WorkflowInfo, timeoutMs: number): Promise<LocalCheck> {
  const refusal = trackerRefusal(info);
  if (refusal !== null) return check("tracker", "failed", refusal);
  const name = info.tracker ?? DEFAULT_TRACKER;
  let hostOptions: ForgeOptions = {};
  // GitHub issues of a GitHub forge are on the forge's host, as in prepare.
  if (name === (info.forge ?? DEFAULT_FORGE)) {
    const alias = onForge(info)[0]?.alias;
    const first = alias === undefined ? undefined : options.repos.get(alias);
    const host = info.forge_host ?? (first === undefined ? null : await originHost(first));
    if (host) hostOptions = { host, host_source: info.forge_host !== undefined ? "FORGE_HOST" : "origin" };
  }
  const tracker = options.tracker_for?.(name, hostOptions) ?? createTracker(name, options.tools, hostOptions);
  if ("error" in tracker) return check("tracker", "failed", tracker.error);
  if (options.ticket !== undefined) {
    const ref = probeRef(options.ticket, info, tracker);
    if ("error" in ref) return check("tracker", "failed", ref.error);
    try {
      await withTimeout(tracker.read(ref), timeoutMs, `reading ${tracker.label(ref)}`);
      return check("tracker", "ok", `the ${name} tracker read ticket ${tracker.label(ref)}`);
    } catch (err) {
      return check("tracker", "failed", `ticket ${tracker.label(ref)} could not be read; ${doctorHint()}`, undefined, `ticket ${tracker.label(ref)} could not be read: ${errorText(err)}`);
    }
  }
  if (tracker.login === undefined) {
    return check("tracker", "skipped", `the ${name} tracker has no read without a ticket; set BRT_PREFLIGHT_TICKET to a ticket it can read to check its login`);
  }
  try {
    const answer = await withTimeout(tracker.login(info.ticket_key), timeoutMs, `the ${name} login check`);
    if (answer !== null) {
      const project = `project ${info.ticket_key} (TICKET_KEY of workflow.env)`;
      // The cause goes to the Fleet page: one short line.
      const cause = answer.note.replace(/\s+/g, " ").slice(0, 160);
      const short = answer.no_project
        ? `the ${name} login works, but it sees no ${project}, so the schedules of this worker find no tickets. A run that you start by key still works`
        : `the ${name} login works, but the ${project} could not be checked: ${cause}`;
      return check("tracker", "warn", short, undefined, `${short}: ${answer.note}`);
    }
    const searched = name === "jira" ? `, and it sees the project ${info.ticket_key}` : "";
    return check("tracker", "ok", `the ${name} login works${hostOptions.host ? ` on ${hostOptions.host}` : ""}${searched}`);
  } catch (err) {
    const where = hostOptions.host ?? "its default host";
    if (name === "github" && (hostOptions.host ?? GITHUB_HOST) === GITHUB_HOST && githubLeftOut(process.env)) {
      return { ...check("tracker", "skipped", `the GitHub login was skipped in the setup step. Typed tasks and prompt runs work without it. Issues, pull requests and private repos need it: \`${inCompose(process.env) ? brtCommand("runner", "setup", true) : "gh auth login"}\``), left_out: true };
    }
    const noTwgLogin = name === "jira" && err instanceof TwgError && err.login;
    const short = noTwgLogin ? "the jira login does not work: run `twg login` as the runner's user on the worker" : name === "github" ? `gh has no working login for ${where}; ${inCompose(process.env) ? `log in with \`${brtCommand("runner", "setup", true)}\`` : "run `gh auth status` as the runner's user on the worker"}` : `the ${name} login check failed; ${doctorHint()}`;
    return check("tracker", "failed", short, undefined, errorText(err));
  }
}

// Said before the first run: with such a login no pull request shows its checks and none is merged automatically.
// A repo whose answer is anything else gets no line.
async function checksAccessChecks(options: PreflightOptions, timeoutMs: number): Promise<LocalCheck[]> {
  const info = readInfo(options.workspace_root);
  if (info === null || "error" in info) return [];
  const projects = info.repos.filter((repo) => options.repos.has(repo.alias));
  const found = await inPool(projects, options.concurrency ?? PREFLIGHT_CONCURRENCY, async ({ alias, project }) => {
    const own = await originHost(options.repos.get(alias) as string);
    // A repo that exists only on the worker has nothing to ask a forge about.
    if (isLocalProject(project)) return null;
    const host = info.forge_host ?? own;
    const forge = createForge(info.forge, options.tools, host ? { host, host_source: info.forge_host !== undefined ? "FORGE_HOST" : "origin" } : {});
    if ("error" in forge || forge.checksAccess === undefined || !forge.project_pattern.test(project)) return null;
    if (await forge.checksAccess(project, AbortSignal.timeout(timeoutMs))) return null;
    return check(CHECKS_PREFLIGHT_ID, "warn", `the login cannot read the checks of ${project}, so BRT never merges its pull requests automatically. ${CHECKS_ACCESS_HELP} To log in again: \`${ghLoginCommand(inCompose(process.env))}\`.`, alias);
  });
  return found.filter((item) => item !== null);
}

async function trackerAndRepos(options: PreflightOptions, timeoutMs: number): Promise<LocalCheck[]> {
  const info = readInfo(options.workspace_root, options.tracker);
  if (info === null) {
    const none = "no agent-docs/workflow.env (BRT_WORKSPACE_ROOT): this worker takes prompt runs only";
    return [check("tracker", "skipped", none), check("repos", "skipped", none)];
  }
  if ("error" in info) {
    const short = `agent-docs/workflow.env could not be read; ${doctorHint()}`;
    return [check("tracker", "failed", short, undefined, info.error), check("repos", "failed", short, undefined, info.error)];
  }
  const out = [await trackerCheck(options, info, timeoutMs)];
  const forge = createForge(info.forge, options.tools, {});
  if ("error" in forge) out.push(check("repos", "failed", forge.error));
  else if (info.repos.length === 0) out.push(check("repos", "skipped", "REPOS of workflow.env is empty"));
  else {
    const planned = planWorkspaceRepos(info.repos, options.workspace_root as string, options.repos, forge);
    out.push(
      "error" in planned
        ? check("repos", "failed", `REPOS of workflow.env: ${LOCAL_PATH.test(planned.error) ? doctorHint() : planned.error}; a workspace run is refused`, undefined, `REPOS of workflow.env: ${planned.error}`)
        : check("repos", "ok", `REPOS of workflow.env has ${planned.length} repo${planned.length === 1 ? "" : "s"}, each project and path once`),
    );
  }
  return out;
}

// An absolute path in a message: it stays in the runner's log.
const LOCAL_PATH = /(^|[\s"'(])\//;

// A remote that is a path relative to the checkout, as git reads it there.
function remoteFrom(source: string, url: string): string {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) || /^[^/]+:/.test(url) || isAbsolute(url)) return url;
  return resolve(source, url);
}

/** Can origin be read, and does its HEAD name the branch a run starts from? One ls-remote, with the login of the checkout. */
export async function remoteChecks(alias: string, source: string, stateDir: string, timeoutMs: number, local = false): Promise<LocalCheck[]> {
  const notChecked = (why: string) => check("origin_head", "skipped", `not checked: ${why}`, alias);
  if (!existsSync(source)) return [check("checkout", "failed", `the checkout of ${alias} was not found`, alias, `path ${source} does not exist`), notChecked("no checkout")];
  const originUrl = await git(["config", "--get", "remote.origin.url"], { cwd: source }).then(
    (out) => out.trim(),
    () => "",
  );
  // local: REPOS names the repo local/..., so it is meant to have no origin. A prompt run and a typed task work on it.
  if (!originUrl && local) return [check("fetch", "ok", `the checkout of ${alias} has no "origin" remote: it takes prompt runs and typed tasks only`, alias, `${source} has no "origin" remote`), notChecked("no origin")];
  if (!originUrl) return [check("fetch", "failed", `the checkout of ${alias} has no "origin" remote`, alias, `${source} has no "origin" remote`), notChecked("no origin")];
  let url: string;
  try {
    url = remoteFrom(source, splitRemoteUrl(originUrl).url);
  } catch (err) {
    return [check("fetch", "failed", errorText(err), alias), notChecked("no origin")];
  }
  const login = originLoginOf(originUrl);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let listed: string;
  try {
    listed = await git(["ls-remote", "--symref", url, "HEAD"], { cwd: stateDir, timeoutMs, env: outsideCheckouts(stateDir), ...login });
  } catch (err) {
    if (local) return [check("fetch", "skipped", `the origin of ${alias} cannot be read from here, so its runs start from the copy on the worker`, alias, `origin ${url} cannot be read: ${errorText(err)}`), notChecked("origin could not be read")];
    return [check("fetch", "failed", `the origin of ${alias} could not be read; ${doctorHint()}`, alias, `origin ${url} could not be read: ${errorText(err)}`), notChecked("origin could not be read")];
  }
  const fetch = check("fetch", "ok", "origin can be read", alias, `origin ${url} can be read`);
  const remoteHead = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed)?.[1] ?? null;
  const localHead = await git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: source }).then(
    (out) => out.trim(),
    () => null,
  );
  const remoteRefs = await git(["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"], { cwd: source }).catch(() => "");
  const picked = pickDefaultBranch(localHead, new Set(remoteRefs.split("\n").filter(Boolean)));
  if (remoteHead === null) {
    const text = (where: string) => `origin does not say which branch its HEAD is; a run starts from origin/${picked} of ${where}`;
    return [fetch, check("origin_head", "warn", text("the checkout"), alias, text(source))];
  }
  if (remoteHead === picked) return [fetch, check("origin_head", "ok", `origin/HEAD is ${remoteHead}`, alias)];
  const text = (where: string) =>
    `origin/HEAD is ${remoteHead} on the remote, and a run starts from origin/${picked} of ${where}${localHead === null ? " (it has no origin/HEAD)" : ""}; run "git remote set-head origin --auto" there`;
  return [fetch, check("origin_head", "warn", text("the checkout"), alias, text(source))];
}

export const NO_GATES = "no gates defined: runs will not be verified";

// null: the name is no repo alias, so it must not get into a command that a person copies.
export const runnerCommand = (name: "gates-init" | "doctor", alias: string): string | null => (RepoAlias.safeParse(alias).success ? brtCommand("runner", `${name} ${alias}`, inCompose(process.env)) : null);
export const gatesInitCommand = (alias: string): string | null => runnerCommand("gates-init", alias);
const BAD_ALIAS = "the name of this repo is not a valid alias: use only letters, digits, _ . or -, at most 100 characters";

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * For each repo, whether agent-docs/gates.json gives its runs gates: ok, warn (no gates, so nothing checks a run) or
 * failed (the file or the repo's sandbox settings are refused, so a run stops in prepare). Reads one file.
 */
export function gatesChecks(repos: RepoMap, workspaceRoot: string | null, sandbox: ResolvedSandbox | null = null): LocalCheck[] {
  const aliases = [...repos.keys()];
  const none = (alias: string, why: string) => {
    const command = gatesAliasProblem(alias) === null ? gatesInitCommand(alias) : null;
    const hint = command !== null ? `to add gates run \`${command}\`` : RepoAlias.safeParse(alias).success ? "give the repo another alias: this one cannot have an entry" : BAD_ALIAS;
    return check("gates", "warn", NO_GATES, alias, `${NO_GATES}: ${why}; ${hint}`);
  };
  if (!workspaceRoot) return aliases.map((alias) => none(alias, "there is no workspace root (BRT_WORKSPACE_ROOT), so there is no agent-docs/gates.json"));
  let file;
  try {
    file = readGatesFile(workspaceRoot);
  } catch (err) {
    return aliases.map((alias) => check("gates", "failed", `agent-docs/gates.json is not valid, so a run stops in prepare; ${doctorHint()}`, alias, errorText(err)));
  }
  const one = (alias: string): LocalCheck => {
    if (file === null) return none(alias, "agent-docs/gates.json does not exist");
    const entry = Object.hasOwn(file, alias) ? file[alias] : undefined;
    if (entry === undefined) return none(alias, "agent-docs/gates.json has no entry for this repo");
    if (entry.gates.length === 0) return none(alias, "the entry of this repo in agent-docs/gates.json has no gate");
    const refused = entry.sandbox && sandbox?.gates ? sandbox.gates.check(entry.sandbox) : [];
    if (refused.length > 0) {
      return check("gates", "failed", `the sandbox settings of this repo in agent-docs/gates.json are refused, so a run stops in prepare; ${doctorHint()}`, alias, `refused: ${refused.join("; ")}`);
    }
    const ids = entry.gates.map((gate) => gate.id).join(", ");
    const doctor = runnerCommand("doctor", alias);
    return check("gates", "ok", `${plural(entry.gates.length, "gate")} (${ids}) and ${plural(entry.setup.length, "setup step")}; ${doctor === null ? BAD_ALIAS : `\`${doctor}\` runs them`}`, alias);
  };
  return aliases.map((alias) => {
    try {
      return one(alias);
    } catch (err) {
      return check("gates", "failed", `the gates check stopped; ${doctorHint()}`, alias, `the gates check stopped: ${errorText(err)}`);
    }
  });
}

// One line per kind of content that a run of the repo does not get. Nothing to say: no
// line.
export async function contentChecks(alias: string, source: string, timeoutMs: number): Promise<LocalCheck[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const missing = await missingContent(source, await sourceBase(source, signal), signal);
    return missingContentTexts(missing).map((text) => check(CONTENT_PREFLIGHT_ID, "warn", text, alias));
  } catch (err) {
    const why = signal.aborted ? `no answer within ${timeoutMs / 1000} s` : plainPath((err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "");
    const text = "BRT could not look for submodules and files of Git LFS in this repo, which a run does not get";
    return [check(CONTENT_PREFLIGHT_ID, "warn", text, alias, `${text}: ${why}`)];
  }
}

async function inPool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * The checks of the worker's setup that a run would otherwise meet late: the Claude Code login of the sessions, the git version, the git identity of a delivery, the tracker
 * login, REPOS of workflow.env, and for each repo whether origin can be read, its HEAD, and its gates. Never throws and never
 * writes outside the state folder; every network call has a timeout.
 */
export async function runPreflight(options: PreflightOptions): Promise<LocalPreflight> {
  const started = Date.now();
  const timeoutMs = options.timeout_ms ?? PREFLIGHT_TIMEOUT_MS;
  const remote = options.remote_check ?? remoteChecks;
  // Each check ends in time even when a child of git or of a CLI keeps its pipes open, so the next preflight can run.
  const bounded = async (what: string, ms: number, work: () => Promise<LocalCheck[]>, repo?: string): Promise<LocalCheck[]> => {
    try {
      return await withTimeout(work(), ms, `the ${what} check`);
    } catch (err) {
      return [check(what, "failed", `the check stopped; ${doctorHint()}`, repo, `the check stopped: ${errorText(err)}`)];
    }
  };
  const info = readInfo(options.workspace_root);
  const local = new Set(info === null || "error" in info ? [] : info.repos.filter((repo) => isLocalProject(repo.project)).map((repo) => repo.alias));
  // A repo check makes one network call and a few local ones; the tracker check at most two calls.
  const [claude, agents, gitVersion, identity, tracker, remotes, gates, noChecks, content] = await Promise.all([
    bounded("claude_code", timeoutMs + 1_000, async () => [await (options.claude_check ?? claudeCheck)(timeoutMs)]),
    bounded("agents", timeoutMs + 1_000, async () => agentChecks((await options.agents_check?.()) ?? [])),
    bounded("git_version", timeoutMs + 1_000, async () => [await (options.git_version_check ?? gitVersionCheck)(options.state_dir, timeoutMs)]),
    bounded("git_identity", timeoutMs, async () => [await identityCheck(options.state_dir)]),
    bounded("tracker", 3 * timeoutMs, () => trackerAndRepos(options, timeoutMs)),
    inPool([...options.repos], options.concurrency ?? PREFLIGHT_CONCURRENCY, ([alias, source]) => bounded("fetch", 2 * timeoutMs, () => remote(alias, source, options.state_dir, timeoutMs, local.has(alias)), alias)),
    bounded("gates", timeoutMs, async () => gatesChecks(options.repos, options.workspace_root, options.sandbox ?? null)),
    checksAccessChecks(options, timeoutMs).catch(() => []),
    inPool([...options.repos], options.concurrency ?? PREFLIGHT_CONCURRENCY, ([alias, source]) => contentChecks(alias, source, timeoutMs)),
  ]);
  const none = options.repos.size === 0 ? [check("repos", "failed", "the runner has no repo, so it takes no run; set REPOS in agent-docs/workflow.env of BRT_WORKSPACE_ROOT, or BRT_REPOS, then restart it")] : [];
  // With no repo at all, "REPOS skipped" would read as fine: the failed check replaces it.
  const trackerChecks = none.length > 0 ? tracker.filter((item) => !(item.id === "repos" && item.status === "skipped")) : tracker;
  const aliases = [...options.repos.keys()];
  const perRepo = remotes.flatMap((items, index) => [...items, ...(items.some((item) => item.id === "checkout") ? [] : (content[index] ?? [])), ...noChecks.filter((item) => item.repo === aliases[index]), ...gates.filter((item) => item.repo !== undefined && item.repo === aliases[index])]);
  const checks = [...claude, ...agents, ...gitVersion, ...identity, ...trackerChecks, ...none, ...perRepo, ...gates.filter((item) => item.repo === undefined)];
  if (checks.length > MAX_PREFLIGHT_CHECKS) {
    const left = checks.length - MAX_PREFLIGHT_CHECKS + 1;
    checks.splice(MAX_PREFLIGHT_CHECKS - 1, checks.length, check("more", "warn", `${left} more checks are not shown`));
  }
  return { finished_at: new Date().toISOString(), duration_ms: Date.now() - started, checks };
}

const LABELS: Record<string, string> = { claude_code: "Claude Code", agent_grok: "Grok Build", agent_opencode: "opencode", agents: "coding agents", git_version: "git version", git_identity: "git identity", tracker: "tracker", repos: "REPOS", checkout: "checkout", fetch: "fetch", origin_head: "origin/HEAD", gates: "gates", checks_read: "PR checks", content: "files" };

// Plain text for a terminal.
export function formatPreflight(preflight: LocalPreflight): string {
  const out = preflight.checks.map((item) => {
    const status = item.status === "ok" ? "ok" : item.status.toUpperCase();
    return `${status.padEnd(7)} ${LABELS[item.id] ?? item.id}${item.repo !== undefined ? ` ${item.repo}` : ""}: ${item.detail ?? item.message}`;
  });
  return `${out.map((line) => terminalText(line).replace(/\n/g, "\n    ")).join("\n")}\n`;
}
