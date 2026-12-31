import * as THREE from "three";
import type { GraphNode, RunGraph } from "../graph/model.ts";
import { estimateLabelWidth, labelHeight, placeLabels, truncate, type LabelCandidate } from "./labels.ts";
import { layoutRunGraph, type Layout } from "./layout.ts";
import { markerCounts, nodeRadius, STATUS_STYLE, type NodeShape, type Palette, type StatusStyle } from "./mapping.ts";
import { createPulseScheduler, schedulePulses, type PulseScheduler, type ScheduledPulse } from "./pulses.ts";

const SHAPES: readonly NodeShape[] = ["sphere", "octahedron", "box"];
const PULSE_MS = 900;
const FLASH_MS = 650;
const STATIC_FLASH_MS = 420;
const MAX_PULSES = 256;
const EASE_RATE = 5;

type Visual = {
  node: GraphNode;
  pos: THREE.Vector3;
  target: THREE.Vector3;
  radius: number;
  targetRadius: number;
  style: StatusStyle;
  color: THREE.Color;
  phase: number;
  depth: number;
};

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

// A standard material whose instance colour also drives a rim glow, so status colour reads on both the lit
// and the dark side of a sphere and strong colours reach the bloom threshold.
function nodeMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.05 });
  m.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <emissivemap_fragment>",
      `#include <emissivemap_fragment>
#ifdef USE_COLOR
      float rim = pow(1.0 - abs(dot(normalize(vViewPosition), normal)), 2.2);
      totalEmissiveRadiance += vColor.rgb * (0.18 + 0.6 * rim);
#endif`,
    );
  };
  return m;
}

export type EngineFrame = {
  now: number;
  dt: number;
  camera: THREE.Camera;
  width: number;
  height: number;
};

export class SceneEngine {
  readonly root = new THREE.Group();
  layout: Layout = layoutRunGraph([]);
  readonly visuals = new Map<string, Visual>();
  selectedId: string | null = null;
  hoveredId: string | null = null;
  reduced: boolean;

  private palette: Palette;
  private geometries: Record<NodeShape, THREE.BufferGeometry>;
  private material = nodeMaterial();
  private buckets = new Map<NodeShape, Bucket>();
  private ringGeo = new THREE.TorusGeometry(1, 0.05, 8, 72);
  private ringMat = new THREE.MeshBasicMaterial({ toneMapped: false, transparent: true, opacity: 0.9, depthWrite: false });
  private rings: Bucket;
  private markerGeo = { error: new THREE.SphereGeometry(1, 12, 8), denied: new THREE.TetrahedronGeometry(1.35) };
  private markerMat = new THREE.MeshBasicMaterial({ toneMapped: false });
  private markers: { error: Bucket; denied: Bucket };
  private pulseGeo = new THREE.SphereGeometry(1, 12, 8);
  private pulseMat = new THREE.MeshBasicMaterial({
    toneMapped: false,
    side: THREE.DoubleSide,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  private pulseMesh: THREE.InstancedMesh;
  private flashGeo = new THREE.RingGeometry(1, 1.09, 64);
  private flashMesh: THREE.InstancedMesh;
  private active: ScheduledPulse[] = [];
  private scheduler: PulseScheduler | null = null;
  private linkGeo = new THREE.BufferGeometry();
  private linkMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.6, depthWrite: false });
  private links: THREE.LineSegments;
  private linkCapacity = 0;
  private linkPairs: [string, string][] = [];
  private shells = new THREE.Group();
  private shellMat: THREE.LineBasicMaterial;
  private shellGeo: THREE.BufferGeometry;
  private haloGeo = new THREE.RingGeometry(1.3, 1.42, 72);
  private haloMat: THREE.MeshBasicMaterial;
  private hoverMat: THREE.MeshBasicMaterial;
  private halo: THREE.Mesh;
  private hoverHalo: THREE.Mesh;
  private labelLayer: HTMLElement | null = null;
  // Screen rectangles (relative to the scene) that labels must not cover, such as the legend.
  obstacles: { left: number; top: number; width: number; height: number }[] = [];
  private labels = new Map<string, LabelEl>();

  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private e = new THREE.Euler();
  private s = new THREE.Vector3();
  private v = new THREE.Vector3();
  private w = new THREE.Vector3();
  private c = new THREE.Color();

