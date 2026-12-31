import { describe, expect, it, vi } from "vitest";
import type * as THREE from "three";
import { SceneEngine } from "./engine.ts";
import { resolvePalette } from "./mapping.ts";
import { createSampleRun } from "./sample.ts";

describe("SceneEngine links", () => {
  it("frees the old link buffers when the geometry grows, and not before", () => {
    const engine = new SceneEngine(resolvePalette(() => ""), true);
    const geo = (engine as unknown as { linkGeo: THREE.BufferGeometry }).linkGeo;
    const held: THREE.BufferAttribute[][] = [];
    const dispose = vi.spyOn(geo, "dispose").mockImplementation(() => {
      held.push(Object.values(geo.attributes) as THREE.BufferAttribute[]);
    });

    engine.setGraph(createSampleRun({ nodes: 10, depth: 2, live: false }).graph(), 0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(held[0]).toEqual([]);
    const first = Object.values(geo.attributes);

    engine.setGraph(createSampleRun({ nodes: 12, depth: 2, live: false }).graph(), 0);
    expect(dispose).toHaveBeenCalledTimes(1);

    engine.setGraph(createSampleRun({ nodes: 300, depth: 3, live: false }).graph(), 0);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(held[1]).toEqual(first);
    expect(Object.values(geo.attributes)).not.toContain(first[0]);

    engine.dispose();
  });
});
