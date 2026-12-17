// Dev-only: node tools/bench.mjs — runs tools/bench.html variants, prints ms/frame.
import puppeteer from 'puppeteer';
const BASE = process.env.BASE || 'http://localhost:8517';
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
for (const v of (process.env.VARIANTS || 'car=old,car=new,car=old&shadows=0,car=new&shadows=0,car=new&mat=std').split(',')) {
  const page = await browser.newPage();
  page.on('pageerror', e => console.error(v, e.message));
  await page.goto(`${BASE}/tools/bench.html?${v}`);
  await page.waitForFunction('window.result', { timeout: 120000 });
  console.log(v.padEnd(24), JSON.stringify(await page.evaluate(() => window.result)));
  await page.close();
}
await browser.close();
