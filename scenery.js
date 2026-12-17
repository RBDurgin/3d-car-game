// Static scenery: road ribbon, start line, ground, trees, skyline, grandstand and
// sponsor billboards. Builders run in a fixed order because they share the seeded-in-tests
// Math.random stream and scene draw order. `deps` is { scene, canvasTexture, noise },
// supplied by game.js (they need its renderer).

import * as THREE from 'three';
import { ROAD_HALF, N, trackLen, samples, tangents, lefts } from './track.js';

function buildRoad({ scene, canvasTexture, noise }) {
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
function buildStartLine({ scene, canvasTexture, noise }) {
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

function buildGround({ scene, canvasTexture, noise }) {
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

// Trees (instanced), kept clear of the road.
function buildTrees({ scene, canvasTexture, noise }) {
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

// Distant mountains + a few clouds.
function buildSkyline({ scene, canvasTexture, noise }) {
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

// Grandstand by the start line.
function buildGrandstand({ scene, canvasTexture, noise }) {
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

// Sponsor billboards along the straights. CDA ("Charles' Discount Auto") is
// the main sponsor, so it shows up twice as often as the filler brands.
function buildBillboards({ scene, canvasTexture, noise }) {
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

export function buildScenery(deps) {
  buildRoad(deps);
  buildStartLine(deps);
  buildGround(deps);
  buildTrees(deps);
  buildSkyline(deps);
  buildGrandstand(deps);
  buildBillboards(deps);
}
