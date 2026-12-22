import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, setupLobby, expectError, fastForward, song } from './helpers.js';

after(() => pool.end());

const count = async (table, roomId) =>
  (await pool.query(`select count(*)::int c from private.${table} where room_id = $1`, [roomId])).rows[0].c;

test('host can cancel in the lobby; picks are deleted and everyone sees cancelled', async () => {
  const g = await setupLobby(3, 3);
  await expectError(g.players[1].user.rpc('host_cancel_game', { p_room_id: g.roomId }), 'host_only');
  const res = await g.host.rpc('host_cancel_game', { p_room_id: g.roomId });
  assert.equal(res.status, 'cancelled');
  assert.equal(await count('nominations', g.roomId), 0);
  const st = await g.players[2].user.state(g.roomId);
  assert.equal(st.status, 'cancelled');
  assert.equal(st.phase, 'cancelled');
  assert.equal(st.now_playing, null);
  assert.equal(st.winner, null);
  await expectError(g.players[1].user.rpc('add_nomination', { p_room_id: g.roomId, ...song() }), 'game_already_started');
  await expectError(g.host.rpc('lock_room', { p_room_id: g.roomId }), 'already_locked');
  // Cancelling twice is harmless.
  assert.equal((await g.host.rpc('host_cancel_game', { p_room_id: g.roomId })).status, 'cancelled');
});

test('cancel mid-game: played songs stay in history, the current and future songs are never revealed', async () => {
  const g = await setupLobby(3, 3);
  await g.host.rpc('lock_room', { p_room_id: g.roomId });
  const first = await g.host.rpc('host_play', { p_room_id: g.roomId });
  await fastForward(g.roomId);
  await g.host.rpc('host_complete_track', { p_room_id: g.roomId, p_position: 1 });
  const second = await g.host.rpc('host_play', { p_room_id: g.roomId });

  await g.host.rpc('host_cancel_game', { p_room_id: g.roomId });
  const st = await g.players[1].user.state(g.roomId);
  assert.equal(st.status, 'cancelled');
  assert.equal(st.history.length, 1);
  assert.equal(st.history[0].song_id, first.song_id);
  assert.equal(st.now_playing, null);
  assert.equal(st.remaining_count, 0);
  assert.ok(!JSON.stringify(st).includes(second.song_id), 'interrupted song not revealed');
  assert.equal(await count('nominations', g.roomId), 1, 'only the played song remains');
  assert.equal(await count('queue_entries', g.roomId), 1);

  await expectError(g.host.rpc('host_play', { p_room_id: g.roomId }), '');
  // Players can still reconnect and see the cancelled game.
  const seat = await g.players[2].user.rpc('get_my_seat', { p_room_id: g.roomId });
  assert.ok(seat);
});

test('a finished game cannot be cancelled', async () => {
  const g = await setupLobby(2, 3);
  await g.host.rpc('lock_room', { p_room_id: g.roomId });
  for (let i = 1; i <= 6; i++) {
    await g.host.rpc('host_play', { p_room_id: g.roomId });
    await fastForward(g.roomId);
    await g.host.rpc('host_complete_track', { p_room_id: g.roomId, p_position: i });
  }
  assert.equal((await g.host.rpc('host_cancel_game', { p_room_id: g.roomId })).status, 'finished');
  assert.equal((await g.host.state(g.roomId)).status, 'finished');
});
