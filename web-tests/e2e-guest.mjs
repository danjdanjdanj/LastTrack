// Host adds a player without a phone (a guest) and picks their songs.
// Usage: NO_REALTIME=1 node web-tests/e2e-guest.mjs   (local `supabase start` running)
// player needs an Apple ID, so a stand-in with the same API (configure, authorize,
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const WEB = path.join(ROOT, 'web');
const DB = process.env.SUPABASE_DB_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const SHOTS = process.env.SHOTS_DIR || null;

const out = execFileSync('npx', ['-y', 'supabase@2.20.12', 'status', '-o', 'env'], { cwd: ROOT, encoding: 'utf8' });
const env = Object.fromEntries(out.split('\n').filter((l) => l.includes('=')).map((l) => {
  const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')];
}));
const psql = (sql) => execFileSync('psql', [DB, '-At', '-c', sql], { encoding: 'utf8' }).trim();

const cfgJs = `window.LAST_TRACK_CONFIG = ${JSON.stringify({ supabaseUrl: env.API_URL, supabaseAnonKey: env.ANON_KEY, catalog: 'mock', realtime: !process.env.NO_REALTIME, pollMs: process.env.NO_REALTIME ? 700 : 10000 })};`;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = await new Promise((resolve) => {
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/config.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(cfgJs); }
    const file = path.join(WEB, path.normalize(u.pathname));
    if (!file.startsWith(WEB) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  s.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();

const errors = [];
const newPage = async (label) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  return page;
};
async function pick(page, term, count) {
  for (let i = 0; i < count; i++) {
    const before = await page.locator('#mine > li .art').count();
    await page.fill('#search', term);
    await page.waitForFunction((t) => { const r = [...document.querySelectorAll('#results li')]; return r.length && r.every((li) => li.textContent.includes(t)); }, term);
    await page.locator('#results button:not([disabled])').first().click();
    await page.waitForFunction((n) => document.querySelectorAll('#mine > li .art').length > n, before);
  }
}
const titles = (page) => page.$$eval('#mine > li b', (els) => els.map((e) => e.textContent));

try {
  const host = await newPage('host');
  await host.goto(`${base}/host.html`);
  await host.fill('#nick', 'Emma');
  await host.check('input[name=quota][value="3"]');
  await host.check('input[name=catmode][value=use]');
  await host.check('input[data-cat-index="1"]'); // A cover version
  await host.click('button[type=submit]');
  await host.waitForSelector('#search');
  const code = (await host.textContent('.code')).trim();
  // First-time guide: shown once, dismissed for good on this device, reopenable.
  assert.match(await host.textContent('#guide'), /Running the game/);
  if (SHOTS) await host.screenshot({ path: path.join(SHOTS, 'guide-host.png') });
  await host.click('[data-action=dismissGuide]');
  await host.waitForFunction(() => !document.querySelector('#guide'));
  await host.reload();
  await host.waitForSelector('#search');
  assert.equal(await host.$('#guide'), null, 'stays dismissed after reload');
  await host.click('[data-action=openGuide]');
  await host.waitForSelector('#guide');
  await host.click('[data-action=dismissGuide]');
  await host.waitForFunction(() => !document.querySelector('#guide'));
  await pick(host, 'Ruel', 3);
  await host.check('#mine > li:nth-child(1) input[data-cat=c1]');
  const emmaPicks = await titles(host);

  // Add Tezza (no phone) and pick her songs on the host's phone.
  await host.fill('#guestName', 'Tezza');
  await host.click('#addGuestForm button[type=submit]');
  await host.waitForFunction(() => document.body.textContent.includes('Picking for Tezza'));
  assert.equal(await host.locator('#mine > li .art').count(), 0, "Tezza starts with no picks");
  assert.equal(await host.$('.invite'), null, 'invite card hidden while picking for a guest');
  await pick(host, 'Vance Joy', 3);
  await host.waitForFunction(() => document.querySelectorAll('#mine > li:nth-child(1) input[data-cat=c1]:not([disabled])').length === 1);
  await host.check('#mine > li:nth-child(1) input[data-cat=c1]');
  await host.waitForFunction(() => document.querySelector('#mine > li:nth-child(1) input[data-cat=c1]').checked && !document.querySelector('#mine > li:nth-child(1) input[data-cat=c1]').disabled);
  const tezzaPicks = await titles(host);
  assert.equal(tezzaPicks.length, 3);
  await host.waitForFunction(() => /Tezza\s*added by host\s*3\/3 ✓/.test(document.querySelector('#players').textContent));
  if (SHOTS) await host.screenshot({ path: path.join(SHOTS, 'guest-1-picking.png'), fullPage: true });

  // Back to the host's own picks: unchanged.
  await host.click('[data-action=pickForSelf]');
  await host.waitForFunction(() => !document.body.textContent.includes('Picking for Tezza') && document.querySelector('.invite'));
  await host.waitForFunction((n) => document.querySelectorAll('#mine > li .art').length === n, 3);
  assert.deepEqual(await titles(host), emmaPicks, "host's own picks untouched");

  // Tim joins and sees Tezza in the list, marked as added by the host.
  const tim = await newPage('tim');
  await tim.goto(`${base}/index.html?code=${code}`);
  await tim.fill('#nick', 'Tim');
  await tim.click('button[type=submit]');
  await tim.waitForSelector('#search');
  const timGuide = await tim.textContent('#guide');
  assert.match(timGuide, /How to play/);
  assert.match(timGuide, /Pick 3/);
  assert.match(timGuide, /Tick the boxes/, 'mentions categories when the game has them');
  if (SHOTS) await tim.screenshot({ path: path.join(SHOTS, 'guide-player.png') });
  await tim.waitForFunction(() => /Tezza\s*added by host/.test(document.querySelector('#players').textContent));
  assert.equal(await tim.$('[data-action=pickFor]'), null, 'players cannot pick for guests');
  await pick(tim, 'Thelma Plum', 3);
  await tim.check('#mine > li:nth-child(1) input[data-cat=c1]');

  // Reopen Tezza's picks from the list: still hers.
  await host.click('[data-action=pickFor]');
  await host.waitForFunction(() => document.body.textContent.includes('Picking for Tezza'));
  await host.waitForFunction((n) => document.querySelectorAll('#mine > li .art').length === n, 3);
  assert.deepEqual(await titles(host), tezzaPicks);

  // GO while picking for Tezza: host drops back to the game, Tezza's songs are in the shuffle.
  await host.waitForFunction(() => document.querySelector('#goHint').textContent.includes('Everyone is ready'));
  await host.click('#go');
  await host.waitForSelector('#stage .card');
  const roomId = psql(`select id from private.rooms where code='${code}'`);
  const owners = psql(`select p.nickname || '|' || (p.user_id is null)::text || '|' || n.title from private.queue_entries q join private.nominations n on n.id=q.nomination_id join private.participants p on p.id=n.participant_id where q.room_id='${roomId}' order by q.position`).split('\n');
  assert.equal(owners.length, 9);
  const tezzaRows = owners.filter((o) => o.startsWith('Tezza|'));
  assert.equal(tezzaRows.length, 3, "Tezza's 3 songs are in the shuffle");
  for (const t of tezzaPicks) assert.ok(tezzaRows.some((r) => r.endsWith(`|${t}`)), `${t} is Tezza's`);
  assert.match(await host.textContent('#board'), /Tezza\s*0\/3\s*IN/);
  // Tim loses his page mid-game and opens the link again on a "new phone".
  const tim2 = await newPage('tim-new-phone');
  await tim2.goto(`${base}/index.html?code=${code}`);
  await tim2.fill('#nick', 'Tim');
  await tim2.click('button[type=submit]');
  await tim2.waitForFunction(() => document.body.textContent.includes('This game has started'));
  assert.match(await tim2.textContent('#app'), /Tim/);
  assert.doesNotMatch(await tim2.textContent('.list'), /Emma|Tezza/, 'host and guests are not offered');
  await tim2.click('[data-action=rejoinAs]');
  await tim2.waitForFunction(() => document.body.textContent.includes('Asking the host'));
  await host.waitForSelector('#rejoinArea [data-action=allowRejoin]');
  assert.match(await host.textContent('#rejoinArea'), /Tim wants to rejoin/);
  await host.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  assert.ok(await host.locator('#rejoinArea [data-action=allowRejoin]').isVisible(), 'prompt visible even when scrolled down');
  if (SHOTS) await host.screenshot({ path: path.join(SHOTS, 'rejoin-host.png') });
  await host.click('#rejoinArea [data-action=allowRejoin]');
  await tim2.waitForSelector('#board', { timeout: 10000 });
  assert.match(await tim2.textContent('#board'), /Tim\s*you/, 'back in his own seat');
  await host.waitForFunction(() => !document.querySelector('#rejoinArea [data-action=allowRejoin]'));

  assert.deepEqual(errors, [], 'no page errors');
  console.log(`GUEST PASS: Tezza added and picked for, code ${code}`);
} finally {
  await browser.close();
  server.close();
}
