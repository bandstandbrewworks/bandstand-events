-- Email delivery and open tracking, and "proposal viewed" (Dec 12, 2026).
--  * private_event_emails gets an open-tracking token and open stamps (set by the Membership Manager's
--    /api/events-email/o/<token> pixel endpoint), and a delivery status set when a bounce notice comes back.
--  * private_event_proposal_views records when the client opens their proposal page. Kept out of
--    private_events so a view never rewrites the event row (no realtime churn, no calendar resync).

alter table public.private_event_emails
  add column if not exists track_token     text unique,
  add column if not exists opened_at       timestamptz,
  add column if not exists last_opened_at  timestamptz,
  add column if not exists open_count      int not null default 0,
  add column if not exists open_client     text,
  add column if not exists delivery_status text check (delivery_status in ('bounced','delayed')),
  add column if not exists delivery_detail text,
  add column if not exists delivery_at     timestamptz;

create table if not exists public.private_event_proposal_views (
  event_id        text primary key references public.private_events(id) on delete cascade,
  first_viewed_at timestamptz not null default now(),
  last_viewed_at  timestamptz not null default now(),
  view_count      int not null default 1
);
alter table public.private_event_proposal_views enable row level security;
drop policy if exists proposal_views_read on public.private_event_proposal_views;
create policy proposal_views_read on public.private_event_proposal_views for select using (public.has_events_access());

-- Called by the client's proposal page. Staff opening the page while signed in don't count.
create or replace function public.pe_proposal_viewed(p_token uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare v_id text;
begin
  if auth.uid() is not null and public.has_events_access() then return; end if;
  select id into v_id from public.private_events where client_token = p_token;
  if v_id is null then return; end if;
  insert into public.private_event_proposal_views as v (event_id) values (v_id)
  on conflict (event_id) do update
     set last_viewed_at = now(),
         view_count = v.view_count + case when v.last_viewed_at < now() - interval '10 minutes' then 1 else 0 end;
end $function$;
revoke all on function public.pe_proposal_viewed(uuid) from public;
grant execute on function public.pe_proposal_viewed(uuid) to anon, authenticated;

do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'private_event_proposal_views') then
    alter publication supabase_realtime add table public.private_event_proposal_views;
  end if;
end $$;
