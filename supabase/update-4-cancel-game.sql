-- Paste this whole file into the Supabase SQL Editor and press Run (choose "Run without RLS" if asked).
-- Adds the host's Cancel game button. Safe to run once.
begin;
-- Host can cancel a game at any point (lobby or mid-game). Everyone sees that it was
-- cancelled. Songs that have not been revealed are deleted, so they can never leak;
-- songs already played stay in the history. The room is purged 48 hours later.

alter table private.rooms drop constraint if exists rooms_status_check;
alter table private.rooms add constraint rooms_status_check
  check (status in ('lobby', 'playing', 'finished', 'cancelled'));
alter table private.rooms drop constraint if exists rooms_phase_check;
alter table private.rooms add constraint rooms_phase_check
  check (phase in ('lobby', 'ready', 'playing', 'paused', 'reveal', 'failed', 'finished', 'cancelled'));

create or replace function public.host_cancel_game(p_room_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  host private.participants := private.require_host(p_room_id);
  r    private.rooms;
begin
  select * into r from private.rooms where id = p_room_id for update;
  if r.status in ('finished', 'cancelled') then
    return jsonb_build_object('ok', true, 'status', r.status);
  end if;
  delete from private.queue_entries q
   where q.room_id = r.id and q.status in ('queued', 'playing');
  delete from private.nominations x
   where x.room_id = r.id
     and not exists (select 1 from private.queue_entries q where q.nomination_id = x.id);
  update private.rooms
     set status = 'cancelled', phase = 'cancelled', finished_at = now(), current_position = null
   where id = r.id;
  perform private.refresh_public_state(r.id);
  return jsonb_build_object('ok', true, 'status', 'cancelled');
end;
$$;

revoke all on function public.host_cancel_game(uuid) from public, anon;
grant execute on function public.host_cancel_game(uuid) to authenticated;
insert into supabase_migrations.schema_migrations (version, name) values ('20261223010000', 'cancel_game') on conflict do nothing;
commit;
