// ---------------------------------------------------------------- cars
// Procedural car builder, factored out of game.js so it can also be rendered in
// isolation by the dev preview harness (tools/preview.html). buildCar() returns
// { group, body, wheels, frontPivots, lightMat, tailMat, floor }; the game animates body
// roll/pitch, wheel spin (tyre radius 0.42) and front-wheel steering against that
// contract, and boosts lightMat/tailMat emissive for night headlights.
//
// CAR_STYLES defines the 5 selectable body styles. Every style keeps the same
// wheel contract (radius 0.42 at x ±0.95, z ±1.45) and roughly the same footprint
// (~2.1 × 4.4 m including flared arches) so grid slots, collision spheres and
// wheel-spin math hold for all of them; only body meshes and player stats differ.
//
// Bodies are smooth lofts (makeLoft): a superellipse cross-section swept along Z
// through a few control stations, interpolated with monotone cubics. Lamps, vents,
// stripes and seams are `patch`es that hug the loft surface. Every static body part
// is merged into one geometry per material and cached per style, so a car costs
// ~10 draw calls and all cars of one style share their GPU buffers.
//
// Optional glTF override: a style may declare `model: { url, scale, offset, rotY,
// paint }`. preloadCarModels() loads those (GLTFLoader is imported lazily), and
// buildCar() then swaps the procedural body meshes for the model. Wheels, lamps
// materials and the floor pan stay procedural, so the contract still holds.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const PI = Math.PI;
const ARCHES = [{ z: 1.45, r: 0.5, y: 0.42 }, { z: -1.45, r: 0.5, y: 0.42 }];

// ---------------------------------------------------------------- shared materials
// Everything except paint and the two lamp materials is shared by every car.
const MATS = {
  trim:    new THREE.MeshStandardMaterial({ color: 0x15171b, metalness: 0.2, roughness: 0.6 }),
  dark:    new THREE.MeshStandardMaterial({ color: 0x060708, metalness: 0, roughness: 1 }),
  glass:   new THREE.MeshPhysicalMaterial({
    color: 0x0a0e15, metalness: 0.1, roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.05, envMapIntensity: 1.6,
  }),
  chrome:  new THREE.MeshStandardMaterial({ color: 0xe6e9ee, metalness: 1, roughness: 0.12 }),
  carbon:  new THREE.MeshPhysicalMaterial({ color: 0x1b1e23, metalness: 0.3, roughness: 0.35, clearcoat: 0.8 }),
  stripe:  new THREE.MeshPhysicalMaterial({ color: 0xf1f1ee, metalness: 0.2, roughness: 0.3, clearcoat: 1 }),
  white:   new THREE.MeshStandardMaterial({ color: 0xe9e9ef, metalness: 0.2, roughness: 0.35 }),
  tire:    new THREE.MeshStandardMaterial({ color: 0x18181b, roughness: 0.9 }),
  disc:    new THREE.MeshStandardMaterial({ color: 0x8b8e94, metalness: 0.8, roughness: 0.45 }),
};
const RIM_MATS = {
  silver:   new THREE.MeshStandardMaterial({ color: 0xc7ccd4, metalness: 0.9, roughness: 0.25, side: THREE.DoubleSide }),
  chrome:   new THREE.MeshStandardMaterial({ color: 0xf0f2f5, metalness: 1, roughness: 0.1, side: THREE.DoubleSide }),
  gunmetal: new THREE.MeshStandardMaterial({ color: 0x3a3e45, metalness: 0.85, roughness: 0.35, side: THREE.DoubleSide }),
  black:    new THREE.MeshStandardMaterial({ color: 0x1c1d20, metalness: 0.5, roughness: 0.45, side: THREE.DoubleSide }),
  gold:     new THREE.MeshStandardMaterial({ color: 0xc9a24a, metalness: 0.9, roughness: 0.3, side: THREE.DoubleSide }),
};
const CALIPER_MATS = {};
const caliperMat = c => (CALIPER_MATS[c] ??= new THREE.MeshStandardMaterial({ color: c, metalness: 0.3, roughness: 0.4 }));

// ---------------------------------------------------------------- math helpers
// Monotone cubic (Fritsch–Carlson) interpolation: smooth, but never overshoots
// between control values, so a loft can't bulge past the stations it was given.
function monotone(xs, ys) {
  const n = xs.length;
  if (n === 1) return () => ys[0];
  const d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  return x => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let i = 0;
    while (x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i]
      + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1];
  };
}

const spow = (v, e) => Math.sign(v) * Math.pow(Math.abs(v), e);

// ---------------------------------------------------------------- loft
// Sweep a superellipse cross-section along Z. Each station is
//   { z, w: half-width, t: top y, b: bottom y, n: squareness (2 round … 8 slab),
//     sh: shoulder lift of the upper outer edge (fender peaks), th: tumblehome
//     (narrows the top), tk: tuck-under (narrows the bottom) }
// `arches` raise the bottom into wheel openings: b = max(b, y + sqrt(r² − dz²)).
// `mat(z, phi, x, y)` names the material per quad (phi: 0 = +x side, π/2 = top),
// so one smooth surface can be split into paint/glass/trim with shared normals.
const LOFT_DEF = { n: 4, sh: 0, th: 0, tk: 0 };
const LOFT_KEYS = ['w', 't', 'b', 'n', 'sh', 'th', 'tk'];

export function makeLoft(stations, { arches = [], minT = 0.05, seg = 36, step = 0.06, mat = () => 'paint',
  capMat = null, bulge = 0.03 } = {}) {
  const st = stations.map(s => ({ ...LOFT_DEF, ...s })).sort((a, b) => a.z - b.z);
  const zs = st.map(s => s.z);
  const f = {};
  for (const k of LOFT_KEYS) f[k] = monotone(zs, st.map(s => s[k]));
  const z0 = zs[0], z1 = zs[zs.length - 1];

  function params(z) {
    const t = f.t(z);
    let b = f.b(z);
    for (const a of arches) {
      const dz = z - a.z;
      if (Math.abs(dz) < a.r) b = Math.max(b, a.y + Math.sqrt(a.r * a.r - dz * dz));
    }
    return { w: f.w(z), t, b: Math.min(b, t - minT), n: f.n(z), sh: f.sh(z), th: f.th(z), tk: f.tk(z) };
  }
  function point(P, phi, out) {
    const e = 2 / P.n;
    const ux = spow(Math.cos(phi), e), uy = spow(Math.sin(phi), e);
    const yc = (P.t + P.b) / 2, hb = (P.t - P.b) / 2;
    let x = P.w * ux;
    x *= uy > 0 ? 1 - P.th * uy : 1 + P.tk * uy;
    let y = yc + hb * uy;
    if (uy > 0) y += P.sh * Math.abs(ux) ** 3 * uy;
    out.x = x; out.y = y;
    return out;
  }
  // Surface coordinates for patches: mode 'phi' uses the raw angle; 'x' maps a
  // ∈ [-1, 1] across the top surface by normalised x (so a stripe stays a fixed
  // width however square the section is); 'y' maps a ∈ [-1, 1] up the +x side.
  function phiOf(P, a, mode) {
    if (mode === 'x') return Math.acos(THREE.MathUtils.clamp(spow(a, P.n / 2), -1, 1));
    if (mode === 'y') return Math.asin(THREE.MathUtils.clamp(spow(a, P.n / 2), -1, 1));
    return a;
  }
  const _p = { x: 0, y: 0 };
  function at(z, a, mode, out) {
    const P = params(z);
    point(P, phiOf(P, a, mode), _p);
    return out.set(_p.x, _p.y, z);
  }

  // ---- geometry
  const nr = Math.max(2, Math.ceil((z1 - z0) / step) + 1);
  const pos = new Float32Array((nr * seg + 2) * 3);
  const rings = [];
  for (let i = 0; i < nr; i++) {
    const z = z0 + (z1 - z0) * i / (nr - 1);
    const P = params(z);
    rings.push(P);
    for (let j = 0; j < seg; j++) {
      point(P, j / seg * 2 * PI, _p);
      pos.set([_p.x, _p.y, z], (i * seg + j) * 3);
    }
  }
  const cBack = nr * seg, cFront = cBack + 1;
  const P0 = rings[0], P1 = rings[nr - 1];
  pos.set([0, (P0.t + P0.b) / 2, z0 - bulge], cBack * 3);
  pos.set([0, (P1.t + P1.b) / 2, z1 + bulge], cFront * 3);

  const groups = new Map();
  const push = (key, ...ids) => { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(...ids); };
  for (let i = 0; i < nr - 1; i++) {
    const zm = z0 + (z1 - z0) * (i + 0.5) / (nr - 1);
    for (let j = 0; j < seg; j++) {
      const a = i * seg + j, b = i * seg + (j + 1) % seg, c = a + seg, d = b + seg;
      const phi = (j + 0.5) / seg * 2 * PI;
      const k = a * 3;
      push(mat(zm, phi, (pos[k] + pos[(c) * 3]) / 2, (pos[k + 1] + pos[c * 3 + 1]) / 2), a, b, c, b, d, c);
    }
  }
  for (let j = 0; j < seg; j++) {
    const jn = (j + 1) % seg;
    push(capMat ?? mat(z0, (j + 0.5) / seg * 2 * PI, 0, P0.b), jn, j, cBack);
    const o = (nr - 1) * seg;
    push(capMat ?? mat(z1, (j + 0.5) / seg * 2 * PI, 0, P1.b), o + j, o + jn, cFront);
  }

  // Normals over the whole surface first, then one indexed geometry per material
  // that shares those attributes, so material borders stay smoothly shaded.
  const full = new THREE.BufferGeometry();
  full.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  full.setIndex([...groups.values()].flat());
  full.computeVertexNormals();
  const parts = new Map();
  for (const [key, ids] of groups) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', full.attributes.position);
    g.setAttribute('normal', full.attributes.normal);
    g.setIndex(ids);
    parts.set(key, g);
  }
  return { parts, params, at, z0, z1 };
}

