-- Paste this whole file into the Supabase SQL Editor and press Run (choose "Run without RLS" if asked).
-- Adds "start anyway": unfinished players sit the game out. Safe to run once.
begin;
-- "Start anyway": the host can start before everyone has finished picking. Players who
-- have not finished (full quota and required categories) sit the game out: they stay in
-- the room as spectators, shown as "sat_out", and their unfinished picks are deleted.

alter table private.participants add column if not exists sat_out_at timestamptz;

create or replace function private.refresh_public_state(p_room_id uuid)
returns void
language plpgsql volatile set search_path = ''
as $$
declare
  r            private.rooms;
  players      jsonb;
  history      jsonb;
  now_playing  jsonb := null;
  last_reveal  jsonb := null;
  winner       jsonb := null;
  rematch_code text  := null;
  remaining_count int := 0;
  remaining_ms    bigint := 0;
  is_estimate     boolean := false;
  avg_ms          bigint;
  cur             private.queue_entries;
  cur_nom         private.nominations;
  total_tracks    int;
begin
  select * into r from private.rooms where id = p_room_id;
  if not found then
    return;
  end if;

  -- Players. During play, status is derived only from revealed (completed) tracks:
  -- a player is OUT once none of their entries remain un-completed. The current,
  -- unrevealed track counts as remaining, so nothing leaks before the reveal.
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id,
           'nickname', p.nickname,
           'is_host', p.is_host,
           -- Lobby only: how many songs each player has picked (e.g. 4/5). Nulled once the
           -- game is locked so per-player counts can never leak during play.
           'submitted_count', case when r.status = 'lobby' then
              (select count(*) from private.nominations x where x.participant_id = p.id) end,
           -- Lobby only: picks are full AND cover every required category.
           'complete', case when r.status = 'lobby' then private.player_complete(p.id) end,
           'status', case
              when r.status = 'lobby' then 'in'
              when p.sat_out_at is not null then 'sat_out'
              when p.id = r.winner_participant_id then 'winner'
              when exists (
                select 1 from private.queue_entries q
                join private.nominations n on n.id = q.nomination_id
                where q.room_id = r.id and n.participant_id = p.id
                  and q.status in ('queued', 'playing')) then 'in'
              else 'out' end
         ) order by p.joined_at, p.id), '[]'::jsonb)
    into players
  from private.participants p
  where p.room_id = r.id and p.removed_at is null;

  -- Played history (completed or unplayable), in play order, with owners.
  select coalesce(jsonb_agg(jsonb_build_object(
           'position', q.position,
           'song_id', n.apple_music_song_id,
           'title', n.title,
           'artist', n.artist,
           'artwork_url', n.artwork_url,
           'duration_ms', n.duration_ms,
           'owner_id', p.id,
           'owner_nickname', p.nickname,
           'outcome', case when q.status = 'unplayable' then 'unplayable' else 'played' end,
           -- Revealed with the song, never before (a birth-year tag would hint at the owner).
           'categories', private.category_labels(r.categories, n.category_ids),
           'owner_eliminated', not exists (
              select 1 from private.queue_entries q2
              join private.nominations n2 on n2.id = q2.nomination_id
              where q2.room_id = r.id and n2.participant_id = p.id and q2.position > q.position)
         ) order by q.position), '[]'::jsonb)
    into history
  from private.queue_entries q
  join private.nominations n on n.id = q.nomination_id
  join private.participants p on p.id = n.participant_id
  where q.room_id = r.id and q.status in ('completed', 'unplayable');

  if r.status = 'lobby' then
    total_tracks := r.song_quota * (select count(*) from private.participants p
                                    where p.room_id = r.id and p.removed_at is null);
  else
    total_tracks := (select count(*) from private.queue_entries q where q.room_id = r.id);
  end if;

  if r.status <> 'lobby' then
    -- Average known duration stands in for missing catalogue durations.
    select coalesce(avg(n.duration_ms)::bigint, 210000) into avg_ms
    from private.queue_entries q join private.nominations n on n.id = q.nomination_id
    where q.room_id = r.id and n.duration_ms is not null;

    -- Convention: remaining_count INCLUDES the track currently playing / paused / failed.
    select count(*),
           coalesce(sum(coalesce(n.duration_ms, avg_ms)), 0),
           bool_or(n.duration_ms is null)
      into remaining_count, remaining_ms, is_estimate
    from private.queue_entries q join private.nominations n on n.id = q.nomination_id
    where q.room_id = r.id and q.status in ('queued', 'playing');
    is_estimate := coalesce(is_estimate, false);

    if r.phase in ('playing', 'paused', 'failed') then
      select * into cur from private.queue_entries q
      where q.room_id = r.id and q.position = r.current_position;
      select * into cur_nom from private.nominations n where n.id = cur.nomination_id;
      remaining_ms := greatest(0, remaining_ms
                       - least(private.elapsed_ms(cur), coalesce(cur_nom.duration_ms, avg_ms)));
      now_playing := jsonb_build_object(
        'position', cur.position,
        'song_id', cur_nom.apple_music_song_id,
        'title', cur_nom.title,
        'artist', cur_nom.artist,
        'artwork_url', cur_nom.artwork_url,
        'duration_ms', cur_nom.duration_ms,
        'elapsed_ms', private.elapsed_ms(cur),
        'is_running', cur.resumed_at is not null,
        'as_of', clock_timestamp());
    end if;

    if r.phase in ('reveal', 'finished') and jsonb_array_length(history) > 0 then
      last_reveal := history -> (jsonb_array_length(history) - 1);
    end if;
  end if;

  if r.winner_participant_id is not null then
    select jsonb_build_object('id', p.id, 'nickname', p.nickname) into winner
    from private.participants p where p.id = r.winner_participant_id;
  end if;

  if r.rematch_room_id is not null then
    select rr.code into rematch_code from private.rooms rr where rr.id = r.rematch_room_id;
  end if;

  insert into public.room_public_state as s (room_id, revision, state, updated_at)
  values (r.id, 1, '{}'::jsonb, now())
  on conflict (room_id) do update set revision = s.revision + 1, updated_at = now();

  update public.room_public_state s set state = jsonb_build_object(
      'room_id', r.id,
      'code', r.code,
      'status', r.status,
      'phase', r.phase,
      'song_quota', r.song_quota,
      'categories', r.categories,
      'storefront', r.storefront,
      'host_participant_id', r.host_participant_id,
      'players', players,
      'total_tracks', total_tracks,
      'remaining_count', remaining_count,
      'remaining_ms', remaining_ms,
      'remaining_is_estimate', is_estimate,
      'now_playing', now_playing,
      'last_reveal', last_reveal,
      'history', history,
      'winner', winner,
      'rematch_code', rematch_code,
      'revision', s.revision)
  where s.room_id = r.id;
