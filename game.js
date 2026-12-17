// Velocity Circuit — a 3D arcade racing game built on Three.js.
// Everything (track, cars, scenery, textures) is generated procedurally at load.

import * as THREE from 'three';
import { buildCar, CAR_STYLES, preloadCarModels } from './car.js';

// Optional glTF body overrides (CAR_STYLES[].model); a no-op when none are declared.
await preloadCarModels();

// ---------------------------------------------------------------- constants
const LAPS = 3;
const ROAD_HALF = 8;          // half-width of the asphalt, metres
const N = 800;                // track centerline sample count
const AI_COUNT = 4;
const PLAYER_MAX_SPEED = 53;  // m/s (~190 km/h)
const NITRO_MAX = 3;          // charges the player can bank
const NITRO_TIME = 2.6;       // seconds of boost per charge
const NITRO_TOP_SPEED = 70;   // m/s while boosting
const HEAT_MAX = 100;         // engine temperature ceiling → overheat
const HEAT_GAIN = 19;         // °/sec while boosting (1 charge ≈ 50, 2 ≈ 99)
const HEAT_COOL = 16;         // °/sec cooling when off-boost
const HEAT_WARN = 75;         // flash the manifold warning above this
const HEAT_DANGER = 90;       // bar turns red above this

const clamp = THREE.MathUtils.clamp;
const lerp = THREE.MathUtils.lerp;

// ---------------------------------------------------------------- renderer
const canvas = document.getElementById('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x8fc1e8);
scene.fog = new THREE.Fog(0x9fc8ea, 260, 1100);

const camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.1, 2500);

// FOV is authored as a *vertical* angle at this reference aspect; vFovForAspect
// re-derives the vertical FOV needed to keep the same *horizontal* view on the
// current screen, so wide phone-landscape screens don't read as zoomed-out.
const REF_ASPECT = 16 / 9;
const DEG = Math.PI / 180;
function vFovForAspect(designVFovDeg, aspect) {
  const hHalf = Math.atan(Math.tan(designVFovDeg * DEG / 2) * REF_ASPECT);
  return clamp(2 * Math.atan(Math.tan(hHalf) / aspect) / DEG, 40, 90);
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ---------------------------------------------------------------- lighting
// hemi + sun are kept as references so the weather system can restyle them per race.
const hemi = new THREE.HemisphereLight(0xcfe5ff, 0x4a6a3a, 0.85);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff1d6, 2.0);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -80;
sun.shadow.camera.right = 80;
sun.shadow.camera.top = 80;
sun.shadow.camera.bottom = -80;
sun.shadow.camera.near = 10;
sun.shadow.camera.far = 400;
sun.shadow.bias = -0.0006;
scene.add(sun, sun.target);

// ---------------------------------------------------------------- weather
// Each race rolls one of these presets; applyWeather() mutates the existing
// scene/lighting objects in place (never recreates them) and toggles rain +
// headlights. Physics (grip) and the frame loop (rain) read the active preset
// through the module-level `weather`. The PMREM reflection env map (built below)
// is intentionally left fixed — see the known-limitations note in the plan.
const WEATHER_PRESETS = {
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
const PRESET_NAMES = ['clear', 'overcast', 'rain', 'night'];
let weather = WEATHER_PRESETS.clear;   // safe default before the first startRace()
let weatherIdx = -1;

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
function applyWeather(name) {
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
  weather = p;
  if (ui.weather) ui.weather.textContent = p.label;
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

// ---------------------------------------------------------------- helpers
function canvasTexture(w, h, draw) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// One-time procedural environment map: a sky→horizon→ground gradient, prefiltered
// through PMREM so glossy car paint has something to reflect. Used for reflections
// only (scene.background stays the flat sky color).
(function buildEnvironment() {
  const envSrc = canvasTexture(256, 128, (ctx, w, h) => {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0.00, '#bfe0ff');   // zenith
    g.addColorStop(0.45, '#eaf4ff');   // bright sky near horizon
    g.addColorStop(0.50, '#f4f1e6');   // horizon haze
    g.addColorStop(0.55, '#6f7d68');   // ground just below horizon
    g.addColorStop(1.00, '#39402f');   // dark ground
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  });
  envSrc.mapping = THREE.EquirectangularReflectionMapping;
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromEquirectangular(envSrc).texture;
  pmrem.dispose();
  envSrc.dispose();
})();

function noise(ctx, w, h, count, alpha) {
  for (let i = 0; i < count; i++) {
    const g = Math.random() * 255 | 0;
    ctx.fillStyle = `rgba(${g},${g},${g},${alpha})`;
    ctx.fillRect(Math.random() * w, Math.random() * h, 2, 2);
  }
}

// ---------------------------------------------------------------- track
const controlPoints = [
  [0, 0], [70, -14], [135, 6], [185, 55], [205, 125], [160, 175],
  [95, 160], [55, 105], [0, 120], [-45, 175], [-120, 185], [-175, 130],
  [-185, 55], [-140, 10], [-90, 35], [-45, -5],
].map(([x, z]) => new THREE.Vector3(x * 2.1, 0, z * 2.1));

const curve = new THREE.CatmullRomCurve3(controlPoints, true, 'catmullrom', 0.45);
const trackLen = curve.getLength();

const samples = [];   // centerline points
const tangents = [];  // unit tangents (direction of travel)
const lefts = [];     // unit left vectors
for (let i = 0; i < N; i++) {
  const u = i / N;
  const p = curve.getPointAt(u);
  const t = curve.getTangentAt(u);
  t.y = 0; t.normalize();
  samples.push(p);
  tangents.push(t);
  lefts.push(new THREE.Vector3(t.z, 0, -t.x));
}

// Road ribbon geometry.
{
  const pos = [], uv = [], idx = [];
  for (let i = 0; i <= N; i++) {
    const j = i % N;
    const L = samples[j].clone().addScaledVector(lefts[j], ROAD_HALF);
    const R = samples[j].clone().addScaledVector(lefts[j], -ROAD_HALF);
    pos.push(L.x, 0.01, L.z, R.x, 0.01, R.z);
    const v = (i / N) * trackLen / 14;   // texture repeats every 14 m
    uv.push(0, v, 1, v);
  }
  for (let i = 0; i < N; i++) {
    const a = i * 2;
    idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();

  const roadTex = canvasTexture(256, 256, (ctx, w, h) => {
    ctx.fillStyle = '#3a3a40'; ctx.fillRect(0, 0, w, h);
    noise(ctx, w, h, 1200, 0.05);
    // red/white rumble strips on both edges
    for (let y = 0; y < h; y += 64) {
      ctx.fillStyle = (y / 64) % 2 ? '#c83232' : '#e8e8e8';
      ctx.fillRect(0, y, 10, 64);
      ctx.fillStyle = (y / 64) % 2 ? '#e8e8e8' : '#c83232';
      ctx.fillRect(w - 10, y, 10, 64);
    }
    // solid white edge lines
    ctx.fillStyle = '#ddd';
    ctx.fillRect(14, 0, 5, h);
    ctx.fillRect(w - 19, 0, 5, h);
    // dashed center line
    ctx.fillStyle = '#d8c84a';
    ctx.fillRect(w / 2 - 3, 0, 6, h / 2);
  });
  const road = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
    map: roadTex, roughness: 0.95, metalness: 0,
  }));
  road.receiveShadow = true;
  scene.add(road);
}

// Start/finish line (the grid sits just past it, so the first crossing = lap 1 done).
{
  const tex = canvasTexture(128, 32, (ctx, w, h) => {
    const s = 16;
    for (let x = 0; x < w; x += s) for (let y = 0; y < h; y += s) {
      ctx.fillStyle = ((x + y) / s) % 2 ? '#111' : '#eee';
      ctx.fillRect(x, y, s, s);
    }
  });
  const line = new THREE.Mesh(
    new THREE.PlaneGeometry(ROAD_HALF * 2, 4),
    new THREE.MeshStandardMaterial({ map: tex, roughness: 0.9 })
  );
  line.rotation.x = -Math.PI / 2;
  line.position.copy(samples[0]).setY(0.03);
  line.rotation.z = -Math.atan2(tangents[0].x, tangents[0].z);
  scene.add(line);
}

// AI target-speed table: slow into corners, fast on straights.
const aiSpeedTable = new Float32Array(N);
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