// A surface-hugging quad patch over a loft region (lamps, vents, stripes, seams):
// z ∈ [z0, z1] × a ∈ [a0, a1] in the given surface mode, lifted `off` metres
// along the surface normal so it sits just proud of the paint.
const _q = new THREE.Vector3(), _qa = new THREE.Vector3(), _qb = new THREE.Vector3(),
  _qz = new THREE.Vector3(), _qn = new THREE.Vector3();
export function patch(L, z0, z1, a0, a1, { mode = 'phi', off = 0.006, nz = 8, na = 8, mirror = false } = {}) {
  const pos = [], nor = [];
  const ea = 0.002 * Math.sign(a1 - a0 || 1), ez = 0.002;
  for (let i = 0; i <= nz; i++) {
    const z = z0 + (z1 - z0) * i / nz;
    for (let j = 0; j <= na; j++) {
      const a = a0 + (a1 - a0) * j / na;
      L.at(z, a, mode, _q);
      L.at(z, a + ea, mode, _qa).sub(L.at(z, a - ea, mode, _qb));
      L.at(z + ez, a, mode, _qz).sub(L.at(z - ez, a, mode, _qb));
      _qn.crossVectors(_qa, _qz).normalize();
      // orient outward: away from the section centre
      const P = L.params(z);
      if (_qn.x * _q.x + _qn.y * (_q.y - (P.t + P.b) / 2) < 0) _qn.negate();
      _q.addScaledVector(_qn, off);
      const sx = mirror ? -1 : 1;
      pos.push(_q.x * sx, _q.y, _q.z);
      nor.push(_qn.x * sx, _qn.y, _qn.z);
    }
  }
  const idx = [];
  const row = na + 1;
  for (let i = 0; i < nz; i++) for (let j = 0; j < na; j++) {
    const a = i * row + j, b = a + 1, c = a + row, d = c + 1;
    idx.push(a, b, c, b, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setIndex(idx);
  // flip winding if the first face points inward
  const p = g.attributes.position;
  _qa.fromBufferAttribute(p, 1).sub(_q.fromBufferAttribute(p, 0));
  _qb.fromBufferAttribute(p, row).sub(_q.fromBufferAttribute(p, 0));
  _qz.crossVectors(_qa, _qb);
  if (_qz.dot(_qn.fromBufferAttribute(g.attributes.normal, 0)) < 0) {
    for (let k = 0; k < idx.length; k += 3) [idx[k + 1], idx[k + 2]] = [idx[k + 2], idx[k + 1]];
    g.setIndex(idx);
  }
  return g;
}

// Place a part on a loft surface: its local +Y follows the surface normal, +X the
// surface direction of increasing `a`, +Z runs along the car. `off` lifts it.
const _bt = new THREE.Vector3(), _bb = new THREE.Vector3(), _bm = new THREE.Matrix4();
function stick(kit, key, L, z, a, geo, { mode = 'phi', off = 0, sym = true, s = [1, 1, 1] } = {}) {
  const ea = 0.002;
  L.at(z, a, mode, _q);
  L.at(z, a + ea, mode, _bt).sub(L.at(z, a - ea, mode, _qb)).normalize();
  L.at(z + 0.002, a, mode, _qz).sub(L.at(z - 0.002, a, mode, _qb));
  _qn.crossVectors(_bt, _qz).normalize();
  const P = L.params(z);
  if (_qn.x * _q.x + _qn.y * (_q.y - (P.t + P.b) / 2) < 0) _qn.negate();
  _bb.crossVectors(_bt, _qn).normalize();
  _bt.crossVectors(_qn, _bb);
  _q.addScaledVector(_qn, off);
  _bm.makeBasis(_bt, _qn, _bb).scale(_v.set(...s)).setPosition(_q);
  kit._push(key, geo, _bm);
  if (sym) kit._push(key, geo, _mm.multiplyMatrices(MIRROR_X, _bm));
}

// ---------------------------------------------------------------- kit
// Collects transformed parts per material key and merges each key into a single
// indexed geometry (position + normal only).
const _m = new THREE.Matrix4(), _mm = new THREE.Matrix4(), _e = new THREE.Euler(),
  _qt = new THREE.Quaternion(), _v = new THREE.Vector3(), _s = new THREE.Vector3();
const MIRROR_X = new THREE.Matrix4().makeScale(-1, 1, 1);

function flipWinding(g) {
  const ix = g.index.array;
  for (let i = 0; i < ix.length; i += 3) { const t = ix[i + 1]; ix[i + 1] = ix[i + 2]; ix[i + 2] = t; }
}

class Kit {
  constructor() { this.parts = new Map(); }
  // opts: { p: [x,y,z], r: [x,y,z], s: number | [x,y,z], sym: also add an x-mirrored copy }
  add(key, geo, { p, r, s, sym = false } = {}) {
    _m.compose(
      _v.set(...(p ?? [0, 0, 0])),
      _qt.setFromEuler(_e.set(...(r ?? [0, 0, 0]))),
      typeof s === 'number' ? _s.setScalar(s) : _s.set(...(s ?? [1, 1, 1])));
    this._push(key, geo, _m);
    if (sym) this._push(key, geo, _mm.multiplyMatrices(MIRROR_X, _m));
    return this;
  }
  loft(L, opts) { for (const [key, g] of L.parts) this.add(key, g, opts); return this; }
  _push(key, geo, m) {
    const g = geo.clone();
    for (const name of Object.keys(g.attributes)) if (name !== 'position' && name !== 'normal') g.deleteAttribute(name);
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!g.index) g.setIndex([...Array(g.attributes.position.count).keys()]);
    g.applyMatrix4(m);
    if (m.determinant() < 0) flipWinding(g);
    if (!this.parts.has(key)) this.parts.set(key, []);
    this.parts.get(key).push(g);
  }
  build() {
    const out = new Map();
    for (const [key, list] of this.parts) out.set(key, mergeGeometries(list, false));
    return out;
  }
}

// ---------------------------------------------------------------- primitive helpers
// Cylinder between two points.
const _up = new THREE.Vector3(0, 1, 0);
function rod(a, b, r, seg = 8) {
  const A = new THREE.Vector3(...a), B = new THREE.Vector3(...b);
  const len = A.distanceTo(B);
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1, true);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(_up, B.clone().sub(A).normalize()));
  g.translate((A.x + B.x) / 2, (A.y + B.y) / 2, (A.z + B.z) / 2);
  return g;
}

