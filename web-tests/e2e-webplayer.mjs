// Web playback test: the host page plays songs through MusicKit on the web. Apple's real
// player needs an Apple ID, so a stand-in with the same API (configure, authorize,
// setQueue, play, pause, playback state events) replaces it. Checks: connect step,
// exactly one song queued at a time with autoplay off, reveal only when the song ends,
// outside pauses kept in step, reload recovery, a too-short (preview) ending is refused.
// Usage: NO_REALTIME=1 node web-tests/e2e-webplayer.mjs   (local `supabase start` running)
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

// REVEAL_HOLD=0 runs the real default: the next song starts the moment one ends.
const HOLD = Number(process.env.REVEAL_HOLD ?? 2000);
const cfgJs = `window.LAST_TRACK_CONFIG = ${JSON.stringify({ supabaseUrl: env.API_URL, supabaseAnonKey: env.ANON_KEY, catalog: 'mock', playback: 'musickit', revealHoldMs: HOLD, realtime: !process.env.NO_REALTIME, pollMs: process.env.NO_REALTIME ? 700 : 10000 })};`;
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

// Stand-in for MusicKit on the web. State persists across reloads only for sign-in.
const STUB = () => {
  const listeners = {};
  const fire = (name, e) => (listeners[name] || []).forEach((f) => f(e));
  const mk = window.__mk = { queues: [], plays: 0, autoplay: null, seek: null };
  const inst = {
    isAuthorized: localStorage.getItem('stub-mk-auth') === '1',
    playbackState: 0,
    get autoplayEnabled() { return mk.autoplay; },
    set autoplayEnabled(v) { mk.autoplay = v; },
    async authorize() { this.isAuthorized = true; localStorage.setItem('stub-mk-auth', '1'); return 'user-token'; },
    addEventListener(n, f) { (listeners[n] ||= []).push(f); },
    async setQueue(q) { mk.queues.push(q); this.playbackState = 0; },
    async seekToTime(t) { mk.seek = t; },
    async play() { mk.plays++; this.playbackState = 2; fire('playbackStateDidChange', { state: 2 }); },
    pause() { this.playbackState = 3; fire('playbackStateDidChange', { state: 3 }); },
    stop() { this.playbackState = 4; mk.lastStopped = true; },
  };
  mk.end = () => { inst.playbackState = 10; fire('playbackStateDidChange', { state: 10 }); };
  mk.outsidePause = () => inst.pause();
  mk.outsidePlay = () => inst.play();
  window.MusicKit = {
    PlaybackStates: { none: 0, loading: 1, playing: 2, paused: 3, stopped: 4, ended: 5, completed: 10 },
    async configure(o) { mk.config = o; return inst; },
    getInstance: () => inst,
  };
};

const browser = await chromium.launch();
const errors = [];
const newPage = async (label, stub) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  if (stub) {
    await ctx.addInitScript(STUB);
    await ctx.route('**/functions/v1/catalog-search', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ token: 'stub-developer-token', storefront: 'au' }),
    }));
  }
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept()); // "Skip this song?"
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  return page;
};

