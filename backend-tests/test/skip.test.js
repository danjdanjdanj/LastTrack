import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, setupLobby, expectError, fastForward } from './helpers.js';

after(() => pool.end());

test('host can skip the current song: revealed, counts as played, marked skipped', async () => {
  const g = await setupLobby(2, 3);
  await g.host.rpc('lock_room', { p_room_id: g.roomId });
  await expectError(g.host.rpc('host_skip_track', { p_room_id: g.roomId, p_position: 1 }), 'invalid_state'); // not playing yet
  const first = await g.host.rpc('host_play', { p_room_id: g.roomId });
  await expectError(g.players[1].user.rpc('host_skip_track', { p_room_id: g.roomId, p_position: 1 }), 'host_only');
  await expectError(g.host.rpc('host_skip_track', { p_room_id: g.roomId, p_position: 2 }), 'invalid_state');
  await g.host.rpc('host_skip_track', { p_room_id: g.roomId, p_position: 1 }); // seconds in, no waiting
  let st = await g.players[1].user.state(g.roomId);
  assert.equal(st.phase, 'reveal');
  assert.equal(st.history[0].song_id, first.song_id);
  assert.equal(st.history[0].outcome, 'skipped');
  assert.equal(st.remaining_count, 5);

  // Skipping while paused works too; normal completions are still "played".
  await g.host.rpc('host_play', { p_room_id: g.roomId });
  await g.host.rpc('host_set_paused', { p_room_id: g.roomId, p_position: 2, p_paused: true });
  await g.host.rpc('host_skip_track', { p_room_id: g.roomId, p_position: 2 });
  await g.host.rpc('host_play', { p_room_id: g.roomId });
  await fastForward(g.roomId);
  await g.host.rpc('host_complete_track', { p_room_id: g.roomId, p_position: 3 });
  st = await g.host.state(g.roomId);
  assert.deepEqual(st.history.map((h) => h.outcome), ['skipped', 'skipped', 'played']);

  // Skipping the last song still finishes the game with its owner as the winner.
  for (let i = 4; i <= 6; i++) {
    await g.host.rpc('host_play', { p_room_id: g.roomId });
    await g.host.rpc('host_skip_track', { p_room_id: g.roomId, p_position: i });
  }
  st = await g.players[1].user.state(g.roomId);
  assert.equal(st.status, 'finished');
  assert.equal(st.winner.id ?? st.winner.participant_id, st.history[5].owner_id);
});

test('host can restart the current song from 0:00', async () => {
  const g = await setupLobby(2, 3);
  await g.host.rpc('lock_room', { p_room_id: g.roomId });
  const first = await g.host.rpc('host_play', { p_room_id: g.roomId });
  await pool.query("update private.queue_entries set play_accum_ms = 90000 where room_id = $1 and position = 1", [g.roomId]);
  await expectError(g.players[1].user.rpc('host_restart_track', { p_room_id: g.roomId, p_position: 1 }), 'host_only');
  const r = await g.host.rpc('host_restart_track', { p_room_id: g.roomId, p_position: 1 });
  assert.equal(r.song_id, first.song_id);
  let st = await g.host.state(g.roomId);
  assert.ok(st.now_playing.elapsed_ms < 2000, 'back to the start');
  assert.equal(st.now_playing.is_running, true);
  assert.equal(st.history.length, 0, 'nothing revealed');
  // From paused or failed too; it plays again.
  await g.host.rpc('host_report_failure', { p_room_id: g.roomId, p_position: 1 });
  await g.host.rpc('host_restart_track', { p_room_id: g.roomId, p_position: 1 });
  st = await g.host.state(g.roomId);
  assert.equal(st.phase, 'playing');
  // A restarted song must still play through before it counts.
  await expectError(g.host.rpc('host_complete_track', { p_room_id: g.roomId, p_position: 1 }), 'track_not_finished');
});