// ---------------------------------------------------------------- scenery
function buildGround() {
  const grassTex = canvasTexture(128, 128, (ctx, w, h) => {
    ctx.fillStyle = '#4e8a3c'; ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 900; i++) {
      ctx.fillStyle = Math.random() > 0.5 ? 'rgba(60,120,45,.5)' : 'rgba(90,150,60,.5)';
      ctx.fillRect(Math.random() * w, Math.random() * h, 3, 3);
    }
  });
  grassTex.repeat.set(90, 90);
  const ground = new THREE.Mesh(
    new THREE.CircleGeometry(1500, 48),
    new THREE.MeshStandardMaterial({ map: grassTex, roughness: 1 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);
}
buildGround();

// Trees (instanced), kept clear of the road.
function buildTrees() {
  const trunkGeo = new THREE.CylinderGeometry(0.5, 0.7, 5, 6);
  const leafGeo = new THREE.ConeGeometry(4, 11, 7);
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2a, roughness: 1 });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x2d6b2d, roughness: 1 });
  const COUNT = 260;
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, COUNT);
  const leaves = new THREE.InstancedMesh(leafGeo, leafMat, COUNT);
  trunks.castShadow = leaves.castShadow = true;
  const m = new THREE.Matrix4();
  let placed = 0, guard = 0;
  while (placed < COUNT && guard++ < 8000) {
    const x = (Math.random() - 0.5) * 1700;
    const z = (Math.random() - 0.5) * 1700;
    let minD = Infinity;
    for (let i = 0; i < N; i += 5) {
      const dx = samples[i].x - x, dz = samples[i].z - z;
      minD = Math.min(minD, dx * dx + dz * dz);
    }
    if (minD < 26 * 26) continue;
    const s = 0.7 + Math.random() * 0.9;
    m.makeScale(s, s, s).setPosition(x, 2.5 * s, z);
    trunks.setMatrixAt(placed, m);
    m.makeScale(s, s, s).setPosition(x, 9.5 * s, z);
    leaves.setMatrixAt(placed, m);
    placed++;
  }
  trunks.count = leaves.count = placed;
  scene.add(trunks, leaves);
}
buildTrees();

// Distant mountains + a few clouds.
function buildSkyline() {
  const mat = new THREE.MeshStandardMaterial({ color: 0x7e8ba0, roughness: 1, flatShading: true });
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2 + Math.random() * 0.3;
    const r = 1150 + Math.random() * 250;
    const hgt = 120 + Math.random() * 220;
    const mtn = new THREE.Mesh(new THREE.ConeGeometry(90 + Math.random() * 130, hgt, 5), mat);
    mtn.position.set(Math.cos(a) * r, hgt / 2 - 12, Math.sin(a) * r);
    mtn.rotation.y = Math.random() * Math.PI;
    scene.add(mtn);
  }
  const cloudMat = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false, transparent: true, opacity: 0.85 });
  for (let i = 0; i < 12; i++) {
    const cl = new THREE.Group();
    for (let k = 0; k < 3; k++) {
      const puff = new THREE.Mesh(new THREE.SphereGeometry(14 + Math.random() * 14, 10, 8), cloudMat);
      puff.position.set(k * 20 - 20 + Math.random() * 8, Math.random() * 6, Math.random() * 10);
      puff.scale.y = 0.45;
      cl.add(puff);
    }
    cl.position.set((Math.random() - 0.5) * 1800, 170 + Math.random() * 120, (Math.random() - 0.5) * 1800);
    scene.add(cl);
  }
}
buildSkyline();

// Grandstand by the start line.
function buildGrandstand() {
  const side = samples[0].clone().addScaledVector(lefts[0], ROAD_HALF + 16);
  const stand = new THREE.Group();
  for (let row = 0; row < 4; row++) {
    const step = new THREE.Mesh(
      new THREE.BoxGeometry(34, 1.6, 4),
      new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.8 })
    );
    step.position.set(0, 0.8 + row * 1.6, row * 4);
    step.castShadow = step.receiveShadow = true;
    stand.add(step);
    for (let s = 0; s < 16; s++) {  // crowd
      const fan = new THREE.Mesh(
        new THREE.BoxGeometry(0.7, 1.1, 0.7),
        new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(Math.random(), 0.7, 0.55) })
      );
      fan.position.set(-15.5 + s * 2.07, 2.1 + row * 1.6, row * 4);
      stand.add(fan);
    }
  }
  const roof = new THREE.Mesh(
    new THREE.BoxGeometry(36, 0.5, 20),
    new THREE.MeshStandardMaterial({ color: 0xc8453a, roughness: 0.6 })
  );
  roof.position.set(0, 9.5, 6);
  stand.add(roof);
  for (const px of [-16, 16]) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 9, 8),
      new THREE.MeshStandardMaterial({ color: 0x666666 }));
    pole.position.set(px, 4.7, 14);
    stand.add(pole);
  }
  stand.position.copy(side);
  stand.rotation.y = Math.atan2(tangents[0].x, tangents[0].z) + Math.PI / 2;
  scene.add(stand);
}
buildGrandstand();

// Sponsor billboards along the straights. CDA ("Charles' Discount Auto") is
// the main sponsor, so it shows up twice as often as the filler brands.
function buildBillboards() {
  const sponsorTextures = [
    // CDA — classic white design
    canvasTexture(512, 256, (ctx, w, h) => {
      ctx.fillStyle = '#f4f0e6'; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#b3252b';
      ctx.fillRect(0, 0, w, 14);
      ctx.fillRect(0, h - 14, w, 14);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#16306e';
      ctx.font = 'bold 122px sans-serif';
      ctx.fillText('CDA', w / 2, 126);
      ctx.fillStyle = '#b3252b';
      ctx.font = 'bold 34px sans-serif';
      ctx.fillText("CHARLES' DISCOUNT AUTO", w / 2, 176);
      ctx.fillStyle = '#444';
      ctx.font = 'italic 26px sans-serif';
      ctx.fillText('Deals you can race home about', w / 2, 218);
    }),
    // CDA — red variant
    canvasTexture(512, 256, (ctx, w, h) => {
      ctx.fillStyle = '#b3252b'; ctx.fillRect(0, 0, w, h);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 46px sans-serif';
      ctx.fillText("CHARLES' DISCOUNT", w / 2, 86);
      ctx.fillText('AUTO', w / 2, 140);
      ctx.fillStyle = '#ffd84d';
      ctx.font = 'bold 36px sans-serif';
      ctx.fillText('0% DOWN. 100% FUN.', w / 2, 206);
    }),
    // filler: tyre brand
    canvasTexture(512, 256, (ctx, w, h) => {
      ctx.fillStyle = '#1c1c20'; ctx.fillRect(0, 0, w, h);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#f2a516';
      ctx.font = 'bold 72px sans-serif';
      ctx.fillText('APEX TYRES', w / 2, 122);
      ctx.fillStyle = '#ddd';
      ctx.font = '30px sans-serif';
      ctx.fillText('Grip you can trust', w / 2, 186);
    }),
    // filler: soft drink
    canvasTexture(512, 256, (ctx, w, h) => {
      ctx.fillStyle = '#0e5a8a'; ctx.fillRect(0, 0, w, h);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 76px sans-serif';
      ctx.fillText('NITRO COLA', w / 2, 124);
      ctx.fillStyle = '#9fdcff';
      ctx.font = 'italic 30px sans-serif';
      ctx.fillText('Fuel for the fans', w / 2, 188);
    }),
  ];
  const order = [0, 1, 2, 0, 1, 3];   // CDA, CDA, filler, repeat

  const postGeo = new THREE.CylinderGeometry(0.22, 0.22, 5.5, 8);
  const postMat = new THREE.MeshStandardMaterial({ color: 0x555a60, roughness: 0.7 });
  const panelGeo = new THREE.BoxGeometry(11, 4.5, 0.25);
  const backMat = new THREE.MeshStandardMaterial({ color: 0x8a8f96, roughness: 0.8 });

  let made = 0;
  for (let i = 60; i < N - 40; i += 56) {
    // billboards read best on straights — skip spots where the track bends
    if (tangents[i].dot(tangents[(i + 24) % N]) < 0.94) continue;
    const side = made % 2 ? -1 : 1;   // alternate sides of the road
    const board = new THREE.Group();
    for (const px of [-4.6, 4.6]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(px, 2.75, -0.2);
      post.castShadow = true;
      board.add(post);
    }
    const faceMat = new THREE.MeshStandardMaterial({
      map: sponsorTextures[order[made % order.length]], roughness: 0.6,
    });
    const panel = new THREE.Mesh(panelGeo,
      [backMat, backMat, backMat, backMat, faceMat, backMat]);
    panel.position.y = 4.8;
    panel.castShadow = true;
    board.add(panel);
    board.position.copy(samples[i]).addScaledVector(lefts[i], side * (ROAD_HALF + 7));
    // face oncoming traffic, toed in slightly toward the road
    board.rotation.y = Math.atan2(-tangents[i].x, -tangents[i].z) + side * 0.28;
    scene.add(board);
    made++;
  }
}
buildBillboards();