try {
  const host = await newPage('host', true);
  await host.goto(`${base}/host.html`);
  await host.fill('#nick', 'Emma');
  await host.check('input[name=quota][value="3"]');
  await host.click('button[type=submit]');
  await host.waitForSelector('#search');
  const code = (await host.textContent('.code')).trim();
  const tim = await newPage('tim', false);
  await tim.goto(`${base}/index.html?code=${code}`);
  await tim.fill('#nick', 'Tim');
  await tim.click('button[type=submit]');
  await tim.waitForSelector('#search');

  async function pick(page, term, count) {
    for (let i = 0; i < count; i++) {
      const before = await page.locator('#mine > li .art').count();
      await page.fill('#search', term);
      await page.waitForFunction((t) => { const r = [...document.querySelectorAll('#results li')]; return r.length && r.every((li) => li.textContent.includes(t)); }, term);
      await page.locator('#results button:not([disabled])').first().click();
      await page.waitForFunction((n) => document.querySelectorAll('#mine > li .art').length > n, before);
    }
  }
  await pick(host, 'Ruel', 3);
  await pick(tim, 'Vance Joy', 3);

  // Connect step shows in the lobby; the developer token came from our function.
  await host.waitForSelector('#musicConnect [data-action=connectMusic]');
  const mkConfig = await host.evaluate(() => window.__mk.config);
  assert.equal(mkConfig.developerToken, 'stub-developer-token');
  assert.equal(mkConfig.storefrontId, 'au');
  await host.click('#musicConnect [data-action=connectMusic]');
  await host.waitForFunction(() => document.querySelector('#musicConnect').textContent.includes('Apple Music connected'));
  if (SHOTS) await host.screenshot({ path: path.join(SHOTS, 'wp-0-lobby.png'), fullPage: true });

  await host.waitForFunction(() => document.querySelector('#goHint').textContent.includes('Everyone is ready'));
  await host.click('#go');
  await host.waitForSelector('#stage .card');
  const roomId = psql(`select id from private.rooms where code='${code}'`);
  const order = psql(`select n.apple_music_song_id from private.queue_entries q join private.nominations n on n.id=q.nomination_id where q.room_id='${roomId}' order by q.position`).split('\n');
  const phase = () => psql(`select phase from private.rooms where id='${roomId}'`);
  const ff = (pos) => psql(`update private.queue_entries set play_accum_ms = 600000, resumed_at = case when resumed_at is null then null else now() end where room_id='${roomId}' and position=${pos}; select private.refresh_public_state('${roomId}')`);

  for (let i = 1; i <= 6; i++) {
    // Exactly one song is queued: the locked song for this position, autoplay off.
    await host.waitForFunction((n) => window.__mk.queues.length === n && window.__mk.plays >= n, i);
    const q = await host.evaluate(() => window.__mk.queues.at(-1));
    assert.deepEqual(q, { song: order[i - 1], startPlaying: false }, `queue holds only song ${i}`);
    assert.equal(await host.evaluate(() => window.__mk.autoplay), false, 'Apple autoplay off');
    assert.equal(phase(), 'playing');
    // Default: "whose is it?" until 20 s before the end, then the owner shows (Tim's screen).
    await tim.waitForFunction(() => /Revealed 20 seconds before the end/.test(document.querySelector('#stage')?.textContent || ''));
    psql(`update private.queue_entries q set play_accum_ms = n.duration_ms - 15000, resumed_at = now() from private.nominations n where n.id = q.nomination_id and q.room_id='${roomId}' and q.position=${i}; select private.refresh_public_state('${roomId}')`);
    await tim.waitForFunction(() => /Picked by (Emma|Tim)/.test(document.querySelector('#stage')?.textContent || ''), null, { timeout: 10000 });
    if (i > 1) assert.match(await tim.textContent('#stage'), /Before this: #\d+ .+, picked by/);
    if (i === 1) {
      // The on-screen timer keeps counting up across the polling refreshes (700 ms here).
      const secs = async () => { const [m, ss] = (await host.textContent('#elapsed')).split(':').map(Number); return m * 60 + ss; };
      const t0 = await secs();
      await host.waitForTimeout(3200);
      const t1 = await secs();
      assert.ok(t1 - t0 >= 2 && t1 - t0 <= 5, `timer counts up steadily (${t0}s -> ${t1}s)`);
      if (SHOTS) await host.screenshot({ path: path.join(SHOTS, 'wp-1-playing.png'), fullPage: true });
      // A song that stops too early (a 30-second preview) does not count as played.
      await host.evaluate(() => window.__mk.end());
      await host.waitForSelector('#toast:not([hidden])');
      assert.match(await host.textContent('#toast'), /Only part of the song played/);
      assert.equal(phase(), 'playing', 'no reveal for a cut-short song');
      // Restart properly for the rest of the test.
      await host.evaluate(() => window.__mk.outsidePlay());
    }
    if (i === 2) {
      // Restart: same song from 0:00, played again.
      psql(`update private.queue_entries set play_accum_ms = 50000 where room_id='${roomId}' and position=2; select private.refresh_public_state('${roomId}')`);
      const before = await host.evaluate(() => window.__mk.queues.length);
      await host.click('[data-action=restart]');
      await host.waitForFunction((n) => window.__mk.queues.length === n + 1, before);
      assert.deepEqual(await host.evaluate(() => window.__mk.queues.at(-1)), { song: order[1], startPlaying: false });
      assert.ok(Number(psql(`select play_accum_ms + coalesce(extract(epoch from now() - resumed_at) * 1000, 0)::int from private.queue_entries where room_id='${roomId}' and position=2`)) < 5000, 'server clock back to the start');
      await host.evaluate(() => { window.__mk.queues.pop(); window.__mk.plays--; }); // keep the per-song counters aligned

      // Paused from the lock screen: the game clock pauses too, and resumes with it.
      await host.evaluate(() => window.__mk.outsidePause());
      await host.waitForFunction(() => document.querySelector('[data-action=resume]'));
      assert.equal(phase(), 'paused');
      await host.evaluate(() => window.__mk.outsidePlay());
      await host.waitForSelector('[data-action=pause]');
      assert.equal(phase(), 'playing');
    }
    if (i === 3) {
      // Host reloads the page mid-song: "Continue playing" picks up where it was.
      psql(`update private.queue_entries set play_accum_ms = 40000 where room_id='${roomId}' and position=3; select private.refresh_public_state('${roomId}')`);
      await host.reload();
      await host.waitForSelector('[data-action=play]');
      assert.match(await host.textContent('#hostControls'), /Continue playing/);
      await host.click('[data-action=play]');
      await host.waitForFunction(() => window.__mk.queues.length === 1 && window.__mk.plays === 1);
      const seek = await host.evaluate(() => window.__mk.seek);
      assert.ok(seek >= 40 && seek < 60, `resumed near 40 s (got ${seek})`);
      // The stub's counters restarted with the reload; carry on counting from here.
      await host.evaluate((n) => { window.__mk.queues = Array(n - 1).fill({}).concat(window.__mk.queues); window.__mk.plays += n - 1; }, i);
    }
    if (i === 6) {
      // Host skips the final song: music stops, it's revealed as skipped, game ends.
      await host.waitForSelector('[data-action=skip]');
      await host.click('[data-action=skip]');
      await tim.waitForSelector('.banner .who', { timeout: 15000 });
      assert.equal(await host.evaluate(() => window.__mk.lastStopped), true, 'music stopped');
      assert.match(await tim.textContent('#history'), /\(skipped\)/);
      break;
    }
    // The song really finishes: reveal for everyone, and nothing else starts playing.
    ff(i);
    const playsBefore = await host.evaluate(() => window.__mk.plays);
    await host.evaluate(() => window.__mk.end());
    if (i < 6 && HOLD === 0) {
      // No pause: the next song is queued and playing as soon as this one ends.
      await host.waitForFunction((n) => window.__mk.plays > n, playsBefore, { timeout: 5000 });
      continue;
    }
    if (i < 6) {
      await tim.waitForFunction(() => document.body.textContent.includes(' was'), null, { timeout: 15000 });
      await host.waitForSelector('[data-action=play]');
      assert.equal(phase(), 'reveal');
      await host.waitForTimeout(500);
      assert.equal(await host.evaluate(() => window.__mk.plays), playsBefore, 'nothing plays after the song ends');
      if (i === 4) {
        // Auto-play: the next song starts by itself after the reveal hold (2 s in this test).
        assert.match(await host.textContent('#hostControls'), /Next song in \d+s/);
        await host.waitForFunction((n) => window.__mk.plays > n, playsBefore, { timeout: 8000 });
      } else if (i === 5) {
        // Auto-play off: waits for the host.
        await host.uncheck('#autoPlay');
        await host.waitForTimeout(3000);
        assert.equal(phase(), 'reveal', 'no auto-play when switched off');
        assert.match(await host.textContent('[data-action=play]'), /Play next song/);
        await host.click('[data-action=play]');
      } else {
        await host.click('[data-action=play]'); // "Play now" skips the wait
      }
    }
  }
  await tim.waitForSelector('.banner .who', { timeout: 15000 });
  assert.equal(phase(), 'finished');
  if (SHOTS) await tim.screenshot({ path: path.join(SHOTS, 'wp-2-result.png'), fullPage: true });
  assert.deepEqual(errors, [], 'no page errors');
  console.log(`WEB PLAYER PASS: 6 songs, one at a time, code ${code}`);
} finally {
  await browser.close();
  server.close();
}
