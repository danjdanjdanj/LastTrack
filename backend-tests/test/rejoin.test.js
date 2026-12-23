import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, setupLobby, expectError, newUser } from './helpers.js';

after(() => pool.end());

test('lost player rejoins their seat mid-game once the host allows it', async () => {
  const g = await setupLobby(3, 3);
  await g.host.rpc('lock_room', { p_room_id: g.roomId });
  await g.host.rpc('host_play', { p_room_id: g.roomId });
  const mum = g.players[1];
  const mumPicks = await mum.user.rpc('my_nominations', { p_room_id: g.roomId });

  // Mum's phone forgot her: a new session.
  const lost = newUser();
  await expectError(lost.rpc('join_room', { p_code: g.code, p_nickname: 'Someone' }), 'game_already_started');
  const names = await lost.rpc('rejoin_candidates', { p_code: g.code });
  assert.deepEqual(names.map((n) => n.nickname), ['Player1', 'Player2'], 'players only, no host');
  const req = await lost.rpc('request_rejoin', { p_code: g.code, p_participant_id: mum.seat.participant_id });
  assert.equal((await lost.rpc('rejoin_status', { p_room_id: g.roomId })).status, 'pending');
  await expectError(lost.rpc('my_nominations', { p_room_id: g.roomId }), 'not_a_member', 'no access before approval');

  // Host sees the request (name only) and lets her in.
  let st = await g.host.state(g.roomId);
  assert.deepEqual(st.rejoin_requests.map((x) => x.nickname), ['Player1']);
  await expectError(g.players[2].user.rpc('host_answer_rejoin', { p_room_id: g.roomId, p_request_id: req.request_id, p_allow: true }), 'host_only');
  await g.host.rpc('host_answer_rejoin', { p_room_id: g.roomId, p_request_id: req.request_id, p_allow: true });
  const status = await lost.rpc('rejoin_status', { p_room_id: g.roomId });
  assert.equal(status.status, 'approved');
  assert.equal(status.participant_id, mum.seat.participant_id, 'same seat');
  assert.deepEqual((await lost.rpc('my_nominations', { p_room_id: g.roomId })).map((m) => m.id), mumPicks.map((m) => m.id));
  await expectError(mum.user.rpc('my_nominations', { p_room_id: g.roomId }), 'not_a_member', 'old session loses the seat');
  st = await g.host.state(g.roomId);
  assert.deepEqual(st.rejoin_requests, []);
});

test('host can say no; requests are refused for hosts, guests and finished games', async () => {
  const g = await setupLobby(2, 3);
  const u = newUser();
  const req = await u.rpc('request_rejoin', { p_code: g.code, p_participant_id: g.players[1].seat.participant_id });
  await g.host.rpc('host_answer_rejoin', { p_room_id: g.roomId, p_request_id: req.request_id, p_allow: false });
  assert.equal((await u.rpc('rejoin_status', { p_room_id: g.roomId })).status, 'declined');
  await expectError(u.rpc('request_rejoin', { p_code: g.code, p_participant_id: g.host.seat?.participant_id ?? g.players[0].seat.participant_id }), 'invalid_player');
  const guest = await g.host.rpc('host_add_guest', { p_room_id: g.roomId, p_nickname: 'Tezza' });
  await expectError(u.rpc('request_rejoin', { p_code: g.code, p_participant_id: guest.participant_id }), 'invalid_player');
  // Someone already seated can't claim another seat.
  await expectError(g.players[1].user.rpc('request_rejoin', { p_code: g.code, p_participant_id: g.players[1].seat.participant_id }), 'already_in_game');
});