// Heading convention: h = 0 faces +Z, forward = (sin h, 0, cos h).
const headingAt = i => Math.atan2(tangents[i].x, tangents[i].z);

// Grid slots are placed just *past* the start line.
const gridIndex = s => (10 + s * 9) % N;
const gridLateral = s => (s % 2 === 0 ? -2.9 : 2.9);

// Car selection: the player picks one of CAR_STYLES in the showroom (`select`
// state). Built cars are cached per style so cycling ←/→ never re-allocates
// GPU buffers; the last choice persists across visits via localStorage.
let styleIdx = 0;
try {
  styleIdx = clamp(parseInt(localStorage.getItem('vc-carstyle'), 10) || 0, 0, CAR_STYLES.length - 1);
} catch { /* storage blocked: default to the first style */ }

const playerCarCache = new Map();
function playerCarFor(id) {
  if (!playerCarCache.has(id)) playerCarCache.set(id, buildCar(0xd5212e, id));
  return playerCarCache.get(id);
}

const player = {
  name: 'You', color: 0xd5212e, isPlayer: true,
  ...playerCarFor(CAR_STYLES[styleIdx].id),
  stats: CAR_STYLES[styleIdx].stats,
  pos: new THREE.Vector3(), vel: new THREE.Vector3(), heading: 0,
  trackIdx: 0, lateral: 0, crossings: 0, passedHalf: false,
  progress: 0, lap: 1, finished: false, finishTime: 0, champPoints: 0,
  lapStart: 0, lastLap: 0, bestLap: 0, wheelSpin: 0, steerVis: 0,
  nitro: 0, boostT: 0, slickT: 0, slickSpin: 0,
  heat: 0, overheated: false, overheatT: 0, floorDropped: false,
};
scene.add(player.group);

const aiColors = [0x2266dd, 0xeeaa22, 0x33aa55, 0x9944cc];
const aiNames = ['Blaze', 'Vex', 'Nitro', 'Echo'];
const ais = [];
for (let i = 0; i < AI_COUNT; i++) {
  const car = {
    name: aiNames[i], color: aiColors[i], isPlayer: false,
    // spread the styles across the AI grid (cosmetic — AI physics ignores stats)
    ...buildCar(aiColors[i], CAR_STYLES[(i + 1) % CAR_STYLES.length].id),
    u0: 0, traveled: 0, speed: 0, lane: 0, lanePhase: Math.random() * 6.28,
    skill: 0.88 + i * 0.035,            // back of grid = fastest, for drama
    progress: 0, lap: 1, finished: false, finishTime: 0, champPoints: 0, wheelSpin: 0,
  };
  ais.push(car);
  scene.add(car.group);
}
const entrants = [player, ...ais];

function placeOnGrid() {
  // Player starts at the back (slot 4); AI fill slots 0-3.
  const order = [...ais, player];
  order.forEach((car, s) => {
    const slot = order.length - 1 - s;          // slot 0 is furthest ahead
    const i = gridIndex(slot);
    const lat = gridLateral(slot);
    const p = samples[i].clone().addScaledVector(lefts[i], lat);
    car.group.position.copy(p);
    car.group.rotation.set(0, headingAt(i), 0);
    if (car.isPlayer) {
      car.pos.copy(p);
      car.vel.set(0, 0, 0);
      car.heading = headingAt(i);
      car.trackIdx = i;
      car._prevIdx = i;
      car.crossings = 0;
      car.passedHalf = false;
      car.lastLap = 0; car.bestLap = 0;
    } else {
      car.u0 = i / N;
      car.traveled = 0;
      car.speed = 0;
      car.lane = lat;
    }
    car.lap = 1; car.finished = false; car.finishTime = 0; car.progress = 0;
  });
}

// Find the nearest centerline sample, searching a window around the last hit.
function nearestIndex(pos, lastIdx) {
  let best = lastIdx, bestD = Infinity;
  for (let k = -25; k <= 35; k++) {
    const i = (lastIdx + k + N) % N;
    const dx = samples[i].x - pos.x, dz = samples[i].z - pos.z;
    const d = dx * dx + dz * dz;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// ---------------------------------------------------------------- powerups & hazards
// Like everything else, items live in track coordinates: a sample index plus
// a lateral offset. Nitro pickups grant boost charges (Shift to fire), oil
// slicks kill grip, and cone clusters at corner edges are knockable clutter.

const trackSpot = (i, lateral) => samples[i].clone().addScaledVector(lefts[i], lateral);

const pickups = [];   // { mesh, active, respawnT, phase }
{
  const canMat = new THREE.MeshStandardMaterial({
    color: 0x18d2ff, emissive: 0x0aa6e0, emissiveIntensity: 1.6, metalness: 0.3, roughness: 0.3,
  });
  const ringMat = new THREE.MeshBasicMaterial({ color: 0x9ef0ff, transparent: true, opacity: 0.5 });
  for (let k = 0; k < 10; k++) {
    const i = 45 + k * 74 + Math.floor(Math.random() * 24);   // spread out, clear of the grid
    const mesh = new THREE.Group();
    const can = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 1.1, 10), canMat);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.95, 0.07, 8, 24), ringMat);
    ring.rotation.x = Math.PI / 2;
    mesh.add(can, ring);
    mesh.position.copy(trackSpot(i, (Math.random() - 0.5) * 9)).setY(1.1);
    scene.add(mesh);
    pickups.push({ mesh, active: true, respawnT: 0, phase: Math.random() * 6.28 });
  }
}

const slicks = [];    // { pos, r }
{
  const slickTex = canvasTexture(128, 128, (ctx, w, h) => {
    const g = ctx.createRadialGradient(w / 2, h / 2, 6, w / 2, h / 2, w / 2);
    g.addColorStop(0, 'rgba(18,16,26,.95)');
    g.addColorStop(0.7, 'rgba(24,22,36,.8)');
    g.addColorStop(1, 'rgba(24,22,36,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 5; i++) {     // faint petrol sheen
      ctx.strokeStyle = `hsla(${180 + Math.random() * 120},70%,55%,.14)`;
      ctx.lineWidth = 2 + Math.random() * 3;
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, 12 + Math.random() * 38, Math.random() * 6.28, Math.random() * 6.28);
      ctx.stroke();
    }
  });
  const mat = new THREE.MeshBasicMaterial({ map: slickTex, transparent: true, depthWrite: false });
  for (let k = 0; k < 8; k++) {
    const i = 90 + k * 88 + Math.floor(Math.random() * 20);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(7, 5.2), mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.rotation.z = Math.random() * Math.PI;
    mesh.position.copy(trackSpot(i, (Math.random() - 0.5) * 7)).setY(0.04);
    scene.add(mesh);
    slicks.push({ pos: mesh.position, r: 2.9 });
  }
}

const cones = [];     // { mesh, home, vel, rotVel, knocked }
{
  const coneGeo = new THREE.ConeGeometry(0.34, 0.95, 10);
  const coneMat = new THREE.MeshStandardMaterial({
    color: 0xe8641e, roughness: 0.7, emissive: 0x551c05, emissiveIntensity: 0.4,
  });
  for (let i = 130; i < N - 40 && cones.length < 15; i += 53) {
    if (tangents[i].dot(tangents[(i + 20) % N]) > 0.96) continue;   // only near corners
    const side = (cones.length / 3) % 2 ? -1 : 1;
    for (let k = 0; k < 3; k++) {
      const mesh = new THREE.Mesh(coneGeo, coneMat);
      mesh.castShadow = true;
      mesh.position.copy(trackSpot((i + k * 4) % N, side * (ROAD_HALF - 1.4))).setY(0.48);
      scene.add(mesh);
      cones.push({
        mesh, home: mesh.position.clone(),
        vel: new THREE.Vector3(), rotVel: new THREE.Vector3(), knocked: false,
      });
    }
  }
}

