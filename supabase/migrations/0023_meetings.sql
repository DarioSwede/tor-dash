-- Möten (2026-12-11): transcripts, summaries and draft protocols of recorded
-- meetings (e.g. IDV board meetings). See web/modules/meetings/.
--
-- The audio itself is never stored anywhere: the page cuts the iPhone
-- recording into short pieces, each piece goes through the meeting-ai edge
-- function to Whisper and is dropped. Only text lands here, owner-only.
--
-- parts holds one transcript piece per row element ({i, start, end, text}),
-- so an interrupted upload can resume where it stopped instead of paying
-- for the same minutes twice.

create table if not exists public.meetings (
  id            bigint generated always as identity primary key,
  title         text not null,
  meeting_date  date,
  kind          text not null default 'idv_styrelse' check (kind in ('idv_styrelse', 'ovrigt')),
  place         text,
  participants  text,
  agenda        text,
  status        text not null default 'transkriberar'
                check (status in ('transkriberar', 'sammanfattar', 'klar', 'fel')),
  file_name     text,
  duration_sec  integer,
  pieces_total  integer,
  parts         jsonb not null default '[]'::jsonb,
  transcript    text,
  summary       jsonb,
  protocol      text,
  error         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

alter table public.meetings enable row level security;

create policy "owner_all_meetings" on public.meetings
  for all using (public.is_owner()) with check (public.is_owner());

grant select, insert, update, delete on public.meetings to authenticated;
