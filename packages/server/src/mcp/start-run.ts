import { AGENT_NAMES, AGENT_TITLES, AgentName, ChangeType, CreateRunRequest, DEFAULT_AGENT, MAX_TASK_TEXT, MAX_TASK_TITLE, PRESET_LIMITS, PROJECT_LIMITS, PickedRepos, RunMode, SETTINGS_LIMITS, TicketKey, WorkspaceName, findPreset, VERIFY_PRESET, defaultPresetOf, projectsHolding, type Run } from "@brt/protocol";
import { z } from "zod";
import { BY_SERVER, type AccessWho } from "../access/access-log.ts";
import { mcpTokenRow } from "../access/mcp-tokens.ts";
import { HttpError } from "../http-error.ts";
import { projectDefaultPreset } from "../orchestrator/default-preset.ts";
import type { McpTokenRow } from "../store/mcp-token-tables.ts";
import { TEXT_LIMITS, cleanText } from "./answer-text.ts";
import { NAME, evaluateLink, runLink, type ToolContext } from "./read-tools.ts";
import { mcpTool, type McpTool } from "./rpc.ts";

// The fields of POST /api/runs that a session may set. Left out, and refused: machine_id, labels and priority (where and
// how soon the run goes), allow_unfetched_base (a person agrees to that risk), follow_up_of (it goes on with a
// delivered change request) and branch.
const StartRunInput = z.strictObject(
  {
    kind: z.enum(["ticket", "prompt"]),
    // Stored with the run and shown by every list: a name, not a text.
    repo: z.string().regex(NAME, "repo is the name of a repo of list_targets").optional(),
    workspace: WorkspaceName.optional(),
    picked_repos: PickedRepos.optional(),
    project: z.string().max(PROJECT_LIMITS.id).optional(),
    ticket_number: z.number().int().positive().optional(),
    ticket_key: TicketKey.optional(),
    // TypedTask checks it again with the request. Its pattern is not for the schema of a tool: not every client reads \p.
    task: z
      .strictObject({ title: z.string().min(1).max(MAX_TASK_TITLE).describe("One line"), text: z.string().max(MAX_TASK_TEXT).optional() })
      .optional()
      .describe("Ticket runs, in place of ticket_number and ticket_key: a task in your own words, on one repo and not on a workspace. Nothing is pushed: after the approval a person downloads the change as a patch file"),
    change_type: ChangeType.optional(),
    instructions: z.string().optional().describe("Ticket runs: extra text for the agents"),
    prompt: z.string().max(SETTINGS_LIMITS.prompt).optional().describe("Prompt runs only. It ends with an answer: nothing is delivered and nothing is approved"),
    mode: RunMode.optional().describe("verify: read only, nothing is delivered"),
    verify_gates: z.literal(true).optional(),
    preset: z.string().max(PRESET_LIMITS.name).optional().describe("A preset id of list_targets. Left out: the default preset of the project"),
    model: z.string().max(100).optional().describe("A model of the agent. Without `agent` the run uses claude"),
    agent: AgentName.optional().describe("An agent id of list_targets. Its can_run says for which runs. Left out: claude when model is given, else the default agent when it can do this run, else claude. An agent that cannot do this kind of run is refused"),
    plan: z.literal(true, { error: "plan can only be true: MCP cannot turn off a plan step" }).optional().describe("Ticket runs: a person approves a plan in the web page before any code is written"),
    limits: z.strictObject({ max_cost_usd: z.number().positive().optional(), max_turns: z.number().int().positive().optional(), max_wall_ms: z.number().int().positive().optional() }).optional(),
  },
  { error: (issue) => (issue.code === "unrecognized_keys" ? `not allowed through MCP: ${issue.keys.join(", ")}. Such a run is started in the web page.` : undefined) },
);

// The check runs in the transaction that stores the run: the token still counts, and one start of this hour is taken.
function startedBy({ orchestrator }: ToolContext, token: string, row: McpTokenRow): AccessWho {
  return {
    ...BY_SERVER,
    through: "mcp",
    actor: { login: row.id, name: cleanText(row.user_name, TEXT_LIMITS.name), user: row.user_id },
    check: () => {
      const now = mcpTokenRow(orchestrator.store, token);
      if (now === null) throw new HttpError(401, "the token has ended");
      if (!orchestrator.store.takeMcpStart(now.id, now.runs_per_hour)) {
        throw new HttpError(429, `this token has started its ${now.runs_per_hour} runs of the last hour; try again later or use the web page`);
      }
    },
  };
}

