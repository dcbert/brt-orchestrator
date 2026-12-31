import type { MergeMethod, ProtectionAnswer } from "@brt/protocol";
import { GITHUB_HOST, type HostSource, checksAccess, commentIssue, createPr, editPr, fetchIssue, findOpenPr, ghLogin, githubHost, prStatus, prWatch, readyPr, type Issue, type PrInput, type PrStatus } from "./forge.ts";
import { githubMerge, githubMergeState } from "./github-merge.ts";
import { GITLAB_CREDENTIALS, gitlabForge } from "./gitlab.ts";
import { gitlabMerge, gitlabMergeState } from "./gitlab-merge.ts";
import { listGithubIssues } from "./issue-list.ts";
import { checkJira, listJiraWorkItems } from "./jira-list.ts";
import { commentWorkItem, readWorkItem } from "./jira.ts";

export type ChangeRequestInput = PrInput;

// What a session or a gate must not see of a forge or tracker CLI.
export interface HiddenCredentials {
  // Dropped from the environment.
  token_vars: string[];
  // Every variable whose name starts with one of these is dropped too.
  env_prefixes?: string[];
  // Set to an empty folder, so the CLI finds no stored login.
  config_dirs: string[];
  // Set to these values, for a store that is neither a variable nor a folder (an OS keyring).
  set_vars?: Record<string, string>;
  // Folders under the home folder, relative to it, where the CLI keeps its login. The gate sandbox and the
  // session sandbox hide them.
  home_dirs?: string[];
}

export interface Forge {
  readonly name: string;
  // The shape of a project in REPOS of workflow.env, and its name in messages.
  readonly project_pattern: RegExp;
  readonly project_hint: string;
  // The URL of the open change request whose head is `branch` of `project` itself, or null.
  findOpen(project: string, branch: string, cwd: string, signal?: AbortSignal): Promise<string | null>;
  create(input: ChangeRequestInput, cwd: string): Promise<string>;
  // `url` is what findOpen returned. `draft`: the change request is a draft of this run and must stay one.
  edit(project: string, url: string, title: string, bodyFile: string, cwd: string, draft?: boolean): Promise<void>;
  // Marks the draft change request `url` ready for review; a change request that is not a draft stays as it is.
  // Absent: the forge cannot open drafts, and create ignores `draft`.
  ready?(project: string, url: string, cwd: string): Promise<void>;
  // The change request of `branch`: the open one, else the newest. Checks come from the CI of its head.
  // null only when the forge was read and no change request of any state has `branch` as its head; the server
  // then shows "not found" and asks less often. It throws when the forge cannot be read (not reachable, not
  // logged in, no such project) or when change requests have `branch` but none comes from `project` itself: that
  // is an error, kept apart from "not found".
  // withFacts: also the facts of an open one (ChangeFacts), with more calls; one that cannot be read in
  // FACTS_TIMEOUT_MS is not known. Only for the pr.status command that asks for them.
  status(project: string, branch: string, withFacts?: boolean): Promise<PrStatus | null>;
  // false: the login may not read the checks of this project. Absent for a forge without that limit.
  checksAccess?(project: string, signal?: AbortSignal): Promise<boolean>;
  // The merge step. Absent: this forge cannot merge here, and the step refuses.
  mergeState?(project: string, branch: string): MergeReader;
  // One merge call, bound to `sha`: the forge merges only while the head of the change request is that commit. Never
  // with administrator rights, never deleting a branch, never the forge's own automatic merge.
  merge?(project: string, change: ChangeRequestFacts, method: MergeMethod, sha: string): Promise<void>;
}

// The change request of the run branch as the forge shows it now. Every value is parsed strictly from the forge's answer;
// an answer that does not fit is a MergeReadError, never a guess.
export interface ChangeRequestFacts {
  // The web URL, checked to be a change request of the project on the forge's host.
  url: string;
  // The pull request number or the merge request iid.
  id: number;
  state: "open" | "merged" | "closed";
  draft: boolean;
  head_sha: string;
  base_branch: string;
  // conflict: the forge says it cannot be merged cleanly. unknown: the forge has not computed it yet.
  mergeable: "yes" | "conflict" | "unknown";
  // required: a review that the forge requires is missing or asks for changes.
  review: "ok" | "required";
  // The forge's own automatic merge is set on it.
  auto_merge: boolean;
  // A state of the forge that stops the merge for another reason than the checks of the merge step, in its own words.
  blocked?: string;
}

