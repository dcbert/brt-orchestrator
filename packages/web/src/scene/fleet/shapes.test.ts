import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { squareness, trackPoint } from "./shapes.ts";

const at = (from: THREE.Vector3, to: THREE.Vector3, t: number) => trackPoint(new THREE.Vector3(), from, to, t);

describe("the shapes of the map", () => {
  it("has a square edge: the sides stay, the corners go out", () => {
    expect(squareness(0)).toBeCloseTo(1);
    expect(squareness(Math.PI / 4)).toBeGreaterThan(1.2);
    expect(squareness(Math.PI / 4)).toBeLessThan(Math.SQRT2);
  });

  it.each([
    ["apart on both axes", new THREE.Vector3(0, 0, 0), new THREE.Vector3(8, 3, -6)],
    ["in line", new THREE.Vector3(2, 1, 1), new THREE.Vector3(2, 1, 9)],
    ["close", new THREE.Vector3(0, 0, 0), new THREE.Vector3(-0.5, 0, 0.4)],
  ])("leads a track from end to end without a jump (%s)", (_, from, to) => {
    expect(at(from, to, 0).distanceTo(from)).toBeCloseTo(0);
    expect(at(from, to, 1).distanceTo(to)).toBeCloseTo(0);
    const total = from.distanceTo(to) * 1.5;
    for (let i = 0; i < 100; i++) expect(at(from, to, i / 100).distanceTo(at(from, to, (i + 1) / 100))).toBeLessThan(total / 50);
  });
});
