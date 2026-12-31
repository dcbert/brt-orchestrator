import {
  Background,
  BackgroundVariant,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewportStore,
  type Edge,
  type Node,
  type OnNodesChange,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Keyboard, Maximize, Minus, Plus } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { EmptyState } from "../../components/app/empty-state.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { cost, plainLine } from "../../format.ts";
import { useOpenTurnCost } from "../shared/openTurnCost.ts";
import { keepUnchanged } from "../../graph/build.ts";
import { autoViewport, layoutTree, NODE_HEIGHT, NODE_WIDTH, type TreeLayout } from "../../graph/layout.ts";
import { nodeTitle, type GraphNode, type RunGraph } from "../../graph/model.ts";
import { useQuiet } from "../../motion.ts";
import { agentName, GraphSummary, statusWords, worstProblem } from "./GraphSummary.tsx";
import { Hint } from "../shared/Hint.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { useRovingFocus } from "../shared/roving.ts";
import { Mark } from "../../components/app/mark.tsx";
import { NODE_STATUS_COLOUR } from "../shared/state.tsx";

type AgentNodeData = { node: GraphNode };
type AgentFlowNode = Node<AgentNodeData, "agent">;

export type GraphViewProps = {
  graph: RunGraph;
  selectedId: string | null;
  onSelect(nodeId: string | null): void;
};

export function GraphView(props: GraphViewProps) {
  if (props.graph.nodes.length === 0) {
    return (
      <div className="grid h-full place-items-center px-6" data-testid="graph">
        <EmptyState
          title="No agent has started yet"
          body="The agents of this run show here when its session starts. If you moved the replay back, move it forward or go back to live."
          className="max-w-lg"
        />
      </div>
    );
  }
  return (
    <ReactFlowProvider>
      <Flow {...props} />
    </ReactFlowProvider>
  );
}

const nodeTypes = { agent: memo(AgentNodeCard) };

const compactTokens = (n: number) => (n < 1000 ? `${n}` : n < 1_000_000 ? `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k` : `${(n / 1_000_000).toFixed(1)}M`);

const isLoud = (n: GraphNode) => n.status === "failed" || n.status === "waiting";

const PAN_STEP = 160;

// Top to bottom, then left to right: the order a person reads the tree in, and the depth-first order of the layout.
function readingOrder(nodes: readonly GraphNode[], layout: TreeLayout): string[] {
  const at = (id: string) => layout.positions.get(id) ?? { x: 0, y: 0 };
  return nodes.map((n) => n.id).sort((a, b) => at(a).y - at(b).y || at(a).x - at(b).x);
}

function nodeElement(root: HTMLElement | null, id: string): HTMLElement | null {
  if (!root) return null;
  for (const el of root.querySelectorAll<HTMLElement>(".react-flow__node")) if (el.dataset.id === id) return el;
  return null;
}

