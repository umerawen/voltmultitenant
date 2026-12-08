-- Two more audiences for "Message the league": the tournament's captains, and
-- players who signed up (pending or approved) but haven't been marked paid.
-- Additive: the existing scopes behave exactly as before. Grants are unchanged
-- (both functions still refuse anyone who isn't host or moderator).

create or replace function public.volt_notify_targets(p_event uuid, p_scope text default 'approved')
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_comm uuid; v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not authenticated'; end if;
  select community_id into v_comm from events where id = p_event;
  if v_comm is null then raise exception 'no such event'; end if;
  if not exists (select 1 from users where id = v_uid and community_id = v_comm
                   and role::text in ('host','moderator')) then
    raise exception 'staff only';
  end if;

  return (
    select jsonb_build_object(
      'communityId', v_comm,
      'scope',    p_scope,
      'userIds',  coalesce(jsonb_agg(t.user_id), '[]'::jsonb),
      'linked',   count(*) filter (where pc.discord_user_id is not null),
      'unlinked', count(*) filter (where pc.discord_user_id is null))
    from (
      select r.user_id
        from registrations r
       where p_scope in ('approved','registered')
         and r.event_id = p_event
         and (p_scope <> 'approved' or r.status = 'approved')
      union
      select r.user_id
        from registrations r
       where p_scope = 'captains'
         and r.event_id = p_event and r.status = 'approved' and r.is_captain
      union
      select r.user_id
        from registrations r
       where p_scope = 'unpaid'
         and r.event_id = p_event and r.status in ('approved','pending') and r.paid_at is null
      union
      -- Suspended members are excluded from the sign-up nudge: inviting someone
      -- to register when the register call will reject them is just noise.
      select u.id
        from users u
       where p_scope in ('unregistered','all')
         and u.community_id = v_comm
         and (p_scope = 'all' or (
              coalesce(u.suspension_remaining, 0) = 0
              and not exists (select 1 from registrations r2
                               where r2.event_id = p_event and r2.user_id = u.id)))
    ) t
    left join player_contacts pc on pc.user_id = t.user_id and pc.community_id = v_comm);
end $function$;

create or replace function public.volt_notify_counts(p_event uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare v_comm uuid; v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not authenticated'; end if;
  select community_id into v_comm from events where id = p_event;
  if v_comm is null then raise exception 'no such event'; end if;
  if not exists (select 1 from users where id = v_uid and community_id = v_comm
                   and role::text in ('host','moderator')) then
    raise exception 'staff only'; end if;

  return (
    select jsonb_build_object(
      'approved', jsonb_build_object(
        'total', count(*) filter (where approved),
        'unlinked', count(*) filter (where approved and not linked)),
      'captains', jsonb_build_object(
        'total', count(*) filter (where captain),
        'unlinked', count(*) filter (where captain and not linked)),
      'unpaid', jsonb_build_object(
        'total', count(*) filter (where unpaid),
        'unlinked', count(*) filter (where unpaid and not linked)),
      'unregistered', jsonb_build_object(
        'total', count(*) filter (where unreg),
        'unlinked', count(*) filter (where unreg and not linked)),
      'all', jsonb_build_object(
        'total', count(*) filter (where member),
        'unlinked', count(*) filter (where member and not linked)))
    from (
      select u.id,
             (pc.discord_user_id is not null) as linked,
             exists (select 1 from registrations r
                      where r.event_id = p_event and r.user_id = u.id
                        and r.status = 'approved') as approved,
             exists (select 1 from registrations r
                      where r.event_id = p_event and r.user_id = u.id
                        and r.status = 'approved' and r.is_captain) as captain,
             exists (select 1 from registrations r
                      where r.event_id = p_event and r.user_id = u.id
                        and r.status in ('approved','pending') and r.paid_at is null) as unpaid,
             (coalesce(u.suspension_remaining,0) = 0
              and not exists (select 1 from registrations r2
                               where r2.event_id = p_event and r2.user_id = u.id)) as unreg,
             true as member
        from users u
        left join player_contacts pc on pc.user_id = u.id and pc.community_id = v_comm
       where u.community_id = v_comm
    ) x);
end $function$;
