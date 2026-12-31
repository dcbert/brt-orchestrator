import { describe, expect, it } from "vitest";
import { layoutRunGraph, shellRadii, shellRadius } from "./layout.ts";
import { createSampleRun } from "./sample.ts";

type N = { id: string; parentId: string | null; startedCursor: number };

const tree: N[] = [
  { id: "main", parentId: null, startedCursor: 0 },
  { id: "a", parentId: "main", startedCursor: 3 },
  { id: "b", parentId: "main", startedCursor: 5 },
  { id: "a1", parentId: "a", startedCursor: 7 },
  { id: "a2", parentId: "a", startedCursor: 9 },
  { id: "a1x", parentId: "a1", startedCursor: 11 },
];

const len = (p: readonly number[]) => Math.hypot(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0);

describe("layoutRunGraph", () => {
  it("gives the same positions for the same graph, whatever the input order", () => {
    const a = layoutRunGraph(tree);
    const b = layoutRunGraph([...tree].reverse());
    expect([...b.positions.entries()].sort()).toEqual([...a.positions.entries()].sort());
  });

  it("puts the main agent at the centre and each depth on its own shell", () => {
    const { positions, depths, maxDepth, shells } = layoutRunGraph(tree);
    expect(positions.get("main")).toEqual([0, 0, 0]);
    expect(maxDepth).toBe(3);
    // A small tree uses the minimum shells.
    expect(shells).toEqual([0, shellRadius(1), shellRadius(2), shellRadius(3)]);
    for (const n of tree) {
      const p = positions.get(n.id);
      expect(p).toBeDefined();
      expect(len(p ?? [])).toBeCloseTo(shells[depths.get(n.id) ?? -1] ?? -1, 6);
    }
  });

  it("widens crowded shells with the square root of their count, keeping depth order", () => {
    const r = shellRadii([1, 400, 10, 900]);
    expect(r[1]).toBeCloseTo(1.5 * 20, 9);
    expect(r[2]).toBeCloseTo((r[1] ?? 0) + 6, 9);
    expect(r[3]).toBeCloseTo(1.5 * 30, 9);
  });

  it("moves existing nodes only a little when a crowded shell gains a node", () => {
    const big = createSampleRun({ nodes: 200, depth: 2, live: false }).graph().nodes;
    const before = layoutRunGraph(big);
    const after = layoutRunGraph([...big, { id: "late", parentId: "main", startedCursor: 1e9 }]);
    let maxMove = 0;
    for (const [id, p] of before.positions) {
      const q = after.positions.get(id) ?? [0, 0, 0];
      maxMove = Math.max(maxMove, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
      // Direction from the core is unchanged.
      const lp = len(p) || 1;
      const lq = len(q) || 1;
      expect(Math.abs(p[0] / lp - q[0] / lq) + Math.abs(p[1] / lp - q[1] / lq) + Math.abs(p[2] / lp - q[2] / lq)).toBeLessThan(1e-9);
    }
    expect(maxMove).toBeGreaterThan(0);
    expect(maxMove).toBeLessThan(0.2);
  });

  it("does not move any existing node of a small tree when a later sibling or a new subtree arrives", () => {
    const before = layoutRunGraph(tree);
    const after = layoutRunGraph([
      ...tree,
      { id: "c", parentId: "main", startedCursor: 20 },
      { id: "a3", parentId: "a", startedCursor: 21 },
      { id: "c1", parentId: "c", startedCursor: 22 },
    ]);
    for (const [id, p] of before.positions) expect(after.positions.get(id)).toEqual(p);
  });

  it("keeps the nodes of a 30-node sample apart", () => {
    const { nodes } = createSampleRun({ nodes: 30, depth: 3, live: false }).graph();
    const { positions } = layoutRunGraph(nodes);
    const pts = [...positions.values()];
    let min = Infinity;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const a = pts[i] ?? [0, 0, 0];
        const b = pts[j] ?? [0, 0, 0];
        min = Math.min(min, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
      }
    }
    expect(pts).toHaveLength(30);
    // Two of the largest subagent spheres (radius 1.05) still do not touch.
    expect(min).toBeGreaterThan(2.1);
  });

  it("hangs nodes with an unknown parent or a parent cycle near the core instead of dropping them", () => {
    const { positions, depths } = layoutRunGraph([
      { id: "main", parentId: null, startedCursor: 0 },
      { id: "orphan", parentId: "gone", startedCursor: 1 },
      { id: "x", parentId: "y", startedCursor: 2 },
      { id: "y", parentId: "x", startedCursor: 3 },
    ]);
    expect(positions.size).toBe(4);
    expect(depths.get("orphan")).toBe(1);
    expect(depths.get("x")).toBe(1);
  });

  it("handles an empty graph", () => {
    expect(layoutRunGraph([]).positions.size).toBe(0);
  });
});
