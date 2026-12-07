-- Dota opening prices, kept apart from Valorant's: both games have an
-- "Immortal" rank, so the price list has to know which game it is pricing.
create or replace function public.volt_rank_bid(p_rank text, p_game text)
returns integer language sql immutable as $$
  select case when p_game = 'dota' then
    case p_rank
      when 'Herald' then 100 when 'Guardian' then 300 when 'Crusader' then 500
      when 'Archon' then 700 when 'Legend' then 1100 when 'Ancient' then 1600
      when 'Divine' then 2000 when 'Immortal' then 2500
      else 500 end
  else public.volt_rank_bid(p_rank) end;
$$;

-- The bid guard keeps enough budget to fill the roster at opening prices; it
-- now prices the remaining pool by the league's game.
create or replace function public.volt_place_bid(p_event uuid, p_team text)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid(); v_comm uuid; v_key text; v_val text; v_game text;
  b jsonb; board jsonb; team jsonb; ti int;
  v_req int; v_slots int; v_reserve int; v_max int;
  v_pname text; v_tname text; v_ts timestamptz; v_stamp bigint; v_staff boolean;
begin
  if v_uid is null then raise exception 'not authenticated'; end if;
  select community_id into v_comm from events where id = p_event;
  if v_comm is null then raise exception 'no such weekend'; end if;
  select coalesce(game, 'valorant') into v_game from communities where id = v_comm;
  select role::text in ('host','moderator') into v_staff
    from users where id = v_uid and community_id = v_comm;
  if v_staff is null then raise exception 'not a member of this league'; end if;
  v_key := 'volt-auction-v2::' || p_event::text;

  select val into v_val from community_kv
   where community_id = v_comm and k = v_key and shared = true and user_id is null for update;
  if v_val is null then raise exception 'no auction board yet'; end if;
  board := v_val::jsonb;

  b := board->'block';
  if b is null or b = 'null'::jsonb then raise exception 'Nobody is on the block right now.'; end if;
  if b->>'leaderId' = p_team then raise exception 'You are already the leading bid.'; end if;

  select idx - 1, t into ti, team from jsonb_array_elements(board->'teams') with ordinality e(t, idx)
   where t->>'id' = p_team limit 1;
  if team is null then raise exception 'That team is not in this auction.'; end if;
  if coalesce(team->>'captainUserId','') <> '' and team->>'captainUserId' <> v_uid::text and not v_staff then
    raise exception 'You can only bid for your own team.';
  end if;
  if jsonb_array_length(coalesce(team->'roster','[]'::jsonb)) >= 4 then
    raise exception 'Your roster is already full.'; end if;

  v_req := case when coalesce(b->>'leaderId','') <> ''
                then (b->>'currentBid')::int + 100 else (b->>'startingBid')::int end;
  v_slots := greatest(4 - jsonb_array_length(coalesce(team->'roster','[]'::jsonb)) - 1, 0);
  if v_slots = 0 then v_reserve := 0;
  else
    select coalesce(sum(v),0) into v_reserve from (
      select volt_rank_bid(p->>'rank', v_game) as v from jsonb_array_elements(board->'players') p
       where p->>'status' = 'pool'
         and coalesce((p->>'isCaptain')::boolean,false) = false
         and coalesce((p->>'poolEligible')::boolean,true) = true
       order by 1 limit v_slots) q;
  end if;
  v_max := (team->>'budget')::int - v_reserve;
  if v_max < v_req then
    raise exception 'That bid would leave you unable to fill your roster (your limit is %).', v_max; end if;

  select p->>'name' into v_pname from jsonb_array_elements(board->'players') p
   where p->>'id' = b->>'playerId' limit 1;
  v_tname := team->>'name';
  v_stamp := greatest((extract(epoch from now())*1000)::bigint,
                      coalesce((board->>'stamp')::bigint, 0) + 1);

  board := jsonb_set(board, '{block,currentBid}', to_jsonb(v_req));
  board := jsonb_set(board, '{block,leaderId}', to_jsonb(p_team));
  board := jsonb_set(board, '{block,ts}', to_jsonb(v_stamp));
  board := jsonb_set(board, '{bidHistory}',
    (jsonb_build_array(jsonb_build_object('teamId',p_team,'amount',v_req,'ts',v_stamp))
      || coalesce(board->'bidHistory','[]'::jsonb)));
  board := jsonb_set(board, '{log}',
    (jsonb_build_array(to_jsonb(v_tname||' bids $'||v_req::text||' on '||coalesce(v_pname,'the player')))
      || coalesce(board->'log','[]'::jsonb)));
  board := jsonb_set(board, '{stamp}', to_jsonb(v_stamp));
  board := volt_trim_board(board);

  perform set_config('volt.skip_bcast', '1', true);
  update community_kv set val = board::text
   where community_id = v_comm and k = v_key and shared = true and user_id is null
   returning updated_at into v_ts;
  perform set_config('volt.skip_bcast', '0', true);

  perform volt_bcast(v_comm, jsonb_build_object(
    't','bid', 'event', p_event, 'stamp', v_stamp,
    'currentBid', v_req, 'leaderId', p_team, 'teamName', v_tname,
    'playerName', coalesce(v_pname,'the player'), 'updatedAt', v_ts));

  return jsonb_build_object('board', board, 'updatedAt', v_ts);
end $function$;
