import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { brtCommand, inCompose, NO_CHECKS_ACCESS, type ChangeFacts, type ChecksUnknown } from "@brt/protocol";
import { ghCallEnv } from "./gh-env.ts";
import { withoutInheritedGit } from "./git-env.ts";

const GH_TIMEOUT_MS = 60_000;

export interface Issue {
  title: string;
  body: string;
  // Set by a tracker whose text does not show the list marks of the ticket, or whose marks can mean another thing.
  list?: boolean | "unsure";
  labels: string[];
  url?: string;
}

export class GhError extends Error {}

// A value that gh could read as an option must never reach it: a branch cannot start with "-" or hold a space,
// a control character or a character that git refuses in a ref name.
export function checkBranch(branch: string): string {
  if (branch === "" || branch.startsWith("-") || /[\s~^:?*[\\]/.test(branch) || [...branch].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) || branch.includes("..") || branch.includes("@{")) {
    throw new GhError(`refusing to pass the branch name ${JSON.stringify(branch)} to gh`);
  }
  return branch;
}

export function checkProject(project: string): string {
  if (!/^[\w.-]+\/[\w.-]+$/.test(project)) throw new GhError(`refusing to pass the repository ${JSON.stringify(project)} to gh`);
  return project;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The pull request must be on the host of the forge and belong to the project of the call.
function checkUrl(url: string, project: string, host: string): string {
  if (!new RegExp(`^https://${escape(host)}/${escape(project)}/pull/[1-9]\\d*$`, "i").test(url)) throw new GhError(`refusing to pass the URL ${JSON.stringify(url)} to gh`);
  return url;
}

export const GITHUB_HOST = "github.com";
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

// Where the forge host came from. A host of the origin URL may be an ssh alias of ~/.ssh/config.
export type HostSource = "FORGE_HOST" | "origin";

// The hosts that gh's config holds a login for (hosts.yml in the folder gh uses: GH_CONFIG_DIR, else
// XDG_CONFIG_HOME/gh, else ~/.config/gh). A login kept in the OS keyring is listed there too.
const ghHostsFile = (env: Record<string, string | undefined>): string => join(env.GH_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "gh") : join(env.HOME || homedir(), ".config", "gh")), "hosts.yml");

