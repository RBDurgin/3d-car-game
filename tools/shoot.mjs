// Dev-only: render the car from several angles to tools/shots/*.png so the geometry
// can be judged without a real browser. Requires the static server running on :8517
// (python3 -m http.server 8517). Usage: node tools/shoot.mjs
// STYLE=<car style id> shoots that CAR_STYLES body into tools/shots/<style>/.
import puppeteer from 'puppeteer';
import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = process.env.BASE || 'http://localhost:8517';
const STYLE = process.env.STYLE || '';
const OUT = new URL(STYLE ? `./shots/${STYLE}/` : './shots/', import.meta.url);
mkdirSync(OUT, { recursive: true });

// azimuth 0 = tail-on, 180 = nose-on; positive orbits to the car's left.
// azimuth 0 = looking at the nose (+Z face), 180 = looking at the tail (-Z face).
const ANGLES = {
  front34: [32, 16, 8.5],
  front:   [0, 12, 8.5],
  side:    [90, 8, 9],
  rear34:  [210, 16, 8.5],
  rear:    [180, 12, 8.5],
  top:     [210, 55, 9],
};

const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
page.on('pageerror', e => console.error('PAGE ERROR:', e.message));
page.on('console', m => { if (m.type() === 'error') console.error('console:', m.text()); });

await page.goto(`${BASE}/tools/preview.html${STYLE ? `?style=${STYLE}` : ''}`,
  { waitUntil: 'networkidle0' });
await page.waitForFunction('window.__ready === true', { timeout: 15000 });

for (const [name, [az, el, dist]] of Object.entries(ANGLES)) {
  const dataUrl = await page.evaluate((a, e, d) => window.shoot(a, e, d), az, el, dist);
  const b64 = dataUrl.split(',')[1];
  const buf = Buffer.from(b64, 'base64');
  writeFileSync(new URL(`${name}.png`, OUT), buf);
  // crude non-blank check: report unique-ish byte size
  console.log(name.padEnd(8), `${buf.length} bytes`);
}

await browser.close();
console.log('done ->', OUT.pathname);
