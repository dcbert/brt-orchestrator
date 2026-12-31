import { describe, expect, it } from "vitest";
import { createSampleRun } from "./sample.ts";

describe("createSampleRun", () => {
  it("builds a static tree with the requested size and depth limit", () => {
    const g = createSampleRun({ nodes: 30, depth: 2, live: false }).graph();
    expect(g.nodes).toHaveLength(30);
    expect(g.links).toHaveLength(29);
    expect(Math.max(...g.nodes.map((n) => n.depth))).toBeLessThanOrEqual(2);
    expect(new Set(g.nodes.map((n) => n.status)).size).toBeGreaterThan(2);
  });

  it("is deterministic and advances cursors in a live run", () => {
    const a = createSampleRun({ nodes: 12, depth: 3, live: true, seed: 3 });
    const b = createSampleRun({ nodes: 12, depth: 3, live: true, seed: 3 });
    a.step(5000);
    b.step(5000);
    const ga = a.graph();
    expect(ga).toEqual(b.graph());
    a.step(2000);
    const later = a.graph();
    expect(later.lastCursor).toBeGreaterThan(ga.lastCursor);
    const cursors = later.pulses.map((p) => p.cursor);
    expect(cursors).toEqual([...cursors].sort((x, y) => x - y));
  });
});