// Tube through points with rounded (quadratic) bends of radius `bend` at each corner.
function bentTube(pts, r, bend = 0.12, radial = 8) {
  const P = pts.map(p => new THREE.Vector3(...p));
  const path = new THREE.CurvePath();
  let prev = P[0].clone();
  for (let i = 1; i < P.length - 1; i++) {
    const inDir = P[i].clone().sub(P[i - 1]), outDir = P[i + 1].clone().sub(P[i]);
    const k = Math.min(bend, inDir.length() / 2, outDir.length() / 2);
    const a = P[i].clone().addScaledVector(inDir.normalize(), -k);
    const b = P[i].clone().addScaledVector(outDir.normalize(), k);
    path.add(new THREE.LineCurve3(prev, a));
    path.add(new THREE.QuadraticBezierCurve3(a, P[i].clone(), b));
    prev = b;
  }
  path.add(new THREE.LineCurve3(prev, P[P.length - 1]));
  const segs = Math.max(6, Math.ceil(path.getLength() / 0.07));
  return new THREE.TubeGeometry(path, segs, r, radial, false);
}

// Rounded-rectangle slab: w × h in the XY plane, `d` deep along Z, centred.
function slab(w, h, d, r = 0.03, bevel = 0.01) {
  const s = new THREE.Shape();
  const x = -w / 2 + bevel, y = -h / 2 + bevel, W = w - 2 * bevel, H = h - 2 * bevel;
  const rr = Math.max(0.001, Math.min(r, W / 2 - 0.001, H / 2 - 0.001));
  s.moveTo(x + rr, y);
  s.lineTo(x + W - rr, y); s.quadraticCurveTo(x + W, y, x + W, y + rr);
  s.lineTo(x + W, y + H - rr); s.quadraticCurveTo(x + W, y + H, x + W - rr, y + H);
  s.lineTo(x + rr, y + H); s.quadraticCurveTo(x, y + H, x, y + H - rr);
  s.lineTo(x, y + rr); s.quadraticCurveTo(x, y, x + rr, y);
  const g = new THREE.ExtrudeGeometry(s, {
    depth: Math.max(0.001, d - 2 * bevel), bevelEnabled: bevel > 0, bevelThickness: bevel,
    bevelSize: bevel, bevelSegments: 2, curveSegments: 4,
  });
  g.translate(0, 0, -(d - 2 * bevel) / 2);
  return g;
}

// Cambered airfoil wing spanning X (centred), leading edge at z = 0, chord toward −Z.
function airfoil(span, chord, thick, camber = 0.02) {
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  s.bezierCurveTo(0, thick * 0.9 + camber, chord * 0.35, thick + camber, chord, camber * 0.5 + 0.004);
  s.lineTo(chord, camber * 0.5 - 0.004);
  s.bezierCurveTo(chord * 0.5, -thick * 0.15 + camber * 0.4, 0, -thick * 0.45, 0, 0);
  const g = new THREE.ExtrudeGeometry(s, {
    depth: span, bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.006, bevelSegments: 2, curveSegments: 10,
  });
  g.rotateY(PI / 2);          // extrusion → +X, chord → −Z
  g.translate(-span / 2, 0, 0);
  return g;
}

// Flat profile (side-view points in z,y) extruded `t` thick along X, centred on x = 0.
function fin(pts, t, bevel = 0.012) {
  const s = new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y)));
  const g = new THREE.ExtrudeGeometry(s, {
    depth: t, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, curveSegments: 6,
  });
  g.rotateY(-PI / 2);        // shape x → world z, extrusion → −X
  g.translate(t / 2, 0, 0);
  return g;
}

// Round lamp lens facing +Z with a chrome bezel ring.
function roundLamp(kit, key, x, y, z, r, { sym = true, rx = 0 } = {}) {
  const lens = new THREE.SphereGeometry(r, 16, 8, 0, 2 * PI, 0, PI * 0.32);
  lens.rotateX(PI / 2);
  lens.translate(0, 0, -r * Math.cos(PI * 0.32));
  kit.add(key, lens, { p: [x, y, z], r: [rx, 0, 0], sym });
  kit.add('chrome', new THREE.TorusGeometry(r * 0.98, r * 0.1, 6, 20), { p: [x, y, z - 0.005], r: [rx, 0, 0], sym });
}

function mirror(kit, key, x, y, z, rotY) {
  const arm = new THREE.BoxGeometry(0.16, 0.025, 0.05);
  kit.add('trim', arm, { p: [x - 0.08, y - 0.04, z], sym: true });
  const head = new THREE.SphereGeometry(0.1, 14, 10);
  kit.add(key, head, { p: [x + 0.02, y, z - 0.03], s: [0.75, 0.55, 0.62], r: [0, rotY, 0], sym: true });
  kit.add('glass', new THREE.CircleGeometry(0.065, 14), { p: [x + 0.03, y, z - 0.085], r: [0, PI, 0], s: [1.05, 0.75, 1], sym: true });
}

// Symmetric patch helper: one patch on the +x side plus its mirror.
function pp(kit, key, L, z0, z1, a0, a1, opts = {}) {
  kit.add(key, patch(L, z0, z1, a0, a1, opts));
  kit.add(key, patch(L, z0, z1, a0, a1, { ...opts, mirror: true }));
}

// Dark wheel-well core between the arches: what you see past the tyre through an
// arch opening, and the hiding place for the floor pan.
function wellCore(kit, { top = 0.95, ends = 0.62, len = 1.95, w = 0.74 } = {}) {
  kit.loft(makeLoft([
    { z: -len, w: w - 0.08, t: ends, b: 0.26, n: 6 },
    { z: -1.45, w, t: top, b: 0.24, n: 6 },
    { z: 1.45, w, t: top, b: 0.24, n: 6 },
    { z: len, w: w - 0.08, t: ends, b: 0.26, n: 6 },
  ], { mat: () => 'dark', seg: 16, step: 0.2 }));
}

// Greenhouse stations sit on the beltline: only the upper half of the section
// shows, so its sides lean inward like real tumblehome.
const gh = (z, w, t, belt, extra = {}) => ({ z, w, t, b: 2 * belt - t, n: 3, ...extra });

// Region-based material for a greenhouse loft.
function cabinMat({ belt, wsZ, rwZ, sideF, sideR, bPillar = null, roofBand = 0.9, railBand = 0.8 }) {
  return (z, phi, x, y) => {
    if (y < belt + 0.025) return 'trim';
    const s = Math.sin(phi);
    if (s < 0) return 'trim';
    if (s >= roofBand) return z > wsZ || z < rwZ ? 'glass' : 'paint';
    if (s >= railBand) return 'paint';
    if (z > sideF || z < sideR) return z > wsZ ? 'glass' : 'paint';
    if (bPillar && Math.abs(z - bPillar) < 0.05) return 'paint';
    return 'glass';
  };
}

// ---------------------------------------------------------------- style bodies
// Each builder adds parts to the kit under material keys: paint, trim, dark,
// glass, chrome, carbon, stripe, white, tire, light (headlamps), tail.
// Heading 0 faces +Z, so +Z is the nose.

