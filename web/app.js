import { MockCatalog, AppleMusicProxyCatalog } from './catalog.js';
import { WebMusicPlayer } from './player.js';

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const cfg = window.LAST_TRACK_CONFIG;
// Mock playback reveals 750 ms after a song's length is up (tests and offline use).
const REVEAL_GRACE_MS = 750;

const params = new URLSearchParams(location.search);
// `?seat=` lets one browser hold several independent player sessions (testing only).
const seatKey = (params.get('seat') || 'main').replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'main';
const TEST_HOST = window.LT_TEST_HOST === true;

const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
  auth: { storageKey: `lt-auth-${TEST_HOST ? 'host-' : ''}${seatKey}`, persistSession: true, autoRefreshToken: true },
});
const catalog = cfg.catalog === 'apple' ? new AppleMusicProxyCatalog(sb) : new MockCatalog();
// Host page with real playback: Apple Music plays in the browser (see player.js).
const WEB_PLAYBACK = TEST_HOST && cfg.playback === 'musickit';
const player = WEB_PLAYBACK ? new WebMusicPlayer(sb) : null;
// Auto-play: after each reveal, wait this long (so everyone sees who picked it), then
// start the next song without the host tapping. On by default; the host can turn it off.
// No pause when owners show as the song starts; a short one when the reveal comes at the end.
const revealHoldMs = () => cfg.revealHoldMs ?? 0;
const autoPlayOn = () => { try { return localStorage.getItem('lt-autoplay') !== '0'; } catch { return true; } };

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

const ui = {
  roomId: null,
  seat: null,          // { participant_id, nickname, is_host }
  state: null,         // public room state
  receivedAt: 0,       // performance.now() when state arrived (avoids client/server clock skew)
  mine: [],            // own nominations
  results: [],
  taken: new Set(),    // song IDs the server said are already selected
  viewKey: null,
  channel: null,
  busy: false,
  completing: false,
};

// Category presets offered when creating a game. The first three are the family's
// current rules; the rest are suggestions. Hosts can add their own.
const CATEGORY_PRESETS = [
  { label: 'Sung by an artist who died this year', required: true },
  { label: 'A cover version', required: true },
  { label: 'Released the year you were born', required: true },
  { label: 'Aussie artist', required: false },
  { label: 'A one-hit wonder', required: true },
  { label: 'From a movie or TV soundtrack', required: true },
  { label: 'A Christmas song', required: true },
  { label: 'Released this year', required: true },
];

const ERRORS = {
  already_selected: 'Already selected. Pick another song.',
  quota_full: "You've picked all your songs. Remove one to swap it.",
  room_not_found: 'No game found with that code.',
  nickname_taken: 'That nickname is already taken in this game.',
  invalid_nickname: 'Enter a nickname of up to 20 characters.',
  game_already_started: 'This game has already started.',
  removed_from_room: 'You were removed from this game.',
  players_not_ready: 'Everyone needs to pick all their songs first.',
  not_enough_players: 'You need at least 2 players.',
  room_full: 'This game is full.',
  search_failed: 'Search is not working right now. Try again.',
  not_a_member: 'You are not in this game.',
  not_a_guest: 'That player has their own phone, so they pick their own songs.',
  too_many_categories: 'Choose up to 8 categories.',
  invalid_category: 'Keep each category under 80 characters.',
  already_in_game: "You're already in this game on this phone.",
  game_over: 'That game has finished.',
};
const friendly = (e) => ERRORS[e?.message] || ERRORS[e] || 'Something went wrong. Try again.';

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(`lt-${seatKey}-${TEST_HOST ? 'h' : 'p'}-${k}`); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(`lt-${seatKey}-${TEST_HOST ? 'h' : 'p'}-${k}`, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(`lt-${seatKey}-${TEST_HOST ? 'h' : 'p'}-${k}`); } catch { /* ignore */ } },
};

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
}

async function rpc(fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data;
}

