// Powerups & hazards. Like everything else, items live in track coordinates: a sample
// index plus a lateral offset. Nitro pickups grant boost charges (Shift to fire), oil
// slicks kill grip, and cone clusters at corner edges are knockable clutter.

import * as THREE from 'three';
import { ROAD_HALF, N, tangents, samples, lefts } from './track.js';

// deps: { scene, canvasTexture, blip, NITRO_MAX }. Placement consumes Math.random, so
// call it at the point in load order where the items should be laid out.
export function createItems({ scene, canvasTexture, blip, NITRO_MAX }) {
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

  function reset() {
    for (const pk of pickups) { pk.active = true; pk.respawnT = 0; pk.mesh.visible = true; }
    for (const c of cones) {
      c.knocked = false;
      c.vel.set(0, 0, 0);
      c.mesh.position.copy(c.home);
      c.mesh.rotation.set(0, 0, 0);
    }
  }

  function knockCone(c, vx, vz) {
    c.knocked = true;
    c.vel.set(vx * 0.5, 4 + Math.random() * 2.5, vz * 0.5);
    c.rotVel.set((Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10, (Math.random() - 0.5) * 10);
    blip(190, 60, 0.12, 'square', 0.05);
  }

  let itemBobT = 0;
  function update(dt, p, ais, racing) {
    itemBobT += dt;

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

  return { pickups, slicks, cones, reset, update };
}