function Flow({ graph, selectedId, onSelect }: GraphViewProps) {
  const flow = useReactFlow<AgentFlowNode, Edge>();
  const quiet = useQuiet();
  const rootRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(() => layoutTree(graph.nodes), [graph.nodes]);
  const byId = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);
  const order = useMemo(() => readingOrder(graph.nodes, layout), [graph.nodes, layout]);
  const duration = quiet ? 0 : 250;

  // The one node in the Tab order. It follows the selection, and the arrow keys move it.
  const [cursor, setCursor] = useState<string | null>(null);
  // The most severe problem: the first failed agent, else the first that waits for a person.
  const firstProblem = useMemo(() => {
    for (const kind of ["failed", "waiting"] as const) {
      const id = order.find((o) => byId.get(o)?.status === kind);
      if (id) return id;
    }
    return undefined;
  }, [order, byId]);
  const activeId = cursor && byId.has(cursor) ? cursor : selectedId && byId.has(selectedId) ? selectedId : (firstProblem ?? order[0] ?? null);
  useEffect(() => {
    if (selectedId && byId.has(selectedId)) setCursor(selectedId);
  }, [selectedId]);

  const stableNodes = useMemo(() => stableList<AgentFlowNode>(sameFlowNode), []);
  const stableEdges = useMemo(() => stableList<Edge>(sameEdge), []);

  const nodes = useMemo<AgentFlowNode[]>(
    () =>
      stableNodes(
        graph.nodes.map((n) => ({
          id: n.id,
          type: "agent",
          position: layout.positions.get(n.id) ?? { x: 0, y: 0 },
          data: { node: n },
          width: NODE_WIDTH,
          height: NODE_HEIGHT,
          selected: n.id === selectedId,
          draggable: false,
          connectable: false,
          ariaLabel: nodeLabel(n),
          domAttributes: { tabIndex: n.id === activeId ? 0 : -1 },
        })),
      ),
    [graph.nodes, layout, selectedId, activeId, stableNodes],
  );

  const edges = useMemo<Edge[]>(
    () =>
      stableEdges(
        graph.links.map((l) => {
          const child = byId.get(l.target);
          const working = child?.status === "working";
          const highlighted = selectedId !== null && (l.source === selectedId || l.target === selectedId);
          return {
            id: l.id,
            source: l.source,
            target: l.target,
            type: "smoothstep",
            animated: working && !quiet,
            focusable: false,
            selectable: false,
            style: {
              stroke: child ? NODE_STATUS_COLOUR[child.status] : "var(--color-line-strong)",
              strokeWidth: highlighted ? 2.5 : working ? 2 : 1.5,
              opacity: working || highlighted ? 1 : 0.55,
            },
          };
        }),
      ),
    [graph.links, byId, quiet, selectedId, stableEdges],
  );

  // Selection is owned by the URL; React Flow only reports clicks, Enter and Escape on a focused node here.
  const onNodesChange = useCallback<OnNodesChange<AgentFlowNode>>(
    (changes) => {
      const selects = changes.getByType("select");
      const picked = selects.find((c) => c.selected);
      if (picked) {
        if (picked.id !== selectedId) onSelect(picked.id);
        return;
      }
      if (selects.some((c) => c.id === selectedId)) onSelect(null);
    },
    [onSelect, selectedId],
  );

  // Follow new nodes with fit-view until the user pans or zooms by hand; the fit button starts it again.
  const userMoved = useRef(false);
  const count = graph.nodes.length;
  const width = useViewportStore((s) => s.width);
  const height = useViewportStore((s) => s.height);
  const focusId = useMemo(() => {
    let newest: GraphNode | null = null;
    for (const n of graph.nodes) if (n.status === "working" && n.kind === "subagent" && (!newest || n.startedCursor > newest.startedCursor)) newest = n;
    return newest?.id ?? null;
  }, [graph.nodes]);
  // The view shows the selected agent, else on open the most severe problem, and after that the newest working subagent.
  const opened = useRef(false);
  useEffect(() => {
    if (userMoved.current || count === 0 || width === 0) return;
    const linked = selectedId && byId.has(selectedId) ? selectedId : null;
    const target = linked ?? (opened.current ? (focusId ?? firstProblem) : (firstProblem ?? focusId));
    opened.current = true;
    const focus = target ? (layout.positions.get(target) ?? null) : null;
    void flow.setViewport(autoViewport(layout, { width, height }, focus), { duration });
    // Re-run when nodes are added, the pane resizes or another node becomes the newest working one.
  }, [count, width, height, focusId, flow, quiet]);

  // A node selected from outside (a link, the URL) is brought into view when it is off screen.
  useEffect(() => {
    if (!selectedId) return;
    const p = layout.positions.get(selectedId);
    if (!p || width === 0) return;
    const { x, y, zoom } = flow.getViewport();
    const left = p.x * zoom + x;
    const top = p.y * zoom + y;
    const inside = left >= 0 && top >= 0 && left + NODE_WIDTH * zoom <= width && top + NODE_HEIGHT * zoom <= height;
    if (!inside) {
      userMoved.current = true;
      void flow.setCenter(p.x + NODE_WIDTH / 2, p.y + NODE_HEIGHT / 2, { zoom: Math.max(zoom, 0.8), duration: quiet ? 0 : 300 });
    }
    // Only when the selection changes or the pane gets its size, not on every layout change.
  }, [selectedId, width > 0]);

  // Large graphs draw only the nodes on screen, so a node the arrow keys reach may not exist yet: centre it, then focus it.
  const pendingFocus = useRef<string | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  useEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    let tries = 0;
    let frame = 0;
    const attempt = () => {
      const el = nodeElement(rootRef.current, id);
      if (el) {
        pendingFocus.current = null;
        el.focus();
        return;
      }
      if (tries === 0) {
        const p = layout.positions.get(id);
        if (p) void flow.setCenter(p.x + NODE_WIDTH / 2, p.y + NODE_HEIGHT / 2, { zoom: flow.getZoom(), duration: 0 });
      }
      if (++tries < 30) frame = requestAnimationFrame(attempt);
    };
    attempt();
    return () => cancelAnimationFrame(frame);
  }, [focusRequest]);

  // A focused node that goes away (a replay step back) hands the focus to the nearest node left, never to the page.
  const focusedNode = useRef<{ id: string; index: number } | null>(null);
  const previousOrder = useRef(order);
  useLayoutEffect(() => {
    const old = previousOrder.current;
    previousOrder.current = order;
    const was = focusedNode.current;
    if (!was || byId.has(was.id)) return;
    focusedNode.current = null;
    // React Flow removes the card a moment later, so look at the focus on the next frame.
    const frame = requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const index = Math.min(Math.max(0, old.indexOf(was.id)), order.length - 1);
      const next = order.slice(0, index + 1).reverse()[0] ?? order[0];
      if (next) moveTo(next);
      else rootRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [order]);

  const moveTo = (id: string | null | undefined) => {
    if (!id) return;
    userMoved.current = true;
    pendingFocus.current = id;
    setCursor(id);
    setFocusRequest((n) => n + 1);
  };

  const zoomIn = () => {
    userMoved.current = true;
    void flow.zoomIn({ duration });
  };
  const zoomOut = () => {
    userMoved.current = true;
    void flow.zoomOut({ duration });
  };
  const fit = () => {
    userMoved.current = false;
    void flow.fitView({ padding: 0.15, maxZoom: 1, duration });
  };
  const pan = (dx: number, dy: number) => {
    userMoved.current = true;
    const v = flow.getViewport();
    void flow.setViewport({ x: v.x + dx, y: v.y + dy, zoom: v.zoom }, { duration });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as HTMLElement;
    const id = target.classList.contains("react-flow__node") ? (target.dataset.id ?? null) : null;
    const arrows: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    const arrow = arrows[e.key];
    const view: Record<string, () => void> = { "+": zoomIn, "=": zoomIn, "-": zoomOut, "0": fit };
    if (e.shiftKey && arrow) {
      e.preventDefault();
      pan(arrow[0] * PAN_STEP, arrow[1] * PAN_STEP);
      return;
    }
    const action = view[e.key];
    if (action) {
      e.preventDefault();
      action();
      return;
    }
    if (!id) return;
    const at = order.indexOf(id);
    let next: string | null | undefined;
    if (e.key === "ArrowDown") next = order[at + 1];
    else if (e.key === "ArrowUp") next = order[at - 1];
    else if (e.key === "ArrowLeft") next = byId.get(id)?.parentId;
    else if (e.key === "ArrowRight") next = order.find((o) => byId.get(o)?.parentId === id);
    else if (e.key === "Home") next = order[0];
    else if (e.key === "End") next = order.at(-1);
    else return;
    e.preventDefault();
    moveTo(next);
  };

  // The attribution link would sit between the selected node and its details in the Tab order; it stays visible.
  useEffect(() => {
    for (const a of rootRef.current?.querySelectorAll<HTMLElement>(".react-flow__attribution a") ?? []) a.tabIndex = -1;
  }, []);

  const activePos = activeId ? layout.positions.get(activeId) : undefined;
  const activeOnScreen = useViewportStore((s) => {
    if (!activePos) return true;
    const [x, y, zoom] = s.transform;
    const left = activePos.x * zoom + x;
    const top = activePos.y * zoom + y;
    return left + NODE_WIDTH * zoom > 4 && top + NODE_HEIGHT * zoom > 4 && left < s.width - 4 && top < s.height - 4;
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <GraphSummary graph={graph} selectedId={selectedId} onSelect={onSelect}>
        <ViewControls onZoomIn={zoomIn} onZoomOut={zoomOut} onFit={fit} onPan={pan} />
      </GraphSummary>
      <div
        ref={rootRef}
        className="brt-flow min-h-0 w-full flex-1"
        data-testid="graph"
        onKeyDown={onKeyDown}
        // With the node of the Tab order off screen (not drawn), the graph itself takes the Tab stop and brings it back.
        tabIndex={activeOnScreen ? undefined : 0}
        aria-label={activeOnScreen ? undefined : "Agent graph. The current agent is off screen; focus here brings it back."}
        onFocus={(e) => {
          const id = e.target.classList.contains("react-flow__node") ? e.target.dataset.id : undefined;
          if (id) focusedNode.current = { id, index: order.indexOf(id) };
          if (e.target === e.currentTarget && activeId) moveTo(activeId);
        }}
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) focusedNode.current = null;
        }}
      >
        <ReactFlow<AgentFlowNode, Edge>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onMoveStart={(event) => {
            if (event) userMoved.current = true;
          }}
          minZoom={0.04}
          maxZoom={1.6}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable
          edgesFocusable={false}
          elementsSelectable
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          onlyRenderVisibleElements={count > 60}
          panOnScroll
          zoomOnScroll={false}
          zoomOnPinch
          zoomActivationKeyCode={["Control", "Meta"]}
          ariaLabelConfig={{ "node.a11yDescription.default": "Arrow keys move between agents. Enter opens the details, Escape closes them." }}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--color-line-strong)" />
          {/* A very tall, narrow tree makes the minimap an empty box with a thin line. */}
          {count > 6 && layout.height < layout.width * 5 && (
            <MiniMap
              pannable
              zoomable
              position="bottom-right"
              nodeColor={(n) => {
                const data = n.data as AgentNodeData | undefined;
                return data ? NODE_STATUS_COLOUR[data.node.status] : "var(--color-line-strong)";
              }}
              nodeBorderRadius={6}
              maskColor="color-mix(in oklab, var(--color-canvas) 72%, transparent)"
              bgColor="var(--color-surface)"
              ariaLabel="Overview of the agent tree"
            />
          )}
        </ReactFlow>
      </div>
    </div>
  );
}