  constructor(palette: Palette, reduced: boolean) {
    this.palette = palette;
    this.reduced = reduced;
    this.geometries = {
      sphere: new THREE.SphereGeometry(1, 36, 24),
      octahedron: new THREE.OctahedronGeometry(1.25),
      box: new THREE.BoxGeometry(1.45, 1.45, 1.45),
    };
    for (const shape of SHAPES) this.buckets.set(shape, this.makeBucket(this.geometries[shape], this.material, 64, true));
    this.rings = this.makeBucket(this.ringGeo, this.ringMat, 64, false);
    this.markers = {
      error: this.makeBucket(this.markerGeo.error, this.markerMat, 64, false),
      denied: this.makeBucket(this.markerGeo.denied, this.markerMat, 64, false),
    };
    this.pulseMesh = new THREE.InstancedMesh(this.pulseGeo, this.pulseMat, MAX_PULSES);
    this.pulseMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.pulseMesh.setColorAt(0, new THREE.Color());
    this.pulseMesh.count = 0;
    this.pulseMesh.frustumCulled = false;
    this.pulseMesh.raycast = noRaycast;
    this.pulseMesh.renderOrder = 3;
    this.root.add(this.pulseMesh);
    this.flashMesh = new THREE.InstancedMesh(this.flashGeo, this.pulseMat, MAX_PULSES);
    this.flashMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.flashMesh.setColorAt(0, new THREE.Color());
    this.flashMesh.count = 0;
    this.flashMesh.frustumCulled = false;
    this.flashMesh.raycast = noRaycast;
    this.flashMesh.renderOrder = 3;
    this.root.add(this.flashMesh);

    this.links = new THREE.LineSegments(this.linkGeo, this.linkMat);
    this.links.frustumCulled = false;
    this.links.raycast = noRaycast;
    this.root.add(this.links);

    this.shellMat = new THREE.LineBasicMaterial({ color: palette.ui.line, transparent: true, opacity: 0.55, depthWrite: false });
    const circle: THREE.Vector3[] = [];
    for (let i = 0; i < 160; i++) {
      const a = (i / 160) * Math.PI * 2;
      circle.push(new THREE.Vector3(Math.cos(a), 0, Math.sin(a)));
    }
    this.shellGeo = new THREE.BufferGeometry().setFromPoints(circle);
    this.root.add(this.shells);

    this.haloMat = new THREE.MeshBasicMaterial({ color: palette.ui.accent, toneMapped: false, transparent: true, side: THREE.DoubleSide, depthWrite: false });
    this.hoverMat = new THREE.MeshBasicMaterial({ color: palette.ui.fg, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false });
    this.halo = new THREE.Mesh(this.haloGeo, this.haloMat);
    this.hoverHalo = new THREE.Mesh(this.haloGeo, this.hoverMat);
    for (const h of [this.halo, this.hoverHalo]) {
      h.visible = false;
      h.raycast = noRaycast;
      h.renderOrder = 4;
      this.root.add(h);
    }
  }

  private makeBucket(geo: THREE.BufferGeometry, mat: THREE.Material, capacity: number, pickable: boolean): Bucket {
    const mesh = new THREE.InstancedMesh(geo, mat, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, new THREE.Color());
    mesh.count = 0;
    mesh.frustumCulled = false;
    if (!pickable) mesh.raycast = noRaycast;
    this.root.add(mesh);
    return { mesh, ids: [], capacity };
  }

  private ensure(bucket: Bucket, n: number, pickable: boolean): Bucket {
    if (n <= bucket.capacity) return bucket;
    this.root.remove(bucket.mesh);
    bucket.mesh.dispose();
    return this.makeBucket(bucket.mesh.geometry, bucket.mesh.material as THREE.Material, nextCapacity(n), pickable);
  }

  setLabelLayer(el: HTMLElement | null) {
    this.labelLayer = el;
  }