function fmtClock(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function fmtLeft(ms) {
  if (ms <= 0) return '0 min';
  if (ms < 60000) return '<1 min';
  const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}
function initials(s) {
  return esc(String(s || '?').split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase());
}
function artwork(url, title, big = false) {
  const cls = big ? 'art big' : 'art';
  return url ? `<img class="${cls}" src="${esc(url)}" alt="">` : `<div class="${cls}" aria-hidden="true">${initials(title)}</div>`;
}

// Elapsed time of the current track, advanced locally while it is running.
// A snapshot fetched some time after it was made (e.g. on page load mid-song) is behind
// by (now - as_of). Wall clocks on phones are close enough; clamp so a badly wrong
// device clock can't run the timer past the song.
function catchup(st) {
  const np = st.now_playing;
  if (!np?.is_running || !np.as_of) return 0;
  const d = Date.now() - Date.parse(np.as_of);
  const max = np.duration_ms || 600000;
  return Number.isFinite(d) && d > 0 && d < max ? d : 0;
}

function liveElapsed() {
  const np = ui.state?.now_playing;
  if (!np) return 0;
  return np.elapsed_ms + (np.is_running ? (ui.catchupMs || 0) + performance.now() - ui.receivedAt : 0);
}
function liveRemaining() {
  const st = ui.state;
  if (!st) return 0;
  const running = st.now_playing?.is_running;
  return Math.max(0, st.remaining_ms - (running ? (ui.catchupMs || 0) + performance.now() - ui.receivedAt : 0));
}

// ---------------------------------------------------------------------------
// Session and room lifecycle
// ---------------------------------------------------------------------------

async function ensureSession() {
  const { data } = await sb.auth.getSession();
  if (!data.session) {
    const { error } = await sb.auth.signInAnonymously();
    if (error) throw error;
  }
}

async function enterRoom(seat) {
  ui.roomId = seat.room_id;
  ui.seat = seat;
  ui.state = null;
  ui.mine = [];
  ui.taken.clear();
  store.set('room', seat.room_id);
  store.set('nickname', seat.nickname || store.get('nickname') || '');
  if (ui.channel) sb.removeChannel(ui.channel);
  ui.channel = null;
  if (cfg.realtime !== false) ui.channel = sb.channel(`room-${seat.room_id}`)
    .on('postgres_changes',
      { event: '*', schema: 'public', table: 'room_public_state', filter: `room_id=eq.${seat.room_id}` },
      (payload) => { if (payload.new?.state) applyState(payload.new.state); })
    .subscribe((status) => { if (status === 'SUBSCRIBED') refresh(); });
  await refresh();
  await loadMine();
}

function leaveRoom() {
  if (ui.channel) sb.removeChannel(ui.channel);
  ui.channel = null;
  ui.roomId = null;
  ui.seat = null;
  ui.state = null;
  store.del('room');
  render();
}

async function refresh() {
  if (!ui.roomId) return;
  const { data, error } = await sb.from('room_public_state').select('state').eq('room_id', ui.roomId).maybeSingle();
  if (error) return; // transient; realtime or the next poll will catch up
  if (!data) { ui.removed = true; render(); return; }
  applyState(data.state, true);
}

function applyState(st, force = false) {
  if (st.room_id !== ui.roomId) return;
  const same = ui.state && ui.state.room_id === st.room_id;
  if (!force && same && st.revision < ui.state.revision) return;
  // Only a new revision moves the clock. Re-fetching the same snapshot (the polling
  // fallback) must not, or the progress bar jumps back to when the snapshot was made.
  const fresh = !same || st.revision !== ui.state.revision;
  ui.state = st;
  if (fresh) {
    ui.receivedAt = performance.now();
    ui.catchupMs = catchup(st);
  }
  ui.removed = false;
  render();
}

// Host picking for a player they added (no phone). Null = picking for yourself.
function actingGuest() {
  if (!ui.actingAs || !ui.state) return null;
  return ui.state.players.find((p) => p.id === ui.actingAs && p.is_guest) || null;
}
async function switchPicker(id) {
  ui.actingAs = id;
  ui.mine = [];
  ui.results = [];
  ui.viewKey = null; // rebuild the lobby for the new picker
  await loadMine();
  window.scrollTo(0, 0);
}

async function pollRejoin() {
  const r = ui.rejoin;
  if (!r?.waiting) return;
  try {
    const st = await rpc('rejoin_status', { p_room_id: r.waiting });
    if (ui.rejoin !== r) return;
    if (st.status === 'approved') {
      ui.rejoin = null;
      await enterRoom({ ...st, nickname: r.waitingName });
      toast(`You're back in, ${r.waitingName}!`);
      return;
    }
    if (st.status === 'declined') {
      Object.assign(r, { waiting: null, declined: true });
      render();
      return;
    }
  } catch { /* network blip: keep trying */ }
  setTimeout(pollRejoin, 2000);
}

async function loadMine() {
  if (!ui.roomId) return;
  try {
    ui.mine = await rpc('my_nominations', { p_room_id: ui.roomId, p_as: ui.actingAs || null });
  } catch (e) {
    if (e.message === 'not_a_member') { ui.removed = true; }
  }
  render();
}

// Recover after backgrounding or a network drop.
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
window.addEventListener('online', refresh);
// Polling is the safety net behind Realtime (missed events, sleeping phones).
setInterval(refresh, cfg.pollMs || 10000);

// ---------------------------------------------------------------------------
// Views. Each view has a static shell plus an update() that only touches
// sub-containers, so typing in the search box survives live updates.
// ---------------------------------------------------------------------------

const views = {};

views.join = {
  shell: () => `
    <p class="brand">LastTrack</p>
    <h1>Join the game</h1>
    <p class="muted">Everyone picks the music. Nobody controls the playlist. Last track wins.</p>
    <form id="joinForm" class="card" autocomplete="off">
      <label for="code">Game code</label>
      <input id="code" type="text" inputmode="text" autocapitalize="characters" maxlength="6"
             value="${esc((params.get('code') || '').toUpperCase())}" placeholder="ABC234" required>
      <label for="nick">Your nickname</label>
      <input id="nick" type="text" maxlength="20" value="${esc(store.get('nickname') || '')}" placeholder="e.g. Tim" required>
      <button class="primary block" type="submit">Join</button>
    </form>
    <div id="past"></div>`,
};

views.create = {
  shell: () => `
    <p class="brand">LastTrack · host</p>
    <h1>Host a game</h1>
    <p class="muted small">${WEB_PLAYBACK ? 'Run the game from this page. Songs play here through Apple Music.' : 'Browser test host with mock playback (no audio).'}</p>
    <form id="createForm" class="card" autocomplete="off">
      <label for="nick">Your nickname</label>
      <input id="nick" type="text" maxlength="20" value="${esc(store.get('nickname') || '')}" required>
      <label>Songs per player</label>
      <div class="row" role="radiogroup">
        ${[3, 4, 5].map((n) => `<label class="row" style="margin:0;font-weight:500"><input type="radio" name="quota" value="${n}" ${n === 5 ? 'checked' : ''}> ${n}</label>`).join('')}
      </div>
      <label>Categories</label>
      <div class="choice">
        <label class="opt"><input type="radio" name="catmode" value="none" checked>
          <span><b>No categories</b><br><span class="muted small">Pick anything</span></span></label>
        <label class="opt"><input type="radio" name="catmode" value="use">
          <span><b>Use categories</b><br><span class="muted small">Each player's songs must cover them between them</span></span></label>
      </div>
      <div id="catList" hidden>
        <p class="muted small">One song can cover more than one category. Optional ones are encouraged, not checked.</p>
        <ul class="list" id="catRows"></ul>
        <div class="row" style="margin-top:8px">
          <input id="customCat" type="text" maxlength="80" placeholder="Add your own category" class="grow">
          <button type="button" class="small" data-action="addCustomCat">Add</button>
        </div>
      </div>
      <label>Show who picked each song</label>
      <div class="choice">
        <label class="opt"><input type="radio" name="revealAt" value="near_end" checked>
          <span><b>20 seconds before it ends</b><br><span class="muted small">A bit of suspense, then straight into the next song</span></span></label>
        <label class="opt"><input type="radio" name="revealAt" value="start">
          <span><b>As the song starts</b><br><span class="muted small">Like a paper countdown</span></span></label>
        <label class="opt"><input type="radio" name="revealAt" value="end">
          <span><b>When the song ends</b><br><span class="muted small">"Whose is it?" suspense while it plays</span></span></label>
      </div>
      <button class="primary block" type="submit">Create game</button>
    </form>
    <div id="past"></div>`,
  update: () => {
    if (!ui.catDraft) ui.catDraft = CATEGORY_PRESETS.map((c) => ({ ...c, on: false }));
    $('catRows').innerHTML = ui.catDraft.map((c, i) => `<li class="row">
        <label class="row grow" style="margin:0;font-weight:500"><input type="checkbox" data-cat-index="${i}" ${c.on ? 'checked' : ''}> <span>${esc(c.label)}</span></label>
        <select data-req-index="${i}" aria-label="Required or optional for ${esc(c.label)}" ${c.on ? '' : 'disabled'}>
          <option value="1" ${c.required ? 'selected' : ''}>Required</option>
          <option value="0" ${c.required ? '' : 'selected'}>Optional</option>
        </select>
      </li>`).join('');
  },
};

views.cancelled = {
  shell: () => `
    <p class="brand">LastTrack</p>
    <div class="card center">
      <h1>Game cancelled</h1>
      <p class="muted">${ui.seat.is_host ? 'You cancelled the game.' : 'The host cancelled the game.'}</p>
    </div>
    ${ui.state.history.length ? '<h2>What played</h2><div class="card"><ul class="list" id="history"></ul></div>' : ''}
    <button class="primary block" data-action="leave">${TEST_HOST ? 'Start a new game' : 'Done'}</button>`,
  update: () => {
    if ($('history')) $('history').innerHTML = historyItems(ui.state.history, ui.state.history.length);
  },
};

views.rejoin = {
  shell: () => {
    const r = ui.rejoin;
    if (r.waiting) {
      return `<p class="brand">LastTrack</p>
        <div class="card center"><h1>Asking the host…</h1>
        <p class="muted">Waiting for the host to let you back in as <b>${esc(r.waitingName)}</b>. Keep this page open.</p></div>
        <button class="block" data-action="rejoinCancel">Cancel</button>`;
    }
    return `<p class="brand">LastTrack</p>
      <h1>${r.started ? 'This game has started' : 'That name is taken'}</h1>
      <p class="muted">${r.declined ? '<b>The host said no.</b> ' : ''}Already playing on another phone or browser? Tap your name and the host will let you back in.</p>
      <div class="card"><ul class="list">${r.names.map((n) => `<li><button class="rowbtn" data-action="rejoinAs" data-id="${esc(n.participant_id)}">
        <span class="grow"><b>${esc(n.nickname)}</b></span><span class="muted">›</span></button></li>`).join('')}</ul></div>
      ${r.started ? '' : '<p class="muted small">New player? Go back and pick a different name.</p>'}
      <button class="block" data-action="rejoinCancel">Back</button>`;
  },
};

views.loading = { shell: () => '<p class="muted center">Connecting…</p>' };

views.removed = {
  shell: () => `
    <p class="brand">LastTrack</p>
    <h1>You're not in this game</h1>
    <p class="muted">You may have been removed by the host.</p>
    <button class="block" data-action="leave">Join another game</button>`,
};

function qrSvg(text) {
  if (!window.qrcode) return '';
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true, alt: 'QR code', title: 'Scan to join' });
}

// Share text via the phone's share sheet, or copy it on a computer.
async function shareOrCopy(data, copiedMsg) {
  if (navigator.share) {
    try { await navigator.share(data); } catch (e) { if (e?.name !== 'AbortError') throw e; }
    return;
  }
  await navigator.clipboard.writeText([data.text, data.url].filter(Boolean).join('\n'));
  toast(copiedMsg);
}

function shareUrl(code) {
  const base = location.href.replace(/host\.html.*$/, 'index.html').replace(/\?.*$/, '');
  return `${base}?code=${encodeURIComponent(code)}`;
}

