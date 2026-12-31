import { needsYou } from "../../board/model.ts";
import { Canvas } from "@react-three/fiber";
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Raycaster, Vector2, type Camera } from "three";
import { runHref } from "../../route.ts";
import { useQuiet } from "../../motion.ts";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { clock } from "../../ui/shell/StatusLine.tsx";
import { Hint } from "../../ui/shared/Hint.tsx";
import { stateLabel } from "../../ui/shared/state.tsx";
import { confines, sandboxWords } from "../../fleet/sandbox.ts";
import { shownFolder } from "../../format.ts";
import { formatCost, formatTokens } from "../mapping.ts";
import { turnOpen, withOpenTurn } from "../../format.ts";
import { webglAvailable } from "../webgl.ts";
import type { FleetEngine, PickId } from "./engine.ts";
import FleetContent, { type Focus } from "./FleetContent.tsx";
import { STAGES, type FleetCluster, type FleetPlatform, type FleetState } from "./model.ts";
import { ScrubberBar, useReplay } from "./Scrubber.tsx";
import type { ReplayChanges } from "./changes.ts";
import { changesUpTo, type FetchPage } from "./replay.ts";
import { ARCH_WORDS, readFleetPalette, type FleetPalette } from "./style.ts";
import { readLegendOpen, storeLegendOpen } from "../legend.ts";
import "../scene.css";
import "./fleet.css";

export type FleetSceneProps = {
  live: FleetState;
  // The connection `live` comes from: `snapshot` counts its snapshots, `staleSince` is when it stopped being live.
  // Without it (the lab) the feed is always live.
  feed?: { live: boolean; snapshot: number; staleSince: number | null };
  // Where the replay loads stored events from. Default: GET /api/events.
  fetchPage?: FetchPage;
  // Start in replay, as the lab does.
  initialMode?: "live" | "replay";
  // Hears what the replay shows, for the list "Recent changes" next to the scene; null while the scene is live.
  onReplay?(shown: ReplayChanges | null): void;
};

const OVERLAYS = ".brt-fleet-top, .brt-fleet-legend, .brt-fleet-tools";

export function openRun(c: Pick<FleetCluster, "runId" | "kind" | "needsHuman">) {
  location.hash = runHref(c.runId, c.needsHuman !== null && c.kind === "ticket" ? { tab: "evaluate" } : {});
}

// Runs that wait for the human, the one waiting longest first: the order to handle them in.
export function needsOrder(state: FleetState): FleetCluster[] {
  return state.clusters.filter((c) => needsYou(c.state)).sort((a, b) => a.changedAt - b.changedAt || a.runId.localeCompare(b.runId));
}

