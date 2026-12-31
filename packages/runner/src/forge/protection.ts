import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTECTION_LIMITS, type ProtectionAnswer } from "@brt/protocol";
import { checkBranch, ghEnv } from "./forge.ts";
import { GITLAB_PROJECT_PATTERN, glabEnv } from "./gitlab.ts";

// Reads whether the default branch of a project is protected with at least one required check. Read only: every call
// is `<cli> api --method GET <endpoint>`, never with a field, a body or another method, and the endpoint is built here
// from a checked project and the forge's own default branch, never from text of a run.

// One answer of the forge. status: the HTTP status, 0 when the call gave none (the CLI is missing, timed out, the answer
// was too large). body: what the CLI printed on standard output. error: the CLI's own last line, for the detail.
export type ApiAnswer = { status: number; body: string; error?: string };
export type ApiGet = (endpoint: string) => Promise<ApiAnswer>;

const API_TIMEOUT_MS = 30_000;
export const MAX_ANSWER_BYTES = 1024 * 1024;
// GitHub returns at most 100 rules per page; a branch with that many is not read further.
const RULES_PAGE = 100;
const MAX_RULESETS = 10;

// Letters, digits, the unreserved marks and %-escapes, in "/"-separated parts, with an optional query of fixed words.
// No "{" or "}" (gh placeholders), no ":" (glab placeholders), no space, nothing that starts with "-".
// "user" alone is the login of the CLI.
// labels: the one value that is text of a person, percent encoded.
const PARAM = "(?:[a-z_]+=[a-z0-9_]+|labels=(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)";
const ENDPOINT = new RegExp(`^(?:user|(?:repos|projects)(?:/[A-Za-z0-9._~%-]+)+(?:\\?${PARAM}(?:&${PARAM})*)?)$`);

export function readOnlyApiArgs(endpoint: string, host?: string): string[] {
  if (!ENDPOINT.test(endpoint) || endpoint.length > 2000) throw new Error(`refusing to pass the endpoint ${JSON.stringify(endpoint)} to the forge CLI`);
  if (host !== undefined && !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/.test(host)) throw new Error(`refusing to pass the host ${JSON.stringify(host)} to the forge CLI`);
  return ["api", "--method", "GET", ...(host === undefined ? [] : [`--hostname=${host}`]), endpoint];
}

const lastLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? "";

function runApi(bin: string, args: string[], cwd: string, env: Record<string, string | undefined>): Promise<ApiAnswer> {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, env, timeout: API_TIMEOUT_MS, maxBuffer: MAX_ANSWER_BYTES, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      if (!err) return resolve({ status: 200, body: String(stdout) });
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return resolve({ status: 0, body: "", error: `${bin} is not installed` });
      if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ status: 0, body: "", error: `the answer was larger than ${MAX_ANSWER_BYTES / 1024} KB` });
      if (err.killed) return resolve({ status: 0, body: "", error: `no answer in ${API_TIMEOUT_MS / 1000} s` });
      const text = String(stderr);
      const status = /\(HTTP (\d{3})\)/.exec(text)?.[1] ?? /\b([45]\d\d)\b/.exec(text)?.[1];
      resolve({ status: status === undefined ? 0 : Number(status), body: String(stdout), error: lastLine(text) });
    });
  });
}

export function ghApiGet(bin: string, host: string): ApiGet {
  return (endpoint) => runApi(bin, readOnlyApiArgs(endpoint, host), tmpdir(), ghEnv(host));
}

