import type { RunState } from "@brt/protocol";
import * as THREE from "three";
import { estimateLabelWidth, labelHeight, placeLabels, truncate, type LabelCandidate } from "../labels.ts";
import { FLEET } from "./layout.ts";
import type { FleetCluster, FleetPlatform, FleetState, StageStatus } from "./model.ts";
import { ease, MAX_TRAVELS, movementsBetween, placeOf, TRAVEL_MS, type MovementKind } from "./movement.ts";
import { needsYou } from "../../board/model.ts";
import { squareness, stationGeometry, trackPoint } from "./shapes.ts";
import { STATE_STYLE, coreRadius, coreShape, loadOf, pulseHz, type CoreShape, type FleetPalette } from "./style.ts";

const SHAPES: readonly CoreShape[] = ["sphere", "octahedron", "tetrahedron", "box", "prism"];
const DISC_TOP = 0.25;
const STAGE_COUNT = 8;
const STAGE_ARC = (Math.PI * 2) / STAGE_COUNT;
const STAGE_GAP = 0.2;
const STAGE_IN = 1.28;
const STAGE_OUT = 1.68;
const ARCH_R = 0.8;
const ARCH_Z = 2.15;
const BEAM_PIECES = 22;
const SATELLITES_MAX = 6;
// Satellites (subagents) only show when the camera is this close to a run.
const LOD_DISTANCE = 34;
const EASE_RATE = 4;
// No frame for this long: the tab was hidden or the scene stood still, and the last picture is not the moment before
// the next state. The first frame can come before the state that has the news of the pause, so nothing travels for the
// same time after it either.
const PAUSE_MS = 1000;
// The glow at the edge of a machine: the active tone times this.
const GLOW = { empty: 0, some: 0.45, full: 1.7 } as const;

export type PickId = `run:${string}` | `machine:${string}`;

type Visual = {
  c: FleetCluster;
  pos: THREE.Vector3;
  target: THREE.Vector3;
  radius: number;
  targetRadius: number;
  color: THREE.Color;
  phase: number;
  hz: number;
  place: string;
  travel: Travel | null;
};

// `from` is where the run was drawn; the end is always `target`, which can move while the run is on its way.
type Travel = { kind: MovementKind; from: THREE.Vector3; t: number };

type Bucket = { mesh: THREE.InstancedMesh; ids: string[]; capacity: number };

type LabelEl = { root: HTMLDivElement; line1: HTMLDivElement; line2: HTMLDivElement; key: string };

const noRaycast = () => undefined;

function nextCapacity(n: number): number {
  let c = 64;
  while (c < n) c *= 2;
  return c;
}

function phaseOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return ((h >>> 0) % 6283) / 1000;
}

function coreMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.45, metalness: 0.05 });
  m.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <emissivemap_fragment>",
      `#include <emissivemap_fragment>
#ifdef USE_COLOR
      float rim = pow(1.0 - abs(dot(normalize(vViewPosition), normal)), 2.2);
      totalEmissiveRadiance += vColor.rgb * (0.2 + 0.6 * rim);
#endif`,
    );
  };
  return m;
}

// A flat sector of an annulus in the ground plane, from the back (-z) clockwise as seen from above.
function sectorGeometry(inner: number, outer: number, from: number, length: number): THREE.BufferGeometry {
  const g = new THREE.RingGeometry(inner, outer, Math.max(3, Math.ceil(length / 0.06)), 1, Math.PI / 2 - from - length, length);
  g.rotateX(-Math.PI / 2);
  return g;
}

function arcGeometry(radius: number, tube: number, from: number, length: number): THREE.BufferGeometry {
  const g = new THREE.TorusGeometry(radius, tube, 8, Math.max(4, Math.ceil(length / 0.12)), length);
  g.rotateZ(from);
  return g;
}

// A picture narrower than this is a phone.
const NARROW_PX = 600;

export type EngineFrame = { now: number; dt: number; camera: THREE.Camera; width: number; height: number };

export class FleetEngine {
  readonly root = new THREE.Group();
  state: FleetState | null = null;
  readonly visuals = new Map<string, Visual>();
  readonly platforms = new Map<string, FleetPlatform>();
  hoveredId: PickId | null = null;
  selectedRun: string | null = null;
  reduced: boolean;
  obstacles: { left: number; top: number; width: number; height: number }[] = [];

  // Names the stretch of time the states belong to; null: nothing may travel. A run travels only between two states of
  // one stretch, so a snapshot, a reconnect and a jump in the replay set every place at once.
  private stretch: string | null = null;
  private drawnAt = Number.NEGATIVE_INFINITY;
  private drawnSince = Number.NEGATIVE_INFINITY;
  private still = false;
  private arrived = false;

