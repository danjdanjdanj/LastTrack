import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, newUser, song, setupLobby, expectError, fastForward } from './helpers.js';

after(() => pool.end());

async function partialLobby() {
  // Host and Player1 full, Player2 has 1 of 3, Player3 has none.
  const g = await setupLobby(4, 3, { fill: false });
  const [h, p1, p2] = g.players;
  for (const p of [h, p1]) for (let i = 0; i < 3; i++) await p.user.rpc('add_nomination', { p_room_id: g.roomId, ...song() });
  const tims = song();
  await p2.user.rpc('add_nomination', { p_room_id: g.roomId, ...tims });
  return { ...g, timsSongId: tims.p_song_id };
}

test('without force, GO is refused while anyone is unfinished', async () => {
  const g = await partialLobby();
  await expectError(g.host.rpc('lock_room', { p_room_id: g.roomId }), 'players_not_ready');
});

test('start anyway: unfinished players sit out, their picks never enter the shuffle', async () => {
  const g = await partialLobby();
  const res = await g.host.rpc('lock_room', { p_room_id: g.roomId, p_force: true });
  assert.equal(res.total_tracks, 6, 'only the two finished players\' songs');
  const st = await g.players[2].user.state(g.roomId);
  assert.deepEqual(st.players.map((p) => p.status), ['in', 'in', 'sat_out', 'sat_out']);
  assert.equal(st.total_tracks, 6);
  const left = await pool.query('select count(*)::int c from private.nominations where room_id = $1', [g.roomId]);
  assert.equal(left.rows[0].c, 6, 'sat-out picks deleted');

  // Spectators can still watch, cannot pick, and are never named as a winner.
  await expectError(g.players[2].user.rpc('add_nomination', { p_room_id: g.roomId, ...song() }), 'game_already_started');
  for (let i = 1; i <= 6; i++) {
    await g.host.rpc('host_play', { p_room_id: g.roomId });
    await fastForward(g.roomId);
    await g.host.rpc('host_complete_track', { p_room_id: g.roomId, p_position: i });
  }
  const fin = await g.players[3].user.state(g.roomId);
  assert.equal(fin.status, 'finished');
  assert.ok(!fin.history.some((h) => h.song_id === g.timsSongId), 'Tim\'s unfinished pick never played');
  assert.deepEqual(fin.players.slice(2).map((p) => p.status), ['sat_out', 'sat_out']);
  assert.ok([g.players[0].seat.participant_id, g.players[1].seat.participant_id].includes(fin.winner.participant_id ?? fin.winner.id));
});

test('start anyway needs at least two finished players', async () => {
  const g = await setupLobby(3, 3, { fill: false });
  for (let i = 0; i < 3; i++) await g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song() });
  await expectError(g.host.rpc('lock_room', { p_room_id: g.roomId, p_force: true }), 'not_enough_players');
  const st = await g.host.state(g.roomId);
  assert.equal(st.status, 'lobby', 'nothing changed');
  assert.ok(st.players.every((p) => p.status === 'in'));
});

test('only the host can force a start', async () => {
  const g = await partialLobby();
  await expectError(g.players[1].user.rpc('lock_room', { p_room_id: g.roomId, p_force: true }), 'host_only');
});
