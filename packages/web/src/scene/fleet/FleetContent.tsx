import { useFrame, useThree } from "@react-three/fiber";
import { BloomEffect, EffectComposer, EffectPass, RenderPass } from "postprocessing";
import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { FrameBudget } from "./budget.ts";
import { FleetEngine, type PickId } from "./engine.ts";
import { ELEVATION, fitView } from "./camera.ts";
import type { FleetState } from "./model.ts";
import type { FleetPalette } from "./style.ts";

import type { Focus } from "./camera.ts";

export type { Focus };

export type FleetContentProps = {
  state: FleetState;
  // See FleetEngine.setState: runs travel only between two states of the same stretch.
  stretch: string | null;
  // Frames are drawn.
  active: boolean;
  palette: FleetPalette;
  reduced: boolean;
  labelLayer: HTMLElement | null;
  card: HTMLElement | null;
  focus: Focus;
  // A new number flies the camera again, also to the same focus.
  focusSeq: number;
  selectedRun: string | null;
  obstacles: FleetEngine["obstacles"];
  onHover(id: PickId | null): void;
  onClick(id: PickId | null): void;
  onEngine?(engine: FleetEngine | null, camera: THREE.Camera | null): void;
};

const IDLE_MS = 8000;
const CLICK_PX = 5;
const SWAY = 0.14;

