// ---------------------------------------------------------------- cars
// Procedural car builder, factored out of game.js so it can also be rendered in
// isolation by the dev preview harness (tools/preview.html). buildCar() returns
// { group, body, wheels, frontPivots, lightMat, tailMat, floor }; the game animates body
// roll/pitch, wheel spin (tyre radius 0.42) and front-wheel steering against that
// contract, and boosts lightMat/tailMat emissive for night headlights.
//
// CAR_STYLES defines the 5 selectable body styles. Every style keeps the same
// footprint (~1.9 × 4.3 m) and wheel contract (radius 0.42 at x ±0.95, z ±1.45)
// so grid slots, collision spheres and wheel-spin math hold for all of them;
// only the body meshes, lamp positions and the player stat multipliers differ.
import * as THREE from 'three';

// A box whose top face is tapered inward (narrower/shorter) than its base, so the
// silhouette reads as a sloped sports-car form rather than a brick. tx/tz are the
// fraction of the top face's half-extents relative to the base (1 = no taper).
export function taperedBox(w, h, d, tx, tz, topShiftZ = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    if (p.getY(i) > 0) {            // top ring of verts
      p.setX(i, p.getX(i) * tx);
      p.setZ(i, p.getZ(i) * tz + topShiftZ);
    }
  }
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------- style bodies
// Each builder adds body meshes to the `body` group using the shared materials
// { paint, dark, glass, lightMat }. Heading 0 faces +Z, so +Z is the nose.

// Low coupe with rounded shoulders, sloped hood and a rear wing (the original car).
function viperBody(body, { paint, dark, glass }) {
  const sill = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.34, 4.3), paint);
  sill.position.y = 0.34;
  const upper = new THREE.Mesh(taperedBox(1.86, 0.42, 4.1, 0.82, 0.9), paint);
  upper.position.set(0, 0.68, -0.05);
  const hood = new THREE.Mesh(taperedBox(1.62, 0.3, 1.5, 0.7, 0.5, -0.25), paint);
  hood.position.set(0, 0.66, 1.65);
  hood.rotation.x = -0.13;          // slope down toward the nose
  const splitter = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.1, 0.5), dark);
  splitter.position.set(0, 0.3, 2.45);
  const skirtL = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.18, 2.6), dark);
  skirtL.position.set(-0.92, 0.28, 0);
  const skirtR = skirtL.clone(); skirtR.position.x = 0.92;
  body.add(sill, upper, hood, splitter, skirtL, skirtR);

  // Greenhouse: a low paint roof with a tinted glass canopy wrapping the cabin.
  const roof = new THREE.Mesh(taperedBox(1.1, 0.34, 1.45, 0.78, 0.78), paint);
  roof.position.set(0, 1.18, -0.35);
  const canopy = new THREE.Mesh(taperedBox(1.36, 0.46, 2.0, 0.74, 0.7, -0.1), glass);
  canopy.position.set(0, 1.0, 0.15);
  body.add(roof, canopy);

  // Rear wing: low, wide, thin, on two legs.
  const spoiler = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.08, 0.46), paint);
  spoiler.position.set(0, 1.12, -2.05);
  const spoilerLegL = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.32, 0.12), dark);
  spoilerLegL.position.set(-0.72, 0.95, -2.05);
  const spoilerLegR = spoilerLegL.clone();
  spoilerLegR.position.x = 0.72;
  body.add(spoiler, spoilerLegL, spoilerLegR);
}

// Muscle car: long flat hood with a scoop, boxy cabin set well back, ducktail.
function bruteBody(body, { paint, dark, glass }) {
  const sill = new THREE.Mesh(new THREE.BoxGeometry(1.94, 0.38, 4.5), paint);
  sill.position.y = 0.36;
  const upper = new THREE.Mesh(taperedBox(1.9, 0.5, 4.3, 0.92, 0.96), paint);
  upper.position.set(0, 0.75, 0);
  const scoop = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.18, 0.95), dark);
  scoop.position.set(0, 1.05, 1.35);
  const grille = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.3, 0.1), dark);
  grille.position.set(0, 0.55, 2.24);
  body.add(sill, upper, scoop, grille);

  // Cabin sits behind the long hood.
  const canopy = new THREE.Mesh(taperedBox(1.6, 0.42, 1.7, 0.78, 0.7, -0.05), glass);
  canopy.position.set(0, 1.15, -0.75);
  const roof = new THREE.Mesh(taperedBox(1.34, 0.18, 1.25, 0.92, 0.88), paint);
  roof.position.set(0, 1.42, -0.78);
  body.add(canopy, roof);

  // Ducktail spoiler and dual exhausts.
  const tail = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.14, 0.42), paint);
  tail.position.set(0, 1.06, -2.12);
  tail.rotation.x = 0.16;
  body.add(tail);
  const pipeGeo = new THREE.CylinderGeometry(0.09, 0.09, 0.3, 10);
  pipeGeo.rotateX(Math.PI / 2);
  for (const sx of [-0.55, 0.55]) {
    const pipe = new THREE.Mesh(pipeGeo, dark);
    pipe.position.set(sx, 0.32, -2.3);
    body.add(pipe);
  }
}

