import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, setupLobby, expectError, fastForward } from './helpers.js';

after(() => pool.end());

test('host can peek at upcoming songs with owners; players cannot', async () => {
  const g = await setupLobby(3, 3);
  assert.deepEqual(await g.host.rpc('host_peek_upcoming', { p_room_id: g.roomId }), [], 'nothing before GO');
  await g.host.rpc('lock_room', { p_room_id: g.roomId });
  await expectError(g.players[1].user.rpc('host_peek_upcoming', { p_room_id: g.roomId }), 'host_only');

  let peek = await g.host.rpc('host_peek_upcoming', { p_room_id: g.roomId });
  assert.equal(peek.length, 9);
  assert.deepEqual(peek.map((x) => x.position), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const names = new Set(['Host', 'Player1', 'Player2']);
  assert.ok(peek.every((x) => names.has(x.owner_nickname) && x.title && x.artist));

  await g.host.rpc('host_play', { p_room_id: g.roomId });
  peek = await g.host.rpc('host_peek_upcoming', { p_room_id: g.roomId });
  assert.equal(peek[0].is_current, true);
  await fastForward(g.roomId);
  await g.host.rpc('host_complete_track', { p_room_id: g.roomId, p_position: 1 });
  peek = await g.host.rpc('host_peek_upcoming', { p_room_id: g.roomId });
  assert.equal(peek.length, 8, 'played songs drop off');
  assert.equal(peek[0].position, 2);

  // Peeking never changes what players receive.
  const st = await g.players[2].user.state(g.roomId);
  for (const x of peek) assert.ok(!JSON.stringify(st).includes(x.title), 'upcoming title not in public state');
});
