import { Canvas } from "@react-three/fiber";
import { Component, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Camera } from "three";
import { useQuiet } from "../motion.ts";
import type { GraphNode, NodeStatus, PulseClass, RunGraph } from "../graph/model.ts";
import type { SceneEngine } from "./engine.ts";
import { formatCost, formatTokens, PULSE_KINDS, readPalette, STATUSES, STATUS_STYLE, type Palette } from "./mapping.ts";
import { useOpenTurnCost } from "../ui/shared/openTurnCost.ts";
import SceneContent from "./SceneContent.tsx";
import { readLegendOpen, storeLegendOpen } from "./legend.ts";
import { webglAvailable } from "./webgl.ts";
import "./scene.css";

export type RunSceneProps = {
  graph: RunGraph;
  selectedId: string | null;
  onSelect(nodeId: string | null): void;
};

// Set by a debug page (the scene lab) to read node screen positions; never set by the app.
type DebugHook = {
  project?(id: string): [number, number] | null;
  // CPU time of one frame of the render loop (scene update and render submission), in ms.
  frameCost?(ms: number): void;
  info?(): { geometries: number; textures: number; programs: number };
};
declare global {
  interface Window {
    __brtSceneDebug?: DebugHook;
  }
}

export default function RunScene({ graph, selectedId, onSelect }: RunSceneProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [supported] = useState(webglAvailable);
  const [failure, setFailure] = useState<string | null>(null);
  const [palette, setPalette] = useState<Palette | null>(null);
  const quiet = useQuiet();
  const [labelLayer, setLabelLayer] = useState<HTMLDivElement | null>(null);
  const [card, setCard] = useState<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [fitRequest, setFitRequest] = useState(0);
  const [obstacles, setObstacles] = useState<SceneEngine["obstacles"]>([]);

  // Labels keep clear of the overlays; their boxes only change on resize or when the legend folds.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver !== "function") return;
    const measure = () => {
      // The labels are placed in the picture, which gives the open legend a column of its own on a wide screen.
      const base = (viewRef.current ?? root).getBoundingClientRect();
      const rects = [...root.querySelectorAll(".brt-scene-legend, .brt-scene-tools")].map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left - base.left - 4, top: r.top - base.top - 4, width: r.width + 8, height: r.height + 8 };
      });
      setObstacles(rects);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    if (viewRef.current) ro.observe(viewRef.current);
    for (const el of root.querySelectorAll(".brt-scene-legend, .brt-scene-tools")) ro.observe(el);
    return () => ro.disconnect();
  }, [palette]);

  useLayoutEffect(() => {
    if (rootRef.current) setPalette(readPalette(rootRef.current));
  }, []);

  const engineCamera = useRef<Camera | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const select = useCallback((id: string | null) => onSelectRef.current(id), []);

  const onEngine = useCallback((engine: SceneEngine | null) => {
    const hook = window.__brtSceneDebug;
    if (!hook) return;
    if (!engine) {
      delete hook.project;
      return;
    }
    hook.project = (id) => {
      const canvas = rootRef.current?.querySelector("canvas");
      const cam = engineCamera.current;
      if (!canvas || !cam) return null;
      return engine.project(id, cam, canvas.clientWidth, canvas.clientHeight);
    };
  }, []);
  const hovered = hoveredId === null ? undefined : graph.nodes.find((n) => n.id === hoveredId);

  if (!supported || failure !== null) {
    return (
      <div ref={rootRef} className="brt-scene dark brt-scene-unavailable" role="status">
        <div>
          <strong>3D is not available here.</strong>
          <p>{failure ?? "This browser cannot create a WebGL 2 context. The 2D graph shows the same run."}</p>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="brt-scene dark">
      <div ref={viewRef} className="brt-scene-view">
        {palette && (
          <SceneBoundary onError={(msg) => setFailure(msg)}>
            <Canvas
              flat
              dpr={[1, 2]}
              camera={{ fov: 45, near: 0.1, far: 2000, position: [0, 16, 36] }}
              gl={{ antialias: false, powerPreference: "high-performance", stencil: false }}
              onCreated={({ gl, camera }) => {
                engineCamera.current = camera;
                gl.domElement.addEventListener("webglcontextlost", (e) => {
                  e.preventDefault();
                  // Unmounting the canvas also loses the context; an earlier, more useful message must stay.
                  setFailure((earlier) => earlier ?? "The graphics context was lost (the GPU was reset or is busy). Reload the page to try again.");
                });
              }}
              aria-label="3D view of the agent tree of this run"
            >
              <SceneContent
                graph={graph}
                selectedId={selectedId}
                onSelect={select}
                onHover={setHoveredId}
                palette={palette}
                reduced={quiet}
                labelLayer={labelLayer}
                card={card}
                fitRequest={fitRequest}
                obstacles={obstacles}
                onEngine={onEngine}
              />
            </Canvas>
          </SceneBoundary>
        )}
        <div ref={setLabelLayer} className="brt-scene-labels" aria-hidden="true" />
        <div ref={setCard} className="brt-scene-card" hidden={!hovered}>
          {hovered && <HoverCard node={hovered} />}
        </div>
      </div>
      <div className="brt-scene-tools">
        <button type="button" onClick={() => setFitRequest((n) => n + 1)} title="Show the whole tree">
          Fit
        </button>
      </div>
      {palette && <Legend palette={palette} />}
    </div>
  );
}

