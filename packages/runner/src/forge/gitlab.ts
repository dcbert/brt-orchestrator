import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeFacts } from "@brt/protocol";
import type { Forge, HiddenCredentials } from "./adapters.ts";
import { FACTS_TIMEOUT_MS, type PrChecks, type PrState, type PrStatus } from "./forge.ts";
import { withoutInheritedGit } from "./git-env.ts";
import { readOnlyApiArgs } from "./protection.ts";

const GLAB_TIMEOUT_MS = 60_000;

export class GlabError extends Error {}

// A host name with an optional port, as GITLAB_HOST takes it.
export const GITLAB_HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

// GitLab paths start with a letter, a digit or "_"; subgroups give more than two parts.
export const GITLAB_PROJECT_PATTERN = /^\w[\w.-]*(?:\/\w[\w.-]*)+$/;

/**
 * The host of a git remote URL ("https://host:port/g/p.git", "ssh://git@host:22/g/p.git", "git@host:g/p.git"),
 * or null for a local path or a form it does not know. An ssh port is the port of ssh, not of the web server,
 * and is dropped. The user name and password before "@" are never part of the result.
 */
export function hostOfRemote(url: string): string | null {
  let host: string | undefined;
  const full = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)/.exec(url);
  if (full) {
    const scheme = (full[1] as string).toLowerCase();
    const authority = (full[2] as string).slice((full[2] as string).lastIndexOf("@") + 1);
    if (scheme === "http" || scheme === "https") host = authority;
    else if (/^(ssh|git\+ssh|ssh\+git|git)$/.test(scheme)) host = authority.replace(/:\d*$/, "");
  } else {
    // scp form: no "/" before the first ":".
    const scp = /^(?:[^@/:]*@)?([^@/:]+):/.exec(url);
    if (scp) host = scp[1];
  }
  return host !== undefined && GITLAB_HOST_PATTERN.test(host) ? host.toLowerCase() : null;
}

export interface GlabOptions {
  // GITLAB_HOST of the call; absent: the host of glab's own config, else gitlab.com.
  host?: string | undefined;
  signal?: AbortSignal | undefined;
}

// Variables that point glab at another host or project than the one of the call. The host ones are dropped only
// when the call names a host; the project ones always.
const GLAB_HOST_VARS = ["GITLAB_HOST", "GITLAB_URI", "GITLAB_URL", "GL_HOST", "GITLAB_API_HOST"];
const GLAB_PROJECT_VARS = ["GITLAB_REPO", "GITLAB_HEAD_REPO", "GITLAB_GROUP"];
// CI login with CI_JOB_TOKEN instead of the runner's login; debug output that can print request headers; the
// old name of GLAB_NO_PROMPT, which makes glab print a warning.
const GLAB_DROPPED_VARS = ["GLAB_ENABLE_CI_AUTOLOGIN", "GLAB_DEBUG", "GLAB_DEBUG_HTTP", "NO_PROMPT"];

// For the warning at runner start: names only.
export function ignoredGlabVariables(env: Record<string, string | undefined>): string[] {
  return [...GLAB_HOST_VARS, ...GLAB_PROJECT_VARS, ...GLAB_DROPPED_VARS].filter((name) => env[name] !== undefined).sort();
}

export function glabEnv(base: Record<string, string | undefined>, host: string | undefined, ceiling: string): Record<string, string | undefined> {
  const drop = new Set([...GLAB_PROJECT_VARS, ...GLAB_DROPPED_VARS, ...(host ? GLAB_HOST_VARS : [])]);
  const env = Object.fromEntries(Object.entries(withoutInheritedGit(base, "runner")).filter(([name]) => !drop.has(name)));
  // glab runs git and reads the remotes of the repository it is in: it must find none.
  env.GIT_CEILING_DIRECTORIES = ceiling;
  env.GLAB_NO_PROMPT = "true";
  env.NO_COLOR = "1";
  if (host) env.GITLAB_HOST = host;
  return env;
}

// Where glab may keep its config and its recovery files: GLAB_CONFIG_DIR alone, else ~/.config/glab-cli and
// XDG_CONFIG_HOME/glab-cli (glab takes ~/.config when both hold a config).
export function glabConfigDirs(env: Record<string, string | undefined>): string[] {
  if (env.GLAB_CONFIG_DIR) return [env.GLAB_CONFIG_DIR];
  const dirs = [join(env.HOME || homedir(), ".config", "glab-cli")];
  if (env.XDG_CONFIG_HOME) dirs.push(join(env.XDG_CONFIG_HOME, "glab-cli"));
  return [...new Set(dirs)];
}

