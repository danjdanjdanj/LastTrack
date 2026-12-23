// End-to-end browser test: test host + 3 players, full game, against a local Supabase stack.
// Usage: node web-tests/e2e.mjs   (needs `supabase start` running and Playwright available)
import { createRequire } from 'node:module';
// CommonJS require honours NODE_PATH, so a globally installed Playwright works too.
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

function supabaseStatus() {
  const out = execFileSync('npx', ['-y', 'supabase@2.20.12', 'status', '-o', 'env'], { cwd: ROOT, encoding: 'utf8' });
  const env = Object.fromEntries(out.split('\n').filter((l) => l.includes('=')).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')];
  }));
  return { url: env.API_URL, anon: env.ANON_KEY };
}

function psql(sql) {
  return execFileSync('psql', [DB, '-At', '-c', sql], { encoding: 'utf8' }).trim();
}

// Static server for web/, with config.js generated for the local stack.
function serve(cfgJs) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/config.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(cfgJs);
    }
    const file = path.join(WEB, path.normalize(u.pathname === '/' ? '/index.html' : u.pathname));
    if (!file.startsWith(WEB) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Record everything a player's browser receives (HTTP bodies and realtime frames).
function recordTraffic(page, sink) {
  page.on('response', async (r) => {
    try { sink.push(await r.text()); } catch { /* bodies of redirects etc. */ }
  });
  page.on('websocket', (ws) => ws.on('framereceived', (f) => sink.push(String(f.payload))));
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

const { url, anon } = supabaseStatus();
const server = await serve(`window.LAST_TRACK_CONFIG = ${JSON.stringify({ supabaseUrl: url, supabaseAnonKey: anon, catalog: 'mock', realtime: process.env.NO_REALTIME ? false : true, pollMs: process.env.NO_REALTIME ? 700 : 10000 })};`);
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const errors = [];
const allPages = [];

try {
  const newPage = async (label) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    allPages.push([label, page]);
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${label} console: ${m.text()}`); });
    return page;
  };

  // Host creates a 3-song game.
  const host = await newPage('host');
  await host.goto(`${base}/host.html`);
  await host.fill('#nick', 'Danya');
  await host.check('input[name=quota][value="3"]');
  // Categories: default is none; switch on one preset and one custom category.
  assert.equal(await host.isChecked('input[name=catmode][value=none]'), true, 'no categories by default');
  await host.check('input[name=catmode][value=use]');
  await host.check('input[data-cat-index="1"]'); // A cover version
  await host.fill('#customCat', 'Colour in the title');
  await host.click('[data-action=addCustomCat]');
  await host.waitForFunction(() => document.querySelector('#catRows').textContent.includes('Colour in the title'));
  assert.equal(await host.isChecked('input[name=revealAt][value=near_end]'), true, 'reveal 20 s before the end by default');
  await host.check('input[name=revealAt][value=end]');
  await shot(host, '0-host-create');
  await host.click('button[type=submit]');
  await host.waitForSelector('#search');
  const code = (await host.textContent('.code')).trim();
  assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);

  // Three players join from the share link. No app, no account.
  const names = ['Tim', 'Ava', 'Sam'];
  const traffic = { Tim: [], Ava: [], Sam: [] };
  const players = [];
  for (const n of names) {
    const p = await newPage(n);
    recordTraffic(p, traffic[n]);
    await p.goto(`${base}/index.html?code=${code}`);
    await p.fill('#nick', n);
    await p.click('button[type=submit]');
    await p.waitForSelector('#search');
    players.push(p);
  }

  async function pick(page, term, count) {
    for (let i = 0; i < count; i++) {
      const before = await page.locator('#mine > li .art').count();
      await page.fill('#search', term);
      await page.waitForFunction((t) => {
        const rows = [...document.querySelectorAll('#results li')];
        return rows.length > 0 && rows.every((li) => li.textContent.includes(t));
      }, term);
      await page.locator('#results button:not([disabled])').first().click();
      await page.waitForFunction((n) => document.querySelectorAll('#mine > li .art').length > n, before);
      // After an add, the search box and results clear, ready for the next search.
      await page.waitForFunction(() => document.querySelector('#search').value === '' && !document.querySelector('#results li'));
    }
  }
  const mineTitles = async (page) => page.$$eval('#mine > li b', (els) => els.map((e) => e.textContent));
  // Tag pick 1 as a cover and pick 2 as having a colour in the title.
  const tagged = new Map(); // title -> labels
  async function tag(page) {
    const titles = await mineTitles(page);
    for (const [idx, cat, label] of [[1, 'c1', 'A cover version'], [2, 'c2', 'Colour in the title']]) {
      await page.check(`#mine > li:nth-child(${idx}) input[data-cat=${cat}]`);
      await page.waitForFunction((sel) => document.querySelector(sel)?.checked && !document.querySelector(sel).disabled,
        `#mine > li:nth-child(${idx}) input[data-cat=${cat}]`);
      tagged.set(titles[idx - 1], [...(tagged.get(titles[idx - 1]) || []), label]);
    }
  }

  await pick(host, 'Tame Impala', 3);
  await pick(players[0], 'Courtney', 3);
  await pick(players[1], 'Spacey', 2);
  // Full but untagged: not done yet.
  await host.waitForFunction(() => document.querySelector('#players').textContent.includes('categories not covered yet'));
  await shot(players[0], '1b-player-untagged');
  await tag(host);
  await tag(players[0]);
  await players[0].waitForFunction(() => document.querySelectorAll('#rules .catstate.done').length === 2);
  await shot(players[0], '1c-player-tagged');

  // Host sees per-player counts and GO stays disabled until everyone is full.
  await host.waitForFunction(() => document.querySelector('#players').textContent.includes('2/3'));
  const lobbyText = await host.textContent('#players');
  for (const s of ['Danya', '3/3', 'Tim', 'Ava', '2/3', 'Sam', '0/3']) assert.ok(lobbyText.includes(s), `lobby shows ${s}`);
  assert.equal(await host.isDisabled('#go'), false, 'GO is always live once 2+ players are in');
  // Invite: QR code of the join link, and a share button that copies link and code here.
  assert.ok(await host.$('.invite .qr svg'), 'QR code shown');
  await host.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await host.evaluate(() => { delete Navigator.prototype.share; });
  await host.click('[data-action=shareInvite]');
  await host.waitForSelector('#toast:not([hidden])');
  const invite = await host.evaluate(() => navigator.clipboard.readText());
  assert.ok(invite.includes(code) && invite.includes(`index.html?code=${code}`), 'invite has code and link');
  await shot(host, '1-host-lobby');

  // Duplicate: Sam tries Tim's song and gets the neutral message.
  const timsSong = (await mineTitles(players[0]))[0];
  await players[2].fill('#search', 'Courtney');
  await players[2].waitForSelector('#results li');
  const row = players[2].locator('#results li', { hasText: timsSong });
  await row.locator('button').click();
  await players[2].waitForSelector('#toast:not([hidden])');
  assert.equal((await players[2].textContent('#toast')).trim(), 'Already selected. Pick another song.');
  assert.ok(!(await players[2].textContent('#toast')).includes('Tim'), 'does not name the chooser');
  await players[2].waitForFunction((t) => [...document.querySelectorAll('#results li')]
    .some((li) => li.textContent.includes(t) && li.querySelector('button').textContent === 'Taken'), timsSong);
  await shot(players[2], '2-player-duplicate');

  await pick(players[2], 'Ruel', 3);
  await pick(players[1], 'Spacey', 1);
  await tag(players[2]);
  await tag(players[1]);
  await host.waitForFunction(() => document.querySelector('#goHint').textContent.includes('Everyone is ready'));
  await shot(players[1], '3-player-picks');

  // Kev joins late and only picks 1 song. Emma starts anyway; Kev sits out.
  const kev = await newPage('Kev');
  traffic.Kev = [];
  recordTraffic(kev, traffic.Kev);
  await kev.goto(`${base}/index.html?code=${code}`);
  await kev.fill('#nick', 'Kev');
  await kev.click('button[type=submit]');
  await kev.waitForSelector('#search');
  await pick(kev, 'Vance Joy', 1);
  await host.waitForFunction(() => document.querySelector('#goHint').textContent.includes('Still picking: Kev'));
  await host.click('#go');
  await host.waitForSelector('#startWarn .warn');
  const warn = await host.textContent('#startWarn');
  assert.ok(warn.includes('Kev still has 2/3 songs to go'), 'warning names Kev and his count');
  await shot(host, '3b-host-start-anyway');
  await host.click('#startWarn [data-action=cancelStart]');
  await host.waitForFunction(() => !document.querySelector('#startWarn .warn'));
  assert.equal(psql(`select status from private.rooms where code='${code}'`), 'lobby', 'Wait keeps the lobby open');
  // Cancel: needs the word yes; backing out keeps the game.
  await host.click('[data-action=askCancel]');
  await host.waitForSelector('#cancelYes');
  assert.ok((await host.textContent('#cancelArea')).includes('Are you REALLY sure you want to cancel the awesomeness?'));
  await host.fill('#cancelYes', 'yeah');
  assert.equal(await host.isDisabled('#cancelConfirm'), true, 'only "yes" unlocks cancel');
  await host.fill('#cancelYes', 'yes');
  assert.equal(await host.isDisabled('#cancelConfirm'), false);
  await shot(host, '3a-host-cancel');
  await host.click('[data-action=keepGame]');
  await host.waitForSelector('[data-action=askCancel]');
  assert.equal(psql(`select status from private.rooms where code='${code}'`), 'lobby', 'keep playing leaves the game alone');

  await host.click('#go');
  await host.waitForSelector('#startWarn [data-action=goForce]');
  assert.match(await host.textContent('#startWarn [data-action=goForce]'), /Fuck that guy, let's get started/);

  // Everyone's picks, for leak checking.
  const allPicks = {};
  allPicks.Danya = await mineTitles(host);
  for (let i = 0; i < 3; i++) allPicks[names[i]] = await mineTitles(players[i]);
  const ownerOf = new Map(Object.entries(allPicks).flatMap(([o, ts]) => ts.map((t) => [t, o])));
  assert.equal(ownerOf.size, 12, '12 unique songs');

  // Start anyway: shuffles, locks and starts without Kev.
  await host.click('#startWarn [data-action=goForce]');
  await host.waitForSelector('#stage .card');
  await kev.waitForFunction(() => document.body.textContent.includes('You sat this one out'));
  await kev.waitForSelector('#board');
  assert.match(await kev.textContent('#board'), /Kev\s*you\s*SAT OUT/);
  await shot(kev, '3c-kev-sat-out');
  for (const p of players) await p.waitForSelector('#left');
  const roomId = psql(`select id from private.rooms where code='${code}'`);

  // Locked order, read directly from the private schema (superuser), for checking only.
  const queue = psql(`select q.position || '|' || n.apple_music_song_id || '|' || p.nickname || '|' || n.title
      from private.queue_entries q join private.nominations n on n.id = q.nomination_id
      join private.participants p on p.id = n.participant_id where q.room_id='${roomId}' order by q.position`)
    .split('\n').map((l) => { const [pos, id, owner, title] = l.split('|'); return { pos: +pos, id, owner, title }; });
  assert.equal(queue.length, 12);

  const played = [];
  for (let i = 1; i <= 12; i++) {
    await players[0].waitForFunction((n) => document.querySelector('#stage')?.textContent.includes(`track ${n} of 12`), i);
    const title = (await players[0].textContent('#stage [style*="font-size:20px"]')).trim();
    assert.equal(title, queue[i - 1].title, 'players see the locked order');
    played.push(title);
    assert.equal((await players[0].textContent('#left')).trim(), String(13 - i), 'tracks left includes current');
    await players[1].waitForFunction((n) => document.querySelector('#stage')?.textContent.includes(`track ${n} of 12`), i);
    const stage = await players[1].textContent('#stage');
    assert.ok(!stage.includes('Picked by') && stage.includes('Whose is it?'), 'owner of the current song hidden while playing');
    assert.ok(!stage.includes('A cover version') && !stage.includes('Colour in the title'), 'categories hidden while playing');
    assert.ok(stage.includes(`#${13 - i}`), 'countdown number shown');
    if (i === 1) { await shot(players[0], '4-player-now-playing'); }
    if (i === 2) {
      // Host peek: warning first, then the rest of the countdown with owners, host only.
      await host.click('[data-action=askPeek]');
      await host.waitForSelector('#peekArea .warn');
      assert.ok((await host.textContent('#peekArea')).includes('Are you sure you want to ruin the surprise for yourself?'));
      await host.click('[data-action=doPeek]');
      await host.waitForFunction((n) => document.querySelectorAll('#peekArea li').length === n, 12 - i + 1);
      const peekText = await host.textContent('#peekArea');
      for (const q of queue.slice(i - 1)) assert.ok(peekText.includes(q.title) && peekText.includes(q.owner), `peek shows ${q.title}`);
      await shot(host, '4b-host-peek');
      assert.equal(await players[0].$('#peekArea [data-action]'), null, 'players get no peek');
      await host.click('[data-action=hidePeek]');
      await host.waitForSelector('[data-action=askPeek]');
    }

    // Privacy: no player's browser has received any song still to come (except their own).
    for (const n of names) {
      const blob = traffic[n].join('\n');
      for (const q of queue.slice(i)) {
        if (q.owner === n) continue;
        assert.ok(!blob.includes(q.id), `${n} received future track ${q.pos} early`);
      }
    }

    // Fast-forward the server clock instead of waiting 25 to 45 s per mock song.
    psql(`update private.queue_entries set play_accum_ms = 600000 where room_id='${roomId}' and position=${i}; select private.refresh_public_state('${roomId}');`);
    if (i < 12) {
      await players[2].waitForFunction((t) => {
        const st = document.querySelector('#stage')?.textContent || '';
        return st.includes(`Number ${t[1]} was`) && st.includes(t[0]);
      }, [queue[i - 1].title, 13 - i], { timeout: 15000 });
      const reveal = await players[2].textContent('#stage');
      assert.ok(reveal.includes(queue[i - 1].owner), `reveal names ${queue[i - 1].owner}`);
      for (const label of tagged.get(queue[i - 1].title) || []) assert.ok(reveal.includes(label), `reveal shows category ${label}`);
      // Leaderboard tallies revealed songs per player.
      const owner = queue[i - 1].owner;
      const n = queue.slice(0, i).filter((q) => q.owner === owner).length;
      await players[0].waitForFunction(([o, c]) => [...document.querySelectorAll('#board li')]
        .some((li) => li.querySelector('.name').textContent.startsWith(o) && li.querySelector('.tally').textContent === `${c}/3`), [owner, n]);
      assert.ok(reveal.includes(`Number ${13 - i} was`), 'reveal uses countdown number');
      if (i === 1) await shot(players[2], '5-player-reveal');
      await host.click('[data-action=play]');
    }
  }

  // Result: winner is the owner of the final track.
  for (const p of [host, ...players]) await p.waitForSelector('.banner .who', { timeout: 15000 });
  const winner = (await players[0].textContent('.banner .who')).trim();
  assert.equal(winner, queue[11].owner, 'owner of the final track wins');
  assert.equal(await players[1].locator('#history li').count(), 12);
  await shot(players[0], '6-player-result');

  // Final standings: winner first, then reverse order of going out (last song position).
  const lastPos = new Map();
  for (const q of queue) lastPos.set(q.owner, Math.max(lastPos.get(q.owner) || 0, q.pos));
  const expected = [...lastPos.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
  const shown = await players[0].$$eval('.standings .name', (els) => els.map((e) => e.textContent));
  assert.deepEqual(shown, [...expected, 'Kev'], 'standings in reverse order of elimination; sat-out Kev last');
  assert.match(await players[0].textContent('.standings li:last-child'), /Kev\s*sat out/);
  assert.match(await players[0].textContent('.standings li:first-child'), /winner/);
  assert.equal(await players[0].$('.board .pill'), null, 'IN/OUT are text, not pills');

  // Share: on desktop Chromium there is no share sheet, so it copies the countdown text.
  await players[0].context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await players[0].evaluate(() => { delete Navigator.prototype.share; });
  await players[0].click('[data-action=share]');
  await players[0].waitForSelector('#toast:not([hidden])');
  const shared = await players[0].evaluate(() => navigator.clipboard.readText());
  assert.match(shared, new RegExp(`^LastTrack countdown, \\d{1,2} \\w{3} \\d{4}\\. Winner: ${winner}`), 'share text has the date and winner');
  assert.ok(shared.includes(`Final standings:\n1. ${winner} (winner)\n2. ${expected[1]} (out after #`), 'share text has standings');
  assert.ok(shared.includes(`#12 ${queue[0].title}`) && shared.includes(`#1 ${queue[11].title}`), 'share text is the countdown');
  assert.ok(shared.includes(`(${queue[11].owner})`), 'share text names who picked');

  for (const n of names) {
    const blob = traffic[n].join('\n');
    const afterLock = blob.slice(blob.indexOf('"status":"playing"'));
    assert.ok(!/"submitted_count":\s*\d/.test(afterLock), 'no per-player counts during play');
  }

  // Past countdowns: saved on the device, newest first, reopened from the start screen.
  await players[1].click('[data-action=leave]');
  await players[1].waitForSelector('#past [data-action=openPast]');
  assert.match(await players[1].textContent('#past'), new RegExp(`Winner: ${winner} · 12 songs`));
  await players[1].click('#past [data-action=openPast]');
  await players[1].waitForFunction(() => document.querySelectorAll('ul.list li').length === 12);
  assert.ok((await players[1].textContent('ul.list')).includes(queue[11].title));
  assert.deepEqual(await players[1].$$eval('.standings .name', (els) => els.map((e) => e.textContent)), expected, 'saved standings too');
  await shot(players[1], '6b-player-past');
  await players[1].click('[data-action=closePast]');
  await players[1].waitForSelector('#joinForm');

  // Rematch: host starts, players get a join button.
  await host.click('[data-action=rematch]');
  await players[0].waitForSelector('[data-action=joinRematch]', { timeout: 15000 });
  await players[0].click('[data-action=joinRematch]');
  await players[0].waitForSelector('#search');

  // Host cancels the rematch: typing yes and confirming ends it for everyone.
  await host.waitForSelector('[data-action=askCancel]');
  await host.click('[data-action=askCancel]');
  await host.fill('#cancelYes', 'YES');
  await host.press('#cancelYes', 'Enter');
  await host.waitForFunction(() => document.body.textContent.includes('You cancelled the game.'));
  await players[0].waitForFunction(() => document.body.textContent.includes('The host cancelled the game.'), null, { timeout: 15000 });
  await shot(players[0], '7-player-cancelled');

  assert.deepEqual(errors, [], 'no page errors');
  console.log(`E2E PASS: 12 tracks played, winner ${winner}, code ${code}`);
} catch (e) {
  if (SHOTS) for (const [l, p] of allPages) await p.screenshot({ path: path.join(SHOTS, `fail-${l}.png`), fullPage: true }).catch(() => {});
  console.error('page errors:', errors);
  throw e;
} finally {
  await browser.close();
  server.close();
}