// Low wedge coupe: cab-forward canopy, side intakes, swan-neck rear wing.
function viperBody(kit) {
  const body = makeLoft([
    { z: 2.24, w: 0.6, t: 0.44, b: 0.3, n: 3 },
    { z: 2.14, w: 0.88, t: 0.54, b: 0.22, n: 4, tk: 0.3 },
    { z: 1.9, w: 1.02, t: 0.7, b: 0.2, n: 5, sh: 0.06, tk: 0.3 },
    { z: 1.45, w: 1.07, t: 0.92, b: 0.2, n: 5, sh: 0.1, tk: 0.3 },
    { z: 0.9, w: 1.02, t: 0.98, b: 0.2, n: 5, sh: 0.05, tk: 0.3 },
    { z: 0.0, w: 0.98, t: 0.97, b: 0.2, n: 5, sh: 0.03, th: 0.08, tk: 0.3 },
    { z: -0.9, w: 1.05, t: 1.0, b: 0.2, n: 5, sh: 0.07, th: 0.05, tk: 0.3 },
    { z: -1.45, w: 1.09, t: 1.02, b: 0.22, n: 5, sh: 0.08, tk: 0.3 },
    { z: -1.95, w: 1.03, t: 0.98, b: 0.26, n: 5, sh: 0.04, tk: 0.3 },
    { z: -2.14, w: 0.92, t: 0.92, b: 0.32, n: 4 },
    { z: -2.22, w: 0.72, t: 0.84, b: 0.42, n: 3 },
    { z: -2.26, w: 0.45, t: 0.76, b: 0.5, n: 3 },
  ], { arches: ARCHES, mat: (z, phi, x, y) => (y < 0.3 ? 'trim' : 'paint') });
  kit.loft(body);
  wellCore(kit, { top: 0.84, ends: 0.46 });

  const belt = 0.95;
  const cabin = makeLoft([
    gh(1.15, 0.6, 0.9, belt), gh(0.95, 0.74, 1.04, belt), gh(0.45, 0.76, 1.22, belt),
    gh(-0.1, 0.74, 1.28, belt), gh(-0.6, 0.7, 1.25, belt), gh(-1.1, 0.62, 1.12, belt),
    gh(-1.55, 0.5, 1.0, belt), gh(-1.75, 0.3, 0.96, belt),
  ].map(s => ({ ...s, th: 0.28 })), {
    seg: 36, mat: cabinMat({ belt, wsZ: 0.25, rwZ: -0.85, sideF: 0.75, sideR: -0.9 }),
  });
  kit.loft(cabin);

  // headlamps on the nose corners with a dark bezel, full-width tail light bar
  const lens = new THREE.SphereGeometry(1, 20, 10);
  stick(kit, 'trim', body, 1.95, 0.72, lens, { mode: 'x', s: [0.21, 0.03, 0.1] });
  stick(kit, 'light', body, 1.95, 0.72, lens, { mode: 'x', off: 0.006, s: [0.18, 0.03, 0.075] });
  kit.add('trim', patch(body, -2.22, -2.1, 0.05, PI - 0.05, { off: 0.003, nz: 4, na: 24 }));
  pp(kit, 'tail', body, -2.2, -2.13, 0.12, 0.85, { off: 0.007, nz: 3, na: 8 });
  kit.add('trim', patch(body, -2.2, -2.08, -PI / 2 - 1.1, -PI / 2 + 1.1, { off: 0.004, nz: 4, na: 16 }));
  // grille opening, hood vents, side intakes, door seams
  kit.add('dark', patch(body, 2.06, 2.2, -PI / 2 - 0.9, -PI / 2 + 0.9, { off: 0.004, nz: 4, na: 16 }));
  kit.add('dark', patch(body, 1.2, 1.42, -0.22, 0.22, { mode: 'x', off: 0.015, nz: 3, na: 6 }));
  pp(kit, 'dark', body, -0.95, -0.35, -0.2, 0.55, { mode: 'y', off: 0.004 });
  pp(kit, 'trim', body, 0.86, 0.875, -0.6, 0.85, { mode: 'y', off: 0.003, nz: 1 });
  pp(kit, 'trim', body, -0.3, -0.285, -0.6, 0.85, { mode: 'y', off: 0.003, nz: 1 });

  // splitter, diffuser, exhausts
  kit.add('carbon', slab(1.7, 0.035, 0.28, 0.12, 0.008), { p: [0, 0.22, 2.1] });
  kit.add('carbon', slab(1.5, 0.03, 0.3, 0.05, 0.006), { p: [0, 0.27, -2.04] });
  for (const x of [-0.45, -0.15, 0.15, 0.45]) kit.add('carbon', slab(0.025, 0.16, 0.3, 0.01, 0.004), { p: [x, 0.34, -2.04] });
  for (const x of [-0.28, 0.28]) {
    kit.add('chrome', new THREE.CylinderGeometry(0.065, 0.06, 0.2, 16, 1, true), { p: [x, 0.42, -2.18], r: [PI / 2, 0, 0] });
    kit.add('dark', new THREE.CircleGeometry(0.058, 16), { p: [x, 0.42, -2.24], r: [0, PI, 0] });
  }
  mirror(kit, 'paint', 0.86, 1.0, 0.8, 0.15);

  // rear wing: airfoil on swan-neck mounts with endplates
  kit.add('carbon', airfoil(1.9, 0.42, 0.055, 0.03), { p: [0, 1.25, -1.8] });
  for (const x of [-0.5, 0.5]) kit.add('carbon', bentTube([[x, 0.98, -1.62], [x, 1.42, -1.72], [x, 1.33, -1.98]], 0.022, 0.1, 6));
  kit.add('carbon', slab(0.02, 0.26, 0.5, 0.06, 0.005), { p: [0.96, 1.25, -2.0], sym: true });
}

