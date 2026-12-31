export type Vec3 = readonly [number, number, number];

export type LayoutInput = {
  // In a stable order: platforms by name, clusters of a platform by the order they should keep.
  // `waiting`: runs of the platform that wait for a person; they stand outside it, on the side away from the core.
  platforms: readonly { id: string; clusters: readonly string[]; waiting?: readonly string[] }[];
  queue: readonly string[];
};

export type FleetLayout = {
  platforms: Map<string, { position: Vec3; radius: number }>;
  clusters: Map<string, Vec3>;
  core: Vec3;
  // Where delivered runs leave the scene.
  exit: Vec3;
  kind: "ring" | "grid";
  // Radius of a circle around the origin (in the ground plane) that holds everything.
  extent: number;
};

export const FLEET = {
  // Distance between cluster centres on a platform: a stage ring, a gate arch in front and a gap.
  spacing: 4.6,
  // Free border between the outer clusters and the edge of the platform disc.
  border: 2.6,
  // Room for two rings of clusters (19 runs): most machines never change size.
  minPlatform: 4.6 * 2 + 2.6,
  platformGap: 5,
  coreClear: 7,
  queueGap: 6,
  queueSpacing: 2.1,
  queueRowGap: 2.4,
  queueRow: 16,
  ringMax: 12,
  clusterHeight: 1.7,
  // The runs that wait for a person: distance from the edge of the platform and from each other.
  waitGap: 2.9,
  waitSpacing: 3.6,
  waitArc: 0.55,
} as const;

// Clusters on a platform: one in the middle, then rings that hold about 2πk clusters each.
export function ringCapacity(k: number): number {
  return k === 0 ? 1 : Math.floor(2 * Math.PI * k);
}

export function ringsFor(count: number): number {
  let rings = 0;
  let held = 0;
  while (held < count) held += ringCapacity(rings++);
  return rings;
}

// Grows in steps of one ring of clusters, so most new runs do not change the size of a platform.
export function platformRadius(count: number): number {
  const rings = ringsFor(count);
  return Math.max(FLEET.minPlatform, (Math.max(rings, 1) - 1) * FLEET.spacing + FLEET.border);
}

export function clusterOffset(index: number): [number, number] {
  let k = 0;
  let start = 0;
  while (index >= start + ringCapacity(k)) start += ringCapacity(k++);
  if (k === 0) return [0, 0];
  const cap = ringCapacity(k);
  const a = -Math.PI / 2 + ((index - start + (k % 2 === 0 ? 0.5 : 0)) / cap) * Math.PI * 2;
  const r = k * FLEET.spacing;
  return [Math.cos(a) * r, Math.sin(a) * r];
}

/**
 * Pure and deterministic. Up to 12 machines stand on a ring with an open gap at the front (+z), where the
 * queue waits; the centre is kept for the "needs you" core. More machines use a grid and the core floats
 * above it. Every platform gets the size of the largest one, so the ring only grows when a platform
 * needs a new ring of clusters.
 */