  setGraph(graph: RunGraph, now: number) {
    this.layout = layoutRunGraph(graph.nodes);
    const seen = new Set<string>();
    for (const node of graph.nodes) {
      seen.add(node.id);
      const p = this.layout.positions.get(node.id) ?? [0, 0, 0];
      const style = STATUS_STYLE[node.status];
      const color = new THREE.Color(this.palette.status[node.status]).multiplyScalar(style.brightness);
      const radius = nodeRadius(node.tokens ?? node.contextTokens, node.kind);
      const depth = this.layout.depths.get(node.id) ?? node.depth;
      const existing = this.visuals.get(node.id);
      if (existing) {
        existing.node = node;
        existing.target.set(p[0], p[1], p[2]);
        existing.targetRadius = radius;
        existing.style = style;
        existing.color = color;
        existing.depth = depth;
      } else {
        // During a live run a new node grows out of its parent's current position.
        const parent = node.parentId === null || this.scheduler === null ? undefined : this.visuals.get(node.parentId);
        const start = parent ? parent.pos.clone() : new THREE.Vector3(p[0], p[1], p[2]);
        this.visuals.set(node.id, {
          node,
          pos: start,
          target: new THREE.Vector3(p[0], p[1], p[2]),
          radius: this.scheduler === null ? radius : 0.01,
          targetRadius: radius,
          style,
          color,
          phase: phaseOf(node.id),
          depth,
        });
      }
    }
    for (const id of [...this.visuals.keys()]) {
      if (!seen.has(id)) {
        this.visuals.delete(id);
        const label = this.labels.get(id);
        if (label) {
          label.root.remove();
          this.labels.delete(id);
        }
      }
    }
    if (this.selectedId !== null && !this.visuals.has(this.selectedId)) this.halo.visible = false;

    this.rebuildBuckets();
    this.rebuildLinks();
    this.rebuildShells();

    if (this.scheduler === null) {
      this.scheduler = createPulseScheduler(graph.lastCursor);
    } else {
      const fresh = schedulePulses(this.scheduler, graph.pulses, graph.lastCursor, now);
      for (const p of fresh) if (this.visuals.has(p.nodeId)) this.active.push(p);
      if (this.active.length > MAX_PULSES) this.active.splice(0, this.active.length - MAX_PULSES);
    }
  }

  private rebuildBuckets() {
    const groups = new Map<NodeShape, Visual[]>(SHAPES.map((s) => [s, []]));
    let ringCount = 0;
    let errorCount = 0;
    let deniedCount = 0;
    for (const v of this.visuals.values()) {
      groups.get(v.style.shape)?.push(v);
      if (v.style.ring) ringCount++;
      const mc = markerCounts(v.node);
      errorCount += mc.errors;
      deniedCount += mc.denied;
    }
    for (const shape of SHAPES) {
      const list = groups.get(shape) ?? [];
      const bucket = this.ensure(this.bucketOf(shape), list.length, true);
      this.buckets.set(shape, bucket);
      bucket.ids = list.map((v) => v.node.id);
      list.forEach((v, i) => bucket.mesh.setColorAt(i, v.color));
      bucket.mesh.count = list.length;
      if (bucket.mesh.instanceColor) bucket.mesh.instanceColor.needsUpdate = true;
    }
    this.rings = this.ensure(this.rings, ringCount, false);
    this.markers.error = this.ensure(this.markers.error, errorCount, false);
    this.markers.denied = this.ensure(this.markers.denied, deniedCount, false);
    this.rings.ids = [];
    this.markers.error.ids = [];
    this.markers.denied.ids = [];
    const errorColor = new THREE.Color(this.palette.status.failed).multiplyScalar(1.3);
    const deniedColor = new THREE.Color(this.palette.status.waiting).multiplyScalar(1.3);
    for (const v of this.visuals.values()) {
      if (v.style.ring) {
        this.rings.mesh.setColorAt(this.rings.ids.length, this.c.copy(v.color).multiplyScalar(1.1));
        this.rings.ids.push(v.node.id);
      }
      const mc = markerCounts(v.node);
      for (let i = 0; i < mc.errors; i++) {
        this.markers.error.mesh.setColorAt(this.markers.error.ids.length, errorColor);
        this.markers.error.ids.push(v.node.id);
      }
      for (let i = 0; i < mc.denied; i++) {
        this.markers.denied.mesh.setColorAt(this.markers.denied.ids.length, deniedColor);
        this.markers.denied.ids.push(v.node.id);
      }
    }
    for (const b of [this.rings, this.markers.error, this.markers.denied]) {
      b.mesh.count = b.ids.length;
      if (b.mesh.instanceColor) b.mesh.instanceColor.needsUpdate = true;
    }
  }

