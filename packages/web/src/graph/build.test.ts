import type { Event, StoredEvent, Usage } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import type { FeedEvent } from "../feed/feed-event.ts";
import { stored } from "../testing/fixtures.ts";
import { activityOf } from "./activity.ts";
import { buildRunGraph, createGraphBuilder } from "./build.ts";
import { MAIN_NODE_ID, type BuildRunGraph, type GraphNode, type RunGraph } from "./model.ts";

const contract: BuildRunGraph = buildRunGraph;

const usage = (input: number, output: number, cost?: number): Usage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  ...(cost === undefined ? {} : { cost_usd_estimate: cost }),
});

let next = 0;
const at = (cursor: number) => new Date(Date.UTC(2026, 11, 13, 10, 0, cursor)).toISOString();
function ev(event: Event, agent: string | null = null): StoredEvent {
  next += 1;
  const e = stored(next, event, { agent_id: agent });
  return { ...e, envelope: { ...e.envelope, ts: at(next) } };
}
function script(build: () => StoredEvent[]): StoredEvent[] {
  next = 0;
  return build();
}

const node = (g: RunGraph, id: string): GraphNode => {
  const n = g.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`no node ${id}`);
  return n;
};

const toolStart = (id: string, name: string, input: unknown = {}): Event => ({ type: "tool.started", tool_use_id: id, name, input });
const toolEnd = (id: string, isError = false): Event => ({ type: "tool.finished", tool_use_id: id, is_error: isError, output: "", truncated: false });
const agentStart = (type: string, parent: string | null, extra: Partial<Extract<Event, { type: "agent.started" }>> = {}): Event => ({
  type: "agent.started",
  agent_type: type,
  parent_agent_id: parent,
  ...extra,
});