export function layoutFleet(input: LayoutInput): FleetLayout {
  const n = input.platforms.length;
  const maxR = Math.max(FLEET.minPlatform, ...input.platforms.map((p) => platformRadius(p.clusters.length)));
  const platforms = new Map<string, { position: Vec3; radius: number }>();
  const clusters = new Map<string, Vec3>();
  const kind = n > FLEET.ringMax ? "grid" : "ring";
  let core: Vec3 = [0, 3, 0];
  let extent: number;
  let queueFront: number;
  let exit: Vec3;

  if (kind === "ring") {
    const chord = 2 * maxR + FLEET.platformGap;
    const R = n <= 1 ? maxR + FLEET.coreClear : Math.max(maxR + FLEET.coreClear, chord / 2 / Math.sin(Math.PI / n));
    input.platforms.forEach((p, i) => {
      // The gap between the first and the last platform faces the camera.
      const a = -Math.PI / 2 + (i - (n - 1) / 2) * ((Math.PI * 2) / n);
      platforms.set(p.id, { position: [Math.cos(a) * R, 0, Math.sin(a) * R], radius: platformRadius(p.clusters.length) });
    });
    extent = n === 0 ? FLEET.coreClear : R + maxR;
    queueFront = n === 0 ? FLEET.coreClear : R + maxR + FLEET.queueGap;
    // Right of the queue, which never goes further round than 56 degrees.
    exit = [Math.sin(1.15) * queueFront, 0, Math.cos(1.15) * queueFront];
  } else {
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    const cell = 2 * maxR + FLEET.platformGap;
    input.platforms.forEach((p, i) => {
      const c = i % cols;
      const r = Math.floor(i / cols);
      const x = (c - (cols - 1) / 2) * cell;
      const z = (r - (rows - 1) / 2) * cell;
      platforms.set(p.id, { position: [x, 0, z], radius: platformRadius(p.clusters.length) });
    });
    core = [0, Math.max(14, cell * 0.45), 0];
    extent = Math.hypot(((cols - 1) / 2) * cell, ((rows - 1) / 2) * cell) + maxR;
    queueFront = ((rows - 1) / 2) * cell + maxR + FLEET.queueGap;
    exit = [Math.max(((cols - 1) / 2) * cell, (FLEET.queueRow / 2) * FLEET.queueSpacing + 6), 0, queueFront];
  }

  for (const p of input.platforms) {
    const place = platforms.get(p.id);
    if (!place) continue;
    p.clusters.forEach((id, i) => {
      const [dx, dz] = clusterOffset(i);
      clusters.set(id, [place.position[0] + dx, FLEET.clusterHeight, place.position[2] + dz]);
    });
    const waiting = p.waiting ?? [];
    const r = place.radius + FLEET.waitGap;
    // Away from the core, where the arcs of two machines never meet.
    const away = kind === "ring" ? Math.atan2(place.position[2], place.position[0]) : -Math.PI / 2;
    const step = FLEET.waitSpacing / r;
    const perRow = 1 + Math.floor((2 * FLEET.waitArc) / step);
    waiting.forEach((id, i) => {
      // More than one arc holds: the next row stands above the first one, so no run covers another.
      const level = Math.floor(i / perRow);
      const inRow = Math.min(perRow, waiting.length - level * perRow);
      const a = away + ((i % perRow) - (inRow - 1) / 2) * step;
      clusters.set(id, [place.position[0] + Math.cos(a) * r, FLEET.clusterHeight + level * FLEET.waitSpacing, place.position[2] + Math.sin(a) * r]);
    });
  }

  // The queue reads left to right as seen from the front, nearest row first. A row is centred on its own
  // runs, so a run added at the end moves the others of its row by half a step.
  let row = 0;
  let placed = 0;
  while (placed < input.queue.length) {
    const radius = queueFront + row * FLEET.queueRowGap;
    const perRow = Math.min(
      FLEET.queueRow,
      kind === "ring" ? Math.max(1, Math.floor((radius * (Math.PI / 1.6)) / FLEET.queueSpacing)) : FLEET.queueRow,
    );
    const take = Math.min(perRow, input.queue.length - placed);
    for (let j = 0; j < take; j++) {
      const id = input.queue[placed + j];
      if (id === undefined) continue;
      const slot = j - (take - 1) / 2;
      if (kind === "ring") {
        const a = Math.PI / 2 - (slot * FLEET.queueSpacing) / radius;
        clusters.set(id, [Math.cos(a) * radius, 0.8, Math.sin(a) * radius]);
      } else {
        clusters.set(id, [slot * FLEET.queueSpacing, 0.8, radius]);
      }
    }
    placed += take;
    row++;
  }
  if (input.queue.length > 0) extent = Math.max(extent, queueFront + row * FLEET.queueRowGap);

  return { platforms, clusters, core, exit, kind, extent };
}
