import { GateResult, REVERT_STEPS, checkScope, uncheckedReasons, onlyTooLarge, type CheckScope, changeRequestWords, deliveryCommandId, mergeCodeText, deliveryLink, emptyDeliveryClaims, foldDeliveryClaims, isAutomaticDecision, originMayWrite, type DiffFile, type DecisionAnswer, type EvaluationDecision, type Finding, type PlanAnswer, type PlanDecision, type GateVerdict, type ReviewReport, type RunState, type SessionReport, type Stage, gateKey } from "@brt/protocol";
import { agentProgram, otherAgent } from "../agents/title.ts";
import { actorText } from "../auto-delivery/settings-model.ts";
import { byPerson } from "../people/model.ts";
import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";
import { webUrl } from "../format.ts";
import { takeRaw } from "./raw-report.ts";
import { activityOf } from "../graph/activity.ts";
import type { ActivityClass } from "../graph/model.ts";

export type ToolStatus = "running" | "ok" | "error" | "denied" | "abandoned";
export type AgentStatus = "running" | "completed" | "failed" | "stopped";

export type TranscriptItem =
  | {
      kind: "session";
      key: string;
      model: string;
      cwd: string;
      permissionMode: string;
      // The program of the session, such as Claude Code, and its version.
      program: string;
      version: string | undefined;
      // Ticket runs: the stage the session works for.
      stage: Stage | undefined;
      readOnly: boolean;
    }
  // Events of an earlier session follow events of another one, for example the implement session after a review.
  | { kind: "session_resume"; key: string; stage: Stage | undefined }
  | { kind: "session_end"; key: string; outcome: string; reason: string | undefined }
  // stage: the stage it was sent in.
  | { kind: "user"; key: string; text: string; source: "human" | "orchestrator"; ts: string; stage?: Stage }
  | { kind: "assistant"; key: string; text: string; ts: string }
  | {
      kind: "tool";
      key: string;
      toolUseId: string;
      name: string;
      activity: ActivityClass;
      input: unknown;
      summary: string;
      status: ToolStatus;
      // The policy reason when the runner refused the call.
      deniedReason: string | undefined;
      output: string | undefined;
      truncated: boolean;
      startedAt: string | undefined;
      // From tool.started to tool.finished; undefined while it runs or when one of the two is missing.
      durationMs: number | undefined;
    }
  | {
      kind: "agent";
      key: string;
      agentId: string;
      agentType: string;
      description: string | undefined;
      status: AgentStatus;
      lastMessage: string | undefined;
      items: TranscriptItem[];
    }
  | {
      kind: "turn";
      key: string;
      outcome: string;
      summary: string | undefined;
      numTurns: number | undefined;
      durationMs: number | undefined;
      costUsd: number | undefined;
    }
  | { kind: "state"; key: string; state: RunState; reason: string | undefined; by?: string }
  | { kind: "workspace"; key: string; path: string; repo: string; baseRef: string; baseSha: string; fetched: boolean; baseDate?: string | undefined }
  // origin: who wrote the line. A runner's text can copy a line of the server word for word.
  | { kind: "log"; key: string; level: "info" | "warn" | "error"; message: string; origin: "runner" | "orchestrator" }
  // The server refused events of one type from the runner: one item per type, with the latest count.
  | { kind: "refusal"; key: string; type: string; count: number; firstAt: string; lastAt: string }
  // A denial that names no tool call, for example a shell command of a skill.
  | { kind: "denied"; key: string; name: string; reason: string }
  | { kind: "unknown"; key: string; type: string }
  | { kind: "ticket"; key: string; repo: string; number: number; title: string; url: string | undefined; labels: string[]; ticketKey: string }
  | { kind: "setup"; key: string; cmd: string; ok: boolean; exitCode: number | null; durationMs: number; outputTail: string }
  // gaps: why a gate that does not block checked nothing, without those that are broken on the base commit.
  // unchecked: a gates stage or round of a repo with no gates, which checked nothing.
  | { kind: "stage"; key: string; stage: Stage; round: number | undefined; outcome: "started" | "passed" | "failed" | "skipped"; reason: string | undefined; unchecked?: boolean; scope?: CheckScope | undefined; overSize?: boolean; messageBy?: string; ts: string }
  | { kind: "gate"; key: string; result: GateResult }
  | { kind: "no_gates"; key: string }
  | { kind: "verdict"; key: string; round: number; passed: boolean; verdicts: GateVerdict[]; unchecked: boolean; scope: CheckScope; gaps: string[]; uncompared: string[] }
  | { kind: "diff"; key: string; round: number; files: DiffFile[]; truncated: boolean; repo: string | undefined; patch: string }
  // raw: the JSON it was read from, taken out of the last message of the agent, so it is on the page once.
  // revision counts the reports of the run: a fix round sends the report again.
  | { kind: "report"; key: string; report: SessionReport | undefined; problem: string | undefined; revision: number; raw?: string }
  | { kind: "review"; key: string; review: ReviewReport | undefined; blockers: Finding[]; problem: string | undefined; unused?: number | undefined; raw?: string }
  | { kind: "evaluation"; key: string; decision: EvaluationDecision; text: string | undefined; override: boolean; overSize?: boolean; branch?: string | undefined; disputes?: number[] | undefined; by: string }
  | { kind: "decision_answer"; key: string; decision: string; answer: DecisionAnswer; text: string | undefined; by: string }
  | { kind: "cost_limit"; key: string; from: number | undefined; to: number; spent: number; by: string }
  | { kind: "plan"; key: string; text: string; toRead: boolean; raw?: string }
  | { kind: "plan_decision"; key: string; number: number; decision: PlanDecision; text: string | undefined; answers: PlanAnswer[]; by: string }
  | { kind: "branch_push_requested"; key: string; by: string }
  | { kind: "branch_pushed"; key: string; ok: boolean; error: string | undefined }
  | { kind: "memory_served"; key: string; stage: string; count: number; asked?: { query: string | undefined } }
  | { kind: "constraints_fixed"; key: string; count: number; unread: boolean; unlisted: boolean }
  | { kind: "delivery_decided"; key: string; wouldQualify: boolean; shadow: boolean }
  | {
      kind: "delivery";
      key: string;
      ok: boolean;
      branch: string;
      // The change request link, only when it is one of the run's own project (or unchecked, when the server cannot
      // check a link of the run); a refused link is the runner's text in refusedUrl.
      prUrl: string | undefined;
      refusedUrl: string | undefined;
      commitSha: string | undefined;
      failedStep: string | undefined;
      error: string | undefined;
      // The runner stopped it because of what a person did to the change request.
      stopped: boolean;
      // It came after the server had stopped to wait for it.
      late?: true;
      // The forge of the run (workspace.prepared before it); undefined means GitHub.
      forge: string | undefined;
    }
  // A runner's delivery result outside the deliver stage of the server: not a delivery, and the server did not count it.
  | { kind: "delivery_claim"; key: string; branch: string }
  // late: the server had asked for a merge, but did not wait for this answer (any more).
  | { kind: "merge_claim"; key: string; state: string; late: boolean }
  | { kind: "stop_requested"; key: string; by: string }
  | { kind: "stop_taken_back"; key: string }
  | { kind: "looked_at"; key: string; who: string; note: string | undefined }
  // The revert of an automatic delivery. text: words of this page. detail: text of the runner or the server.
  | { kind: "revert"; key: string; person: boolean; text: string; detail?: string | undefined; url?: string | undefined }
  | { kind: "merge_requested"; key: string; repos?: number }
  // repo: set when the server asked for several repos; each one has its own line. It is the project on the forge.
  | { kind: "merge_result"; key: string; state: string; code: string | undefined; repo?: string; forge?: string | undefined; other_base?: string | undefined; late?: true }
  | { kind: "base_merge_requested"; key: string; base: string }
  // counted: the answer to the last base merge the server asked for.
  | { kind: "base_merge_result"; key: string; ok: boolean; code: string | undefined; commit: string | undefined; counted: boolean }
  | { kind: "ticket_comment"; key: string; ok: boolean; ticket: string; url: string | undefined; error: string | undefined; forge: string | undefined };

