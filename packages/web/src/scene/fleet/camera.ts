import * as THREE from "three";
import { FLEET } from "./layout.ts";
import type { FleetState } from "./model.ts";

export type Focus = { kind: "fleet" } | { kind: "machine"; id: string };

// Angle of the camera above the ground: high enough to see the rings on the platforms as rings.
export const ELEVATION = 0.88;

const fitCam = new THREE.PerspectiveCamera();
const fitPoint = new THREE.Vector3();

// Target and distance at which every given point is inside the frame, with room for the overlays at the
// top. Found by bisection on the distance, with the camera at the usual elevation.
export function fitView(state: FleetState, focus: Focus, cam: THREE.PerspectiveCamera): { target: THREE.Vector3; dist: number } {
  const points: [number, number, number][] = [];
  const machine = focus.kind === "machine" ? state.platforms.find((x) => x.id === focus.id) : undefined;
  if (machine) {
    // Close enough to read the stage rings: frame the runs of the machine, not its whole disc.
    const [x, , z] = machine.position;
    const min = 7;
    points.push([x - min, 0, z - min], [x + min, 0, z + min], [x, 2.5, z - min]);
    for (const c of state.clusters) {
      if (c.machineId !== machine.id || c.queueIndex !== null) continue;
      const [cx, cy, cz] = c.position;
      points.push([cx - 2.4, 0, cz], [cx + 2.4, 0, cz], [cx, cy + 1.6, cz - 2.2], [cx, 0, cz + 3.2]);
    }
  }
  const platforms = machine ? [] : state.platforms;
  for (const pl of platforms) {
    const [x, , z] = pl.position;
    // Room for the runs that wait outside the platform, also while there are none: a run that begins to wait does not
    // move the camera.
    const r = pl.radius + FLEET.waitGap + 1.6;
    points.push([x - r, 0, z], [x + r, 0, z], [x, 0, z - r], [x, 3, z - r], [x, 0, z + r + 1.5]);
  }
  if (!machine) {
    for (const c of state.clusters) if (c.queueIndex !== null) points.push([c.position[0], c.position[1] + 1, c.position[2] + 1.5]);
    points.push([state.core[0], state.core[1] + 4, state.core[2]]);
  }
  if (!machine && state.platforms.length > 0) {
    const [x, , z] = state.exit.position;
    points.push([x - 3, 0, z], [x + 3, 0, z + 2]);
  }
  if (points.length === 0) points.push([0, 0, 0], [8, 0, 8], [-8, 0, -8]);
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, , z] of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const target = new THREE.Vector3((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
  fitCam.fov = cam.fov;
  fitCam.aspect = cam.aspect;
  fitCam.near = 0.1;
  fitCam.far = 5000;
  fitCam.updateProjectionMatrix();
  const back = new THREE.Vector3(0, Math.sin(ELEVATION), Math.cos(ELEVATION));
  const fits = (d: number) => {
    fitCam.position.copy(back).multiplyScalar(d).add(target);
    fitCam.lookAt(target);
    fitCam.updateMatrixWorld();
    for (const [x, y, z] of points) {
      fitPoint.set(x, y, z).project(fitCam);
      if (fitPoint.z > 1 || Math.abs(fitPoint.x) > 0.94 || fitPoint.y > 0.8 || fitPoint.y < -0.94) return false;
    }
    return true;
  };
  const search = () => {
    let lo = 8;
    let hi = 4000;
    for (let i = 0; i < 28; i++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  };
  // Perspective makes the near side larger, so the box centre is not the screen centre: move the target to
  // the middle of what is drawn and fit again.
  let dist = search();
  for (let pass = 0; pass < 3; pass++) {
    fits(dist);
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const [x, y, z] of points) {
      fitPoint.set(x, y, z).project(fitCam);
      x0 = Math.min(x0, fitPoint.x);
      x1 = Math.max(x1, fitPoint.x);
      y0 = Math.min(y0, fitPoint.y);
      y1 = Math.max(y1, fitPoint.y);
    }
    fitPoint.set((x0 + x1) / 2, (y0 + y1) / 2 + 0.07, 0.5).unproject(fitCam);
    const dir = fitPoint.sub(fitCam.position).normalize();
    if (Math.abs(dir.y) < 1e-6) break;
    const k = -fitCam.position.y / dir.y;
    target.set(fitCam.position.x + dir.x * k, 0, fitCam.position.z + dir.z * k);
    dist = search();
  }
  return { target, dist };
}

