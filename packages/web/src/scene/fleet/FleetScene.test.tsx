// @vitest-environment jsdom
import type { Run } from "@brt/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { InstancedMesh, PerspectiveCamera, Scene, type Object3D } from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALM_KEY, setCalm } from "../../motion.ts";
import { machine, run, stored } from "../../testing/fixtures.ts";
import type { ReplayChanges } from "./changes.ts";
import FleetScene from "./FleetScene.tsx";
import { buildFleetState, type FleetState } from "./model.ts";
import { MAX_TRAVELS } from "./movement.ts";

type Frame = (root: unknown, delta: number) => void;

const three = vi.hoisted(() => ({ value: {} as Record<string, unknown>, frames: new Set<{ current: unknown }>() }));

vi.mock("@react-three/fiber", async () => {
  const { useEffect, useRef } = await import("react");
  return {
    Canvas: ({ children }: { children: unknown }) => children,
    useThree: () => three.value,
    useFrame: (callback: unknown) => {
      const ref = useRef(callback);
      ref.current = callback;
      useEffect(() => {
        three.frames.add(ref);
        return () => void three.frames.delete(ref);
      }, []);
    },
  };
});

vi.mock("postprocessing", () => ({
  BloomEffect: function BloomEffect() {},
  EffectPass: function EffectPass() {},
  RenderPass: function RenderPass() {},
  EffectComposer: class {
    addPass() {}
    setSize() {}
    render() {}
    dispose() {}
  },
}));

vi.mock("../webgl.ts", () => ({ webglAvailable: () => true }));

const T0 = Date.parse("2026-12-13T10:00:02.000Z");
let clock = 0;
let scene: Scene;
let camera: PerspectiveCamera;
let reduced = false;
let queries: Set<() => void>;

// One run at work in a gate round with a subagent, one that needs a person, one that failed: every kind of movement.
const fleet = () =>
  buildFleetState(
    [machine({ capacity: 4 })],
    [
      run({ id: "busy", kind: "ticket", stage: "gates" }),
      run({ id: "stuck", state: "needs_attention" }),
      run({ id: "broken", state: "failed" }),
    ],
    {
      busy: [
        stored(1, { type: "stage.started", stage: "gates", round: 1 }, { run_id: "busy" }),
        stored(2, { type: "agent.started", agent_type: "Explore", parent_agent_id: null }, { run_id: "busy", agent_id: "a1" }),
      ],
    },
    T0,
  );

function reduceMotion(on: boolean) {
  reduced = on;
  for (const listener of queries) listener();
}

function frame(count = 1, ms = 100) {
  for (let i = 0; i < count; i++) {
    clock += ms;
    for (const f of three.frames) (f.current as Frame)(null, ms / 1000);
  }
}

// Every place, size, turn and colour the next picture is drawn from.
function picture(): string {
  const parts: string[] = [];
  const round = (list: ArrayLike<number>) => Array.from(list, (n) => n.toFixed(4)).join(",");
  scene.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);
  parts.push(round(camera.matrixWorld.elements));
  scene.traverse((o: Object3D) => {
    parts.push(round(o.matrixWorld.elements));
    if (!(o instanceof InstancedMesh)) return;
    parts.push(round(o.instanceMatrix.array.slice(0, o.count * 16)));
    if (o.instanceColor) parts.push(round(o.instanceColor.array.slice(0, o.count * 3)));
  });
  return parts.join("\n");
}

function moves(): boolean {
  frame(3);
  const before = picture();
  frame(3);
  return picture() !== before;
}

beforeEach(() => {
  clock = 1000;
  reduced = false;
  queries = new Set();
  scene = new Scene();
  camera = new PerspectiveCamera(42, 1.6, 0.5, 3000);
  three.frames.clear();
  three.value = { scene, camera, gl: { domElement: document.createElement("canvas"), render: () => {} }, size: { width: 1440, height: 900 } };
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return reduced && query.includes("reduce");
    },
    addEventListener: (_: string, listener: () => void) => queries.add(listener),
    removeEventListener: (_: string, listener: () => void) => queries.delete(listener),
  }));
  localStorage.removeItem(CALM_KEY);
  setCalm(false);
});