  private bucketOf(shape: NodeShape): Bucket {
    const b = this.buckets.get(shape);
    if (!b) throw new Error(`missing bucket ${shape}`);
    return b;
  }

  // Links follow parentId, the same tree the layout uses.
  private rebuildLinks() {
    const pairs: [string, string][] = [];
    for (const v of this.visuals.values()) {
      const pid = v.node.parentId;
      if (pid !== null && this.visuals.has(pid)) pairs.push([pid, v.node.id]);
    }
    this.linkPairs = pairs;
    if (pairs.length > this.linkCapacity) {
      this.linkCapacity = nextCapacity(pairs.length);
      // The renderer frees the buffers of the attributes the geometry holds at this moment.
      this.linkGeo.dispose();
      this.linkGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(this.linkCapacity * 6), 3).setUsage(THREE.DynamicDrawUsage));
      this.linkGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(this.linkCapacity * 6), 3));
    }
    const color = this.linkGeo.getAttribute("color") as THREE.BufferAttribute | undefined;
    if (!color) return;
    const base = new THREE.Color(this.palette.ui.line).multiplyScalar(1.6);
    pairs.forEach(([, child], i) => {
      const v = this.visuals.get(child);
      if (!v) return;
      this.c.copy(v.color).multiplyScalar(0.75);
      color.setXYZ(i * 2, base.r, base.g, base.b);
      color.setXYZ(i * 2 + 1, this.c.r, this.c.g, this.c.b);
    });
    color.needsUpdate = true;
    this.linkGeo.setDrawRange(0, pairs.length * 2);
  }

  // One faint circle per depth, at the radius of that depth's shell.
  private rebuildShells() {
    const want = this.layout.maxDepth;
    while (this.shells.children.length > want) {
      const last = this.shells.children[this.shells.children.length - 1];
      if (last) this.shells.remove(last);
    }
    while (this.shells.children.length < want) {
      const loop = new THREE.LineLoop(this.shellGeo, this.shellMat);
      loop.raycast = noRaycast;
      const r = this.layout.shells[this.shells.children.length + 1] ?? 1;
      loop.scale.setScalar(r);
      this.shells.add(loop);
    }
  }

  update(frame: EngineFrame) {
    const { now, dt, camera } = frame;
    const k = 1 - Math.exp(-dt * (this.reduced ? EASE_RATE * 2 : EASE_RATE));
    for (const v of this.visuals.values()) {
      v.pos.lerp(v.target, k);
      v.radius += (v.targetRadius - v.radius) * k;
    }

    for (const shape of SHAPES) {
      const bucket = this.bucketOf(shape);
      bucket.ids.forEach((id, i) => {
        const v = this.visuals.get(id);
        if (!v) return;
        let scale = v.radius;
        if (v.style.breathe && !this.reduced) scale *= 1 + 0.07 * Math.sin(now * 0.0039 + v.phase);
        this.e.set(v.phase, v.phase * 1.7, 0);
        this.q.setFromEuler(this.e);
        this.m.compose(v.pos, shape === "sphere" ? this.q.identity() : this.q, this.s.setScalar(scale));
        bucket.mesh.setMatrixAt(i, this.m);
      });
      bucket.mesh.instanceMatrix.needsUpdate = true;
      bucket.mesh.boundingSphere = null;
    }

    this.rings.ids.forEach((id, i) => {
      const v = this.visuals.get(id);
      if (!v) return;
      const spin = this.reduced ? 0 : now * 0.0012;
      this.e.set(1.15 + 0.25 * Math.sin(v.phase), v.phase, spin);
      this.q.setFromEuler(this.e);
      this.m.compose(v.pos, this.q, this.s.setScalar(v.radius * 1.6));
      this.rings.mesh.setMatrixAt(i, this.m);
    });
    this.rings.mesh.instanceMatrix.needsUpdate = true;

    this.shells.children.forEach((loop, i) => {
      const r = this.layout.shells[i + 1] ?? loop.scale.x;
      loop.scale.setScalar(loop.scale.x + (r - loop.scale.x) * k);
    });

    this.updateMarkers(now);
    this.updateLinks();
    this.updatePulses(now, camera);
    this.updateHalo(this.halo, this.selectedId, camera, 1);
    this.updateHalo(this.hoverHalo, this.hoveredId === this.selectedId ? null : this.hoveredId, camera, 0.92);
    this.updateLabels(frame);
  }

  private updateMarkers(now: number) {
    const angle = this.reduced ? 0 : now * 0.0009;
    for (const [bucket, offset, size] of [
      [this.markers.error, 0, 0.11],
      [this.markers.denied, Math.PI, 0.12],
    ] as const) {
      let prev = "";
      let n = 0;
      bucket.ids.forEach((id, i) => {
        n = id === prev ? n + 1 : 0;
        prev = id;
        const v = this.visuals.get(id);
        if (!v) return;
        const r = v.radius * 1.55 + 0.18;
        const a = angle + offset + n * 0.55 + v.phase;
        this.v.set(Math.cos(a) * r, Math.sin(a) * r * 0.35, Math.sin(a) * r).add(v.pos);
        this.m.compose(this.v, this.q.identity(), this.s.setScalar(size + v.radius * 0.08));
        bucket.mesh.setMatrixAt(i, this.m);
      });
      bucket.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  private updateLinks() {
    const pos = this.linkGeo.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!pos) return;
    this.linkPairs.forEach(([a, b], i) => {
      const pa = this.visuals.get(a)?.pos;
      const pb = this.visuals.get(b)?.pos;
      if (!pa || !pb) return;
      pos.setXYZ(i * 2, pa.x, pa.y, pa.z);
      pos.setXYZ(i * 2 + 1, pb.x, pb.y, pb.z);
    });
    pos.needsUpdate = true;
  }

  // Pulses on a link are small lights; an event of a node without a link (the main agent) is a ring that
  // widens around it, facing the camera.
  private updatePulses(now: number, camera: THREE.Camera) {
    let n = 0;
    let f = 0;
    const keep: ScheduledPulse[] = [];
    for (const p of this.active) {
      const v = this.visuals.get(p.nodeId);
      if (!v) continue;
      const parentPos = v.node.parentId === null ? undefined : this.visuals.get(v.node.parentId)?.pos;
      const flash = p.direction === "flash" || !parentPos;
      const life = this.reduced ? STATIC_FLASH_MS : flash ? FLASH_MS : PULSE_MS;
      const t = (now - p.start) / life;
      if (t >= 1) continue;
      keep.push(p);
      if (t < 0) continue;
      const fade = Math.sin(Math.PI * Math.min(1, Math.max(0, t)));
      this.c.set(this.palette.pulse[p.kind]);
      if (flash) {
        if (f >= MAX_PULSES) continue;
        const scale = v.radius * (this.reduced ? 1.3 : 1.1 + 0.7 * t);
        this.m.compose(v.pos, camera.quaternion as THREE.Quaternion, this.s.setScalar(scale));
        this.flashMesh.setMatrixAt(f, this.m);
        this.flashMesh.setColorAt(f, this.c.multiplyScalar(1.4 * fade));
        f++;
        continue;
      }
      if (!parentPos || n >= MAX_PULSES) continue;
      if (this.reduced) {
        this.v.copy(v.pos).lerp(parentPos, 0.5);
      } else {
        const e = t * t * (3 - 2 * t);
        const [from, to] = p.direction === "out" ? [parentPos, v.pos] : [v.pos, parentPos];
        this.v.copy(from).lerp(to, e);
      }
      this.m.compose(this.v, this.q.identity(), this.s.setScalar(0.2));
      this.pulseMesh.setMatrixAt(n, this.m);
      this.pulseMesh.setColorAt(n, this.c.multiplyScalar(2.2 * fade));
      n++;
    }
    this.active = keep;
    for (const [mesh, count] of [
      [this.pulseMesh, n],
      [this.flashMesh, f],
    ] as const) {
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  private updateHalo(mesh: THREE.Mesh, id: string | null, camera: THREE.Camera, scale: number) {
    const v = id === null ? undefined : this.visuals.get(id);
    mesh.visible = !!v;
    if (!v) return;
    mesh.position.copy(v.pos);
    mesh.quaternion.copy(camera.quaternion);
    mesh.scale.setScalar(Math.max(v.radius, 0.4) * scale * (v.style.shape === "sphere" ? 1 : 1.25));
  }

  // Screen position of a node centre in CSS pixels, or null when it is behind the camera.
  project(id: string, camera: THREE.Camera, width: number, height: number): [number, number] | null {
    const v = this.visuals.get(id);
    if (!v) return null;
    this.w.copy(v.pos).project(camera);
    if (this.w.z > 1) return null;
    return [((this.w.x + 1) / 2) * width, ((1 - this.w.y) / 2) * height];
  }

  private labelLines(node: GraphNode): string[] {
    const trouble: string[] = [];
    if (node.errorCount > 0) trouble.push(`${node.errorCount} error${node.errorCount === 1 ? "" : "s"}`);
    if (node.deniedCount > 0) trouble.push(`${node.deniedCount} denied`);
    const head = [node.label, node.status, ...trouble].join(" · ");
    const lines = [truncate(head, 40)];
    if (node.status === "working" && node.currentTool) {
      lines.push(truncate(`${node.currentTool.name}  ${node.currentTool.summary}`, 40));
    }
    return lines;
  }

  private updateLabels({ camera, width, height }: EngineFrame) {
    const layer = this.labelLayer;
    if (!layer || width === 0 || height === 0) return;
    const many = this.visuals.size > 40;
    // On a phone only the sessions, the chosen agent and what waits or failed are labelled, in one line each.
    const narrow = width < 600;
    const camPos = camera.position;
    const candidates: LabelCandidate[] = [];
    const near: { v: Visual; d: number }[] = [];
    const ndcScale = height / 2 / Math.tan(((camera as THREE.PerspectiveCamera).fov ?? 50) * (Math.PI / 360));
    const lines = new Map<string, string[]>();

    const consider = (v: Visual, priority: number, d: number) => {
      const p = this.project(v.node.id, camera, width, height);
      if (!p) return;
      const ls = this.labelLines(v.node).slice(0, narrow ? 1 : 2);
      lines.set(v.node.id, ls);
      candidates.push({
        id: v.node.id,
        x: p[0],
        y: p[1],
        r: (v.radius * ndcScale) / Math.max(d, 0.001),
        w: estimateLabelWidth(ls),
        h: labelHeight(ls.length),
        priority,
      });
    };

    for (const v of this.visuals.values()) {
      const d = camPos.distanceTo(v.pos);
      const id = v.node.id;
      let priority = 0;
      if (id === this.selectedId) priority = 1e6;
      else if (id === this.hoveredId) priority = 9e5;
      else if (v.node.kind === "session") priority = 8e5;
      else if (v.node.status === "working") priority = 1e4;
      else if (v.node.status === "failed") priority = 5e3;
      if (narrow) {
        if (priority > 1e4 || v.node.status === "waiting" || v.node.status === "failed") consider(v, priority + 1000 / d, d);
        continue;
      }
      if (!many || priority > 0) consider(v, priority + 1000 / d, d);
      else near.push({ v, d });
    }
    if (many) {
      near.sort((a, b) => a.d - b.d);
      for (const { v, d } of near.slice(0, 10)) consider(v, 1000 / d, d);
    }

    const placed = placeLabels(candidates, { width, height, margin: 8 }, many ? 16 : 40, this.obstacles);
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
      const v = this.visuals.get(p.id);
      const key = `${ls.join("\n")}|${p.id === this.selectedId ? 1 : 0}|${v?.node.status}`;
      if (key !== el.key) {
        el.key = key;
        el.line1.textContent = ls[0] ?? "";
        el.line2.textContent = ls[1] ?? "";
        el.line2.style.display = ls[1] ? "block" : "none";
        el.root.style.width = `${estimateLabelWidth(ls)}px`;
        el.root.style.height = `${labelHeight(ls.length)}px`;
        el.root.dataset.selected = p.id === this.selectedId ? "true" : "false";
        el.root.dataset.status = v?.node.status ?? "";
        el.root.dataset.mark = v?.node.status === "waiting" ? "need" : v?.node.status === "failed" ? "failed" : "";
      }
      el.root.style.transform = `translate3d(${Math.round(p.left)}px, ${Math.round(p.top)}px, 0)`;
      el.root.style.display = "block";
    }
    const prune = this.labels.size > 80;
    for (const [id, el] of this.labels) {
      if (shown.has(id)) continue;
      if (prune) {
        el.root.remove();
        this.labels.delete(id);
      } else {
        el.root.style.display = "none";
      }
    }
  }

  private makeLabel(): LabelEl {
    const root = document.createElement("div");
    root.className = "brt-scene-label";
    const line1 = document.createElement("div");
    line1.className = "brt-scene-label-1";
    const line2 = document.createElement("div");
    line2.className = "brt-scene-label-2";
    root.append(line1, line2);
    return { root, line1, line2, key: "" };
  }

  pick(raycaster: THREE.Raycaster): string | null {
    let best: { d: number; id: string } | null = null;
    for (const shape of SHAPES) {
      const bucket = this.bucketOf(shape);
      if (bucket.mesh.count === 0) continue;
      const hits = raycaster.intersectObject(bucket.mesh, false);
      const hit = hits[0];
      if (hit && hit.instanceId !== undefined && (!best || hit.distance < best.d)) {
        const id = bucket.ids[hit.instanceId];
        if (id !== undefined) best = { d: hit.distance, id };
      }
    }
    return best ? best.id : null;
  }

  // Camera distance from the origin, looking along -back, at which every node fits the view with a margin.
  fitDistance(back: THREE.Vector3, right: THREE.Vector3, up: THREE.Vector3, tanH: number, tanV: number): number {
    let d = 4;
    for (const v of this.visuals.values()) {
      const p = v.target;
      const pad = v.targetRadius * 1.8 + 0.6;
      const depth = p.dot(back);
      d = Math.max(d, (Math.abs(p.dot(right)) + pad) / tanH + depth + pad, (Math.abs(p.dot(up)) + pad) / tanV + depth + pad);
    }
    return d;
  }

  // Radius of the sphere that holds every target position, for the camera fit.
  boundsRadius(): number {
    let r = 0;
    for (const v of this.visuals.values()) r = Math.max(r, v.target.length() + v.targetRadius * 2);
    return Math.max(r, 3);
  }

  dispose() {
    for (const el of this.labels.values()) el.root.remove();
    this.labels.clear();
    for (const b of this.buckets.values()) b.mesh.dispose();
    for (const b of [this.rings, this.markers.error, this.markers.denied]) b.mesh.dispose();
    this.pulseMesh.dispose();
    this.flashMesh.dispose();
    this.flashGeo.dispose();
    for (const g of Object.values(this.geometries)) g.dispose();
    this.shellGeo.dispose();
    this.ringGeo.dispose();
    this.markerGeo.error.dispose();
    this.markerGeo.denied.dispose();
    this.pulseGeo.dispose();
    this.linkGeo.dispose();
    this.haloGeo.dispose();
    for (const m of [this.material, this.ringMat, this.markerMat, this.pulseMat, this.linkMat, this.shellMat, this.haloMat, this.hoverMat]) {
      m.dispose();
    }
    this.root.clear();
  }
}