// Muscle car: slab sides, long hood with a power bulge, fastback, ducktail,
// chrome bumpers, quad round headlamps and twin stripes.
function bruteBody(kit) {
  const body = makeLoft([
    { z: 2.26, w: 0.94, t: 0.8, b: 0.3, n: 6 },
    { z: 2.18, w: 1.0, t: 0.92, b: 0.24, n: 7 },
    { z: 1.9, w: 1.04, t: 0.98, b: 0.22, n: 7, sh: 0.02 },
    { z: 1.45, w: 1.06, t: 1.0, b: 0.22, n: 7, sh: 0.04 },
    { z: 0.6, w: 1.04, t: 1.02, b: 0.22, n: 7, sh: 0.02 },
    { z: 0.0, w: 1.03, t: 1.03, b: 0.22, n: 7, th: 0.04 },
    { z: -0.8, w: 1.05, t: 1.05, b: 0.22, n: 7, sh: 0.03 },
    { z: -1.45, w: 1.08, t: 1.07, b: 0.22, n: 7, sh: 0.05 },
    { z: -1.95, w: 1.05, t: 1.1, b: 0.26, n: 7, sh: 0.02 },
    { z: -2.18, w: 1.0, t: 1.09, b: 0.3, n: 7 },
    { z: -2.26, w: 0.94, t: 1.0, b: 0.36, n: 6 },
  ].map(s => ({ ...s, tk: 0.15 })), { arches: ARCHES, mat: (z, phi, x, y) => (y < 0.28 ? 'trim' : 'paint') });
  kit.loft(body);
  wellCore(kit, { top: 0.9, ends: 0.62 });

  const belt = 1.0;
  const cabin = makeLoft([
    gh(0.6, 0.7, 0.98, belt), gh(0.35, 0.8, 1.2, belt), gh(0.0, 0.8, 1.38, belt),
    gh(-0.55, 0.78, 1.43, belt), gh(-1.05, 0.74, 1.32, belt), gh(-1.5, 0.68, 1.14, belt),
    gh(-1.9, 0.58, 1.02, belt),
  ].map(s => ({ ...s, th: 0.32 })), {
    seg: 36, mat: cabinMat({ belt, wsZ: 0.02, rwZ: -1.0, sideF: 0.3, sideR: -1.2, bPillar: -0.5 }),
  });
  kit.loft(cabin);

  // power bulge with a scoop
  const bulge = makeLoft([
    { z: 2.05, w: 0.22, t: 0.98, b: 0.9, n: 3 },
    { z: 1.75, w: 0.34, t: 1.08, b: 0.9, n: 3 },
    { z: 0.9, w: 0.36, t: 1.1, b: 0.9, n: 3 },
    { z: 0.62, w: 0.3, t: 1.03, b: 0.9, n: 3 },
  ], { seg: 24 });
  kit.loft(bulge);
  kit.add('dark', patch(bulge, 1.72, 1.86, -0.6, 0.6, { mode: 'x', off: 0.004, nz: 2 }));

  // twin racing stripes over hood, roof and deck
  for (const L of [body, bulge, cabin]) {
    const [za, zb] = L === body ? [-2.2, 2.2] : [L.z0 + 0.05, L.z1 - 0.05];
    const [a0, a1] = L === body ? [0.06, 0.2] : L === bulge ? [0.18, 0.62] : [0.08, 0.27];
    pp(kit, 'stripe', L, za, zb, a0, a1, { mode: 'x', off: 0.005, nz: 40, na: 2 });
  }

  // front: grille with chrome surround and quad round headlamps
  kit.add('chrome', slab(1.74, 0.36, 0.04, 0.06, 0.012), { p: [0, 0.6, 2.27] });
  kit.add('dark', slab(1.62, 0.28, 0.04, 0.05, 0.008), { p: [0, 0.6, 2.28] });
  for (let k = 0; k < 5; k++) kit.add('trim', slab(1.5, 0.018, 0.02, 0.005, 0.004), { p: [0, 0.5 + k * 0.05, 2.3] });
  roundLamp(kit, 'light', 0.66, 0.6, 2.31, 0.085);
  roundLamp(kit, 'light', 0.45, 0.6, 2.31, 0.075);
  // chrome bumpers, rear lamps, quad exhausts
  kit.add('chrome', slab(2.0, 0.11, 0.12, 0.05, 0.02), { p: [0, 0.36, 2.25] });
  kit.add('chrome', slab(2.0, 0.11, 0.12, 0.05, 0.02), { p: [0, 0.4, -2.25] });
  kit.add('trim', slab(1.86, 0.22, 0.03, 0.04, 0.006), { p: [0, 0.75, -2.27] });
  kit.add('tail', slab(0.56, 0.13, 0.03, 0.03, 0.006), { p: [0.6, 0.75, -2.285], sym: true });
  kit.add('chrome', slab(0.26, 0.09, 0.03, 0.03, 0.006), { p: [0, 0.75, -2.285] });
  for (const x of [0.5, 0.66]) {
    kit.add('chrome', new THREE.CylinderGeometry(0.05, 0.05, 0.2, 14, 1, true), { p: [x, 0.27, -2.2], r: [PI / 2, 0, 0], sym: true });
    kit.add('dark', new THREE.CircleGeometry(0.045, 14), { p: [x, 0.27, -2.28], r: [0, PI, 0], sym: true });
  }
  mirror(kit, 'chrome', 1.02, 1.08, 0.48, 0.1);
  pp(kit, 'trim', body, 0.35, 0.365, -0.6, 0.85, { mode: 'y', off: 0.003, nz: 1 });
  pp(kit, 'chrome', body, -0.2, -0.05, 0.55, 0.62, { mode: 'y', off: 0.008, nz: 2, na: 2 });   // door handles
}

// Open-wheeler: lofted needle nose and tub, sidepods, halo, airbox, exposed
// suspension, multi-element wings.
function apexBody(kit) {
  const tub = makeLoft([
    { z: 2.5, w: 0.08, t: 0.36, b: 0.27, n: 2.5 },
    { z: 2.2, w: 0.17, t: 0.44, b: 0.25, n: 2.5 },
    { z: 1.5, w: 0.26, t: 0.58, b: 0.22, n: 3 },
    { z: 0.8, w: 0.36, t: 0.72, b: 0.2, n: 3.5 },
    { z: 0.3, w: 0.42, t: 0.8, b: 0.2, n: 4 },
    { z: -0.3, w: 0.44, t: 0.82, b: 0.2, n: 4 },
    { z: -0.9, w: 0.38, t: 0.88, b: 0.2, n: 3.5 },
    { z: -1.5, w: 0.24, t: 0.68, b: 0.22, n: 3 },
    { z: -2.0, w: 0.1, t: 0.48, b: 0.28, n: 2.5 },
  ], { seg: 32 });
  kit.loft(tub);
  // cockpit opening, nose tip accent
  kit.add('dark', patch(tub, -0.35, 0.45, -0.62, 0.62, { mode: 'x', off: 0.004, nz: 6, na: 8 }));
  kit.add('carbon', patch(tub, 2.15, 2.5, 0, PI, { off: 0.003, nz: 6, na: 12 }));

  // engine cover / shark fin and airbox above the driver
  const cover = makeLoft([
    { z: -0.25, w: 0.14, t: 1.1, b: 0.75, n: 2.5 },
    { z: -0.6, w: 0.18, t: 1.12, b: 0.75, n: 3 },
    { z: -1.3, w: 0.1, t: 1.0, b: 0.7, n: 3 },
    { z: -1.85, w: 0.03, t: 0.82, b: 0.5, n: 3 },
  ], { seg: 20, step: 0.06 });
  kit.loft(cover);
  kit.add('dark', patch(cover, -0.3, -0.25, -PI, PI, { off: 0.003, nz: 1, na: 16 }));
  kit.add('paint', fin([[-0.7, 1.05], [-1.9, 1.08], [-1.95, 0.85], [-1.4, 0.95]], 0.025, 0.006));

  // sidepods with dark inlets
  const pod = makeLoft([
    { z: 0.55, w: 0.2, t: 0.66, b: 0.24, n: 5 },
    { z: 0.25, w: 0.24, t: 0.68, b: 0.22, n: 4 },
    { z: -0.6, w: 0.22, t: 0.6, b: 0.22, n: 3.5 },
    { z: -1.3, w: 0.1, t: 0.44, b: 0.26, n: 3 },
  ], { seg: 24, step: 0.08, capMat: 'dark' });
  kit.loft(pod, { p: [0.6, 0, 0], sym: true });

  // driver: helmet + visor, halo
  kit.add('white', new THREE.SphereGeometry(0.16, 18, 12), { p: [0, 0.98, -0.05], s: [1, 1, 1.1] });
  kit.add('glass', new THREE.SphereGeometry(0.163, 18, 6, -PI * 0.3, PI * 0.6, PI * 0.36, PI * 0.18), { p: [0, 0.98, -0.05], s: [1, 1, 1.1] });
  kit.add('carbon', bentTube([[-0.3, 0.84, -0.35], [-0.32, 1.02, -0.1], [-0.18, 1.06, 0.3], [0, 1.06, 0.42],
    [0.18, 1.06, 0.3], [0.32, 1.02, -0.1], [0.3, 0.84, -0.35]], 0.028, 0.18));
  kit.add('carbon', rod([0, 1.06, 0.42], [0, 0.75, 0.62], 0.025));

  // suspension wishbones + push rods to each hub (wheel x ±0.95, y 0.42)
  for (const zw of [1.45, -1.45]) for (const sx of [-1, 1]) {
    const inX = sx * (zw > 0 ? 0.22 : 0.3);
    for (const [y0, y1] of [[0.32, 0.36], [0.55, 0.5]]) {
      kit.add('carbon', rod([inX, y0, zw + 0.22], [sx * 0.8, y1, zw], 0.018, 6));
      kit.add('carbon', rod([inX, y0, zw - 0.22], [sx * 0.8, y1, zw], 0.018, 6));
    }
    kit.add('carbon', rod([sx * 0.8, 0.36, zw], [inX, 0.62, zw + 0.05], 0.014, 6));
  }

  // front wing: two elements + endplates
  kit.add('carbon', airfoil(1.92, 0.38, 0.035, 0.02), { p: [0, 0.17, 2.55] });
  kit.add('paint', airfoil(1.7, 0.24, 0.025, 0.025), { p: [0, 0.26, 2.3], r: [-0.25, 0, 0] });
  kit.add('carbon', slab(0.02, 0.24, 0.6, 0.06, 0.005), { p: [0.96, 0.27, 2.33], sym: true });
  // rear wing: two elements, big endplates, swan pylon
  kit.add('paint', airfoil(1.5, 0.36, 0.045, 0.03), { p: [0, 1.12, -1.9] });
  kit.add('carbon', airfoil(1.5, 0.2, 0.028, 0.03), { p: [0, 1.2, -2.18], r: [-0.25, 0, 0] });
  kit.add('carbon', fin([[-1.86, 0.9], [-2.4, 0.94], [-2.4, 1.3], [-1.88, 1.27]], 0.02, 0.005), { p: [0.76, 0, 0], sym: true });
  kit.add('carbon', slab(0.04, 0.5, 0.22, 0.02, 0.006), { p: [0, 0.88, -1.95] });
  // floor-edge diffuser strakes, rain light, nose lamps
  for (const x of [-0.35, 0, 0.35]) kit.add('carbon', slab(0.02, 0.16, 0.5, 0.01, 0.004), { p: [x, 0.24, -1.9] });
  kit.add('tail', slab(0.12, 0.08, 0.03, 0.02, 0.006), { p: [0, 0.44, -2.03] });
  pp(kit, 'light', tub, 1.5, 1.75, 0.05, 0.45, { off: 0.005, nz: 3, na: 4 });
}

