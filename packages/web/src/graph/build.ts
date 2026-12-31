import type { Event, Usage } from "@brt/protocol";
import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";
import { summarizeToolInput } from "../transcript/build.ts";
import { activityOf } from "./activity.ts";
import {
  MAIN_NODE_ID,
  sessionNodeId,
  type ActivityClass,
  type BuildOptions,
  type CurrentTool,
  type GraphLink,
  type GraphNode,
  type GraphPulse,
  type NodeStatus,
  type PulseClass,
  type RunGraph,
} from "./model.ts";

export { activityOf } from "./activity.ts";

export const DEFAULT_PULSE_WINDOW = 32;

export const usageTokens = (u: Usage): number =>
  u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_creation_tokens;

const ENDED: ReadonlySet<NodeStatus> = new Set(["done", "failed", "stopped"]);
export const isEnded = (status: NodeStatus) => ENDED.has(status);

const AGENT_OUTCOME: Record<Extract<Event, { type: "agent.ended" }>["outcome"], NodeStatus> = {
  completed: "done",
  failed: "failed",
  stopped: "stopped",
};

/**
 * Builds the agent tree of a run. Accepts the store's feed events (unknown future types are skipped) and is
 * assignable to `BuildRunGraph`.
 *
 * Status rules:
 * - main: "working" from session.started or any own activity until turn.ended, then "waiting".
 *   session.ended gives "stopped" or "failed"; a final run state gives "done" (delivered), "failed" or
 *   "stopped" (discarded).
 * - subagent: "working" until agent.ended (completed → done, failed, stopped).
 * - A turn end never ends a subagent: a background subagent keeps working, and its agent.ended can arrive
 *   after turn.ended. Only the main node's open tool calls are dropped. When the main node ends (session
 *   ended or final run state), every subagent still working becomes "stopped".
 * - Subagent tokens and cost stay null unless agent.ended carries usage; Claude Code does not report a
 *   correct per-subagent total today.
 *
 * A policy.denied call counts as denied, never as an error, whatever order the denial and the failed
 * tool.finished arrive in. It belongs to the node of its tool.started when that is known, whatever agent
 * the denial's envelope names; otherwise to the node of its envelope.
 *
 * Sessions: a ticket run has more than one session (implement, review). The first session seen is the main
 * node (MAIN_NODE_ID); each later session is one more root, `sessionNodeId(session_id)`. Events of an agent
 * attach to the root of their envelope session_id. A session root is labelled with its stage. session.ended
 * ends only its own session (outcome "closed" gives "done"); a final run state ends every node.
 *
 * Pulses: tool.started and tool.finished (activity of the tool), message.user and message.assistant
 * ("message"), agent.started ("spawn", on the new child), agent.ended ("agent"), policy.denied ("denied").
 */