// The forge's checks on one commit: check runs and commit statuses (GitHub), or job statuses (GitLab), the latest of each.
export interface ForgeChecks {
  total: number;
  passed: number;
  pending: number;
  failed: number;
  // GitHub: check suites of the commit that have not completed, without the ignored ones. Counted apart: a suite is not a check, but while one
  // is queued or runs, the CI it stands for has not reported all its checks yet.
  suites_pending?: number;
  // GitHub: completed check suites whose conclusion is not success.
  suites_failed?: number;
  // GitHub: suites of apps that never report, which the step does not wait for. Absent when there is none.
  suites_ignored?: number;
}

export interface ChangedFile {
  path: string;
  // A renamed or copied file: the path it came from. Absent for a rename means the forge did not say.
  old_path?: string;
  renamed: boolean;
  changed_lines: number;
  // The forge shows no text diff for the file, so it may be binary (see the forge's adapter for how this is read).
  binary: boolean;
}

// The change from the base commit to the delivered commit as the forge lists it. complete false: the forge listed fewer
// files than the change has.
export interface ChangedFiles {
  files: ChangedFile[];
  complete: boolean;
}

export interface MergedCommit {
  sha: string;
  parents: string[];
  // Absent when the forge does not give the tree of a commit.
  tree?: string;
}

// An answer of the forge that could not be read, or a read that failed. Its message may hold forge text.
// A merge call the forge refused in words the runner recognises: nothing was merged by that call.
export class ForgeRefusedError extends Error {}

export class MergeReadError extends Error {}

// Every read the merge step makes, for one project and one run branch. All are reads: nothing here changes the forge.
export interface MergeReader {
  // The change request whose head is the branch of the project itself: the one with this number, or without a number the
  // open one, else the newest. null: none.
  changeRequest(number?: number): Promise<ChangeRequestFacts | null>;
  // The commit the base branch is at on the forge now.
  baseHead(branch: string): Promise<string>;
  // true when the base branch merges through a merge queue, where a merge call only queues the change request.
  // "unreadable": the forge does not let the runner's login read the branch rules (403, or not in the repo's plan).
  mergeQueue(branch: string): Promise<boolean | "unreadable">;
  protection(): Promise<ProtectionAnswer>;
  checks(sha: string): Promise<ForgeChecks>;
  changedFiles(base: string, head: string): Promise<ChangedFiles>;
  // Why the project does not merge with `method` (in plain words), or null when it does.
  methodProblem(method: MergeMethod): Promise<string | null>;
  // The merge commit of a change request that is merged now; null while it is not merged.
  mergedCommit(id: number): Promise<MergedCommit | null>;
  // Whether another login than the runner's own merged the change request, as the last changeRequest() read it. false: the
  // same login, or one of the two is not known. The login itself never leaves the adapter.
  mergedByOther(id: number): Promise<boolean>;
}

// TICKET_KEY and the number name the ticket. For a ticket named by a key such as PROJ-123, `key` is set, and
// ticket_key and number are its two parts.
export interface TicketRef {
  project: string;
  ticket_key: string;
  number: number;
  key?: string;
}

export type TicketList = { tickets: { number: number; url?: string; key?: string }[]; truncated: boolean };

// Where the tickets of a repo are: its project on the forge, and TICKET_KEY of workflow.env (the Jira project).
export type TicketSource = { project: string; ticket_key: string };

export interface Tracker {
  readonly name: string;
  // true when it can read a ticket named by a key. A run with a key is refused before any call otherwise.
  readonly reads_keys: boolean;
  // How messages name the ticket.
  label(ref: TicketRef): string;
  // signal: aborted when the run is stopped or the runner shuts down; the read then fails at once.
  read(ref: TicketRef, signal?: AbortSignal): Promise<Issue>;
  // Returns the link of the new comment when the CLI reports one. An error with not_sent true says that no request
  // reached the tracker; any other error may come after the comment was written.
  comment(ref: TicketRef, bodyFile: string): Promise<string | null>;
  // The open tickets with the label, the oldest first. A read only. Absent: the tracker cannot list.
  list?(source: TicketSource, label: string, signal?: AbortSignal): Promise<TicketList>;
  // A read that needs no ticket and fails without a working login. Absent: the tracker has none, so only a ticket
  // read can show that the login works.
  // note: a run can start, and something of the tracker does not work. no_project: the tracker answered that the project
  // is not there; otherwise it could not tell.
  login?(ticket_key: string): Promise<{ note: string; no_project: boolean } | null>;
}