// Nitro exhaust flames on the player car (shown only while boosting).
const flames = [];
{
  const mat = new THREE.MeshBasicMaterial({ color: 0x55ccff, transparent: true, opacity: 0.85 });
  for (const sx of [-0.5, 0.5]) {
    const f = new THREE.Mesh(new THREE.ConeGeometry(0.22, 1.5, 8), mat);
    f.rotation.x = -Math.PI / 2;       // apex points backwards
    f.position.set(sx, 0.55, -2.5);
    f.visible = false;
    flames.push(f);
  }
}

// Night headlights. Two real SpotLights are attached to the *player* group only
// (kept off body so they don't roll in corners) — the AI's light/shadow budget
// stays in line with checkPerformance(). Every car's shared lamp materials get an
// emissive boost so all the lamps glow. Heading 0 faces +Z, so beams aim +Z.
const playerBeams = [];
for (const sx of [-0.62, 0.62]) {
  const beam = new THREE.SpotLight(0xfff1d6, 0, 70, 0.5, 0.4, 1.2);
  beam.castShadow = false;
  beam.position.set(sx, 0.7, 2.4);
  beam.target.position.set(sx, 0.0, 24);
  beam.visible = false;
  playerBeams.push(beam);
}

// The flames and beams outlive style swaps: whenever the player car is rebuilt,
// re-hang them on the new body/group (Object3D.add reparents automatically).
function attachPlayerRig() {
  for (const f of flames) player.body.add(f);
  for (const beam of playerBeams) player.group.add(beam, beam.target);
}
attachPlayerRig();

// Swap the player's car for another style (showroom ←/→). The cached build is
// re-wired into the same player object, so all race state carries over untouched.
function setPlayerStyle(idx) {
  styleIdx = ((idx % CAR_STYLES.length) + CAR_STYLES.length) % CAR_STYLES.length;
  const st = CAR_STYLES[styleIdx];
  // an overheat may have left the old floor pan loose in the scene: reclaim it
  if (player.floorDropped) {
    player.body.add(player.floor);
    player.floor.position.copy(player.floor.userData.home);
    player.floor.rotation.set(0, 0, 0);
    player.floorDropped = false;
  }
  scene.remove(player.group);
  Object.assign(player, playerCarFor(st.id));
  player.stats = st.stats;
  scene.add(player.group);
  attachPlayerRig();
  player.group.position.copy(player.pos);
  player.group.rotation.set(0, player.heading, 0);
  // fold the new car's materials into the weather env cache and lamp state
  envMats = null;
  scaleEnv(weather.envInt);
  setHeadlights(weather.night);
  updateSelectUI();
}

function setHeadlights(on) {
  for (const car of entrants) {
    car.lightMat.emissiveIntensity = on ? 2.4 : 1.2;
    car.tailMat.emissiveIntensity = on ? 1.8 : 0.9;
  }
  for (const beam of playerBeams) {
    beam.visible = on;
    beam.intensity = on ? 18 : 0;
  }
}

function resetItems() {
  for (const pk of pickups) { pk.active = true; pk.respawnT = 0; pk.mesh.visible = true; }
  for (const c of cones) {
    c.knocked = false;
    c.vel.set(0, 0, 0);
    c.mesh.position.copy(c.home);
    c.mesh.rotation.set(0, 0, 0);
  }
  player.nitro = 0; player.boostT = 0; player.slickT = 0;
  player.heat = 0; player.overheated = false; player.overheatT = 0;
  if (player.floorDropped) {           // re-attach the floor pan torn off last race
    player.body.add(player.floor);
    player.floor.position.copy(player.floor.userData.home);
    player.floor.rotation.set(0, 0, 0);
    player.floorDropped = false;
  }
  player.body.position.y = 0;
  for (const f of flames) f.visible = false;
}

function knockCone(c, vx, vz) {
  c.knocked = true;
  c.vel.set(vx * 0.5, 4 + Math.random() * 2.5, vz * 0.5);
  c.rotVel.set((Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10);
  blip(190, 60, 0.12, 'square', 0.05);
}

let itemBobT = 0;
function updateItems(dt) {
  itemBobT += dt;
  const p = player;
  const racing = state === 'racing' && !p.finished;

  for (const pk of pickups) {
    if (!pk.active) {
      pk.respawnT -= dt;
      if (pk.respawnT <= 0) { pk.active = true; pk.mesh.visible = true; }
      continue;
    }
    pk.mesh.rotation.y += 2.2 * dt;
    pk.mesh.position.y = 1.1 + Math.sin(itemBobT * 2.4 + pk.phase) * 0.16;
    if (racing && p.nitro < NITRO_MAX) {
      const dx = p.pos.x - pk.mesh.position.x, dz = p.pos.z - pk.mesh.position.z;
      if (dx * dx + dz * dz < 2.4 * 2.4) {
        p.nitro++;
        pk.active = false;
        pk.mesh.visible = false;
        pk.respawnT = 15;
        blip(660, 1450, 0.17, 'square', 0.05);
      }
    }
  }

  for (const s of slicks) {
    if (racing) {
      const dx = p.pos.x - s.pos.x, dz = p.pos.z - s.pos.z;
      if (dx * dx + dz * dz < s.r * s.r) {
        if (p.slickT <= 0) {   // fresh contact: pick a slide direction
          p.slickSpin = (Math.random() < 0.5 ? -1 : 1) * (1.2 + Math.random() * 0.9);
          blip(320, 70, 0.3, 'sawtooth', 0.05);
        }
        p.slickT = 0.55;
      }
    }
    for (const ai of ais) {
      const ax = ai.group.position.x - s.pos.x, az = ai.group.position.z - s.pos.z;
      if (ax * ax + az * az < s.r * s.r) ai.speed *= Math.exp(-1.1 * dt);
    }
  }

  for (const c of cones) {
    if (c.knocked) {
      if (c.vel.lengthSq() > 0.05) {   // tumble until it settles
        c.vel.y -= 22 * dt;
        c.mesh.position.addScaledVector(c.vel, dt);
        c.mesh.rotation.x += c.rotVel.x * dt;
        c.mesh.rotation.y += c.rotVel.y * dt;
        c.mesh.rotation.z += c.rotVel.z * dt;
        if (c.mesh.position.y < 0.3) {
          c.mesh.position.y = 0.3;
          c.vel.y *= -0.4;
          c.vel.x *= 0.6; c.vel.z *= 0.6;
          c.rotVel.multiplyScalar(0.55);
          if (c.vel.lengthSq() < 1.2) c.vel.set(0, 0, 0);
        }
      }
      continue;
    }
    const dx = p.pos.x - c.mesh.position.x, dz = p.pos.z - c.mesh.position.z;
    if (dx * dx + dz * dz < 1.5 * 1.5 && p.vel.lengthSq() > 4) {
      knockCone(c, p.vel.x, p.vel.z);
      p.vel.multiplyScalar(0.96);      // each cone scrubs a little speed
      continue;
    }
    for (const ai of ais) {
      const ax = ai.group.position.x - c.mesh.position.x, az = ai.group.position.z - c.mesh.position.z;
      if (ax * ax + az * az < 1.4 * 1.4 && ai.speed > 2) {
        const ry = ai.group.rotation.y;
        knockCone(c, Math.sin(ry) * ai.speed, Math.cos(ry) * ai.speed);
        ai.speed *= 0.97;
        break;
      }
    }
  }
}

// ---------------------------------------------------------------- input
const keys = {};
addEventListener('keydown', e => {
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
  keys[e.code] = true;
  initAudio();
  if (e.code === 'KeyC') cameraMode = (cameraMode + 1) % 3;
  if (e.code === 'KeyM') muted = !muted;
  if (e.code === 'KeyR' && state === 'racing') resetPlayer();
  if (e.code === 'Enter' && state === 'finished') nextRaceOrSeason();
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') fireNitro();
  if (state === 'select') {
    if (e.code === 'ArrowLeft' || e.code === 'KeyA') setPlayerStyle(styleIdx - 1);
    if (e.code === 'ArrowRight' || e.code === 'KeyD') setPlayerStyle(styleIdx + 1);
    if (e.code === 'Enter') confirmSelect();
  }
});
addEventListener('keyup', e => { keys[e.code] = false; });
// iOS only unlocks audio on the release half of a tap, so retry there too
addEventListener('pointerup', () => initAudio());
addEventListener('blur', () => { for (const k in keys) keys[k] = false; });

function fireNitro() {
  if (state === 'racing' && !player.finished && player.nitro > 0 && player.boostT <= 0) {
    player.nitro--;
    player.boostT = NITRO_TIME;
    blip(140, 750, 0.6, 'sawtooth', 0.09);
  }
}

// Engine cooks itself: cut power, kill the boost, and tear the floor pan off so it
// clatters onto the road. The race ends as a DNF once the car settles (updatePlayer).
const _wp = new THREE.Vector3(), _wq = new THREE.Quaternion();
const floorVel = new THREE.Vector3(), floorSpin = new THREE.Vector3();

function overheat() {
  player.overheated = true;
  player.overheatT = 0;
  player.boostT = 0;
  for (const f of flames) f.visible = false;
  dropFloorboard();
  blip(90, 40, 1.2, 'sawtooth', 0.12);   // low, dying-engine rumble
}

// Detach the floor pan into world space and fling it down-and-back from under the
// car, tumbling, so it drops onto the road behind the stalling car.
function dropFloorboard() {
  const fl = player.floor;
  if (!fl) return;               // older cached car.js without a floor pan: skip the FX
  fl.getWorldPosition(_wp);
  fl.getWorldQuaternion(_wq);
  scene.add(fl);                 // reparent to the scene, unchanged visually
  fl.position.copy(_wp);
  fl.quaternion.copy(_wq);
  _wp.set(Math.sin(player.heading), 0, Math.cos(player.heading));   // car forward
  floorVel.copy(_wp).multiplyScalar(-4).setY(2.0);                  // out the back, popped up
  floorSpin.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 8);
  player.floorDropped = true;
  blip(220, 90, 0.4, 'square', 0.06);   // metallic clatter
}