views.lobby = {
  shell: () => {
    const st = ui.state;
    const guest = actingGuest();
    return `
    <div class="row"><p class="brand grow">LastTrack${TEST_HOST ? ' · host' : ''}</p>
      <button class="link" data-action="openGuide" data-kind="${ui.seat.is_host ? 'host' : 'player'}">How to play</button></div>
    <div id="rejoinArea"></div>
    ${guest ? `<div class="card notice row"><div class="grow"><b>Picking for ${esc(guest.nickname)}</b><br><span class="muted small">Their songs, chosen on your phone.</span></div>
      <button class="small" data-action="pickForSelf">Back to my picks</button></div>` : ''}
    <div class="row">
      <div class="grow"><h1>${guest ? `Songs for ${esc(guest.nickname)}` : 'Pick your songs'}</h1><p class="muted">Game code <b>${esc(st.code)}</b></p></div>
      <div class="counter" id="myCount" aria-label="Songs picked"></div>
    </div>
    ${guest ? '' : guideCard(ui.seat.is_host ? 'host' : 'player', st)}
    ${TEST_HOST && !guest ? `<div class="card invite">
      <p class="small muted">Invite players: scan, share the link, or use the code</p>
      <div class="qr" aria-label="QR code to join this game">${qrSvg(shareUrl(st.code))}</div>
      <p class="code center">${esc(st.code)}</p>
      <button class="primary block" data-action="shareInvite">Share invite</button>
      <p class="small ellipsis center"><a id="shareLink" href="${esc(shareUrl(st.code))}" target="_blank" rel="noopener">${esc(shareUrl(st.code))}</a></p>
    </div>` : ''}
    ${guest ? '' : '<p class="muted small">Your picks are secret. Nobody else can see them, not even the host.</p>'}
    ${st.categories.length ? '<div class="card" id="rules"></div>' : ''}
    <div class="card">
      <label for="search">Search songs</label>
      <input id="search" type="search" placeholder="Song or artist" autocomplete="off" enterkeyhint="search">
      <p class="muted small">${esc(catalog.label)}</p>
      <ul class="list" id="results"></ul>
    </div>
    <h2>${guest ? `${esc(guest.nickname)}'s picks` : 'Your picks'}</h2>
    <div class="card"><ul class="list" id="mine"></ul></div>
    <h2>Players</h2>
    <div class="card"><ul class="list" id="players"></ul></div>
    ${ui.seat.is_host ? `<form id="addGuestForm" class="card" autocomplete="off">
      <label for="guestName">Add a player without a phone</label>
      <p class="muted small">You pick their songs for them on this phone.</p>
      <div class="row"><input id="guestName" type="text" maxlength="20" placeholder="e.g. Tezza" class="grow" required>
      <button class="small" type="submit">Add</button></div>
    </form>` : ''}
    ${ui.seat.is_host ? '<div id="musicConnect"></div><button id="go" class="primary block go" data-action="go">GO!</button><div id="startWarn"></div><p id="goHint" class="muted small center"></p><div id="cancelArea"></div>' : '<p id="waitHint" class="muted center"></p>'}`;
  },
  update: () => {
    const st = ui.state;
    const quota = st.song_quota;
    const full = ui.mine.length >= quota;
    $('myCount').textContent = `${ui.mine.length}/${quota}`;
    const covered = new Set(ui.mine.flatMap((m) => m.category_ids || []));
    const missing = st.categories.filter((c) => c.required && !covered.has(c.id));
    if ($('rules')) {
      $('rules').innerHTML = `<p><b>This game's categories</b></p>
        <p class="muted small">Between your ${quota} songs, cover each required category. Tick the boxes under each song.</p>
        <ul class="list">${st.categories.map((c) => `<li class="row">
          <span class="grow">${esc(c.label)}${c.required ? '' : ' <span class="muted small">(optional)</span>'}</span>
          <span class="catstate ${covered.has(c.id) ? 'done' : ''}">${covered.has(c.id) ? '✓ covered' : c.required ? 'needed' : ''}</span>
        </li>`).join('')}</ul>`;
    }

    const mineIds = new Set(ui.mine.map((m) => m.song_id));
    $('results').innerHTML = ui.results.map((s) => {
      const isMine = mineIds.has(s.id);
      const taken = ui.taken.has(s.id);
      const label = isMine ? 'Added' : taken ? 'Taken' : 'Add';
      return `<li class="row">
        ${artwork(s.artworkUrl, s.title)}
        <div class="grow"><div class="ellipsis"><b>${esc(s.title)}</b></div><div class="muted small ellipsis">${esc(s.artist)}${s.year ? ` · ${s.year}` : ''}${s.durationMs ? ` · ${fmtClock(s.durationMs)}` : ''}</div></div>
        <button class="small ${isMine || taken ? '' : 'primary'}" data-action="add" data-id="${esc(s.id)}" ${isMine || taken || full ? 'disabled' : ''}>${label}</button>
      </li>`;
    }).join('');

    $('mine').innerHTML = ui.mine.length ? ui.mine.map((m) => `<li>
        <div class="row">
          ${artwork(m.artwork_url, m.title)}
          <div class="grow"><div class="ellipsis"><b>${esc(m.title)}</b></div><div class="muted small ellipsis">${esc(m.artist)}</div></div>
          <button class="small" data-action="remove" data-id="${esc(m.id)}" aria-label="Remove ${esc(m.title)}">Remove</button>
        </div>
        ${st.categories.length ? `<fieldset class="tags"><legend class="muted small">This song covers:</legend>${st.categories.map((c) => {
          const on = (m.category_ids || []).includes(c.id);
          return `<label class="tagbox"><input type="checkbox" ${on ? 'checked' : ''} ${ui.busy ? 'disabled' : ''} data-tag-song="${esc(m.id)}" data-cat="${esc(c.id)}"> <span>${esc(c.label)}</span></label>`;
        }).join('')}</fieldset>` : ''}
      </li>`).join('') : `<li class="muted">Search above and add ${quota} songs.</li>`;

    $('players').innerHTML = st.players.map((p) => {
      const done = p.complete;
      const needsTags = !done && p.submitted_count >= quota;
      return `<li class="row">
        <div class="grow"><b>${esc(p.nickname)}</b>${p.is_host ? ' <span class="muted small">host</span>' : ''}${p.is_guest ? ' <span class="muted small">added by host</span>' : ''}${needsTags ? '<br><span class="muted small">categories not covered yet</span>' : ''}</div>
        <span class="pill ${done ? 'ok' : ''}">${p.submitted_count}/${quota}${done ? ' ✓' : ''}</span>
        ${ui.seat.is_host && p.is_guest && ui.actingAs !== p.id ? `<button class="small" data-action="pickFor" data-id="${esc(p.id)}">Pick songs</button>` : ''}
        ${ui.seat.is_host && !p.is_host ? `<button class="small" data-action="kick" data-id="${esc(p.id)}" aria-label="Remove ${esc(p.nickname)}">Remove</button>` : ''}
      </li>`;
    }).join('');

    const everyoneFull = st.players.length >= 2 && st.players.every((p) => p.complete);
    if (ui.seat.is_host) {
      const unfinished = st.players.filter((p) => !p.complete);
      const finished = st.players.length - unfinished.length;
      $('go').disabled = st.players.length < 2 || ui.busy;
      if (WEB_PLAYBACK) {
        $('musicConnect').innerHTML = player.authorized
          ? '<p class="muted small center">Apple Music connected. Songs will play on this page.</p>'
          : `<div class="card"><p class="small"><b>Before you start:</b> connect Apple Music so the songs play on this page. Use the Apple ID with the subscription.</p>
              <button class="block" data-action="connectMusic" ${ui.busy ? 'disabled' : ''}>Connect Apple Music</button></div>`;
      }
      $('goHint').textContent = st.players.length < 2 ? 'Waiting for players to join.'
        : unfinished.length ? `Still picking: ${unfinished.map((p) => p.nickname).join(', ')}.` : 'Everyone is ready. Press GO to shuffle and start.';
      if (!unfinished.length) ui.confirmStart = false;
      $('startWarn').innerHTML = ui.confirmStart ? `<div class="card warn" role="alert">
          <p><b>Not everyone is finished</b></p>
          <ul class="plain">${unfinished.map((p) => `<li>${esc(p.nickname)} ${p.submitted_count < quota
            ? `still has ${quota - p.submitted_count}/${quota} songs to go`
            : 'still has categories to cover'}</li>`).join('')}</ul>
          ${finished >= 2
            ? `<p class="muted small">If you start now, they sit this game out and their picks are dropped.</p>
               <button class="primary block" data-action="goForce" ${ui.busy ? 'disabled' : ''}>Fuck that guy, let's get started</button>`
            : '<p class="muted small">You need at least 2 finished players to start.</p>'}
          <button class="block" data-action="cancelStart">Wait for them</button>
        </div>` : '';
      $('go').hidden = !!ui.confirmStart;
    } else {
      $('waitHint').textContent = !full ? `Pick ${quota - ui.mine.length} more.`
        : missing.length ? `Tick boxes to cover: ${missing.map((c) => c.label).join('; ')}.`
        : "You're all set. You can still swap songs until the host presses GO.";
    }
  },
};

// Like the paper tally: each player's songs played so far, crossed out once they're out.
function leaderboard(st) {
  return st.players.map((p) => {
    const tag = { in: 'IN', out: 'OUT', winner: 'WINNER', sat_out: 'SAT OUT' }[p.status] || 'IN';
    const count = p.status === 'sat_out' ? '' : `${p.played_count ?? 0}/${st.song_quota}`;
    const me = p.id === ui.seat.participant_id ? ' <span class="muted small">you</span>' : '';
    return `<li class="row ${p.status === 'out' || p.status === 'sat_out' ? 'isout' : ''}">
      <span class="grow name">${esc(p.nickname)}${me}</span>
      <span class="tally">${count}</span>
      <span class="status ${p.status === 'winner' ? 'win' : p.status === 'in' ? 'in' : 'out'}">${tag}</span>
    </li>`;
  }).join('');
}

const countdownNo = (position, total) => total - position + 1;

// Final standings: winner first, then everyone else in reverse order of going out
// (a player is out after their last song plays). Players who sat out go last.
function standings(history, total, players = []) {
  const last = new Map();
  for (const h of history) last.set(h.owner_nickname, Math.max(last.get(h.owner_nickname) || 0, h.position));
  const rows = [...last.entries()].sort((a, b) => b[1] - a[1])
    .map(([name, pos], i) => ({ name, place: i + 1, note: i === 0 ? 'winner' : `out after #${countdownNo(pos, total)}` }));
  for (const p of players) if (p.status === 'sat_out') rows.push({ name: p.nickname, place: null, note: 'sat out' });
  return rows;
}
function standingsHtml(rows) {
  return `<h2>Final standings</h2><div class="card"><ol class="list board standings">${rows.map((r) => `<li class="row ${r.place === 1 ? 'first' : ''}">
      <span class="place">${r.place ? `${r.place}.` : '–'}</span>
      <span class="grow name">${esc(r.name)}</span>
      <span class="status ${r.place === 1 ? 'win' : 'out'}">${esc(r.note)}</span>
    </li>`).join('')}</ol></div>`;
}
function categoryLine(h) {
  return h.categories?.length ? `<div class="small cats">${h.categories.map((c) => `<span class="chip on static">${esc(c)}</span>`).join('')}</div>` : '';
}

function historyItems(list, total) {
  return list.map((h) => `<li class="row">
      ${artwork(h.artwork_url, h.title)}
      <div class="grow">
        <div class="ellipsis"><b>${esc(h.title)}</b>${h.outcome === 'unplayable' ? ' <span class="muted small">(couldn\'t play)</span>' : h.outcome === 'skipped' ? ' <span class="muted small">(skipped)</span>' : ''}</div>
        <div class="muted small ellipsis">${esc(h.artist)} · picked by <b>${esc(h.owner_nickname)}</b></div>
        ${categoryLine(h)}
      </div>
      <span class="countno small">#${countdownNo(h.position, total)}</span>
    </li>`).join('');
}

views.game = {
  shell: () => `
    <p class="brand">LastTrack${TEST_HOST ? ' · host' : ''}</p>
    ${ui.state.players.find((p) => p.id === ui.seat.participant_id)?.status === 'sat_out'
      ? '<p class="card muted small center">You sat this one out, so you\'re watching. Finish your picks faster next time!</p>' : ''}
    <div id="rejoinArea"></div>
    <div id="stage"></div>
    <div id="hostControls"></div>
    <div class="stats">
      <div class="stat"><span class="muted small">Tracks left</span><b id="left"></b></div>
      <div class="stat"><span class="muted small">Time left</span><b id="timeLeft"></b></div>
    </div>
    <h2>Leaderboard</h2>
    <div class="card"><ul class="list board" id="board"></ul></div>
    <h2>Played so far</h2>
    <div class="card"><ul class="list" id="history"></ul></div>
    <div id="peekArea"></div>
    <div id="cancelArea"></div>`,
  update: () => {
    const st = ui.state;
    const np = st.now_playing;
    let stage = '';
    if (st.phase === 'ready') {
      stage = '<div class="card reveal"><p class="muted">Shuffled and locked.</p><p class="who">Get ready</p><p class="muted">The host is starting the first song.</p></div>';
    } else if (st.phase === 'reveal' && st.last_reveal) {
      const r = st.last_reveal;
      stage = `<div class="card reveal">
        <p class="muted">Number ${countdownNo(r.position, st.total_tracks)} was</p>
        <p><b>${esc(r.title)}</b> · ${esc(r.artist)}${r.outcome === 'skipped' ? ' <span class="muted small">(skipped)</span>' : r.outcome === 'unplayable' ? ' <span class="muted small">(couldn\'t play)</span>' : ''}</p>
        ${categoryLine(r)}
        <p class="muted">picked by</p>
        <p class="who">${esc(r.owner_nickname)}</p>
        <p class="status ${r.owner_eliminated ? 'out' : 'in'}">${esc(r.owner_nickname)} ${r.owner_eliminated ? 'is OUT' : 'is still IN'}</p>
        <p class="muted small">Waiting for the host to play the next song.</p>
      </div>`;
    } else if (st.phase === 'failed') {
      stage = '<div class="card notice"><p><b>Playback problem</b></p><p class="muted">The host is sorting it out.</p></div>';
    } else if (np) {
      stage = `<div class="card">
        <div class="row"><span class="countbig">#${countdownNo(np.position, st.total_tracks)}</span>
          <p class="muted small grow" style="text-align:right">${st.phase === 'paused' ? 'Paused' : 'Now playing'} · track ${np.position} of ${st.total_tracks}</p></div>
        <div class="row">${artwork(np.artwork_url, np.title, true)}
          <div class="grow"><div style="font-size:20px;font-weight:750">${esc(np.title)}</div><div class="muted">${esc(np.artist)}</div>
          ${np.owner_nickname
            ? `<p class="nowowner">Picked by <b>${esc(np.owner_nickname)}</b></p>${categoryLine(np)}`
            : `<p class="muted small">Whose is it? Revealed ${st.reveal_at === 'near_end' ? '20 seconds before the end' : 'when it finishes'}.</p>`}</div></div>
        <div class="progress"><div id="bar"></div></div>
        <div class="times"><span id="elapsed"></span><span>${np.duration_ms ? fmtClock(np.duration_ms) : '–'}</span></div>
      ${st.history.length ? (() => { const h = st.history[st.history.length - 1];
          return `<p class="muted small beforethis">Before this: #${countdownNo(h.position, st.total_tracks)} ${esc(h.title)}, picked by <b>${esc(h.owner_nickname)}</b>${h.outcome === 'skipped' ? ' (skipped)' : ''}</p>`; })() : ''}
      </div>`;
    }
    $('stage').innerHTML = stage;
    $('hostControls').innerHTML = TEST_HOST ? hostControls(st) : '';
    $('left').textContent = st.remaining_count;
    $('board').innerHTML = leaderboard(st);
    $('history').innerHTML = st.history.length ? historyItems([...st.history].reverse(), st.total_tracks) : '<li class="muted">Nothing yet.</li>';
    tick();
  },
};

views.result = {
  shell: () => `
    <p class="brand">LastTrack${TEST_HOST ? ' · host' : ''}</p>
    <div id="banner"></div>
    <div id="standings"></div>
    <button class="block" data-action="share">Share the countdown</button>
    <div id="rematch"></div>
    <h2>The full countdown</h2>
    <div class="card"><ul class="list" id="history"></ul></div>
    <p class="muted small center">Saved on this device under Past countdowns.</p>
    <button class="block" data-action="leave">Done</button>`,
  update: () => {
    const st = ui.state;
    const last = st.last_reveal;
    $('banner').innerHTML = `<div class="card banner">
      <p class="muted">Last track wins</p>
      <p class="who">${esc(st.winner?.nickname || '')}</p>
      ${last ? `<p class="muted">with Number 1: <b>${esc(last.title)}</b> by ${esc(last.artist)}</p>${categoryLine(last)}` : ''}
    </div>`;
    $('history').innerHTML = historyItems(st.history, st.total_tracks);
    $('standings').innerHTML = standingsHtml(standings(st.history, st.total_tracks, st.players));
    if (st.status === 'finished') rememberCountdown(st);
    if (ui.seat.is_host) {
      $('rematch').innerHTML = '<button class="primary block" data-action="rematch">Play again</button>';
    } else if (st.rematch_code) {
      $('rematch').innerHTML = '<button class="primary block" data-action="joinRematch">Join the rematch</button>';
    } else {
      $('rematch').innerHTML = '<p class="muted center">If the host starts a rematch, a button will appear here.</p>';
    }
  },
};

// First-time guide, dismissed per device ("Got it"), reopened from "How to play".
const GUIDE_KEY = 'lt-guide-dismissed';
const guideDismissed = (kind) => { try { return localStorage.getItem(`${GUIDE_KEY}-${kind}`) === '1'; } catch { return false; } };
function guideCard(kind, st) {
  if (guideDismissed(kind) && ui.guideOpen !== kind) return '';
  const quota = st.song_quota;
  const steps = kind === 'host' ? [
    'Invite everyone: let them scan the QR code, tap <b>Share invite</b> for the group chat, or read out the code.',
    'No phone? Use <b>Add a player without a phone</b> and pick their songs for them.',
    `Pick your own ${quota} songs too. The list below shows who's done, e.g. "Tim ${quota - 1}/${quota}".`,
    '<b>Connect Apple Music</b> before you start, with the Apple ID that has the subscription.',
    'Press <b>GO!</b> to shuffle and start. Songs then play back to back by themselves. <b>Restart song</b> and <b>Skip song</b> are there if you need them.',
    'Keep this page open. <b>Peek</b> spoils it for you only; <b>Cancel game</b> ends it for everyone.',
  ] : [
    `Search for a song and tap <b>Add</b>. Pick ${quota}.`,
    st.categories.length ? 'Tick the boxes under each song for the categories it covers. Between your songs, cover every required one.' : null,
    'Your picks are secret. You can swap them until the host presses GO.',
    { end: "Then just watch. After each song you'll see who picked it.", start: "Then just watch. As each song plays you'll see who picked it." }[st.reveal_at]
      || "Then just watch. 20 seconds before each song ends you'll see who picked it.",
    'When all your songs have played, you\'re out. Whoever\'s song plays last wins.',
  ].filter(Boolean);
  return `<div class="card guide" id="guide">
    <p><b>${kind === 'host' ? 'Running the game' : 'How to play'}</b></p>
    <ol>${steps.map((x) => `<li>${x}</li>`).join('')}</ol>
    <button class="block" data-action="dismissGuide" data-kind="${kind}">Got it</button>
  </div>`;
}

const PAST_KEY = 'lt-past-countdowns';
const fmtDate = (ms) => new Date(ms).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
function loadPast() {
  try { return JSON.parse(localStorage.getItem(PAST_KEY) || '[]'); } catch { return []; }
}
function savePast(list) {
  try { localStorage.setItem(PAST_KEY, JSON.stringify(list.slice(0, 50))); } catch { /* storage full or private mode */ }
}
// Keep a copy of a finished game's countdown on this device (revealed information only).
function rememberCountdown(st) {
  const list = loadPast();
  if (list.some((x) => x.room_id === st.room_id)) return;
  list.unshift({
    room_id: st.room_id, code: st.code, saved_at: Date.now(), winner: st.winner?.nickname || '',
    total_tracks: st.total_tracks, song_quota: st.song_quota, history: st.history,
  });
  savePast(list.sort((a, b) => b.saved_at - a.saved_at));
}
function pastArea() {
  const el = $('past');
  if (!el) return;
  const list = loadPast();
  el.innerHTML = list.length ? `<h2>Past countdowns</h2><div class="card"><ul class="list">${list.map((x) => `<li>
      <button class="rowbtn" data-action="openPast" data-id="${esc(x.room_id)}">
        <span class="grow"><b>${esc(fmtDate(x.saved_at))}</b><br><span class="muted small">Winner: ${esc(x.winner)} · ${x.history.length} songs</span></span>
        <span class="muted">›</span>
      </button></li>`).join('')}</ul></div>` : '';
}

views.past = {
  shell: () => {
    const x = loadPast().find((p) => p.room_id === ui.pastId);
    if (!x) return '<p class="muted">Not found.</p><button class="block" data-action="closePast">Back</button>';
    return `
    <p class="brand">LastTrack</p>
    <button class="link" data-action="closePast">‹ Back</button>
    <div class="card banner">
      <p class="muted">${esc(fmtDate(x.saved_at))} · Last track wins</p>
      <p class="who">${esc(x.winner)}</p>
    </div>
    ${standingsHtml(standings(x.history, x.total_tracks))}
    <button class="primary block" data-action="sharePast">Share the countdown</button>
    <h2>The full countdown</h2>
    <div class="card"><ul class="list">${historyItems(x.history, x.total_tracks)}</ul></div>
    <button class="link danger" data-action="deletePast">Delete this countdown from this device</button>`;
  },
};

// Plain-text countdown for the group chat: #N down to Number 1, with who picked each song.
function countdownText(st, date = Date.now()) {
  const lines = st.history.map((h) => {
    const cats = h.categories?.length ? ` [${h.categories.join(', ')}]` : '';
    const note = h.outcome === 'unplayable' ? ' (unplayable)' : h.outcome === 'skipped' ? ' (skipped)' : '';
    return `#${countdownNo(h.position, st.total_tracks)} ${h.title} - ${h.artist} (${h.owner_nickname})${cats}${note}`;
  });
  const winner = typeof st.winner === 'string' ? st.winner : st.winner?.nickname || '?';
  const table = standings(st.history, st.total_tracks, st.players || [])
    .map((r) => `${r.place ? `${r.place}.` : '-'} ${r.name} (${r.note})`);
  return [`LastTrack countdown, ${fmtDate(date)}. Winner: ${winner}`, '', 'Final standings:', ...table, '', 'The countdown:', ...lines].join('\n');
}

// Host only: peek at what's still to come, after a spoiler warning.
function peekArea() {
  const el = $('peekArea');
  if (!el || !ui.seat?.is_host) return;
  const mode = ui.peek ? 'list' : ui.confirmPeek ? 'confirm' : 'link';
  if (mode === 'link') {
    if (el.dataset.mode !== 'link') el.innerHTML = '<button class="link" data-action="askPeek">Peek at what\'s coming</button>';
  } else if (mode === 'confirm') {
    if (el.dataset.mode !== 'confirm') el.innerHTML = `<div class="card warn" role="alertdialog">
        <p><b>Are you sure you want to ruin the surprise for yourself?</b></p>
        <p class="muted small">Only you will see it. Players never do.</p>
        <button class="primary block" data-action="doPeek">Yes, show me</button>
        <button class="block" data-action="noPeek">No, keep it a surprise</button>
      </div>`;
  } else {
    const st = ui.state;
    const pos = st.now_playing?.position ?? st.history.length + 1;
    if (ui.peekPos !== pos && !ui.peekLoading) refreshPeek(pos);
    el.innerHTML = `<h2>Still to come <span class="muted small">(only you can see this)</span></h2>
      <div class="card"><ul class="list">${ui.peek.map((x) => `<li class="row">
        <span class="countno">#${countdownNo(x.position, st.total_tracks)}</span>
        <div class="grow"><div class="ellipsis"><b>${esc(x.title)}</b>${x.is_current ? ' <span class="muted small">now</span>' : ''}</div>
          <div class="muted small ellipsis">${esc(x.artist)} · picked by <b>${esc(x.owner_nickname)}</b></div>
          ${categoryLine(x)}</div>
      </li>`).join('') || '<li class="muted">Nothing left.</li>'}</ul></div>
      <button class="block" data-action="hidePeek">Hide</button>`;
  }
  el.dataset.mode = mode;
}

async function refreshPeek(pos) {
  ui.peekLoading = true;
  try {
    ui.peek = await rpc('host_peek_upcoming', { p_room_id: ui.roomId });
    ui.peekPos = pos;
  } catch (e) { toast(friendly(e)); } finally { ui.peekLoading = false; if (ui.peek) peekArea(); }
}

// Host: players asking to get back into their seat.
function rejoinArea() {
  const el = $('rejoinArea');
  if (!el) return;
  const reqs = ui.seat?.is_host ? (ui.state?.rejoin_requests || []) : [];
  el.innerHTML = reqs.map((q) => `<div class="card warn row">
      <div class="grow"><b>${esc(q.nickname)}</b> wants to rejoin<br><span class="muted small">Lost their page or changed phone</span></div>
      <button class="small primary" data-action="allowRejoin" data-id="${esc(q.id)}">Let them in</button>
      <button class="small" data-action="denyRejoin" data-id="${esc(q.id)}">No</button>
    </div>`).join('');
}

function cancelArea() {
  const el = $('cancelArea');
  if (!el || !ui.seat?.is_host) return;
  if (!ui.confirmCancel) {
    if (!el.querySelector('[data-action=askCancel]')) {
      el.innerHTML = '<button class="link danger" data-action="askCancel">Cancel game</button>';
    }
    return;
  }
  if (el.querySelector('#cancelYes')) return; // keep what the host is typing
  el.innerHTML = `<div class="card warn" role="alertdialog" aria-labelledby="cancelTitle">
      <p id="cancelTitle"><b>Are you REALLY sure you want to cancel the awesomeness?</b></p>
      <p class="muted small">The game ends for everyone. Songs that haven't played yet are deleted and never revealed.</p>
      <label for="cancelYes">Type <b>yes</b> to cancel</label>
      <input id="cancelYes" type="text" autocomplete="off" autocapitalize="off" spellcheck="false">
      <button class="danger block" id="cancelConfirm" data-action="doCancel" disabled>Cancel the game</button>
      <button class="block" data-action="keepGame">No, keep playing</button>
    </div>`;
  $('cancelYes').focus();
}

function render() {
  // Stop picking for a guest once the game starts or the guest is removed.
  if (ui.actingAs && ui.state && (ui.state.status !== 'lobby' || !ui.state.players.some((p) => p.id === ui.actingAs))) {
    ui.actingAs = null;
    ui.viewKey = null;
    if (ui.state.status === 'lobby') loadMine();
  }
  let key;
  if (ui.rejoin) key = 'rejoin';
  else if (ui.pastId) key = 'past';
  else if (ui.removed) key = 'removed';
  else if (!ui.roomId) key = TEST_HOST ? 'create' : 'join';
  else if (!ui.state) key = 'loading';
  else key = { lobby: 'lobby', playing: 'game', finished: 'result', cancelled: 'cancelled' }[ui.state.status];
  const rejoinStep = ui.rejoin ? `${ui.rejoin.waiting || ''}${ui.rejoin.declined || ''}` : '';
  if (key !== ui.viewKey || (key === 'past' && ui.pastShown !== ui.pastId) || (key === 'rejoin' && ui.rejoinShown !== rejoinStep)) {
    ui.rejoinShown = rejoinStep;
    ui.pastShown = ui.pastId;
    toastEl.hidden = true; // a message from the previous screen no longer applies
    app.innerHTML = views[key].shell();
    ui.viewKey = key;
    if (key === 'lobby') wireSearch();
  }
  views[key].update?.();
  if (key === 'join' || key === 'create') pastArea();
  peekArea();
  rejoinArea();
  cancelArea();
}

// Smooth progress and time-left between server updates.
function tick() {
  const st = ui.state;
  if (!st || ui.viewKey !== 'game') return;
  const np = st.now_playing;
  const tl = $('timeLeft');
  if (tl) tl.textContent = `${st.remaining_is_estimate ? '≈ ' : ''}${fmtLeft(liveRemaining())}`;
  if (np && $('bar')) {
    const el = liveElapsed();
    $('elapsed').textContent = fmtClock(Math.min(el, np.duration_ms || el));
    $('bar').style.width = np.duration_ms ? `${Math.min(100, (el / np.duration_ms) * 100)}%` : '0%';
  }
  if (TEST_HOST && !WEB_PLAYBACK) mockPlayerTick();
  revealTick();
  autoPlayTick();
}
setInterval(tick, 1000);

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function wireSearch() {
  let timer;
  let seq = 0;
  ui.clearSearch = () => {
    clearTimeout(timer);
    seq++; // ignore any search still in flight
    if ($('search')) $('search').value = '';
    ui.results = [];
  };
  $('search').addEventListener('input', (e) => {
    clearTimeout(timer);
    const term = e.target.value;
    timer = setTimeout(async () => {
      const mySeq = ++seq;
      try {
        const res = await catalog.search(term);
        if (mySeq === seq) { ui.results = res; render(); }
      } catch (err) {
        toast(friendly(err));
      }
    }, 250);
  });
}

// ---------------------------------------------------------------------------
// Test host: mock playback that drives the same server API as the iOS host app.
// ---------------------------------------------------------------------------

function hostControls(st) {
  const b = (action, label, cls = '') => `<button class="${cls}" data-action="${action}" ${ui.busy ? 'disabled' : ''}>${label}</button>`;
  const np = st.now_playing;
  let inner = '';
  if (WEB_PLAYBACK && !player.authorized) {
    inner = `<p class="small">Sign in to Apple Music to play the songs here. Use the Apple ID with the Apple Music subscription.</p>${b('connectMusic', 'Connect Apple Music', 'primary block')}`;
  } else if (WEB_PLAYBACK && ui.needsTap && ['playing', 'paused'].includes(st.phase)) {
    inner = b('startAudio', 'Tap to start the song', 'primary block');
  } else if (st.phase === 'ready') inner = b('play', 'Play first song', 'primary block');
  else if (st.phase === 'reveal' && WEB_PLAYBACK && autoPlayOn()) {
    inner = `<p class="center autonext">Next song in <b id="autoNext">${Math.ceil(autoWaitLeft(st) / 1000)}</b>s</p>${b('play', 'Play now', 'primary block')}`;
  } else if (st.phase === 'reveal') inner = b('play', 'Play next song', 'primary block');
  else if (st.phase === 'playing' && WEB_PLAYBACK && ui.mkPosition !== np?.position) {
    inner = b('play', 'Continue playing', 'primary block'); // e.g. after reloading the page
  } else if (st.phase === 'playing') inner = `<div class="row">${b('pause', 'Pause')}${b('restart', 'Restart song')}${b('skip', 'Skip song')}${b('fail', WEB_PLAYBACK ? 'Song won\'t play' : 'Simulate playback failure', 'small')}</div>`;
  else if (st.phase === 'paused') inner = `${b('resume', 'Resume', 'primary block')}<div class="row" style="margin-top:8px">${b('restart', 'Restart song')}${b('skip', 'Skip song')}</div>`;
  else if (st.phase === 'failed') inner = `<div class="row">${b('play', 'Retry', 'primary')}${b('unplayable', 'Mark as unplayable')}${b('skip', 'Skip song')}</div>`;
  const note = WEB_PLAYBACK ? 'Host controls · Apple Music plays here. Keep this page open.' : 'Host controls (mock playback, no audio)';
  const auto = WEB_PLAYBACK ? `<label class="row autotoggle"><input type="checkbox" id="autoPlay" ${autoPlayOn() ? 'checked' : ''}>
      <span>Play songs back to back${revealHoldMs(st) ? ` <span class="muted small">(next one starts ${revealHoldMs(st) / 1000}s after each reveal)</span>` : ''}</span></label>` : '';
  return `<div class="card"><p class="muted small">${note}</p>${inner}${auto}</div>`;
}

// How long until auto-play starts the next song (counted from when this reveal appeared).
function autoWaitLeft(st) {
  const pos = st.last_reveal?.position;
  if (ui.autoRevealPos !== pos) { ui.autoRevealPos = pos; ui.autoRevealAt = performance.now(); }
  return Math.max(0, revealHoldMs(st) - (performance.now() - ui.autoRevealAt));
}
// "20 seconds before the end": the host page asks the server to show the owner then.
const REVEAL_BEFORE_END_MS = 20000;
function revealTick() {
  const st = ui.state;
  const np = st?.now_playing;
  if (!TEST_HOST || !ui.seat?.is_host || st?.reveal_at !== 'near_end' || !np || np.owner_nickname) return;
  if (st.phase !== 'playing' || ui.revealAsked === np.position) return;
  if (liveElapsed() < (np.duration_ms || 30000) - REVEAL_BEFORE_END_MS) return;
  ui.revealAsked = np.position;
  rpc('host_reveal_owner', { p_room_id: ui.roomId, p_position: np.position })
    .then(() => refresh())
    .catch(() => { setTimeout(() => { if (ui.revealAsked === np.position) ui.revealAsked = null; }, 3000); });
}

function autoPlayTick() {
  const st = ui.state;
  if (!WEB_PLAYBACK || !ui.seat?.is_host || st?.phase !== 'reveal' || !autoPlayOn() || !player.authorized) return;
  const left = autoWaitLeft(st);
  if ($('autoNext')) $('autoNext').textContent = Math.ceil(left / 1000);
  if (left <= 0 && !ui.busy && !ui.autoStarting) {
    ui.autoStarting = true;
    withBusy(() => playCurrent()).finally(() => { ui.autoStarting = false; });
  }
}

// Web playback: ask the server for the current (or next) song and play exactly that one.
// host_play also recovers after a reload, returning how far into the song we were.
async function playCurrent() {
  if (!player.authorized) await player.connect();
  const r = await rpc('host_play', { p_room_id: ui.roomId });
  ui.mkPosition = r.position;
  try {
    await player.playSong(r.song_id, r.elapsed_ms || 0, { start: r.phase !== 'paused' });
  } catch (e) {
    if (e?.name === 'NotAllowedError') ui.needsTap = true; // browser wants a fresh tap
    else {
      await rpc('host_report_failure', { p_room_id: ui.roomId, p_position: r.position }).catch(() => {});
      toast("Apple Music couldn't play that song.");
    }
  }
  await refresh();
}

if (player) {
  player.on('ended', async () => {
    const np = ui.state?.now_playing;
    if (!np || ui.mkPosition !== np.position) return;
    try {
      await rpc('host_complete_track', { p_room_id: ui.roomId, p_position: np.position });
      await refresh();
      // Straight into the next song (no waiting for the next timer tick).
      if (autoPlayOn() && !revealHoldMs() && ui.state?.phase === 'reveal' && !ui.autoStarting) {
        ui.autoStarting = true;
        try { await playCurrent(); } finally { ui.autoStarting = false; }
        return;
      }
    } catch (e) {
      // Usually a 30-second preview: this Apple ID has no Apple Music subscription.
      toast(e.message === 'track_not_finished'
        ? 'Only part of the song played. Check this Apple ID has an Apple Music subscription.'
        : friendly(e));
    }
    await refresh();
  });
  // Keep the game clock in step if the music is paused or resumed outside the page
  // (lock screen, headphones, Control Centre).
  player.on('state', async (state) => {
    const st = ui.state;
    const np = st?.now_playing;
    if (!np || ui.mkPosition !== np.position) return;
    const want = state === 'paused';
    if (want === (st.phase === 'paused') || !['playing', 'paused'].includes(st.phase)) return;
    await rpc('host_set_paused', { p_room_id: ui.roomId, p_position: np.position, p_paused: want }).catch(() => {});
    await refresh();
  });
  player.on('error', async () => {
    const np = ui.state?.now_playing;
    if (!np || ui.mkPosition !== np.position) return;
    await rpc('host_report_failure', { p_room_id: ui.roomId, p_position: np.position }).catch(() => {});
    await refresh();
  });
  // Warm up (and pick up a sign-in remembered from last time); errors surface on connect/play.
  player.load().then(() => render()).catch(() => {});
}

async function mockPlayerTick() {
  const st = ui.state;
  const np = st?.now_playing;
  if (!np || st.phase !== 'playing' || !np.is_running || ui.completing) return;
  const dur = np.duration_ms || 30000;
  if (liveElapsed() < dur + REVEAL_GRACE_MS) return;
  ui.completing = true;
  try {
    await rpc('host_complete_track', { p_room_id: ui.roomId, p_position: np.position });
    await refresh();
  } catch (e) {
    if (e.message !== 'track_not_finished') toast(friendly(e));
  } finally {
    setTimeout(() => { ui.completing = false; }, 1500);
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function withBusy(fn) {
  if (ui.busy) return;
  ui.busy = true;
  render();
  try { await fn(); } catch (e) { toast(friendly(e)); } finally { ui.busy = false; render(); }
}

const actions = {
  async tag(id, data) {
    const m = ui.mine.find((x) => x.id === id);
    if (!m) return;
    const set = new Set(m.category_ids || []);
    if (set.has(data.cat)) set.delete(data.cat); else set.add(data.cat);
    await rpc('set_nomination_categories', { p_room_id: ui.roomId, p_nomination_id: id, p_category_ids: [...set], p_as: ui.actingAs || null });
    await loadMine();
  },
  async addCustomCat() {
    const input = $('customCat');
    const label = input.value.trim().replace(/\s+/g, ' ');
    if (!label) return;
    if (ui.catDraft.some((c) => c.label.toLowerCase() === label.toLowerCase())) { toast('That category is already in the list.'); return; }
    ui.catDraft.push({ label, required: true, on: true });
    input.value = '';
    render();
  },
  async add(id) {
    const s = ui.results.find((r) => r.id === id);
    if (!s) return;
    const res = await rpc('add_nomination', {
      p_room_id: ui.roomId, p_song_id: s.id, p_title: s.title, p_artist: s.artist,
      p_duration_ms: s.durationMs, p_artwork_url: s.artworkUrl, p_as: ui.actingAs || null,
    });
    if (!res.ok) {
      if (res.error === 'already_selected') ui.taken.add(s.id);
      toast(friendly(res.error));
    } else {
      // Ready for the next search.
      ui.clearSearch?.();
      toast(`Added ${s.title}`);
    }
    await loadMine();
  },
  async remove(id) {
    await rpc('remove_nomination', { p_room_id: ui.roomId, p_nomination_id: id, p_as: ui.actingAs || null });
    await loadMine();
  },
  async kick(id) {
    const p = ui.state.players.find((x) => x.id === id);
    if (!confirm(`Remove ${p?.nickname} from the game? Their songs will be dropped.`)) return;
    await rpc('remove_participant', { p_room_id: ui.roomId, p_participant_id: id });
  },
  async go() {
    if (ui.state.players.some((p) => !p.complete)) { ui.confirmStart = true; return; }
    await startGame(false);
  },
  async goForce() { await startGame(true); },
  async share() {
    // Called straight from the tap (no await before), as the share sheet requires.
    await shareOrCopy({ title: 'LastTrack countdown', text: countdownText(ui.state) }, 'Countdown copied. Paste it into the group chat.');
  },
  async shareInvite() {
    const url = shareUrl(ui.state.code);
    await shareOrCopy({ title: 'Join LastTrack', text: `Join our LastTrack game! Pick your songs here. Code: ${ui.state.code}`, url },
      'Invite copied. Paste it into the group chat.');
  },
  async openPast(id) { ui.pastId = id; },
  async pickFor(id) { await switchPicker(id); },
  async rejoinAs(id) {
    const n = ui.rejoin.names.find((x) => x.participant_id === id);
    const req = await rpc('request_rejoin', { p_code: ui.rejoin.code, p_participant_id: id });
    Object.assign(ui.rejoin, { waiting: req.room_id, waitingName: n?.nickname || '', declined: false });
    pollRejoin();
  },
  async rejoinCancel() { ui.rejoin = null; },
  async allowRejoin(id) { await rpc('host_answer_rejoin', { p_room_id: ui.roomId, p_request_id: id, p_allow: true }); await refresh(); },
  async denyRejoin(id) { await rpc('host_answer_rejoin', { p_room_id: ui.roomId, p_request_id: id, p_allow: false }); await refresh(); },
  async dismissGuide(_id, data) {
    try { localStorage.setItem(`${GUIDE_KEY}-${data.kind}`, '1'); } catch { /* private mode */ }
    ui.guideOpen = null;
    ui.viewKey = null;
  },
  async openGuide(_id, data) {
    ui.guideOpen = data.kind;
    ui.viewKey = null;
    window.scrollTo(0, 0);
  },
  async pickForSelf() { await switchPicker(null); },
  async closePast() { ui.pastId = null; },
  async sharePast() {
    const x = loadPast().find((p) => p.room_id === ui.pastId);
    if (x) await shareOrCopy({ title: 'LastTrack countdown', text: countdownText(x, x.saved_at) }, 'Countdown copied. Paste it into the group chat.');
  },
  async deletePast() {
    if (!confirm('Delete this saved countdown from this device?')) return;
    savePast(loadPast().filter((p) => p.room_id !== ui.pastId));
    ui.pastId = null;
  },
  async askPeek() { ui.confirmPeek = true; },
  async noPeek() { ui.confirmPeek = false; },
  async doPeek() {
    ui.confirmPeek = false;
    const pos = ui.state.now_playing?.position ?? ui.state.history.length + 1;
    ui.peek = await rpc('host_peek_upcoming', { p_room_id: ui.roomId });
    ui.peekPos = pos;
  },
  async hidePeek() { ui.peek = null; ui.peekPos = null; },
  async askCancel() { ui.confirmCancel = true; },
  async keepGame() { ui.confirmCancel = false; },
  async doCancel() {
    if ($('cancelYes')?.value.trim().toLowerCase() !== 'yes') return;
    ui.confirmCancel = false;
    player?.stop();
    await rpc('host_cancel_game', { p_room_id: ui.roomId });
    await refresh();
  },
  async cancelStart() { ui.confirmStart = false; },
};

async function startGame(force) {
  ui.confirmStart = false;
  await rpc('lock_room', { p_room_id: ui.roomId, p_force: force });
  if (WEB_PLAYBACK) { await playCurrent(); return; }
  if (TEST_HOST) await rpc('host_play', { p_room_id: ui.roomId });
  await refresh();
}

Object.assign(actions, {
  async play() {
    if (WEB_PLAYBACK) { await playCurrent(); return; }
    await rpc('host_play', { p_room_id: ui.roomId }); await refresh();
  },
  async pause() {
    player?.pause();
    await rpc('host_set_paused', { p_room_id: ui.roomId, p_position: ui.state.now_playing.position, p_paused: true }); await refresh();
  },
  async resume() {
    if (WEB_PLAYBACK && ui.mkPosition !== ui.state.now_playing.position) { await playCurrent(); return; }
    await player?.play();
    await rpc('host_set_paused', { p_room_id: ui.roomId, p_position: ui.state.now_playing.position, p_paused: false }); await refresh();
  },
  async connectMusic() {
    const ok = await player.connect();
    toast(ok ? 'Apple Music connected.' : 'Apple Music sign-in was cancelled.');
  },
  async startAudio() { ui.needsTap = false; await player.play(); },
  async restart() {
    if (!confirm('Restart this song from the beginning?')) return;
    const r = await rpc('host_restart_track', { p_room_id: ui.roomId, p_position: ui.state.now_playing.position });
    if (WEB_PLAYBACK) {
      ui.mkPosition = r.position;
      try { await player.playSong(r.song_id, 0); } catch (e) { if (e?.name === 'NotAllowedError') ui.needsTap = true; else throw e; }
    }
    await refresh();
  },
  async skip() {
    if (!confirm('Skip this song? It will be revealed now and count as played.')) return;
    player?.stop(); // stop the music straight away
    await rpc('host_skip_track', { p_room_id: ui.roomId, p_position: ui.state.now_playing.position });
    await refresh();
  },
  async fail() { player?.pause(); await rpc('host_report_failure', { p_room_id: ui.roomId, p_position: ui.state.now_playing.position }); await refresh(); },
  async unplayable() {
    if (!confirm('Mark this song as unplayable? It will be revealed and count as played.')) return;
    const pos = ui.state.history.length + 1;
    await rpc('host_mark_unplayable', { p_room_id: ui.roomId, p_position: pos });
    await refresh();
  },
  async rematch() {
    const seat = await rpc('create_rematch', { p_room_id: ui.roomId });
    await enterRoom({ ...seat, nickname: ui.seat.nickname });
  },
  async joinRematch() {
    const nick = ui.seat.nickname || store.get('nickname');
    const seat = await rpc('join_room', { p_code: ui.state.rematch_code, p_nickname: nick });
    await enterRoom({ ...seat, nickname: nick });
  },
  async leave() { ui.removed = false; leaveRoom(); },
});

app.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  const fn = actions[btn.dataset.action];
  if (fn) withBusy(() => fn(btn.dataset.id, btn.dataset));
});

app.addEventListener('change', (e) => {
  const t = e.target;
  if (t.id === 'autoPlay') {
    try { localStorage.setItem('lt-autoplay', t.checked ? '1' : '0'); } catch { /* private mode */ }
    if (t.checked) ui.autoRevealAt = performance.now(); // fresh 15 s from now
    render();
    return;
  }
  if (t.dataset.tagSong) {
    if (ui.busy) { t.checked = !t.checked; return; } // ignore taps while saving
    withBusy(() => actions.tag(t.dataset.tagSong, t.dataset));
  } else if (t.name === 'catmode') {
    $('catList').hidden = t.value !== 'use';
  } else if (t.dataset.catIndex !== undefined) {
    ui.catDraft[Number(t.dataset.catIndex)].on = t.checked;
    render();
  } else if (t.dataset.reqIndex !== undefined) {
    ui.catDraft[Number(t.dataset.reqIndex)].required = t.value === '1';
  }
});

app.addEventListener('input', (e) => {
  if (e.target.id === 'cancelYes') $('cancelConfirm').disabled = e.target.value.trim().toLowerCase() !== 'yes';
});

app.addEventListener('keydown', (e) => {
  if (e.target.id === 'cancelYes' && e.key === 'Enter' && !$('cancelConfirm').disabled) { e.preventDefault(); $('cancelConfirm').click(); }
  if (e.target.id === 'customCat' && e.key === 'Enter') { e.preventDefault(); actions.addCustomCat(); }
});

app.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'addGuestForm') {
    const nick = $('guestName').value.trim();
    withBusy(async () => {
      const g = await rpc('host_add_guest', { p_room_id: ui.roomId, p_nickname: nick });
      await refresh();
      await switchPicker(g.participant_id);
      toast(`${g.nickname} added. Pick their songs now.`);
    });
  } else if (e.target.id === 'joinForm') {
    const code = $('code').value.trim().toUpperCase();
    const nick = $('nick').value.trim();
    withBusy(async () => {
      let seat;
      try {
        seat = await rpc('join_room', { p_code: code, p_nickname: nick });
      } catch (e) {
        // Game already started, or the name is taken: maybe it's them on a new phone/browser.
        if (e.message === 'game_already_started' || e.message === 'nickname_taken') {
          const names = await rpc('rejoin_candidates', { p_code: code }).catch(() => []);
          if (names.length) {
            ui.rejoin = { code, names, started: e.message === 'game_already_started' };
            return;
          }
        }
        throw e;
      }
      store.set('nickname', nick);
      await enterRoom({ ...seat, nickname: nick });
    });
  } else if (e.target.id === 'createForm') {
    const nick = $('nick').value.trim();
    const form = new FormData(e.target);
    const quota = Number(form.get('quota'));
    const categories = form.get('catmode') === 'use'
      ? ui.catDraft.filter((c) => c.on).map(({ label, required }) => ({ label, required }))
      : [];
    if (form.get('catmode') === 'use' && !categories.length) {
      toast('Tick at least one category, or choose No categories.');
      return;
    }
    withBusy(async () => {
      const seat = await rpc('create_room', { p_nickname: nick, p_song_quota: quota, p_categories: categories, p_reveal_at: form.get('revealAt') || 'near_end' });
      store.set('nickname', nick);
      await enterRoom({ ...seat, nickname: nick });
    });
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  try {
    await ensureSession();
  } catch {
    app.innerHTML = '<p class="center">Could not connect. Check your internet connection and reload.</p>';
    return;
  }
  const wantedCode = (params.get('code') || '').toUpperCase();
  const saved = store.get('room');
  if (saved) {
    try {
      const seat = await rpc('get_my_seat', { p_room_id: saved });
      const { data } = await sb.from('room_public_state').select('state').eq('room_id', saved).maybeSingle();
      if (!wantedCode || data?.state?.code === wantedCode) {
        await enterRoom(seat);
        return;
      }
    } catch {
      store.del('room');
    }
  }
  render();
}

boot();