// Open-wheeler: narrow nose and tub, sidepods, exposed wheels, front + rear wings.
function apexBody(body, { paint, dark, glass }) {
  const tub = new THREE.Mesh(taperedBox(0.95, 0.45, 2.6, 0.85, 0.95), paint);
  tub.position.set(0, 0.5, 0.1);
  const noseGeo = taperedBox(0.85, 1.7, 0.32, 0.5, 0.62);
  noseGeo.rotateX(Math.PI / 2);     // point the tapered face forward: a narrowing nose
  const nose = new THREE.Mesh(noseGeo, paint);
  nose.position.set(0, 0.42, 1.75);
  body.add(tub, nose);

  for (const sx of [-0.7, 0.7]) {   // sidepods hug the tub
    const pod = new THREE.Mesh(taperedBox(0.55, 0.42, 1.7, 0.8, 0.85), dark);
    pod.position.set(sx, 0.48, -0.45);
    body.add(pod);
  }

  // Cockpit surround, driver helmet, and the engine-cover shark fin.
  const rim = new THREE.Mesh(taperedBox(0.72, 0.24, 1.0, 0.8, 0.8), dark);
  rim.position.set(0, 0.82, 0.05);
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 10),
    new THREE.MeshStandardMaterial({ color: 0xe8e8ee, metalness: 0.2, roughness: 0.35 }));
  helmet.position.set(0, 0.98, -0.1);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.1, 0.06), glass);
  visor.position.set(0, 0.99, 0.08);
  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.42, 1.3), paint);
  fin.position.set(0, 0.92, -1.05);
  body.add(rim, helmet, visor, fin);

  // Front wing spans the full width; endplates keep it from reading as a plank.
  const fWing = new THREE.Mesh(new THREE.BoxGeometry(1.85, 0.07, 0.55), paint);
  fWing.position.set(0, 0.28, 2.5);
  body.add(fWing);
  for (const sx of [-0.92, 0.92]) {
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.24, 0.6), dark);
    plate.position.set(sx, 0.36, 2.5);
    body.add(plate);
  }

  // Two-element rear wing on a central pylon.
  const rWingTop = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.07, 0.42), paint);
  rWingTop.position.set(0, 1.14, -2.0);
  const rWingLow = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.06, 0.34), paint);
  rWingLow.position.set(0, 0.94, -2.08);
  const pylon = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.4, 0.16), dark);
  pylon.position.set(0, 0.85, -1.95);
  body.add(rWingTop, rWingLow, pylon);
  for (const sx of [-0.75, 0.75]) {
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.4, 0.5), dark);
    plate.position.set(sx, 1.0, -2.02);
    body.add(plate);
  }
}

// Raised buggy: tall stubby tub, roll cage, fender flares, roof light bar.
function duneBody(body, { paint, dark, glass, lightMat }) {
  const tub = new THREE.Mesh(taperedBox(1.7, 0.55, 3.3, 0.94, 0.96), paint);
  tub.position.set(0, 0.95, -0.1);
  const hood = new THREE.Mesh(taperedBox(1.6, 0.3, 1.0, 0.85, 0.7), paint);
  hood.position.set(0, 1.02, 1.6);
  hood.rotation.x = -0.1;
  const bumperF = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.26, 0.42), dark);
  bumperF.position.set(0, 0.62, 1.95);
  const bumperR = bumperF.clone();
  bumperR.position.set(0, 0.62, -1.85);
  body.add(tub, hood, bumperF, bumperR);

  for (const sz of [1.45, -1.45]) for (const sx of [-0.98, 0.98]) {
    const flare = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.16, 1.15), dark);
    flare.position.set(sx, 0.92, sz);
    body.add(flare);
  }

  // Roll cage: four uprights, roof rails and cross bars, all thin dark boxes.
  const upGeo = new THREE.BoxGeometry(0.09, 0.8, 0.09);
  for (const sz of [0.55, -0.9]) for (const sx of [-0.72, 0.72]) {
    const up = new THREE.Mesh(upGeo, dark);
    up.position.set(sx, 1.6, sz);
    body.add(up);
  }
  for (const sx of [-0.72, 0.72]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.09, 1.55), dark);
    rail.position.set(sx, 1.98, -0.18);
    body.add(rail);
  }
  for (const sz of [0.55, -0.9]) {
    const cross = new THREE.Mesh(new THREE.BoxGeometry(1.44, 0.09, 0.09), dark);
    cross.position.set(0, 1.98, sz);
    body.add(cross);
  }

  const shield = new THREE.Mesh(taperedBox(1.35, 0.6, 0.08, 0.92, 1), glass);
  shield.position.set(0, 1.55, 0.52);
  shield.rotation.x = -0.26;
  body.add(shield);

  // Roof light bar reuses the headlamp material so it glows on night races.
  const bar = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.12, 0.14), lightMat);
  bar.position.set(0, 2.06, 0.55);
  body.add(bar);
}

