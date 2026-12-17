// Dev-only regression harness. Loads the real game headless with a seeded
// Math.random and a fake clock (fixed 60 Hz steps), drives scripted scenarios
// through window.__vc, and compares the results to tools/golden.json.
//
//   node tools/regress.mjs            compare against golden (exit 1 on any diff)
//   node tools/regress.mjs --update   record a new golden (do this on a known-good tree)
//   node tools/regress.mjs --quick    skip the full-race scenario (3 laps on autopilot, ~20 s)
//   node tools/regress.mjs --only=NAME[,NAME]   run just those scenarios
//
// GOLDEN=<file> picks another golden if renders ever diverge per Chromium/SwiftShader build.
// Starts its own `python3 -m http.server` on :8517 when nothing is serving there.
// Outputs: tools/regress-out/<scenario>.png (latest renders, for eyeballing).
import puppeteer from 'puppeteer';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';

const BASE = process.env.BASE || 'http://localhost:8517';
const GOLDEN = new URL('./' + (process.env.GOLDEN || 'golden.json'), import.meta.url);
const OUT = new URL('./regress-out/', import.meta.url);
const argv = process.argv.slice(2);
const UPDATE = argv.includes('--update');
const FULL = !argv.includes('--quick');
const ONLY = (argv.find(a => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
mkdirSync(OUT, { recursive: true });

// ---- server -----------------------------------------------------------------
let server = null;
async function ensureServer() {
  try { if ((await fetch(BASE + '/index.html')).ok) return; } catch { /* not up */ }
  const root = new URL('..', import.meta.url).pathname;
  server = spawn('python3', ['-m', 'http.server', '8517'], { cwd: root, stdio: 'ignore' });
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 200));
    try { if ((await fetch(BASE + '/index.html')).ok) return; } catch { /* retry */ }
  }
  throw new Error('could not start a static server on :8517');
}