export function buildRunGraph(events: readonly FeedEvent[], options: BuildOptions = {}): RunGraph {
  const upTo = options.upTo ?? Number.POSITIVE_INFINITY;
  const window = options.pulseWindow ?? DEFAULT_PULSE_WINDOW;
  const sorted = events.filter((e) => e.cursor <= upTo).sort((a, b) => a.cursor - b.cursor);

  const nodes = new Map<string, GraphNode>();
  const running = new Map<string, Map<string, CurrentTool>>();
  const toolOwner = new Map<string, string>();
  const toolActivity = new Map<string, ActivityClass>();
  const denied = new Set<string>();
  const errored = new Set<string>();
  const pulses: GraphPulse[] = [];
  const rootIds = new Map<string, string>();
  // Session roots whose session has a stage: their first orchestrator message is the task.
  const staged = new Set<string>();
  let lastCursor = 0;

  const create = (id: string, parentId: string | null, cursor: number, ts: string, root = false, sessionId: string | null = null): GraphNode => {
    const node: GraphNode = {
      id,
      parentId,
      depth: 0,
      kind: root ? "session" : "subagent",
      label: root ? "main" : "subagent",
      sessionId,
      description: null,
      prompt: null,
      status: "working",
      currentTool: null,
      toolCount: 0,
      errorCount: 0,
      deniedCount: 0,
      tokens: null,
      costUsdEstimate: null,
      contextTokens: null,
      lastText: null,
      startedCursor: cursor,
      endedCursor: null,
      startedAt: ts,
      endedAt: null,
    };
    nodes.set(id, node);
    running.set(id, new Map());
    return node;
  };

  const rootIdOf = (sessionId: string | null): string => {
    if (sessionId === null) return rootIds.values().next().value ?? MAIN_NODE_ID;
    let id = rootIds.get(sessionId);
    if (id === undefined) {
      id = rootIds.size === 0 ? MAIN_NODE_ID : sessionNodeId(sessionId);
      rootIds.set(sessionId, id);
    }
    return id;
  };

  const main = (cursor: number, ts: string, sessionId: string | null = null): GraphNode => {
    const id = rootIdOf(sessionId);
    return nodes.get(id) ?? create(id, null, cursor, ts, true, sessionId);
  };

  const nodeFor = (agentId: string | null, cursor: number, ts: string, sessionId: string | null = null): GraphNode => {
    const root = main(cursor, ts, sessionId);
    if (agentId === null) return root;
    return nodes.get(agentId) ?? create(agentId, root.id, cursor, ts, false, sessionId);
  };

  const rootOf = (node: GraphNode): GraphNode => {
    let current = node;
    const seen = new Set<string>();
    while (current.parentId !== null && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = nodes.get(current.parentId);
      if (!parent) break;
      current = parent;
    }
    return current;
  };

  const end = (node: GraphNode, status: NodeStatus, cursor: number, ts: string) => {
    if (isEnded(node.status)) return;
    node.status = status;
    node.endedCursor = cursor;
    node.endedAt = ts;
    running.get(node.id)?.clear();
  };

  // root undefined: the subagents of every session.
  const stopSubagents = (cursor: number, ts: string, root?: GraphNode) => {
    for (const node of nodes.values()) if (node.kind === "subagent" && (!root || rootOf(node) === root)) end(node, "stopped", cursor, ts);
  };

  const pulse = (cursor: number, ts: string, node: GraphNode, kind: PulseClass) => {
    pulses.push({ cursor, nodeId: node.id, linkId: node.parentId === null ? null : `${node.parentId}>${node.id}`, kind, ts });
  };

  const markWorking = (node: GraphNode) => {
    if (node.kind === "session" && !isEnded(node.status)) node.status = "working";
  };

  for (const stored of sorted) {
    lastCursor = stored.cursor;
    if (isUnknownEvent(stored)) continue;
    const { event, ts, agent_id: agentId, session_id: sessionId } = stored.envelope;
    const cursor = stored.cursor;
    switch (event.type) {
      case "session.started": {
        const root = main(cursor, ts, sessionId);
        if (event.stage) {
          root.label = event.stage;
          staged.add(root.id);
        }
        markWorking(root);
        break;
      }
      case "message.user": {
        const node = nodeFor(agentId, cursor, ts, sessionId);
        markWorking(node);
        if (node.kind === "session" && node.prompt === null && (event.source === "human" || staged.has(node.id))) node.prompt = event.text;
        pulse(cursor, ts, node, "message");
        break;
      }
      case "message.assistant": {
        const node = nodeFor(agentId, cursor, ts, sessionId);
        markWorking(node);
        node.lastText = event.text;
        pulse(cursor, ts, node, "message");
        break;
      }
      case "tool.started": {
        const node = nodeFor(agentId, cursor, ts, sessionId);
        const activity = activityOf(event.name);
        markWorking(node);
        node.toolCount += 1;
        toolOwner.set(event.tool_use_id, node.id);
        toolActivity.set(event.tool_use_id, activity);
        if (!denied.has(event.tool_use_id) && !isEnded(node.status)) {
          running.get(node.id)?.set(event.tool_use_id, {
            toolUseId: event.tool_use_id,
            name: event.name,
            summary: summarizeToolInput(event.name, event.input),
            activity,
          });
        }
        pulse(cursor, ts, node, activity);
        break;
      }
      case "tool.finished": {
        const owner = toolOwner.get(event.tool_use_id);
        const node = (owner !== undefined ? nodes.get(owner) : undefined) ?? nodeFor(agentId, cursor, ts, sessionId);
        running.get(node.id)?.delete(event.tool_use_id);
        if (event.is_error && !denied.has(event.tool_use_id) && !errored.has(event.tool_use_id)) {
          errored.add(event.tool_use_id);
          node.errorCount += 1;
        }
        pulse(cursor, ts, node, toolActivity.get(event.tool_use_id) ?? "other");
        break;
      }
      case "policy.denied": {
        const id = event.tool_use_id;
        const owner = id !== undefined ? nodes.get(toolOwner.get(id) ?? "") : undefined;
        const node = owner ?? nodeFor(agentId, cursor, ts, sessionId);
        node.deniedCount += 1;
        if (id !== undefined) {
          denied.add(id);
          running.get(node.id)?.delete(id);
          if (errored.delete(id) && owner) owner.errorCount -= 1;
        }
        pulse(cursor, ts, node, "denied");
        break;
      }
      case "agent.started": {
        if (agentId === null) break;
        const root = main(cursor, ts, sessionId);
        const parentId = event.parent_agent_id ?? root.id;
        if (!nodes.has(parentId)) create(parentId, root.id, cursor, ts, false, sessionId);
        const node = nodes.get(agentId) ?? create(agentId, parentId, cursor, ts, false, sessionId);
        node.parentId = parentId === agentId ? root.id : parentId;
        node.label = event.agent_type;
        node.description = event.description ?? null;
        node.prompt = event.prompt ?? null;
        pulse(cursor, ts, node, "spawn");
        break;
      }
      case "agent.ended": {
        if (agentId === null) break;
        const node = nodeFor(agentId, cursor, ts, sessionId);
        end(node, AGENT_OUTCOME[event.outcome], cursor, ts);
        if (event.usage) {
          node.tokens = usageTokens(event.usage);
          node.costUsdEstimate = event.usage.cost_usd_estimate ?? null;
        }
        if (event.context_tokens !== undefined) node.contextTokens = event.context_tokens;
        if (event.last_message) node.lastText = event.last_message;
        pulse(cursor, ts, node, "agent");
        break;
      }
      case "turn.ended": {
        if (agentId !== null) break;
        const node = main(cursor, ts, sessionId);
        running.get(node.id)?.clear();
        if (!isEnded(node.status)) node.status = "waiting";
        break;
      }
      case "usage.updated": {
        const node = main(cursor, ts, sessionId);
        node.tokens = usageTokens(event.usage);
        node.costUsdEstimate = event.usage.cost_usd_estimate ?? null;
        if (event.usage.incomplete === true) node.usageIncomplete = true;
        else delete node.usageIncomplete;
        break;
      }
      case "session.ended": {
        const root = main(cursor, ts, sessionId);
        stopSubagents(cursor, ts, root);
        end(root, event.outcome === "error" ? "failed" : event.outcome === "closed" ? "done" : "stopped", cursor, ts);
        break;
      }
      case "run.state_changed": {
        const status: NodeStatus | null =
          event.state === "delivered" ? "done" : event.state === "failed" ? "failed" : event.state === "discarded" ? "stopped" : null;
        if (status === null) break;
        stopSubagents(cursor, ts);
        for (const node of nodes.values()) if (node.kind === "session") end(node, status, cursor, ts);
        break;
      }
      case "log":
        break;
    }
  }

  const list = [...nodes.values()];
  for (const node of list) {
    const open = running.get(node.id);
    node.currentTool = open && open.size > 0 ? ([...open.values()].at(-1) ?? null) : null;
    node.depth = depthOf(node, nodes);
  }
  const links: GraphLink[] = list
    .filter((n) => n.parentId !== null)
    .map((n) => ({ id: `${n.parentId}>${n.id}`, source: n.parentId ?? "", target: n.id }));

  const previous = options.previous;
  return {
    nodes: previous ? keepUnchanged(previous.nodes, list, sameNode) : list,
    links: previous ? keepUnchanged(previous.links, links, sameLink) : links,
    pulses: window > 0 ? pulses.slice(-window) : [],
    lastCursor,
  };
}