// Raised buggy: open tub on long-travel arms, tube roll cage, mud flares, knobby
// tyres, light bar and a spare on the back.
function duneBody(kit) {
  const tub = makeLoft([
    { z: 2.06, w: 0.62, t: 0.92, b: 0.74, n: 3 },
    { z: 1.9, w: 0.72, t: 1.05, b: 0.64, n: 4 },
    { z: 1.2, w: 0.74, t: 1.13, b: 0.58, n: 5 },
    { z: 0.3, w: 0.74, t: 1.2, b: 0.55, n: 5 },
    { z: -0.9, w: 0.74, t: 1.2, b: 0.55, n: 5 },
    { z: -1.6, w: 0.72, t: 1.16, b: 0.6, n: 5 },
    { z: -1.92, w: 0.64, t: 1.06, b: 0.7, n: 4 },
  ].map(s => ({ ...s, tk: 0.25 })), { mat: (z, phi, x, y) => (y < 0.7 ? 'trim' : 'paint') });
  kit.loft(tub);
  kit.add('dark', patch(tub, -1.0, 0.55, -0.82, 0.82, { mode: 'x', off: 0.004, nz: 8, na: 10 }));
  pp(kit, 'stripe', tub, -1.7, 1.9, 0.0, 0.25, { mode: 'y', off: 0.004, nz: 16, na: 2 });

  // mud flares over each wheel
  const flare = makeLoft([
    { z: 0.72, w: 0.06, t: 0.62, b: 0.5, n: 3 },
    { z: 0.5, w: 0.2, t: 0.92, b: 0.4, n: 4 },
    { z: 0.0, w: 0.22, t: 1.02, b: 0.4, n: 4 },
    { z: -0.5, w: 0.2, t: 0.92, b: 0.4, n: 4 },
    { z: -0.72, w: 0.06, t: 0.62, b: 0.5, n: 3 },
  ], { arches: [{ z: 0, r: 0.5, y: 0.42 }], minT: 0.06, mat: () => 'trim', seg: 20, step: 0.06 });
  for (const zw of [1.45, -1.45]) kit.loft(flare, { p: [0.95, 0, zw], sym: true });

  // roll cage
  const cage = [
    [[-0.66, 1.15, -0.85], [-0.6, 1.95, -0.9], [0.6, 1.95, -0.9], [0.66, 1.15, -0.85]],
    [[-0.66, 1.12, 0.78], [-0.6, 1.9, 0.38], [0.6, 1.9, 0.38], [0.66, 1.12, 0.78]],
    [[-0.6, 1.93, 0.38], [-0.6, 1.95, -0.9]], [[0.6, 1.93, 0.38], [0.6, 1.95, -0.9]],
    [[-0.6, 1.92, -0.9], [-0.55, 1.15, -1.75]], [[0.6, 1.92, -0.9], [0.55, 1.15, -1.75]],
    [[-0.6, 1.92, -0.9], [0.62, 1.2, -0.87]],
  ];
  for (const c of cage) kit.add('trim', bentTube(c, 0.042, 0.16));
  kit.add('glass', slab(1.1, 0.6, 0.02, 0.05, 0.004), { p: [0, 1.5, 0.6], r: [-0.47, 0, 0] });
  // light bar on the cage, round lamps on the nose, tail lamps
  kit.add('trim', slab(1.16, 0.13, 0.12, 0.03, 0.01), { p: [0, 2.03, 0.33] });
  kit.add('light', slab(1.06, 0.08, 0.02, 0.02, 0.004), { p: [0, 2.03, 0.395] });
  roundLamp(kit, 'light', 0.42, 0.88, 2.08, 0.09, { rx: -0.25 });
  kit.add('tail', slab(0.16, 0.1, 0.03, 0.02, 0.006), { p: [0.5, 0.95, -1.94], sym: true });
  // bull bar, skid plate, seats, spare wheel
  kit.add('chrome', bentTube([[-0.58, 0.72, 2.0], [-0.6, 1.0, 2.16], [0.6, 1.0, 2.16], [0.58, 0.72, 2.0]], 0.035, 0.12));
  kit.add('carbon', slab(1.2, 0.04, 0.55, 0.05, 0.01), { p: [0, 0.66, 1.98], r: [0.5, 0, 0] });
  const seat = new THREE.CapsuleGeometry(0.2, 0.36, 4, 10);
  kit.add('trim', seat, { p: [0.32, 1.32, -0.55], r: [-0.25, 0, 0], s: [1, 1, 0.5], sym: true });
  kit.add('tire', knobbyTire(0.34), { p: [0, 1.32, -1.98], r: [0, PI / 2, 0] });
  kit.add('trim', new THREE.CylinderGeometry(0.16, 0.16, 0.2, 14), { p: [0, 1.32, -1.95], r: [PI / 2, 0, 0] });

  // long-travel arms + coilovers to each hub
  for (const zw of [1.45, -1.45]) for (const sx of [-1, 1]) {
    kit.add('trim', rod([sx * 0.55, 0.62, zw + 0.3], [sx * 0.8, 0.44, zw], 0.03, 6));
    kit.add('trim', rod([sx * 0.55, 0.62, zw - 0.3], [sx * 0.8, 0.44, zw], 0.03, 6));
    kit.add('chrome', rod([sx * 0.78, 0.5, zw - 0.05], [sx * 0.6, 1.05, zw - 0.2], 0.03, 8));
    kit.add('paint', rod([sx * 0.75, 0.6, zw - 0.075], [sx * 0.65, 0.92, zw - 0.16], 0.05, 10));
  }
}

