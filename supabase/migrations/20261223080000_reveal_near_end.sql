-- Reveal who picked the song 20 seconds before it ends ('near_end', new default), so the
-- next song can follow straight on with no reveal pause. The host page asks for the
-- reveal at that point; the server only allows it once the song is within 20 seconds
-- (3 seconds' grace) of its end, so the owner can never be fetched earlier.

alter table private.queue_entries add column if not exists owner_revealed boolean not null default false;
alter table private.rooms drop constraint if exists rooms_reveal_at_check;
alter table private.rooms add constraint rooms_reveal_at_check check (reveal_at in ('start', 'near_end', 'end'));
alter table private.rooms alter column reveal_at set default 'near_end';

create or replace function public.host_reveal_owner(p_room_id uuid, p_position int)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  host private.participants := private.require_host(p_room_id);
  r    private.rooms;
  e    private.queue_entries;
  dur  int;
begin
  select * into r from private.rooms where id = p_room_id for update;
  if r.reveal_at <> 'near_end' or r.phase not in ('playing', 'paused')
     or r.current_position is distinct from p_position then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  select * into e from private.queue_entries q where q.room_id = r.id and q.position = p_position for update;
  if e.owner_revealed then
    return jsonb_build_object('ok', true, 'already', true);
  end if;
  select n.duration_ms into dur from private.nominations n where n.id = e.nomination_id;
  if private.elapsed_ms(e) < coalesce(dur, 30000) - 23000 then
    raise exception 'too_early' using errcode = 'P0001';
  end if;
  update private.queue_entries set owner_revealed = true where room_id = r.id and position = p_position;
  perform private.refresh_public_state(r.id);
  return jsonb_build_object('ok', true);
end;
$$;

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
           -- Added and picked for by the host (no phone of their own).
           'is_guest', p.user_id is null,
           -- Lobby only: how many songs each player has picked (e.g. 4/5). Nulled once the
           -- game is locked so per-player counts can never leak during play.
           'submitted_count', case when r.status = 'lobby' then
              (select count(*) from private.nominations x where x.participant_id = p.id) end,
           -- Lobby only: picks are full AND cover every required category.
           'complete', case when r.status = 'lobby' then private.player_complete(p.id) end,
           -- After GO: how many of this player's songs have been revealed (played or
           -- unplayable). The current, unrevealed track is not counted, so nothing leaks.
           'played_count', case when r.status <> 'lobby' then
              (select count(*) from private.queue_entries q
                 join private.nominations n on n.id = q.nomination_id
                where q.room_id = r.id and n.participant_id = p.id
                  and q.status in ('completed', 'unplayable')) end,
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
           'outcome', case when q.status = 'unplayable' then 'unplayable'
                           when q.skipped then 'skipped' else 'played' end,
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
      -- Rooms that reveal as the song starts: the owner (and their category ticks) of the
      -- current song only. Songs still to come are never included.
      if r.reveal_at = 'start' or (r.reveal_at = 'near_end' and cur.owner_revealed) then
        now_playing := now_playing || (
          select jsonb_build_object('owner_id', p.id, 'owner_nickname', p.nickname,
                                    'categories', private.category_labels(r.categories, cur_nom.category_ids))
          from private.participants p where p.id = cur_nom.participant_id);
      end if;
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
      'reveal_at', r.reveal_at,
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

create or replace function public.create_room(p_nickname text, p_song_quota int, p_categories jsonb default '[]'::jsonb,
                                          p_reveal_at text default 'near_end')
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  rid uuid := gen_random_uuid();
  pid uuid := gen_random_uuid();
  room_code text;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;
  if p_song_quota not in (3, 4, 5) then
    raise exception 'invalid_quota' using errcode = 'P0001';
  end if;
  if coalesce(p_reveal_at, 'near_end') not in ('start', 'near_end', 'end') then
    raise exception 'invalid_reveal' using errcode = 'P0001';
  end if;
  room_code := private.new_room_code();
  insert into private.rooms (id, code, host_participant_id, song_quota, categories, reveal_at)
  values (rid, room_code, pid, p_song_quota, private.clean_categories(p_categories), coalesce(p_reveal_at, 'near_end'));
  insert into private.participants (id, room_id, user_id, nickname, is_host)
  values (pid, rid, auth.uid(), private.clean_nickname(p_nickname), true);
  perform private.refresh_public_state(rid);
  return jsonb_build_object('room_id', rid, 'participant_id', pid, 'code', room_code, 'is_host', true);
end;
$$;

revoke all on function public.host_reveal_owner(uuid, int) from public, anon;
grant execute on function public.host_reveal_owner(uuid, int) to authenticated;
revoke all on function private.refresh_public_state(uuid) from public, anon, authenticated;
revoke all on function public.create_room(text, int, jsonb, text) from public, anon;
grant execute on function public.create_room(text, int, jsonb, text) to authenticated;