/** Builds the graph of a changing event list, each time with the previous result as `previous`. */
export function createGraphBuilder(options: Omit<BuildOptions, "previous"> = {}): (events: readonly FeedEvent[]) => RunGraph {
  let previous: RunGraph | undefined;
  return (events) => {
    previous = buildRunGraph(events, previous ? { ...options, previous } : options);
    return previous;
  };
}

/**
 * `after` with every item that equals (by `same`) the item of the same id in `before` replaced by that older
 * object. Returns `before` itself when nothing changed.
 */
export function keepUnchanged<T extends { id: string }>(before: readonly T[], after: T[], same: (a: T, b: T) => boolean): T[] {
  const byId = new Map(before.map((item) => [item.id, item]));
  let changed = before.length !== after.length;
  const out = after.map((item, i) => {
    const old = byId.get(item.id);
    const kept = old !== undefined && same(old, item) ? old : item;
    if (kept !== before[i]) changed = true;
    return kept;
  });
  return changed ? out : (before as T[]);
}

const sameTool = (a: CurrentTool | null, b: CurrentTool | null): boolean =>
  a === b || (a !== null && b !== null && a.toolUseId === b.toolUseId && a.name === b.name && a.summary === b.summary && a.activity === b.activity);

function sameNode(a: GraphNode, b: GraphNode): boolean {
  const keys = Object.keys(b) as (keyof GraphNode)[];
  if (keys.length !== Object.keys(a).length) return false;
  return keys.every((key) => (key === "currentTool" ? sameTool(a.currentTool, b.currentTool) : a[key] === b[key]));
}

const sameLink = (a: GraphLink, b: GraphLink): boolean => a.source === b.source && a.target === b.target;

function depthOf(node: GraphNode, nodes: ReadonlyMap<string, GraphNode>): number {
  let depth = 0;
  let current = node;
  const seen = new Set<string>([node.id]);
  while (current.parentId !== null) {
    const parent = nodes.get(current.parentId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    depth += 1;
    current = parent;
  }
  return depth;
}