// Removes recover/<project>/mr.json in each folder, then the folders of the project that are left empty.
export function removeRecoveryFile(env: Record<string, string | undefined>, project: string): void {
  const parts = project.split("/");
  for (const dir of glabConfigDirs(env)) {
    rmSync(join(dir, "recover", ...parts, "mr.json"), { force: true });
    for (let depth = parts.length; depth > 0; depth -= 1) {
      try {
        rmdirSync(join(dir, "recover", ...parts.slice(0, depth)));
      } catch {
        break;
      }
    }
  }
}

/**
 * Runs glab in an empty folder of its own, never in the clone: in a clone glab takes the source project and the
 * host from the remotes and writes remote.origin.glab-resolved-head into .git/config.
 */
export function glab(bin: string, args: string[], options: GlabOptions = {}): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "brt-glab-"));
  const env = glabEnv(process.env, options.host, tmpdir());
  const where = options.host ?? env.GITLAB_HOST ?? "the GitLab host of glab's config";
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      { cwd, env, timeout: GLAB_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL", signal: options.signal },
      (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout));
        const detail = `${String(stderr).trim()}\n${String(stdout).trim()}`
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-5)
          .join(" ");
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return reject(new GlabError(`glab is not installed (${bin} not found); a worker with FORGE=gitlab needs the GitLab CLI`));
        if (err.killed) return reject(new GlabError(`glab ${args[0]} ${args[1] ?? ""} timed out after ${GLAB_TIMEOUT_MS} ms`));
        if (/glab auth login|not been authenticated|401 unauthorized/i.test(detail)) {
          return reject(new GlabError(`glab is not logged in to ${where} on this machine: run 'glab auth login' as the runner's user (${detail})`));
        }
        // Without a login glab sends no token, and GitLab answers 404 for a project it does not show.
        if (/\b404\b.*not found/i.test(detail)) {
          return reject(
            new GlabError(
              `glab ${args[0]} ${args[1] ?? ""} failed: ${detail}. GitLab answers 404 when glab has no login for ${where} (run 'glab auth login' as the runner's user), when the token cannot see the project, or when the project path in REPOS is wrong`,
            ),
          );
        }
        reject(new GlabError(`glab ${args[0]} ${args[1] ?? ""} failed: ${detail || err.message}`));
      },
    );
    child.stdin?.end();
  }).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

function parseJson(out: string, what: string): unknown {
  try {
    return JSON.parse(out);
  } catch {
    throw new GlabError(`glab ${what} printed no JSON: ${out.slice(0, 200)}`);
  }
}

export interface MrItem {
  iid?: unknown;
  state?: unknown;
  source_branch?: unknown;
  source_project_id?: unknown;
  target_project_id?: unknown;
  web_url?: unknown;
  head_pipeline?: { id?: unknown; status?: unknown } | null;
  target_branch?: unknown;
  has_conflicts?: unknown;
  detailed_merge_status?: unknown;
  merge_status?: unknown;
  user_notes_count?: unknown;
}

const MR_STATES: Record<string, PrState> = { opened: "open", locked: "open", merged: "merged", closed: "closed" };

// Pipeline statuses of GitLab: created, waiting_for_resource, preparing, pending, running, success, failed,
// canceling, canceled, skipped, manual, scheduled.
export function pipelineChecks(pipeline: unknown): PrChecks {
  const status = (pipeline as { status?: unknown } | null | undefined)?.status;
  if (typeof status !== "string" || status === "" || status === "skipped") return "none";
  if (status === "success") return "passing";
  if (status === "failed" || status === "canceled" || status === "canceling") return "failing";
  return "pending";
}

// Merge requests from a fork target the project too and can have the same branch name; they are not ours.
export const fromProjectItself = (item: MrItem, branch: string): boolean =>
  item.source_branch === branch && typeof item.source_project_id === "number" && item.source_project_id === item.target_project_id;

// The project as glab gets it. With a host it is a URL, so no part of the path can be read as a host. Without
// one, glab could read a first part with a dot as a host of its config: that is refused.
export function projectRef(project: string, host: string | undefined): string {
  if (!GITLAB_PROJECT_PATTERN.test(project)) throw new GlabError(`refusing to pass the project ${JSON.stringify(project)} to glab`);
  if (host) return `https://${host}/${project}`;
  if (project.split("/")[0]?.includes(".")) {
    throw new GlabError(`the project ${project} starts with a part that glab could read as a host; set FORGE_HOST in workflow.env`);
  }
  return project;
}