// Retro streamliner: teardrop fuselage, faired pontoons on struts, bubble canopy,
// tail fin, nose intake ring and a centre stripe.
function cometBody(kit) {
  const fus = makeLoft([
    { z: 2.32, w: 0.1, t: 0.66, b: 0.52 },
    { z: 2.15, w: 0.3, t: 0.77, b: 0.36 },
    { z: 1.8, w: 0.48, t: 0.87, b: 0.27 },
    { z: 1.0, w: 0.6, t: 0.96, b: 0.22 },
    { z: 0.3, w: 0.62, t: 1.0, b: 0.22 },
    { z: -0.6, w: 0.58, t: 0.97, b: 0.23 },
    { z: -1.4, w: 0.46, t: 0.9, b: 0.28 },
    { z: -2.0, w: 0.26, t: 0.82, b: 0.42 },
    { z: -2.3, w: 0.07, t: 0.76, b: 0.58 },
  ].map(s => ({ ...s, n: 2.2 })), { seg: 36 });
  kit.loft(fus);
  kit.add('stripe', patch(fus, -2.1, 2.2, -0.14, 0.14, { mode: 'x', off: 0.005, nz: 40, na: 2 }));
  pp(kit, 'chrome', fus, -1.9, 1.95, -0.32, -0.27, { mode: 'y', off: 0.004, nz: 30, na: 1 });

  // pontoons faired over each wheel, joined by airfoil struts
  const pont = makeLoft([
    { z: 0.85, w: 0.05, t: 0.64, b: 0.54, n: 2.5 },
    { z: 0.6, w: 0.17, t: 0.88, b: 0.4, n: 2.5 },
    { z: 0.15, w: 0.22, t: 1.02, b: 0.4, n: 2.6 },
    { z: -0.25, w: 0.22, t: 1.0, b: 0.4, n: 2.6 },
    { z: -0.62, w: 0.17, t: 0.86, b: 0.4, n: 2.5 },
    { z: -0.88, w: 0.05, t: 0.64, b: 0.54, n: 2.5 },
  ], { arches: [{ z: 0, r: 0.5, y: 0.42 }], minT: 0.06, seg: 24, step: 0.06 });
  for (const zw of [1.45, -1.45]) {
    kit.loft(pont, { p: [0.96, 0, zw], sym: true });
    kit.add('paint', airfoil(0.5, 0.42, 0.05, 0.01), { p: [0.68, 0.7, zw + 0.2], sym: true });
  }
  // lamps in the pontoon noses / tails
  roundLamp(kit, 'light', 0.96, 0.66, 2.24, 0.075, { rx: -0.35 });
  kit.add('tail', patch(pont, -0.84, -0.66, 0.6, 2.5, { off: 0.006, nz: 4, na: 8 }), { p: [0.96, 0, -1.45], sym: true });

  // bubble canopy with chrome rim, headrest fairing, tail fin
  kit.add('glass', new THREE.SphereGeometry(0.4, 24, 12, 0, 2 * PI, 0, PI / 2), { p: [0, 0.9, 0.15], s: [0.85, 0.75, 1.45] });
  kit.add('chrome', new THREE.TorusGeometry(0.4, 0.018, 6, 32), { p: [0, 0.905, 0.15], r: [PI / 2, 0, 0], s: [0.85, 1.45, 1] });
  const rest = makeLoft([
    { z: -0.35, w: 0.06, t: 1.02, b: 0.85, n: 2.5 },
    { z: -0.5, w: 0.2, t: 1.18, b: 0.85, n: 2.5 },
    { z: -1.2, w: 0.14, t: 1.06, b: 0.8, n: 2.5 },
    { z: -1.9, w: 0.04, t: 0.86, b: 0.7, n: 2.5 },
  ], { seg: 20, step: 0.06 });
  kit.loft(rest);
  kit.add('paint', fin([[-1.1, 1.0], [-2.1, 1.55], [-2.35, 1.55], [-2.3, 0.75], [-1.6, 0.85]], 0.05));
  kit.add('paint', fin([[-0.2, 0.95], [-0.72, 1.22], [-0.84, 1.22], [-0.8, 0.86]], 0.04), { p: [0.96, 0, -1.45], sym: true });

  // nose intake ring, side exhaust pipes, tail cone lamp
  kit.add('chrome', new THREE.TorusGeometry(0.11, 0.025, 8, 24), { p: [0, 0.62, 2.31] });
  kit.add('dark', new THREE.CircleGeometry(0.105, 20), { p: [0, 0.62, 2.315] });
  kit.add('chrome', bentTube([[0.45, 0.45, 0.9], [0.62, 0.38, 0.6], [0.62, 0.38, -0.95], [0.54, 0.42, -1.35]], 0.04, 0.18), { sym: true });
  kit.add('tail', new THREE.SphereGeometry(0.06, 12, 8), { p: [0, 0.67, -2.3] });
}

// ---------------------------------------------------------------- wheels
// Tyre: lathe profile with rounded shoulders (outer radius 0.42, width 0.34).
// The lathe axis is Y; rotateZ(−π/2) maps it onto X with +axial → +x (outboard).
function lathe(pts, segs = 40) {
  const g = new THREE.LatheGeometry(pts.map(([r, a]) => new THREE.Vector2(r, a)), segs);
  g.rotateZ(-PI / 2);
  return g;
}
function tireProfile(R = 0.42, W = 0.17, bead = 0.29) {
  return [
    [bead, W * 0.9], [bead + 0.05, W], [R - 0.04, W * 0.98], [R - 0.015, W * 0.88], [R - 0.002, W * 0.68],
    [R, W * 0.35], [R, -W * 0.35], [R - 0.002, -W * 0.68], [R - 0.015, -W * 0.88], [R - 0.04, -W * 0.98],
    [bead + 0.05, -W], [bead, -W * 0.9],
  ];
}
function knobbyTire(scale = 1) {
  const kit = new Kit();
  kit.add('tire', lathe(tireProfile(0.385, 0.17, 0.27), 32));
  const knob = new THREE.BoxGeometry(0.09, 0.05, 0.075);
  const n = 22;
  for (let k = 0; k < n; k++) for (const [ax, off] of [[0.075, 0], [-0.075, 0.5]]) {
    const a = (k + off) / n * 2 * PI;
    const g = knob.clone().translate(0, 0.395, 0).rotateX(a);
    kit.add('tire', g, { p: [ax, 0, 0] });
  }
  const g = kit.build().get('tire');
  if (scale !== 1) g.scale(scale, scale, scale);
  return g;
}

// Wheel parts for a style's `wheel` config: { rim, spokes, design, caliper, knobby }.
function wheelGeos(cfg) {
  const kit = new Kit();
  kit.add('tire', cfg.knobby ? knobbyTire() : lathe(tireProfile(), 32));
  // rim barrel + outer lip
  kit.add('rim', lathe([[0.285, -0.16], [0.29, 0.08], [0.31, 0.125], [0.302, 0.145], [0.282, 0.14], [0.276, 0.11]], 32));
  if (cfg.design === 'moon') {
    kit.add('rim', lathe([[0.0, 0.15], [0.1, 0.148], [0.2, 0.138], [0.26, 0.122], [0.28, 0.105]], 36));
    for (let k = 0; k < 3; k++) {
      kit.add('rim', new THREE.BoxGeometry(0.02, 0.32, 0.03), { p: [0.15, 0, 0], r: [k / 3 * PI, 0, 0] });
    }
  } else {
    const n = cfg.spokes ?? 5;
    const pair = cfg.design === 'split';
    const spoke = new THREE.BoxGeometry(0.035, 0.22, pair ? 0.028 : (cfg.spokeW ?? 0.05)).translate(0, 0.17, 0);
    for (let k = 0; k < n; k++) for (const da of pair ? [-0.09, 0.09] : [0]) {
      kit.add('rim', spoke, { p: [0.1, 0, 0], r: [k / n * 2 * PI + da, 0, 0] });
    }
    kit.add('rim', new THREE.CylinderGeometry(0.075, 0.085, 0.06, 16), { p: [0.1, 0, 0], r: [0, 0, PI / 2] });
    kit.add('rim', new THREE.CylinderGeometry(0.035, 0.035, 0.02, 12), { p: [0.135, 0, 0], r: [0, 0, PI / 2] });
  }
  kit.add('disc', new THREE.CylinderGeometry(0.245, 0.245, 0.026, 28), { p: [-0.03, 0, 0], r: [0, 0, PI / 2] });
  kit.add('tire', new THREE.CircleGeometry(0.29, 24), { p: [-0.1, 0, 0], r: [0, PI / 2, 0] });
  const out = kit.build();
  out.set('caliper', new THREE.TorusGeometry(0.2, 0.038, 6, 10, 0.95).rotateY(PI / 2));
  return out;
}