// Whether hosts.yml holds anything. A file that cannot be read counts: its login is there and does not work.
export function ghLoginStored(env: Record<string, string | undefined> = process.env): boolean {
  try {
    return readFileSync(ghHostsFile(env), "utf8").split("\n").some((line) => !/^\s*(?:#.*|\{\s*\}\s*|---\s*)?$/.test(line));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function ghConfigHosts(env: Record<string, string | undefined> = process.env): Set<string> {
  let text: string;
  try {
    text = readFileSync(ghHostsFile(env), "utf8");
  } catch {
    return new Set();
  }
  const hosts = new Set<string>();
  for (const line of text.split("\n")) {
    const key = /^([^\s#:'"][^:]*):\s*$/.exec(line)?.[1];
    if (key) hosts.add(key.toLowerCase());
  }
  return hosts;
}

/**
 * The host every gh call of a forge or tracker gets as GH_HOST: FORGE_HOST of workflow.env as given, else the host
 * of the repo's origin URL, else github.com. It is set for github.com too: with one login in its config, gh would
 * otherwise use the host of that login. A host of the origin URL is used only when it is github.com,
 * ssh.github.com, a *.ghe.com host or a host that gh's config has a login for. Any other one may be an ssh alias
 * (git@github.com-work:o/r.git): gh would call a host that does not exist, or send an enterprise token to whatever
 * host the alias resolves to. A worker that logs in by enterprise token only sets FORGE_HOST.
 */
export function githubHost(host: string | undefined, source: HostSource = "origin", env: Record<string, string | undefined> = process.env): { host: string } | { error: string } {
  if (host === undefined) return { host: GITHUB_HOST };
  // gh reads a host with a port as GitHub Enterprise; 443 is the https port anyway.
  const name = host.toLowerCase().replace(/:443$/, "");
  if (name === GITHUB_HOST || name === "ssh.github.com") return { host: GITHUB_HOST };
  if (!HOST_PATTERN.test(name)) {
    const where = source === "FORGE_HOST" ? "FORGE_HOST of workflow.env" : "the host of the repo's origin URL";
    return { error: `${where} "${host}" is not a host name (host or host:port); set FORGE_HOST in workflow.env to the host name of GitHub` };
  }
  if (source === "FORGE_HOST" || name.endsWith(".ghe.com")) return { host: name };
  if (ghConfigHosts(env).has(name)) return { host: name };
  const tokenOnly =
    (env.GH_ENTERPRISE_TOKEN ?? "") !== "" || (env.GITHUB_ENTERPRISE_TOKEN ?? "") !== ""
      ? "; an enterprise token is used only for the host that FORGE_HOST names, so a worker that logs in by token sets FORGE_HOST"
      : "";
  return {
    error:
      `the GitHub host "${host}" comes from the origin URL of the repo, and gh has no login for it: it may be an ssh alias of ~/.ssh/config; ` +
      `set FORGE_HOST in workflow.env to the host name of GitHub (for example github.com)${tokenOnly}`,
  };
}

function checkNumber(number: number): string {
  if (!Number.isSafeInteger(number) || number < 1) throw new GhError(`refusing to pass the issue number ${number} to gh`);
  return String(number);
}

// gh never prompts here: a missing login must fail, not wait.
const GH_ENV = { ...ghCallEnv(withoutInheritedGit(process.env, "runner")), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GIT_NO_REPLACE_OBJECTS: "1" };

// The environment of one gh call on `host`.
export const ghEnv = (host: string): Record<string, string | undefined> => ({ ...GH_ENV, GH_HOST: host });

export const gh = (bin: string, args: string[], cwd?: string, host: string = GITHUB_HOST, signal?: AbortSignal): Promise<string> => ghOutput(bin, args, cwd, host, signal).then(({ stdout }) => stdout);

// With what gh printed as a warning: some calls end with success and did nothing.
export function ghOutput(bin: string, args: string[], cwd?: string, host: string = GITHUB_HOST, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { cwd, env: ghEnv(host), timeout: GH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL", signal },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr) });
        const detail = `${String(stderr).trim()}\n${String(stdout).trim()}`.trim().split("\n").slice(-5).join(" ");
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return reject(new GhError(`gh is not installed (${bin} not found); ticket runs need the GitHub CLI`));
        if (err.killed) return reject(new GhError(`gh ${args[0]} ${args[1] ?? ""} timed out after ${GH_TIMEOUT_MS} ms`));
        if (/gh auth login|not logged in|authentication/i.test(detail)) {
          return reject(new GhError(`gh is not logged in on this machine: ${inCompose(process.env) ? `run '${brtCommand("runner", "setup", true)}'` : "run 'gh auth login' as the runner's user"} (${detail})`));
        }
        reject(new GhError(`gh ${args[0]} ${args[1] ?? ""} failed: ${detail || err.message}`));
      },
    );
  });
}

export async function fetchIssue(bin: string, project: string, number: number, host: string = GITHUB_HOST, signal?: AbortSignal): Promise<Issue> {
  const out = await gh(bin, ["issue", "view", `--repo=${checkProject(project)}`, "--json=title,body,labels,url", "--", checkNumber(number)], undefined, host, signal);
  let json: { title?: unknown; body?: unknown; labels?: unknown; url?: unknown };
  try {
    json = JSON.parse(out) as typeof json;
  } catch {
    throw new GhError(`gh issue view printed no JSON: ${out.slice(0, 200)}`);
  }
  if (typeof json.title !== "string") throw new GhError("gh issue view printed no title");
  const labels = Array.isArray(json.labels)
    ? json.labels.map((l: unknown) => (typeof l === "string" ? l : (l as { name?: unknown } | null)?.name)).filter((l): l is string => typeof l === "string")
    : [];
  const issue: Issue = { title: json.title, body: typeof json.body === "string" ? json.body : "", labels };
  if (typeof json.url === "string" && json.url) issue.url = json.url;
  return issue;
}

// The URL of the open PR whose head is `branch` of `project` itself, or null. A PR from a fork with a branch of
// the same name is not ours.
export async function findOpenPr(bin: string, project: string, branch: string, cwd: string, host: string = GITHUB_HOST, signal?: AbortSignal): Promise<string | null> {
  const owner = project.split("/")[0]?.toLowerCase();
  const out = await gh(
    bin,
    [
      "pr",
      "list",
      `--repo=${checkProject(project)}`,
      `--head=${checkBranch(branch)}`,
      "--state=open",
      "--json=url,headRefName,headRepositoryOwner,isCrossRepository",
    ],
    cwd,
    host,
    signal,
  );
  let list: unknown;
  try {
    list = JSON.parse(out);
  } catch {
    throw new GhError(`gh pr list printed no JSON: ${out.slice(0, 200)}`);
  }
  if (!Array.isArray(list)) throw new GhError("gh pr list printed no list");
  for (const item of list as { url?: unknown; headRefName?: unknown; headRepositoryOwner?: { login?: unknown } | null; isCrossRepository?: unknown }[]) {
    const login = item.headRepositoryOwner?.login;
    if (
      typeof item.url === "string" &&
      item.headRefName === branch &&
      item.isCrossRepository === false &&
      typeof login === "string" &&
      login.toLowerCase() === owner
    ) {
      return item.url;
    }
  }
  return null;
}

export type PrState = "open" | "merged" | "closed";
export type PrChecks = "none" | "pending" | "passing" | "failing";
export interface PrStatus {
  url: string;
  state: PrState;
  // Absent only together with checks_unknown.
  checks?: PrChecks;
  checks_unknown?: ChecksUnknown;
  // The branch it targets, or was merged into. Absent when the forge did not say.
  base_branch?: string;
  // Only for an open one. The names are the forge's own words, neither cut nor counted.
  facts?: ChangeFacts;
}

type CheckItem = { name?: unknown; context?: unknown; status?: unknown; conclusion?: unknown; state?: unknown };

const FAILED_CONCLUSIONS = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

const hasFailed = (c: CheckItem | null): boolean =>
  FAILED_CONCLUSIONS.has(String(c?.conclusion ?? "").toUpperCase()) || ["FAILURE", "ERROR"].includes(String(c?.state ?? "").toUpperCase());

// A check run has a name, a commit status a context.
export const failingChecks = (rollup: unknown): string[] =>
  (Array.isArray(rollup) ? (rollup as (CheckItem | null)[]) : []).filter(hasFailed).map((c) => c?.name ?? c?.context).filter((name) => typeof name === "string");

// statusCheckRollup mixes check runs (status, conclusion) and commit statuses (state).
export function checksOf(rollup: unknown): PrChecks {
  if (!Array.isArray(rollup) || rollup.length === 0) return "none";
  const items = rollup as (CheckItem | null)[];
  if (items.some(hasFailed)) return "failing";
  const pending = items.some((c) => {
    if (c?.status !== undefined && c.status !== null) return String(c.status).toUpperCase() !== "COMPLETED";
    return ["PENDING", "EXPECTED"].includes(String(c?.state ?? "").toUpperCase());
  });
  return pending ? "pending" : "passing";
}

const PR_STATES: Record<string, PrState> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };

// The PR whose head is `branch` of `project` itself: the open one, else the newest (gh lists newest first).
// null only for an empty list; PRs of the same branch name that are all from forks or another owner are an error,
// as the PR of the run may be among them (moved repo) or past the limit. gh cannot filter by head owner.
// The state and the checks are two calls: a login that may not read checks fails the whole call that asks for them.
export async function prStatus(bin: string, project: string, branch: string, host: string = GITHUB_HOST, timeoutMs = FACTS_TIMEOUT_MS): Promise<PrStatus | null> {
  const owner = project.split("/")[0]?.toLowerCase();
  const listed = async (fields: string, signal?: AbortSignal): Promise<unknown[]> => {
    const out = await gh(bin, ["pr", "list", `--repo=${checkProject(project)}`, `--head=${checkBranch(branch)}`, "--state=all", `--json=${fields}`, "--limit=50"], undefined, host, signal);
    let list: unknown;
    try {
      list = JSON.parse(out);
    } catch {
      throw new GhError(`gh pr list printed no JSON: ${out.slice(0, 200)}`);
    }
    if (!Array.isArray(list)) throw new GhError("gh pr list printed no list");
    return list;
  };
  const list = await listed("url,state,isCrossRepository,headRepositoryOwner,mergedAt,baseRefName");
  const ours: Omit<PrStatus, "checks">[] = [];
  for (const item of list as { url?: unknown; state?: unknown; headRepositoryOwner?: { login?: unknown } | null; isCrossRepository?: unknown; baseRefName?: unknown }[]) {
    const login = item.headRepositoryOwner?.login;
    const state = PR_STATES[String(item.state).toUpperCase()];
    if (typeof item.url !== "string" || state === undefined || item.isCrossRepository !== false) continue;
    if (typeof login !== "string" || login.toLowerCase() !== owner) continue;
    ours.push({ url: item.url, state, ...(typeof item.baseRefName === "string" ? { base_branch: item.baseRefName } : {}) });
  }
  if (ours.length === 0 && list.length > 0) {
    throw new GhError(`${list.length} pull request(s) have the head ${branch}, but none of them comes from the branch of ${project} itself`);
  }
  const pr = ours.find((entry) => entry.state === "open") ?? ours[0];
  if (pr === undefined) return null;
  try {
    const rollups = (await listed("url,statusCheckRollup", AbortSignal.timeout(timeoutMs))) as ({ url?: unknown; statusCheckRollup?: unknown } | null)[];
    const found = rollups.find((item) => item?.url === pr.url);
    if (!found) return { ...pr, checks_unknown: "not_read" };
    const names = pr.state === "open" ? failingChecks(found.statusCheckRollup) : [];
    return { ...pr, checks: checksOf(found.statusCheckRollup), ...(names.length > 0 ? { facts: { failing_checks: names } } : {}) };
  } catch (err) {
    return { ...pr, checks_unknown: err instanceof Error && NO_CHECKS_ACCESS.test(err.message) ? "no_access" : "not_read" };
  }
}

// One read of the check runs of the default branch: false only when the forge says that this login may not read them.
export async function checksAccess(bin: string, project: string, host: string = GITHUB_HOST, signal?: AbortSignal): Promise<boolean> {
  try {
    await gh(bin, ["api", "--method", "GET", `repos/${checkProject(project)}/commits/HEAD/check-runs?per_page=1`, "--jq=.total_count"], undefined, host, signal);
  } catch (err) {
    if (err instanceof Error && NO_CHECKS_ACCESS.test(err.message)) return false;
  }
  return true;
}

// gh reads the texts of the comments and reviews with them. This filter runs inside gh, so no text reaches the runner.
const FACTS_FILTER = "{mergeable, comments: (.comments | length), reviews: [.reviews[] | {author: .author.login, state, submittedAt}]}";

const MERGEABLE: Record<string, ChangeFacts["mergeable"]> = { MERGEABLE: "yes", CONFLICTING: "conflict", UNKNOWN: "unknown" };
// A later comment of a reviewer does not take the word of the review back; a dismissed review counts no more.
const OPINIONS = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

// A value of another form is left out: not known.
export function pullFacts(answer: unknown): ChangeFacts {
  const pull = answer as { mergeable?: unknown; comments?: unknown; reviews?: unknown } | null;
  const facts: ChangeFacts = {};
  const mergeable = MERGEABLE[String(pull?.mergeable)];
  if (mergeable !== undefined) facts.mergeable = mergeable;
  if (typeof pull?.comments === "number" && Number.isSafeInteger(pull.comments) && pull.comments >= 0) facts.comments = pull.comments;
  const reviews = Array.isArray(pull?.reviews) ? (pull.reviews as ({ author?: unknown; state?: unknown; submittedAt?: unknown } | null)[]) : undefined;
  if (reviews !== undefined && reviews.every((r) => typeof r?.author === "string" && typeof r.state === "string")) {
    const last = new Map<string, string>();
    const sorted = [...reviews].sort((a, b) => String(a?.submittedAt).localeCompare(String(b?.submittedAt)));
    for (const [i, r] of sorted.entries()) if (OPINIONS.has(String(r?.state))) last.set(r?.author === "" ? `deleted user ${i}` : String(r?.author), String(r?.state));
    facts.changes_requested = [...last.values()].filter((state) => state === "CHANGES_REQUESTED").length;
  }
  return facts;
}

// The state and the checks wait for the facts, and so does every later read of the machine.
export const FACTS_TIMEOUT_MS = 10_000;

// prStatus, and for an open PR the facts of a second call. When that call fails or takes too long they are not known,
// and the state and the checks are still reported.
export async function prWatch(bin: string, project: string, branch: string, host: string = GITHUB_HOST, timeoutMs = FACTS_TIMEOUT_MS): Promise<PrStatus | null> {
  const pr = await prStatus(bin, project, branch, host);
  if (pr?.state !== "open") return pr;
  const facts = await (async () => {
    const number = checkUrl(pr.url, project, host).split("/").at(-1) as string;
    const out = await gh(bin, ["pr", "view", `--repo=${checkProject(project)}`, "--json=mergeable,comments,reviews", `--jq=${FACTS_FILTER}`, "--", number], undefined, host, AbortSignal.timeout(timeoutMs));
    return pullFacts(JSON.parse(out));
  })().catch((): ChangeFacts => ({}));
  return { ...pr, facts: { ...pr.facts, ...facts } };
}

export interface PrInput {
  project: string;
  branch: string;
  base: string;
  title: string;
  body_file: string;
  draft?: boolean;
}

export async function createPr(bin: string, input: PrInput, cwd: string, host: string = GITHUB_HOST): Promise<string> {
  const out = await gh(
    bin,
    [
      "pr",
      "create",
      `--repo=${checkProject(input.project)}`,
      `--head=${checkBranch(input.branch)}`,
      `--base=${checkBranch(input.base)}`,
      `--title=${input.title}`,
      `--body-file=${input.body_file}`,
      ...(input.draft === true ? ["--draft"] : []),
    ],
    cwd,
    host,
  );
  const url = [...out.matchAll(/https?:\/\/\S+/g)].at(-1)?.[0];
  if (!url) throw new GhError(`gh pr create printed no URL: ${out.trim().slice(0, 300)}`);
  return url;
}

// Gives an open PR the title and body that were approved for this delivery.
export async function editPr(bin: string, project: string, url: string, title: string, bodyFile: string, cwd: string, host: string = GITHUB_HOST): Promise<void> {
  await gh(bin, ["pr", "edit", `--title=${title}`, `--body-file=${bodyFile}`, "--", checkUrl(url, project, host)], cwd, host);
}

// gh only says so and exits 0 when the PR is not a draft.
export async function readyPr(bin: string, project: string, url: string, cwd: string, host: string = GITHUB_HOST): Promise<void> {
  await gh(bin, ["pr", "ready", "--", checkUrl(url, project, host)], cwd, host);
}

// Fails when gh has no working login for the host. Reads no project. Without --active, gh fails when any stored
// account of the host is invalid, even when the active one works; an older gh does not know the flag.
export async function ghLogin(bin: string, host: string = GITHUB_HOST): Promise<void> {
  const help = await gh(bin, ["auth", "status", "--help"], undefined, host).catch(() => "");
  const active = /(^|\s)--active\b/m.test(help) ? ["--active"] : [];
  await gh(bin, ["auth", "status", ...active, `--hostname=${host}`], undefined, host);
}

export async function commentIssue(bin: string, project: string, number: number, bodyFile: string, host: string = GITHUB_HOST): Promise<void> {
  await gh(bin, ["issue", "comment", `--repo=${checkProject(project)}`, `--body-file=${bodyFile}`, "--", checkNumber(number)], undefined, host);
}