export default function FleetContent(props: FleetContentProps) {
  const { camera, gl, scene, size } = useThree();
  const engineRef = useRef<FleetEngine | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  const view = useRef({
    lastInput: -Infinity,
    swayClock: 0,
    pointerPx: { x: 0, y: 0 },
    flying: true,
    pointer: new THREE.Vector2(),
    pointerInside: false,
    pickDue: 0,
    down: null as { x: number; y: number; t: number } | null,
    raycaster: new THREE.Raycaster(),
    hover: null as PickId | null,
  });

  const budget = useRef(new FrameBudget());

  useEffect(() => {
    const engine = new FleetEngine(propsRef.current.palette, propsRef.current.reduced);
    engineRef.current = engine;
    engine.obstacles = propsRef.current.obstacles;
    engine.selectedRun = propsRef.current.selectedRun;
    engine.setState(propsRef.current.state, propsRef.current.stretch);
    engine.setStill(budget.current.simple);
    scene.add(engine.root);
    propsRef.current.onEngine?.(engine, camera);
    return () => {
      propsRef.current.onEngine?.(null, null);
      scene.remove(engine.root);
      engine.dispose();
      engineRef.current = null;
    };
  }, [scene, camera]);

  useEffect(() => {
    engineRef.current?.setState(props.state, props.stretch);
    const hook = window.__brtFleetDebug;
    if (hook?.scrubInput !== undefined) {
      hook.scrub?.(hook.scrubInput, performance.now());
      delete hook.scrubInput;
    }
  }, [props.state, props.stretch]);

  useEffect(() => {
    budget.current.reset();
  }, [props.active]);

  useEffect(() => {
    engineRef.current?.setLabelLayer(props.labelLayer);
  }, [props.labelLayer]);

  useEffect(() => {
    const engine = engineRef.current;
    if (engine) engine.reduced = props.reduced;
  }, [props.reduced]);

  useEffect(() => {
    const engine = engineRef.current;
    if (engine) engine.obstacles = props.obstacles;
  }, [props.obstacles]);

  useEffect(() => {
    const engine = engineRef.current;
    if (engine) engine.selectedRun = props.selectedRun;
  }, [props.selectedRun]);

  useEffect(() => {
    view.current.flying = true;
  }, [props.focus, props.focusSeq]);

  useEffect(() => {
    scene.background = new THREE.Color(props.palette.ui.canvas);
    scene.fog = new THREE.Fog(props.palette.ui.canvas, 60, 400);
    const ambient = new THREE.AmbientLight(0xffffff, 0.45);
    const key = new THREE.DirectionalLight(0xffffff, 1.1);
    key.position.set(-0.5, 0.9, 0.4);
    key.target.position.set(0, 0, -1);
    camera.add(key, key.target);
    scene.add(ambient, camera);
    return () => {
      camera.remove(key, key.target);
      scene.remove(ambient, camera);
      key.dispose();
      ambient.dispose();
      scene.fog = null;
      scene.background = null;
    };
  }, [scene, camera, props.palette]);

  useEffect(() => {
    const controls = new OrbitControls(camera, gl.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.rotateSpeed = 0.55;
    controls.zoomSpeed = 0.8;
    controls.panSpeed = 0.7;
    controls.screenSpacePanning = false;
    controls.minDistance = 6;
    controls.minPolarAngle = 0.12;
    // Never under the floor: the platforms are seen from above.
    controls.maxPolarAngle = 1.42;
    const start = () => {
      view.current.flying = false;
      view.current.lastInput = performance.now();
    };
    controls.addEventListener("start", start);
    controlsRef.current = controls;
    camera.position.set(0, Math.sin(ELEVATION), Math.cos(ELEVATION)).multiplyScalar(120);
    camera.lookAt(0, 0, 0);

    const el = gl.domElement;
    const local = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top, w: rect.width, h: rect.height };
    };
    const move = (e: PointerEvent) => {
      const p = local(e);
      const v = view.current;
      v.pointer.set((p.x / p.w) * 2 - 1, -(p.y / p.h) * 2 + 1);
      v.pointerPx = { x: p.x, y: p.y };
      v.pointerInside = true;
      v.pickDue = 0;
      v.lastInput = performance.now();
    };
    const leave = () => {
      view.current.pointerInside = false;
      setHover(null);
    };
    const down = (e: PointerEvent) => {
      const p = local(e);
      view.current.down = { x: p.x, y: p.y, t: performance.now() };
      view.current.lastInput = performance.now();
    };
    const up = (e: PointerEvent) => {
      const d = view.current.down;
      view.current.down = null;
      if (!d || e.button !== 0) return;
      const p = local(e);
      if (Math.hypot(p.x - d.x, p.y - d.y) > CLICK_PX || performance.now() - d.t > 700) return;
      const engine = engineRef.current;
      if (!engine) return;
      const ray = view.current.raycaster;
      ray.setFromCamera(new THREE.Vector2((p.x / p.w) * 2 - 1, -(p.y / p.h) * 2 + 1), camera);
      propsRef.current.onClick(engine.pick(ray));
    };
    const wheel = () => {
      view.current.lastInput = performance.now();
      view.current.flying = false;
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointerup", up);
    el.addEventListener("wheel", wheel, { passive: true });
    return () => {
      controls.removeEventListener("start", start);
      controls.dispose();
      controlsRef.current = null;
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("wheel", wheel);
    };
  }, [camera, gl]);

  const composerRef = useRef<EffectComposer | null>(null);
  useEffect(() => {
    const composer = new EffectComposer(gl, { frameBufferType: THREE.HalfFloatType, multisampling: 4 });
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(
      new EffectPass(camera, new BloomEffect({ mipmapBlur: true, intensity: 0.7, luminanceThreshold: 0.78, luminanceSmoothing: 0.2, radius: 0.55 })),
    );
    composerRef.current = composer;
    return () => {
      composerRef.current = null;
      composer.dispose();
    };
  }, [gl, scene, camera]);

  useEffect(() => {
    composerRef.current?.setSize(size.width, size.height, false);
  }, [size.width, size.height]);

  const frameStart = useRef(0);
  useFrame((_, delta) => {
    // Below the frame budget: without the glow and the smoothed edges, which cost the most to draw.
    const simple = budget.current.frame(performance.now());
    engineRef.current?.setStill(simple);
    if (simple) gl.render(scene, camera);
    else composerRef.current?.render(delta);
    if (window.__brtFleetDebug) Object.assign(window.__brtFleetDebug, { simple, travelling: engineRef.current?.travelling ?? 0 });
    window.__brtFleetDebug?.frameCost?.(performance.now() - frameStart.current);
  }, 1);

  const setHover = (id: PickId | null) => {
    const v = view.current;
    if (v.hover === id) return;
    v.hover = id;
    const engine = engineRef.current;
    if (engine) engine.hoveredId = id;
    gl.domElement.style.cursor = id === null ? "" : "pointer";
    propsRef.current.onHover(id);
  };

  const goal = useRef({ target: new THREE.Vector3(), pos: new THREE.Vector3(), back: new THREE.Vector3() });
  const fitCache = useRef<{ state: FleetState | null; key: string; clusters: number; target: THREE.Vector3; dist: number }>({
    state: null,
    key: "",
    clusters: -1,
    target: new THREE.Vector3(),
    dist: 100,
  });
  useFrame((_, delta) => {
    frameStart.current = performance.now();
    const engine = engineRef.current;
    const controls = controlsRef.current;
    if (!engine) return;
    if (!controls) return;
    const now = performance.now();
    const dt = Math.min(delta, 0.1);
    const v = view.current;
    const p = propsRef.current;
    const cam = camera as THREE.PerspectiveCamera;
    const state = p.state;
    const g = goal.current;
    const idle = now - v.lastInput > IDLE_MS && v.down === null;

    controls.maxDistance = state.extent * 6 + 80;
    if (v.flying) {
      // The sway only advances while nobody touches the scene, and holds its angle on input, so the run
      // under the pointer does not slide away.
      if (idle && !p.reduced) v.swayClock += dt;
      const sway = p.reduced ? 0 : SWAY * Math.sin(v.swayClock / 9);
      const key = `${p.focus.kind === "machine" ? p.focus.id : ""}|${cam.aspect.toFixed(3)}`;
      // In a machine view the frame follows its runs only when the set of runs changes, not on every event.
      const sameMachineView = p.focus.kind === "machine" && fitCache.current.key === key && fitCache.current.clusters === state.clusters.length;
      if (!sameMachineView && (fitCache.current.state !== state || fitCache.current.key !== key)) {
        fitCache.current = { state, key, clusters: state.clusters.length, ...fitView(state, p.focus, cam) };
      }
      const fit = fitCache.current;
      g.target.copy(fit.target);
      const dist = fit.dist;
      g.back.set(Math.sin(sway) * Math.cos(ELEVATION), Math.sin(ELEVATION), Math.cos(sway) * Math.cos(ELEVATION));
      g.pos.copy(g.back).multiplyScalar(dist).add(g.target);
      const k = p.reduced ? 1 : 1 - Math.exp(-dt * 2.6);
      controls.target.lerp(g.target, k);
      cam.position.lerp(g.pos, k);
    }
    controls.update(dt);

    const fog = scene.fog as THREE.Fog | null;
    if (fog) {
      const d = cam.position.distanceTo(controls.target);
      fog.near = d * 0.9;
      fog.far = d * 2.6 + state.extent;
    }

    if (v.pointerInside && now >= v.pickDue) {
      v.pickDue = now + 100;
      v.raycaster.setFromCamera(v.pointer, camera);
      setHover(engine.pick(v.raycaster));
    }
    // Placed every frame: the card knows its height only once its content is drawn.
    if (v.pointerInside && p.card && !p.card.hidden) {
      placeCard(p.card, v.pointerPx.x, v.pointerPx.y, size.width, size.height);
    } else if (!v.pointerInside && p.selectedRun !== null && p.card) {
      const s = engine.project(`run:${p.selectedRun}`, camera, size.width, size.height);
      if (s) placeCard(p.card, s[0], s[1], size.width, size.height);
    }

    engine.update({ now, dt, camera, width: size.width, height: size.height });
  });

  return null;
}

function placeCard(card: HTMLElement, x: number, y: number, w: number, h: number) {
  const cw = card.offsetWidth || 280;
  const ch = card.offsetHeight || 160;
  const left = x + 18 + cw > w - 8 ? x - 18 - cw : x + 18;
  const top = Math.min(Math.max(8, y - ch / 2), h - ch - 8);
  card.style.transform = `translate3d(${Math.round(Math.max(8, left))}px, ${Math.round(Math.max(8, top))}px, 0)`;
}

type FleetDebugHook = {
  frameCost?(ms: number): void;
  project?(id: PickId): [number, number] | null;
  // What a click at this point of the canvas would hit.
  pick?(x: number, y: number): PickId | null;
  state?: FleetState;
  // The last frame: drawn in the simple form, and the runs on their way.
  simple?: boolean;
  travelling?: number;
  // Set by the scrubber on input; the scene reports it with `scrub` once the state reached the engine.
  scrubInput?: number;
  scrub?(inputAt: number, appliedAt: number): void;
};

declare global {
  interface Window {
    __brtFleetDebug?: FleetDebugHook;
  }
}