function nodeLabel(n: GraphNode): string {
  const parts = [agentName(n)];
  if (n.description) parts.push(n.description);
  parts.push(statusWords(n).label);
  if (n.errorCount > 0) parts.push(`${n.errorCount} ${n.errorCount === 1 ? "tool error" : "tool errors"}`);
  if (n.deniedCount > 0) parts.push(`${n.deniedCount} denied`);
  return parts.join(", ");
}

function ViewControls({ onZoomIn, onZoomOut, onFit, onPan }: { onZoomIn(): void; onZoomOut(): void; onFit(): void; onPan(dx: number, dy: number): void }) {
  const roving = useRovingFocus(["out", "in", "fit", "keys"]);
  const icon = "text-muted hover:text-fg";
  return (
    <div role="toolbar" aria-label="Zoom and move the graph" className="flex items-center gap-0.5" ref={roving.ref} onKeyDown={roving.onKeyDown} onBlur={roving.onBlur}>
      <Hint text="Zoom out (-)">
        <Button type="button" variant="ghost" size="icon-sm" className={icon} aria-label="Zoom out" onClick={onZoomOut} {...roving.itemProps("out")}>
          <Minus />
        </Button>
      </Hint>
      <Hint text="Zoom in (+)">
        <Button type="button" variant="ghost" size="icon-sm" className={icon} aria-label="Zoom in" onClick={onZoomIn} {...roving.itemProps("in")}>
          <Plus />
        </Button>
      </Hint>
      <Hint text="Show all agents (0)">
        <Button type="button" variant="ghost" size="icon-sm" className={icon} aria-label="Show all agents" onClick={onFit} {...roving.itemProps("fit")}>
          <Maximize />
        </Button>
      </Hint>
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="sm" className={`h-8 px-2 text-body ${icon}`} aria-label="Move and keys" {...roving.itemProps("keys")}>
            <Keyboard />
            <span className="hidden @4xl:inline">Move and keys</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 space-y-3 text-body">
          <div className="flex items-center gap-3">
            <div className="grid shrink-0 grid-cols-3 gap-1" role="group" aria-label="Move the view">
              <span />
              <Button type="button" variant="outline" size="icon-sm" aria-label="Move up" onClick={() => onPan(0, PAN_STEP)}>
                <ArrowUp />
              </Button>
              <span />
              <Button type="button" variant="outline" size="icon-sm" aria-label="Move left" onClick={() => onPan(PAN_STEP, 0)}>
                <ArrowLeft />
              </Button>
              <Button type="button" variant="outline" size="icon-sm" aria-label="Move down" onClick={() => onPan(0, -PAN_STEP)}>
                <ArrowDown />
              </Button>
              <Button type="button" variant="outline" size="icon-sm" aria-label="Move right" onClick={() => onPan(-PAN_STEP, 0)}>
                <ArrowRight />
              </Button>
            </div>
            <p className="text-body text-muted">Or drag the background, scroll, or press Shift and an arrow key in the graph.</p>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-body">
            <dt className="font-mono text-fg">Tab</dt>
            <dd className="text-muted">Go to the graph, then to the details</dd>
            <dt className="font-mono text-fg">Arrows</dt>
            <dd className="text-muted">Up and down: next agent. Left: parent. Right: first subagent</dd>
            <dt className="font-mono text-fg">Enter</dt>
            <dd className="text-muted">Open the details of the agent</dd>
            <dt className="font-mono text-fg">Escape</dt>
            <dd className="text-muted">Close the details</dd>
            <dt className="font-mono text-fg">+ - 0</dt>
            <dd className="text-muted">Zoom in, zoom out, show all</dd>
            <dt className="font-mono text-fg">Ctrl + scroll</dt>
            <dd className="text-muted">Zoom with the mouse</dd>
          </dl>
        </PopoverContent>
      </Popover>
    </div>
  );
}