// Paths of the CLIs the adapters call.
export interface AdapterTools {
  gh: string;
  // Defaults to "twg" on PATH.
  twg?: string;
  // Defaults to "glab" on PATH.
  glab?: string;
}

// Where the forge is: FORGE_HOST of workflow.env, else the host of the repo's origin URL.
export interface ForgeOptions {
  host?: string;
  // Where host came from. Absent: the origin URL or a run record, which GitHub checks before it uses the host.
  host_source?: HostSource;
}

interface Adapter<T> {
  credentials: HiddenCredentials;
  create(tools: AdapterTools, options: ForgeOptions): T | { error: string };
}

const GITHUB_CREDENTIALS: HiddenCredentials = {
  token_vars: ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"],
  env_prefixes: [],
  config_dirs: ["GH_CONFIG_DIR"],
  home_dirs: [".config/gh"],
};

// twg: TWG_TOKEN, TWG_USER, TWG_SITE and TWG_PROFILE are documented; the binary reads more TWG_ variables.
// TWG_CONFIG_DIR moves the folder of auth.conf, which is ~/.config/twg by default.
const JIRA_CREDENTIALS: HiddenCredentials = {
  token_vars: ["TWG_TOKEN", "TWG_USER", "TWG_SITE", "TWG_PROFILE"],
  env_prefixes: ["TWG_"],
  config_dirs: ["TWG_CONFIG_DIR"],
  home_dirs: [".config/twg"],
};

// host: as githubHost gives it.
export function githubForge(bin: string, host: string = GITHUB_HOST): Forge {
  return {
    name: "github",
    project_pattern: /^[\w.-]+\/[\w.-]+$/,
    project_hint: "owner/name",
    findOpen: (project, branch, cwd, signal) => findOpenPr(bin, project, branch, cwd, host, signal),
    create: (input, cwd) => createPr(bin, input, cwd, host),
    edit: (project, url, title, bodyFile, cwd) => editPr(bin, project, url, title, bodyFile, cwd, host),
    ready: (project, url, cwd) => readyPr(bin, project, url, cwd, host),
    status: (project, branch, withFacts) => (withFacts === true ? prWatch : prStatus)(bin, project, branch, host),
    checksAccess: (project, signal) => checksAccess(bin, project, host, signal),
    mergeState: (project, branch) => githubMergeState(bin, host, project, branch),
    merge: (project, change, method, sha) => githubMerge(bin, host, project, change, method, sha),
  };
}

const KEY_NOT_READ = (key: string): string => `the GitHub tracker names issues by number and cannot read the ticket key ${key}`;

export function githubTracker(bin: string, host: string = GITHUB_HOST): Tracker {
  return {
    name: "github",
    reads_keys: false,
    label: (ref) => ref.key ?? `${ref.project}#${ref.number}`,
    read: async (ref, signal) => {
      if (ref.key !== undefined) throw new Error(KEY_NOT_READ(ref.key));
      return fetchIssue(bin, ref.project, ref.number, host, signal);
    },
    comment: async (ref, bodyFile) => {
      if (ref.key !== undefined) throw new Error(KEY_NOT_READ(ref.key));
      await commentIssue(bin, ref.project, ref.number, bodyFile, host);
      return null;
    },
    list: ({ project }, label, signal) => listGithubIssues(bin, host, project, label, signal),
    login: async () => {
      await ghLogin(bin, host);
      return null;
    },
  };
}

const NUMBER_NOT_READ = (ref: TicketRef): string =>
  `the Jira tracker reads tickets named by a key such as PROJ-123, not the issue number ${ref.number}`;

export function jiraTracker(bin: string): Tracker {
  return {
    name: "jira",
    reads_keys: true,
    label: (ref) => ref.key ?? `${ref.ticket_key}-${ref.number}`,
    read: async (ref, signal) => {
      if (ref.key === undefined) throw new Error(NUMBER_NOT_READ(ref));
      return readWorkItem(bin, ref.key, signal);
    },
    comment: async (ref, bodyFile) => {
      if (ref.key === undefined) throw new Error(NUMBER_NOT_READ(ref));
      return commentWorkItem(bin, ref.key, bodyFile);
    },
    list: ({ ticket_key }, label, signal) => listJiraWorkItems(bin, ticket_key, label, signal),
    login: (ticket_key) => checkJira(bin, ticket_key),
  };
}