// Retro streamliner: smooth cigar fuselage, bubble canopy, tail fins, pontoons.
function cometBody(body, { paint, dark, glass }) {
  const fusGeo = new THREE.CapsuleGeometry(0.55, 2.9, 4, 14);
  fusGeo.rotateX(Math.PI / 2);      // capsule axis along Y → lay it along Z
  const fuselage = new THREE.Mesh(fusGeo, paint);
  fuselage.scale.set(1.5, 0.75, 1); // oval cross-section: wide and low
  fuselage.position.set(0, 0.55, 0);
  const canopy = new THREE.Mesh(new THREE.SphereGeometry(0.42, 14, 10), glass);
  canopy.scale.set(1, 0.7, 1.5);
  canopy.position.set(0, 0.95, 0.15);
  body.add(fuselage, canopy);

  // Fendered pontoons over each wheel keep the exposed tyres period-correct.
  for (const sz of [1.45, -1.45]) for (const sx of [-0.9, 0.9]) {
    const pod = new THREE.Mesh(taperedBox(0.42, 0.42, 1.35, 0.7, 0.75), paint);
    pod.position.set(sx, 0.6, sz);
    body.add(pod);
  }

  // Swept tail fins plus a vertical stabiliser.
  for (const sx of [-1, 1]) {
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.07, 0.75), paint);
    fin.position.set(sx * 0.62, 0.85, -1.7);
    fin.rotation.z = sx * 0.5;      // angled up and outward
    body.add(fin);
  }
  const stab = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.55, 0.85), paint);
  stab.position.set(0, 1.05, -1.75);
  body.add(stab);
  const intake = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.5, 10), dark);
  intake.rotation.x = Math.PI / 2;
  intake.position.set(0, 0.72, 1.7);
  body.add(intake);
}

// Selectable styles. `stats` are multipliers applied to the player's physics in
// game.js (baseline 1.0); the AI ignore them, so on AI cars styles are cosmetic.
// `lamps` gives head/tail light positions (mirrored across x) per silhouette.
// `floor` overrides the underbody pan's [width, length, y] where the default slab
// would poke out of the silhouette (raised or rounded bodies); the pan must stay
// hidden inside the body until game.js's overheat FX tears it off.
export const CAR_STYLES = [
  {
    id: 'viper', name: 'VIPER GT', desc: 'Balanced all-rounder',
    stats: { topSpeed: 1.0, accel: 1.0, grip: 1.0, heat: 1.0, offroad: 1.0 },
    lamps: { head: [0.6, 0.52, 2.82], tail: [0.6, 0.6, -2.2] },
    build: viperBody,
  },
  {
    id: 'brute', name: 'BRUTE V8', desc: 'Big engine, loose tail',
    stats: { topSpeed: 1.03, accel: 1.15, grip: 0.88, heat: 1.0, offroad: 1.0 },
    lamps: { head: [0.65, 0.62, 2.24], tail: [0.62, 0.72, -2.26] },
    build: bruteBody,
  },
  {
    id: 'apex', name: 'APEX F1', desc: 'Cornering on rails',
    stats: { topSpeed: 0.94, accel: 1.05, grip: 1.25, heat: 1.0, offroad: 1.0 },
    lamps: { head: [0.25, 0.42, 2.5], tail: [0.25, 0.9, -2.1] },
    build: apexBody,
  },
  {
    id: 'dune', name: 'DUNE RUNNER', desc: 'Grass barely slows it',
    stats: { topSpeed: 0.9, accel: 1.0, grip: 0.95, heat: 1.0, offroad: 2.2 },
    lamps: { head: [0.55, 1.08, 1.98], tail: [0.6, 1.0, -1.82] },
    floor: [1.5, 2.9, 0.6],   // tucked up against the raised tub
    build: duneBody,
  },
  {
    id: 'comet', name: 'COMET', desc: 'Blistering pace, cool-running nitro',
    stats: { topSpeed: 1.12, accel: 0.92, grip: 0.9, heat: 0.6, offroad: 1.0 },
    lamps: { head: [0.28, 0.62, 1.9], tail: [0.3, 0.78, -1.9] },
    floor: [0.95, 2.7, 0.25],   // narrow strip shadowed by the round fuselage
    build: cometBody,
  },
];

