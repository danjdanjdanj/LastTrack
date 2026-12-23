-- Host-added players ("guests"): for someone without a phone (or with a flat battery),
-- the host adds a name and picks that player's songs on the host's own device. Guests
-- follow exactly the same rules as everyone else (quota, duplicates, categories, no
-- changes after GO). Only the host who added a guest can pick for them; the host does
-- see that guest's songs, because the host chose them.

alter table private.participants alter column user_id drop not null;

-- Who an RPC acts for: the caller, or (host only) one of the room's guests.
create or replace function private.acting_participant(p_room_id uuid, p_as uuid)
returns private.participants
language plpgsql stable set search_path = ''
as $$
declare
  me    private.participants := private.require_member(p_room_id);
  guest private.participants;
begin
  if p_as is null or p_as = me.id then
    return me;
  end if;
  if not me.is_host then
    raise exception 'host_only' using errcode = 'P0001';
  end if;
  select * into guest from private.participants p
   where p.id = p_as and p.room_id = p_room_id and p.user_id is null and p.removed_at is null;
  if not found then
    raise exception 'not_a_guest' using errcode = 'P0001';
  end if;
  return guest;
end;
$$;

create or replace function public.host_add_guest(p_room_id uuid, p_nickname text)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  host private.participants := private.require_host(p_room_id);
  r    private.rooms;
  nick text := private.clean_nickname(p_nickname);
  g    private.participants;
begin
  select * into r from private.rooms where id = p_room_id for update;
  if r.status <> 'lobby' then
    raise exception 'game_already_started' using errcode = 'P0001';
  end if;
  if (select count(*) from private.participants p
      where p.room_id = r.id and p.removed_at is null) >= 16 then
    raise exception 'room_full' using errcode = 'P0001';
  end if;
  if exists (select 1 from private.participants p
             where p.room_id = r.id and p.removed_at is null and lower(p.nickname) = lower(nick)) then
    raise exception 'nickname_taken' using errcode = 'P0001';
  end if;
  insert into private.participants (room_id, user_id, nickname)
  values (r.id, null, nick) returning * into g;
  perform private.refresh_public_state(r.id);
  return jsonb_build_object('ok', true, 'participant_id', g.id, 'nickname', g.nickname);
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

drop function if exists public.my_nominations(uuid);
create or replace function public.my_nominations(p_room_id uuid, p_as uuid default null)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  me private.participants := private.acting_participant(p_room_id, p_as);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', n.id, 'song_id', n.apple_music_song_id, 'title', n.title,
             'artist', n.artist, 'duration_ms', n.duration_ms, 'artwork_url', n.artwork_url,
             'category_ids', to_jsonb(n.category_ids))
           order by n.created_at, n.id)
    from private.nominations n where n.participant_id = me.id), '[]'::jsonb);
end;
$$;

drop function if exists public.add_nomination(uuid, text, text, text, int, text, text[]);
create or replace function public.add_nomination(
  p_room_id uuid, p_song_id text, p_title text, p_artist text,
  p_duration_ms int, p_artwork_url text, p_category_ids text[] default '{}', p_as uuid default null)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  me   private.participants := private.acting_participant(p_room_id, p_as);
  r    private.rooms;
  cnt  int;
  nid  uuid;
begin
  -- Shared lock on the room serialises against lock_room (which takes FOR UPDATE).
  select * into r from private.rooms where id = p_room_id for share;
  if r.status <> 'lobby' then
    raise exception 'game_already_started' using errcode = 'P0001';
  end if;
  -- Row lock on the caller serialises their own concurrent adds (quota race).
  perform 1 from private.participants p where p.id = me.id for update;
  select count(*) into cnt from private.nominations n where n.participant_id = me.id;
  if cnt >= r.song_quota then
    return jsonb_build_object('ok', false, 'error', 'quota_full');
  end if;

  insert into private.nominations (room_id, participant_id, apple_music_song_id, title, artist,
                                   duration_ms, artwork_url, category_ids)
  values (p_room_id, me.id, btrim(p_song_id), left(btrim(p_title), 300), left(btrim(p_artist), 300),
          case when p_duration_ms between 1000 and 3600000 then p_duration_ms end,
          nullif(left(btrim(coalesce(p_artwork_url, '')), 1000), ''),
          private.valid_category_ids(r.categories, p_category_ids))
  on conflict (room_id, apple_music_song_id) do nothing
  returning id into nid;

  if nid is null then
    return jsonb_build_object('ok', false, 'error', 'already_selected');
  end if;
  perform private.refresh_public_state(p_room_id);
  return jsonb_build_object('ok', true, 'id', nid, 'count', cnt + 1, 'quota', r.song_quota);
end;
$$;

drop function if exists public.remove_nomination(uuid, uuid);
create or replace function public.remove_nomination(p_room_id uuid, p_nomination_id uuid, p_as uuid default null)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  me private.participants := private.acting_participant(p_room_id, p_as);
  r  private.rooms;
begin
  select * into r from private.rooms where id = p_room_id for share;
  if r.status <> 'lobby' then
    raise exception 'game_already_started' using errcode = 'P0001';
  end if;
  delete from private.nominations n where n.id = p_nomination_id and n.participant_id = me.id;
  if found then
    perform private.refresh_public_state(p_room_id);
  end if;
  -- Same response whether the id was someone else's or nonexistent.
  return jsonb_build_object('ok', true);
end;
$$;

drop function if exists public.set_nomination_categories(uuid, uuid, text[]);
create or replace function public.set_nomination_categories(
  p_room_id uuid, p_nomination_id uuid, p_category_ids text[], p_as uuid default null)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  me private.participants := private.acting_participant(p_room_id, p_as);
  r  private.rooms;
begin
  select * into r from private.rooms where id = p_room_id for share;
  if r.status <> 'lobby' then
    raise exception 'game_already_started' using errcode = 'P0001';
  end if;
  update private.nominations
     set category_ids = private.valid_category_ids(r.categories, p_category_ids)
   where id = p_nomination_id and participant_id = me.id;
  if found then
    perform private.refresh_public_state(p_room_id);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

do $$
declare f record;
begin
  revoke all on function private.acting_participant(uuid, uuid) from public, anon, authenticated;
  revoke all on function private.refresh_public_state(uuid) from public, anon, authenticated;
  for f in
    select p.oid::regprocedure as sig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname in
      ('host_add_guest', 'my_nominations', 'add_nomination', 'remove_nomination', 'set_nomination_categories')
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
