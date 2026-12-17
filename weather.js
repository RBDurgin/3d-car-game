// Weather presets and the controller that applies them. apply() mutates the existing
// scene/lighting objects in place (never recreates them) and toggles rain + headlights.
// Physics (grip) and the frame loop (rain) read the active preset via `current`.
// The PMREM reflection env map is intentionally left fixed.

import * as THREE from 'three';

export const WEATHER_PRESETS = {
  clear: {
    bg: 0x8fc1e8, fogColor: 0x9fc8ea, fogNear: 260, fogFar: 1100,
    hemiSky: 0xcfe5ff, hemiGround: 0x4a6a3a, hemiInt: 0.85,
    sunColor: 0xfff1d6, sunInt: 2.0, exposure: 1.0, envInt: 1.0,
    rain: false, gripMul: 1.0, night: false, label: '☀ Clear',
  },
  overcast: {
    bg: 0x9aa6b0, fogColor: 0xaab4bd, fogNear: 220, fogFar: 950,
    hemiSky: 0xc4ccd4, hemiGround: 0x55603f, hemiInt: 0.7,
    sunColor: 0xdfe2e6, sunInt: 1.1, exposure: 0.95, envInt: 0.6,
    rain: false, gripMul: 1.0, night: false, label: '☁ Overcast',
  },
  rain: {
    bg: 0x5c656e, fogColor: 0x6a727b, fogNear: 180, fogFar: 800,
    hemiSky: 0x9aa4ad, hemiGround: 0x434a36, hemiInt: 0.55,
    sunColor: 0xb9bcc0, sunInt: 0.7, exposure: 0.85, envInt: 0.45,
    rain: true, gripMul: 0.72, night: false, label: '🌧 Rain',
  },
  night: {
    bg: 0x0a0d16, fogColor: 0x10131f, fogNear: 150, fogFar: 900,
    hemiSky: 0x2a3550, hemiGround: 0x10131c, hemiInt: 0.18,
    sunColor: 0x9fb0d0, sunInt: 0.35, exposure: 1.05, envInt: 0.12,
    rain: false, gripMul: 1.0, night: true, label: '🌙 Night',
  },
};
export const PRESET_NAMES = ['clear', 'overcast', 'rain', 'night'];

// deps: { scene, hemi, sun, renderer, camera, setHeadlights(on), setLabel(text) }
// Rain geometry is created here, so call this at the point in load order where the
// rain cloud should be built (it consumes Math.random).
export function createWeather({ scene, hemi, sun, renderer, camera, setHeadlights, setLabel }) {
  let current = WEATHER_PRESETS.clear;   // safe default before the first apply()

  // Rain: a fixed-size point cloud kept centered on the camera each frame (only when
  // the active preset is wet). Verts are seeded in a box around the origin; frame()
  // translates the box to the camera and wraps fallen drops back to the top.
  const RAIN_COUNT = 1500;
  const RAIN_BOX_XZ = 40;   // half-extent around the camera, metres
  const RAIN_BOX_Y = 35;    // column height
  const RAIN_FALL = 38;     // m/s
  const rain = (() => {
    const pos = new Float32Array(RAIN_COUNT * 3);
    for (let i = 0; i < RAIN_COUNT; i++) {
      pos[i * 3]     = (Math.random() * 2 - 1) * RAIN_BOX_XZ;
      pos[i * 3 + 1] = Math.random() * RAIN_BOX_Y;
      pos[i * 3 + 2] = (Math.random() * 2 - 1) * RAIN_BOX_XZ;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({
      color: 0xaecbe0, size: 0.5, transparent: true, opacity: 0.5,
      sizeAttenuation: true, depthWrite: false, fog: true,
    });
    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;   // we move it every frame; culling would flicker it
    points.visible = false;
    scene.add(points);
    return points;
  })();

  // scene.environment (the PMREM map below) gives every PBR material image-based
  // ambient light, so just dimming the hemi/sun isn't enough to make night dark —
  // the env contribution has to come down too. r160 has no scene-wide control, so we
  // scale each material's envMapIntensity off a cached base value. Collected lazily on
  // the first applyWeather() call (from startRace), by which point all meshes exist.
  let envMats = null;
  function scaleEnv(factor) {
    if (!envMats) {
      envMats = [];
      scene.traverse(o => {
        const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
        for (const m of mats) {
          if (m.isMeshStandardMaterial && envMats.indexOf(m) === -1) {
            // ??= : the cache is invalidated on car-style swaps, and a rebuild must
            // not mistake an already-scaled intensity for the authored base value
            m.userData._baseEnvInt ??= m.envMapIntensity;
            envMats.push(m);
          }
        }
      });
    }
    for (const m of envMats) m.envMapIntensity = m.userData._baseEnvInt * factor;
  }

  // Applies a named preset by mutating the shared scene objects. References
  // setHeadlights / ui, which are defined further down but only invoked at runtime
  // (first call comes from startRace()), so the forward references resolve fine.
  function apply(name) {
    const p = WEATHER_PRESETS[name];
    scene.background.set(p.bg);
    scene.fog.color.set(p.fogColor);
    scene.fog.near = p.fogNear;
    scene.fog.far = p.fogFar;
    hemi.color.set(p.hemiSky);
    hemi.groundColor.set(p.hemiGround);
    hemi.intensity = p.hemiInt;
    sun.color.set(p.sunColor);
    sun.intensity = p.sunInt;
    renderer.toneMappingExposure = p.exposure;
    scaleEnv(p.envInt);
    rain.visible = p.rain;
    setHeadlights(p.night);
    current = p;
    setLabel(p.label);
  }

  // Per-frame rain: positions are absolute world coords. Each drop falls, and once
  // it drops below the camera or drifts out of the surrounding box it respawns at
  // the top of a fresh column around the camera, so the cloud always follows along.
  function updateRain(dt) {
    const cam = camera.position;
    const arr = rain.geometry.attributes.position.array;
    const top = cam.y + RAIN_BOX_Y;
    const floor = cam.y - 2;
    for (let i = 0; i < RAIN_COUNT; i++) {
      const o = i * 3;
      let x = arr[o], y = arr[o + 1] - dt * RAIN_FALL, z = arr[o + 2];
      if (y < floor || Math.abs(x - cam.x) > RAIN_BOX_XZ || Math.abs(z - cam.z) > RAIN_BOX_XZ) {
        x = cam.x + (Math.random() * 2 - 1) * RAIN_BOX_XZ;
        z = cam.z + (Math.random() * 2 - 1) * RAIN_BOX_XZ;
        y = top - Math.random() * 4;   // stagger respawns so drops don't fall in a sheet
      }
      arr[o] = x; arr[o + 1] = y; arr[o + 2] = z;
    }
    rain.geometry.attributes.position.needsUpdate = true;
  }

  return {
    get current() { return current; },
    apply,
    updateRain,
    // a car swap added new materials: re-collect them and re-apply the current env scale
    refreshEnv() { envMats = null; scaleEnv(current.envInt); },
  };
}