// ---- page-side harness (runs before the game's own scripts) ------------------
function installHarness() {
  // the chosen car style persists in localStorage; start every scenario from a clean slate
  try { localStorage.clear(); } catch { /* blocked */ }
  // seeded RNG so scenery, items and AI jitter are reproducible
  let s = 0x9e3779b9;
  Math.random = () => {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // fake clock: the game only advances when the test steps it
  let T = 1000, queue = [];
  performance.now = () => T;
  Date.now = () => 1.7e12 + T;
  window.requestAnimationFrame = cb => { queue.push(cb); return queue.length; };
  window.cancelAnimationFrame = () => {};
  window.__step = (n = 1, skipAll = false) => {
    for (let i = 0; i < n; i++) {
      window.__skipDraw = skipAll || i < n - 1;   // only the last frame of a batch reaches the GPU (SwiftShader is slow)
      T += 1000 / 60;
      const q = queue; queue = [];
      for (const cb of q) cb(T);
    }
    window.__skipDraw = false;
  };
  // draw-call counter (a cheap fingerprint of scene content)
  window.__draws = 0;
  for (const C of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) {
    if (!C) continue;
    for (const fn of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced']) {
      const orig = C.prototype[fn];
      C.prototype[fn] = function (...a) {
        if (window.__skipDraw) return undefined;
        window.__draws++; return orig.apply(this, a);
      };
    }
  }
  // geometry + material fingerprints: buffer uploads (order-independent sum) and every
  // uniform value of the last frame (catches colour/material/transform changes the
  // coarse render grid can't see, e.g. a few trees changing colour)
  window.__geom = 0; window.__uh = 0;
  const mix = (h, v) => (Math.imul(h ^ (Math.round(v * 1000) | 0), 0x01000193) + 0x9e3779b9) | 0;
  for (const C of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) {
    if (!C) continue;
    const bd = C.prototype.bufferData;
    C.prototype.bufferData = function (target, data, ...r) {
      if (data && data.length !== undefined) {
        let h = data.length | 0;
        const step = Math.max(1, Math.floor(data.length / 4096));
        for (let i = 0; i < data.length; i += step) h = mix(h, data[i]);
        window.__geom = (window.__geom + h) | 0;
      }
      return bd.call(this, target, data, ...r);
    };
    for (const fn of Object.getOwnPropertyNames(C.prototype).filter(n => /^uniform/.test(n))) {
      const orig = C.prototype[fn];
      C.prototype[fn] = function (loc, ...a) {
        let h = window.__uh;
        for (const x of a.flat()) if (typeof x === 'number') h = mix(h, x);
        window.__uh = h;
        return orig.call(this, loc, ...a);
      };
    }
  }
  // autopilot: steer toward a sample ahead of the car, lift off in tight bends
  window.__drive = (frames, opts = {}) => {
    const vc = window.__vc, p = vc.player, N = vc.N, k = vc.keys;
    const look = opts.look ?? 9;
    let f = 0;
    for (; f < frames; f++) {
      if (opts.until && opts.until()) break;
      const tgt = vc.samples[(p.trackIdx + look) % N];
      const dx = tgt.x - p.pos.x, dz = tgt.z - p.pos.z;
      const side = dx * Math.cos(p.heading) - dz * Math.sin(p.heading);   // + = target is to the left
      k.KeyA = side > 0.8; k.KeyD = side < -0.8;
      k.KeyW = opts.throttle ?? true; k.KeyS = false;
      if (opts.each) opts.each(f);
      window.__step(1, true);
    }
    k.KeyA = k.KeyD = k.KeyW = k.KeyS = false;
    return f;
  };
}

// What it guards: track/item layout, player physics + lap counting + results, AI progress,
// weather presets x car styles, overheat, pickups/cones/slicks, draw calls, geometry/uniform
// hashes, HUD text, and a coarse render grid. Golden is local (tools/ is gitignored):
// re-record with --update only after confirming a diff is intended.

// ---- state snapshot -----------------------------------------------------------
function snapshotFn() {
  const vc = window.__vc;
  const r = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
  const v3 = v => [r(v.x), r(v.y), r(v.z)];
  const p = vc.player;
  let h = 0;   // checksum of the track centerline
  for (const s of vc.samples) h = (h * 31 + Math.round(s.x * 100) + 7 * Math.round(s.z * 100)) % 1e9;
  const ranked = [...vc.entrants].sort((a, b) => b.progress - a.progress).map(c => c.name);
  const draws0 = window.__draws;
  window.__uh = 0;
  window.__step(1);
  return {
    state: vc.state, weather: vc.weather, round: vc.champRound,
    style: vc.carStyles[vc.styleIdx].id,
    track: { N: vc.N, len: r(vc.trackLen), hash: h },
    items: {
      pickups: vc.pickups.length, slicks: vc.slicks.length, cones: vc.cones.length,
      activePickups: vc.pickups.filter(x => x.active).length,
      knockedCones: vc.cones.filter(x => x.knocked).length,
    },
    player: {
      pos: v3(p.pos), vel: v3(p.vel), heading: r(p.heading), idx: p.trackIdx, lat: r(p.lateral),
      lap: p.lap, progress: r(p.progress, 4), nitro: p.nitro, heat: r(p.heat),
      finished: p.finished, overheated: p.overheated, floorDropped: p.floorDropped,
      champPoints: p.champPoints,
    },
    ais: vc.ais.map(a => ({ name: a.name, lap: a.lap, progress: r(a.progress, 4), finished: a.finished })),
    ranked,
    drawCalls: window.__draws - draws0,
    geomHash: window.__geom, uniformHash: window.__uh,
  };
}

// 16x9 average-colour grid of a PNG, so renders can be compared with a tolerance.
async function colourGrid(browser, png) {
  const pg = await browser.newPage();
  const grid = await pg.evaluate(async b64 => {
    const bin = atob(b64), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    const blob = new Blob([u8], { type: 'image/png' });
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas'); c.width = 16; c.height = 9;
    const g = c.getContext('2d'); g.drawImage(bmp, 0, 0, 16, 9);
    return [...g.getImageData(0, 0, 16, 9).data].filter((_, i) => i % 4 !== 3);
  }, Buffer.from(png).toString('base64'));
  await pg.close();
  return grid;
}

// ---- scenarios ----------------------------------------------------------------
// Each gets a fresh page. `run(page)` drives it and returns an array of
// [checkpointName, snapshot] pairs; a screenshot is taken at the end.
const toRacing = () => {
  window.__step(1, true);
  let g = 0;
  while (window.__vc.state !== 'racing' && g++ < 600) window.__step(1, true);
  return window.__vc.state;
};

const SCENARIOS = {
  boot: async page => {
    await page.evaluate(() => window.__step(30));
    return [['select', await page.evaluate(snapshotFn)]];
  },
  // one race per weather preset, each with a different car style
  ...Object.fromEntries([[1, 0], [2, 1], [3, 2], [4, 3], [1, 4]].map(([round, style], n) => [
    `drive-r${round}-s${style}`, async page => {
      await page.evaluate((round, style) => {
        const vc = window.__vc;
        window.__step(5);
        vc.setPlayerStyle(style);
        vc.confirmSelect();
        for (let i = 1; i < round; i++) vc.nextRaceOrSeason();
      }, round, style);
      const out = [];
      out.push(['countdown', await page.evaluate(snapshotFn)]);
      await page.evaluate(toRacing);
      out.push(['go', await page.evaluate(snapshotFn)]);
      await page.evaluate(() => {
        const vc = window.__vc;
        vc.player.nitro = 2;
        window.__drive(420, {
          each(f) {
            if (f === 60 || f === 240) window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftLeft' }));
            vc.keys.Space = f > 300 && f < 312;
          },
        });
        vc.keys.Space = false;
      });
      out.push(['after-420-frames', await page.evaluate(snapshotFn)]);
      return out;
    },
  ])),
  items: async page => {
    await page.evaluate(() => {
      const vc = window.__vc;
      window.__step(5); vc.confirmSelect();
    });
    await page.evaluate(toRacing);
    const out = [];
    // pickup: stand on one, nitro should tick up and the pickup deactivate
    out.push(['pickup', await page.evaluate(() => {
      const vc = window.__vc, p = vc.player;
      p.nitro = 0;
      p.pos.copy(vc.pickups[0].mesh.position); p.pos.y = 0;
      window.__step(3);
      return { nitro: p.nitro, active: vc.pickups[0].active };
    })]);
    // cone: drive through one at speed, it must be knocked
    out.push(['cone', await page.evaluate(() => {
      const vc = window.__vc, p = vc.player, c = vc.cones[0];
      p.pos.copy(c.mesh.position); p.pos.y = 0;
      p.vel.set(0, 0, 0); p.vel.x = 12;
      window.__step(3);
      return { knocked: c.knocked };
    })]);
    // slick: sit on one, slickT must engage
    out.push(['slick', await page.evaluate(() => {
      const vc = window.__vc, p = vc.player, s = vc.slicks[0];
      p.pos.set(s.pos.x, 0, s.pos.z);
      window.__step(2);
      return { slickT: Math.round(p.slickT * 100) / 100 };
    })]);
    return out;
  },
  overheat: async page => {
    await page.evaluate(() => { window.__step(5); window.__vc.confirmSelect(); });
    await page.evaluate(toRacing);
    await page.evaluate(() => {
      const vc = window.__vc;
      window.__drive(60, {});
      vc.player.nitro = 3;
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftLeft' }));
      vc.player.heat = 1e6;
      window.__drive(90, {});
    });
    return [['after-overheat', await page.evaluate(snapshotFn)]];
  },
  // opt-in: full 3-lap race on autopilot (lap counting, checkpoint, results, championship)
  ...(FULL ? {
    'full-race': async page => {
      await page.evaluate(() => { window.__step(5); window.__vc.confirmSelect(); });
      await page.evaluate(toRacing);
      const frames = await page.evaluate(() => {
        const vc = window.__vc;
        return window.__drive(30000, { until: () => vc.state === 'finished' });
      });
      const snap = await page.evaluate(snapshotFn);
      snap.framesToFinish = frames;
      snap.resultsShown = await page.evaluate(() => getComputedStyle(document.getElementById('results') || document.body).display !== 'none');
      return [['finished', snap]];
    },
  } : {}),
};

// ---- compare ------------------------------------------------------------------
function diff(a, b, path, out, tol = 1e-3) {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Math.abs(a - b) > tol + 1e-6 * Math.abs(b)) out.push(`${path}: ${b} -> ${a}`);
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}: length ${b.length} -> ${a.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], `${path}[${i}]`, out, tol);
  } else if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], `${path}.${k}`, out, tol);
  } else if (a !== b) out.push(`${path}: ${JSON.stringify(b)} -> ${JSON.stringify(a)}`);
}

