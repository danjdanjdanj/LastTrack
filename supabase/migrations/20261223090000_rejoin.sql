-- Host-approved rejoin: a player whose phone no longer knows their seat (closed tab,
-- different browser, cleared data) taps their name; the host lets them back in, which
-- moves the seat to their new session. Host approval is required because a seat gives
-- access to that player's private picks.

create table if not exists private.rejoin_requests (
  id             uuid primary key default gen_random_uuid(),
  room_id        uuid not null references private.rooms (id) on delete cascade,
  participant_id uuid not null references private.participants (id) on delete cascade,
  user_id        uuid not null,
  created_at     timestamptz not null default now(),
  unique (room_id, user_id)
);
revoke all on private.rejoin_requests from public, anon, authenticated;

-- Names a lost player can pick from (players with their own phone; not the host or guests).
create or replace function public.rejoin_candidates(p_code text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  r private.rooms;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;
  select * into r from private.rooms where code = upper(btrim(coalesce(p_code, '')));
  if not found then
    raise exception 'room_not_found' using errcode = 'P0001';
  end if;
  if r.status not in ('lobby', 'playing') then
    raise exception 'game_over' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('participant_id', p.id, 'nickname', p.nickname) order by p.joined_at)
    from private.participants p
    where p.room_id = r.id and p.removed_at is null and not p.is_host and p.user_id is not null
      and p.user_id <> auth.uid()), '[]'::jsonb);
end;
$$;

create or replace function public.request_rejoin(p_code text, p_participant_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  r   private.rooms;
  rid uuid;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;
  select * into r from private.rooms where code = upper(btrim(coalesce(p_code, ''))) for update;
  if not found then
    raise exception 'room_not_found' using errcode = 'P0001';
  end if;
  if r.status not in ('lobby', 'playing') then
    raise exception 'game_over' using errcode = 'P0001';
  end if;
  if exists (select 1 from private.participants p where p.room_id = r.id and p.user_id = auth.uid() and p.removed_at is null) then
    raise exception 'already_in_game' using errcode = 'P0001';
  end if;
  if not exists (select 1 from private.participants p where p.id = p_participant_id and p.room_id = r.id
                 and p.removed_at is null and not p.is_host and p.user_id is not null) then
    raise exception 'invalid_player' using errcode = 'P0001';
  end if;
  insert into private.rejoin_requests (room_id, participant_id, user_id)
  values (r.id, p_participant_id, auth.uid())
  on conflict (room_id, user_id) do update set participant_id = excluded.participant_id, created_at = now()
  returning id into rid;
  perform private.refresh_public_state(r.id);
  return jsonb_build_object('ok', true, 'request_id', rid, 'room_id', r.id, 'code', r.code);
end;
$$;

-- The requester polls this until the host answers.
create or replace function public.rejoin_status(p_room_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  me private.participants;
  r  private.rooms;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;
  select * into me from private.participants p
   where p.room_id = p_room_id and p.user_id = auth.uid() and p.removed_at is null;
  if found then
    select * into r from private.rooms where id = p_room_id;
    return jsonb_build_object('status', 'approved', 'room_id', r.id, 'participant_id', me.id,
                              'code', r.code, 'is_host', me.is_host);
  end if;
  if exists (select 1 from private.rejoin_requests q where q.room_id = p_room_id and q.user_id = auth.uid()) then
    return jsonb_build_object('status', 'pending');
  end if;
  return jsonb_build_object('status', 'declined');
end;
$$;

create or replace function public.host_answer_rejoin(p_room_id uuid, p_request_id uuid, p_allow boolean)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  host private.participants := private.require_host(p_room_id);
  q    private.rejoin_requests;
begin
  select * into q from private.rejoin_requests x where x.id = p_request_id and x.room_id = p_room_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'already', true);
  end if;
  if p_allow then
    -- Move the seat to the new session; the old session (if any) loses it.
    update private.participants set user_id = q.user_id where id = q.participant_id;
    delete from private.rejoin_requests x where x.participant_id = q.participant_id or x.user_id = q.user_id;
  else
    delete from private.rejoin_requests x where x.id = q.id;
  end if;
  perform private.refresh_public_state(p_room_id);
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
      -- Players asking to get back into their seat (names only), for the host to approve.
      'rejoin_requests', coalesce((
        select jsonb_agg(jsonb_build_object('id', q.id, 'nickname', p.nickname) order by q.created_at)
        from private.rejoin_requests q join private.participants p on p.id = q.participant_id
        where q.room_id = r.id and p.removed_at is null), '[]'::jsonb),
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

do $$
declare f record;
begin
  revoke all on function private.refresh_public_state(uuid) from public, anon, authenticated;
  for f in
    select p.oid::regprocedure as sig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname in ('rejoin_candidates', 'request_rejoin', 'rejoin_status', 'host_answer_rejoin')
  loop
    execute format('revoke all on function %s from public, anon', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

do $$
declare rid uuid;
begin
  for rid in select id from private.rooms loop
    perform private.refresh_public_state(rid);
  end loop;
end $$;
