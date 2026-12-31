import * as THREE from "three";

// Stations are squares with round corners, as the marks of the pages are. At the angle θ a point of the edge lies
// this much further out than on the circle of the same half width.
export function squareness(angle: number): number {
  return 1 / (Math.abs(Math.cos(angle)) ** 6 + Math.abs(Math.sin(angle)) ** 6) ** (1 / 6);
}

// Half width 1, height 1, centred: the place of the cylinder it replaces.
export function stationGeometry(steps = 96): THREE.BufferGeometry {
  const points = Array.from({ length: steps }, (_, i) => {
    const a = (i / steps) * Math.PI * 2;
    const k = squareness(a);
    return new THREE.Vector2(Math.cos(a) * k, Math.sin(a) * k);
  });
  const geometry = new THREE.ExtrudeGeometry(new THREE.Shape(points), { depth: 1, bevelEnabled: false });
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, -0.5, 0);
  return geometry;
}

const CORNER = 1.2;

// A point at the share t of a track: two straight legs along the axes of the floor with one round corner,
// from `from` to `to`. The height changes evenly along it.
export function trackPoint(out: THREE.Vector3, from: THREE.Vector3, to: THREE.Vector3, t: number): THREE.Vector3 {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const a = Math.abs(dx);
  const b = Math.abs(dz);
  const r = Math.min(CORNER, a, b);
  const bend = (Math.PI / 2) * r;
  const length = a - r + bend + (b - r);
  const y = from.y + (to.y - from.y) * t;
  let s = t * length;
  if (s <= a - r) return out.set(from.x + Math.sign(dx) * s, y, from.z);
  s -= a - r;
  if (s < bend) {
    const angle = s / r;
    return out.set(from.x + Math.sign(dx) * (a - r + r * Math.sin(angle)), y, from.z + Math.sign(dz) * r * (1 - Math.cos(angle)));
  }
  return out.set(to.x, y, from.z + Math.sign(dz) * (r + s - bend));
}
