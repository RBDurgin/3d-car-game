// The track is the coordinate backbone: a closed Catmull-Rom spline sampled into N
// segments. `samples`, `tangents` and `lefts` are parallel arrays indexed by sample.
// Pure data + math (no scene or renderer), so it can load before anything is drawn.

import * as THREE from 'three';

const clamp = THREE.MathUtils.clamp;

export const ROAD_HALF = 8;          // half-width of the asphalt, metres
export const N = 800;                // track centerline sample count

const controlPoints = [
  [0, 0], [70, -14], [135, 6], [185, 55], [205, 125], [160, 175],
  [95, 160], [55, 105], [0, 120], [-45, 175], [-120, 185], [-175, 130],
  [-185, 55], [-140, 10], [-90, 35], [-45, -5],
].map(([x, z]) => new THREE.Vector3(x * 2.1, 0, z * 2.1));

const curve = new THREE.CatmullRomCurve3(controlPoints, true, 'catmullrom', 0.45);
export const trackLen = curve.getLength();

export const samples = [];   // centerline points
export const tangents = [];  // unit tangents (direction of travel)
export const lefts = [];     // unit left vectors
for (let i = 0; i < N; i++) {
  const u = i / N;
  const p = curve.getPointAt(u);
  const t = curve.getTangentAt(u);
  t.y = 0; t.normalize();
  samples.push(p);
  tangents.push(t);
  lefts.push(new THREE.Vector3(t.z, 0, -t.x));
}

// AI target-speed table: slow into corners, fast on straights.
export const aiSpeedTable = new Float32Array(N);
{
  const ds = trackLen / N;
  for (let i = 0; i < N; i++) {
    const a = tangents[i], b = tangents[(i + 6) % N];
    const angle = Math.acos(clamp(a.dot(b), -1, 1));
    const curvature = angle / (6 * ds);
    // v = sqrt(latGrip / curvature), capped
    aiSpeedTable[i] = clamp(Math.sqrt(11 / Math.max(curvature, 1e-4)), 15, 50);
  }
  // backwards passes so the AI brakes *before* corners (decel ~14 m/s^2)
  for (let pass = 0; pass < 3; pass++) {
    for (let i = N - 1; i >= 0; i--) {
      const next = aiSpeedTable[(i + 1) % N];
      aiSpeedTable[i] = Math.min(aiSpeedTable[i], Math.sqrt(next * next + 2 * 14 * ds));
    }
  }
}


// Find the nearest centerline sample, searching a window around the last hit.
export function nearestIndex(pos, lastIdx) {
  let best = lastIdx, bestD = Infinity;
  for (let k = -25; k <= 35; k++) {
    const i = (lastIdx + k + N) % N;
    const dx = samples[i].x - pos.x, dz = samples[i].z - pos.z;
    const d = dx * dx + dz * dz;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}