// The default preset of any project that the run touches counts, so no choice of a session skips its plan step. A
// workspace run that picks no repo touches every repo of its workspace.
function projectAsksForPlan(orchestrator: ToolContext["orchestrator"], { repo, workspace, picked_repos, project }: z.infer<typeof StartRunInput>): boolean {
  const { settings } = orchestrator;
  const target = repo ?? workspace;
  if (target === undefined) return false;
  const all = (): string[] =>
    orchestrator
      .listMachines()
      .filter((m) => m.enabled && m.workspace === workspace)
      .flatMap((m) => m.workspace_repos ?? m.repos);
  const picked = picked_repos ?? (workspace === undefined ? undefined : all());
  const holding = projectsHolding({ repo: target, workspace, picked_repos: picked }, settings.projects);
  const named = settings.projects?.filter((p) => p.id === project) ?? [];
  return [...holding, ...named].some((p) => defaultPresetOf(p, settings.presets).plan === true);
}

export function startTool(context: ToolContext, token: string, row: McpTokenRow): McpTool {
  const { orchestrator, base } = context;
  const others = `Not exact for ${AGENT_NAMES.filter((name) => name !== DEFAULT_AGENT).map((name) => AGENT_TITLES[name]).join(", ")}`;
  return mcpTool({
    name: "start_run",
    description: `Start a ticket run (ticket_number, ticket_key, or task for a task in your own words) or a prompt run (prompt) on a repo or workspace of list_targets. Give exactly one of these four. It costs money: at most $${row.max_cost_usd} per run and ${row.runs_per_hour} runs per hour. ${others}: the limit is checked only after each turn, so a turn can go above it. It starts at once. Nothing of a ticket run is delivered until a person approves it in the web page. With plan true, a preset with a plan step, or a repo of a project whose default preset has one, a ticket run also waits for a person to approve a plan before it writes code; no tool can approve or answer it. A prompt run ends with an answer and has no approval. Returns at once with the run id and the link.`,
    readOnly: false,
    input: StartRunInput,
    call: (input) => {
      const subjects = [input.ticket_number, input.ticket_key, input.task, input.prompt].filter((given) => given !== undefined).length;
      if (subjects > 1) throw new HttpError(400, "give exactly one of ticket_number, ticket_key, task and prompt");
      if (input.task !== undefined && input.kind !== "ticket") throw new HttpError(400, "a task is for a run of the kind ticket");
      const settings = orchestrator.settings;
      const preset = input.preset !== undefined ? findPreset(input.preset, settings.presets) : projectDefaultPreset(settings, input);
      // A run that writes no code has no plan step.
      const planned = input.kind === "ticket" && input.mode !== "verify" && preset?.id !== VERIFY_PRESET.id && (preset?.plan === true || projectAsksForPlan(orchestrator, input));
      const asked = input.limits?.max_cost_usd;
      if (asked !== undefined && asked > row.max_cost_usd) throw new HttpError(400, `limits.max_cost_usd: this token allows at most $${row.max_cost_usd} per run`);
      const cost = asked ?? Math.min(preset?.max_cost_usd ?? row.max_cost_usd, row.max_cost_usd);
      // The same schema and the same function as POST /api/runs.
      const request = CreateRunRequest.safeParse({ ...input, ...(preset === undefined ? {} : { preset: preset.id }), ...(planned ? { plan: true } : {}), limits: { ...input.limits, max_cost_usd: cost } });
      if (!request.success) throw new HttpError(400, z.prettifyError(request.error));
      const run: Run = orchestrator.createRun(request.data, startedBy(context, token, row));
      return {
        run_id: run.id,
        state: run.state,
        link: runLink(base, run.id),
        ...(run.kind === "ticket" ? { evaluate_link: evaluateLink(base, run.id) } : {}),
        ...(run.preset === undefined ? {} : { preset: run.preset.id }),
        agent: run.agent ?? DEFAULT_AGENT,
        ...(run.plan === true ? { plan: true } : {}),
        cost_limit_usd: cost,
        ...(run.agent === undefined || run.agent === DEFAULT_AGENT ? {} : { cost_limit_note: `The limit is checked after each turn of ${AGENT_TITLES[run.agent]}, so the run can cost more than $${cost}.` }),
        runs_left_this_hour: Math.max(0, row.runs_per_hour - orchestrator.store.mcpStartsInLastHour(row.id)),
        next:
          run.kind === "ticket"
            ? `The run has started. ${run.plan === true ? "A person approves a plan in the web page before any code is written. " : ""}${run.task === undefined || run.mode === "verify" ? "Nothing is delivered until a person approves it in the web page." : "A person approves the change in the web page and downloads it there as a patch file. Nothing is pushed."} No tool can do it.`
            : "The run has started. A prompt run ends with an answer in the web page: nothing is delivered and there is nothing to approve.",
      };
    },
  });
}
