-- Paste this whole file into the Supabase SQL Editor and press Run (choose "Run without RLS" if asked).
-- Adds categories and the new clean-up rule. Safe to run once.
begin;
-- Categories (host-chosen song rules, e.g. "a cover version"), plus clean-up timing that
-- suits picks made days ahead.
--
-- * The host chooses 0 to 8 categories when creating a game; each is required or optional.
-- * Players tag each of their songs with the categories it covers. A player counts as done
--   (and GO is allowed) only when they have the full quota AND every required category is
--   covered by at least one of their songs. One song may cover several categories.
-- * Tags are private like the songs themselves and are revealed with each song.

alter table private.rooms add column if not exists categories jsonb not null default '[]'::jsonb;
alter table private.nominations add column if not exists category_ids text[] not null default '{}';

-- Normalise host input [{"label": "...", "required": true}, ...] into
-- [{"id": "c1", "label": "...", "required": true}, ...]. Ids are assigned here, never by clients.
create or replace function private.clean_categories(p jsonb)
returns jsonb
language plpgsql immutable set search_path = ''
as $$
declare
  out_arr jsonb := '[]'::jsonb;
  seen    text[] := '{}';
  item    jsonb;
  lbl     text;
  n       int := 0;
begin
  if p is null or jsonb_typeof(p) <> 'array' then
    return out_arr;
  end if;
  for item in select value from jsonb_array_elements(p) loop
    lbl := btrim(regexp_replace(coalesce(item ->> 'label', ''), '\s+', ' ', 'g'));
    continue when char_length(lbl) = 0;
    if char_length(lbl) > 80 then
      raise exception 'invalid_category' using errcode = 'P0001';
    end if;
    continue when lower(lbl) = any(seen);
    n := n + 1;
    if n > 8 then
      raise exception 'too_many_categories' using errcode = 'P0001';
    end if;
    seen := seen || lower(lbl);
    out_arr := out_arr || jsonb_build_array(jsonb_build_object(
      'id', 'c' || n, 'label', lbl,
      'required', coalesce((item ->> 'required')::boolean, true)));
  end loop;
  return out_arr;
end;
$$;

-- Keep only tags that exist in this room, without duplicates.
create or replace function private.valid_category_ids(cats jsonb, ids text[])
returns text[]
language sql immutable set search_path = ''
as $$
  select coalesce(array_agg(c ->> 'id' order by c ->> 'id'), '{}')
  from jsonb_array_elements(coalesce(cats, '[]'::jsonb)) c
  where c ->> 'id' = any(coalesce(ids, '{}'));
$$;

create or replace function private.category_labels(cats jsonb, ids text[])
returns jsonb
language sql immutable set search_path = ''
as $$
  select coalesce(jsonb_agg(c ->> 'label'), '[]'::jsonb)
  from jsonb_array_elements(coalesce(cats, '[]'::jsonb)) c
  where c ->> 'id' = any(coalesce(ids, '{}'));
$$;

-- Full quota and every required category covered.
create or replace function private.player_complete(p_participant_id uuid)
returns boolean
language sql stable set search_path = ''
as $$
  select (select count(*) from private.nominations x where x.participant_id = p.id) = r.song_quota
     and not exists (
       select 1 from jsonb_array_elements(r.categories) c
       where coalesce((c ->> 'required')::boolean, true)
         and not exists (select 1 from private.nominations x
                         where x.participant_id = p.id and (c ->> 'id') = any(x.category_ids)))
  from private.participants p join private.rooms r on r.id = p.room_id
  where p.id = p_participant_id;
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
           -- Lobby only: how many songs each player has picked (e.g. 4/5). Nulled once the
           -- game is locked so per-player counts can never leak during play.
           'submitted_count', case when r.status = 'lobby' then
              (select count(*) from private.nominations x where x.participant_id = p.id) end,
           -- Lobby only: picks are full AND cover every required category.
           'complete', case when r.status = 'lobby' then private.player_complete(p.id) end,
           'status', case
              when r.status = 'lobby' then 'in'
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