// React Flow redraws a node or an edge whose object changed. Keeping the old object for an unchanged one
// keeps a replay step from redrawing every card.
function stableList<T extends { id: string }>(same: (a: T, b: T) => boolean): (next: T[]) => T[] {
  let previous: T[] = [];
  return (next) => (previous = keepUnchanged(previous, next, same));
}

const sameFlowNode = (a: AgentFlowNode, b: AgentFlowNode): boolean =>
  a.data.node === b.data.node &&
  a.selected === b.selected &&
  a.position.x === b.position.x &&
  a.position.y === b.position.y &&
  a.ariaLabel === b.ariaLabel &&
  a.domAttributes?.tabIndex === b.domAttributes?.tabIndex;

function sameEdge(a: Edge, b: Edge): boolean {
  const sa = a.style ?? {};
  const sb = b.style ?? {};
  return (
    a.source === b.source &&
    a.target === b.target &&
    a.animated === b.animated &&
    sa.stroke === sb.stroke &&
    sa.strokeWidth === sb.strokeWidth &&
    sa.opacity === sb.opacity
  );
}

// The border says how much a card needs a look: thick for failed and waiting, a strong line for tool errors, a dashed one
// for stopped, the plain card edge for the rest (denials are named in words on the card). The selection is an outer ring,
// so it never hides the state.
function cardBorder(node: GraphNode, selected: boolean): string {
  const ring = selected ? " ring-2 ring-ink ring-offset-2 ring-offset-canvas" : "";
  const kind = worstProblem(node);
  if (kind === "failed") return `border-2 border-failed${ring}`;
  if (kind === "waiting") return `border-2 border-need${ring}`;
  if (kind === "errors") return `border border-ink${ring}`;
  if (kind === "stopped") return `border border-dashed border-line-strong${ring}`;
  return `border ${node.status === "working" ? "border-works" : "border-line-strong"}${ring}`;
}

