import { lazy, StrictMode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { StoredEvent } from "@brt/protocol";
import "../src/styles.css";
import { buildFleetState, type FoldCache } from "../src/scene/fleet/model.ts";
import type { FetchPage } from "../src/scene/fleet/replay.ts";
import { createFleetSample } from "../src/scene/fleet/sample.ts";

// Standalone test surface for the fleet scene, without a server. Query: machines, runs, needs, queued, seed,
// live=1 (the fleet keeps working), speed (simulated ms per wall ms, live only), replay=1 (start in replay;
// the history comes from a stubbed fetch), history (minutes before now), tools (tool calls per minute of a
// session), reduced=1, variety=0 (no offline, draining or disabled machine), width (px of the scene, to
// check it inside a smaller main area).

const q = new URLSearchParams(location.search);
const num = (key: string, fallback: number) => {
  const v = Number(q.get(key));
  return q.has(key) && Number.isFinite(v) ? v : fallback;
};
const options = {
  machines: num("machines", 8),
  runs: num("runs", 60),
  needs: num("needs", 10),
  seed: num("seed", 11),
  historyMs: num("history", 90) * 60_000,
  toolRate: num("tools", 12),
  variety: q.get("variety") !== "0",
  ...(q.has("queued") ? { queued: num("queued", 0) } : {}),
};
const live = q.get("live") === "1";
const speed = num("speed", 1);
const replay = q.get("replay") === "1";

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

const costs: number[] = [];
const scrubs: number[] = [];
const scrubFrames: number[] = [];
window.__brtFleetDebug = {
  frameCost(ms) {
    costs.push(ms);
    if (costs.length > 300) costs.shift();
  },
  scrub(inputAt, appliedAt) {
    scrubs.push(appliedAt - inputAt);
    requestAnimationFrame(() => requestAnimationFrame(() => scrubFrames.push(performance.now() - inputAt)));
  },
};

const sample = createFleetSample(options);
declare global {
  interface Window {
    __brtFleetLab?: { events(): StoredEvent[] };
  }
}
window.__brtFleetLab = { events: () => sample.events() };

// GET /api/events answered from the generated history, in pages, as the server would.
const stubPage: FetchPage = async (after, limit) => {
  await new Promise((r) => setTimeout(r, 15));
  const all = sample.events();
  let lo = 0;
  let hi = all.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((all[mid]?.cursor ?? 0) <= after) lo = mid + 1;
    else hi = mid;
  }
  return JSON.parse(JSON.stringify(all.slice(lo, lo + limit))) as unknown;
};

const FleetScene = lazy(() => import("../src/scene/fleet/FleetScene.tsx"));

const stats = (list: readonly number[]) => {
  if (list.length === 0) return { avg: 0, p95: 0, n: 0 };
  const sorted = [...list].sort((a, b) => a - b);
  return { avg: list.reduce((a, b) => a + b, 0) / list.length, p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0, n: list.length };
};

function FrameMeter() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const dts: number[] = [];
    let last = performance.now();
    let shown = 0;
    let id = requestAnimationFrame(function tick(now) {
      dts.push(now - last);
      if (dts.length > 300) dts.shift();
      last = now;
      if (now - shown > 500 && ref.current) {
        shown = now;
        const f = stats(dts);
        const c = stats(costs);
        const s = stats(scrubs);
        const sf = stats(scrubFrames);
        ref.current.textContent =
          `frame avg ${f.avg.toFixed(1)} ms, p95 ${f.p95.toFixed(1)} ms (last ${f.n}); scene CPU avg ${c.avg.toFixed(2)} ms, p95 ${c.p95.toFixed(2)} ms` +
          (s.n > 0 ? `; scrub to state avg ${s.avg.toFixed(1)} ms, p95 ${s.p95.toFixed(1)} ms (${s.n})` : "");
        Object.assign(ref.current.dataset, {
          avg: f.avg.toFixed(2),
          p95: f.p95.toFixed(2),
          frames: String(f.n),
          cpuAvg: c.avg.toFixed(3),
          cpuP95: c.p95.toFixed(3),
          scrubAvg: s.avg.toFixed(2),
          scrubP95: s.p95.toFixed(2),
          scrubN: String(s.n),
          scrubFrameAvg: sf.avg.toFixed(2),
          scrubFrameP95: sf.p95.toFixed(2),
        });
      }
      id = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return <span ref={ref} data-testid="frame">frame: measuring</span>;
}

function Lab() {
  const [tick, setTick] = useState(0);
  const cache = useRef<FoldCache>(new Map());

  useEffect(() => {
    if (!live) return;
    let last = performance.now();
    const t = setInterval(() => {
      const now = performance.now();
      sample.step((now - last) * speed);
      last = now;
      setTick((n) => n + 1);
    }, 250);
    return () => clearInterval(t);
  }, []);

  const state = useMemo(() => buildFleetState(sample.machines(), sample.runs(), sample.eventsByRun(), sample.now(), cache.current), [tick]);
  const width = q.get("width");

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
        <b style={{ color: "var(--color-fg, #e3e6ec)" }}>Fleet lab</b>
        <span data-testid="counts">
          {state.platforms.length} machines, {state.clusters.length} runs shown, {sample.events().length.toLocaleString()} events
        </span>
        <FrameMeter />
        <span>
          {live ? `live x${speed}` : "static"}
          {replay ? ", replay" : ""}
          {q.get("reduced") === "1" ? ", reduced motion" : ""}
        </span>
      </header>
      <main style={{ flex: 1, minHeight: 0, display: "flex" }}>
        {width && <div style={{ width: `calc(100% - ${width}px)`, borderRight: "1px solid var(--color-line, #262b37)" }} />}
        <div style={{ flex: 1, minWidth: 0 }}>
          <Suspense fallback={null}>
            <FleetScene live={state} fetchPage={stubPage} initialMode={replay ? "replay" : "live"} />
          </Suspense>
        </div>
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