drop function if exists public.create_room(text, int);
create or replace function public.create_room(p_nickname text, p_song_quota int, p_categories jsonb default '[]'::jsonb)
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
  room_code := private.new_room_code();
  insert into private.rooms (id, code, host_participant_id, song_quota, categories)
  values (rid, room_code, pid, p_song_quota, private.clean_categories(p_categories));
  insert into private.participants (id, room_id, user_id, nickname, is_host)
  values (pid, rid, auth.uid(), private.clean_nickname(p_nickname), true);
  perform private.refresh_public_state(rid);
  return jsonb_build_object('room_id', rid, 'participant_id', pid, 'code', room_code, 'is_host', true);
end;
$$;

create or replace function public.my_nominations(p_room_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  me private.participants := private.require_member(p_room_id);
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

drop function if exists public.add_nomination(uuid, text, text, text, int, text);
create or replace function public.add_nomination(
  p_room_id uuid, p_song_id text, p_title text, p_artist text,
  p_duration_ms int, p_artwork_url text, p_category_ids text[] default '{}')
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  me   private.participants := private.require_member(p_room_id);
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

-- Change which categories one of the caller's own songs covers (lobby only).
create or replace function public.set_nomination_categories(
  p_room_id uuid, p_nomination_id uuid, p_category_ids text[])
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  me private.participants := private.require_member(p_room_id);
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

create or replace function public.lock_room(p_room_id uuid)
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
    raise exception 'players_not_ready' using errcode = 'P0001';
  end if;

  select array_agg(x.id order by x.id) into ids
  from private.nominations x
  join private.participants p on p.id = x.participant_id
  where x.room_id = r.id and p.removed_at is null;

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

create or replace function public.create_rematch(p_room_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  host private.participants := private.require_host(p_room_id);
  r    private.rooms;
  res  jsonb;
begin
  select * into r from private.rooms where id = p_room_id for update;
  if r.status <> 'finished' then
    raise exception 'not_finished' using errcode = 'P0001';
  end if;
  if r.rematch_room_id is not null then
    return jsonb_build_object('room_id', r.rematch_room_id,
      'code', (select code from private.rooms where id = r.rematch_room_id), 'is_host', true,
      'participant_id', (select id from private.participants
                         where room_id = r.rematch_room_id and user_id = auth.uid()));
  end if;
  res := public.create_room(host.nickname, r.song_quota, r.categories);
  update private.rooms set rematch_room_id = (res ->> 'room_id')::uuid where id = r.id;
  perform private.refresh_public_state(r.id);
  return res;
end;
$$;

-- Clean-up: finished games 48 hours after they end; anything else after 30 days
-- (picks are often collected over several days before the game).
drop function if exists private.purge_old_rooms(interval);
create or replace function private.purge_old_rooms()
returns int
language plpgsql volatile set search_path = ''
as $$
declare
  n int;
begin
  delete from private.rooms r
   where (r.finished_at is not null and r.finished_at < now() - interval '48 hours')
      or r.created_at < now() - interval '30 days';
  get diagnostics n = row_count;
  return n;
end;
$$;

do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace where ns.nspname = 'private'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;
  for f in
    select p.oid::regprocedure as sig from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname in (
      'create_room', 'my_nominations', 'add_nomination', 'set_nomination_categories',
      'lock_room', 'create_rematch')
  loop
    execute format('revoke all on function %s from public, anon', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

-- Rebuild every room's public document so it carries the new fields.
do $$
declare
  rid uuid;
begin
  for rid in select id from private.rooms loop
    perform private.refresh_public_state(rid);
  end loop;
end $$;
insert into supabase_migrations.schema_migrations (version, name) values ('20261222000000', 'categories') on conflict do nothing;
commit;