export async function listMrs(bin: string, project: string, branch: string, all: boolean, host: string | undefined, signal?: AbortSignal): Promise<MrItem[]> {
  const args = ["mr", "list", `--repo=${projectRef(project, host)}`, `--source-branch=${branch}`, "--per-page=100", "--output=json"];
  if (all) args.push("--all");
  const list = parseJson(await glab(bin, args, { host, signal }), "mr list");
  if (!Array.isArray(list)) throw new GlabError("glab mr list printed no list");
  return list as MrItem[];
}

const iidOf = (url: string): string => {
  const match = /\/-\/merge_requests\/(\d+)(?:[/?#]|$)/.exec(url);
  if (!match) throw new GlabError(`${url} is not the URL of a merge request`);
  return match[1] as string;
};

export async function findOpenMr(bin: string, project: string, branch: string, host: string | undefined, signal?: AbortSignal): Promise<string | null> {
  for (const item of await listMrs(bin, project, branch, false, host, signal)) {
    if (fromProjectItself(item, branch) && typeof item.web_url === "string" && MR_STATES[String(item.state)] === "open") return item.web_url;
  }
  return null;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// GitLab sets has_conflicts only once it has looked; until then detailed_merge_status, or merge_status of an older
// GitLab, is one of these.
const NOT_COMPUTED = new Set(["checking", "unchecked", "preparing", "approvals_syncing", "cannot_be_merged_recheck", "cannot_be_merged_rechecking"]);

// Facts of an open merge request. The names of the failed jobs and the state of the reviewers are not in mr view: one more
// call each, a GET, the first only when the pipeline failed. A call that fails, or a value of another form: not known.
// timeoutMs is for both calls together.
async function mrFacts(bin: string, project: string, view: MrItem, host: string | undefined, timeoutMs: number): Promise<ChangeFacts> {
  const signal = AbortSignal.timeout(timeoutMs);
  const read = async (path: string): Promise<{ name?: unknown; status?: unknown; allow_failure?: unknown; state?: unknown }[] | undefined> => {
    try {
      const list = parseJson(await glab(bin, readOnlyApiArgs(`projects/${encodeURIComponent(project)}/${path}?per_page=100`, host), { host, signal }), path);
      return Array.isArray(list) && list.every((item) => typeof item === "object" && item !== null) ? list : undefined;
    } catch {
      return undefined;
    }
  };
  const facts: ChangeFacts = {};
  if (view.has_conflicts === true || view.detailed_merge_status === "conflict") facts.mergeable = "conflict";
  else if (NOT_COMPUTED.has(String(view.detailed_merge_status ?? view.merge_status))) facts.mergeable = "unknown";
  else if (view.has_conflicts === false) facts.mergeable = "yes";
  if (isCount(view.user_notes_count)) facts.comments = view.user_notes_count;
  const reviewers = isCount(view.iid) ? await read(`merge_requests/${view.iid}/reviewers`) : undefined;
  if (reviewers !== undefined && reviewers.length < 100 && reviewers.every((r) => typeof r.state === "string")) facts.changes_requested = reviewers.filter((r) => r.state === "requested_changes").length;
  if (pipelineChecks(view.head_pipeline) === "failing" && isCount(view.head_pipeline?.id)) {
    const jobs = await read(`pipelines/${view.head_pipeline.id}/jobs`);
    const names = (jobs ?? []).filter((job) => job.allow_failure !== true && (job.status === "failed" || job.status === "canceled")).map((job) => job.name).filter((name) => typeof name === "string");
    if (names.length > 0) facts.failing_checks = names;
  }
  return facts;
}

// The merge request whose source is `branch` of `project` itself: the open one, else the newest (glab lists
// newest first). The list has no pipeline, so the chosen one is read again with mr view.
// factsTimeoutMs: also read the facts of an open one, in this time.
export async function mrStatus(bin: string, project: string, branch: string, host: string | undefined, factsTimeoutMs?: number): Promise<PrStatus | null> {
  const list = await listMrs(bin, project, branch, true, host);
  const ours = list.filter((item) => fromProjectItself(item, branch) && typeof item.iid === "number");
  if (ours.length === 0) {
    if (list.length > 0) {
      throw new GlabError(`${list.length} merge request(s) have the source branch ${branch}, but none of them comes from the branch of ${project} itself`);
    }
    return null;
  }
  const chosen = ours.find((item) => MR_STATES[String(item.state)] === "open") ?? (ours[0] as MrItem);
  const view = parseJson(
    await glab(bin, ["mr", "view", `--repo=${projectRef(project, host)}`, "--output=json", "--", String(chosen.iid)], { host }),
    "mr view",
  ) as MrItem;
  const state = MR_STATES[String(view.state)];
  if (state === undefined || typeof view.web_url !== "string") throw new GlabError(`glab mr view printed no known state or URL for !${String(chosen.iid)}`);
  return {
    url: view.web_url,
    state,
    checks: pipelineChecks(view.head_pipeline),
    ...(typeof view.target_branch === "string" ? { base_branch: view.target_branch } : {}),
    ...(state === "open" && factsTimeoutMs !== undefined ? { facts: await mrFacts(bin, project, view, host, factsTimeoutMs) } : {}),
  };
}

export interface MrInput {
  project: string;
  branch: string;
  base: string;
  title: string;
  body_file: string;
  draft?: boolean;
}

// The runner has pushed the branch already: --push=false, and never --fill. --head names the source project, so
// glab does not look for it in git remotes. A failed create leaves a recovery file with the title and the
// description in glab's config folder; the runner retries by itself and removes it.
export async function createMr(bin: string, input: MrInput, host: string | undefined): Promise<string> {
  const ref = projectRef(input.project, host);
  let out: string;
  try {
    out = await glab(
      bin,
      [
        "mr",
        "create",
        `--repo=${ref}`,
        `--head=${ref}`,
        `--source-branch=${input.branch}`,
        `--target-branch=${input.base}`,
        `--title=${input.title}`,
        `--description-file=${input.body_file}`,
        "--push=false",
        ...(input.draft === true ? ["--draft"] : []),
        "--yes",
      ],
      { host },
    );
  } catch (err) {
    removeRecoveryFile(process.env, input.project);
    throw err;
  }
  const url = [...out.matchAll(/https?:\/\/\S+\/-\/merge_requests\/\d+/g)].at(-1)?.[0];
  if (url) return url;
  const found = await findOpenMr(bin, input.project, input.branch, host);
  if (!found) throw new GlabError(`glab mr create printed no URL and no open merge request has the branch: ${out.trim().slice(0, 300)}`);
  return found;
}

// glab writes the title as given, so a draft loses its "Draft:" prefix unless --draft is passed too.
export async function editMr(bin: string, project: string, url: string, title: string, bodyFile: string, host: string | undefined, draft = false): Promise<void> {
  const keepDraft = draft ? ["--draft"] : [];
  await glab(bin, ["mr", "update", `--repo=${projectRef(project, host)}`, `--title=${title}`, `--description-file=${bodyFile}`, ...keepDraft, "--yes", "--", iidOf(url)], { host });
}

export async function readyMr(bin: string, project: string, url: string, host: string | undefined): Promise<void> {
  await glab(bin, ["mr", "update", `--repo=${projectRef(project, host)}`, "--ready", "--yes", "--", iidOf(url)], { host });
}

// glab reads a token from these variables first, then from the OS keyring, then from its config folder. The
// keyring is reached over the D-Bus session bus; an address that leads nowhere keeps it out of reach.
// OAUTH_TOKEN is a generic name, and it is hidden on every worker too.
export const GITLAB_CREDENTIALS: HiddenCredentials = {
  token_vars: ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"],
  config_dirs: ["GLAB_CONFIG_DIR"],
  home_dirs: [".config/glab-cli"],
  set_vars: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null" },
};

export function gitlabForge(bin: string, host: string | undefined): Forge | { error: string } {
  if (host !== undefined && !GITLAB_HOST_PATTERN.test(host)) return { error: `FORGE_HOST "${host}" is not a host name (host or host:port)` };
  return {
    name: "gitlab",
    project_pattern: GITLAB_PROJECT_PATTERN,
    project_hint: "group/name or group/subgroup/name",
    // glab never runs in the clone: see glab().
    findOpen: (project, branch, _cwd, signal) => findOpenMr(bin, project, branch, host, signal),
    create: (input) => createMr(bin, input, host),
    edit: (project, url, title, bodyFile, _cwd, draft) => editMr(bin, project, url, title, bodyFile, host, draft),
    ready: (project, url) => readyMr(bin, project, url, host),
    status: (project, branch, withFacts) => mrStatus(bin, project, branch, host, withFacts === true ? FACTS_TIMEOUT_MS : undefined),
  };
}