// ---- main ---------------------------------------------------------------------
await ensureServer();
const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const golden = existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, 'utf8')) : {};
const result = {};
const failures = [];
const names = Object.keys(SCENARIOS).filter(n => !ONLY.length || ONLY.includes(n));

for (const name of names) {
  const t0 = Date.now();
  const errors = [];
  const page = await browser.newPage();
  await page.setViewport({ width: 480, height: 270, deviceScaleFactor: 1 });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => {
    if (['error', 'warning'].includes(m.type()) && !/favicon|Failed to load resource|GPU stall|swiftshader/i.test(m.text()))
      errors.push(`console.${m.type()}: ${m.text()}`);
  });
  await page.evaluateOnNewDocument(installHarness);
  await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
  await page.waitForFunction('window.__vc && window.__vc.player && window.__step', { timeout: 20000 });
  // the module awaits preloadCarModels() before its first rAF; give it a few steps
  await page.evaluate(() => window.__step(2));

  let checkpoints;
  try { checkpoints = await SCENARIOS[name](page); }
  catch (e) { failures.push(`${name}: scenario threw: ${e.message}`); await page.close(); continue; }
  // Read the WebGL canvas in the same task that renders it: a compositor screenshot
  // can catch a cleared drawing buffer and made the render check flaky.
  const b64 = await page.evaluate(() => {
    window.__step(1);
    return document.querySelector('canvas').toDataURL('image/png').split(',')[1];
  });
  const png = Buffer.from(b64, 'base64');
  writeFileSync(new URL(`${name}.png`, OUT), png);
  // "GO!" is cleared by a real setTimeout, so it races the fake clock: strip it
  const hud = await page.evaluate(() => document.body.innerText.replace(/\bGO!/g, '').replace(/\s+/g, ' ').trim());
  result[name] = { checkpoints: Object.fromEntries(checkpoints), hud, grid: await colourGrid(browser, png), errors };

  if (errors.length) failures.push(`${name}: runtime errors:\n    ${errors.join('\n    ')}`);
  if (!UPDATE) {
    const g = golden[name];
    if (!g) failures.push(`${name}: no golden recorded (run with --update)`);
    else {
      const d = [];
      diff(result[name].checkpoints, g.checkpoints, name, d);
      if (result[name].hud !== g.hud) d.push(`${name}: HUD text changed: ${JSON.stringify(g.hud)} -> ${JSON.stringify(result[name].hud)}`);
      const gridMax = Math.max(...result[name].grid.map((v, i) => Math.abs(v - g.grid[i])));
      if (gridMax > 8) d.push(`${name}: render differs (max colour-grid delta ${gridMax} > 8; see tools/regress-out/${name}.png)`);
      if (d.length) failures.push(...d.slice(0, 12), ...(d.length > 12 ? [`${name}: …and ${d.length - 12} more`] : []));
    }
  }
  console.log(`${name.padEnd(16)} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await page.close();
}
await browser.close();
if (server) server.kill();
// Always leave the fresh results next to the PNGs so CI can upload them as a ready-to-commit golden.
writeFileSync(new URL('golden.candidate.json', OUT), JSON.stringify(result, null, 1));

if (UPDATE) {
  const merged = { ...golden, ...result };
  writeFileSync(GOLDEN, JSON.stringify(merged, null, 1));
  console.log(`golden updated for: ${names.join(', ')}`);
  process.exit(failures.length ? 1 : 0);
}
if (failures.length) {
  console.log('\nREGRESSION ✗\n  ' + failures.join('\n  '));
  process.exit(1);
}
console.log('\nREGRESSION OK ✓');