  private palette: FleetPalette;
  private coreGeo: Record<CoreShape, THREE.BufferGeometry>;
  private coreMat = coreMaterial();
  private cores = new Map<CoreShape, Bucket>();
  private basicMat = new THREE.MeshBasicMaterial({ toneMapped: false });
  private glowMat = new THREE.MeshBasicMaterial({ toneMapped: false, transparent: true, depthWrite: false, side: THREE.DoubleSide });
  private haloGeo = new THREE.TorusGeometry(1, 0.045, 6, 48);
  private halos: Bucket;
  private stageGeo = sectorGeometry(STAGE_IN, STAGE_OUT, STAGE_GAP / 2, STAGE_ARC - STAGE_GAP);
  private stageHalfGeo = sectorGeometry(STAGE_IN, STAGE_OUT, STAGE_GAP / 2, (STAGE_ARC - STAGE_GAP) * 0.36);
  private stages: Bucket;
  private stageHalves: Bucket;
  private archGeo = arcGeometry(ARCH_R, 0.075, 0, Math.PI);
  private archQuarterGeo = arcGeometry(ARCH_R, 0.075, 0, Math.PI * 0.36);
  private archSegGeo = arcGeometry(ARCH_R, 0.085, 0, (Math.PI / 5) * 0.72);
  private arches: Bucket;
  private archQuarters: Bucket;
  private archSegs: Bucket;
  private beamGeo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
  private beams: Bucket;
  private satGeo = new THREE.SphereGeometry(1, 10, 8);
  private sats: Bucket;
  private discGeo = stationGeometry();
  private discMat = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.1 });
  private discs: Bucket;
  private decorGeo = new THREE.BufferGeometry();
  private decorMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, side: THREE.DoubleSide });
  private decor: THREE.Mesh;
  private decorKey = "";
  private coreMesh: THREE.Mesh;
  private coreRing: THREE.Mesh;
  private coreRadius = 0.6;
  private coreTarget = 0.6;
  private coreColor = new THREE.Color();
  private ringGeo = new THREE.RingGeometry(1.3, 1.42, 72);
  private selMat: THREE.MeshBasicMaterial;
  private hoverMat: THREE.MeshBasicMaterial;
  private selHalo: THREE.Mesh;
  private hoverHalo: THREE.Mesh;
  private labelLayer: HTMLElement | null = null;
  private labels = new Map<string, LabelEl>();

  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private e = new THREE.Euler();
  private s = new THREE.Vector3();
  private v = new THREE.Vector3();
  private w = new THREE.Vector3();
  private a = new THREE.Vector3();
  private b = new THREE.Vector3();
  private up = new THREE.Vector3(0, 1, 0);
  private c = new THREE.Color();
  private tone = new THREE.Color();

  constructor(palette: FleetPalette, reduced: boolean) {
    this.palette = palette;
    this.reduced = reduced;
    this.coreGeo = {
      sphere: new THREE.SphereGeometry(1, 32, 20),
      octahedron: new THREE.OctahedronGeometry(1.3),
      tetrahedron: new THREE.TetrahedronGeometry(1.35),
      box: new THREE.BoxGeometry(1.45, 1.45, 1.45),
      prism: new THREE.CylinderGeometry(1.1, 1.1, 1.7, 6),
    };
    for (const s of SHAPES) this.cores.set(s, this.makeBucket(this.coreGeo[s], this.coreMat, true));
    this.halos = this.makeBucket(this.haloGeo, this.basicMat, false);
    this.stages = this.makeBucket(this.stageGeo, this.glowMat, false);
    this.stageHalves = this.makeBucket(this.stageHalfGeo, this.glowMat, false);
    this.arches = this.makeBucket(this.archGeo, this.basicMat, false);
    this.archQuarters = this.makeBucket(this.archQuarterGeo, this.basicMat, false);
    this.archSegs = this.makeBucket(this.archSegGeo, this.basicMat, false);
    this.beams = this.makeBucket(this.beamGeo, this.basicMat, false);
    this.sats = this.makeBucket(this.satGeo, this.basicMat, false);
    this.discs = this.makeBucket(this.discGeo, this.discMat, true);

    this.decor = new THREE.Mesh(this.decorGeo, this.decorMat);
    this.decor.raycast = noRaycast;
    this.decor.frustumCulled = false;
    this.root.add(this.decor);

    this.coreMesh = new THREE.Mesh(stationGeometry(), new THREE.MeshBasicMaterial({ toneMapped: false, transparent: true, opacity: 0.9 }));
    this.coreMesh.raycast = noRaycast;
    this.coreRing = new THREE.Mesh(new THREE.RingGeometry(1, 1.06, 4, 1, Math.PI / 4), new THREE.MeshBasicMaterial({ toneMapped: false, transparent: true, opacity: 0.5, side: THREE.DoubleSide }));
    this.coreRing.rotation.x = -Math.PI / 2;
    this.coreRing.raycast = noRaycast;
    this.root.add(this.coreMesh, this.coreRing);

    this.selMat = new THREE.MeshBasicMaterial({ color: palette.ui.accent, toneMapped: false, transparent: true, side: THREE.DoubleSide, depthWrite: false });
    this.hoverMat = new THREE.MeshBasicMaterial({ color: palette.ui.fg, transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false });
    this.selHalo = new THREE.Mesh(this.ringGeo, this.selMat);
    this.hoverHalo = new THREE.Mesh(this.ringGeo, this.hoverMat);
    for (const h of [this.selHalo, this.hoverHalo]) {
      h.visible = false;
      h.raycast = noRaycast;
      h.renderOrder = 4;
      this.root.add(h);
    }
  }

  private makeBucket(geo: THREE.BufferGeometry, mat: THREE.Material, pickable: boolean, capacity = 64): Bucket {
    const mesh = new THREE.InstancedMesh(geo, mat, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, new THREE.Color());
    mesh.count = 0;
    mesh.frustumCulled = false;
    if (!pickable) mesh.raycast = noRaycast;
    this.root.add(mesh);
    return { mesh, ids: [], capacity };
  }

  private ensure(bucket: Bucket, n: number): Bucket {
    if (n <= bucket.capacity) return bucket;
    this.root.remove(bucket.mesh);
    const pickable = bucket.mesh.raycast !== noRaycast;
    bucket.mesh.dispose();
    return this.makeBucket(bucket.mesh.geometry, bucket.mesh.material as THREE.Material, pickable, nextCapacity(n));
  }

  setLabelLayer(el: HTMLElement | null) {
    for (const l of this.labels.values()) l.root.remove();
    this.labels.clear();
    this.labelLayer = el;
  }

  private stateColor(state: RunState, gain = 1): THREE.Color {
    return new THREE.Color(this.palette.run[state]).multiplyScalar(STATE_STYLE[state].brightness * gain);
  }

  // Runs on their way now.
  get travelling(): number {
    let n = 0;
    for (const v of this.visuals.values()) if (v.travel) n++;
    return n;
  }

  // The simple form of the scene: nothing travels.
  setStill(still: boolean) {
    this.still = still;
    if (still) this.settle();
  }

  // Ends every travel at its end.
  private settle() {
    if (this.travelling === 0) return;
    for (const [id, v] of [...this.visuals]) {
      if (v.travel?.kind === "deliver") this.drop(id);
      else if (v.travel) v.pos.copy(v.target);
      v.travel = null;
    }
    this.rebuildCores();
  }

  private drop(id: string) {
    this.visuals.delete(id);
    this.dropLabel(`run:${id}`);
  }

  setState(state: FleetState, stretch: string | null = null, now = performance.now()) {
    const before = this.state;
    const first = before === null;
    const follows = before !== null && stretch !== null && stretch === this.stretch && now - this.drawnAt < PAUSE_MS && now - this.drawnSince >= PAUSE_MS;
    if (!follows) this.settle();
    const moves = new Map((follows && !this.reduced && !this.still ? movementsBetween(before, state) : []).map((m) => [m.runId, m.kind]));
    this.stretch = stretch;
    this.state = state;
    // A run already on its way that does not change again counts among the few that travel.
    let free = MAX_TRAVELS;
    for (const [id, v] of this.visuals) if (v.travel && !moves.has(id)) free--;
    for (const id of [...moves.keys()]) if (free-- <= 0) moves.delete(id);
    const seen = new Set<string>();
    for (const c of state.clusters) {
      seen.add(c.runId);
      const [x, y, z] = c.position;
      const style = STATE_STYLE[c.state];
      const radius = coreRadius(c.tokens) * style.scale;
      const color = this.stateColor(c.state);
      const existing = this.visuals.get(c.runId);
      if (existing) {
        const kind = moves.get(c.runId);
        const place = placeOf(c);
        existing.c = c;
        existing.target.set(x, y, z);
        if (kind) existing.travel = { kind, from: existing.pos.clone(), t: 0 };
        else if (existing.place !== place) existing.travel = null;
        if (!existing.travel) existing.pos.copy(existing.target);
        existing.place = place;
        existing.color = color;
        existing.hz = pulseHz(c.activity);
        existing.targetRadius = radius;
        if (this.reduced) existing.radius = radius;
      } else {
        const v: Visual = {
          c,
          pos: new THREE.Vector3(x, y, z),
          target: new THREE.Vector3(x, y, z),
          radius: first || this.reduced ? radius : 0.01,
          targetRadius: radius,
          color,
          phase: phaseOf(c.runId),
          hz: pulseHz(c.activity),
          place: placeOf(c),
          travel: null,
        };
        this.visuals.set(c.runId, v);
      }
    }
    const [ex, ey, ez] = state.exit.position;
    for (const [id, v] of [...this.visuals]) {
      if (seen.has(id)) continue;
      if (moves.get(id) === "deliver") {
        v.c = { ...v.c, state: "delivered", needsHuman: null, activity: null, agents: 0 };
        v.color = this.stateColor("delivered", 1.6);
        v.hz = 0;
        v.place = "exit";
        v.travel = { kind: "deliver", from: v.pos.clone(), t: 0 };
      } else if (v.place !== "exit") {
        this.drop(id);
        continue;
      }
      v.target.set(ex, ey + FLEET.clusterHeight, ez);
    }
    this.platforms.clear();
    for (const p of state.platforms) this.platforms.set(p.id, p);
    for (const key of [...this.labels.keys()]) {
      if (key.startsWith("machine:") && !this.platforms.has(key.slice(8))) this.dropLabel(key);
    }
    this.coreTarget = 0.7 + 0.55 * Math.sqrt(state.summary.needs);
    if (this.reduced || first) this.coreRadius = this.coreTarget;
    this.coreColor.set(state.summary.needs > 0 ? this.palette.run.needs_attention : this.palette.ui.line).multiplyScalar(state.summary.needs > 0 ? 1.25 : 1.4);
    this.rebuildCores();
    this.rebuildDiscs();
    this.rebuildDecor();
  }

  private dropLabel(key: string) {
    const l = this.labels.get(key);
    if (!l) return;
    l.root.remove();
    this.labels.delete(key);
  }

  private rebuildCores() {
    const groups = new Map<CoreShape, Visual[]>(SHAPES.map((s) => [s, []]));
    for (const v of this.visuals.values()) groups.get(coreShape(v.c))?.push(v);
    for (const shape of SHAPES) {
      const list = groups.get(shape) ?? [];
      const bucket = this.ensure(this.coreBucket(shape), list.length);
      this.cores.set(shape, bucket);
      bucket.ids = list.map((v) => v.c.runId);
      list.forEach((v, i) => bucket.mesh.setColorAt(i, v.color));
      bucket.mesh.count = list.length;
      if (bucket.mesh.instanceColor) bucket.mesh.instanceColor.needsUpdate = true;
    }
  }

  private coreBucket(shape: CoreShape): Bucket {
    const b = this.cores.get(shape);
    if (!b) throw new Error(`missing bucket ${shape}`);
    return b;
  }

  // Empty, some, full: the tone of work, never a warning colour.
  private discColor(p: FleetPlatform): THREE.Color {
    const load = loadOf(p);
    return this.baseColor(p).lerp(this.tone.set(this.palette.run.running), load === "full" ? 0.22 : load === "some" ? 0.08 : 0);
  }

  private baseColor(p: FleetPlatform): THREE.Color {
    if (p.online === null) return this.c.set("#28326f");
    if (!p.enabled || !p.online) return this.c.set("#181f55");
    return this.c.set("#2a3470");
  }

  private discHeight(p: FleetPlatform) {
    return p.online === false || p.enabled === false ? 0.08 : 0.5;
  }

  private rebuildDiscs() {
    const list = this.state?.platforms ?? [];
    this.discs = this.ensure(this.discs, list.length);
    this.discs.ids = list.map((p) => p.id);
    list.forEach((p, i) => {
      const h = this.discHeight(p);
      this.m.compose(this.v.set(p.position[0], DISC_TOP - h / 2 - (h < 0.2 ? 0.17 : 0), p.position[2]), this.q.identity(), this.s.set(p.radius, h, p.radius));
      this.discs.mesh.setMatrixAt(i, this.m);
      this.discs.mesh.setColorAt(i, this.discColor(p));
    });
    this.discs.mesh.count = list.length;
    this.discs.mesh.instanceMatrix.needsUpdate = true;
    if (this.discs.mesh.instanceColor) this.discs.mesh.instanceColor.needsUpdate = true;
    this.discs.mesh.computeBoundingSphere();
  }

  // Slot segments, the dashed ring of a draining machine and the cross of a disabled one: one geometry for
  // all platforms, rebuilt only when one of them changes.
  private rebuildDecor() {
    const list = this.state?.platforms ?? [];
    const exit = this.state?.exit.position;
    const key = exit?.join(",") + list.map((p) => `${p.id}:${p.position.join(",")}:${p.radius}:${p.online}:${p.enabled}:${p.draining}:${p.slotsUsed}:${p.slotLimit}`).join("|");
    if (key === this.decorKey) return;
    this.decorKey = key;
    const pos: number[] = [];
    const col: number[] = [];
    const quad = (ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number, y: number, color: THREE.Color) => {
      pos.push(ax, y, az, bx, y, bz, cx, y, cz, ax, y, az, cx, y, cz, dx, y, dz);
      for (let i = 0; i < 6; i++) col.push(color.r, color.g, color.b);
    };
    const arc = (x: number, z: number, r0: number, r1: number, from: number, length: number, y: number, color: THREE.Color) => {
      const n = Math.max(2, Math.ceil(length / 0.04));
      for (let i = 0; i < n; i++) {
        // From the back (-z), clockwise as seen from above.
        const t0 = -Math.PI / 2 + from + (length * i) / n;
        const t1 = -Math.PI / 2 + from + (length * (i + 1)) / n;
        const c0 = Math.cos(t0) * squareness(t0);
        const s0 = Math.sin(t0) * squareness(t0);
        const c1 = Math.cos(t1) * squareness(t1);
        const s1 = Math.sin(t1) * squareness(t1);
        quad(x + c0 * r0, z + s0 * r0, x + c0 * r1, z + s0 * r1, x + c1 * r1, z + s1 * r1, x + c1 * r0, z + s1 * r0, y, color);
      }
    };
    const used = new THREE.Color(this.palette.run.running).multiplyScalar(1.25);
    const over = new THREE.Color(this.palette.run.needs_attention).multiplyScalar(1.2);
    const free = new THREE.Color(this.palette.ui.line).multiplyScalar(1.5);
    const unknown = new THREE.Color(this.palette.ui.muted).multiplyScalar(0.9);
    const dim = new THREE.Color(this.palette.ui.line).multiplyScalar(0.9);
    const drain = new THREE.Color(this.palette.run.needs_attention).multiplyScalar(0.95);
    const off = new THREE.Color(this.palette.run.failed).multiplyScalar(0.7);
    for (const p of list) {
      const [x, , z] = p.position;
      const r = p.radius;
      const flat = p.online === false || p.enabled === false;
      const y = flat ? 0.1 : DISC_TOP + 0.015;
      const limit = p.slotLimit === null ? null : Math.min(p.slotLimit, 32);
      const n = Math.max(limit ?? 0, Math.min(p.slotsUsed, 32), limit === null ? 1 : 0);
      if (n > 0) {
        const step = (Math.PI * 2) / n;
        const gap = Math.min(0.12, step * 0.25);
        for (let i = 0; i < n; i++) {
          let color: THREE.Color;
          if (limit === null) color = i < p.slotsUsed ? unknown : dim;
          else if (flat) color = dim;
          else color = i < p.slotsUsed ? (i < limit ? used : over) : free;
          arc(x, z, r + 0.3, r + 0.85, i * step + gap / 2, step - gap, y, color);
        }
      }
      const glow = GLOW[loadOf(p)];
      if (glow > 0) arc(x, z, r + 0.95, r + 1.08, 0, Math.PI * 2, y, new THREE.Color(this.palette.run.running).multiplyScalar(glow));
      if (p.draining) {
        const dashes = 40;
        for (let i = 0; i < dashes; i++) arc(x, z, r + 1.15, r + 1.4, (i * Math.PI * 2) / dashes, (Math.PI / dashes) * 1.1, y, drain);
      }
      if (p.enabled === false) {
        const L = r * 0.75;
        const W = 0.35;
        for (const a of [Math.PI / 4, -Math.PI / 4]) {
          const ca = Math.cos(a);
          const sa = Math.sin(a);
          quad(x - ca * L - sa * W, z - sa * L + ca * W, x + ca * L - sa * W, z + sa * L + ca * W, x + ca * L + sa * W, z + sa * L - ca * W, x - ca * L + sa * W, z - sa * L - ca * W, y + 0.01, off);
        }
      }
    }
    if (exit && list.length > 0) arc(exit[0], exit[2], 1.9, 2.1, 0, Math.PI * 2, 0.02, new THREE.Color(this.palette.run.delivered).multiplyScalar(0.8));
    this.decorGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    this.decorGeo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    this.decorGeo.computeBoundingSphere();
  }

  // Colour of a stage segment: passed solid, the current one glowing in the run colour, failed red,
  // not reached and skipped faint.
  private stageColor(st: StageStatus, run: RunState): THREE.Color {
    switch (st) {
      case "passed":
        return this.c.set(this.palette.ui.muted).multiplyScalar(1.1);
      case "current":
        return this.c.set(this.palette.run[run]).multiplyScalar(1.7);
      case "failed":
        return this.c.set(this.palette.run.failed).multiplyScalar(1.35);
      case "skipped":
        return this.c.set(this.palette.ui.line).multiplyScalar(1.1);
      default:
        return this.c.set(this.palette.ui.line).multiplyScalar(2.1);
    }
  }

  update(frame: EngineFrame) {
    const { now, dt, camera } = frame;
    if (now - this.drawnAt >= PAUSE_MS) this.drawnSince = now;
    this.drawnAt = now;
    if (this.reduced) this.settle();
    const k = this.reduced ? 1 : 1 - Math.exp(-dt * EASE_RATE);
    const t = now / 1000;
    const camPos = camera.position;
    for (const v of this.visuals.values()) {
      v.radius += (v.targetRadius - v.radius) * k;
      if (v.travel) this.advance(v, v.travel, dt);
    }
    if (this.arrived) this.land();

    for (const shape of SHAPES) {
      const bucket = this.coreBucket(shape);
      bucket.ids.forEach((id, i) => {
        const v = this.visuals.get(id);
        if (!v) return;
        let scale = v.radius;
        if (v.hz > 0 && !this.reduced) scale *= 1 + 0.09 * Math.sin(t * v.hz * Math.PI * 2 + v.phase);
        if (shape === "sphere") this.q.identity();
        else this.q.setFromEuler(this.e.set(shape === "box" || shape === "prism" ? 0 : 0.3, v.phase + (this.reduced ? 0 : t * 0.25), 0));
        this.m.compose(v.pos, this.q, this.s.setScalar(scale));
        bucket.mesh.setMatrixAt(i, this.m);
      });
      bucket.mesh.instanceMatrix.needsUpdate = true;
    }

    this.updateRings(t);
    this.updateArches(t);
    this.updateBeams(t);
    this.updateSatellites(t, camPos);

    this.coreRadius += (this.coreTarget - this.coreRadius) * k;
    const core = this.state?.core ?? [0, 3, 0];
    const breathe = this.reduced || (this.state?.summary.needs ?? 0) === 0 ? 1 : 1 + 0.04 * Math.sin(t * 1.3);
    this.coreMesh.position.set(core[0], core[1], core[2]);
    this.coreMesh.scale.set(this.coreRadius * breathe, this.coreRadius * breathe * 0.5, this.coreRadius * breathe);
    (this.coreMesh.material as THREE.MeshBasicMaterial).color.copy(this.coreColor);
    this.coreRing.position.set(core[0], 0.02, core[2]);
    this.coreRing.scale.setScalar(this.coreRadius * 1.9);
    (this.coreRing.material as THREE.MeshBasicMaterial).color.copy(this.coreColor).multiplyScalar(0.35);

    this.updateHalo(this.selHalo, this.selectedRun, camera, 1.15);
    const hoverRun = this.hoveredId?.startsWith("run:") ? this.hoveredId.slice(4) : null;
    this.updateHalo(this.hoverHalo, hoverRun === this.selectedRun ? null : hoverRun, camera, 1.05);
    this.updateLabels(frame);
  }

  // An arc over the ground. A delivered run shrinks to nothing on the last part of its way.
  private advance(v: Visual, travel: Travel, dt: number) {
    travel.t = Math.min(1, travel.t + (dt * 1000) / TRAVEL_MS);
    const k = ease(travel.t);
    v.pos.lerpVectors(travel.from, v.target, k);
    v.pos.y += Math.sin(Math.PI * k) * Math.min(8, travel.from.distanceTo(v.target) * 0.18);
    if (travel.kind === "deliver" && travel.t > 0.7) v.radius = v.targetRadius * Math.max(0.01, (1 - travel.t) / 0.3);
    if (travel.t >= 1) this.arrived = true;
  }

  private land() {
    this.arrived = false;
    for (const [id, v] of [...this.visuals]) {
      if (!v.travel || v.travel.t < 1) continue;
      if (v.travel.kind === "deliver") this.drop(id);
      v.travel = null;
    }
    this.rebuildCores();
  }

  private updateRings(t: number) {
    let n = 0;
    let h = 0;
    let halo = 0;
    const stageCount = [...this.visuals.values()].reduce((a, v) => a + (v.c.stages && v.c.queueIndex === null && !v.travel ? STAGE_COUNT : 0), 0);
    this.stages = this.ensure(this.stages, stageCount);
    this.stageHalves = this.ensure(this.stageHalves, stageCount * 2);
    this.halos = this.ensure(this.halos, this.visuals.size);
    for (const v of this.visuals.values()) {
      if (STATE_STYLE[v.c.state].halo) {
        this.q.setFromAxisAngle(this.v.set(1, 0, 0), Math.PI / 2);
        this.m.compose(v.pos, this.q, this.s.setScalar(v.radius * 1.75));
        this.halos.mesh.setMatrixAt(halo, this.m);
        this.halos.mesh.setColorAt(halo, this.c.set(this.palette.run.delivered).multiplyScalar(1.1));
        halo++;
      }
      const stages = v.c.queueIndex === null && !v.travel ? v.c.stages : null;
      if (!stages) continue;
      const ended = v.c.state === "delivered" || v.c.state === "discarded" || v.c.state === "failed";
      const y = DISC_TOP + 0.04;
      stages.forEach((st, i) => {
        this.q.setFromAxisAngle(this.up, -i * STAGE_ARC);
        const color = this.stageColor(st, v.c.state);
        if (st === "current" && !this.reduced) color.multiplyScalar(0.8 + 0.25 * Math.sin(t * 3 + v.phase));
        if (ended) color.multiplyScalar(0.4);
        if (st === "failed") {
          // Broken: two short pieces with a gap, the second one tipped up.
          this.m.compose(this.v.set(v.pos.x, y, v.pos.z), this.q, this.s.set(1, 1, 1));
          this.stageHalves.mesh.setMatrixAt(h, this.m);
          this.stageHalves.mesh.setColorAt(h++, color);
          this.q2.setFromAxisAngle(this.up, -(STAGE_ARC - STAGE_GAP) * 0.64);
          this.e.set(0.22, 0, 0.12);
          this.q2.multiply(new THREE.Quaternion().setFromEuler(this.e));
          this.m.compose(this.v.set(v.pos.x, y + 0.1, v.pos.z), this.q.clone().multiply(this.q2), this.s.set(1, 1, 1));
          this.stageHalves.mesh.setMatrixAt(h, this.m);
          this.stageHalves.mesh.setColorAt(h++, color);
          return;
        }
        const thin = st === "skipped" ? 0.94 : 1;
        this.m.compose(this.v.set(v.pos.x, y, v.pos.z), this.q, this.s.set(thin, 1, thin));
        this.stages.mesh.setMatrixAt(n, this.m);
        this.stages.mesh.setColorAt(n++, color);
      });
    }
    for (const [b, count] of [
      [this.stages, n],
      [this.stageHalves, h],
      [this.halos, halo],
    ] as const) {
      b.mesh.count = count;
      b.mesh.instanceMatrix.needsUpdate = true;
      if (b.mesh.instanceColor) b.mesh.instanceColor.needsUpdate = true;
    }
  }

  private updateArches(t: number) {
    let full = 0;
    let quarter = 0;
    let seg = 0;
    const ticket = [...this.visuals.values()].filter((v) => v.c.arch !== "none" && v.c.queueIndex === null && !v.travel);
    this.arches = this.ensure(this.arches, ticket.length);
    this.archQuarters = this.ensure(this.archQuarters, ticket.length * 2);
    this.archSegs = this.ensure(this.archSegs, ticket.length * 5);
    const passed = new THREE.Color(this.palette.ui.muted).multiplyScalar(1.3);
    const failed = new THREE.Color(this.palette.run.failed).multiplyScalar(1.3);
    for (const v of ticket) {
      const base = this.w.set(v.pos.x, DISC_TOP, v.pos.z + ARCH_Z);
      if (v.c.arch === "passed") {
        this.m.compose(base, this.q.identity(), this.s.setScalar(1));
        this.arches.mesh.setMatrixAt(full, this.m);
        this.arches.mesh.setColorAt(full++, passed);
      } else if (v.c.arch === "failed") {
        // Open: the two halves lean away from each other.
        this.q.setFromAxisAngle(this.v.set(0, 0, 1), -0.32);
        this.m.compose(this.a.copy(base).add(this.b.set(0.18, 0, 0)), this.q, this.s.setScalar(1));
        this.archQuarters.mesh.setMatrixAt(quarter, this.m);
        this.archQuarters.mesh.setColorAt(quarter++, failed);
        this.q.setFromEuler(this.e.set(0, Math.PI, 0.32));
        this.m.compose(this.a.copy(base).add(this.b.set(-0.18, 0, 0)), this.q, this.s.setScalar(1));
        this.archQuarters.mesh.setMatrixAt(quarter, this.m);
        this.archQuarters.mesh.setColorAt(quarter++, failed);
      } else {
        const lit = this.reduced ? -1 : Math.floor(t * 4 + v.phase) % 6;
        for (let i = 0; i < 5; i++) {
          this.q.setFromAxisAngle(this.v.set(0, 0, 1), (i * Math.PI) / 5 + (Math.PI / 5) * 0.14);
          this.m.compose(base, this.q, this.s.setScalar(1));
          this.archSegs.mesh.setMatrixAt(seg, this.m);
          this.c.set(this.palette.run.running).multiplyScalar(i === lit || (this.reduced && i % 2 === 0) ? 1.9 : 0.75);
          this.archSegs.mesh.setColorAt(seg++, this.c);
        }
      }
    }
    for (const [b, count] of [
      [this.arches, full],
      [this.archQuarters, quarter],
      [this.archSegs, seg],
    ] as const) {
      b.mesh.count = count;
      b.mesh.instanceMatrix.needsUpdate = true;
      if (b.mesh.instanceColor) b.mesh.instanceColor.needsUpdate = true;
    }
  }

  // A run that needs the human is tied to the centre. Attention: dashes that march to the centre. To
  // evaluate: one continuous beam.
  private updateBeams(t: number) {
    const needs = [...this.visuals.values()].filter((v) => v.c.needsHuman !== null);
    this.beams = this.ensure(this.beams, needs.length * BEAM_PIECES);
    const core = this.state?.core ?? [0, 3, 0];
    const to = new THREE.Vector3(core[0], core[1], core[2]);
    let n = 0;
    for (const v of needs) {
      const from = this.a.set(v.pos.x, v.pos.y + v.radius * 1.2, v.pos.z);
      const dashed = v.c.needsHuman === "attention";
      const shift = dashed && !this.reduced ? (t * 0.9 + v.phase) % 1 : 0;
      const color = this.c.set(this.palette.run[v.c.state]).multiplyScalar(dashed ? 1.5 : 1.15);
      const thick = dashed ? 0.075 : 0.055;
      for (let i = 0; i < BEAM_PIECES; i++) {
        const t0 = (i + shift) / BEAM_PIECES;
        const t1 = (i + shift + (dashed ? 0.5 : 1)) / BEAM_PIECES;
        if (t0 >= 1) continue;
        trackPoint(this.v, from, to, Math.min(1, t0));
        trackPoint(this.w, from, to, Math.min(1, t1));
        const len = this.v.distanceTo(this.w);
        if (len < 1e-4) continue;
        this.b.subVectors(this.w, this.v).normalize();
        this.q.setFromUnitVectors(this.up, this.b);
        this.m.compose(this.b.copy(this.v).add(this.w).multiplyScalar(0.5), this.q, this.s.set(thick, len * (dashed ? 1 : 1.02), thick));
        this.beams.mesh.setMatrixAt(n, this.m);
        this.beams.mesh.setColorAt(n++, color);
      }
    }
    this.beams.mesh.count = n;
    this.beams.mesh.instanceMatrix.needsUpdate = true;
    if (this.beams.mesh.instanceColor) this.beams.mesh.instanceColor.needsUpdate = true;
  }

  // Subagents of a run as small moons, only when the camera is close enough to tell them apart.
  private updateSatellites(t: number, camPos: THREE.Vector3) {
    let n = 0;
    const near = [...this.visuals.values()].filter((v) => v.c.agents > 0 && v.pos.distanceTo(camPos) < LOD_DISTANCE);
    this.sats = this.ensure(this.sats, near.length * SATELLITES_MAX);
    for (const v of near) {
      const count = Math.min(SATELLITES_MAX, v.c.agents);
      const color = this.c.set(this.palette.run[v.c.state]).multiplyScalar(1.2);
      for (let i = 0; i < count; i++) {
        const a = (this.reduced ? 0 : t * 0.8) + v.phase + (i * Math.PI * 2) / count;
        const r = v.radius * 1.9 + 0.25;
        this.v.set(v.pos.x + Math.cos(a) * r, v.pos.y + Math.sin(a * 2 + i) * 0.25, v.pos.z + Math.sin(a) * r);
        this.m.compose(this.v, this.q.identity(), this.s.setScalar(0.15));
        this.sats.mesh.setMatrixAt(n, this.m);
        this.sats.mesh.setColorAt(n++, color);
      }
    }
    this.sats.mesh.count = n;
    this.sats.mesh.instanceMatrix.needsUpdate = true;
    if (this.sats.mesh.instanceColor) this.sats.mesh.instanceColor.needsUpdate = true;
  }

  private updateHalo(mesh: THREE.Mesh, id: string | null, camera: THREE.Camera, scale: number) {
    const v = id === null ? undefined : this.visuals.get(id);
    mesh.visible = !!v;
    if (!v) return;
    mesh.position.copy(v.pos);
    mesh.quaternion.copy(camera.quaternion);
    mesh.scale.setScalar(Math.max(v.radius, 0.45) * scale * 1.3);
  }

  projectPoint(p: THREE.Vector3, camera: THREE.Camera, width: number, height: number): [number, number] | null {
    this.w.copy(p).project(camera);
    if (this.w.z > 1 || this.w.z < -1) return null;
    return [((this.w.x + 1) / 2) * width, ((1 - this.w.y) / 2) * height];
  }

  project(id: PickId, camera: THREE.Camera, width: number, height: number): [number, number] | null {
    if (id.startsWith("run:")) {
      const v = this.visuals.get(id.slice(4));
      return v ? this.projectPoint(v.pos, camera, width, height) : null;
    }
    const p = this.platforms.get(id.slice(8));
    return p ? this.projectPoint(this.a.set(p.position[0], DISC_TOP, p.position[2]), camera, width, height) : null;
  }

  private platformLines(p: FleetPlatform): string[] {
    const flags: string[] = [];
    if (p.enabled === false) flags.push("disabled");
    else if (p.online === false) flags.push("offline");
    if (p.draining) flags.push("draining");
    const slots = p.slotLimit === null ? `${p.slotsUsed} run${p.slotsUsed === 1 ? "" : "s"} at work` : `${p.slotsUsed} of ${p.slotLimit} slots`;
    return [p.name, [slots, ...flags].join(" · ")];
  }

  runLines(c: FleetCluster): string[] {
    const word = c.needsHuman === "attention" ? "needs attention" : c.needsHuman === "evaluate" ? "to evaluate" : c.state.replace("_", " ");
    const stage = c.stage && !(c.stage === "evaluate" && c.needsHuman === "evaluate") ? ` · ${c.stage}${c.round && c.stage !== "baseline" ? ` ${c.round}` : ""}` : "";
    return [truncate(c.title, 36), `${word}${stage}`];
  }

  private updateLabels({ camera, width, height }: EngineFrame) {
    const layer = this.labelLayer;
    const state = this.state;
    if (!layer || !state || width === 0 || height === 0) return;
    const candidates: LabelCandidate[] = [];
    const lines = new Map<string, string[]>();
    const marks = new Map<string, "need" | "failed">();
    const camPos = camera.position;
    // On a phone only the machine names and what needs a person are labelled, or the labels cover the picture.
    const narrow = width < NARROW_PX;
    const ndc = height / 2 / Math.tan(((camera as THREE.PerspectiveCamera).fov ?? 45) * (Math.PI / 360));

    if (state.summary.needs > 0) {
      const core = this.a.set(state.core[0], state.core[1], state.core[2]);
      const p = this.projectPoint(core, camera, width, height);
      if (p) {
        const ls = [`${state.summary.needs} need${state.summary.needs === 1 ? "s" : ""} you`];
        lines.set("core", ls);
        marks.set("core", "need");
        candidates.push({ id: "core", x: p[0], y: p[1], r: (this.coreRadius * ndc) / Math.max(1, camPos.distanceTo(core)), w: estimateLabelWidth(ls) + 8, h: labelHeight(1), priority: 2e6 });
      }
    }
    for (const plat of state.platforms) {
      const edge = (dz: number) => this.projectPoint(this.a.set(plat.position[0], DISC_TOP, plat.position[2] + dz), camera, width, height);
      const back = edge(-plat.radius - 0.9);
      const front = edge(plat.radius + 0.9);
      if (!back || !front) continue;
      const id = `machine:${plat.id}`;
      const ls = narrow ? [plat.name] : this.platformLines(plat);
      lines.set(id, ls);
      const distance = camPos.distanceTo(this.a.set(plat.position[0], 0, plat.position[2]));
      candidates.push({ id, x: front[0], y: front[1], r: 0, station: { top: back[1] }, w: estimateLabelWidth(ls), h: labelHeight(ls.length), priority: (this.hoveredId === id ? 3e6 : 1.5e6) - distance });
    }
    if (!narrow && state.platforms.length > 0) {
      const p = this.projectPoint(this.a.set(state.exit.position[0], 0, state.exit.position[2] + 2.2), camera, width, height);
      if (p) {
        lines.set("exit", ["Delivered"]);
        candidates.push({ id: "exit", x: p[0], y: p[1], r: 2, w: estimateLabelWidth(["Delivered"]), h: labelHeight(1), priority: 1.3e6 });
      }
    }
    // Anchored at the right end of the first row, so the label does not cover the queue.
    const firstRow = state.clusters.filter((c) => c.queueIndex !== null && c.queueIndex < FLEET.queueRow);
    const tail = firstRow.reduce<FleetCluster | undefined>((a, c) => (a === undefined || c.position[0] > a.position[0] ? c : a), undefined);
    const head = narrow || tail === undefined ? undefined : this.visuals.get(tail.runId);
    if (head) {
      const p = this.projectPoint(head.pos, camera, width, height);
      if (p) {
        const ls = [`Queue · ${state.queue.length} waiting`, "first in line on the left"];
        lines.set("queue", ls);
        candidates.push({ id: "queue", x: p[0], y: p[1], r: 10, w: estimateLabelWidth(ls), h: labelHeight(2), priority: 1.2e6 });
      }
    }
    for (const v of this.visuals.values()) {
      const id = `run:${v.c.runId}`;
      let priority = 0;
      if (this.selectedRun === v.c.runId) priority = 4e6;
      else if (this.hoveredId === id) priority = 3.5e6;
      else if (needsYou(v.c.state)) priority = 1e6;
      if (priority === 0) continue;
      const p = this.projectPoint(v.pos, camera, width, height);
      if (!p) continue;
      const ls = narrow ? [truncate(v.c.title, 22)] : this.runLines(v.c);
      lines.set(id, ls);
      if (v.c.state === "failed") marks.set(id, "failed");
      else if (needsYou(v.c.state)) marks.set(id, "need");
      const d = camPos.distanceTo(v.pos);
      candidates.push({ id, x: p[0], y: p[1], r: (v.radius * ndc) / Math.max(d, 0.001) + 3, w: estimateLabelWidth(ls), h: labelHeight(ls.length), priority: priority - d });
    }

    const stations = state.platforms.flatMap((plat) => {
      const centre = this.a.set(plat.position[0], DISC_TOP, plat.position[2]);
      const p = this.projectPoint(centre, camera, width, height);
      if (!p) return [];
      const r = (plat.radius * ndc) / Math.max(1, camPos.distanceTo(centre));
      // The picture looks down at an angle: a station shows lower than it is wide.
      return [{ left: p[0] - r, top: p[1] - r * 0.75, width: 2 * r, height: r * 1.5 }];
    });
    const placed = placeLabels(candidates, { width, height, margin: 8 }, 48, this.obstacles, stations);
    const shown = new Set<string>();
    for (const p of placed) {
      shown.add(p.id);
      let el = this.labels.get(p.id);
      if (!el) {
        el = this.makeLabel();
        layer.appendChild(el.root);
        this.labels.set(p.id, el);
      }
      const ls = lines.get(p.id) ?? [];
      const kind = p.id === "core" ? "core" : p.id === "queue" || p.id === "exit" ? "queue" : p.id.startsWith("machine:") ? "machine" : "run";
      const key = `${ls.join("\n")}|${marks.get(p.id)}|${p.id === `run:${this.selectedRun}` ? 1 : 0}`;
      if (key !== el.key) {
        el.key = key;
        el.line1.textContent = ls[0] ?? "";
        el.line2.textContent = ls[1] ?? "";
        el.line2.style.display = ls[1] ? "block" : "none";
        el.root.style.width = `${estimateLabelWidth(ls) + (kind === "core" ? 8 : 0)}px`;
        el.root.style.height = `${labelHeight(ls.length)}px`;
        el.root.dataset.mark = marks.get(p.id) ?? "";
        el.root.dataset.kind = kind;
        el.root.dataset.selected = p.id === `run:${this.selectedRun}` ? "true" : "false";
      }
      el.root.style.transform = `translate3d(${Math.round(p.left)}px, ${Math.round(p.top)}px, 0)`;
      el.root.style.display = "block";
    }
    for (const [id, el] of this.labels) if (!shown.has(id)) el.root.style.display = "none";
  }

  private makeLabel(): LabelEl {
    const root = document.createElement("div");
    root.className = "brt-scene-label brt-fleet-label";
    const line1 = document.createElement("div");
    line1.className = "brt-scene-label-1";
    const line2 = document.createElement("div");
    line2.className = "brt-scene-label-2";
    root.append(line1, line2);
    return { root, line1, line2, key: "" };
  }

  pick(raycaster: THREE.Raycaster): PickId | null {
    let best: { d: number; id: PickId } | null = null;
    for (const shape of SHAPES) {
      const bucket = this.coreBucket(shape);
      if (bucket.mesh.count === 0) continue;
      bucket.mesh.computeBoundingSphere();
      const hit = raycaster.intersectObject(bucket.mesh, false)[0];
      const id = hit?.instanceId === undefined ? undefined : bucket.ids[hit.instanceId];
      if (hit && id !== undefined && (!best || hit.distance < best.d)) best = { d: hit.distance, id: `run:${id}` };
    }
    // Runs hit close to their core win over the platform below them.
    if (best) return best.id;
    if (this.discs.mesh.count > 0) {
      const hit = raycaster.intersectObject(this.discs.mesh, false)[0];
      const id = hit?.instanceId === undefined ? undefined : this.discs.ids[hit.instanceId];
      if (id !== undefined) return `machine:${id}`;
    }
    return null;
  }

  dispose() {
    for (const el of this.labels.values()) el.root.remove();
    this.labels.clear();
    for (const b of this.cores.values()) b.mesh.dispose();
    for (const b of [this.halos, this.stages, this.stageHalves, this.arches, this.archQuarters, this.archSegs, this.beams, this.sats, this.discs]) b.mesh.dispose();
    for (const g of Object.values(this.coreGeo)) g.dispose();
    for (const g of [this.haloGeo, this.stageGeo, this.stageHalfGeo, this.archGeo, this.archQuarterGeo, this.archSegGeo, this.beamGeo, this.satGeo, this.discGeo, this.decorGeo, this.ringGeo]) g.dispose();
    for (const mesh of [this.coreMesh, this.coreRing]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    for (const m of [this.coreMat, this.basicMat, this.glowMat, this.discMat, this.decorMat, this.selMat, this.hoverMat]) m.dispose();
    this.root.clear();
  }
}
