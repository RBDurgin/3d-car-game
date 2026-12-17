// Dev-only: load the real game headless, confirm no errors and that the buildCar
// contract the engine animates against is intact. Requires server on :8517.
import puppeteer from 'puppeteer';
const BASE = process.env.BASE || 'http://localhost:8517';
const errors = [];
const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => {
  if (m.type() === 'error' && !/favicon|Failed to load resource/i.test(m.text())) errors.push('console: ' + m.text());
});
await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
await page.waitForFunction('window.__vc && window.__vc.player', { timeout: 15000 });
// The game boots into the car-select showroom: cycle to another style (rebuilds
// the player car) and confirm, like a player would, before checking the contract.
const sel = await page.evaluate(() => {
  const vc = window.__vc;
  const boot = vc.state;
  vc.setPlayerStyle(2);
  const styled = vc.carStyles[vc.styleIdx].id;
  vc.confirmSelect();
  return { boot, styled, after: vc.state };
});
const info = await page.evaluate(() => {
  const p = window.__vc.player;
  const ai = window.__vc.ais?.[0];
  return {
    state: window.__vc.state,
    playerWheels: p.wheels?.length,
    playerPivots: p.frontPivots?.length,
    playerHasBody: !!p.body,
    aiWheels: ai?.wheels?.length,
    entrants: window.__vc.entrants?.length,
  };
});
console.log('errors:', errors.length ? errors : 'none');
console.log('select:', JSON.stringify(sel));
console.log('contract:', JSON.stringify(info));
const ok = errors.length === 0 && info.playerWheels === 4 && info.playerPivots === 2
  && info.playerHasBody && info.aiWheels === 4
  && sel.boot === 'select' && sel.styled === 'apex' && sel.after === 'countdown';
console.log(ok ? 'GAME OK ✓' : 'GAME PROBLEM ✗');
await browser.close();
process.exit(ok ? 0 : 1);
