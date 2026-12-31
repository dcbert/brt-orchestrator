import type { StoredEvent } from "@brt/protocol";

/**
 * The agent tree of one run, built from its events. The 2D graph, the drill-down panel and the 3D scene
 * all read this model and nothing else, so they always agree.
 */

export const MAIN_NODE_ID = "main";

export const sessionNodeId = (sessionId: string) => `session:${sessionId}`;

// "main" for a prompt run, "implement session" or "review session" for a ticket run, else the agent type.
export const nodeTitle = (node: Pick<GraphNode, "kind" | "label">): string =>
  node.kind === "session" && node.label !== "main" ? `${node.label} session` : node.label;

export type NodeStatus = "working" | "waiting" | "done" | "failed" | "stopped";

export type ActivityClass = "read" | "search" | "shell" | "edit" | "agent" | "web" | "other";

export type PulseClass = ActivityClass | "message" | "spawn" | "denied";

export type CurrentTool = {
  toolUseId: string;
  name: string;
  summary: string;
  activity: ActivityClass;
};

export type GraphNode = {
  // MAIN_NODE_ID for the main agent of the first session, sessionNodeId() for the main agent of a later
  // session (a ticket run has an implement and a review session), the envelope agent_id for a subagent.
  id: string;
  // A session node has no parent: every session of the run is a root of its own.
  parentId: string | null;
  depth: number;
  kind: "session" | "subagent";
  // "main" for a session without a stage, the stage ("implement", "review") otherwise, or the agent type
  // of a subagent, for example "Explore".
  label: string;
  // The session the node belongs to, when the events name one.
  sessionId?: string | null;
  description: string | null;
  prompt: string | null;
  // The main node is "working" during a turn and "waiting" between turns. A subagent never waits.
  status: NodeStatus;
  currentTool: CurrentTool | null;
  toolCount: number;
  errorCount: number;
  deniedCount: number;
  // null when Claude Code has not reported them for this node.
  tokens: number | null;
  costUsdEstimate: number | null;
  // true: the session ended in the middle of a turn; tokens and cost are at least these.
  usageIncomplete?: boolean;
  // Subagents only: the size of the context at the last model call. Claude Code reports no token total for them.
  contextTokens: number | null;
  lastText: string | null;
  startedCursor: number;
  endedCursor: number | null;
  startedAt: string;
  endedAt: string | null;
};

export type GraphLink = {
  // `${source}>${target}`
  id: string;
  source: string;
  target: string;
};

// One recent event, for animation. A pulse travels on the link between the node and its parent.
export type GraphPulse = {
  cursor: number;
  nodeId: string;
  linkId: string | null;
  kind: PulseClass;
  ts: string;
};

export type RunGraph = {
  nodes: GraphNode[];
  links: GraphLink[];
  // The newest events, oldest first. At most `pulseWindow` of them.
  pulses: GraphPulse[];
  lastCursor: number;
};

export type BuildOptions = {
  // Ignore events with a larger cursor. This is how replay shows the past.
  upTo?: number;
  pulseWindow?: number;
  // The graph of the previous build. A node or link equal to the one there keeps that object, and so does
  // the nodes or links list when nothing in it changed, so the views redraw only what changed.
  previous?: RunGraph;
};

// Implemented by buildRunGraph in ./build.ts. Pure: the same events and options always give the same graph.
export type BuildRunGraph = (events: StoredEvent[], options?: BuildOptions) => RunGraph;