export function buildCar(bodyColor, styleId = 'viper') {
  const style = CAR_STYLES.find(s => s.id === styleId) ?? CAR_STYLES[0];
  const group = new THREE.Group();
  const body = new THREE.Group();   // separate so it can roll in corners
  group.add(body);

  // Glossy clearcoat car paint + tinted glass; both reflect scene.environment.
  const paint = new THREE.MeshPhysicalMaterial({
    color: bodyColor, metalness: 0.6, roughness: 0.28,
    clearcoat: 1.0, clearcoatRoughness: 0.15, envMapIntensity: 1.0,
  });
  const dark = new THREE.MeshStandardMaterial({ color: 0x14181f, metalness: 0.3, roughness: 0.55 });
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0x10141c, metalness: 0, roughness: 0.05,
    transparent: true, opacity: 0.55, envMapIntensity: 1.4,
  });
  const lightMat = new THREE.MeshStandardMaterial({ color: 0xfff6cc, emissive: 0xfff0aa, emissiveIntensity: 1.2 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0xff3322, emissive: 0xcc1100, emissiveIntensity: 0.9 });

  style.build(body, { paint, dark, glass, lightMat });

  // Underbody floor pan: normally hidden beneath the car, but in game.js's
  // engine-overheat animation it detaches and clatters onto the road.
  const [fw, fd, fy] = style.floor ?? [1.7, 3.8, 0.12];
  const floor = new THREE.Mesh(new THREE.BoxGeometry(fw, 0.1, fd), dark);
  floor.position.set(0, fy, -0.05);
  floor.userData.home = floor.position.clone();
  body.add(floor);

  for (const sx of [-1, 1]) {
    const [hx, hy, hz] = style.lamps.head;
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.14, 0.06), lightMat);
    head.position.set(sx * hx, hy, hz);
    const [tx, ty, tz] = style.lamps.tail;
    const tail = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.12, 0.06), tailMat);
    tail.position.set(sx * tx, ty, tz);
    body.add(head, tail);
  }

  // Wheels: rounder low-profile tire + brighter alloy rim with spokes.
  const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.34, 24);
  wheelGeo.rotateZ(Math.PI / 2);
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x14141a, roughness: 0.85 });
  const rimGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.36, 16);
  rimGeo.rotateZ(Math.PI / 2);
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xc7ccd4, metalness: 0.9, roughness: 0.25 });
  const spokeGeo = new THREE.BoxGeometry(0.37, 0.07, 0.07);
  const tireGeo = wheelGeo;

  const wheels = [], frontPivots = [];
  for (const [x, z, front] of [[-0.95, 1.45, 1], [0.95, 1.45, 1], [-0.95, -1.45, 0], [0.95, -1.45, 0]]) {
    const wheel = new THREE.Group();
    wheel.add(new THREE.Mesh(tireGeo, wheelMat), new THREE.Mesh(rimGeo, rimMat));
    for (let s = 0; s < 5; s++) {                 // alloy spokes
      const spoke = new THREE.Mesh(spokeGeo, rimMat);
      spoke.rotation.x = (s / 5) * Math.PI;
      wheel.add(spoke);
    }
    wheels.push(wheel);
    if (front) {
      const pivot = new THREE.Group();
      pivot.position.set(x, 0.42, z);
      pivot.add(wheel);
      frontPivots.push(pivot);
      group.add(pivot);
    } else {
      wheel.position.set(x, 0.42, z);
      group.add(wheel);
    }
  }

  group.traverse(o => { if (o.isMesh) o.castShadow = true; });
  return { group, body, wheels, frontPivots, lightMat, tailMat, floor };
}
