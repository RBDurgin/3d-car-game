// Geometry toolkit for the procedural cars: monotone-cubic interpolation, lofted bodies
// (makeLoft), surface-hugging decals (patch/stick), the merging Kit, and small primitive
// builders. Pure geometry: no materials, no styles. See car.js for how they are used.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const PI = Math.PI;

// ---------------------------------------------------------------- math helpers
// Monotone cubic (Fritsch–Carlson) interpolation: smooth, but never overshoots
// between control values, so a loft can't bulge past the stations it was given.
export function monotone(xs, ys) {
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
export function stick(kit, key, L, z, a, geo, { mode = 'phi', off = 0, sym = true, s = [1, 1, 1] } = {}) {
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

export class Kit {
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
export function rod(a, b, r, seg = 8) {
  const A = new THREE.Vector3(...a), B = new THREE.Vector3(...b);
  const len = A.distanceTo(B);
  const g = new THREE.CylinderGeometry(r, r, len, seg, 1, true);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(_up, B.clone().sub(A).normalize()));
  g.translate((A.x + B.x) / 2, (A.y + B.y) / 2, (A.z + B.z) / 2);
  return g;
}

// Tube through points with rounded (quadratic) bends of radius `bend` at each corner.
export function bentTube(pts, r, bend = 0.12, radial = 8) {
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
export function slab(w, h, d, r = 0.03, bevel = 0.01) {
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
export function airfoil(span, chord, thick, camber = 0.02) {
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
export function fin(pts, t, bevel = 0.012) {
  const s = new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y)));
  const g = new THREE.ExtrudeGeometry(s, {
    depth: t, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, curveSegments: 6,
  });
  g.rotateY(-PI / 2);        // shape x → world z, extrusion → −X
  g.translate(t / 2, 0, 0);
  return g;
}

// Round lamp lens facing +Z with a chrome bezel ring.
export function roundLamp(kit, key, x, y, z, r, { sym = true, rx = 0 } = {}) {
  const lens = new THREE.SphereGeometry(r, 16, 8, 0, 2 * PI, 0, PI * 0.32);
  lens.rotateX(PI / 2);
  lens.translate(0, 0, -r * Math.cos(PI * 0.32));
  kit.add(key, lens, { p: [x, y, z], r: [rx, 0, 0], sym });
  kit.add('chrome', new THREE.TorusGeometry(r * 0.98, r * 0.1, 6, 20), { p: [x, y, z - 0.005], r: [rx, 0, 0], sym });
}

export function mirror(kit, key, x, y, z, rotY) {
  const arm = new THREE.BoxGeometry(0.16, 0.025, 0.05);
  kit.add('trim', arm, { p: [x - 0.08, y - 0.04, z], sym: true });
  const head = new THREE.SphereGeometry(0.1, 14, 10);
  kit.add(key, head, { p: [x + 0.02, y, z - 0.03], s: [0.75, 0.55, 0.62], r: [0, rotY, 0], sym: true });
  kit.add('glass', new THREE.CircleGeometry(0.065, 14), { p: [x + 0.03, y, z - 0.085], r: [0, PI, 0], s: [1.05, 0.75, 1], sym: true });
}

// Symmetric patch helper: one patch on the +x side plus its mirror.
export function pp(kit, key, L, z0, z1, a0, a1, opts = {}) {
  kit.add(key, patch(L, z0, z1, a0, a1, opts));
  kit.add(key, patch(L, z0, z1, a0, a1, { ...opts, mirror: true }));
}

// Dark wheel-well core between the arches: what you see past the tyre through an
// arch opening, and the hiding place for the floor pan.
export function wellCore(kit, { top = 0.95, ends = 0.62, len = 1.95, w = 0.74 } = {}) {
  kit.loft(makeLoft([
    { z: -len, w: w - 0.08, t: ends, b: 0.26, n: 6 },
    { z: -1.45, w, t: top, b: 0.24, n: 6 },
    { z: 1.45, w, t: top, b: 0.24, n: 6 },
    { z: len, w: w - 0.08, t: ends, b: 0.26, n: 6 },
  ], { mat: () => 'dark', seg: 16, step: 0.2 }));
}

// Greenhouse stations sit on the beltline: only the upper half of the section
// shows, so its sides lean inward like real tumblehome.
export const gh = (z, w, t, belt, extra = {}) => ({ z, w, t, b: 2 * belt - t, n: 3, ...extra });

// Region-based material for a greenhouse loft.
export function cabinMat({ belt, wsZ, rwZ, sideF, sideR, bPillar = null, roofBand = 0.9, railBand = 0.8 }) {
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