class SceneBoundary extends Component<{ onError(msg: string): void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    this.props.onError(`The 3D view stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function HoverCard({ node }: { node: GraphNode }) {
  const spent = useOpenTurnCost(node, node.costUsdEstimate === null ? null : formatCost(node.costUsdEstimate)) ?? formatCost(null);
  return (
    <>
      <div className="brt-scene-card-title">
        <span>{node.label}</span>
        <span className="brt-scene-card-status" data-status={node.status}>
          {node.status}
        </span>
      </div>
      {node.description && <div className="brt-scene-card-desc">{node.description}</div>}
      <dl>
        {node.currentTool && (
          <>
            <dt>Tool</dt>
            <dd>
              <b>{node.currentTool.name}</b> {node.currentTool.summary}
            </dd>
          </>
        )}
        {node.kind === "subagent" && node.tokens === null ? (
          <>
            <dt>Context</dt>
            <dd>{formatTokens(node.contextTokens)}</dd>
          </>
        ) : (
          <>
            <dt>Tokens</dt>
            <dd>{formatTokens(node.tokens)}</dd>
            <dt>Cost</dt>
            <dd>{spent}</dd>
          </>
        )}
        <dt>Tools</dt>
        <dd>
          {node.toolCount} calls
          {node.errorCount > 0 && `, ${node.errorCount} failed`}
          {node.deniedCount > 0 && `, ${node.deniedCount} denied`}
        </dd>
      </dl>
    </>
  );
}

const STATUS_HINT: Record<NodeStatus, string> = {
  working: "ring, breathing",
  waiting: "between turns",
  done: "dim",
  failed: "diamond",
  stopped: "cube",
};

function StatusGlyph({ status, color }: { status: NodeStatus; color: string }) {
  const style = STATUS_STYLE[status];
  const opacity = Math.min(1, style.brightness);
  return (
    <svg width="18" height="18" viewBox="-9 -9 18 18" aria-hidden="true">
      {style.shape === "sphere" && <circle r="5" fill={color} opacity={opacity} />}
      {style.shape === "octahedron" && <path d="M0 -6.5 L6 0 L0 6.5 L-6 0 Z" fill={color} />}
      {style.shape === "box" && <rect x="-4.5" y="-4.5" width="9" height="9" fill={color} opacity={0.8} />}
      {style.ring && <ellipse rx="8" ry="3.2" fill="none" stroke={color} strokeWidth="1.3" />}
    </svg>
  );
}

const PULSE_LABEL: Partial<Record<PulseClass, string>> = { other: "other tool" };

const LEGEND_KEY = "brt.scene.legend";

function Legend({ palette }: { palette: Palette }) {
  const [open, setOpen] = useState(() => readLegendOpen(LEGEND_KEY));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    storeLegendOpen(LEGEND_KEY, next);
  };
  return (
    <div className="brt-scene-legend" data-open={open}>
      <button type="button" className="brt-scene-legend-toggle" onClick={toggle} aria-expanded={open}>
        Legend
      </button>
      {open && (
        <div className="brt-scene-legend-body">
          <ul className="brt-scene-legend-status">
            {STATUSES.map((s) => (
              <li key={s}>
                <StatusGlyph status={s} color={palette.status[s]} />
                <span>{s}</span>
                <span className="brt-scene-legend-hint">{STATUS_HINT[s]}</span>
              </li>
            ))}
          </ul>
          <div className="brt-scene-legend-row">
            <svg width="40" height="16" viewBox="0 0 40 16" aria-hidden="true">
              <circle cx="5" cy="8" r="3" fill={palette.ui.muted} />
              <circle cx="16" cy="8" r="4.5" fill={palette.ui.muted} />
              <circle cx="31" cy="8" r="6.5" fill={palette.ui.muted} />
            </svg>
            <span>size = tokens, or context size for a subagent (log); centre = main agent; outer ring = deeper subagent</span>
          </div>
          <div className="brt-scene-legend-row">
            <svg width="40" height="16" viewBox="0 0 40 16" aria-hidden="true">
              <circle cx="8" cy="8" r="3" fill={palette.status.failed} />
              <path d="M26 3 L31 12 L21 12 Z" fill={palette.status.waiting} />
            </svg>
            <span>orbiting dots = failed tool calls, triangles = denied calls</span>
          </div>
          <div className="brt-scene-legend-pulses">
            <span>light on a link = one event:</span>
            {PULSE_KINDS.map((k) => (
              <span key={k} className="brt-scene-legend-pulse">
                <i style={{ background: palette.pulse[k] }} />
                {PULSE_LABEL[k] ?? k}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