describe("buildRunGraph", () => {
  it("returns an empty graph for no events", () => {
    expect(contract([])).toEqual({ nodes: [], links: [], pulses: [], lastCursor: 0 });
  });

  it("does not create the main node for orchestrator-only events", () => {
    const g = buildRunGraph(script(() => [ev({ type: "run.state_changed", state: "queued" })]));
    expect(g.nodes).toEqual([]);
    expect(g.lastCursor).toBe(1);
  });

  it("builds the main node through a turn", () => {
    const events = script(() => [
      ev({ type: "session.started", model: "opus", cwd: "/w", permission_mode: "dontAsk" }),
      ev({ type: "message.user", text: "count the tests", source: "human" }),
      ev(toolStart("t1", "Bash", { command: "ls tests\nwc -l" })),
    ]);
    let g = buildRunGraph(events);
    expect(node(g, MAIN_NODE_ID)).toMatchObject({
      kind: "session",
      label: "main",
      depth: 0,
      parentId: null,
      status: "working",
      prompt: "count the tests",
      toolCount: 1,
      currentTool: { toolUseId: "t1", name: "Bash", summary: "ls tests", activity: "shell" },
      tokens: null,
      startedCursor: 1,
      startedAt: at(1),
    });

    g = buildRunGraph([
      ...events,
      ...[
        ev(toolEnd("t1", true)),
        ev({ type: "usage.updated", usage: usage(1000, 200, 0.12) }),
        ev({ type: "message.assistant", text: "Two files." }),
        ev({ type: "turn.ended", outcome: "success", usage: usage(9, 9, 9) }),
        ev({ type: "usage.updated", usage: usage(1500, 300, 0.2) }),
      ],
    ]);
    expect(node(g, MAIN_NODE_ID)).toMatchObject({
      status: "waiting",
      currentTool: null,
      errorCount: 1,
      lastText: "Two files.",
      tokens: 1800,
      costUsdEstimate: 0.2,
      endedCursor: null,
    });
    expect(node(g, MAIN_NODE_ID)).not.toHaveProperty("usageIncomplete");

    const cut = buildRunGraph([
      ...events,
      ev({ type: "usage.updated", usage: { ...usage(1600, 310, 0.2), incomplete: true } }),
      ev({ type: "session.ended", outcome: "stopped" }),
    ]);
    expect(node(cut, MAIN_NODE_ID)).toMatchObject({ tokens: 1910, costUsdEstimate: 0.2, usageIncomplete: true });
  });

  it("handles two parallel subagents with interleaved events", () => {
    const events = script(() => [
      ev({ type: "session.started", model: "opus", cwd: "/w", permission_mode: "dontAsk" }),
      ev(toolStart("ta", "Agent", { description: "scout" })),
      ev(toolStart("tb", "Agent", { description: "explore" })),
      ev(agentStart("repo-scout", null, { tool_use_id: "ta", description: "Find fixtures", prompt: "Look for fixtures" }), "a1"),
      ev(agentStart("Explore", null, { tool_use_id: "tb", description: "Map the CLI" }), "a2"),
      ev(toolStart("g1", "Grep", { pattern: "fixture", path: "tests" }), "a1"),
      ev(toolStart("r2", "Read", { file_path: "src/cli.py" }), "a2"),
      ev(toolEnd("g1"), "a1"),
      ev(toolStart("r1", "Read", { file_path: "missing.json" }), "a1"),
      ev(toolEnd("r2"), "a2"),
      ev(toolEnd("r1", true), "a1"),
    ]);
    const g = buildRunGraph(events);
    expect(g.nodes.map((n) => n.id)).toEqual([MAIN_NODE_ID, "a1", "a2"]);
    expect(g.links).toEqual([
      { id: "main>a1", source: MAIN_NODE_ID, target: "a1" },
      { id: "main>a2", source: MAIN_NODE_ID, target: "a2" },
    ]);
    expect(node(g, "a1")).toMatchObject({
      label: "repo-scout",
      description: "Find fixtures",
      prompt: "Look for fixtures",
      depth: 1,
      status: "working",
      toolCount: 2,
      errorCount: 1,
      currentTool: null,
    });
    expect(node(g, "a2")).toMatchObject({ label: "Explore", toolCount: 1, errorCount: 0, prompt: null });
    expect(node(g, MAIN_NODE_ID)).toMatchObject({ toolCount: 2, currentTool: { toolUseId: "tb", activity: "agent" } });

    const ended = buildRunGraph([
      ...events,
      ...[
        ev({ type: "agent.ended", outcome: "completed", usage: usage(400, 100, 0.03), last_message: "found 2" }, "a2"),
        ev({ type: "agent.ended", outcome: "failed" }, "a1"),
      ],
    ]);
    expect(node(ended, "a2")).toMatchObject({ status: "done", tokens: 500, costUsdEstimate: 0.03, lastText: "found 2", endedCursor: 12 });
    expect(node(ended, "a1")).toMatchObject({ status: "failed", tokens: null, costUsdEstimate: null, endedAt: at(13) });
  });

  it("nests a subagent of a subagent at depth 2", () => {
    const g = buildRunGraph(
      script(() => [
        ev(agentStart("Explore", null), "a1"),
        ev(toolStart("t", "Task", {}), "a1"),
        ev(agentStart("general-purpose", "a1", { tool_use_id: "t" }), "a2"),
        ev({ type: "message.assistant", text: "inner" }, "a2"),
      ]),
    );
    expect(g.nodes.map((n) => [n.id, n.parentId, n.depth])).toEqual([
      [MAIN_NODE_ID, null, 0],
      ["a1", MAIN_NODE_ID, 1],
      ["a2", "a1", 2],
    ]);
    expect(g.links.map((l) => l.id)).toEqual(["main>a1", "a1>a2"]);
    expect(node(g, "a1").currentTool?.activity).toBe("agent");
    expect(node(g, "a2").lastText).toBe("inner");
  });

  it("keeps the context size of a subagent apart from tokens", () => {
    const events = script(() => [
      ev(agentStart("Explore", null), "a1"),
      ev({ type: "agent.ended", outcome: "completed", context_tokens: 13896 }, "a1"),
    ]);
    expect(node(buildRunGraph(events), "a1")).toMatchObject({ tokens: null, costUsdEstimate: null, contextTokens: 13896 });
  });

  it("keeps a subagent working when the turn ends, interrupted or not, until its own agent.ended", () => {
    const events = script(() => [
      ev(toolStart("ta", "Agent", { run_in_background: true })),
      ev(agentStart("Explore", null, { tool_use_id: "ta" }), "a1"),
      ev(toolEnd("ta")),
      ev(toolStart("g", "Grep", { pattern: "x" }), "a1"),
      ev(toolStart("b", "Bash", { command: "ls" })),
      ev(agentStart("helper", null), "a2"),
      ev({ type: "agent.ended", outcome: "completed", tool_uses: 3, duration_ms: 900 }, "a2"),
      ev({ type: "turn.ended", outcome: "interrupted" }),
    ]);
    const g = buildRunGraph(events);
    expect(node(g, "a1")).toMatchObject({ status: "working", currentTool: { toolUseId: "g" }, endedCursor: null });
    expect(node(g, "a2")).toMatchObject({ status: "done", endedCursor: 7, tokens: null, costUsdEstimate: null });
    expect(node(g, MAIN_NODE_ID)).toMatchObject({ status: "waiting", currentTool: null });

    const later = buildRunGraph([...events, ev(toolEnd("g"), "a1"), ev({ type: "agent.ended", outcome: "completed" }, "a1")]);
    expect(node(later, "a1")).toMatchObject({ status: "done", currentTool: null, endedCursor: 10 });
    expect(node(later, MAIN_NODE_ID).status).toBe("waiting");
  });

  it("stops a foreground subagent that an interrupt ended, and drops its open call", () => {
    const g = buildRunGraph(
      script(() => [
        ev(toolStart("ta", "Agent")),
        ev(agentStart("general-purpose", null, { tool_use_id: "ta" }), "a1"),
        ev(toolStart("b", "Bash", { command: "sleep 8" }), "a1"),
        ev(toolEnd("ta", true)),
        ev({ type: "agent.ended", outcome: "stopped" }, "a1"),
        ev({ type: "turn.ended", outcome: "interrupted" }),
      ]),
    );
    expect(node(g, "a1")).toMatchObject({ status: "stopped", currentTool: null, endedCursor: 5 });
    expect(node(g, MAIN_NODE_ID)).toMatchObject({ status: "waiting", currentTool: null });
  });

  it("ends every node with the session", () => {
    const g = buildRunGraph(
      script(() => [ev(agentStart("x", null), "a1"), ev({ type: "session.ended", outcome: "error", reason: "crash" }), ev({ type: "message.user", text: "late", source: "human" })]),
    );
    expect(node(g, MAIN_NODE_ID)).toMatchObject({ status: "failed", endedCursor: 2 });
    expect(node(g, "a1").status).toBe("stopped");
  });

  it("maps a final run state to the main node", () => {
    const g = buildRunGraph(script(() => [ev({ type: "message.user", text: "hi", source: "human" }), ev({ type: "run.state_changed", state: "delivered" })]));
    expect(node(g, MAIN_NODE_ID).status).toBe("done");
  });

  it("counts a denied call as denied, not as an error, in either order", () => {
    const g = buildRunGraph(
      script(() => [
        ev(agentStart("Explore", null), "a1"),
        ev(toolStart("w", "WebFetch", { url: "https://x" }), "a1"),
        ev({ type: "policy.denied", tool_use_id: "w", name: "WebFetch", reason: "web access is denied" }, "a1"),
        ev(toolEnd("w", true), "a1"),
        ev(toolStart("e", "Edit", { file_path: "a.ts" })),
        ev(toolEnd("e", true)),
        ev({ type: "policy.denied", tool_use_id: "e", name: "Edit", reason: "read-only session" }),
        ev({ type: "policy.denied", name: "Bash", reason: "no tool id" }),
      ]),
    );
    expect(node(g, "a1")).toMatchObject({ deniedCount: 1, errorCount: 0, toolCount: 1, currentTool: null });
    expect(node(g, MAIN_NODE_ID)).toMatchObject({ deniedCount: 2, errorCount: 0 });
    expect(g.pulses.filter((p) => p.kind === "denied").map((p) => p.nodeId)).toEqual(["a1", MAIN_NODE_ID, MAIN_NODE_ID]);
  });

  it("puts a denial on the node of its tool call, whatever agent the denial names", () => {
    const g = buildRunGraph(
      script(() => [
        ev(agentStart("Explore", null), "a1"),
        ev(toolStart("w", "WebFetch", { url: "https://x" }), "a1"),
        ev({ type: "policy.denied", tool_use_id: "w", name: "WebFetch", reason: "web access is denied" }, "phantom"),
        ev(toolEnd("w", true), "a1"),
      ]),
    );
    expect(g.nodes.map((n) => n.id).sort()).toEqual(["a1", MAIN_NODE_ID].sort());
    expect(node(g, "a1")).toMatchObject({ deniedCount: 1, errorCount: 0, currentTool: null });
    expect(node(g, MAIN_NODE_ID).deniedCount).toBe(0);
    expect(g.pulses.filter((p) => p.kind === "denied").map((p) => p.nodeId)).toEqual(["a1"]);
  });

  it("cuts at upTo in the middle of a tool call", () => {
    const events = script(() => [
      ev({ type: "message.user", text: "go", source: "human" }),
      ev(toolStart("t1", "Read", { file_path: "a.ts" })),
      ev({ type: "message.assistant", text: "reading" }),
      ev(toolEnd("t1")),
      ev({ type: "turn.ended", outcome: "success" }),
    ]);
    const g = buildRunGraph(events, { upTo: 3 });
    expect(g.lastCursor).toBe(3);
    expect(node(g, MAIN_NODE_ID)).toMatchObject({ status: "working", currentTool: { toolUseId: "t1", name: "Read", activity: "read" } });
    expect(buildRunGraph(events).lastCursor).toBe(5);
    expect(buildRunGraph(events, { upTo: 0 }).nodes).toEqual([]);
  });

  it("does not depend on input order and does not change its input", () => {
    const events = script(() => [ev(agentStart("x", null), "a1"), ev(toolStart("t", "Bash"), "a1"), ev(toolEnd("t"), "a1")]);
    const reversed = [...events].reverse();
    const copy = structuredClone(reversed);
    expect(buildRunGraph(reversed)).toEqual(buildRunGraph(events));
    expect(reversed).toEqual(copy);
  });

  it("keeps the newest events as pulses on the link to the parent", () => {
    const events = script(() => [
      ev({ type: "message.user", text: "go", source: "human" }),
      ev(agentStart("x", null), "a1"),
      ev(toolStart("t", "Grep"), "a1"),
      ev({ type: "usage.updated", usage: usage(1, 1) }),
      ev(toolEnd("t"), "a1"),
      ev({ type: "agent.ended", outcome: "completed" }, "a1"),
    ]);
    const g = buildRunGraph(events, { pulseWindow: 3 });
    expect(g.pulses).toEqual([
      { cursor: 3, nodeId: "a1", linkId: "main>a1", kind: "search", ts: at(3) },
      { cursor: 5, nodeId: "a1", linkId: "main>a1", kind: "search", ts: at(5) },
      { cursor: 6, nodeId: "a1", linkId: "main>a1", kind: "agent", ts: at(6) },
    ]);
    expect(buildRunGraph(events).pulses.map((p) => p.kind)).toEqual(["message", "spawn", "search", "search", "agent"]);
    expect(buildRunGraph(events).pulses[0]?.linkId).toBeNull();
  });

  it("creates placeholder nodes for events without agent.started and for an unknown parent", () => {
    const g = buildRunGraph(
      script(() => [ev({ type: "message.assistant", text: "orphan" }, "a9"), ev(agentStart("child", "a7"), "a8")]),
    );
    expect(g.nodes.map((n) => [n.id, n.label, n.parentId, n.depth])).toEqual([
      [MAIN_NODE_ID, "main", null, 0],
      ["a9", "subagent", MAIN_NODE_ID, 1],
      ["a7", "subagent", MAIN_NODE_ID, 1],
      ["a8", "child", "a7", 2],
    ]);
  });

  it("skips events of an unknown type but advances the cursor", () => {
    const base = stored(4, { type: "log", level: "info", message: "" });
    const unknown: FeedEvent = { cursor: 4, unknownType: "gate.finished", envelope: base.envelope };
    expect(buildRunGraph([unknown])).toEqual({ nodes: [], links: [], pulses: [], lastCursor: 4 });
  });
});