function updateFloorboard(dt) {
  if (!player.floorDropped) return;
  const fl = player.floor;
  floorVel.y -= 26 * dt;                 // gravity
  fl.position.addScaledVector(floorVel, dt);
  if (fl.position.y <= 0.05) {           // hit the road: bounce, slow, lie flat
    fl.position.y = 0.05;
    if (floorVel.y < 0) floorVel.y *= -0.35;
    floorVel.x *= 0.55; floorVel.z *= 0.55;
    floorSpin.multiplyScalar(0.45);
    fl.rotation.x = lerp(fl.rotation.x, 0, 1 - Math.exp(-6 * dt));
    fl.rotation.z = lerp(fl.rotation.z, 0, 1 - Math.exp(-6 * dt));
  } else {
    fl.rotation.x += floorSpin.x * dt;
    fl.rotation.z += floorSpin.z * dt;
  }
  fl.rotation.y += floorSpin.y * dt;
}

// touch controls: buttons live in index.html (#touchui) and feed the same `keys`
// map as the keyboard, so updatePlayer() needs no changes
const touchUI = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
const portraitMQ = matchMedia('(orientation: portrait)');
if (touchUI) {
  document.body.classList.add('touch');
  document.querySelector('#results .hint').innerHTML = 'Tap anywhere to race again';
  for (const btn of document.querySelectorAll('#touchui [data-key]')) {
    const code = btn.dataset.key;
    const press = e => { e.preventDefault(); initAudio(); keys[code] = true; btn.classList.add('held'); };
    const release = e => { e.preventDefault(); keys[code] = false; btn.classList.remove('held'); };
    btn.addEventListener('pointerdown', press);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('pointerleave', release);
  }
  document.getElementById('tNitro').addEventListener('pointerdown', e => {
    e.preventDefault(); initAudio(); fireNitro();
  });
  addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch' && state === 'finished') nextRaceOrSeason();
  });
  addEventListener('contextmenu', e => e.preventDefault());
}

function resetPlayer() {
  const i = player.trackIdx;
  player.pos.copy(samples[i]);
  player.vel.set(0, 0, 0);
  player.heading = headingAt(i);
}

// ---------------------------------------------------------------- audio
let audioCtx = null, engineOsc = null, engineOsc2 = null, engineGain = null, muted = false;
function initAudio() {
  // iOS can create the context in the 'suspended' state (pointerdown doesn't
  // always count as an audio-unlocking gesture), so retry resume() on every
  // gesture until it's actually running instead of bailing after creation
  if (audioCtx) {
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
    return;
  }
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    engineGain = audioCtx.createGain();
    engineGain.gain.value = 0;
    const filter = audioCtx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 900;
    engineOsc = audioCtx.createOscillator();
    engineOsc.type = 'sawtooth';
    engineOsc2 = audioCtx.createOscillator();
    engineOsc2.type = 'square';
    engineOsc.connect(filter);
    engineOsc2.connect(filter);
    filter.connect(engineGain);
    engineGain.connect(audioCtx.destination);
    engineOsc.start();
    engineOsc2.start();
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  } catch { /* audio unavailable; play silently */ }
}
function updateAudio(speed, throttle) {
  if (!audioCtx || !engineOsc) return;
  const ratio = clamp(speed / PLAYER_MAX_SPEED, 0, 1);
  const rpm = 55 + ratio * 195 + (throttle ? 12 : 0);
  engineOsc.frequency.setTargetAtTime(rpm, audioCtx.currentTime, 0.05);
  engineOsc2.frequency.setTargetAtTime(rpm * 0.5, audioCtx.currentTime, 0.05);
  const vol = muted || state === 'finished' ? 0 : 0.025 + ratio * 0.04 + (throttle ? 0.015 : 0);
  engineGain.gain.setTargetAtTime(vol, audioCtx.currentTime, 0.08);
}
// One-shot effect: a pitch sweep with a fast decay (pickups, nitro, cone hits).
function blip(freq0, freq1, dur, type = 'sawtooth', vol = 0.06) {
  if (!audioCtx || muted) return;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq0, audioCtx.currentTime);
  osc.frequency.exponentialRampToValueAtTime(freq1, audioCtx.currentTime + dur);
  g.gain.setValueAtTime(vol, audioCtx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
  osc.connect(g);
  g.connect(audioCtx.destination);
  osc.start();
  osc.stop(audioCtx.currentTime + dur);
}

// ---------------------------------------------------------------- race state
let state = 'countdown';   // select | countdown | racing | finished
let countdownT = 0;
let raceStart = 0;
let finishOrder = [];

// championship / season: a run of CHAMP_ROUNDS races (one per weather preset),
// scored by finishing position with cumulative standings across rounds.
const CHAMP_ROUNDS = 4;
const CHAMP_POINTS = [10, 6, 4, 2, 1];   // points by finishing position (1st..5th)
let champRound = 1;                        // current round, 1..CHAMP_ROUNDS
let cameraMode = 0;        // 0 chase, 1 hood, 2 overhead
let now = 0;               // race clock, seconds

const ui = {
  lap: document.getElementById('lap'),
  pos: document.getElementById('pos'),
  time: document.getElementById('time'),
  last: document.getElementById('last'),
  best: document.getElementById('best'),
  speed: document.getElementById('speed'),
  nitro: document.getElementById('nitro'),
  count: document.getElementById('count'),
  weather: document.getElementById('weather'),
  round: document.getElementById('round'),
  results: document.getElementById('results'),
  resTitle: document.getElementById('resTitle'),
  resTable: document.getElementById('resTable'),
  champTable: document.getElementById('champTable'),
  resHint: document.getElementById('resHint'),
  wrong: document.getElementById('wrong'),
  heatFill: document.getElementById('heatFill'),
  overheat: document.getElementById('overheat'),
  carselect: document.getElementById('carselect'),
  selName: document.getElementById('selName'),
  selDesc: document.getElementById('selDesc'),
  selStats: document.getElementById('selStats'),
};

