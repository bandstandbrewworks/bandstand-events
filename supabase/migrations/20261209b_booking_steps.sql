-- Booking & payments steps: the balance payment link gets its own stamp (toast.balanceLinkSentAt),
-- so the tab can show "link emailed" separately for the deposit and the balance.
create or replace function public.pe_payreminder_done(p_id text, p_secret text, p_kind text, p_ok boolean, p_lines jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare v_now text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'); acts jsonb;
begin
  if not public.pe_hook_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  if p_kind not in ('link', 'balancelink', 'deposit', 'balance') then raise exception 'bad kind'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('at', v_now, 'by', 'Automatic email', 'text', left(x, 500))), '[]'::jsonb)
    into acts from jsonb_array_elements_text(coalesce(p_lines, '[]'::jsonb)) x;
  update public.private_events
     set data = (case
                   when not p_ok then data
                   when p_kind = 'link' then jsonb_set(data, '{toast}', coalesce(data->'toast', '{}'::jsonb) || jsonb_build_object('linkSentAt', v_now))
                   when p_kind = 'balancelink' then jsonb_set(data, '{toast}', coalesce(data->'toast', '{}'::jsonb) || jsonb_build_object('balanceLinkSentAt', v_now))
                   else jsonb_set(data, '{payReminders}', coalesce(data->'payReminders', '{}'::jsonb) || jsonb_build_object(p_kind, v_now))
                 end)
                || jsonb_build_object('activity', acts || coalesce(data->'activity', '[]'::jsonb))
   where id = p_id;
  return jsonb_build_object('ok', true);
end $$;
