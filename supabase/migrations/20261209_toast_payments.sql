-- Depends on toast_export_rows and toast_num() from the memberships repo (20261209_toast_import / _sales_reporting).
-- Toast invoice payments: payment-link email, automatic payment reminders, and matching
-- payments from the Toast nightly export (imported by the memberships app into toast_export_rows).
--
-- Needs this row (inserted outside git, like the other hooks):
--   insert into public.private_event_secrets(name, value)
--     values ('pay_reminder_url', 'https://events.bandstandbrewworks.com/api/payment-reminder');

-- Events that could need a payment reminder: an invoice link is set, the event is still ahead,
-- and it is in an active status. The endpoint works out amounts with the app's own totals code.
create or replace function public.pe_payreminder_claim(p_secret text)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare s jsonb; evs jsonb;
begin
  if not public.pe_hook_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  select data into s from public.private_event_settings where id = 'main';
  s := coalesce(s, '{}'::jsonb);
  if coalesce(s->>'payReminderOn', 'false') <> 'true' then return jsonb_build_object('ok', true, 'events', '[]'::jsonb, 'off', true); end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'data', e.data, 'token', e.client_token)), '[]'::jsonb) into evs
    from public.private_events e
   where e.data->>'status' in ('Proposal Sent', 'Tentative', 'Definite')
     and coalesce(e.data->'toast'->>'invoiceUrl', '') ilike 'https://%'
     and coalesce(e.data->'client'->>'email', '') like '%@%'
     and public.pe_event_start(e.data) > now();
  return jsonb_build_object('ok', true, 'events', evs, 'settings', jsonb_build_object(
    'venueName', s->'venueName', 'balanceDueDays', coalesce(s->'balanceDueDays', '7'::jsonb),
    'payReminderDays', coalesce(s->'payReminderDays', '3'::jsonb)));
end $$;

-- Records a sent payment email: 'link' stamps toast.linkSentAt, 'deposit'/'balance' stamp payReminders.<kind>.
create or replace function public.pe_payreminder_done(p_id text, p_secret text, p_kind text, p_ok boolean, p_lines jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare v_now text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'); acts jsonb;
begin
  if not public.pe_hook_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  if p_kind not in ('link', 'deposit', 'balance') then raise exception 'bad kind'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('at', v_now, 'by', 'Automatic email', 'text', left(x, 500))), '[]'::jsonb)
    into acts from jsonb_array_elements_text(coalesce(p_lines, '[]'::jsonb)) x;
  update public.private_events
     set data = (case
                   when not p_ok then data
                   when p_kind = 'link' then jsonb_set(data, '{toast}', coalesce(data->'toast', '{}'::jsonb) || jsonb_build_object('linkSentAt', v_now))
                   else jsonb_set(data, '{payReminders}', coalesce(data->'payReminders', '{}'::jsonb) || jsonb_build_object(p_kind, v_now))
                 end)
                || jsonb_build_object('activity', acts || coalesce(data->'activity', '[]'::jsonb))
   where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

grant execute on function public.pe_payreminder_claim(text) to anon, authenticated;
grant execute on function public.pe_payreminder_done(text, text, text, boolean, jsonb) to anon, authenticated;

-- Daily at 14:15 UTC: 9:15 AM Eastern in winter, 10:15 AM in summer.
create or replace function public.pe_queue_pay_reminders()
returns void language plpgsql security definer set search_path = ''
as $$
declare v_url text; v_secret text;
begin
  select value into v_url from public.private_event_secrets where name = 'pay_reminder_url';
  select value into v_secret from public.private_event_secrets where name = 'lead_hook_secret';
  if v_url is null or v_secret is null then return; end if;
  if not exists (
    select 1 from public.private_events e, public.private_event_settings st
     where st.id = 'main' and coalesce(st.data->>'payReminderOn', 'false') = 'true'
       and e.data->>'status' in ('Proposal Sent', 'Tentative', 'Definite')
       and coalesce(e.data->'toast'->>'invoiceUrl', '') ilike 'https://%'
       and public.pe_event_start(e.data) > now()
  ) then return; end if;
  perform net.http_post(url := v_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', v_secret),
    timeout_milliseconds := 60000);
end $$;
revoke all on function public.pe_queue_pay_reminders() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'pe-pay-reminders';
select cron.schedule('pe-pay-reminders', '15 14 * * *', 'select public.pe_queue_pay_reminders()');

-- Online payments from the Toast nightly export, for matching to events in the app.
-- In-store card and cash payments are left out: invoice payments are made online.
create or replace function public.pe_toast_payment_candidates(p_since date)
returns table (payment_id text, business_date date, paid_date text, amount numeric, tip numeric, total numeric,
               source text, pay_type text, email text, tab_name text, check_no text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.has_events_access() then raise exception 'not allowed' using errcode = '42501'; end if;
  return query
  select r.data->>'Payment Id', r.business_date, r.data->>'Paid Date',
         public.toast_num(r.data->>'Amount'), public.toast_num(r.data->>'Tip'), public.toast_num(r.data->>'Total'),
         r.data->>'Source', r.data->>'Type', lower(nullif(r.data->>'Email', '')), nullif(r.data->>'Tab Name', ''), nullif(r.data->>'Check #', '')
    from public.toast_export_rows r
   where r.file_type = 'PaymentDetails' and r.business_date >= greatest(p_since, current_date - 120)
     and coalesce(r.data->>'Source', '') <> 'In Store'
     and coalesce(r.data->>'Status', '') not in ('VOIDED', 'DENIED')
     and coalesce(public.toast_num(r.data->>'Refund Amount'), 0) = 0
   order by r.business_date desc;
end $$;
revoke all on function public.pe_toast_payment_candidates(date) from public, anon;
grant execute on function public.pe_toast_payment_candidates(date) to authenticated;

-- Default settings (only where not already set).
update public.private_event_settings
set data = jsonb_build_object('payReminderOn', false, 'payReminderDays', 3) || data
where id = 'main';