// ---------------------------------------------------------------- styles
// Selectable styles. `stats` are multipliers applied to the player's physics in
// game.js (baseline 1.0); the AI ignore them, so on AI cars styles are cosmetic.
// `floor` gives the underbody pan's [width, length, y]; the pan must stay hidden
// inside the body until game.js's overheat FX tears it off. `wheel` picks the rim
// design. `model` (optional) overrides the procedural body with a glTF file.
export const CAR_STYLES = [
  {
    id: 'viper', name: 'VIPER GT', desc: 'Balanced all-rounder',
    stats: { topSpeed: 1.0, accel: 1.0, grip: 1.0, heat: 1.0, offroad: 1.0 },
    floor: [1.3, 3.5, 0.45],
    wheel: { rim: 'silver', design: 'split', spokes: 5, caliper: 0xd8b021 },
    build: viperBody,
  },
  {
    id: 'brute', name: 'BRUTE V8', desc: 'Big engine, loose tail',
    stats: { topSpeed: 1.03, accel: 1.15, grip: 0.88, heat: 1.0, offroad: 1.0 },
    floor: [1.3, 3.5, 0.45],
    wheel: { rim: 'chrome', spokes: 5, spokeW: 0.08, caliper: 0x222428 },
    build: bruteBody,
  },
  {
    id: 'apex', name: 'APEX F1', desc: 'Cornering on rails',
    stats: { topSpeed: 0.94, accel: 1.05, grip: 1.25, heat: 1.0, offroad: 1.0 },
    floor: [1.3, 3.0, 0.14],   // the visible plank floor of an open-wheeler
    wheel: { rim: 'gunmetal', spokes: 10, spokeW: 0.03, caliper: 0xcc2222 },
    build: apexBody,
  },
  {
    id: 'dune', name: 'DUNE RUNNER', desc: 'Grass barely slows it',
    stats: { topSpeed: 0.9, accel: 1.0, grip: 0.95, heat: 1.0, offroad: 2.2 },
    floor: [1.0, 2.8, 0.72],   // tucked inside the raised tub
    wheel: { rim: 'black', spokes: 6, spokeW: 0.07, caliper: 0xd0d0d0, knobby: true },
    build: duneBody,
  },
  {
    id: 'comet', name: 'COMET', desc: 'Blistering pace, cool-running nitro',
    stats: { topSpeed: 1.12, accel: 0.92, grip: 0.9, heat: 0.6, offroad: 1.0 },
    floor: [0.5, 2.4, 0.4],    // narrow strip inside the round fuselage
    wheel: { rim: 'chrome', design: 'moon', caliper: 0x8b8e94 },
    build: cometBody,
  },
];

// ---------------------------------------------------------------- glTF overrides
const modelCache = new Map();
export async function preloadCarModels() {
  const want = CAR_STYLES.filter(s => s.model?.url);
  if (!want.length) return;
  let GLTFLoader;
  try {
    ({ GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js'));
  } catch (e) {
    console.warn('GLTFLoader unavailable, using procedural cars', e);
    return;
  }
  const loader = new GLTFLoader();
  await Promise.all(want.map(async s => {
    try {
      modelCache.set(s.id, (await loader.loadAsync(s.model.url)).scene);
    } catch (e) {
      console.warn(`car model for "${s.id}" failed to load (${s.model.url}); using procedural body`, e);
    }
  }));
}

function modelBody(style, mats) {
  const { scale = 1, offset = [0, 0, 0], rotY = 0, paint } = style.model;
  const root = modelCache.get(style.id).clone(true);
  root.scale.setScalar(scale);
  root.position.set(...offset);
  root.rotation.y = rotY;
  root.userData.key = 'model';
  root.traverse(o => {
    if (!o.isMesh) return;
    o.castShadow = true;
    const names = [].concat(o.material).map(m => m.name);
    if (paint && names.includes(paint)) o.material = mats.paint;
  });
  return root;
}

// ---------------------------------------------------------------- buildCar
const SHADOW_KEYS = new Set(['paint', 'glass', 'carbon', 'trim', 'white']);
const styleCache = new Map();
function styleGeos(style) {
  if (!styleCache.has(style.id)) {
    const kit = new Kit();
    style.build(kit);
    styleCache.set(style.id, { body: kit.build(), wheel: wheelGeos(style.wheel) });
  }
  return styleCache.get(style.id);
}

export function buildCar(bodyColor, styleId = 'viper') {
  const style = CAR_STYLES.find(s => s.id === styleId) ?? CAR_STYLES[0];
  const geos = styleGeos(style);
  const group = new THREE.Group();
  const body = new THREE.Group();   // separate so it can roll in corners
  group.add(body);

  // Per-car materials: clearcoat paint in the car's colour, and the two lamp
  // materials whose emissive game.js boosts at night.
  const paint = new THREE.MeshPhysicalMaterial({
    color: bodyColor, metalness: 0.55, roughness: 0.3,
    clearcoat: 1.0, clearcoatRoughness: 0.08, envMapIntensity: 1.1,
  });
  const lightMat = new THREE.MeshStandardMaterial({ color: 0xfff6cc, emissive: 0xfff0aa, emissiveIntensity: 1.2 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0xff3322, emissive: 0xcc1100, emissiveIntensity: 0.9 });
  const mats = { ...MATS, paint, light: lightMat, tail: tailMat };

  if (modelCache.has(style.id)) {
    body.add(modelBody(style, mats));
    // keep lamp-material geometry so night lights still glow on a model body
    for (const key of ['light', 'tail']) if (geos.body.has(key)) body.add(new THREE.Mesh(geos.body.get(key), mats[key]));
  } else {
    for (const [key, g] of geos.body) {
      const m = new THREE.Mesh(g, mats[key]);
      m.userData.key = key;
      body.add(m);
    }
  }

  // Underbody floor pan: normally hidden inside the car, but in game.js's
  // engine-overheat animation it detaches and clatters onto the road.
  const [fw, fd, fy] = style.floor ?? [1.3, 3.5, 0.45];
  const floor = new THREE.Mesh(new THREE.BoxGeometry(fw, 0.1, fd), MATS.carbon);
  floor.position.set(0, fy, -0.05);
  floor.userData.home = floor.position.clone();
  floor.userData.key = 'carbon';
  body.add(floor);

  // Wheels. Each `wheels[i]` group spins (game.js sets rotation.x on its
  // children), so the caliper hangs off the non-spinning hub/pivot instead.
  // Left-side parts are mirrored (scale.x = −1) so rims always face outboard.
  const wg = geos.wheel;
  const rimMat = RIM_MATS[style.wheel.rim] ?? RIM_MATS.silver;
  const wheelMats = { tire: MATS.tire, rim: rimMat, disc: MATS.disc };
  const wheels = [], frontPivots = [];
  for (const [x, z, front] of [[-0.95, 1.45, 1], [0.95, 1.45, 1], [-0.95, -1.45, 0], [0.95, -1.45, 0]]) {
    const side = Math.sign(x);
    const wheel = new THREE.Group();
    for (const [key, mat] of Object.entries(wheelMats)) {
      if (!wg.has(key)) continue;
      const m = new THREE.Mesh(wg.get(key), mat);
      m.scale.x = side;
      wheel.add(m);
    }
    const hub = new THREE.Group();
    hub.position.set(x, 0.42, z);
    hub.add(wheel);
    const caliper = new THREE.Mesh(wg.get('caliper'), caliperMat(style.wheel.caliper));
    caliper.position.x = side * 0.015;
    caliper.rotation.x = front ? 1.9 : -1.1;   // trailing edge of the disc
    hub.add(caliper);
    wheels.push(wheel);
    if (front) frontPivots.push(hub);
    group.add(hub);
  }

  // Only the big silhouettes cast shadows; trim, lamps and the hidden well core
  // would only add shadow-pass cost.
  for (const m of body.children) m.castShadow = SHADOW_KEYS.has(m.userData.key);
  for (const w of wheels) w.children[0].castShadow = true;   // tyre
  return { group, body, wheels, frontPivots, lightMat, tailMat, floor };
}
