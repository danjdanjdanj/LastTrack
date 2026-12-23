import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, newUser, song, expectError, fastForward } from './helpers.js';

after(() => pool.end());

const EMMA = [
  { label: 'Sung by an artist who died this year', required: true },
  { label: 'A cover version', required: true },
  { label: 'Released the year you were born', required: true },
  { label: 'Aussie music', required: false },
];

async function room(categories = EMMA, quota = 3) {
  const host = newUser();
  const r = await host.rpc('create_room', { p_nickname: 'Emma', p_song_quota: quota, p_categories: categories, p_reveal_at: 'end' });
  const p = newUser();
  await p.rpc('join_room', { p_code: r.code, p_nickname: 'Tim' });
  return { roomId: r.room_id, code: r.code, host, p };
}

test('default game has no categories; finishing the quota is enough', async () => {
  const host = newUser();
  const r = await host.rpc('create_room', { p_nickname: 'H', p_song_quota: 3 });
  const st = await host.state(r.room_id);
  assert.deepEqual(st.categories, []);
  for (let i = 0; i < 3; i++) await host.rpc('add_nomination', { p_room_id: r.room_id, ...song() });
  assert.equal((await host.state(r.room_id)).players[0].complete, true);
});

test('host categories are cleaned: ids assigned by server, blanks and duplicates dropped, max 8', async () => {
  const { roomId, host } = await room([
    { label: '  A cover   version ', required: true }, { label: 'a cover version' }, { label: '' },
    { label: 'Aussie music', required: false }, { id: 'evil', label: 'Custom rule' },
  ]);
  const st = await host.state(roomId);
  assert.deepEqual(st.categories, [
    { id: 'c1', label: 'A cover version', required: true },
    { id: 'c2', label: 'Aussie music', required: false },
    { id: 'c3', label: 'Custom rule', required: true },
  ]);
  await expectError(newUser().rpc('create_room', { p_nickname: 'H', p_song_quota: 3,
    p_categories: Array.from({ length: 9 }, (_, i) => ({ label: `Rule ${i}` })) }), 'too_many_categories');
  await expectError(newUser().rpc('create_room', { p_nickname: 'H', p_song_quota: 3,
    p_categories: [{ label: 'x'.repeat(81) }] }), 'invalid_category');
});

test('complete only when quota is met AND every required category is covered; optional ones do not block', async () => {
  const { roomId, host, p } = await room();
  // c1 died this year, c2 cover, c3 birth year, c4 Aussie (optional)
  const a = await p.rpc('add_nomination', { p_room_id: roomId, ...song(), p_category_ids: ['c1', 'c2'] });
  await p.rpc('add_nomination', { p_room_id: roomId, ...song(), p_category_ids: [] });
  const c = await p.rpc('add_nomination', { p_room_id: roomId, ...song(), p_category_ids: ['bogus'] });
  let st = await host.state(roomId);
  assert.equal(st.players[1].submitted_count, 3);
  assert.equal(st.players[1].complete, false, 'birth-year category missing');

  // Unknown tags are discarded.
  let mine = await p.rpc('my_nominations', { p_room_id: roomId });
  assert.deepEqual(mine.find((m) => m.id === c.id).category_ids, []);

  await p.rpc('set_nomination_categories', { p_room_id: roomId, p_nomination_id: c.id, p_category_ids: ['c3', 'c3', 'c9'] });
  mine = await p.rpc('my_nominations', { p_room_id: roomId });
  assert.deepEqual(mine.find((m) => m.id === c.id).category_ids, ['c3']);
  st = await host.state(roomId);
  assert.equal(st.players[1].complete, true, 'one song may cover two categories; Aussie optional');

  // Host is short a category: GO refused.
  for (let i = 0; i < 3; i++) await host.rpc('add_nomination', { p_room_id: roomId, ...song(), p_category_ids: ['c1'] });
  await expectError(host.rpc('lock_room', { p_room_id: roomId }), 'players_not_ready');
  const hm = await host.rpc('my_nominations', { p_room_id: roomId });
  await host.rpc('set_nomination_categories', { p_room_id: roomId, p_nomination_id: hm[1].id, p_category_ids: ['c2', 'c3', 'c4'] });
  await host.rpc('lock_room', { p_room_id: roomId });

  // Tags can no longer change; cannot tag someone else's song.
  await expectError(p.rpc('set_nomination_categories', { p_room_id: roomId, p_nomination_id: a.id, p_category_ids: [] }), 'game_already_started');
  assert.ok(a.ok);
});

test('tagging another player\'s song has no effect', async () => {
  const { roomId, host, p } = await room();
  const theirs = await host.rpc('add_nomination', { p_room_id: roomId, ...song(), p_category_ids: ['c1'] });
  await p.rpc('set_nomination_categories', { p_room_id: roomId, p_nomination_id: theirs.id, p_category_ids: ['c2'] });
  const hm = await host.rpc('my_nominations', { p_room_id: roomId });
  assert.deepEqual(hm[0].category_ids, ['c1']);
});

test('tags stay hidden until the song is revealed, then show as labels', async () => {
  const { roomId, host, p } = await room();
  const tagged = [['c1', 'c2'], ['c3'], ['c4']];
  for (const u of [host, p]) {
    for (const t of tagged) await u.rpc('add_nomination', { p_room_id: roomId, ...song(), p_category_ids: t });
  }
  await host.rpc('lock_room', { p_room_id: roomId });
  const play = await host.rpc('host_play', { p_room_id: roomId });
  let st = await p.state(roomId);
  assert.equal(st.now_playing.categories, undefined, 'no tags while playing');
  assert.equal(st.history.length, 0);
  await fastForward(roomId);
  await host.rpc('host_complete_track', { p_room_id: roomId, p_position: 1 });
  st = await p.state(roomId);
  const labels = Object.fromEntries(EMMA.map((c, i) => [`c${i + 1}`, c.label]));
  assert.ok(st.history[0].song_id === play.song_id);
  assert.ok(Array.isArray(st.history[0].categories));
  assert.ok(st.history[0].categories.every((l) => Object.values(labels).includes(l)));
  assert.ok(st.history[0].categories.length >= 1);
});

test('rematch keeps the same categories', async () => {
  const { roomId, host, p } = await room();
  for (const u of [host, p]) {
    for (const t of [['c1', 'c2', 'c3'], [], []]) await u.rpc('add_nomination', { p_room_id: roomId, ...song(), p_category_ids: t });
  }
  await host.rpc('lock_room', { p_room_id: roomId });
  for (let i = 1; i <= 6; i++) {
    await host.rpc('host_play', { p_room_id: roomId });
    await fastForward(roomId);
    await host.rpc('host_complete_track', { p_room_id: roomId, p_position: i });
  }
  const re = await host.rpc('create_rematch', { p_room_id: roomId });
  const st = await host.state(re.room_id);
  assert.deepEqual(st.categories.map((c) => c.label), EMMA.map((c) => c.label));
});