function AgentNodeCard({ data, selected }: NodeProps<AgentFlowNode>) {
  const node = data.node;
  const meta = statusWords(node);
  const far = useViewportStore((s) => s.transform[2] < 0.42);
  const isMain = node.kind === "session";
  const handles = (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} className="brt-handle" />
      <Handle type="source" position={Position.Right} isConnectable={false} className="brt-handle" />
    </>
  );

  if (far) {
    // Seen from far the card is drawn at under 0.42 of its size: these sizes land near the meta and title sizes on screen.
    return (
      <div
        className={`flex h-full w-full flex-col justify-center gap-1.5 overflow-hidden rounded-lg bg-surface px-5 ${cardBorder(node, selected)}`}
        data-node-status={node.status}
        data-problem={worstProblem(node) ?? undefined}
        data-loud={isLoud(node) || undefined}
      >
        {handles}
        <span className="truncate leading-tight font-semibold text-fg" style={{ fontSize: 30 }}>
          {nodeTitle(node)}
        </span>
        <span className="flex items-center gap-2.5 leading-tight whitespace-nowrap text-fg" style={{ fontSize: 24 }}>
          {meta.mark && <Mark kind={meta.mark} className="size-6" />}
          {meta.label}
        </span>
        {node.deniedCount > 0 && (
          <span className="leading-tight whitespace-nowrap text-muted" style={{ fontSize: 24 }}>
            {node.deniedCount} denied
          </span>
        )}
      </div>
    );
  }

  const tool = node.currentTool;
  const price = cost(node.costUsdEstimate ?? undefined);
  const shown = price === null ? null : `~${price}`;
  const spent = useOpenTurnCost(node, shown);
  // The note does not fit in the last line: with a turn open the cost has a line of its own.
  const open = spent !== shown;
  const what = node.description ?? (isMain && node.prompt ? plainLine(node.prompt) : null);
  const usage = [node.tokens !== null ? `${compactTokens(node.tokens)} tokens` : null, open ? null : spent].filter(Boolean).join(", ");
  return (
    <div
      className={`relative flex h-full w-full flex-col gap-1 overflow-hidden rounded-lg bg-surface px-3 py-2.5 ${cardBorder(node, selected)}`}
      data-node-status={node.status}
      data-problem={worstProblem(node) ?? undefined}
        data-loud={isLoud(node) || undefined}
    >
      {handles}
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-body font-bold text-ink">{nodeTitle(node)}</span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-body text-fg">
          {meta.mark && <Mark kind={meta.mark} />}
          {meta.label}
        </span>
      </div>
      {what && <p className="truncate text-body text-muted">{what}</p>}
      {tool ? (
        <p className="flex min-w-0 items-center gap-1.5 text-body text-fg">
          <SpinnerIcon size={12} className="shrink-0" />
          <span className="shrink-0 font-medium">{tool.name}</span>
          <span className="min-w-0 truncate font-mono text-muted">{tool.summary}</span>
        </p>
      ) : node.lastText ? (
        <p className="truncate text-body text-fg">{plainLine(node.lastText)}</p>
      ) : null}
      {open && <p className="truncate text-count text-muted tabular-nums">{spent}</p>}
      <div className="mt-auto flex min-w-0 items-center gap-2.5 border-t border-line pt-1.5 text-count text-muted tabular-nums">
        <span className="shrink-0">
          {node.toolCount} {node.toolCount === 1 ? "tool call" : "tool calls"}
        </span>
        {node.errorCount > 0 && (
          <span className="shrink-0 font-semibold text-ink">
            {node.errorCount} {node.errorCount === 1 ? "error" : "errors"}
          </span>
        )}
        {node.deniedCount > 0 && (
          <span className="shrink-0">
            {node.deniedCount} denied
          </span>
        )}
        {usage && (
          <span className="ml-auto min-w-0 truncate">
            {node.usageIncomplete ? "at least " : ""}
            {usage}
          </span>
        )}
      </div>
    </div>
  );
}