// Showroom ◀/▶/START buttons work for both touch and mouse.
for (const [id, fn] of [
  ['selPrev', () => setPlayerStyle(styleIdx - 1)],
  ['selNext', () => setPlayerStyle(styleIdx + 1)],
  ['selGo', () => confirmSelect()],
]) {
  document.getElementById(id).addEventListener('pointerdown', e => {
    e.preventDefault();
    initAudio();
    if (state === 'select') fn();
  });
}

function fmtTime(t) {
  if (!t || t < 0) return '--:--.---';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
}

function startRace() {
  // Cycle weather deterministically so every preset is reachable and tests are stable.
  weatherIdx = (weatherIdx + 1) % PRESET_NAMES.length;
  applyWeather(PRESET_NAMES[weatherIdx]);
  placeOnGrid();
  resetItems();
  finishOrder = [];
  state = 'countdown';
  countdownT = 4.2;        // brief pause, then 3-2-1-GO
  ui.results.style.display = 'none';
  ui.count.textContent = '';
}

// Begin a fresh season: zero everyone's points and restart the weather cycle so
// round 1 always opens on Clear, then drop into the first race.
function startChampionship() {
  champRound = 1;
  weatherIdx = -1;
  for (const c of entrants) c.champPoints = 0;
  startRace();
}

// The single "continue" entry point used by the Enter key and touch tap on the
// results screen: advance to the next round, or back to the showroom for a new season.
function nextRaceOrSeason() {
  if (champRound >= CHAMP_ROUNDS) {
    enterCarSelect();
  } else {
    champRound++;
    startRace();
  }
}

// ---------------------------------------------------------------- car select
// The showroom: cars sit on the grid, the camera orbits the player's slot, and
// ←/→ (or the ◀ ▶ buttons) swap the body via setPlayerStyle. Entered on load
// and again after each completed season.
let selectT = 0;

function enterCarSelect() {
  state = 'select';
  selectT = 0;
  placeOnGrid();
  resetItems();
  finishOrder = [];
  ui.results.style.display = 'none';
  ui.count.textContent = '';
  document.body.classList.add('selecting');
  ui.carselect.style.display = 'block';
  updateSelectUI();
}

function confirmSelect() {
  if (state !== 'select') return;
  try { localStorage.setItem('vc-carstyle', String(styleIdx)); } catch { /* fine */ }
  document.body.classList.remove('selecting');
  ui.carselect.style.display = 'none';
  camPos.copy(camera.position);   // hand the chase-cam lerp a sane starting point
  startChampionship();
}

// Multiplier → 1..5 pips, centred on 3 so baseline 1.0 reads as an average car.
const statPips = v => {
  const n = clamp(Math.round(3 + (v - 1) * 8), 1, 5);
  return '▮'.repeat(n) + '▯'.repeat(5 - n);
};

function updateSelectUI() {
  const st = CAR_STYLES[styleIdx];
  ui.selName.textContent = st.name;
  ui.selDesc.textContent = st.desc;
  ui.selStats.innerHTML =
    `<div><span>SPEED</span>${statPips(st.stats.topSpeed)}</div>` +
    `<div><span>ACCEL</span>${statPips(st.stats.accel)}</div>` +
    `<div><span>GRIP</span>${statPips(st.stats.grip)}</div>`;
}

// Slow orbit around the player's grid slot while selecting.
function updateSelect(dt) {
  selectT += dt;
  const c = player.pos;
  const a = selectT * 0.45;
  camera.position.set(c.x + Math.sin(a) * 7.5, c.y + 2.6, c.z + Math.cos(a) * 7.5);
  // aim above the car so it frames in the lower third, clear of the overlay panel
  camera.lookAt(c.x, c.y + 1.9, c.z);
  camera.fov = vFovForAspect(52, camera.aspect);
  camera.updateProjectionMatrix();
  sun.position.copy(c).add(SUN_OFFSET);   // keep the shadow frustum on the car
  sun.target.position.copy(c);
}

function finishCar(car) {
  car.finished = true;
  car.finishTime = now;
  finishOrder.push(car);
  if (car.isPlayer) showResults();
}

const ordinal = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : Math.min(n % 10, 4) % 4] || 'th');

function showResults() {
  state = 'finished';
  const place = finishOrder.indexOf(player) + 1;
  // Unfinished AI get projected times based on remaining distance.
  const rows = entrants
    .map(c => ({ c, t: c.finished ? c.finishTime : now + (LAPS - c.progress) * trackLen / 40 }))
    .sort((a, b) => a.t - b.t);
  // Award championship points by finishing position, then build the race table.
  rows.forEach((r, i) => { r.c.champPoints += CHAMP_POINTS[i] || 0; });
  ui.resTable.innerHTML = rows.map((r, i) =>
    `<tr style="color:${r.c.isPlayer ? '#ffd34d' : '#fff'}">
       <td>${i + 1}.</td><td>${r.c.name}</td>
       <td>${r.c.finished ? fmtTime(r.t) : 'est. ' + fmtTime(r.t)}</td>
       <td>+${CHAMP_POINTS[i] || 0}</td>
     </tr>`).join('');
  const best = document.createElement('tr');
  best.innerHTML = `<td></td><td>Best lap</td><td colspan="2">${fmtTime(player.bestLap)}</td>`;
  best.style.opacity = '0.8';
  ui.resTable.appendChild(best);

  // Championship standings: cumulative points, ties broken by this race's finish.
  const racePos = new Map(rows.map((r, i) => [r.c, i]));
  const standings = [...entrants].sort((a, b) =>
    (b.champPoints - a.champPoints) || (racePos.get(a) - racePos.get(b)));
  ui.champTable.innerHTML =
    `<tr class="champHead"><td colspan="3">Championship — Round ${champRound}/${CHAMP_ROUNDS}</td></tr>` +
    standings.map((c, i) =>
      `<tr style="color:${c.isPlayer ? '#ffd34d' : '#fff'}">
         <td>${i + 1}.</td><td>${c.name}</td><td>${c.champPoints} pts</td>
       </tr>`).join('');

  if (champRound < CHAMP_ROUNDS) {
    ui.resTitle.textContent = place === 1 ? '🏆 YOU WIN!' : `${ordinal(place).toUpperCase()} PLACE`;
    ui.resHint.innerHTML = `Press <b>Enter</b> for Round ${champRound + 1}`;
  } else {
    const champ = standings[0];
    const playerStanding = standings.indexOf(player) + 1;
    ui.resTitle.textContent = champ.isPlayer
      ? '🏆 CHAMPION!'
      : `${champ.name} WINS — you placed ${ordinal(playerStanding)}`;
    ui.resHint.innerHTML = 'Press <b>Enter</b> for a new championship';
  }
  // Overheating is a DNF: the player isn't in finishOrder, so the table already
  // ranks them by projected progress — just swap in the cause-of-death title.
  if (player.overheated) ui.resTitle.textContent = '🔥 You have overheated!';
  ui.results.style.display = 'block';
}

// ---------------------------------------------------------------- player physics
const _fwd = new THREE.Vector3();
const _lat = new THREE.Vector3();
const _tmp = new THREE.Vector3();