end;
$$;

drop function if exists public.lock_room(uuid);
create or replace function public.lock_room(p_room_id uuid, p_force boolean default false)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  host     private.participants := private.require_host(p_room_id);
  r        private.rooms;
  players  int;
  ids      uuid[];
  n        int;
  j        int;
  tmp      uuid;
begin
  select * into r from private.rooms where id = p_room_id for update;
  if r.status <> 'lobby' then
    raise exception 'already_locked' using errcode = 'P0001';
  end if;
  select count(*) into players from private.participants p
  where p.room_id = r.id and p.removed_at is null;
  if players < 2 then
    raise exception 'not_enough_players' using errcode = 'P0001';
  end if;
  if exists (select 1 from private.participants p
             where p.room_id = r.id and p.removed_at is null
               and not private.player_complete(p.id)) then
    if not p_force then
      raise exception 'players_not_ready' using errcode = 'P0001';
    end if;
    -- "Start anyway": unfinished players sit this game out. Their picks are deleted so
    -- they never enter the shuffle and are never revealed.
    select count(*) into players from private.participants p
    where p.room_id = r.id and p.removed_at is null and private.player_complete(p.id);
    if players < 2 then
      raise exception 'not_enough_players' using errcode = 'P0001';
    end if;
    update private.participants p set sat_out_at = now()
     where p.room_id = r.id and p.removed_at is null and not private.player_complete(p.id);
    delete from private.nominations x
     using private.participants p
     where p.id = x.participant_id and p.room_id = r.id and p.sat_out_at is not null;
  end if;
  select count(*) into players from private.participants p
  where p.room_id = r.id and p.removed_at is null and p.sat_out_at is null;
  if players < 2 then
    raise exception 'not_enough_players' using errcode = 'P0001';
  end if;

  select array_agg(x.id order by x.id) into ids
  from private.nominations x
  join private.participants p on p.id = x.participant_id
  where x.room_id = r.id and p.removed_at is null and p.sat_out_at is null;

  n := array_length(ids, 1);
  for i in reverse n..2 loop
    j := private.random_below(i) + 1;   -- uniform in [1, i]
    tmp := ids[i]; ids[i] := ids[j]; ids[j] := tmp;
  end loop;

  insert into private.queue_entries (room_id, position, nomination_id)
  select r.id, t.ord::int, t.nid from unnest(ids) with ordinality as t(nid, ord);

  update private.rooms
     set status = 'playing', phase = 'ready', current_position = 1, locked_at = now()
   where id = r.id;
  perform private.refresh_public_state(r.id);
  return jsonb_build_object('ok', true, 'total_tracks', n);
end;
$$;

revoke all on function public.lock_room(uuid, boolean) from public, anon;
grant execute on function public.lock_room(uuid, boolean) to authenticated;
revoke all on function private.refresh_public_state(uuid) from public, anon, authenticated;
insert into supabase_migrations.schema_migrations (version, name) values ('20261223000000', 'start_anyway') on conflict do nothing;
commit;
