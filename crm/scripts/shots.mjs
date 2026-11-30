#!/usr/bin/env node
// Screenshots of the Mini App for an issue or a pull request: the site's demo (invented people and toy homes, no server),
// on a phone and on the desk, light and dark. Safe to post anywhere: nothing real is on these screens.
// Needs public/ built (copy-art.mjs, build-web.mjs) and Chrome (installed Chrome, or HUNT_CHROME=<path>).
//   node scripts/shots.mjs money afisha            → shots/<screen>-p<project>-<phone|desk>-<light|dark>.png
//   node scripts/shots.mjs new --project 1 --light  (--light / --dark: one theme only; --phone / --desk: one size only;
//                                                    --en: the app in English, as a browser outside Russia sees it)
// Screens are the route names (today, listings, map, chats, money, afisha, more, orders, basket, …) and `new` (new project).
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const crm = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUB = join(crm, 'public');
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const screens = args.filter((a, i) => !a.startsWith('--') && !['--project', '--out'].includes(args[i - 1]));
if (!screens.length) { console.log('shots: name the screens, for example: node scripts/shots.mjs money afisha'); process.exit(1); }
if (!existsSync(join(PUB, 'app.js')) || !existsSync(join(PUB, 'art', 'regions.json'))) { console.log('shots: build public/ first (scripts/copy-art.mjs, scripts/build-web.mjs)'); process.exit(1); }
const OUT = opt('--out') ?? join(crm, 'shots');
mkdirSync(OUT, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.map': 'application/json', '.woff2': 'font/woff2' };
const web = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = p === '/app' || p === '/app/' ? join(PUB, 'index.html') : normalize(join(PUB, p));
  if (!file.startsWith(PUB + sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => web.listen(0, '127.0.0.1', ok));
const BASE = `http://127.0.0.1:${web.address().port}`;

const demo = JSON.parse(readFileSync(join(PUB, 'demo-home', 'demo.json'), 'utf8'));
const sids = [...new Set(Object.keys(demo).map((k) => (k.match(/[?&]s=(s_[a-z0-9]+)/) ?? [])[1]).filter(Boolean))];
const projects = opt('--project') ? [Number(opt('--project'))] : sids.map((_, i) => i + 1);
const themes = flag('--light') ? ['light'] : flag('--dark') ? ['dark'] : ['light', 'dark'];
const VIEWS = { phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, desk: { viewport: { width: 1440, height: 900 } } };
const views = flag('--phone') ? ['phone'] : flag('--desk') ? ['desk'] : ['phone', 'desk'];

const browser = await chromium.launch(process.env.HUNT_CHROME ? { executablePath: process.env.HUNT_CHROME } : { channel: 'chrome' });
const made = [];
try {
  for (const view of views) for (const theme of themes) {
    // Reduced motion: the typed lines and stickers stand still, so two shots of one screen match.
    const ctx = await browser.newContext({ ...VIEWS[view], locale: flag('--en') ? 'en-US' : 'ru-RU', reducedMotion: 'reduce', colorScheme: theme });
    await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => (/unpkg\.com|openfreemap/.test(r.request().url()) ? r.continue() : r.abort()));
    await ctx.addInitScript((t) => { try { sessionStorage.setItem('hunt.demo', '1'); localStorage.setItem('hunt.theme', t); } catch {} }, theme);
    const page = await ctx.newPage();
    await page.goto(`${BASE}/app#/searches`);
    await page.waitForFunction(() => (document.querySelector('#root')?.textContent ?? '').length > 20, null, { timeout: 15000 });
    for (const n of projects) {
      const sid = sids[n - 1];
      if (!sid) { console.log(`shots: the demo has ${sids.length} projects, not ${n}`); continue; }
      for (const sc of screens) {
        if (sc === 'new' && n !== projects[0]) continue; // the same screen in every project
        await page.evaluate((h) => { location.hash = h; }, sc === 'new' ? '/new' : `/s/${sid}/${sc}`);
        await page.waitForTimeout(sc === 'map' || sc === 'new' ? 2500 : 900);
        const file = join(OUT, `${sc}-p${n}-${view}-${theme}${flag('--en') ? '-en' : ''}.png`);
        await page.screenshot({ path: file });
        made.push(relative(process.cwd(), file));
      }
    }
    await ctx.close();
  }
} finally { await browser.close(); web.close(); }
console.log(made.join('\n'));
