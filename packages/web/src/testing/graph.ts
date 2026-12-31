import type { GraphNode, RunGraph } from "../graph/model.ts";

export function agent(id: string, over: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    parentId: id === "main" ? null : "main",
    depth: id === "main" ? 0 : 1,
    kind: id === "main" ? "session" : "subagent",
    label: id === "main" ? "main" : id,
    description: null,
    prompt: null,
    status: "done",
    currentTool: null,
    toolCount: 1,
    errorCount: 0,
    deniedCount: 0,
    tokens: null,
    costUsdEstimate: null,
    contextTokens: null,
    lastText: null,
    startedCursor: 1,
    endedCursor: 2,
    startedAt: "2026-12-19T10:00:00Z",
    endedAt: "2026-12-19T10:01:00Z",
    ...over,
  };
}

export const graphOf = (nodes: GraphNode[]): RunGraph => ({
  nodes,
  links: nodes.filter((n) => n.parentId).map((n) => ({ id: `${n.parentId}>${n.id}`, source: n.parentId ?? "", target: n.id })),
  pulses: [],
  lastCursor: 10,
});

// One agent of each kind, and one that is fine.
export const everyKind = () =>
  graphOf([
    agent("main", { status: "waiting", endedAt: null }),
    agent("failed", { status: "failed", errorCount: 2 }),
    agent("errors", { status: "done", errorCount: 1 }),
    agent("stopped", { status: "stopped" }),
    agent("denied", { status: "done", deniedCount: 3 }),
    agent("fine", { status: "done" }),
    agent("busy", { status: "working", endedAt: null }),
  ]);
