import { ProtectionAnswer, forgeProjectOf, sameForgeProject, type ForgeProject, MAX_LOOKUP_ERROR, MAX_LOOKUP_TITLE, RevertBranch, changeRequestWords, type ChangeFacts, type Command, type RunnerFrame, type ServerFrame, WATCH_LIMITS } from "@brt/protocol";
import type { ForgeOptions, Tracker } from "../forge/adapters.ts";
import type { RunnerConfig } from "../config.ts";
import { githubHost } from "../forge/forge.ts";
import { CUT_NOTE } from "../forge/jira.ts";
import type { HubClient } from "../hub/hub-client.ts";
import type { RepoMap } from "../workspace/repos.ts";
import { originHost } from "../setup/preflight.ts";
import { forgeText } from "../forge/github-merge.ts";
import { readEffectiveOrigin, repoRemote } from "../workspace/repo-remote.ts";
import { GITLAB_READER_VERIFIED, ghApiGet, glabApiGet, readGithubProtection, readGitlabProtection, withDeadline } from "../forge/protection.ts";
import { type TicketRun, errorText, openedUrl, forgeOptions, type CommandResult, type TicketPlan } from "./run-state.ts";
import type { RunForges } from "./run-forge.ts";

const MAX_PROTECTION_WAITING = 8;
const MAX_LISTS_WAITING = 8;
const LIST_DEADLINE_MS = 45_000;

// The error text of a tracker read that found no such ticket: gh ("Could not resolve to an issue or pull request"),
// twg (NOT_FOUND, "does not exist") and HTTP 404. A missing CLI is not a missing ticket. Any other failure is reported
// as a failed read.
export const lookupNotFound = (text: string): boolean =>
  !/not installed|command not found/i.test(text) && /could not resolve to an issue|\bNOT_FOUND\b|does not exist|\b404\b|(issue|work ?item|ticket)\b[^\n]{0,40}\bnot found/i.test(text);

