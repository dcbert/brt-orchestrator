import {
  MAIN_NODE_ID,
  type ActivityClass,
  type GraphNode,
  type GraphPulse,
  type NodeStatus,
  type PulseClass,
  type RunGraph,
} from "../graph/model.ts";

// Synthetic runs for the scene lab and tests. Deterministic for a given seed and sequence of steps.

export type SampleOptions = {
  nodes: number;
  depth: number;
  live: boolean;
  seed?: number;
  pulseWindow?: number;
};

export type SampleRun = {
  graph(): RunGraph;
  // Advance the clock; only a live run changes.
  step(ms: number): void;
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AGENT_TYPES = ["Explore", "general-purpose", "repo-scout", "reviewer", "implementer", "Plan", "test-runner"];

const TASKS = [
  "Find where the pulse window is defined",
  "Map the event store schema",
  "Review the runner reconnect logic",
  "Check how the spool replays events",
  "List every consumer of RunGraph",
  "Search fixtures for policy denials",
  "Measure the gate executor timeouts",
  "Read the session driver interface",
];

const TOOLS: { name: string; activity: ActivityClass; summaries: string[] }[] = [
  { name: "Read", activity: "read", summaries: ["packages/server/src/store/store.ts", "docs/architecture.md", "packages/runner/src/hub/spool.ts"] },
  { name: "Grep", activity: "search", summaries: ["\"pulseWindow\" in packages/", "\"agent_id\" in fixtures", "\"PROTOCOL_VERSION\""] },
  { name: "Bash", activity: "shell", summaries: ["git log --oneline -20", "rg -n \"denied\" packages", "ls packages/testkit/fixtures"] },
  { name: "Edit", activity: "edit", summaries: ["packages/web/src/api.ts", "packages/runner/src/session/policy.ts"] },
  { name: "Agent", activity: "agent", summaries: ["repo-scout: find consumers", "Explore: map the store"] },
  { name: "WebFetch", activity: "web", summaries: ["code.claude.com/docs/en/hooks"] },
];

const BASE_TIME = Date.parse("2026-12-13T09:00:00Z");

export function createSampleRun(options: SampleOptions): SampleRun {
  const rand = mulberry32(options.seed ?? 7);
  const target = Math.max(1, Math.floor(options.nodes));
  const maxDepth = Math.max(1, Math.floor(options.depth));
  const pulseWindow = options.pulseWindow ?? 200;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;

  let clock = 0;
  let cursor = 0;
  const nodes: GraphNode[] = [];
  const links: RunGraph["links"] = [];
  const pulses: GraphPulse[] = [];
  // Per node: when it next acts and when it ends (live only).
  const timers = new Map<string, { next: number; end: number }>();

  const iso = () => new Date(BASE_TIME + clock).toISOString();

  const emit = (node: GraphNode, kind: PulseClass) => {
    cursor += 1;
    pulses.push({
      cursor,
      nodeId: node.id,
      linkId: node.parentId === null ? null : `${node.parentId}>${node.id}`,
      kind,
      ts: iso(),
    });
    if (pulses.length > pulseWindow) pulses.splice(0, pulses.length - pulseWindow);
  };

  const setTool = (node: GraphNode) => {
    const tool = pick(TOOLS);
    cursor += 1;
    node.currentTool = { toolUseId: `tu-${cursor}`, name: tool.name, summary: pick(tool.summaries), activity: tool.activity };
    node.toolCount += 1;
    node.tokens = (node.tokens ?? 0) + Math.floor(400 + rand() * 6000);
    node.costUsdEstimate = Math.round((node.tokens / 1_000_000) * 9 * 1000) / 1000;
    emit(node, tool.activity);
  };

  const main: GraphNode = {
    id: MAIN_NODE_ID,
    parentId: null,
    depth: 0,
    kind: "session",
    label: "main",
    description: "Count the test files and list the fixtures they share",
    prompt: "Count the test files in this repo and tell me which fixtures they share.",
    status: "working",
    currentTool: null,
    toolCount: 0,
    errorCount: 0,
    deniedCount: 0,
    tokens: 24_000,
    contextTokens: null,
    costUsdEstimate: 0.21,
    lastText: null,
    startedCursor: 0,
    endedCursor: null,
    startedAt: iso(),
    endedAt: null,
  };
  nodes.push(main);
  setTool(main);
  timers.set(main.id, { next: 600, end: Number.POSITIVE_INFINITY });

  const spawn = () => {
    const parents = nodes.filter((n) => n.depth < maxDepth && (n.status === "working" || !options.live));
    if (parents.length === 0) return;
    // Favour shallow parents so the tree is bushy near the core, as real runs are.
    const parent = rand() < 0.45 ? main : pick(parents);
    const index = nodes.length;
    cursor += 1;
    const node: GraphNode = {
      id: `agent-${String(index).padStart(3, "0")}`,
      parentId: parent.id,
      depth: parent.depth + 1,
      kind: "subagent",
      label: pick(AGENT_TYPES),
      description: pick(TASKS),
      prompt: null,
      status: "working",
      currentTool: null,
      toolCount: 0,
      errorCount: 0,
      deniedCount: 0,
      tokens: null,
      contextTokens: rand() < 0.15 ? null : Math.floor(500 + rand() * 4000),
      costUsdEstimate: null,
      lastText: null,
      startedCursor: cursor,
      endedCursor: null,
      startedAt: iso(),
      endedAt: null,
    };
    nodes.push(node);
    links.push({ id: `${parent.id}>${node.id}`, source: parent.id, target: node.id });
    emit(node, "spawn");
    timers.set(node.id, { next: clock + 300 + rand() * 900, end: clock + 8_000 + rand() * 40_000 });
  };

  const finish = (node: GraphNode, status: NodeStatus) => {
    node.status = status;
    node.currentTool = null;
    cursor += 1;
    node.endedCursor = cursor;
    node.endedAt = iso();
    node.lastText = status === "done" ? "Found 14 test files; 3 share tests/fixtures/run.json." : null;
    emit(node, "message");
  };

  const endStatus = (): NodeStatus => {
    const r = rand();
    return r < 0.82 ? "done" : r < 0.92 ? "failed" : "stopped";
  };

  const act = (node: GraphNode) => {
    const r = rand();
    if (r < 0.02) {
      node.deniedCount += 1;
      emit(node, "denied");
    } else if (r < 0.05) {
      node.errorCount += 1;
      setTool(node);
    } else if (r < 0.25) {
      emit(node, "message");
    } else {
      setTool(node);
    }
  };

  if (!options.live) {
    while (nodes.length < target) spawn();
    // A static run is shown between two turns of the main agent.
    main.status = "waiting";
    main.currentTool = null;
    for (const node of nodes) {
      if (node === main) continue;
      if (rand() < 0.3) {
        setTool(node);
        if (rand() < 0.2) node.errorCount = 1 + Math.floor(rand() * 3);
        if (rand() < 0.1) node.deniedCount = 1 + Math.floor(rand() * 2);
      } else {
        node.toolCount = 2 + Math.floor(rand() * 20);
        node.tokens = node.tokens === null ? null : node.tokens * (2 + Math.floor(rand() * 40));
        const status = endStatus();
        if (status === "failed") node.errorCount = 1 + Math.floor(rand() * 2);
        finish(node, status);
      }
    }
  }

  const spawnEvery = options.live ? Math.max(40, 12_000 / target) : Number.POSITIVE_INFINITY;
  let nextSpawn = 200;

  const step = (ms: number) => {
    if (!options.live) return;
    const end = clock + ms;
    while (clock < end) {
      clock = Math.min(end, clock + 50);
      while (nodes.length < target && clock >= nextSpawn) {
        spawn();
        nextSpawn += spawnEvery * (0.5 + rand());
      }
      for (const node of nodes) {
        if (node.status !== "working") continue;
        const t = timers.get(node.id);
        if (!t) continue;
        if (clock >= t.end) {
          const status = endStatus();
          if (status === "failed") node.errorCount = Math.max(1, node.errorCount);
          finish(node, status);
        } else if (clock >= t.next) {
          act(node);
          t.next = clock + 500 + rand() * 2000;
        }
      }
    }
  };

  const graph = (): RunGraph => ({
    nodes: nodes.map((n) => ({ ...n, currentTool: n.currentTool ? { ...n.currentTool } : null })),
    links: links.slice(),
    pulses: pulses.slice(),
    lastCursor: cursor,
  });

  return { graph, step };
}
