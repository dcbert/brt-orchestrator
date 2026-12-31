import { describe, expect, it } from "vitest";
import { clusterOffset, FLEET, layoutFleet, platformRadius, ringCapacity, type LayoutInput, type Vec3 } from "./layout.ts";

const CLUSTER_R = 2.3;

function input(machines: number, perMachine: number, queued = 0): LayoutInput {
  return {
    platforms: Array.from({ length: machines }, (_, m) => ({
      id: `m${String(m).padStart(2, "0")}`,
      clusters: Array.from({ length: perMachine }, (_, r) => `m${m}-r${r}`),
    })),
    queue: Array.from({ length: queued }, (_, q) => `q${q}`),
  };
}

// The same input with one more run on platform i.
function grow(base: LayoutInput, i: number): LayoutInput {
  return { ...base, platforms: base.platforms.map((p, j) => (j === i ? { id: p.id, clusters: [...p.clusters, "new"] } : p)) };
}

const flat = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[2] - b[2]);

describe("layoutFleet", () => {
  for (const machines of [1, 4, 12, 20]) {
    for (const perMachine of [0, 5, 40]) {
      it(`keeps ${machines} machines with ${perMachine} runs each apart`, () => {
        const queued = 30;
        const l = layoutFleet(input(machines, perMachine, queued));
        expect(l.kind).toBe(machines > 12 ? "grid" : "ring");
        const plats = [...l.platforms.values()];
        expect(plats).toHaveLength(machines);
        for (let i = 0; i < plats.length; i++) {
          const a = plats[i];
          if (!a) continue;
          // Platforms do not overlap, and none covers the core in the centre of a ring.
          for (let j = i + 1; j < plats.length; j++) {
            const b = plats[j];
            if (b) expect(flat(a.position, b.position)).toBeGreaterThanOrEqual(a.radius + b.radius);
          }
          if (l.kind === "ring") expect(flat(a.position, [0, 0, 0])).toBeGreaterThan(a.radius + 4);
        }
        // Clusters of a platform stay inside it and keep their distance.
        for (const p of input(machines, perMachine).platforms) {
          const place = l.platforms.get(p.id);
          if (!place) throw new Error("missing platform");
          const pos = p.clusters.map((id) => l.clusters.get(id) as Vec3);
          for (let i = 0; i < pos.length; i++) {
            const a = pos[i] as Vec3;
            expect(flat(a, place.position)).toBeLessThanOrEqual(place.radius - CLUSTER_R + 0.01);
            for (let j = i + 1; j < pos.length; j++) expect(flat(a, pos[j] as Vec3)).toBeGreaterThanOrEqual(2 * CLUSTER_R - 0.01);
          }
        }
        // The queue is outside every platform and its cubes do not touch.
        const q = Array.from({ length: queued }, (_, i) => l.clusters.get(`q${i}`) as Vec3);
        for (let i = 0; i < q.length; i++) {
          const a = q[i] as Vec3;
          for (const p of plats) expect(flat(a, p.position)).toBeGreaterThan(p.radius + 1);
          for (let j = i + 1; j < q.length; j++) expect(flat(a, q[j] as Vec3)).toBeGreaterThan(1.2);
        }
        expect(Number.isFinite(l.extent)).toBe(true);
      });
    }
  }

  it("is deterministic", () => {
    expect(layoutFleet(input(7, 9, 5))).toEqual(layoutFleet(input(7, 9, 5)));
  });

  it("moves no other cluster when a run is added inside the same ring of a platform", () => {
    const before = input(6, 8, 4);
    const after = grow(input(6, 8, 4), 2);
    const a = layoutFleet(before);
    const b = layoutFleet(after);
    for (const [id, p] of a.clusters) {
      if (id.startsWith("q")) continue;
      expect(b.clusters.get(id)).toEqual(p);
    }
  });

  it("moves other clusters by a bounded step when a platform needs a new ring", () => {
    // 19 clusters fill the centre and two rings; the 20th opens the third ring and grows every platform.
    const n = 8;
    const before = input(n, 19);
    const after = grow(input(n, 19), 0);
    const a = layoutFleet(before);
    const b = layoutFleet(after);
    let worst = 0;
    for (const [id, p] of a.clusters) worst = Math.max(worst, flat(p, b.clusters.get(id) as Vec3));
    expect(worst).toBeGreaterThan(0);
    // The ring widens so that the larger platforms still keep their gap.
    expect(worst).toBeLessThanOrEqual(FLEET.spacing / Math.sin(Math.PI / n) + 0.01);
  });

  it("moves the queue by half a step when a run joins it", () => {
    const a = layoutFleet(input(4, 3, 5));
    const b = layoutFleet(input(4, 3, 6));
    for (let i = 0; i < 5; i++) expect(flat(a.clusters.get(`q${i}`) as Vec3, b.clusters.get(`q${i}`) as Vec3)).toBeLessThan(FLEET.queueSpacing * 0.51);
  });

  it("puts the first queued run on the left as seen from the front", () => {
    const l = layoutFleet(input(4, 3, 5));
    const xs = Array.from({ length: 5 }, (_, i) => (l.clusters.get(`q${i}`) as Vec3)[0]);
    expect([...xs].sort((x, y) => x - y)).toEqual(xs);
  });
});

