-- House events → Google Calendar, paced (Dec 12, 2026).
-- A repeating house event (e.g. "Trivia w/Dan", 53 Saturdays) fired 53 calendar syncs at once and Google
-- answered 37 of them with "403 Rate Limit Exceeded". Now each change goes into house_gcal_queue and at most
-- 8 syncs are in flight at a time. house_gcal_drain() runs after every change and every minute (pg_cron
-- house-gcal-drain): it clears syncs that came back 200, retries failures (up to 6 tries), and sends the next batch.

create table if not exists public.house_gcal_queue (
  house_id   uuid primary key,
  queued_at  timestamptz not null default now(),
  attempts   int not null default 0,
  request_id bigint,
  sent_at    timestamptz,
  last_error text,
  dirty      boolean not null default false  -- changed again while a sync was in flight
);
alter table public.house_gcal_queue enable row level security;  -- no policies: service role / definer functions only

create or replace function public.house_gcal_drain()
 returns integer
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_url text; v_secret text; r record; resp record; in_flight int; sent int := 0;
begin
  select value into v_url from public.private_event_secrets where name = 'gcal_sync_url';
  select value into v_secret from public.private_event_secrets where name = 'memberships_secret';
  if v_url is null or v_secret is null then return 0; end if;

  -- settle syncs already sent
  for r in select * from public.house_gcal_queue where request_id is not null for update skip locked loop
    select status_code, content, error_msg into resp from net._http_response where id = r.request_id;
    if found then
      if resp.status_code between 200 and 299 then
        if r.dirty then
          update public.house_gcal_queue set request_id = null, dirty = false where house_id = r.house_id;
        else
          delete from public.house_gcal_queue where house_id = r.house_id;
        end if;
      else
        update public.house_gcal_queue set request_id = null, dirty = false, attempts = attempts + 1,
               last_error = left(coalesce(resp.content::text, resp.error_msg, 'HTTP ' || resp.status_code), 500)
         where house_id = r.house_id;
      end if;
    elsif r.sent_at < now() - interval '3 minutes' then
      update public.house_gcal_queue set request_id = null, attempts = attempts + 1, last_error = 'No response'
       where house_id = r.house_id;
    end if;
  end loop;

  -- send the next batch (max 8 in flight)
  select count(*) into in_flight from public.house_gcal_queue where request_id is not null;
  for r in select house_id from public.house_gcal_queue
            where request_id is null and attempts < 6
            order by attempts, queued_at
            limit greatest(0, 8 - in_flight)
            for update skip locked loop
    update public.house_gcal_queue
       set request_id = net.http_post(url := v_url, body := jsonb_build_object('house_id', r.house_id),
             headers := jsonb_build_object('Content-Type', 'application/json', 'x-mail-secret', v_secret),
             timeout_milliseconds := 30000),
           sent_at = now()
     where house_id = r.house_id;
    sent := sent + 1;
  end loop;
  return sent;
end $function$;
revoke all on function public.house_gcal_drain() from public, anon, authenticated;

create or replace function public.house_gcal_queue()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare v_id uuid;
begin
  v_id := case when tg_op = 'DELETE' then old.id else new.id end;
  insert into public.house_gcal_queue (house_id) values (v_id)
  on conflict (house_id) do update
     set queued_at = now(), attempts = 0, last_error = null,
         -- an in-flight sync may carry stale data: let it finish, then send again
         dirty = public.house_gcal_queue.request_id is not null;
  perform public.house_gcal_drain();
  return null;
exception when others then
  raise warning 'house calendar sync not queued: %', sqlerrm;
  return null;
end $function$;

select cron.unschedule('house-gcal-drain') where exists (select 1 from cron.job where jobname = 'house-gcal-drain');
select cron.schedule('house-gcal-drain', '* * * * *', 'select public.house_gcal_drain()');
