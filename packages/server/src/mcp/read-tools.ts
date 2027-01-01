import { AGENT_NAMES, AGENT_TITLES, BUILTIN_PRESETS, DEFAULT_AGENT, EXPERIMENTAL_AGENTS, agentProblem, agentRefusal, RunState, defaultPresetOf, checkScope, projectIdOf, runCost, type AgentRun, type EvidencePack, type Run } from "@brt/protocol";
import { z } from "zod";
import { HttpError } from "../http-error.ts";
import type { Orchestrator } from "../orchestrator/orchestrator.ts";
import type { McpTokenRow } from "../store/mcp-token-tables.ts";
import { webUrl } from "../runs/urls.ts";
import { TEXT_LIMITS, UNTRUSTED_NOTE, cleanText, untrusted } from "./answer-text.ts";
import { mcpTool, type McpTool } from "./rpc.ts";

// The states that the page "Needs you" lists.
const NEEDS_A_PERSON: ReadonlySet<RunState> = new Set(["needs_attention", "needs_input", "to_evaluate"]);
const LIST_DEFAULT = 20;
const LIST_MAX = 50;

// base: the address of the web pages, without a slash at the end.
export type ToolContext = { orchestrator: Orchestrator; base: string };

export const runLink = (base: string, id: string): string => `${base}/#/runs/${encodeURIComponent(id)}`;
export const evaluateLink = (base: string, id: string): string => `${runLink(base, id)}?tab=evaluate`;

// Names of repos come from workers and from requests. Only one that looks like a name is repeated as a fact.
export const NAME = /^[\w./-]{1,100}$/;
const names = (values: Iterable<string>): string[] => [...new Set(values)].filter((value) => NAME.test(value)).sort();

// What start_run takes, by the field that names it.
const RUN_SORTS: readonly (readonly [string, AgentRun])[] = [
  ["ticket", { kind: "ticket" }],
  ["task", { kind: "ticket", typed: true }],
  ["prompt", { kind: "prompt" }],
];

// Facts first; every text that a person did not choose from a list goes under untrusted_text.
function summary(run: Run, { orchestrator, base }: ToolContext) {
  const projects = orchestrator.settings.projects;
  return {
    id: run.id,
    kind: run.kind,
    state: run.state,
    needs_a_person: NEEDS_A_PERSON.has(run.state),
    // A run is in this state only in its plan step.
    ...(run.state === "needs_input" ? { plan_waits: true } : {}),
    ...(NAME.test(run.repo) ? { repo: run.repo } : {}),
    ...(run.workspace === undefined ? {} : { workspace: run.workspace }),
    project: projectIdOf(run, projects),
    ...(run.ticket === undefined ? {} : { ticket: run.ticket.key ?? run.ticket.number }),
    ...(run.task === undefined ? {} : { typed_task: true }),
    ...(run.stage === undefined ? {} : { stage: run.stage }),
    agent: run.agent ?? DEFAULT_AGENT,
    created_at: run.created_at,
    updated_at: run.updated_at,
    ...(run.started_by?.user === undefined ? {} : { started_by: run.started_by.user }),
    ...(run.started_through === undefined ? {} : { started_through: run.started_through }),
    ...(run.claimed_by === undefined ? {} : { claimed_by: run.claimed_by.user }),
    cost_estimate_usd: Number(runCost(run).toFixed(2)),
    ...(run.limits?.max_cost_usd === undefined ? {} : { cost_limit_usd: run.limits.max_cost_usd }),
    link: runLink(base, run.id),
    untrusted_text: untrusted({
      repo: [NAME.test(run.repo) ? undefined : run.repo, TEXT_LIMITS.name],
      ticket_title: [run.ticket_title ?? run.task?.title, TEXT_LIMITS.title],
      prompt: [run.prompt, TEXT_LIMITS.prompt],
      reason: [run.state === "queued" ? run.queued_reason : run.attention_reason, TEXT_LIMITS.reason],
    }),
  };
}

function pullRequests(run: Run) {
  const list =
    run.change_requests?.map((cr) => ({ repo: cr.repo, url: cr.url, state: cr.state, checks: cr.checks ?? (cr.checks_unknown === undefined ? undefined : "not known") })) ??
    (run.pr_url === undefined ? [] : [{ repo: undefined, url: run.pr_url, state: run.pr_state, checks: run.pr_checks ?? (run.pr_checks_unknown === undefined ? undefined : "not known") }]);
  // The path of a URL is free text of the worker.
  return list.flatMap(({ url, ...rest }) => (webUrl(url) === undefined ? [] : [{ ...rest, untrusted_text: untrusted({ url: [url, 300] }) }]));
}

function gates(pack: EvidencePack) {
  const scope = checkScope(pack.latest, pack.trees?.map((t) => t.repo));
  return {
    gates_configured: pack.gates_configured,
    // Never true where nothing was checked: the reader may be a program that looks at this field only.
    gates_passed: pack.gates_passed && scope !== "none",
    gates_checked: scope,
    fix_rounds: pack.fix_rounds,
    ...(pack.latest === undefined
      ? {}
      : {
          gate_round: pack.latest.round,
          gates: pack.latest.results.map((gate) => ({
            status: gate.status,
            required: gate.required,
            untrusted_text: untrusted({ repo: [gate.repo, TEXT_LIMITS.name], gate: [gate.gate_id, TEXT_LIMITS.name] }),
          })),
        }),
  };
}