function revertMergeWords(state: string | undefined, code: string | undefined, forge: string | undefined): string {
  if (state === "refused" && forge === "merged") return "The runner did not merge the revert: it was merged on the forge already.";
  if (state === "refused" && forge === "closed") return "The runner did not merge the revert: it was closed on the forge without a merge.";
  if (state === "merged") return code === undefined ? "The runner reported that the revert is merged." : `The runner reported that the revert is merged, but not as expected: ${mergeCodeText(code)}.`;
  if (state === "waiting") return `The revert is not merged yet: ${mergeCodeText(code)}.`;
  if (state === "refused") return `The runner did not merge the revert: ${mergeCodeText(code)}.`;
  return "The runner cannot tell whether the revert is merged. Check it on the forge.";
}

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;
type AgentItem = Extract<TranscriptItem, { kind: "agent" }>;

const SUMMARY_KEYS = ["command", "file_path", "target_file", "path", "pattern", "url", "query", "description", "prompt", "skill", "target_directory"];

export function summarizeToolInput(name: string, input: unknown): string {
  if (typeof input === "string") return firstLine(input);
  if (typeof input !== "object" || input === null) return "";
  const record = input as Record<string, unknown>;
  if (name === "Grep" && typeof record.pattern === "string") {
    const where = typeof record.path === "string" ? ` in ${record.path}` : "";
    return firstLine(`${record.pattern}${where}`);
  }
  for (const key of SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return firstLine(value);
  }
  const first = Object.values(record).find((v) => typeof v === "string");
  return typeof first === "string" ? firstLine(first) : "";
}