// In an empty folder of its own, as every glab call: in a clone glab would read its remotes.
export function glabApiGet(bin: string, host: string | undefined): ApiGet {
  return async (endpoint) => {
    const args = readOnlyApiArgs(endpoint, host);
    const cwd = mkdtempSync(join(tmpdir(), "brt-glab-"));
    try {
      return await runApi(bin, args, cwd, glabEnv(process.env, host, tmpdir()));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

const clean = (text: string): string => {
  const plain = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();
  return plain.length <= PROTECTION_LIMITS.detail ? plain : `${plain.slice(0, PROTECTION_LIMITS.detail - 1)}…`;
};

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const unknown = (reason: string, detail?: string): ProtectionAnswer => {
  const answer: ProtectionAnswer = { state: "unknown", reason };
  if (detail !== undefined && detail !== "") answer.detail = clean(detail);
  return answer;
};

// A read that did not give a readable 200. The forge's message is kept as the detail, never the whole body.
function notRead(answer: ApiAnswer): ProtectionAnswer {
  const json = parse(answer.body);
  const message = isObject(json) && typeof json.message === "string" ? json.message : (answer.error ?? "");
  const status = answer.status === 0 ? "" : ` (HTTP ${answer.status})`;
  if (answer.status === 200) return unknown("unreadable", answer.body.trimStart().startsWith("<") ? "the answer was not JSON" : "the answer had another form");
  if (answer.status === 401 || answer.status === 403) return unknown("forge_refused", `${message}${status}`);
  if (answer.status === 404) return unknown("not_found", `${message}${status}`);
  return unknown("failed", `${message}${status}`);
}

// The default branch as the forge names it; null when it is not a name that can be passed on.
function branchOf(value: unknown): string | null {
  if (typeof value !== "string" || value.length > PROTECTION_LIMITS.branch) return null;
  try {
    return checkBranch(value);
  } catch {
    return null;
  }
}

const stringsOf = (value: unknown): string[] | null => (Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : null);

// What one source of rules says: the checks that bind this runner's login, the ones it may skip, and the ones the
// forge lists but does not enforce. Or a reason it cannot be read.
type Source = { binding: string[]; skippable: string[]; not_enforced: string[] } | { unknown: ProtectionAnswer };
const NONE: Source = { binding: [], skippable: [], not_enforced: [] };

function protectedAnswer(checks: readonly string[], branch: string): ProtectionAnswer {
  const names = [...new Set(checks)].map((name) => (name.length > PROTECTION_LIMITS.check ? `${name.slice(0, PROTECTION_LIMITS.check - 1)}…` : name));
  const answer: ProtectionAnswer = { state: "protected", required_checks: names.slice(0, PROTECTION_LIMITS.checks), branch };
  if (names.length > PROTECTION_LIMITS.checks) answer.checks_left_out = names.length - PROTECTION_LIMITS.checks;
  return answer;
}

const withBranch = (answer: ProtectionAnswer, branch: string): ProtectionAnswer => ({ ...answer, branch });

// Classic branch protection, from GET repos/{owner}/{repo}/branches/{branch}: `protection.enabled` and
// `protection.required_status_checks` with `enforcement_level` (off, non_admins, everyone), `contexts` and `checks`.
// `protected` is also true for a branch that only rulesets protect (measured: protected true, protection.enabled false),
// and the rulesets are read on their own, so the checks here count only with protection.enabled true.
// non_admins: an administrator may merge without the checks, so they bind this login only when the forge says it is no
// administrator of the repo.
async function classicRules(get: ApiGet, base: string, branch: string, admin: unknown): Promise<Source> {
  const answer = await get(`${base}/branches/${branch.split("/").map(encodeURIComponent).join("/")}`);
  if (answer.status !== 200) return { unknown: notRead(answer) };
  const json = parse(answer.body);
  if (!isObject(json) || json.name !== branch || typeof json.protected !== "boolean") return { unknown: notRead({ ...answer, status: 200 }) };
  if (!json.protected) return NONE;
  const enabled = isObject(json.protection) ? json.protection.enabled : undefined;
  if (enabled === false) return NONE;
  if (enabled !== true) return { unknown: unknown("unreadable", "the branch is protected, but it could not be read whether by branch protection") };
  const required = isObject(json.protection) ? json.protection.required_status_checks : undefined;
  if (!isObject(required)) return { unknown: unknown("unreadable", "the branch is protected, but its required checks could not be read") };
  const contexts = stringsOf(required.contexts);
  const checks = Array.isArray(required.checks) && required.checks.every((c) => isObject(c) && typeof c.context === "string") ? (required.checks as { context: string }[]).map((c) => c.context) : null;
  if (contexts === null || checks === null) return { unknown: unknown("unreadable", "the required checks of the branch had another form") };
  const names = [...contexts, ...checks];
  const level = required.enforcement_level;
  if (names.length === 0) return level === "off" || level === "non_admins" || level === "everyone" ? NONE : { unknown: unknown("unreadable", "the required checks had an unknown enforcement level") };
  if (level === "off") return { ...NONE, not_enforced: names };
  if (level === "everyone") return { ...NONE, binding: names };
  if (level === "non_admins") {
    if (admin === false) return { ...NONE, binding: names };
    if (admin === true) return { ...NONE, skippable: names };
    return { unknown: unknown("skip_unknown", "the checks do not bind administrators, and the forge did not say whether this login is one") };
  }
  return { unknown: unknown("unreadable", "the required checks had an unknown enforcement level") };
}

// Rulesets, from GET repos/{owner}/{repo}/rules/branches/{branch}: the active rules of every ruleset that applies to the
// branch. A rule of type required_status_checks names its checks in parameters.required_status_checks[].context. Whether
// this login may skip a ruleset comes from GET repos/{owner}/{repo}/rulesets/{id}: current_user_can_bypass "never".
async function rulesetRules(get: ApiGet, base: string, branch: string): Promise<Source> {
  const answer = await get(`${base}/rules/branches/${branch.split("/").map(encodeURIComponent).join("/")}?per_page=${RULES_PAGE}`);
  if (answer.status !== 200) return { unknown: { ...notRead(answer), reason: "rules_unreadable" } };
  const json = parse(answer.body);
  if (!Array.isArray(json)) return { unknown: notRead({ ...answer, status: 200 }) };
  const byRuleset = new Map<number, string[]>();
  for (const rule of json) {
    if (!isObject(rule) || typeof rule.type !== "string") return { unknown: unknown("unreadable", "a branch rule had another form") };
    if (rule.type !== "required_status_checks") continue;
    const list = isObject(rule.parameters) ? rule.parameters.required_status_checks : undefined;
    if (!Array.isArray(list) || !list.every((c) => isObject(c) && typeof c.context === "string")) return { unknown: unknown("unreadable", "a required check rule had another form") };
    if (!Number.isSafeInteger(rule.ruleset_id)) return { unknown: unknown("skip_unknown", "a required check rule named no ruleset") };
    const names = (list as { context: string }[]).map((c) => c.context);
    if (names.length > 0) byRuleset.set(rule.ruleset_id as number, [...(byRuleset.get(rule.ruleset_id as number) ?? []), ...names]);
  }
  if (byRuleset.size === 0) return json.length >= RULES_PAGE ? { unknown: unknown("too_many_rules") } : NONE;
  if (byRuleset.size > MAX_RULESETS) return { unknown: unknown("too_many_rules") };
  const source = { binding: [] as string[], skippable: [] as string[], not_enforced: [] as string[] };
  let doubt: ProtectionAnswer | undefined;
  for (const [id, names] of byRuleset) {
    const ruleset = await get(`${base}/rulesets/${id}`);
    const data = ruleset.status === 200 ? parse(ruleset.body) : undefined;
    const bypass = isObject(data) ? data.current_user_can_bypass : undefined;
    const enforcement = isObject(data) ? data.enforcement : undefined;
    if (enforcement === "evaluate" || enforcement === "disabled") source.not_enforced.push(...names);
    else if (enforcement !== "active") doubt ??= unknown("skip_unknown", ruleset.status === 200 ? "the ruleset did not say whether it is active" : notRead(ruleset).detail);
    else if (bypass === "never") source.binding.push(...names);
    else if (bypass === "always" || bypass === "pull_requests_only" || bypass === "exempt") source.skippable.push(...names);
    else doubt ??= unknown("skip_unknown", ruleset.status === 200 ? "the ruleset did not say whether this login may skip it" : notRead(ruleset).detail);
  }
  return source.binding.length === 0 && doubt !== undefined ? { unknown: doubt } : source;
}

// GitHub. Protected: at least one required check, of classic protection or of a ruleset, that this login cannot skip.
// Unprotected: both sources were read and give none. Anything else is unknown.
export async function readGithubProtection(get: ApiGet, project: string): Promise<ProtectionAnswer> {
  const parts = /^([\w.-]+)\/([\w.-]+)$/.exec(project);
  if (parts === null) return unknown("project_differs", "the project is not owner/name");
  const base = `repos/${encodeURIComponent(parts[1] as string)}/${encodeURIComponent(parts[2] as string)}`;
  const repo = await get(base);
  if (repo.status !== 200) return notRead(repo);
  const json = parse(repo.body);
  if (!isObject(json)) return notRead(repo);
  // A moved or renamed repo answers with a redirect that the CLI follows: the answer names the other project.
  if (typeof json.full_name !== "string" || json.full_name.toLowerCase() !== project.toLowerCase()) return unknown("answer_changed_project");
  const branch = branchOf(json.default_branch);
  if (branch === null) return unknown("branch_unknown");
  const admin = isObject(json.permissions) ? json.permissions.admin : undefined;
  const sources = [await classicRules(get, base, branch, admin), await rulesetRules(get, base, branch)];
  const known = sources.filter((s): s is Exclude<Source, { unknown: ProtectionAnswer }> => !("unknown" in s));
  const binding = known.flatMap((s) => s.binding);
  if (binding.length > 0) return protectedAnswer(binding, branch);
  const doubt = sources.find((s): s is { unknown: ProtectionAnswer } => "unknown" in s);
  if (doubt !== undefined) return withBranch(doubt.unknown, branch);
  if (known.some((s) => s.skippable.length > 0)) return { state: "unprotected", reason: "login_can_skip", branch };
  if (known.some((s) => s.not_enforced.length > 0)) return { state: "unprotected", reason: "checks_not_enforced", branch };
  return { state: "unprotected", reason: "no_required_check", branch };
}

export const GITLAB_PIPELINE_CHECK = "pipeline";

// The GitLab reader below follows GitLab's docs and was never run against a real instance; until it is, the runner
// answers "not known" for GitLab without asking the forge.
export const GITLAB_READER_VERIFIED = false;

// One overall deadline for all the calls of one read, below the server's wait, so a slow forge gives "not known: the
// forge did not answer in time" and not a silent "no answer".
export const PROTECTION_DEADLINE_MS = 45_000;

export async function withDeadline(read: (get: ApiGet) => Promise<ProtectionAnswer>, get: ApiGet, ms = PROTECTION_DEADLINE_MS): Promise<ProtectionAnswer> {
  const end = Date.now() + ms;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<ProtectionAnswer>((resolve) => {
    timer = setTimeout(() => resolve(unknown("timed_out")), ms);
  });
  const timed: ApiGet = (endpoint) => (Date.now() >= end ? Promise.resolve({ status: 0, body: "", error: "the overall deadline passed" }) : get(endpoint));
  try {
    const answer = await Promise.race([read(timed), late]);
    return Date.now() >= end ? unknown("timed_out") : answer;
  } finally {
    clearTimeout(timer);
  }
}

// GitLab, from the docs (not measured): GET projects/:id gives default_branch, only_allow_merge_if_pipeline_succeeds
// ("Pipelines must succeed") and allow_merge_on_skipped_pipeline; GET projects/:id/protected_branches/:name answers 200
// for a protected branch. Protected: the branch is protected and a merge needs a successful pipeline that is not
// skipped; the pipeline is then the one required check.
export async function readGitlabProtection(get: ApiGet, project: string): Promise<ProtectionAnswer> {
  if (!GITLAB_PROJECT_PATTERN.test(project)) return unknown("project_differs", "the project is not group/name");
  const base = `projects/${encodeURIComponent(project)}`;
  const answer = await get(base);
  if (answer.status !== 200) return notRead(answer);
  const json = parse(answer.body);
  if (!isObject(json)) return notRead(answer);
  if (typeof json.path_with_namespace !== "string" || json.path_with_namespace.toLowerCase() !== project.toLowerCase()) return unknown("answer_changed_project");
  const branch = branchOf(json.default_branch);
  if (branch === null) return unknown("branch_unknown");
  const pipelines = json.only_allow_merge_if_pipeline_succeeds;
  const skipped = json.allow_merge_on_skipped_pipeline;
  if (typeof pipelines !== "boolean") return withBranch(unknown("unreadable", "the project did not say whether a merge needs a successful pipeline"), branch);
  if (!pipelines) return { state: "unprotected", reason: "pipeline_not_required", branch };
  if (skipped === true) return { state: "unprotected", reason: "skipped_pipeline_allowed", branch };
  if (skipped !== false) return withBranch(unknown("unreadable", "the project did not say whether a skipped pipeline allows a merge"), branch);
  const protection = await get(`${base}/protected_branches/${encodeURIComponent(branch)}`);
  if (protection.status !== 200) {
    const why = notRead(protection);
    return withBranch(why.reason === "not_found" ? unknown("not_found", `the branch is not protected, or this login cannot see its protection${why.detail === undefined ? "" : `: ${why.detail}`}`) : why, branch);
  }
  const branchJson = parse(protection.body);
  if (!isObject(branchJson) || typeof branchJson.name !== "string") return withBranch(notRead(protection), branch);
  return protectedAnswer([GITLAB_PIPELINE_CHECK], branch);
}