export function readTools(context: ToolContext, token?: McpTokenRow): McpTool[] {
  const { orchestrator, base } = context;
  return [
    mcpTool({
      name: "list_runs",
      description: "The runs of BRT, newest first. needs_me true: only the runs that wait for a person. Gives facts; a person decides on a run in the web page only.",
      readOnly: true,
      input: z.strictObject({
        state: RunState.optional(),
        needs_me: z.boolean().optional(),
        repo: z.string().max(200).optional().describe("A repo or a workspace"),
        project: z.string().max(200).optional().describe("The id or the name of a project"),
        limit: z.number().int().min(1).max(LIST_MAX).optional(),
      }),
      call: ({ state, needs_me, repo, project, limit = LIST_DEFAULT }) => {
        const projects = orchestrator.settings.projects ?? [];
        const projectId = projects.find((p) => p.name === project)?.id ?? project;
        const found = orchestrator.store
          .listRuns()
          .filter(
            (run) =>
              (state === undefined || run.state === state) &&
              (needs_me !== true || NEEDS_A_PERSON.has(run.state)) &&
              (repo === undefined || run.repo === repo || run.workspace === repo || (run.workspace_repos ?? []).includes(repo)) &&
              (project === undefined || projectIdOf(run, projects) === projectId),
          );
        return { note: UNTRUSTED_NOTE, found: found.length, shown: Math.min(found.length, limit), runs: found.slice(0, limit).map((run) => summary(run, context)) };
      },
    }),
    mcpTool({
      name: "get_run",
      description: "One run: state, stage, why it waits, gate results, cost estimate, pull requests or the patch file of a typed task, and the links to its pages. No transcript, no diff and no patch.",
      readOnly: true,
      input: z.strictObject({ run_id: z.string().max(100) }),
      call: ({ run_id }) => {
        const run = orchestrator.store.getRun(run_id);
        if (run === undefined) throw new HttpError(404, "there is no run with this id");
        const waits = run.kind === "ticket" && (run.state === "to_evaluate" || run.state === "needs_attention");
        const pack = run.kind === "ticket" ? orchestrator.evidence(run.id) : undefined;
        const kept = pack?.kept;
        const patch = run.task !== undefined && run.mode !== "verify" ? " Nothing is pushed: after the approval the person downloads the change there as a patch file." : "";
        return {
          note: UNTRUSTED_NOTE,
          ...summary(run, context),
          ...(pack === undefined ? {} : gates(pack)),
          pull_requests: pullRequests(run),
          ...(waits ? { evaluate_link: evaluateLink(base, run.id), next: `A person evaluates the run on that page.${patch} No tool can do it.` } : {}),
          ...(kept === undefined
            ? {}
            : {
                patch_file: { bytes: kept.bytes, ...(kept.expires_at === undefined ? {} : { kept_until: kept.expires_at }) },
                next: "A person approved the change. It is a patch file and was not pushed: the person downloads it on the page of the link, with Download the change. No tool gives the file.",
              }),
          ...(run.state === "needs_input" ? { next: "A plan waits: a person reads it on the page of the link, and approves it, corrects it or stops the run. No tool can do it." } : {}),
        };
      },
    }),
    mcpTool({
      name: "list_targets",
      description: "The repos, workspaces, presets, projects and coding agents that a run can use.",
      readOnly: true,
      input: z.strictObject({}),
      call: () => {
        const machines = orchestrator.listMachines().filter((machine) => machine.enabled);
        const settings = orchestrator.settings;
        const workspaces = names(machines.flatMap((m) => (m.workspace !== undefined && m.capabilities.includes("workspace") ? [m.workspace] : [])));
        const isLocal = (repo: string): boolean => machines.every((m) => !m.repos.includes(repo) || m.local_repos?.includes(repo) === true);
        return {
          repos: names(machines.flatMap((m) => m.repos)),
          // Of repos: those that no forge has, so a run on one takes a task or a prompt and no ticket.
          local_repos: names(machines.flatMap((m) => m.local_repos ?? []).filter(isLocal)),
          workspaces: workspaces.map((name) => ({ name, repos: names(machines.filter((m) => m.workspace === name).flatMap((m) => m.workspace_repos ?? m.repos)) })),
          presets: [...BUILTIN_PRESETS, ...(settings.presets ?? [])].map((p) => ({ id: p.id, name: cleanText(p.name, TEXT_LIMITS.name), review: p.review, ...(p.plan === true ? { plan: true } : {}), ...(p.max_cost_usd === undefined ? {} : { max_cost_usd: p.max_cost_usd }) })),
          // default_preset: what start_run gives a ticket run of the project that names no preset.
          projects: (settings.projects ?? []).map((p) => ({ id: p.id, name: cleanText(p.name, TEXT_LIMITS.name), ...(p.default_preset === undefined ? {} : { default_preset: defaultPresetOf(p, settings.presets).id }) })),
          agents: AGENT_NAMES.map((id) => ({
            id,
            name: AGENT_TITLES[id],
            ...(id === (settings.default_agent ?? DEFAULT_AGENT) ? { default: true } : {}),
            ...(EXPERIMENTAL_AGENTS.includes(id) ? { experimental: true } : {}),
            can_run: RUN_SORTS.filter(([, run]) => agentRefusal(id, run) === null).map(([sort]) => sort),
            machines_ready: machines.filter((machine) => machine.online && agentProblem(id, machine) === null).length,
          })),
          machines_online: machines.filter((machine) => machine.online).length,
          ...(token === undefined || token.runs_per_hour === 0
            ? { start_run: "this token only reads" }
            : { start_run: { max_cost_usd: token.max_cost_usd, runs_per_hour: token.runs_per_hour, runs_left_this_hour: Math.max(0, token.runs_per_hour - orchestrator.store.mcpStartsInLastHour(token.id)) } }),
        };
      },
    }),
  ];
}