function updatePlayer(dt) {
  const p = player;
  const s = p.stats;   // per-style multipliers (see CAR_STYLES)
  _fwd.set(Math.sin(p.heading), 0, Math.cos(p.heading));

  const accelerate = keys.KeyW || keys.ArrowUp;
  const brake = keys.KeyS || keys.ArrowDown;
  const handbrake = keys.Space;
  const steer = (keys.KeyA || keys.ArrowLeft ? 1 : 0) - (keys.KeyD || keys.ArrowRight ? 1 : 0);

  let fwdSpeed = p.vel.dot(_fwd);
  _lat.copy(p.vel).addScaledVector(_fwd, -fwdSpeed);

  // where are we relative to the track?
  p.trackIdx = nearestIndex(p.pos, p.trackIdx);
  const i = p.trackIdx;
  _tmp.copy(p.pos).sub(samples[i]);
  p.lateral = _tmp.dot(lefts[i]);
  const onTrack = Math.abs(p.lateral) < ROAD_HALF + 0.8;

  // steering: stronger at low speed, eased off near top speed
  const speedFactor = clamp(Math.abs(fwdSpeed) / 11, 0, 1);
  const steerRate = 2.5 / (1 + Math.abs(fwdSpeed) * 0.018);
  p.heading += steer * steerRate * speedFactor * Math.sign(fwdSpeed || 1) * dt;
  // oil makes the car yaw on its own (direction picked on contact)
  if (p.slickT > 0) p.heading += p.slickSpin * clamp(Math.abs(fwdSpeed) / 28, 0, 1) * dt;
  _fwd.set(Math.sin(p.heading), 0, Math.cos(p.heading));

  // drivetrain
  p.boostT = Math.max(0, p.boostT - dt);
  p.slickT = Math.max(0, p.slickT - dt);
  const boosting = p.boostT > 0 && state === 'racing' && !p.finished;
  // engine temperature: climbs while boosting, dissipates otherwise
  if (boosting) p.heat = Math.min(HEAT_MAX, p.heat + HEAT_GAIN * s.heat * dt);
  else if (state !== 'countdown') p.heat = Math.max(0, p.heat - HEAT_COOL * dt);
  if (p.heat >= HEAT_MAX && !p.overheated && state === 'racing' && !p.finished) overheat();
  let accel = 0;
  if (state === 'racing' && !p.finished && !p.overheated) {
    if (accelerate || boosting) {
      const headroom = clamp(1 - Math.max(fwdSpeed, 0) / (PLAYER_MAX_SPEED * s.topSpeed), 0, 1);
      const engine = onTrack ? 17 * s.accel : Math.min(7 * s.offroad, 17 * s.accel);
      accel = engine * headroom + (boosting ? 14 : 0);
    }
    if (brake) accel = fwdSpeed > 0.8 ? -30 : (fwdSpeed > -13 ? -9 : 0);   // brake, then reverse
    if (p.slickT > 0) accel *= 0.35;   // wheels can't bite on oil
  }
  fwdSpeed += accel * dt;
  if (boosting) fwdSpeed = Math.min(fwdSpeed, NITRO_TOP_SPEED * s.topSpeed);

  // resistance: rolling + aero drag, plus heavy grass drag off-track
  fwdSpeed -= fwdSpeed * (0.10 + (onTrack ? 0 : 1.4 / s.offroad)) * dt;
  fwdSpeed -= Math.sign(fwdSpeed) * Math.min(Math.abs(fwdSpeed), 0.9 * dt);

  // lateral grip (low while handbraking → drift; near zero on oil)
  // wet weather lowers grip (looser car); oil keeps its own fixed value.
  const grip = p.slickT > 0 ? 1.0 : (handbrake ? 1.6 : (onTrack ? 7.5 * s.grip : 3.2)) * weather.gripMul;
  _lat.multiplyScalar(Math.exp(-grip * dt));

  p.vel.copy(_fwd).multiplyScalar(fwdSpeed).add(_lat);

  // soft barrier: way off the road, get nudged back toward the centerline
  if (Math.abs(p.lateral) > ROAD_HALF + 14) {
    _tmp.copy(lefts[i]).multiplyScalar(-Math.sign(p.lateral));
    p.vel.addScaledVector(_tmp, 26 * dt);
  }

  p.pos.addScaledVector(p.vel, dt);

  // collisions with AI cars: simple sphere push (AI stay on their racing line)
  for (const ai of ais) {
    _tmp.copy(p.pos).sub(ai.group.position);
    _tmp.y = 0;
    const d = _tmp.length();
    if (d > 0.01 && d < 3.1) {
      _tmp.normalize();
      p.pos.addScaledVector(_tmp, 3.1 - d);
      p.vel.addScaledVector(_tmp, 4);
      p.vel.multiplyScalar(0.97);
    }
  }

  // lap counting via start-line crossings (must pass mid-track first)
  if (i > N * 0.45 && i < N * 0.75) p.passedHalf = true;
  const di = i - p._prevIdx;
  if (p._prevIdx !== undefined && di < -N / 2 && p.passedHalf) {   // wrapped forward past line
    p.passedHalf = false;
    p.crossings++;
    p.lastLap = now - p.lapStart;
    p.bestLap = p.bestLap ? Math.min(p.bestLap, p.lastLap) : p.lastLap;
    p.lapStart = now;
    if (p.crossings >= LAPS && !p.finished) finishCar(p);
    else p.lap = p.crossings + 1;
  }
  p._prevIdx = i;
  p.progress = p.crossings + i / N;

  // wrong-way warning
  const movingBackward = p.vel.dot(tangents[i]) < -4;
  ui.wrong.style.display = movingBackward ? 'block' : 'none';

  // visuals
  p.group.position.copy(p.pos);
  p.group.rotation.y = p.heading;
  p.steerVis = lerp(p.steerVis, steer * 0.45, 1 - Math.exp(-10 * dt));
  for (const piv of p.frontPivots) piv.rotation.y = p.steerVis;
  p.wheelSpin += fwdSpeed * dt / 0.42;
  for (const w of p.wheels) w.children.forEach(c => c.rotation.x = p.wheelSpin);
  const latAccel = steer * speedFactor * Math.abs(fwdSpeed) * 0.012;
  p.body.rotation.z = lerp(p.body.rotation.z, -latAccel, 1 - Math.exp(-6 * dt));
  p.body.rotation.x = lerp(p.body.rotation.x, -accel * 0.0035, 1 - Math.exp(-6 * dt));
  for (const f of flames) {
    f.visible = boosting;
    if (boosting) f.scale.y = 0.7 + Math.random() * 0.7;   // flicker
  }

  // overheat: the floor pan tears off and clatters onto the road while the car
  // stalls and sags onto its frame, then the race settles as a DNF.
  if (p.overheated) {
    p.overheatT += dt;
    p.vel.multiplyScalar(Math.exp(-3.5 * dt));                       // grind to a halt
    updateFloorboard(dt);                                            // detached pan tumbles to the road
    p.body.position.y = lerp(p.body.position.y, -0.12, 1 - Math.exp(-5 * dt));  // sag onto frame
    if (p.overheatT > 1.6 && state === 'racing') showResults();
  }

  updateAudio(Math.abs(fwdSpeed), accelerate && state === 'racing');
  return fwdSpeed;
}

// ---------------------------------------------------------------- AI
const _aiTan = new THREE.Vector3();

function updateAI(ai, dt) {
  const i = Math.floor(((ai.u0 + ai.traveled / trackLen) % 1) * N);

  if (state !== 'countdown') {
    // rubber-banding keeps the pack interesting (finished cars cruise on)
    const gap = player.progress - ai.progress;
    const rubber = ai.finished ? 0.8 : clamp(1 + gap * 0.10, 0.92, 1.12);
    const target = aiSpeedTable[i] * ai.skill * rubber;
    const rate = target > ai.speed ? 11 : 18;
    ai.speed += clamp(target - ai.speed, -rate * dt, rate * dt);
    ai.traveled += ai.speed * dt;
  }

  const P = ai.u0 + ai.traveled / trackLen;
  ai.progress = P;
  if (P >= LAPS && !ai.finished) finishCar(ai);
  ai.lap = Math.min(Math.floor(P) + 1, LAPS);

  // The centerline is already baked into samples/tangents (same arc-length
  // parameterization as getPointAt), so interpolate those instead of re-evaluating
  // the Catmull-Rom curve — it's the same point, minus the per-frame allocations
  // and binary-search cost of getPointAt/getTangentAt.
  const f = (P % 1) * N;
  const a = Math.floor(f) % N, b = (a + 1) % N, frac = f - Math.floor(f);
  _aiTan.copy(tangents[a]).lerp(tangents[b], frac);
  _aiTan.y = 0; _aiTan.normalize();
  // gentle lane weaving so the AI don't ride a single rail
  ai.lane = lerp(ai.lane, Math.sin(P * Math.PI * 2 * 3 + ai.lanePhase) * 2.6, 0.02);

  const sa = samples[a], sb = samples[b];
  // left vector for the lane offset is (tan.z, 0, -tan.x)
  ai.group.position.set(
    sa.x + (sb.x - sa.x) * frac + _aiTan.z * ai.lane,
    0,
    sa.z + (sb.z - sa.z) * frac - _aiTan.x * ai.lane,
  );
  ai.group.rotation.y = Math.atan2(_aiTan.x, _aiTan.z);
  ai.wheelSpin += ai.speed * dt / 0.42;
  for (const w of ai.wheels) w.children.forEach(c => c.rotation.x = ai.wheelSpin);
}