export default function FleetScene({ live, feed, fetchPage, initialMode = "live", onReplay }: FleetSceneProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const [supported] = useState(webglAvailable);
  const [failure, setFailure] = useState<string | null>(null);
  const [palette, setPalette] = useState<FleetPalette | null>(null);
  const quiet = useQuiet();
  const [labelLayer, setLabelLayer] = useState<HTMLDivElement | null>(null);
  const [card, setCard] = useState<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState<PickId | null>(null);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [focus, setFocus] = useState<Focus>({ kind: "fleet" });
  const [focusSeq, setFocusSeq] = useState(0);
  const [obstacles, setObstacles] = useState<FleetEngine["obstacles"]>([]);
  const [active, setActive] = useState(true);
  const namesKey = live.platforms.map((p) => `${p.id}\t${p.name}`).join("\n");
  const known = useMemo(
    () =>
      namesKey
        ? namesKey.split("\n").map((line) => {
            const [id = "", name = ""] = line.split("\t");
            return { id, name };
          })
        : [],
    [namesKey],
  );
  const replay = useReplay(fetchPage, known);
  const enterReplay = replay.enter;
  useEffect(() => {
    if (initialMode === "replay") enterReplay();
  }, [initialMode, enterReplay]);
  const state = replay.mode === "replay" && replay.state ? replay.state : live;

  // Runs travel between two states of one connection, or of one play of the replay; never over a gap or a jump.
  const stretch = state === live ? (feed && !feed.live ? null : `live ${feed?.snapshot ?? 0}`) : replay.playing ? `replay ${replay.jumps}` : null;
  const past = replay.mode === "replay" && failure === null ? replay.state : null;
  const from = replay.window[0];
  useEffect(() => {
    if (!onReplay || !past || !replay.index) return;
    onReplay({ at: past.at, changes: changesUpTo(replay.index, from, past.at, known) });
  }, [onReplay, past, replay.index, from, known]);
  const inPast = past !== null;
  useEffect(() => {
    if (!onReplay || !inPast) return;
    return () => onReplay(null);
  }, [onReplay, inPast]);

  useLayoutEffect(() => {
    if (rootRef.current) setPalette(readFleetPalette(rootRef.current));
  }, []);

  // No frames while the tab is hidden or the scene is scrolled out of view.
  useEffect(() => {
    const el = stageRef.current;
    let onScreen = true;
    const update = () => setActive(onScreen && document.visibilityState !== "hidden");
    const io =
      typeof IntersectionObserver === "function" && el
        ? new IntersectionObserver((entries) => {
            onScreen = entries.some((e) => e.isIntersecting);
            update();
          })
        : null;
    if (io && el) io.observe(el);
    document.addEventListener("visibilitychange", update);
    return () => {
      io?.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [palette]);

  useLayoutEffect(() => {
    const root = stageRef.current;
    if (!root || typeof ResizeObserver !== "function") return;
    const measure = () => {
      // The labels are placed in the picture, which gives the open legend a column of its own on a wide screen.
      const base = (viewRef.current ?? root).getBoundingClientRect();
      setObstacles(
        [...root.querySelectorAll(OVERLAYS)].map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left - base.left - 4, top: r.top - base.top - 4, width: r.width + 8, height: r.height + 8 };
        }),
      );
    };
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    if (viewRef.current) ro.observe(viewRef.current);
    for (const el of root.querySelectorAll(OVERLAYS)) ro.observe(el);
    return () => ro.disconnect();
  }, [palette]);

  const camRef = useRef<Camera | null>(null);
  const onEngine = useCallback((engine: FleetEngine | null, camera: Camera | null) => {
    camRef.current = camera;
    const hook = window.__brtFleetDebug;
    if (!hook) return;
    if (!engine) {
      delete hook.project;
      delete hook.pick;
      return;
    }
    hook.project = (id) => {
      const canvas = stageRef.current?.querySelector("canvas");
      const cam = camRef.current;
      if (!canvas || !cam) return null;
      return engine.project(id, cam, canvas.clientWidth, canvas.clientHeight);
    };
    hook.pick = (x, y) => {
      const canvas = stageRef.current?.querySelector("canvas");
      const cam = camRef.current;
      if (!canvas || !cam) return null;
      const ray = new Raycaster();
      ray.setFromCamera(new Vector2((x / canvas.clientWidth) * 2 - 1, -(y / canvas.clientHeight) * 2 + 1), cam);
      return engine.pick(ray);
    };
  }, []);

  useEffect(() => {
    const hook = window.__brtFleetDebug;
    if (hook) hook.state = state;
  }, [state]);

  const clusters = useMemo(() => new Map(state.clusters.map((c) => [c.runId, c])), [state]);
  const platforms = useMemo(() => new Map(state.platforms.map((p) => [p.id, p])), [state]);
  const needs = useMemo(() => needsOrder(state), [state]);

  useEffect(() => {
    if (focus.kind === "machine" && !platforms.has(focus.id)) setFocus({ kind: "fleet" });
  }, [focus, platforms]);

  const flyTo = (next: Focus) => {
    setFocus(next);
    setFocusSeq((n) => n + 1);
  };

  const onClick = (id: PickId | null) => {
    if (id === null) return;
    if (id.startsWith("run:")) {
      const c = clusters.get(id.slice(4));
      if (c) openRun(c);
    } else {
      flyTo({ kind: "machine", id: id.slice(8) });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Escape") {
      setSelectedRun(null);
      flyTo({ kind: "fleet" });
      e.preventDefault();
    } else if (e.key === "Enter" && selectedRun !== null) {
      const c = clusters.get(selectedRun);
      if (c) openRun(c);
      e.preventDefault();
    } else if (e.key === "Tab" && needs.length > 0) {
      // Cycle through the runs that need the human, then let focus leave the scene.
      const at = needs.findIndex((c) => c.runId === selectedRun);
      const next = e.shiftKey ? (at < 0 ? needs.length - 1 : at - 1) : at + 1;
      if (next < 0 || next >= needs.length) {
        setSelectedRun(null);
        return;
      }
      setSelectedRun(needs[next]?.runId ?? null);
      e.preventDefault();
    }
  };

  const cardRun = hovered?.startsWith("run:") ? clusters.get(hovered.slice(4)) : hovered === null && selectedRun !== null ? clusters.get(selectedRun) : undefined;
  const cardMachine = hovered?.startsWith("machine:") ? platforms.get(hovered.slice(8)) : undefined;

  if (!supported || failure !== null) {
    return (
      <div ref={rootRef} className="brt-scene dark brt-scene-unavailable brt-fleet" role="status">
        <div>
          <strong>The 3D fleet view is not available here.</strong>
          <p>{failure ?? "This browser cannot create a WebGL 2 context."}</p>
          <p>
            <a href="#/board">Open the board</a>: it shows the same runs.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="brt-fleet dark">
      <div
        ref={stageRef}
        className="brt-scene brt-fleet-stage"
        tabIndex={0}
        onKeyDown={onKeyDown}
        aria-label="3D view of the fleet. Tab moves through the runs that need you, Enter opens one, Escape shows the whole fleet."
      >
        <div ref={viewRef} className="brt-scene-view">
          {palette && (
            <SceneBoundary onError={setFailure}>
              <Canvas
                flat
                dpr={[1, 2]}
                frameloop={active ? "always" : "never"}
                camera={{ fov: 42, near: 0.5, far: 3000, position: [0, 80, 100] }}
                gl={{ antialias: false, powerPreference: "high-performance", stencil: false }}
                onCreated={({ gl }) => {
                  gl.domElement.addEventListener("webglcontextlost", (e) => {
                    e.preventDefault();
                    setFailure((earlier) => earlier ?? "The graphics context was lost (the GPU was reset or is busy). Reload the page to try again.");
                  });
                }}
              >
                <FleetContent
                  state={state}
                  stretch={stretch}
                  active={active}
                  palette={palette}
                  reduced={quiet}
                  labelLayer={labelLayer}
                  card={card}
                  focus={focus}
                  focusSeq={focusSeq}
                  selectedRun={selectedRun}
                  obstacles={obstacles}
                  onHover={setHovered}
                  onClick={onClick}
                  onEngine={onEngine}
                />
              </Canvas>
            </SceneBoundary>
          )}
          <div ref={setLabelLayer} className="brt-scene-labels" aria-hidden="true" />
          <div ref={setCard} className="brt-scene-card brt-fleet-card" hidden={!cardRun && !cardMachine}>
            {cardRun && <RunCard c={cardRun} machine={cardRun.machineId ? platforms.get(cardRun.machineId) : undefined} total={state.queue.length} />}
            {cardMachine && <MachineCard p={cardMachine} state={state} />}
          </div>
        </div>
        <Summary state={state} feed={feed} />
        <TooltipProvider>
          <div className="brt-scene-tools brt-fleet-tools">
            {needs.length > 0 && (
              <Hint text="Show the next run that needs you (Tab in the scene)" side="bottom">
                <button
                  type="button"
                  onClick={() => {
                    const at = needs.findIndex((c) => c.runId === selectedRun);
                    setSelectedRun(needs[(at + 1) % needs.length]?.runId ?? null);
                  }}
                >
                  Next that needs you
                </button>
              </Hint>
            )}
            {focus.kind === "machine" && <span className="brt-fleet-focus">{platforms.get(focus.id)?.name ?? focus.id}</span>}
            <Hint text="Show the whole fleet (Escape)" side="bottom">
              <button type="button" onClick={() => flyTo({ kind: "fleet" })}>
                Whole fleet
              </button>
            </Hint>
          </div>
        </TooltipProvider>
        {palette && <Legend palette={palette} replay={state.mode === "replay"} />}
      </div>
      {palette && <ScrubberBar replay={replay} colors={{ needs: palette.run.needs_attention, delivered: palette.run.delivered }} />}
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

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function Summary({ state, feed }: { state: FleetState; feed: FleetSceneProps["feed"] }) {
  const s = state.summary;
  const time = new Date(state.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return (
    <div className="brt-fleet-top" data-testid="summary">
      {state.mode === "replay" ? (
        <span className="brt-fleet-mode">Replay · {time}</span>
      ) : feed && !feed.live ? (
        <span className="brt-fleet-mode">{feed.snapshot === 0 ? "Connecting" : `Reconnecting. As of ${clock(feed.staleSince ?? Date.now())}:`}</span>
      ) : (
        <span className="brt-fleet-mode brt-fleet-mode-live">Live</span>
      )}
      <span className="brt-fleet-machines">{s.machinesOnline === null ? `${plural(s.machines, "machine")} seen` : `${s.machinesOnline} of ${plural(s.machines, "machine")} online`}</span>
      <span>
        {s.working} working{s.terminals > 0 && <span className="brt-fleet-terminals">, {s.terminals} in a terminal</span>}
      </span>
      <span className={s.needs > 0 ? "brt-fleet-needs" : undefined}>{s.needs} need you</span>
      <span>{s.queued} queued</span>
    </div>
  );
}

function RunCard({ c, machine, total }: { c: FleetCluster; machine: FleetPlatform | undefined; total: number }) {
  const stageText = c.stage
    ? `${c.stage}${c.round && c.stage !== "baseline" ? `, round ${c.round}` : ""} (step ${STAGES.indexOf(c.stage) + 1} of ${STAGES.length})`
    : c.kind === "ticket"
      ? "not started"
      : c.kind === "terminal"
        ? "terminal session, read-only"
        : "prompt run, no stages";
  return (
    <>
      <div className="brt-scene-card-title">
        <span>{c.title}</span>
        <span className="brt-scene-card-status" style={{ color: `var(${stateVar(c.state)})` }}>
          {stateLabel(c)}
        </span>
      </div>
      {c.reason && <div className="brt-scene-card-desc">{c.reason}</div>}
      <dl>
        <dt>{c.kind === "terminal" ? "Kind" : "Stage"}</dt>
        <dd>{stageText}</dd>
        {c.kind === "ticket" && (
          <>
            <dt>Gates</dt>
            <dd>
              {ARCH_WORDS[c.arch]}
              {c.fixRounds > 0 ? `, ${plural(c.fixRounds, "fix round")}` : ""}
            </dd>
          </>
        )}
        {c.stages && c.stages.some((s) => s === "failed") && (
          <>
            <dt>Failed</dt>
            <dd>{STAGES.filter((_, i) => c.stages?.[i] === "failed").join(", ")}</dd>
          </>
        )}
        {c.folder !== null && (
          <>
            <dt>Folder</dt>
            <dd>{shownFolder(c.folder)}</dd>
          </>
        )}
        <dt>Machine</dt>
        <dd>{c.queueIndex !== null ? `queued, ${c.queueIndex + 1} of ${total} in line` : (machine?.name ?? c.machineId ?? "none")}</dd>
        <dt>Cost</dt>
        <dd>{withOpenTurn(c.costUsd === null ? null : formatCost(c.costUsd), turnOpen({ kind: c.kind, state: c.state, stage: c.stage ?? undefined }), c.costUsd) ?? formatCost(null)}</dd>
        <dt>Tokens</dt>
        <dd>{formatTokens(c.tokens)}</dd>
        <dt>Activity</dt>
        <dd>{c.activity === null ? "events not loaded" : `${plural(c.activity, "event")} in the last 30 s`}</dd>
        {c.agents > 0 && (
          <>
            <dt>Subagents</dt>
            <dd>{c.agents} at work</dd>
          </>
        )}
      </dl>
      <div className="brt-fleet-card-hint">
        {c.needsHuman !== null && c.kind === "ticket" ? "Click to evaluate" : c.kind === "terminal" ? "Started by a person in a terminal. Click to watch it" : "Click to open the run"}
      </div>
    </>
  );
}

const stateVar = (s: FleetCluster["state"]) =>
  ({
    queued: "--color-idle",
    preparing: "--color-works",
    running: "--color-works",
    needs_attention: "--color-need",
    needs_input: "--color-need",
    to_evaluate: "--color-need",
    delivering: "--color-works",
    merging: "--color-works",
    delivered: "--color-approved",
    discarded: "--color-idle",
    failed: "--color-failed",
    ended: "--color-idle",
  })[s];

function MachineCard({ p, state }: { p: FleetPlatform; state: FleetState }) {
  const runs = state.clusters.filter((c) => c.machineId === p.id && c.queueIndex === null);
  const waiting = runs.filter((c) => needsYou(c.state)).length;
  const status =
    p.online === null ? "not recorded in a replay" : p.enabled === false ? "disabled" : !p.online ? "offline" : p.draining ? "online, draining: takes no new run" : "online";
  return (
    <>
      <div className="brt-scene-card-title">
        <span>{p.name}</span>
        <span className="brt-scene-card-status">{status}</span>
      </div>
      <dl>
        <dt>Slots</dt>
        <dd>{p.slotLimit === null ? `${p.slotsUsed} in use, limit not recorded` : `${p.slotsUsed} of ${p.slotLimit} in use`}</dd>
        <dt>Runs</dt>
        <dd>
          {runs.length} shown{waiting > 0 ? `, ${waiting} need you` : ""}
        </dd>
        <dt>Sandbox</dt>
        <dd className={p.sandbox === "none" || (p.sandbox !== null && !confines(p.sandbox)) ? "brt-fleet-warn" : undefined}>
          {p.sandbox === null ? "not recorded in a replay" : p.sandbox !== "none" && confines(p.sandbox) ? sandboxWords(p.sandbox) : "nothing confines the code that runs here"}
        </dd>
      </dl>
      <div className="brt-fleet-card-hint">Click to fly to this machine</div>
    </>
  );
}

const LEGEND_KEY = "brt.fleetscene.legend";

function Legend({ palette, replay }: { palette: FleetPalette; replay: boolean }) {
  const [open, setOpen] = useState(() => readLegendOpen(LEGEND_KEY));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    storeLegendOpen(LEGEND_KEY, next);
  };
  const r = palette.run;
  const faint = palette.ui.line;
  return (
    <div className="brt-scene-legend brt-fleet-legend" data-open={open}>
      <button type="button" className="brt-scene-legend-toggle" onClick={toggle} aria-expanded={open}>
        Legend
      </button>
      {open && (
        <div className="brt-scene-legend-body brt-fleet-legend-body">
          <ul className="brt-fleet-legend-list">
            <li>
              <Glyph>
                <circle r="5" fill={r.running} />
              </Glyph>
              at work
            </li>
            <li>
              <Glyph>
                <path d="M0 -6.5 L6 0 L0 6.5 L-6 0 Z" fill={r.needs_attention} />
              </Glyph>
              needs you
            </li>
            <li>
              <Glyph>
                <circle r="3.8" fill={r.delivered} opacity="0.7" />
                <ellipse rx="7.5" ry="2.6" fill="none" stroke={r.delivered} strokeWidth="1.2" />
              </Glyph>
              delivered
            </li>
            <li>
              <Glyph>
                <path d="M0 -6 L6 5 L-6 5 Z" fill={r.failed} />
              </Glyph>
              failed
            </li>
            <li>
              <Glyph>
                <rect x="-3.5" y="-3.5" width="7" height="7" rx="1.5" fill={r.queued} />
              </Glyph>
              queued or closed
            </li>
          </ul>
          <div className="brt-fleet-legend-row">
            <Glyph size={26}>
              <path d="M-7 -4 L0 -8 L7 -4 L7 4 L0 8 L-7 4 Z" fill={r.running} />
            </Glyph>
            <span>Hexagon: a terminal session. It uses no slot</span>
          </div>
          <div className="brt-fleet-legend-row">
            <Glyph size={26}>
              {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
                const a0 = -Math.PI / 2 + (i * Math.PI) / 4 + 0.09;
                const a1 = a0 + Math.PI / 4 - 0.18;
                const color = i < 3 ? palette.ui.muted : i === 3 ? r.running : faint;
                return <path key={i} d={`M${Math.cos(a0) * 10} ${Math.sin(a0) * 10} A10 10 0 0 1 ${Math.cos(a1) * 10} ${Math.sin(a1) * 10}`} stroke={color} strokeWidth="3.2" fill="none" />;
              })}
            </Glyph>
            <span>Stage steps: light done, glowing now, red failed</span>
          </div>
          <div className="brt-fleet-legend-row">
            <Glyph size={26}>
              <path d="M-11 5 A5 5 0 0 1 -1 5" stroke={palette.ui.muted} strokeWidth="2" fill="none" />
              <path d="M2 5 A5 5 0 0 1 5 -1" stroke={r.failed} strokeWidth="2" fill="none" />
              <path d="M12 5 A5 5 0 0 0 9 -1" stroke={r.failed} strokeWidth="2" fill="none" />
            </Glyph>
            <span>Arch: gates. Closed passed, open failed</span>
          </div>
          <div className="brt-fleet-legend-row">
            <Glyph size={26}>
              <path d="M-12 -6 H6 Q10 -6 10 -2 V0" stroke={r.needs_attention} strokeWidth="2" strokeDasharray="3 3" fill="none" />
              <path d="M-12 1 H6 Q10 1 10 5 V7" stroke={r.to_evaluate} strokeWidth="1.6" fill="none" />
            </Glyph>
            <span>Track to the centre: dashed stopped, solid to evaluate</span>
          </div>
          <div className="brt-fleet-legend-row">
            <Glyph size={26}>
              {[0, 1, 2, 3].map((i) => {
                const a0 = -Math.PI / 2 + (i * Math.PI) / 2 + 0.15;
                const a1 = a0 + Math.PI / 2 - 0.3;
                return <path key={i} d={`M${Math.cos(a0) * 10} ${Math.sin(a0) * 10} A10 10 0 0 1 ${Math.cos(a1) * 10} ${Math.sin(a1) * 10}`} stroke={i < 3 ? r.running : faint} strokeWidth="3" fill="none" />;
              })}
            </Glyph>
            <span>Station edge: slots in use; yellow over the limit</span>
          </div>
          <div className="brt-fleet-legend-row">
            <Glyph size={26}>
              <rect x="-10" y="-10" width="20" height="20" rx="5" fill="none" stroke={r.needs_attention} strokeWidth="1.6" strokeDasharray="2.5 2.5" />
              <path d="M-4.5 -4.5 L4.5 4.5 M4.5 -4.5 L-4.5 4.5" stroke={r.failed} strokeWidth="2" />
            </Glyph>
            <span>Dashed edge draining, cross disabled, flat offline</span>
          </div>
          <div className="brt-fleet-legend-row brt-fleet-legend-small">Size: tokens. Breathing: recent events. Moons: subagents</div>
          {replay && (
            <div className="brt-fleet-legend-row brt-fleet-legend-note">
              <span>Replay: online, draining and slot limits of machines are not in the stored events. Platforms are grey; the ring counts runs at work.</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Glyph({ children, size = 18 }: { children: ReactNode; size?: number }) {
  const h = size / 2;
  return (
    <svg width={size} height={size} viewBox={`${-h} ${-h} ${size} ${size}`} aria-hidden="true" className="brt-fleet-glyph">
      {children}
    </svg>
  );
}
