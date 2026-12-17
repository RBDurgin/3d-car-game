// Dev-only: race headless for a few seconds and report per-car mesh/triangle
// counts, frame rate, wheel-spin vs caliper behaviour and the overheat floor drop.
// Requires a server (BASE, default :8517). Usage: node tools/carstats.mjs
import puppeteer from 'puppeteer';
const BASE = process.env.BASE || 'http://localhost:8517';
const errors = [];
const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
await page.setViewport({ width: 960, height: 540 });
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource/i.test(m.text())) errors.push(m.text()); });
await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
await page.waitForFunction('window.__vc && window.__vc.player', { timeout: 20000 });

const styles = await page.evaluate(() => window.__vc.carStyles.map(s => s.id));
const perStyle = {};
for (let i = 0; i < styles.length; i++) {
  perStyle[styles[i]] = await page.evaluate(i => {
    const vc = window.__vc; vc.setPlayerStyle(i);
    let meshes = 0, tris = 0;
    vc.player.group.traverse(o => {
      if (!o.isMesh) return;
      meshes++;
      const g = o.geometry;
      tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    });
    const hubs = vc.player.wheels.map(w => { const p = w.parent.position; return [p.x, p.y, p.z].map(v => +v.toFixed(2)); });
    return { meshes, tris: Math.round(tris), hubs };
  }, i);
}
await page.evaluate(() => { window.__vc.setPlayerStyle(0); window.__vc.confirmSelect(); });
await page.waitForFunction('window.__vc.state === "racing"', { timeout: 240000 });
await page.evaluate(() => { window.__vc.keys.ArrowUp = true; window.__vc.keys.KeyW = true; });
const fps = await page.evaluate(() => new Promise(res => {
  let n = 0; const t0 = performance.now();
  const tick = () => { n++; if (performance.now() - t0 < 5000) requestAnimationFrame(tick); else res(n / ((performance.now() - t0) / 1000)); };
  requestAnimationFrame(tick);
}));
await page.screenshot({ path: new URL('./shots/race.png', import.meta.url).pathname });
const spin = await page.evaluate(() => new Promise(res => {
  const p = window.__vc.player;
  const cal = p.wheels[3].parent.children.find(c => c !== p.wheels[3]);
  const a = [p.wheels[3].children[0].rotation.x, cal.rotation.x];
  setTimeout(() => res({ wheelBefore: a[0], wheelAfter: p.wheels[3].children[0].rotation.x, caliperBefore: a[1], caliperAfter: cal.rotation.x }), 800);
}));
const floor = await page.evaluate(() => new Promise(res => {
  const p = window.__vc.player; p.heat = 99.9; p.boostT = 3;
  setTimeout(() => res({ dropped: p.floorDropped, detached: p.floor.parent !== p.body, y: +p.floor.position.y.toFixed(2) }), 2500);
}));
console.log('errors:', errors.length ? errors : 'none');
for (const [k, v] of Object.entries(perStyle)) console.log(k.padEnd(6), 'meshes', v.meshes, 'tris', v.tris, 'hubs', JSON.stringify(v.hubs));
console.log('fps (swiftshader, 960x540):', fps.toFixed(1));
console.log('spin:', JSON.stringify(spin));
console.log('floor:', JSON.stringify(floor));
await browser.close();
