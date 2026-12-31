import { describe, expect, it } from "vitest";
import { autoViewport, GAP_X, GAP_Y, layoutTree, NODE_HEIGHT, NODE_WIDTH, READABLE_ZOOM } from "./layout.ts";

const COL = NODE_WIDTH + GAP_X;
const ROW = NODE_HEIGHT + GAP_Y;

type N = { id: string; parentId: string | null };
const grid = (nodes: N[]) => {
  const { positions } = layoutTree(nodes);
  return Object.fromEntries(nodes.map((n) => [n.id, [(positions.get(n.id)?.x ?? -1) / COL, (positions.get(n.id)?.y ?? -1) / ROW]]));
};

describe("layoutTree", () => {
  it("is empty for no nodes", () => {
    expect(layoutTree([])).toEqual({ positions: new Map(), width: 0, height: 0 });
  });

  it("puts depth in columns, leaves in rows, and a parent on the row of its first child", () => {
    const nodes: N[] = [
      { id: "main", parentId: null },
      { id: "a", parentId: "main" },
      { id: "b", parentId: "main" },
      { id: "a1", parentId: "a" },
      { id: "a2", parentId: "a" },
      { id: "b1", parentId: "b" },
    ];
    expect(grid(nodes)).toEqual({ main: [0, 0], a: [1, 0], a1: [2, 0], a2: [2, 1], b: [1, 2], b1: [2, 2] });
    const layout = layoutTree(nodes);
    expect(layout.width).toBe(2 * COL + NODE_WIDTH);
    expect(layout.height).toBe(3 * ROW - GAP_Y);
  });

  it("lays out a node with a missing parent as another root, and survives a parent cycle", () => {
    expect(grid([{ id: "main", parentId: null }, { id: "x", parentId: "gone" }])).toEqual({ main: [0, 0], x: [0, 1] });
    const cyc = grid([{ id: "main", parentId: null }, { id: "p", parentId: "q" }, { id: "q", parentId: "p" }]);
    expect(Object.keys(cyc)).toHaveLength(3);
  });

  it("is stable when nodes are added live: earlier nodes keep x, never move up, and no two nodes overlap", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let trial = 0; trial < 40; trial++) {
      const nodes: N[] = [{ id: "main", parentId: null }];
      let before = layoutTree(nodes).positions;
      for (let i = 1; i < 60; i++) {
        const parent = nodes[Math.floor(random() * nodes.length)];
        nodes.push({ id: `n${i}`, parentId: parent?.id ?? null });
        const after = layoutTree(nodes).positions;
        for (const [id, p] of before) {
          const q = after.get(id);
          expect(q?.x).toBe(p.x);
          expect(q?.y).toBeGreaterThanOrEqual(p.y);
        }
        const keys = new Set([...after.values()].map((p) => `${p.x},${p.y}`));
        expect(keys.size).toBe(nodes.length);
        before = after;
      }
    }
  });

  it("moves nothing when a leaf gets its first child", () => {
    const nodes: N[] = [
      { id: "main", parentId: null },
      { id: "a", parentId: "main" },
      { id: "b", parentId: "main" },
    ];
    const before = grid(nodes);
    const after = grid([...nodes, { id: "a1", parentId: "a" }]);
    expect(after).toEqual({ ...before, a1: [2, 0] });
  });
});

describe("autoViewport", () => {
  const pane = { width: 1200, height: 700 };
  const chain = (n: number) => layoutTree(Array.from({ length: n }, (_, i) => ({ id: `n${i}`, parentId: i === 0 ? null : "n0" })));

  it("shows a small tree whole and centred, never above zoom 1", () => {
    const v = autoViewport(chain(3), pane, null);
    expect(v.zoom).toBe(1);
    expect(v.x).toBeGreaterThan(0);
  });

  it("keeps a big tree readable: top of the tree, or the focus node in the middle", () => {
    const layout = chain(240);
    const top = autoViewport(layout, pane, null);
    expect(top.zoom).toBeGreaterThanOrEqual(READABLE_ZOOM);
    expect(top.y).toBe(32);
    const p = layout.positions.get("n200");
    if (!p) throw new Error("no position");
    const v = autoViewport(layout, pane, p);
    const screenY = (p.y + NODE_HEIGHT / 2) * v.zoom + v.y;
    expect(screenY).toBeCloseTo(pane.height / 2);
  });
});
