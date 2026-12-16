-- Run once in the Supabase SQL editor before enabling the WhatsApp webhook.
begin;
create table if not exists public.bot_minyan_events (
  id uuid primary key,
  occurred_at timestamptz not null,
  event text not null check (event in ('mincha.week_time','mincha.time_changed','mincha.cancelled','mincha.resumed','mincha.rsvp','mincha.minyan_reached','mincha.final')),
  days jsonb not null check (jsonb_typeof(days) = 'array'),
  received_at timestamptz not null default now()
);
alter table public.bot_minyan_events enable row level security;
revoke all on public.bot_minyan_events from public, anon, authenticated;
grant select, insert on public.bot_minyan_events to service_role;
create or replace view public.bot_minyan_live with (security_invoker = true) as
with expanded as (
  select e.id, e.occurred_at, e.event, d.*
  from public.bot_minyan_events e
  cross join lateral jsonb_to_recordset(e.days) as d(
    service_date date, service_time time, cancelled boolean,
    confirmed integer, maybe integer, declined integer, unanswered integer,
    minyan_size integer
  )
), schedule as (
  select distinct on (service_date) *
  from expanded
  where event in ('mincha.week_time','mincha.time_changed','mincha.cancelled','mincha.resumed')
  order by service_date, occurred_at desc, id desc
), counts as (
  select distinct on (service_date) *
  from expanded
  where event in ('mincha.rsvp','mincha.minyan_reached','mincha.final')
  order by service_date, occurred_at desc, (event = 'mincha.final') desc, id desc
)
select coalesce(s.service_date,c.service_date) as service_date,
  case when s.id is not null then s.service_time else c.service_time end as service_time,
  'Mincha/Maariv'::text as tefillah,
  coalesce(s.cancelled,false) as cancelled,
  c.confirmed, c.maybe, c.declined, c.unanswered,
  coalesce(c.minyan_size,10) as minyan_size,
  coalesce(c.event = 'mincha.final',false) as final,
  c.occurred_at as count_updated_at,
  greatest(s.occurred_at,c.occurred_at) as source_updated_at
from schedule s full outer join counts c using (service_date);
revoke all on public.bot_minyan_live from public, anon, authenticated;
grant select on public.bot_minyan_live to service_role;
commit;
