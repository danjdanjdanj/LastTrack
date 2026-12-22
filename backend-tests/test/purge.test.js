import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, setupLobby, expectError } from './helpers.js';

after(() => pool.end());

const age = (roomId, col, hours) =>
  pool.query(`update private.rooms set ${col} = now() - ($2 || ' hours')::interval where id = $1`, [roomId, String(hours)]);
const exists = async (roomId) =>
  (await pool.query('select count(*)::int c from private.rooms where id = $1', [roomId])).rows[0].c === 1;

test('finished games go 48 hours after they end; lobbies collecting picks are kept up to 30 days', async () => {
  const finishedOld = await setupLobby(2, 3);
  const finishedRecent = await setupLobby(2, 3);
  const lobby10Days = await setupLobby(2, 3);
  const lobby31Days = await setupLobby(2, 3);
  for (const g of [finishedOld, finishedRecent]) {
    await pool.query("update private.rooms set status='finished', phase='finished', finished_at=now() where id=$1", [g.roomId]);
  }
  await age(finishedOld.roomId, 'finished_at', 49);
  await age(finishedRecent.roomId, 'finished_at', 47);
  await age(lobby10Days.roomId, 'created_at', 240);
  await age(lobby31Days.roomId, 'created_at', 31 * 24);

  await pool.query('select private.purge_old_rooms()');

  assert.equal(await exists(finishedOld.roomId), false, 'finished 49 h ago: deleted');
  assert.equal(await exists(finishedRecent.roomId), true, 'finished 47 h ago: kept');
  assert.equal(await exists(lobby10Days.roomId), true, 'picks open for 10 days: kept');
  assert.equal(await exists(lobby31Days.roomId), false, '31 days old: deleted');

  for (const t of ['participants', 'nominations', 'queue_entries']) {
    const r = await pool.query(`select count(*)::int c from private.${t} where room_id = $1`, [finishedOld.roomId]);
    assert.equal(r.rows[0].c, 0, `${t} purged`);
  }
  assert.equal(await finishedOld.host.state(finishedOld.roomId), null, 'public state purged');
  await expectError(finishedOld.host.rpc('get_my_seat', { p_room_id: finishedOld.roomId }), 'not_a_member');
});