describe("buildRunGraph with two sessions", () => {
  const inSession = (e: StoredEvent, session: string | null): StoredEvent => ({ ...e, envelope: { ...e.envelope, session_id: session } });
  const ticketRun = () =>
    script(() => [
      inSession(ev({ type: "stage.started", stage: "implement" }), null),
      inSession(ev({ type: "session.started", model: "opus", cwd: "/w", permission_mode: "dontAsk", stage: "implement" }), "s-impl"),
      inSession(ev({ type: "message.user", text: "Implement issue 12", source: "orchestrator" }), "s-impl"),
      inSession(ev(agentStart("Explore", null), "a1"), "s-impl"),
      inSession(ev({ type: "agent.ended", outcome: "completed" }, "a1"), "s-impl"),
      inSession(ev({ type: "turn.ended", outcome: "success" }), "s-impl"),
      inSession(ev({ type: "gates.verdict", round: 1, passed: true, verdicts: [] }), null),
      inSession(ev({ type: "session.started", model: "opus", cwd: "/w", permission_mode: "dontAsk", stage: "review", read_only: true }), "s-rev"),
      inSession(ev({ type: "message.user", text: "Review the change", source: "orchestrator" }), "s-rev"),
      inSession(ev(agentStart("reviewer", null), "r1"), "s-rev"),
      inSession(ev(toolStart("t1", "Read", { file_path: "a.ts" }), "r1"), "s-rev"),
      inSession(ev({ type: "usage.updated", usage: usage(10, 5, 0.2) }), "s-rev"),
    ]);

  it("makes the second session a root of its own with its own subagents", () => {
    const g = buildRunGraph(ticketRun());
    expect(g.nodes.map((n) => [n.id, n.kind, n.label, n.parentId, n.depth, n.sessionId])).toEqual([
      [MAIN_NODE_ID, "session", "implement", null, 0, "s-impl"],
      ["a1", "subagent", "Explore", MAIN_NODE_ID, 1, "s-impl"],
      ["session:s-rev", "session", "review", null, 0, "s-rev"],
      ["r1", "subagent", "reviewer", "session:s-rev", 1, "s-rev"],
    ]);
    expect(g.links.map((l) => l.id)).toEqual(["main>a1", "session:s-rev>r1"]);
    expect(node(g, MAIN_NODE_ID)).toMatchObject({ status: "waiting", prompt: "Implement issue 12", tokens: null });
    expect(node(g, "session:s-rev")).toMatchObject({ status: "working", prompt: "Review the change", tokens: 15 });
  });

  it("ends only the closed session, and every session with a final run state", () => {
    const events = ticketRun();
    const closed = [...events, inSession(ev({ type: "session.ended", outcome: "closed" }), "s-rev")];
    let g = buildRunGraph(closed);
    expect(node(g, "session:s-rev").status).toBe("done");
    expect(node(g, "r1").status).toBe("stopped");
    expect(node(g, MAIN_NODE_ID).status).toBe("waiting");
    g = buildRunGraph([...closed, inSession(ev({ type: "run.state_changed", state: "discarded" }), null)]);
    expect(node(g, MAIN_NODE_ID).status).toBe("stopped");
    expect(node(g, "session:s-rev").status).toBe("done");
  });

  it("ignores pipeline events that name no agent", () => {
    const g = buildRunGraph(
      script(() => [
        inSession(ev({ type: "stage.started", stage: "gates", round: 1 }), null),
        inSession(ev({ type: "gate.started", gate_id: "tests", round: 1 }), null),
        inSession(ev({ type: "diff.captured", round: 1, base_sha: "abc", files: [], patch: "", truncated: false }), null),
      ]),
    );
    expect(g.nodes).toEqual([]);
    expect(g.lastCursor).toBe(3);
  });
});