function onGithubHost<T>(options: ForgeOptions, make: (host: string) => T): T | { error: string } {
  const host = githubHost(options.host, options.host_source);
  return "error" in host ? host : make(host.host);
}

function withGitlabMerge(forge: Forge | { error: string }, bin: string, host: string | undefined): Forge | { error: string } {
  if ("error" in forge) return forge;
  return {
    ...forge,
    mergeState: (project, branch) => gitlabMergeState(bin, host, project, branch),
    merge: (project, change, method, sha) => gitlabMerge(bin, host, project, change, method, sha),
  };
}

export const DEFAULT_FORGE = "github";
export const DEFAULT_TRACKER = "github";

const FORGES: Record<string, Adapter<Forge>> = {
  github: { credentials: GITHUB_CREDENTIALS, create: (tools, options) => onGithubHost(options, (host) => githubForge(tools.gh, host)) },
  gitlab: { credentials: GITLAB_CREDENTIALS, create: (tools, options) => withGitlabMerge(gitlabForge(tools.glab ?? "glab", options.host), tools.glab ?? "glab", options.host) },
};

const TRACKERS: Record<string, Adapter<Tracker>> = {
  github: { credentials: GITHUB_CREDENTIALS, create: (tools, options) => onGithubHost(options, (host) => githubTracker(tools.gh, host)) },
  jira: { credentials: JIRA_CREDENTIALS, create: (tools) => jiraTracker(tools.twg ?? "twg") },
};

export const TRACKER_NAMES: readonly string[] = Object.keys(TRACKERS);

function pick<T>(kind: string, table: Record<string, Adapter<T>>, name: string, tools: AdapterTools, options: ForgeOptions = {}): T | { error: string } {
  const adapter = Object.hasOwn(table, name) ? table[name] : undefined;
  if (!adapter) return { error: `${kind} "${name}" of workflow.env is not supported (${Object.keys(table).join(", ")})` };
  return adapter.create(tools, options);
}

export const createForge = (name: string | undefined, tools: AdapterTools, options: ForgeOptions = {}): Forge | { error: string } =>
  pick("FORGE", FORGES, name ?? DEFAULT_FORGE, tools, options);

// options: the host of the forge, when the tracker is on the same system (GitHub issues of a GitHub forge).
export const createTracker = (name: string | undefined, tools: AdapterTools, options: ForgeOptions = {}): Tracker | { error: string } =>
  pick("TRACKER", TRACKERS, name ?? DEFAULT_TRACKER, tools, options);

// The GitHub tracker reads issues on GitHub. Next to another forge it would read an issue of another project with
// the same owner/name there, and a session would implement it.
export function trackerRefusal({ forge, tracker, tracker_conflict }: { forge?: string; tracker?: string; tracker_conflict?: string }): string | null {
  if (tracker_conflict !== undefined) return tracker_conflict;
  const forgeName = forge ?? DEFAULT_FORGE;
  if ((tracker ?? DEFAULT_TRACKER) !== "github" || forgeName === "github") return null;
  return `the GitHub tracker reads issues on GitHub, and FORGE of workflow.env is ${forgeName}: set BRT_TRACKER=jira in the env file of the runner to read tickets on this worker`;
}

// Hidden from every session and gate, whatever the worker uses: a login of any known CLI stays out of reach.
export const HIDDEN_CREDENTIALS: Required<HiddenCredentials> = (() => {
  const all = [...Object.values(FORGES), ...Object.values(TRACKERS)].map((adapter) => adapter.credentials);
  return {
    token_vars: [...new Set(all.flatMap((c) => c.token_vars))],
    env_prefixes: [...new Set(all.flatMap((c) => c.env_prefixes ?? []))],
    config_dirs: [...new Set(all.flatMap((c) => c.config_dirs))],
    home_dirs: [...new Set(all.flatMap((c) => c.home_dirs ?? []))],
    set_vars: Object.assign({}, ...all.map((c) => c.set_vars ?? {})) as Record<string, string>,
  };
})();
