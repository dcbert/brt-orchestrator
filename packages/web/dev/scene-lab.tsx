import { lazy, StrictMode, Suspense, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles.css";
import type { RunGraph } from "../src/graph/model.ts";
import { createSampleRun } from "../src/scene/sample.ts";

// Standalone test surface for RunScene. Query: nodes, depth, live (0/1), seed, rate (ms between graph
// updates), warm (ms simulated before the first frame), reduced=1, select=<node id>.

const q = new URLSearchParams(location.search);
const num = (key: string, fallback: number) => {
  const v = Number(q.get(key));
  return q.has(key) && Number.isFinite(v) ? v : fallback;
};
const options = {
  nodes: num("nodes", 8),
  depth: num("depth", 3),
  live: q.get("live") !== "0",
  seed: num("seed", 7),
  rate: Math.max(16, num("rate", 100)),
  warm: num("warm", 15_000),
  // Remount the scene every this many ms (0: never), to check that nothing leaks.
  remount: num("remount", 0),
};

if (q.get("reduced") === "1") {
  const real = window.matchMedia.bind(window);
  window.matchMedia = (query: string) => {
    if (!query.includes("prefers-reduced-motion")) return real(query);
    const fake = new EventTarget() as MediaQueryList;
    Object.defineProperties(fake, {
      matches: { value: true },
      media: { value: query },
      onchange: { value: null, writable: true },
      addListener: { value: () => undefined },
      removeListener: { value: () => undefined },
    });
    return fake;
  };
}

const costs: [number, number][] = [];
window.__brtSceneDebug = {
  frameCost(ms) {
    costs.push([performance.now(), ms]);
  },
};
declare global {
  interface Window {
    __brtLabGraph?: RunGraph;
  }
}

const RunScene = lazy(() => import("../src/scene/RunScene.tsx"));

function FrameMeter() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const samples: [number, number][] = [];
    let last = performance.now();
    let shown = 0;
    let id = requestAnimationFrame(function tick(now) {
      samples.push([now, now - last]);
      last = now;
      while (samples.length > 0 && (samples[0]?.[0] ?? now) < now - 3000) samples.shift();
      if (now - shown > 500 && ref.current) {
        shown = now;
        const dts = samples.map((s) => s[1]);
        const avg = dts.reduce((a, b) => a + b, 0) / Math.max(1, dts.length);
        const worst = Math.max(0, ...dts);
        while (costs.length > 0 && (costs[0]?.[0] ?? now) < now - 3000) costs.shift();
        const cpu = costs.map((c) => c[1]);
        const cpuAvg = cpu.reduce((a, b) => a + b, 0) / Math.max(1, cpu.length);
        const cpuWorst = Math.max(0, ...cpu);
        ref.current.textContent =
          `frame avg ${avg.toFixed(1)} ms, worst ${worst.toFixed(1)} ms; ` +
          `scene CPU avg ${cpuAvg.toFixed(2)} ms, worst ${cpuWorst.toFixed(2)} ms (last 3 s, ${dts.length} frames)`;
        ref.current.dataset.avg = avg.toFixed(2);
        ref.current.dataset.worst = worst.toFixed(2);
        ref.current.dataset.cpuAvg = cpuAvg.toFixed(3);
        ref.current.dataset.cpuWorst = cpuWorst.toFixed(3);
      }
      id = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return <span ref={ref} data-testid="frame">frame: measuring</span>;
}

function Lab() {
  const [run] = useState(() => {
    const r = createSampleRun(options);
    if (options.live) r.step(options.warm);
    return r;
  });
  const [graph, setGraph] = useState(() => run.graph());
  const [selectedId, setSelectedId] = useState<string | null>(q.get("select"));
  const [selectCount, setSelectCount] = useState(0);
  const [mounts, setMounts] = useState(1);

  useEffect(() => {
    if (options.remount <= 0) return;
    const t = setInterval(() => setMounts((m) => m + 1), options.remount);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!options.live) return;
    const t = setInterval(() => {
      run.step(options.rate);
      setGraph(run.graph());
    }, options.rate);
    return () => clearInterval(t);
  }, [run]);

  window.__brtLabGraph = graph;
  const working = graph.nodes.filter((n) => n.status === "working").length;
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <header
        style={{
          display: "flex",
          gap: 16,
          flexWrap: "wrap",
          padding: "6px 12px",
          borderBottom: "1px solid var(--color-line, #262b37)",
          fontSize: 12,
          color: "var(--color-muted, #9098a7)",
        }}
      >
        <b style={{ color: "var(--color-fg, #e3e6ec)" }}>Scene lab</b>
        <span data-testid="nodes">
          {graph.nodes.length} nodes, {working} working, cursor {graph.lastCursor}
        </span>
        <span>
          selected: <code data-testid="selected" data-count={selectCount}>{selectedId ?? "none"}</code>
        </span>
        <FrameMeter />
        <span>
          {options.live ? `live, update every ${options.rate} ms` : "static"}
          {q.get("reduced") === "1" ? ", reduced motion" : ""}
          {options.remount > 0 ? `, mount ${mounts}` : ""}
        </span>
      </header>
      <main style={{ flex: 1, minHeight: 0 }}>
        <Suspense fallback={null}>
          <RunScene
            key={mounts}
            graph={graph}
            selectedId={selectedId}
            onSelect={(id) => {
              setSelectedId(id);
              setSelectCount((c) => c + 1);
            }}
          />
        </Suspense>
      </main>
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Lab />
    </StrictMode>,
  );
}