function firstLine(text: string, max = 160): string {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const SESSION_EVENTS: ReadonlySet<string> = new Set([
  "session.started",
  "session.ended",
  "turn.ended",
  "agent.started",
  "agent.ended",
  "message.user",
  "message.assistant",
  "tool.started",
  "tool.finished",
  "policy.denied",
]);

export function buildTranscript(events: readonly FeedEvent[]): TranscriptItem[] {
  const root: TranscriptItem[] = [];
  let forge: string | undefined;
  const claims = emptyDeliveryClaims();
  let prepareOpen = false;
  const agents = new Map<string, AgentItem>();
  const tools = new Map<string, ToolItem>();
  const sorted = [...events].sort((a, b) => a.cursor - b.cursor);

  const containerFor = (agentId: string | null): TranscriptItem[] => {
    if (agentId === null) return root;
    return agentFor(agentId, null).items;
  };

  const agentFor = (agentId: string, parentId: string | null): AgentItem => {
    const existing = agents.get(agentId);
    if (existing) return existing;
    const agent: AgentItem = {
      kind: "agent",
      key: `agent-${agentId}`,
      agentId,
      agentType: "subagent",
      description: undefined,
      status: "running",
      lastMessage: undefined,
      items: [],
    };
    agents.set(agentId, agent);
    containerFor(parentId).push(agent);
    return agent;
  };

  const newTool = (key: string, toolUseId: string, name: string, input: unknown, startedAt: string | undefined): ToolItem => ({
    kind: "tool",
    key,
    toolUseId,
    name,
    activity: activityOf(name),
    input,
    summary: summarizeToolInput(name, input),
    status: "running",
    deniedReason: undefined,
    output: undefined,
    truncated: false,
    startedAt,
    durationMs: undefined,
  });

  const toolAgent = new Map<string, string | null>();
  // owner undefined: every open call; otherwise only the calls of that agent (null = main).
  const settleOpenWork = (agentsToo: boolean, owner: string | null | undefined) => {
    for (const [id, tool] of tools) {
      if (tool.status === "running" && (owner === undefined || toolAgent.get(id) === owner)) tool.status = "abandoned";
    }
    if (agentsToo) for (const agent of agents.values()) if (agent.status === "running") agent.status = "stopped";
  };

  const sessionStage = new Map<string, Stage | undefined>();
  let currentSession: string | null = null;
  // A session watched through hooks has no assistant text but the last one, given with turn.ended.
  let mainSpokeThisTurn = false;
  let currentStage: Stage | undefined;
  let reports = 0;
  let warnedNoGates = false;
  let deliverOpen = false;
  let deliveries = 0;
  let deliveryAnswered = false;
  // The runner has seen delivery commands up to this number, and the server counts on above it.
  let deliveriesSeen = 0;
  type MergeAsked = { command: string; targets: { repo: string; commit: string }[]; open: boolean; answered: boolean; shown: string | undefined };
  // The last command of each merge: its first answer counts also when it comes late.
  const mergesAsked = new Map<string, MergeAsked>();
  let baseMergeAsked: string | undefined;
  let mergeAsked = null as MergeAsked | null;
  // The last revert of the run, or of each repo of a workspace run.
  type RevertAsked = { command: string; repo: string | undefined; merge: string | undefined; project: string | undefined; shown: string | undefined };
  const revertsAsked = new Map<string, RevertAsked>();
  const revertAskedBy = (command: string) => [...revertsAsked.values()].find((r) => r.command === command);
  const inRepo = (asked: RevertAsked | undefined): string => (asked?.repo === undefined ? "" : `Repo ${asked.repo}: `);
  const refusals = new Map<string, Extract<TranscriptItem, { kind: "refusal" }>>();
  const unchecked = new Set<number>();
  const roundResults = new Map<number, GateResult[]>();
  // Rounds that failed only because of the size of the change.
  const overSize = new Set<number>();
  let lastRound: number | undefined;
  const scopes = new Map<number, CheckScope>();
  // Gates whose baseline could not run.
  const notOnBase = new Set<string>();
  // Marks a switch back to a session that started earlier, so every item reads under the right header.
  const enterSession = (sessionId: string | null, key: string) => {
    if (sessionId === null || sessionId === currentSession) return;
    if (currentSession !== null && sessionStage.has(sessionId)) root.push({ kind: "session_resume", key: `${key}-resume`, stage: sessionStage.get(sessionId) });
    currentSession = sessionId;
  };

  for (const stored of sorted) {
    const key = `e${stored.cursor}`;
    const agentId = stored.envelope.agent_id;
    if (isUnknownEvent(stored)) {
      containerFor(agentId).push({ kind: "unknown", key, type: stored.unknownType });
      continue;
    }
    const { event, ts } = stored.envelope;
    if (originMayWrite(stored.envelope)) foldDeliveryClaims(claims, event, prepareOpen);
    if (SESSION_EVENTS.has(event.type) && event.type !== "session.started") enterSession(stored.envelope.session_id, key);
    switch (event.type) {
      case "session.started":
        if (stored.envelope.session_id !== null) {
          sessionStage.set(stored.envelope.session_id, event.stage);
          currentSession = stored.envelope.session_id;
        }
        root.push({
          kind: "session",
          key,
          model: event.model,
          cwd: event.cwd,
          permissionMode: event.permission_mode,
          program: agentProgram(event),
          version: otherAgent(event) === null ? event.claude_code_version : event.agent_version,
          stage: event.stage,
          readOnly: event.read_only ?? false,
        });
        break;
      case "session.ended":
        settleOpenWork(true, undefined);
        root.push({ kind: "session_end", key, outcome: event.outcome, reason: event.reason });
        break;
      case "agent.started": {
        if (agentId === null) break;
        const agent = agentFor(agentId, event.parent_agent_id);
        agent.agentType = event.agent_type;
        agent.description = event.description;
        break;
      }
      case "agent.ended": {
        if (agentId === null) break;
        const agent = agentFor(agentId, null);
        agent.status = event.outcome;
        agent.lastMessage = event.last_message;
        // An interrupted subagent reports no result for the call it was running.
        settleOpenWork(false, agentId);
        break;
      }
      case "message.user":
        if (agentId === null) mainSpokeThisTurn = false;
        containerFor(agentId).push({ kind: "user", key, text: event.text, source: event.source, ts, ...(currentStage === undefined ? {} : { stage: currentStage }) });
        break;
      case "message.assistant":
        if (agentId === null) mainSpokeThisTurn = true;
        containerFor(agentId).push({ kind: "assistant", key, text: event.text, ts });
        break;
      case "tool.started": {
        const earlier = tools.get(event.tool_use_id);
        if (earlier?.status === "denied" && earlier.input === undefined) {
          // The denial arrived first and made a placeholder card; fill it in.
          earlier.name = event.name;
          earlier.activity = activityOf(event.name);
          earlier.input = event.input;
          earlier.summary = summarizeToolInput(event.name, event.input);
          earlier.startedAt = ts;
          break;
        }
        const tool = newTool(key, event.tool_use_id, event.name, event.input, ts);
        tools.set(event.tool_use_id, tool);
        toolAgent.set(event.tool_use_id, agentId);
        containerFor(agentId).push(tool);
        break;
      }
      case "tool.finished": {
        let tool = tools.get(event.tool_use_id);
        if (!tool) {
          tool = newTool(key, event.tool_use_id, "Unknown tool", undefined, undefined);
          tools.set(event.tool_use_id, tool);
          containerFor(agentId).push(tool);
        }
        if (tool.status !== "denied") tool.status = event.is_error ? "error" : "ok";
        tool.output = event.output;
        tool.truncated = event.truncated;
        if (tool.startedAt !== undefined) {
          const ms = Date.parse(ts) - Date.parse(tool.startedAt);
          if (Number.isFinite(ms) && ms >= 0) tool.durationMs = ms;
        }
        break;
      }
      case "policy.denied": {
        const id = event.tool_use_id;
        if (id === undefined) {
          containerFor(agentId).push({ kind: "denied", key, name: event.name, reason: event.reason });
          break;
        }
        let tool = tools.get(id);
        if (!tool) {
          tool = newTool(key, id, event.name, undefined, undefined);
          tools.set(id, tool);
          containerFor(agentId).push(tool);
        }
        tool.status = "denied";
        tool.deniedReason = event.reason;
        break;
      }
      case "turn.ended":
        // Only the main agent's open calls end with the turn: a background subagent keeps working after it.
        if (agentId === null) settleOpenWork(false, null);
        if (agentId === null && !mainSpokeThisTurn && event.outcome === "success" && event.summary) root.push({ kind: "assistant", key: `${key}-summary`, text: event.summary, ts });
        if (agentId === null) mainSpokeThisTurn = false;
        containerFor(agentId).push({
          kind: "turn",
          key,
          outcome: event.outcome,
          summary: event.summary,
          numTurns: event.num_turns,
          durationMs: event.duration_ms,
          costUsd: event.usage?.cost_usd_estimate,
        });
        break;
      case "run.state_changed":
        // A run can reach a final state with no session.ended, for example when its runner is gone.
        if (event.state === "failed" || event.state === "discarded" || event.state === "delivered") settleOpenWork(true, undefined);
        if (mergeAsked && event.state !== "merging") mergeAsked.open = false;
        root.push({ kind: "state", key, state: event.state, reason: event.reason, ...(event.by === undefined ? {} : { by: byPerson(event.by) }) });
        break;
      case "workspace.prepared":
        forge = event.forge;
        root.push({ kind: "workspace", key, path: event.path, repo: event.repo, baseRef: event.base_ref, baseSha: event.base_sha, fetched: event.fetched, baseDate: event.base_date });
        break;
      case "log": {
        const refused = stored.envelope.origin === "orchestrator" ? event.refused : undefined;
        if (refused === undefined) {
          containerFor(agentId).push({ kind: "log", key, level: event.level, message: event.message, origin: stored.envelope.origin });
          break;
        }
        const known = refusals.get(refused.type);
        if (known === undefined) {
          const item = { kind: "refusal" as const, key, type: refused.type, count: refused.count, firstAt: refused.first_at, lastAt: refused.last_at };
          refusals.set(refused.type, item);
          root.push(item);
        } else if (refused.count >= known.count) {
          known.count = refused.count;
          known.lastAt = refused.last_at;
        }
        break;
      }
      case "usage.updated":
      case "session.requested":
        break;
      case "ticket.fetched":
        root.push({ kind: "ticket", key, repo: event.repo, number: event.number, title: event.title, url: event.url, labels: event.labels, ticketKey: event.ticket_key });
        break;
      case "setup.finished":
        root.push({ kind: "setup", key, cmd: event.cmd, ok: event.ok, exitCode: event.exit_code, durationMs: event.duration_ms, outputTail: event.output_tail });
        break;
      case "stage.started":
        deliverOpen = event.stage === "deliver";
        if (deliverOpen) {
          deliveries = Math.max(deliveries, deliveriesSeen) + 1;
          deliveryAnswered = false;
        }
        prepareOpen = event.stage === "prepare";
        currentStage = event.stage;
        root.push({ kind: "stage", key, stage: event.stage, round: event.round, outcome: "started", reason: undefined, ts, ...(event.message === undefined ? {} : { messageBy: byPerson(event.by) }) });
        break;
      case "stage.ended":
        if (event.stage === "deliver") deliverOpen = false;
        if (event.stage === "prepare") prepareOpen = false;
        root.push({
          kind: "stage",
          key,
          stage: event.stage,
          round: event.round,
          outcome: event.outcome,
          reason: event.reason,
          ts,
          unchecked: event.stage === "gates" && event.round !== undefined && unchecked.has(event.round),
          ...(event.stage === "gates" && event.round !== undefined && overSize.has(event.round) ? { overSize: true } : {}),
          ...(event.stage === "gates" && event.round !== undefined && scopes.has(event.round) ? { scope: scopes.get(event.round) } : {}),
        });
        break;
      case "gate.started":
        break;
      case "gate.finished": {
        const result = GateResult.parse(event);
        if (result.round === 0 && result.status === "error") notOnBase.add(gateKey(result));
        else if (result.round === 0) notOnBase.delete(gateKey(result));
        roundResults.set(result.round, [...(roundResults.get(result.round) ?? []), result]);
        root.push({ kind: "gate", key, result });
        break;
      }
      case "gates.finished":
        // The warning is the same in every round; it is shown once, where it first appears.
        if (!event.configured) unchecked.add(event.round);
        if (!event.configured && !warnedNoGates) {
          warnedNoGates = true;
          root.push({ kind: "no_gates", key });
        }
        break;
      case "gates.verdict": {
        lastRound = event.round;
        if (onlyTooLarge(event)) overSize.add(event.round);
        const judged = { verdicts: event.verdicts, results: roundResults.get(event.round) };
        const repos = event.trees?.map((t) => t.repo);
        scopes.set(event.round, checkScope(judged, repos));
        root.push({ kind: "verdict", key, round: event.round, passed: event.passed, verdicts: event.verdicts, scope: scopes.get(event.round) ?? "all", gaps: uncheckedReasons(judged, roundResults.get(0), repos).flatMap((r) => (r.broken ? [] : [r.text])), unchecked: unchecked.has(event.round), uncompared: event.verdicts.map(gateKey).filter((name) => notOnBase.has(name)) });
        break;
      }
      case "diff.captured":
        root.push({ kind: "diff", key, round: event.round, files: event.files, truncated: event.truncated, repo: event.repo, patch: event.patch });
        break;
      case "report.parsed":
        reports += 1;
        root.push({ kind: "report", key, report: event.report, problem: event.problem, revision: reports, ...takeRaw(root, "summary", event.report?.summary) });
        break;
      case "review.parsed":
        root.push({ kind: "review", key, review: event.review, blockers: event.blockers, problem: event.problem, unused: event.unused_review, ...takeRaw(root, "summary", event.review?.summary) });
        break;
      case "evaluation.recorded":
        root.push({ kind: "evaluation", key, decision: event.decision, text: event.text, override: event.override, ...(event.override && lastRound !== undefined && overSize.has(lastRound) ? { overSize: true } : {}), branch: event.branch, disputes: event.confirmed_disputes, by: byPerson(event.by) });
        break;
      case "decision.answered":
        root.push({ kind: "decision_answer", key, decision: event.decision, answer: event.answer, text: event.text, by: byPerson(event.by) });
        break;
      case "cost_limit.changed":
        root.push({ kind: "cost_limit", key, from: event.from, to: event.to, spent: event.spent, by: byPerson(event.by) });
        break;
      case "plan.requested":
        root.push({ kind: "plan", key, text: event.problem === undefined ? `The agent was asked for plan ${event.number}. It only reads.` : `The agent was asked for plan ${event.number} once more: ${event.problem}.`, toRead: false });
        break;
      case "plan.proposed":
        root.push({ kind: "plan", key, text: event.plan === undefined ? `No plan that can be read came for plan ${event.number}.` : `Plan ${event.number} is ready: the agent wrote it, and nothing in it was checked.`, toRead: true, ...takeRaw(root, "goal", event.plan?.goal) });
        break;
      case "plan.decided":
        root.push({ kind: "plan_decision", key, number: event.number, decision: event.decision, text: event.text, answers: event.answers ?? [], by: byPerson(event.by) });
        break;
      case "branch.push_requested":
        root.push({ kind: "branch_push_requested", key, by: byPerson(event.by) });
        break;
      case "branch.pushed":
        root.push({ kind: "branch_pushed", key, ok: event.ok, error: event.error ?? event.repos.find((r) => r.error !== undefined)?.error });
        break;
      case "memory.served":
        root.push({ kind: "memory_served", key, stage: event.stage, count: event.node_ids.length, ...(event.via === "tool" ? { asked: { query: event.query } } : {}) });
        break;
      case "constraints.fixed":
        // Only a list of repos: nothing to say unless a gate round has a row for it.
        if (event.constraints.length === 0 && event.error === undefined && event.repos !== null) break;
        root.push({ kind: "constraints_fixed", key, count: event.constraints.length, unread: event.error !== undefined, unlisted: event.repos === null });
        break;
      case "delivery.decided":
        root.push({ kind: "delivery_decided", key, wouldQualify: isAutomaticDecision(event), shadow: event.shadow });
        break;
      case "delivery.finished": {
        // As the facts of the server: the first result of the last command counts also when it comes late.
        if (!deliverOpen && (deliveryAnswered || event.command_id !== deliveryCommandId(stored.envelope.run_id, deliveries))) {
          root.push({ kind: "delivery_claim", key, branch: event.branch });
          break;
        }
        if (event.repo === undefined) deliveryAnswered = true;
        deliveriesSeen = Math.max(deliveriesSeen, event.last_attempt ?? 0);
        const checked = deliveryLink(claims, event.pr_url, event.repo);
        const link = checked.judged ? checked.link : webUrl(event.pr_url);
        root.push({
          kind: "delivery",
          key,
          ok: event.ok,
          branch: event.branch,
          prUrl: link,
          refusedUrl: checked.judged && link === undefined ? event.pr_url : undefined,
          commitSha: event.commit_sha,
          failedStep: event.last_attempt === undefined ? event.failed_step : undefined,
          error: event.error,
          stopped: event.stopped !== undefined,
          forge,
          ...(deliverOpen ? {} : { late: true as const }),
        });
        break;
      }
      case "delivery.reviewed":
        root.push({ kind: "looked_at", key, who: actorText(event.actor), note: event.note });
        break;
      case "run.stop_requested":
        root.push(event.taken_back === true ? { kind: "stop_taken_back", key } : { kind: "stop_requested", key, by: byPerson(event.by) });
        break;
      case "revert.requested":
        revertsAsked.set(event.repo ?? "", { command: event.command_id, repo: event.repo, merge: undefined, project: event.project.path, shown: undefined });
        root.push({ kind: "revert", key, person: true, text: `A person asked to revert ${event.repo === undefined ? "this delivery" : `the merge of repo ${event.repo}`}: ${actorText(event.actor)}. The runner makes the branch ${event.branch} and its ${changeRequestWords(forge).long}.` });
        break;
      case "revert.finished": {
        const { long } = changeRequestWords(forge);
        const asked = revertAskedBy(event.command_id);
        const at = inRepo(asked);
        if (asked === undefined) root.push({ kind: "revert", key, person: false, text: "The runner reported a revert the server did not wait for, so it did not count it." });
        else if (event.ok) root.push({ kind: "revert", key, person: false, text: `${at}The runner opened the revert ${long}. The delivery is still on the default branch.`, url: webUrl(event.pr_url) });
        else if (webUrl(event.pr_url) !== undefined) root.push({ kind: "revert", key, person: false, text: `${at}The runner opened the revert ${long} and then failed:`, detail: event.error ?? "no reason given", url: webUrl(event.pr_url) });
        else root.push({ kind: "revert", key, person: false, text: `${at}The runner did not make the revert${event.failed_step === undefined ? "" : ` (${REVERT_STEPS[event.failed_step] ?? event.failed_step})`}:`, detail: event.error ?? "no reason given" });
        break;
      }
      case "revert.held":
        root.push({ kind: "revert", key, person: false, text: `${inRepo(revertAskedBy(event.command_id))}The server does not merge the revert automatically:`, detail: event.reason });
        break;
      case "merge.requested": {
        if (event.kind === "revert") {
          // One repo per command: the one with this project whose revert was asked for last.
          const asked = [...revertsAsked.values()].filter((r) => r.repo === undefined || r.project?.toLowerCase() === event.repos[0]?.repo.toLowerCase()).at(-1);
          if (asked === undefined) break;
          if (asked.merge === undefined) root.push({ kind: "revert", key, person: false, text: `${inRepo(asked)}The server asked the runner to merge the revert.` });
          asked.merge = event.command_id;
          break;
        }
        // One command per minute while the forge's checks run: only the first one, and each new answer, gets a line.
        const again = mergeAsked?.open === true;
        if (again && mergeAsked !== null) mergesAsked.delete(mergeAsked.command);
        if (!again) root.push({ kind: "merge_requested", key, ...(event.repos.length > 1 ? { repos: event.repos.length } : {}) });
        mergeAsked = { command: event.command_id, targets: event.repos.map((r) => ({ repo: r.repo, commit: r.commit_sha })), open: true, answered: false, shown: again ? mergeAsked?.shown : undefined };
        mergesAsked.set(event.command_id, mergeAsked);
        break;
      }
      case "merge.finished": {
        const revert = event.kind === "revert" ? [...revertsAsked.values()].find((r) => r.merge === event.command_id) : undefined;
        if (revert !== undefined) {
          const told = `${event.state} ${event.repos[0]?.code}`;
          if (told !== revert.shown) root.push({ kind: "revert", key, person: false, text: `${inRepo(revert)}${revertMergeWords(event.repos[0]?.state, event.repos[0]?.code, event.repos[0]?.change_request)}` });
          revert.shown = told;
          break;
        }
        const asked = event.command_id === undefined ? undefined : mergesAsked.get(event.command_id);
        const targets = asked?.targets ?? [];
        const answers = targets.map((t) => event.repos.filter((r) => r.repo === t.repo && r.commit_sha === t.commit));
        const counted = asked?.answered === false && event.kind === "delivery" && event.repos.length === targets.length && answers.every((a) => a.length === 1);
        if (!asked || !counted) {
          root.push({ kind: "merge_claim", key, state: event.state, late: mergeAsked !== null });
          break;
        }
        asked.answered = true;
        const late = asked.open && asked === mergeAsked ? {} : { late: true as const };
        const said = answers.map((a) => a[0]);
        const shown = said.map((answer) => `${answer?.state} ${answer?.code}`).join(", ");
        if (shown !== asked.shown) {
          if (said.length === 1) root.push({ kind: "merge_result", key, state: said[0]?.state ?? "unknown", code: said[0]?.code, other_base: said[0]?.other_base, ...late });
          else for (const [i, answer] of said.entries()) root.push({ kind: "merge_result", key: `${key}-${i}`, state: answer?.state ?? "unknown", code: answer?.code, repo: answer?.repo ?? "", forge: answer?.change_request, other_base: answer?.other_base, ...late });
        }
        asked.shown = shown;
        break;
      }
      case "base_merge.requested":
        baseMergeAsked = event.command_id;
        root.push({ kind: "base_merge_requested", key, base: event.base_sha });
        break;
      case "base.merged":
        root.push({ kind: "base_merge_result", key, ok: event.ok, code: event.code, commit: event.merge_commit_sha, counted: baseMergeAsked === event.command_id });
        baseMergeAsked = undefined;
        break;
      case "ticket.commented":
        root.push({ kind: "ticket_comment", key, ok: event.ok, ticket: event.ticket, url: event.url, error: event.error, forge });
        break;
      default: {
        const unknown: { type: string } = event;
        containerFor(agentId).push({ kind: "unknown", key, type: unknown.type });
      }
    }
  }
  return root;
}

// The items of one agent node: the root for the main agent, the block of a subagent otherwise.
export function itemsOfAgent(items: readonly TranscriptItem[], agentId: string | null): readonly TranscriptItem[] | null {
  if (agentId === null) return items;
  for (const item of items) {
    if (item.kind !== "agent") continue;
    if (item.agentId === agentId) return item.items;
    const inner = itemsOfAgent(item.items, agentId);
    if (inner) return inner;
  }
  return null;
}

export const shortSha = (sha: string) => sha.slice(0, 7);

// The base of the run's workspace, from its last workspace.prepared event.
export function workspaceOf(events: readonly FeedEvent[]): { baseRef: string; baseSha: string; fetched: boolean; path: string } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || isUnknownEvent(e) || e.envelope.event.type !== "workspace.prepared") continue;
    const w = e.envelope.event;
    return { baseRef: w.base_ref, baseSha: w.base_sha, fetched: w.fetched, path: w.path };
  }
  return null;
}