afterEach(() => {
  cleanup();
  setCalm(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("movement of the fleet scene", () => {
  it("moves without calm mode and reduced motion", () => {
    render(<FleetScene live={fleet()} />);
    expect(moves()).toBe(true);
  });

  it.each([
    ["calm mode", setCalm],
    ["reduced motion", reduceMotion],
  ])("stands still when it opens with %s", (_, set) => {
    set(true);
    render(<FleetScene live={fleet()} />);
    expect(moves()).toBe(false);
  });

  it.each([
    ["calm mode", setCalm],
    ["reduced motion", reduceMotion],
  ])("follows a switch of %s while it is open", (_, set) => {
    render(<FleetScene live={fleet()} />);
    expect(moves()).toBe(true);
    act(() => set(true));
    expect(moves()).toBe(false);
    act(() => set(false));
    expect(moves()).toBe(true);
  });

  it("draws the same picture in calm mode as with reduced motion", () => {
    setCalm(true);
    const calm = render(<FleetScene live={fleet()} />);
    frame(3);
    const first = picture();
    calm.unmount();
    setCalm(false);
    reduceMotion(true);
    render(<FleetScene live={fleet()} />);
    frame(3);
    expect(picture()).toBe(first);
  });

  it("stays still while one of the two is still on", () => {
    setCalm(true);
    reduceMotion(true);
    render(<FleetScene live={fleet()} />);
    act(() => setCalm(false));
    expect(moves()).toBe(false);
  });
});

describe("runs that travel", () => {
  const feed = (over = {}) => ({ live: true, snapshot: 1, staleSince: null, ...over });
  const build = (runs: Run[]) => buildFleetState([machine({ capacity: 40 })], runs, {}, T0);
  const many = (n: number, over: Partial<Run>) => Array.from({ length: n }, (_, i) => run({ id: `r${i}`, ...over }));
  const working = (n = 1) => build(many(n, {}));
  const waiting = (n = 1) => build(many(n, { state: "to_evaluate" }));
  let hook: { travelling?: number; simple?: boolean };

  // Opens the scene, draws it at 50 frames per second for longer than the pause after a first frame, and shows `after`.
  function show(before: FleetState, after: FleetState, later: object = feed()) {
    const { rerender } = render(<FleetScene live={before} feed={feed()} />);
    frame(60, 20);
    rerender(<FleetScene live={after} feed={later as ReturnType<typeof feed>} />);
    frame(1, 20);
    return { rerender, travelling: hook.travelling };
  }

  beforeEach(() => {
    hook = {};
    window.__brtFleetDebug = hook;
  });
  afterEach(() => {
    delete window.__brtFleetDebug;
  });

  it("travels when an event moves it, and arrives", () => {
    expect(show(working(), waiting()).travelling).toBe(1);
    frame(100, 20);
    expect(hook.travelling).toBe(0);
  });

  it("lets a delivered run leave", () => {
    expect(show(waiting(), build(many(1, { state: "delivered", updated_at: new Date(T0).toISOString() }))).travelling).toBe(1);
    frame(100, 20);
    expect(hook.travelling).toBe(0);
  });

  it(`shows at most ${MAX_TRAVELS} of a burst of 30`, () => {
    expect(show(working(30), waiting(30)).travelling).toBe(MAX_TRAVELS);
  });

  it("sets every place at once after a snapshot, and while the feed is not live", () => {
    expect(show(working(), waiting(), feed({ snapshot: 2 })).travelling).toBe(0);
    cleanup();
    expect(show(working(), waiting(), feed({ live: false, staleSince: T0 })).travelling).toBe(0);
  });

  it.each([
    ["calm mode", () => setCalm(true)],
    ["reduced motion", () => reduceMotion(true)],
  ])("sets every place at once with %s, also for a run on its way", (_, set) => {
    expect(show(working(), waiting()).travelling).toBe(1);
    act(set);
    frame(2, 20);
    expect(hook.travelling).toBe(0);
    cleanup();
    expect(show(working(), waiting()).travelling).toBe(0);
  });

  it.each([0, 1, 5])("plays nothing of the time a tab was hidden, when the news comes %i frames after it is shown", (frames) => {
    const { rerender } = render(<FleetScene live={working(30)} feed={feed()} />);
    frame(60, 20);
    clock += 60 * 60_000;
    frame(frames, 20);
    rerender(<FleetScene live={waiting(30)} feed={feed()} />);
    frame(1, 20);
    expect(hook.travelling).toBe(0);
  });

  it("draws the simple form below the frame budget, where nothing travels", () => {
    const { rerender } = render(<FleetScene live={working()} feed={feed()} />);
    frame(100, 50);
    expect(hook.simple).toBe(true);
    rerender(<FleetScene live={waiting()} feed={feed()} />);
    frame(1, 50);
    expect(hook.travelling).toBe(0);
  });

  it("says that the feed reconnects instead of live", () => {
    const { rerender } = render(<FleetScene live={working()} feed={feed()} />);
    const mode = () => document.querySelector(".brt-fleet-mode")?.textContent;
    expect(mode()).toBe("Live");
    rerender(<FleetScene live={working()} feed={feed({ live: false, staleSince: T0 })} />);
    expect(mode()).toMatch(/^Reconnecting\. As of \d\d:\d\d:$/);
  });
});

describe("what the replay tells the list of changes", () => {
  it("gives the changes up to the shown moment, and null once the scene is live again", async () => {
    const event = (cursor: number, state: "queued" | "running") => {
      const e = stored(cursor, { type: "run.state_changed", state }, { origin: "orchestrator" });
      return { ...e, envelope: { ...e.envelope, ts: new Date(Date.now() - 60_000 + cursor).toISOString() } };
    };
    const heard: (ReplayChanges | null)[] = [];
    const onReplay = (shown: ReplayChanges | null) => void heard.push(shown);
    render(<FleetScene live={fleet()} initialMode="replay" fetchPage={async () => [event(1, "queued"), event(2, "running")]} onReplay={onReplay} />);
    await screen.findByRole("slider", { name: "Moment shown" });
    // The list hears of it in an effect, which can run after the slider is on the page.
    await waitFor(() => expect(heard.at(-1)?.changes.map((c) => [c.runId, c.what, c.machine])).toEqual([["r1", "placed", "atlas"]]));
    fireEvent.click(screen.getByRole("button", { name: "Live" }));
    await waitFor(() => expect(heard.at(-1)).toBeNull());
  });
});

describe("runs that travel in a replay", () => {
  const HOUR = 3_600_000;
  let ticks: Map<number, (now: number) => void>;
  let hook: { travelling?: number };

  // One frame of the scrubber, then one of the scene, 20 ms after the last.
  function play(frames: number): number {
    let most = 0;
    for (let i = 0; i < frames; i++) {
      const due = [...ticks.values()];
      ticks.clear();
      act(() => {
        for (const tick of due) tick(clock + 20);
      });
      frame(1, 20);
      most = Math.max(most, hook.travelling ?? 0);
    }
    return most;
  }

  // `list`: state, machine and age in ms of each event of the run.
  async function open(list: ["queued" | "running" | "to_evaluate" | "delivered", string | null, number][]) {
    const now = Date.now();
    const events = list.map(([state, machine_id, age], i) => {
      const e = stored(i + 1, { type: "run.state_changed", state }, { origin: "orchestrator" });
      return { ...e, envelope: { ...e.envelope, machine_id, ts: new Date(now - age).toISOString() } };
    });
    render(<FleetScene live={fleet()} initialMode="replay" fetchPage={async () => events} />);
    await screen.findByRole("slider", { name: "Moment shown" });
    play(60);
  }

  beforeEach(() => {
    ticks = new Map();
    let id = 0;
    vi.stubGlobal("requestAnimationFrame", (tick: (now: number) => void) => (ticks.set(++id, tick), id));
    vi.stubGlobal("cancelAnimationFrame", (n: number) => void ticks.delete(n));
    hook = {};
    window.__brtFleetDebug = hook;
  });
  afterEach(() => {
    delete window.__brtFleetDebug;
  });

  const press = () => fireEvent.click(screen.getByRole("button", { name: /^Play/ }));

  it.each([
    ["starts", "queued", "running"],
    ["begins to wait", "running", "to_evaluate"],
    ["is delivered", "to_evaluate", "delivered"],
  ] as const)("travels when a run %s while it plays", async (_, from, to) => {
    await open([
      [from, from === "queued" ? null : "m1", 8 * HOUR],
      [to, "m1", HOUR],
    ]);
    press();
    expect(play(60)).toBe(0);
    expect(play(60)).toBe(1);
  });

  it("does not travel from the end back to the start", async () => {
    // At the start of the range the run works; at the end it is back in the queue.
    await open([
      ["queued", null, 8 * HOUR],
      ["running", "m1", 7 * HOUR],
      ["queued", null, HOUR],
    ]);
    press();
    expect(play(60)).toBe(0);
  });

  it("does not travel when a shorter range moves the playback", async () => {
    await open([
      ["queued", null, 8 * HOUR],
      ["running", "m1", 2 * HOUR],
    ]);
    press();
    expect(play(10)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "1 h" }));
    expect(play(30)).toBe(0);
  });

  it("does not travel on a jump in time", async () => {
    await open([
      ["queued", null, 5 * HOUR],
      ["running", "m1", 1000],
    ]);
    fireEvent.keyDown(screen.getByRole("slider"), { key: "Home" });
    play(60);
    fireEvent.keyDown(screen.getByRole("slider"), { key: "End" });
    expect(play(5)).toBe(0);
  });
});