// ---------------------------------------------------------------- camera
const camPos = new THREE.Vector3();
const camLook = new THREE.Vector3();
const SUN_OFFSET = new THREE.Vector3(70, 110, 40);

function updateCamera(dt, fwdSpeed) {
  const p = player;
  _fwd.set(Math.sin(p.heading), 0, Math.cos(p.heading));
  let desired, look;
  if (cameraMode === 0) {          // chase
    desired = _tmp.copy(p.pos).addScaledVector(_fwd, -9); desired.y += 4;
    look = camLook.copy(p.pos).addScaledVector(_fwd, 7); look.y += 1.2;
  } else if (cameraMode === 1) {   // hood
    desired = _tmp.copy(p.pos).addScaledVector(_fwd, 0.6); desired.y += 1.55;
    look = camLook.copy(p.pos).addScaledVector(_fwd, 25); look.y += 1.0;
  } else {                         // overhead
    desired = _tmp.copy(p.pos).addScaledVector(_fwd, -12); desired.y += 60;
    look = camLook.copy(p.pos);
  }
  const k = cameraMode === 1 ? 1 : 1 - Math.exp(-5.5 * dt);
  camPos.lerp(desired, k);
  camera.position.copy(camPos);
  camera.lookAt(look);
  const designFov = 68 + clamp(Math.abs(fwdSpeed) / PLAYER_MAX_SPEED, 0, 1) * 14
                       + (p.boostT > 0 ? 6 : 0);
  camera.fov = lerp(camera.fov, vFovForAspect(designFov, camera.aspect),
    1 - Math.exp(-4 * dt));
  camera.updateProjectionMatrix();

  sun.position.copy(p.pos).add(SUN_OFFSET);
  sun.target.position.copy(p.pos);
}

// ---------------------------------------------------------------- minimap
const mapCanvas = document.getElementById('minimap');
const mapCtx = mapCanvas.getContext('2d');
const mapPts = (() => {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const s of samples) {
    minX = Math.min(minX, s.x); maxX = Math.max(maxX, s.x);
    minZ = Math.min(minZ, s.z); maxZ = Math.max(maxZ, s.z);
  }
  const pad = 14, W = mapCanvas.width;
  const sc = (W - pad * 2) / Math.max(maxX - minX, maxZ - minZ);
  const ox = (W - (maxX - minX) * sc) / 2, oz = (W - (maxZ - minZ) * sc) / 2;
  const toMap = v => [(v.x - minX) * sc + ox, (v.z - minZ) * sc + oz];
  return { toMap, pts: samples.map(toMap) };
})();

// The track outline never changes, so stroke it once to an offscreen canvas and
// blit it each frame; only the car dots are redrawn live. Car colors are static
// too, so resolve their hex strings up front.
const mapBg = document.createElement('canvas');
mapBg.width = mapBg.height = mapCanvas.width;
{
  const ctx = mapBg.getContext('2d');
  ctx.strokeStyle = 'rgba(255,255,255,.75)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  mapPts.pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  ctx.closePath();
  ctx.stroke();
}
const mapColors = new Map(entrants.map(c => [c, '#' + new THREE.Color(c.color).getHexString()]));

function drawMinimap() {
  const ctx = mapCtx, W = mapCanvas.width;
  ctx.clearRect(0, 0, W, W);
  ctx.drawImage(mapBg, 0, 0);
  for (const car of entrants) {
    const [x, y] = mapPts.toMap(car.isPlayer ? car.pos : car.group.position);
    ctx.fillStyle = mapColors.get(car);
    ctx.beginPath();
    ctx.arc(x, y, car.isPlayer ? 5 : 4, 0, 7);
    ctx.fill();
    if (car.isPlayer) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke(); }
  }
}

// ---------------------------------------------------------------- HUD
function updateHUD(fwdSpeed) {
  ui.speed.textContent = Math.round(Math.abs(fwdSpeed) * 3.6);
  ui.lap.textContent = player.finished ? 'FINISHED' : `LAP ${player.lap}/${LAPS}`;
  const ranked = [...entrants].sort((a, b) =>
    (b.finished ? 1e6 - b.finishTime : b.progress) - (a.finished ? 1e6 - a.finishTime : a.progress));
  ui.pos.textContent = `POS ${ranked.indexOf(player) + 1}/${entrants.length}`;
  ui.time.textContent = 'TIME ' + fmtTime(state === 'countdown' ? 0 : now - player.lapStart);
  ui.last.textContent = 'LAST ' + fmtTime(player.lastLap);
  ui.best.textContent = 'BEST ' + fmtTime(player.bestLap);
  ui.nitro.textContent = '◆'.repeat(player.nitro) + '◇'.repeat(NITRO_MAX - player.nitro);
  ui.nitro.style.color = player.boostT > 0 ? '#ffb340' : '#38d6ff';
  ui.round.textContent = `ROUND ${champRound}/${CHAMP_ROUNDS}`;
  const h = player.heat;
  ui.heatFill.style.width = h + '%';
  ui.heatFill.style.background = h > HEAT_DANGER ? '#ff3b30' : (h > 55 ? '#ffb340' : '#38d6ff');
  ui.overheat.style.display =
    (h > HEAT_WARN && !player.overheated && state === 'racing') ? 'block' : 'none';
}

// ---------------------------------------------------------------- adaptive quality
// If the machine can't keep up (weak GPU, software rendering), shed load
// instead of letting the game feel frozen.
let qualityLevel = 0, fpsFrames = 0, fpsTime = 0;
function checkPerformance(rawDt) {
  fpsFrames++;
  fpsTime += rawDt;
  if (fpsTime < 3) return;
  const fps = fpsFrames / fpsTime;
  fpsFrames = 0; fpsTime = 0;
  if (fps >= 28 || qualityLevel >= 2) return;
  qualityLevel++;
  if (qualityLevel === 1) {
    renderer.setPixelRatio(1);
  } else {
    renderer.shadowMap.enabled = false;
    sun.castShadow = false;
    scene.traverse(o => { if (o.material) o.material.needsUpdate = true; });
  }
  console.warn(`velocity-circuit: low FPS (${fps.toFixed(0)}), reduced quality to level ${qualityLevel}`);
}

// ---------------------------------------------------------------- main loop
let prevT = performance.now();

function frame(t) {
  requestAnimationFrame(frame);
  const rawDt = (t - prevT) / 1000;
  const dt = Math.min(rawDt, 0.05);
  prevT = t;
  checkPerformance(rawDt);

  if (state === 'select') {
    updateSelect(dt);
    updateItems(dt);   // keep pickups spinning behind the showroom car
    renderer.render(scene, camera);
    return;
  }

  if (state === 'countdown') {
    // hold the countdown while the rotate-your-phone overlay is up (touch + portrait)
    if (!(touchUI && portraitMQ.matches)) countdownT -= dt;
    const n = Math.ceil(countdownT - 0.7);
    ui.count.textContent = countdownT <= 0.7 ? 'GO!' : (n <= 3 ? String(n) : '');
    if (countdownT <= 0) {
      state = 'racing';
      raceStart = performance.now() / 1000;
      now = 0;
      player.lapStart = 0;
      setTimeout(() => { ui.count.textContent = ''; }, 600);
    }
  } else {
    now = performance.now() / 1000 - raceStart;
  }

  const fwdSpeed = updatePlayer(dt);
  for (const ai of ais) updateAI(ai, dt);
  updateItems(dt);
  updateCamera(dt, fwdSpeed);
  if (weather.rain && qualityLevel < 2) updateRain(dt);
  updateHUD(fwdSpeed);
  drawMinimap();
  renderer.render(scene, camera);
}

enterCarSelect();
requestAnimationFrame(frame);

// Test/debug handle (used by the headless smoke test; harmless in normal play).
window.__vc = {
  player, ais, entrants, samples, keys, N, trackLen,
  pickups, slicks, cones,
  carStyles: CAR_STYLES,
  get state() { return state; },
  get weather() { return weather.label; },
  get champRound() { return champRound; },
  get styleIdx() { return styleIdx; },
  restart: () => startRace(),
  nextRaceOrSeason, startChampionship,
  setPlayerStyle, confirmSelect,
};