const COMMENTS = /<!--[\s\S]*?-->/g;
// Fenced blocks (an open one runs to the end), Jira code macros, preformatted HTML and inline code.
const CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*(\n[\s\S]*?)??(^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))|\{(code|noformat)[^}\n]*\}[\s\S]*?\{\4\}|<pre[\s>][\s\S]*?<\/pre>|`[^`\n]+`/gm;
// `* * *` and `- - -` draw a line.
const RULES = /^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/gm;
const LIST = /^ {0,3}([-*+]|\d{1,3}[.)])[ \t]+\S|^[ \t]*[•◦‣▪●][ \t]*\S|<li[\s/>]/m;
// Indented this far, a mark is a nested item or a line of code.
const DEEP_MARK = /^([ \t]{4,}|\t)([-*+]|\d{1,3}[.)])[ \t]+\S/m;

// What a person sees of the text: a template comment of GitHub is not shown, so it counts for nothing. A fact that is
// not sure is left out.
export function bodyFacts({ body, list }: { body: string; list?: boolean | "unsure" }): { body_chars?: number; body_list?: boolean } {
  const text = body.replace(COMMENTS, "").trim();
  const prose = text.replace(CODE, "").replace(RULES, "");
  const seen = list === true || LIST.test(prose) ? true : list === "unsure" || DEEP_MARK.test(prose) || text.endsWith(CUT_NOTE) ? undefined : false;
  return { ...(text.endsWith(CUT_NOTE) ? {} : { body_chars: [...text].length }), ...(seen === undefined ? {} : { body_list: seen }) };
}

export interface ForgeQuestionPorts extends RunForges {
  config: Pick<RunnerConfig, "machine_id">;
  repos: RepoMap;
  tools: { gh: string; glab: string };
  hub: Pick<HubClient, "send">;
  answer: (commandId: string, result: CommandResult) => void;
  tickets: ReadonlyMap<string, TicketRun>;
  workspaceName: () => string | null;
  trackerFor: (name: string | undefined, trackerOptions?: ForgeOptions) => Tracker | { error: string };
  planTicket: (command: Extract<Command, { type: "run.start"; kind: "ticket" }>) => TicketPlan | { error: string };
}

export function forgeQuestions(ports: ForgeQuestionPorts) {
  const { config, repos, tools, hub, answer, tickets, workspaceName, trackerFor, planTicket, runForge, repoForge, workflowForge, workflowInfo } = ports;

  // One forge call at a time: a hello can ask for many runs at once.
  let prQueue: Promise<void> = Promise.resolve();

  const baseWords = (now: string | undefined, base: string | undefined): Pick<Extract<RunnerFrame, { type: "pr.status" }>, "on_base" | "other_base"> =>
    now === undefined || base === undefined ? {} : now === base ? { on_base: true } : { other_base: forgeText(now, 100) };

  // The names of checks are text of the forge: cleaned, cut and counted before they leave the machine.
  const factWords = (facts: ChangeFacts | undefined): Pick<Extract<RunnerFrame, { type: "pr.status" }>, "facts"> => {
    if (facts === undefined) return {};
    const { failing_checks, ...rest } = facts;
    const names = [...new Set((failing_checks ?? []).map((name) => forgeText(name, WATCH_LIMITS.check_name)))].filter((name) => name !== "").slice(0, WATCH_LIMITS.checks);
    return { facts: { ...rest, ...(names.length > 0 ? { failing_checks: names } : {}) } };
  };

  // Read only and for final runs, so it needs no workspace, is not recorded and its result is not an event.
  function reportPr(commandId: string, command: Extract<Command, { type: "pr.status" }>): void {
    answer(commandId, { ok: true });
    const read = prQueue.then(async () => {
      const record = tickets.get(command.run_id)?.record;
      // A workspace run: the one repo with this project; the preparation refused the same project twice.
      const repo = record?.repos?.find((r) => r.project.toLowerCase() === command.repo.toLowerCase());
      if (record?.repos && (repo === undefined || openedUrl(repo) === undefined)) throw new Error(`run ${record.run_id} delivered no change request to ${command.repo}`);
      const forge = record ? await (repo ? repoForge(record, repo) : runForge(record)) : await workflowForge(command.repo);
      if ("error" in forge) throw new Error(forge.error);
      if (record && !record.repos && record.project !== command.repo) throw new Error(`run ${record.run_id} delivered to ${record.project}, not to ${command.repo}`);
      if (!forge.project_pattern.test(command.repo)) throw new Error(`forge project "${command.repo}" is not ${forge.project_hint}`);
      return { pr: await forge.status(command.repo, command.branch, command.facts), words: changeRequestWords(forge.name), base: (repo ?? (record?.repos ? undefined : record))?.base_branch };
    });
    prQueue = read.then(
      () => undefined,
      () => undefined,
    );
    const ofRevert = RevertBranch.safeParse(command.branch).success ? { branch: command.branch } : {};
    read.then(
      ({ pr, words, base }) => {
        const frame: RunnerFrame =
          pr === null
            ? { type: "pr.status", run_id: command.run_id, repo: command.repo, ...ofRevert, not_found: true, error: `no ${words.long} of ${command.repo} has the head ${command.branch}` }
            : { type: "pr.status", run_id: command.run_id, repo: command.repo, ...ofRevert, state: pr.state, ...(pr.checks === undefined ? { checks_unknown: pr.checks_unknown ?? "not_read" } : { checks: pr.checks }), url: pr.url, ...baseWords(pr.base_branch, base), ...(command.facts === true ? factWords(pr.facts) : {}) };
        hub.send(frame);
      },
      (err: unknown) => hub.send({ type: "pr.status", run_id: command.run_id, repo: command.repo, ...ofRevert, error: errorText(err) }),
    );
  }

  // The title of a ticket for the new-run form, before a run exists. The same checks and the same tracker as
  // the prepare stage of a ticket run, with the run.start the run would get; nothing is cloned, recorded or kept.
  async function lookupTicket(frame: Extract<ServerFrame, { type: "ticket.lookup" }>): Promise<void> {
    const reply = (answer: { title?: string; url?: string; body_chars?: number; body_list?: boolean; not_found?: true; error?: string }): void => {
      if (answer.error !== undefined) answer.error = answer.error.slice(0, MAX_LOOKUP_ERROR);
      hub.send({ type: "ticket.lookup", lookup_id: frame.lookup_id, ...answer });
    };
    try {
      const ticket = frame.key !== undefined ? { key: frame.key } : frame.number !== undefined ? { number: frame.number } : null;
      if (ticket === null) return reply({ error: "the lookup names no ticket" });
      const own = workspaceName();
      if (frame.workspace !== undefined && frame.workspace !== own) return reply({ error: `the workspace of machine ${config.machine_id} is "${own ?? "none"}", not "${frame.workspace}"` });
      const command: Extract<Command, { type: "run.start"; kind: "ticket" }> = { type: "run.start", kind: "ticket", run_id: frame.lookup_id, repo: frame.repo, ticket, limits: {} };
      if (frame.workspace !== undefined) command.workspace = frame.workspace;
      const found = await trackerOfRun(command);
      if ("error" in found) return reply({ error: found.error });
      const { plan, tracker } = found;
      let issue;
      try {
        issue = await tracker.read(plan.ticket);
      } catch (err) {
        const text = errorText(err);
        return reply(lookupNotFound(text) ? { not_found: true, error: text } : { error: `ticket ${tracker.label(plan.ticket)} could not be read: ${text}` });
      }
      const answer: { title: string; url?: string; body_chars?: number; body_list?: boolean } = { title: issue.title.slice(0, MAX_LOOKUP_TITLE), ...bodyFacts(issue) };
      if (issue.url && issue.url.length <= 2000) answer.url = issue.url;
      reply(answer);
    } catch (err) {
      reply({ error: errorText(err) });
    }
  }

  // The tracker a ticket run of this repo or workspace would read its ticket with.
  async function trackerOfRun(command: Extract<Command, { type: "run.start"; kind: "ticket" }>): Promise<{ plan: TicketPlan; tracker: Tracker } | { error: string }> {
    const plan = planTicket(command);
    if ("error" in plan) return { error: plan.error };
    const source = repos.get(plan.workflow.repos.find((repo) => repo.project === plan.project)?.alias ?? "");
    const host = plan.forge_host ?? (source === undefined ? undefined : ((await originHost(source)) ?? undefined));
    const tracker = plan.tracker.name === plan.forge.name ? trackerFor(plan.tracker_name, forgeOptions(host, plan.forge_host !== undefined ? "FORGE_HOST" : "origin")) : plan.tracker;
    return "error" in tracker ? { error: tracker.error } : { plan, tracker };
  }

  // One list at a time; the server sends a machine its next question after the answer to the one before.
  let listQueue: Promise<void> = Promise.resolve();
  let listsWaiting = 0;

  // For a schedule. Read only, for a repo of this runner; nothing is cloned, recorded or kept.
  function listTickets(frame: Extract<ServerFrame, { type: "ticket.list" }>): Promise<void> {
    const reply = (answer: Omit<Extract<RunnerFrame, { type: "ticket.list" }>, "type" | "list_id">): void => {
      if (answer.error !== undefined) answer.error = answer.error.slice(0, MAX_LOOKUP_ERROR);
      hub.send({ type: "ticket.list", list_id: frame.list_id, ...answer });
    };
    if (listsWaiting >= MAX_LISTS_WAITING) return Promise.resolve(reply({ error: "too many ticket lists wait on this runner" }));
    listsWaiting += 1;
    listQueue = listQueue.then(async () => {
      try {
        if (!repos.has(frame.repo)) return reply({ error: `machine ${config.machine_id} has no repo "${frame.repo}"` });
        const found = await trackerOfRun({ type: "run.start", kind: "ticket", run_id: frame.list_id, repo: frame.repo, ticket: { number: 1 }, limits: {} });
        if ("error" in found) return reply({ error: found.error });
        if (found.tracker.list === undefined) return reply({ error: `the ${found.tracker.name} tracker cannot list tickets` });
        const source = { project: found.plan.project, ticket_key: found.plan.ticket.ticket_key };
        const { tickets, truncated } = await found.tracker.list(source, frame.label, AbortSignal.timeout(LIST_DEADLINE_MS));
        reply({ tickets, ...(truncated ? { truncated } : {}) });
      } catch (err) {
        reply({ error: errorText(err) });
      } finally {
        listsWaiting -= 1;
      }
    });
    return listQueue;
  }

  // One read at a time, as the pr.status reads; a person can ask again, so a long line of waiting reads is refused.
  let protectionQueue: Promise<void> = Promise.resolve();
  let protectionWaiting = 0;

  // Only the server asks, for the bound project of an automatic delivery entry. The runner reads only when its own
  // origin of the alias is that project, so the target is never a value the server alone chose.
  function readProtection(frame: Extract<ServerFrame, { type: "forge.protection" }>): void {
    const reply = (answer: ProtectionAnswer): void => {
      const parsed = ProtectionAnswer.safeParse(answer);
      hub.send({ type: "protection.read", request_id: frame.request_id, ...(parsed.success ? parsed.data : { state: "unknown", reason: "answer_invalid" }) });
    };
    if (protectionWaiting >= MAX_PROTECTION_WAITING) return reply({ state: "unknown", reason: "busy" });
    protectionWaiting += 1;
    const read = protectionQueue.then(() => protectionOf(frame.repo, frame.project));
    protectionQueue = read.then(
      () => undefined,
      () => undefined,
    );
    read
      .then(reply, (err: unknown) => reply({ state: "unknown", reason: "failed", detail: errorText(err).slice(0, 300) }))
      .finally(() => {
        protectionWaiting -= 1;
      });
  }

  async function protectionOf(alias: string, project: ForgeProject): Promise<ProtectionAnswer> {
    const path = repos.get(alias);
    if (path === undefined) return { state: "unknown", reason: "not_this_repo" };
    const info = workflowInfo();
    const own = forgeProjectOf(repoRemote(alias, info, await readEffectiveOrigin(path)));
    if (own === null || !sameForgeProject(own, project)) return { state: "unknown", reason: "project_differs" };
    if (project.forge === "github") {
      const host = githubHost(project.host, info?.forge_host !== undefined ? "FORGE_HOST" : "origin");
      if ("error" in host) return { state: "unknown", reason: "failed", detail: host.error.slice(0, 300) };
      return withDeadline((get) => readGithubProtection(get, project.path), ghApiGet(tools.gh, host.host));
    }
    if (project.forge === "gitlab") {
      if (!GITLAB_READER_VERIFIED) return { state: "unknown", reason: "gitlab_not_verified" };
      return withDeadline((get) => readGitlabProtection(get, project.path), glabApiGet(tools.glab, project.host));
    }
    return { state: "unknown", reason: "other_forge" };
  }

  return { reportPr, lookupTicket, listTickets, readProtection };
}
