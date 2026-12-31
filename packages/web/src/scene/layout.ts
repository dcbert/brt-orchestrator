import { MAIN_NODE_ID, type GraphNode } from "../graph/model.ts";

export type Vec3 = readonly [number, number, number];

type LayoutNode = Pick<GraphNode, "id" | "parentId" | "startedCursor">;

export const SHELL = { base: 9, step: 6, arc: 2.8, maxSpread: 1.3, band: 0.62 } as const;

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
// The R2 sequence (plastic number). Height and angle must use unrelated steps: one constant for both
// puts the nodes on a single spiral strand.
const PLASTIC = 1.324717957244746;
const R2_A = 1 / PLASTIC;
const R2_B = 1 / (PLASTIC * PLASTIC);

// The smallest shell radius of a depth; crowded shells grow past it (see shellRadii).
export function shellRadius(depth: number): number {
  return depth <= 0 ? 0 : SHELL.base + (depth - 1) * SHELL.step;
}

function hash01(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

function normalize(x: number, y: number, z: number): [number, number, number] {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

function cross(a: Vec3, b: Vec3): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

// Depth-1 direction from the sibling index alone: a low-discrepancy sequence that fills a band around the
// equator, so the first k directions never change when more siblings arrive.
function firstShellDirection(index: number): Vec3 {
  const y = SHELL.band * (1 - 2 * ((0.5 + index * R2_A) % 1));
  const r = Math.sqrt(1 - y * y);
  const a = 2 * Math.PI * ((0.5 + index * R2_B) % 1);
  return [r * Math.cos(a), y, r * Math.sin(a)];
}

// Children spread on a sunflower pattern around the parent's outward direction. Arc spacing is constant,
// so the angle shrinks on outer shells; tanh keeps a huge family inside a cap instead of wrapping around.
function childDirection(parentDir: Vec3, index: number, depth: number, phase: number): Vec3 {
  const step = SHELL.arc / shellRadius(depth);
  const raw = step * Math.sqrt(index);
  const spread = SHELL.maxSpread * Math.tanh(raw / SHELL.maxSpread);
  const azimuth = index * GOLDEN_ANGLE + phase;
  const ref: Vec3 = Math.abs(parentDir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const e1 = normalize(...cross(ref, parentDir));
  const e2 = cross(parentDir, e1);
  const s = Math.sin(spread);
  const c = Math.cos(spread);
  const ca = Math.cos(azimuth);
  const sa = Math.sin(azimuth);
  return normalize(
    parentDir[0] * c + (e1[0] * ca + e2[0] * sa) * s,
    parentDir[1] * c + (e1[1] * ca + e2[1] * sa) * s,
    parentDir[2] * c + (e1[2] * ca + e2[2] * sa) * s,
  );
}

export type Layout = {
  positions: Map<string, Vec3>;
  // Depth in the drawn tree; equals node.depth for a well-formed graph.
  depths: Map<string, number>;
  maxDepth: number;
  // Radius of the shell of each depth, index 0 is the core.
  shells: number[];
  radius: number;
};

// Shells widen with the square root of their node count so the surface per node stays about constant.
// One more node moves its shell by a fraction of a unit; directions never change.
const DENSITY = 1.5;

export function shellRadii(counts: readonly number[]): number[] {
  const radii = [0];
  for (let d = 1; d < counts.length; d++) {
    const prev = radii[d - 1] ?? 0;
    radii.push(Math.max(shellRadius(d), prev + SHELL.step, DENSITY * Math.sqrt(counts[d] ?? 0)));
  }
  return radii;
}

/**
 * Pure and incremental: a node's direction from the core depends only on its ancestors and its index among
 * its siblings (ordered by startedCursor, then id), and its distance only on its depth and how many nodes
 * share that depth. A later sibling never changes the direction of an existing node.
 */
export function layoutRunGraph(nodes: readonly LayoutNode[]): Layout {
  const positions = new Map<string, Vec3>();
  const depths = new Map<string, number>();
  const empty = { positions, depths, maxDepth: 0, shells: [0], radius: 0 };
  const root = nodes.find((n) => n.id === MAIN_NODE_ID) ?? nodes.find((n) => n.parentId === null) ?? nodes[0];
  if (!root) return empty;

  const ids = new Set(nodes.map((n) => n.id));
  const children = new Map<string, LayoutNode[]>();
  for (const n of nodes) {
    if (n === root) continue;
    // A node whose parent is unknown (or a second root) hangs from the main agent.
    const parent = n.parentId !== null && ids.has(n.parentId) && n.parentId !== n.id ? n.parentId : root.id;
    const list = children.get(parent);
    if (list) list.push(n);
    else children.set(parent, [n]);
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.startedCursor - b.startedCursor || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  depths.set(root.id, 0);
  const dirs = new Map<string, Vec3>();
  const order: string[] = [];
  const queue: [string, number][] = [[root.id, 0]];
  for (let q = 0; q < queue.length; q++) {
    const entry = queue[q];
    if (!entry) break;
    const [pid, pdepth] = entry;
    const depth = pdepth + 1;
    const pdir = dirs.get(pid);
    const phase = hash01(pid) * Math.PI * 2;
    (children.get(pid) ?? []).forEach((child, index) => {
      if (depths.has(child.id)) return;
      dirs.set(child.id, pdir ? childDirection(pdir, index, depth, phase) : firstShellDirection(index));
      depths.set(child.id, depth);
      order.push(child.id);
      queue.push([child.id, depth]);
    });
  }
  // Nodes in a parent cycle are unreachable from the root; keep them visible on the first shell.
  let extra = (children.get(root.id) ?? []).length;
  for (const n of nodes) {
    if (depths.has(n.id)) continue;
    dirs.set(n.id, firstShellDirection(extra++));
    depths.set(n.id, 1);
    order.push(n.id);
  }

  const counts: number[] = [1];
  for (const id of order) {
    const d = depths.get(id) ?? 1;
    counts[d] = (counts[d] ?? 0) + 1;
  }
  const shells = shellRadii(Array.from(counts, (c) => c ?? 0));
  positions.set(root.id, [0, 0, 0]);
  for (const id of order) {
    const dir = dirs.get(id) ?? [1, 0, 0];
    const r = shells[depths.get(id) ?? 1] ?? 0;
    positions.set(id, [dir[0] * r, dir[1] * r, dir[2] * r]);
  }
  const maxDepth = shells.length - 1;
  return { positions, depths, maxDepth, shells, radius: shells[maxDepth] ?? 0 };
}
