-- Host-only peek at the songs still to come (product decision: the host may choose to
-- spoil the surprise for themselves). Returned only in this RPC's response to the host;
-- never written to room_public_state, so players can never receive it.

create or replace function public.host_peek_upcoming(p_room_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  host private.participants := private.require_host(p_room_id);
  r    private.rooms;
begin
  select * into r from private.rooms where id = p_room_id;
  if r.status <> 'playing' then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'position', q.position,
             'title', n.title,
             'artist', n.artist,
             'owner_nickname', p.nickname,
             'categories', private.category_labels(r.categories, n.category_ids),
             'is_current', q.status = 'playing' or q.position = r.current_position)
           order by q.position)
    from private.queue_entries q
    join private.nominations n on n.id = q.nomination_id
    join private.participants p on p.id = n.participant_id
    where q.room_id = r.id and q.status in ('queued', 'playing')), '[]'::jsonb);
end;
$$;

revoke all on function public.host_peek_upcoming(uuid) from public, anon;
grant execute on function public.host_peek_upcoming(uuid) to authenticated;
