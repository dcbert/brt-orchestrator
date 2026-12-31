import { useFrame, useThree } from "@react-three/fiber";
import { BloomEffect, EffectComposer, EffectPass, RenderPass } from "postprocessing";
import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { RunGraph } from "../graph/model.ts";
import { SceneEngine } from "./engine.ts";
import type { Palette } from "./mapping.ts";

export type SceneContentProps = {
  graph: RunGraph;
  selectedId: string | null;
  onSelect(nodeId: string | null): void;
  onHover(nodeId: string | null): void;
  palette: Palette;
  reduced: boolean;
  labelLayer: HTMLElement | null;
  card: HTMLElement | null;
  fitRequest: number;
  obstacles: SceneEngine["obstacles"];
  // Called with an engine handle so a debug page can find nodes on screen.
  onEngine?(engine: SceneEngine | null): void;
};

const IDLE_MS = 6000;
const CLICK_PX = 5;
const ELEVATION = 0.42;

export default function SceneContent(props: SceneContentProps) {
  const { camera, gl, scene, size } = useThree();
  const engineRef = useRef<SceneEngine | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  // Camera and pointer state lives in refs: it changes every frame and must not re-render React.
  const view = useRef({
    lastInput: -Infinity,
    userMoved: false,
    fitting: true,
    fitRadius: 0,
    focusUntil: 0,
    pointer: new THREE.Vector2(),
    pointerPx: { x: 0, y: 0 },
    pointerInside: false,
    pickDue: 0,
    down: null as { x: number; y: number; t: number } | null,
    raycaster: new THREE.Raycaster(),
  });

  useEffect(() => {
    const engine = new SceneEngine(propsRef.current.palette, propsRef.current.reduced);
    engineRef.current = engine;
    engine.selectedId = propsRef.current.selectedId;
    engine.obstacles = propsRef.current.obstacles;
    engine.setGraph(propsRef.current.graph, performance.now());
    scene.add(engine.root);
    propsRef.current.onEngine?.(engine);
    const debug = window.__brtSceneDebug;
    if (debug) {
      debug.info = () => ({ ...gl.info.memory, programs: gl.info.programs?.length ?? 0 });
    }
    return () => {
      if (debug) delete debug.info;
      propsRef.current.onEngine?.(null);
      scene.remove(engine.root);
      engine.dispose();
      engineRef.current = null;
    };
  }, [scene, gl]);

  useEffect(() => {
    engineRef.current?.setGraph(props.graph, performance.now());
  }, [props.graph]);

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
    if (!engine) return;
    engine.selectedId = props.selectedId;
    if (props.selectedId !== null) {
      view.current.focusUntil = performance.now() + 1400;
      view.current.fitting = false;
    }
  }, [props.selectedId]);

  useEffect(() => {
    if (props.fitRequest === 0) return;
    view.current.fitting = true;
    view.current.focusUntil = 0;
  }, [props.fitRequest]);

  useEffect(() => {
    scene.background = new THREE.Color(props.palette.ui.canvas);
    scene.fog = new THREE.Fog(props.palette.ui.canvas, 10, 100);
    const ambient = new THREE.AmbientLight(0xffffff, 0.4);
    const key = new THREE.DirectionalLight(0xffffff, 1.15);
    // The key light rides with the camera, so the lit side of every sphere faces the viewer.
    key.position.set(-0.6, 0.8, 0.3);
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
    controls.rotateSpeed = 0.6;
    controls.zoomSpeed = 0.8;
    controls.panSpeed = 0.6;
    controls.minDistance = 3;
    controls.minPolarAngle = 0.15;
    controls.maxPolarAngle = Math.PI - 0.15;
    controls.autoRotateSpeed = 0.35;
    const start = () => {
      view.current.userMoved = true;
      view.current.fitting = false;
      view.current.focusUntil = 0;
      view.current.lastInput = performance.now();
    };
    controls.addEventListener("start", start);
    controlsRef.current = controls;
    camera.position.set(0, Math.sin(ELEVATION), Math.cos(ELEVATION)).multiplyScalar(40);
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
      const card = propsRef.current.card;
      if (card) placeCard(card, p.x, p.y, p.w, p.h);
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
      propsRef.current.onSelect(engine.pick(ray));
    };
    const wheel = () => {
      view.current.lastInput = performance.now();
      view.current.userMoved = true;
      view.current.fitting = false;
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
      new EffectPass(camera, new BloomEffect({ mipmapBlur: true, intensity: 0.75, luminanceThreshold: 0.75, luminanceSmoothing: 0.2, radius: 0.6 })),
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
  // Priority 1 takes over rendering from R3F, after the update callback below has run.
  useFrame((_, delta) => {
    composerRef.current?.render(delta);
    window.__brtSceneDebug?.frameCost?.(performance.now() - frameStart.current);
  }, 1);

  const setHover = (id: string | null) => {
    const engine = engineRef.current;
    if (!engine || engine.hoveredId === id) return;
    engine.hoveredId = id;
    gl.domElement.style.cursor = id === null ? "" : "pointer";
    propsRef.current.onHover(id);
  };

  useFrame((_, delta) => {
    frameStart.current = performance.now();
    const engine = engineRef.current;
    const controls = controlsRef.current;
    if (!engine || !controls) return;
    const now = performance.now();
    const dt = Math.min(delta, 0.1);
    const v = view.current;
    const cam = camera as THREE.PerspectiveCamera;
    const radius = engine.boundsRadius();
    const k = 1 - Math.exp(-dt * 3.5);

    controls.maxDistance = radius * 5 + 30;
    const fitKey = engine.layout.radius * 1000 + engine.visuals.size;
    if (v.fitting || (!v.userMoved && engine.selectedId === null && fitKey !== v.fitRadius)) {
      v.fitting = true;
      v.fitRadius = fitKey;
      const back = new THREE.Vector3().subVectors(cam.position, controls.target).normalize();
      const right = new THREE.Vector3().crossVectors(cam.up, back).normalize();
      const up = new THREE.Vector3().crossVectors(back, right);
      const tanV = Math.tan((cam.fov * Math.PI) / 360);
      const dist = engine.fitDistance(back, right, up, tanV * cam.aspect, tanV);
      controls.target.lerp(new THREE.Vector3(), k);
      const goalPos = back.multiplyScalar(dist).add(controls.target);
      cam.position.lerp(goalPos, k);
      if (cam.position.distanceTo(goalPos) < 0.05 && controls.target.length() < 0.05) v.fitting = false;
    } else if (v.focusUntil > now && engine.selectedId !== null) {
      const node = engine.visuals.get(engine.selectedId);
      if (node) {
        // Translate camera and target together so the view direction never flips, then come a bit closer
        // only when the camera is far away.
        const step = new THREE.Vector3().subVectors(node.pos, controls.target).multiplyScalar(k);
        controls.target.add(step);
        cam.position.add(step);
        const offset = new THREE.Vector3().subVectors(cam.position, controls.target);
        const dist = offset.length();
        const want = Math.max(10, Math.min(dist, Math.max(40, engine.layout.radius * 2.2)));
        offset.setLength(dist + (want - dist) * k);
        cam.position.copy(controls.target).add(offset);
      }
    }
    if (controls.target.length() > radius * 1.2) controls.target.setLength(radius * 1.2);

    controls.autoRotate = !engine.reduced && now - v.lastInput > IDLE_MS && v.down === null;
    controls.update(dt);

    const fog = scene.fog as THREE.Fog | null;
    if (fog) {
      const d = cam.position.distanceTo(controls.target);
      fog.near = Math.max(0.1, d - radius * 0.2);
      fog.far = d + radius * 2.2;
    }

    if (v.pointerInside && now >= v.pickDue) {
      v.pickDue = now + 120;
      v.raycaster.setFromCamera(v.pointer, camera);
      setHover(engine.pick(v.raycaster));
    }

    engine.update({ now, dt, camera, width: size.width, height: size.height });
  });

  return null;
}

function placeCard(card: HTMLElement, x: number, y: number, w: number, h: number) {
  const cw = card.offsetWidth || 260;
  const ch = card.offsetHeight || 140;
  const left = x + 16 + cw > w - 8 ? x - 16 - cw : x + 16;
  const top = Math.min(Math.max(8, y - ch / 2), h - ch - 8);
  card.style.transform = `translate3d(${Math.round(Math.max(8, left))}px, ${Math.round(top)}px, 0)`;
}