describe("buildRunGraph with a previous graph", () => {
  const events = script(() => [
    ev({ type: "session.started", model: "opus", cwd: "/w", permission_mode: "dontAsk" }),
    ev({ type: "message.user", text: "audit", source: "human" }),
    ev(agentStart("Explore", null), "a1"),
    ev(toolStart("t1", "Read", { file_path: "a.ts" }), "a1"),
    ev(agentStart("reviewer", null), "a2"),
    ev(toolStart("t2", "Grep", { pattern: "x" }), "a2"),
    ev(toolEnd("t2"), "a2"),
    ev({ type: "agent.ended", outcome: "completed" }, "a2"),
    ev(toolEnd("t1"), "a1"),
  ]);

  it("keeps the objects of the nodes and links that did not change", () => {
    const before = buildRunGraph(events, { upTo: 6 });
    const after = buildRunGraph(events, { upTo: 8, previous: before });
    expect(after).toEqual(buildRunGraph(events, { upTo: 8 }));
    expect(node(after, MAIN_NODE_ID)).toBe(node(before, MAIN_NODE_ID));
    expect(node(after, "a1")).toBe(node(before, "a1"));
    expect(node(after, "a2")).not.toBe(node(before, "a2"));
    expect(node(after, "a2").status).toBe("done");
    expect(after.links).toBe(before.links);
    expect(after.nodes).not.toBe(before.nodes);
  });

  it("gives a new object to a node whose current tool changed, and keeps the lists when nothing changed", () => {
    const before = buildRunGraph(events, { upTo: 8 });
    const after = buildRunGraph(events, { upTo: 9, previous: before });
    expect(node(before, "a1").currentTool?.toolUseId).toBe("t1");
    expect(node(after, "a1")).not.toBe(node(before, "a1"));
    expect(node(after, "a1").currentTool).toBeNull();

    const same = buildRunGraph(events, { upTo: 9, previous: after });
    expect(same.nodes).toBe(after.nodes);
    expect(same.links).toBe(after.links);
  });

  it("keeps unchanged nodes when the replay goes back, and drops nodes that did not exist yet", () => {
    const end = buildRunGraph(events);
    const back = buildRunGraph(events, { upTo: 4, previous: end });
    expect(back).toEqual(buildRunGraph(events, { upTo: 4 }));
    expect(back.nodes.map((n) => n.id)).toEqual([MAIN_NODE_ID, "a1"]);
    expect(node(back, MAIN_NODE_ID)).toBe(node(end, MAIN_NODE_ID));
    expect(node(back, "a1")).not.toBe(node(end, "a1"));
  });

  it("createGraphBuilder passes each result to the next build", () => {
    const build = createGraphBuilder();
    const first = build(events.slice(0, 6));
    const second = build(events.slice(0, 8));
    expect(node(second, "a1")).toBe(node(first, "a1"));
    expect(build(events.slice(0, 8)).nodes).toBe(second.nodes);
  });
});

describe("activityOf", () => {
  it.each([
    ["Read", "read"],
    ["Grep", "search"],
    ["Glob", "search"],
    ["Bash", "shell"],
    ["run_terminal_command", "shell"],
    ["search_replace", "edit"],
    ["read_file", "read"],
    ["Edit", "edit"],
    ["MultiEdit", "edit"],
    ["Write", "edit"],
    ["NotebookEdit", "edit"],
    ["Agent", "agent"],
    ["Task", "agent"],
    ["WebFetch", "web"],
    ["WebSearch", "web"],
    ["TodoWrite", "other"],
    ["mcp__github__create_issue", "other"],
    ["toString", "other"],
  ] as const)("%s is %s", (name, cls) => {
    expect(activityOf(name)).toBe(cls);
  });
});
