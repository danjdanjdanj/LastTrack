-- Host "Restart song": the current song starts again from 0:00 (e.g. it glitched, or the
-- room missed the start). Same song, same position; nothing is revealed or reordered.

create or replace function public.host_restart_track(p_room_id uuid, p_position int)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  host private.participants := private.require_host(p_room_id);
  r    private.rooms;
  n    private.nominations;
begin
  select * into r from private.rooms where id = p_room_id for update;
  if r.phase not in ('playing', 'paused', 'failed') or r.current_position is distinct from p_position then
    raise exception 'invalid_state' using errcode = 'P0001';
  end if;
  update private.queue_entries
     set status = 'playing', play_accum_ms = 0, resumed_at = now()
   where room_id = r.id and position = p_position;
  update private.rooms set phase = 'playing' where id = r.id;
  select x.* into n from private.queue_entries q join private.nominations x on x.id = q.nomination_id
   where q.room_id = r.id and q.position = p_position;
  perform private.refresh_public_state(r.id);
  return jsonb_build_object('ok', true, 'position', p_position, 'song_id', n.apple_music_song_id);
end;
$$;

revoke all on function public.host_restart_track(uuid, int) from public, anon;
grant execute on function public.host_restart_track(uuid, int) to authenticated;