describe("runs that wait for a person", () => {
  for (const machines of [1, 2, 3, 4, 8, 12, 20]) {
    it(`stand outside their machine and apart from everything else, with ${machines} machines`, () => {
      const base = input(machines, 5, 30);
      const l = layoutFleet({ ...base, platforms: base.platforms.map((p) => ({ ...p, waiting: Array.from({ length: 12 }, (_, i) => `${p.id}-w${i}`) })) });
      const all = [...l.clusters];
      const waiting = all.filter(([id]) => id.includes("-w"));
      expect(waiting).toHaveLength(machines * 12);
      for (const [id, at] of waiting) {
        for (const p of l.platforms.values()) expect(flat(at, p.position)).toBeGreaterThan(p.radius + 1);
        if (l.kind === "ring") expect(flat(at, l.core)).toBeGreaterThan(3);
        expect(flat(at, l.exit)).toBeGreaterThan(3);
        for (const [other, b] of all) if (other !== id) expect(Math.hypot(at[0] - b[0], at[1] - b[1], at[2] - b[2])).toBeGreaterThan(2.4);
      }
      for (const p of l.platforms.values()) expect(flat(l.exit, p.position)).toBeGreaterThan(p.radius + 2);
      for (const [id, at] of all) if (id.startsWith("q")) expect(flat(l.exit, at)).toBeGreaterThan(3);
    });
  }

  it("move no run at work", () => {
    const base = input(4, 5);
    const a = layoutFleet(base);
    const b = layoutFleet({ ...base, platforms: base.platforms.map((p, i) => (i === 0 ? { ...p, waiting: ["w"] } : p)) });
    for (const [id, p] of a.clusters) expect(b.clusters.get(id)).toEqual(p);
  });
});

describe("platform rings", () => {
  it("holds one run in the centre and about 2πk on ring k", () => {
    expect([0, 1, 2, 3].map(ringCapacity)).toEqual([1, 6, 12, 18]);
    expect(clusterOffset(0)).toEqual([0, 0]);
    expect(Math.hypot(...clusterOffset(1))).toBeCloseTo(FLEET.spacing);
    expect(Math.hypot(...clusterOffset(7))).toBeCloseTo(FLEET.spacing * 2);
  });

  it("grows only when a ring is full, from two rings on", () => {
    expect(platformRadius(0)).toBe(platformRadius(19));
    expect(platformRadius(20)).toBeGreaterThan(platformRadius(19));
    expect(platformRadius(37)).toBe(platformRadius(20));
  });
});
