import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, setupLobby, expectError, fastForward, song, newUser } from './helpers.js';

after(() => pool.end());

test('host adds a guest and picks their songs; same rules as everyone', async () => {
  const g = await setupLobby(2, 3);
  const tessa = await g.host.rpc('host_add_guest', { p_room_id: g.roomId, p_nickname: 'Tessa' });
  assert.ok(tessa.ok);
  const gid = tessa.participant_id;
  let st = await g.players[1].user.state(g.roomId);
  const row = st.players.find((p) => p.id === gid);
  assert.equal(row.nickname, 'Tessa');
  assert.equal(row.is_guest, true);
  assert.equal(row.submitted_count, 0);
  assert.equal(st.players.find((p) => p.id === g.players[1].seat.participant_id).is_guest, false);

  // Duplicate name refused; non-hosts can't add guests or pick for them.
  await expectError(g.host.rpc('host_add_guest', { p_room_id: g.roomId, p_nickname: 'tessa' }), 'nickname_taken');
  await expectError(g.players[1].user.rpc('host_add_guest', { p_room_id: g.roomId, p_nickname: 'Nan' }), 'host_only');
  await expectError(g.players[1].user.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: gid }), 'host_only');
  // The host can't pick for a real player.
  await expectError(g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: g.players[1].seat.participant_id }), 'not_a_guest');

  // Picking for Tessa: her picks, not the host's; duplicates still blocked.
  const taken = g.players[1].songs[0];
  assert.equal((await g.host.rpc('add_nomination', { p_room_id: g.roomId, ...taken, p_as: gid })).error, 'already_selected');
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: gid })).id);
  assert.equal((await g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: gid })).error, 'quota_full');
  assert.equal((await g.host.rpc('my_nominations', { p_room_id: g.roomId, p_as: gid })).length, 3);
  assert.equal((await g.host.rpc('my_nominations', { p_room_id: g.roomId })).length, 3, "host's own picks unchanged");
  await g.host.rpc('remove_nomination', { p_room_id: g.roomId, p_nomination_id: ids[2], p_as: gid });
  await g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: gid });
  st = await g.host.state(g.roomId);
  assert.equal(st.players.find((p) => p.id === gid).complete, true);

  // GO: Tessa's songs are in the shuffle; she can win like anyone.
  const lock = await g.host.rpc('lock_room', { p_room_id: g.roomId });
  assert.equal(lock.total_tracks, 9);
  await expectError(g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: gid }), 'game_already_started');
  await expectError(g.host.rpc('host_add_guest', { p_room_id: g.roomId, p_nickname: 'Late' }), 'game_already_started');
  for (let i = 1; i <= 9; i++) {
    await g.host.rpc('host_play', { p_room_id: g.roomId });
    await fastForward(g.roomId);
    await g.host.rpc('host_complete_track', { p_room_id: g.roomId, p_position: i });
  }
  st = await g.players[1].user.state(g.roomId);
  assert.equal(st.status, 'finished');
  assert.equal(st.history.filter((h) => h.owner_id === gid).length, 3, "Tessa's songs played and revealed as hers");
  assert.equal(st.players.find((p) => p.id === gid).played_count, 3);
});

test('a guest can be removed like any player, and the guest seat cannot be joined', async () => {
  const g = await setupLobby(2, 3);
  const t = await g.host.rpc('host_add_guest', { p_room_id: g.roomId, p_nickname: 'Pop' });
  await g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: t.participant_id });
  await g.host.rpc('remove_participant', { p_room_id: g.roomId, p_participant_id: t.participant_id });
  const st = await g.host.state(g.roomId);
  assert.ok(!st.players.some((p) => p.id === t.participant_id));
  await expectError(g.host.rpc('add_nomination', { p_room_id: g.roomId, ...song(), p_as: t.participant_id }), 'not_a_guest');
  // Someone joining with the same name gets their own seat, not the guest's.
  const u = newUser();
  const seat = await u.rpc('join_room', { p_code: g.code, p_nickname: 'Pop' });
  assert.notEqual(seat.participant_id, t.participant_id);
});
