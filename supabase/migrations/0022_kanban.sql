-- Kanban (2026-12-10): the existing todos table grows into a board instead
-- of a second table living next to it. Reason: the ToDo card in the brief,
-- the Command Center's open-todo count and the 🤖 hand-off already read
-- todos, so one table keeps every view telling the same story.
--
-- Columns, in board order:
--   ide       Idéer        -- loose thoughts; 🤖 can break one down into cards
--   forslag   Förslag      -- written by Claude (mail triage or idea breakdown),
--                             never counts as a task until Dario approves it
--   inkommet  Inkommet     -- approved, not yet sorted
--   att_gora  Att göra
--   pagar     Pågår
--   vantar    Väntar på svar
--   klart     Klart
--
-- `done` stays the source of truth for the old ToDo panel and the Command
-- Center. The trigger below keeps done <-> status in step whichever side
-- is written, so neither old view has to know the board exists.

alter table public.todos
  add column if not exists status     text not null default 'att_gora',
  add column if not exists label      text,
  add column if not exists due_date   date,
  add column if not exists notes      text,
  add column if not exists source     text not null default 'manual',
  add column if not exists source_ref text,
  add column if not exists parent_id  bigint references public.todos(id) on delete set null,
  add column if not exists position   double precision not null default 0;

alter table public.todos
  add constraint todos_status_check
    check (status in ('ide', 'forslag', 'inkommet', 'att_gora', 'pagar', 'vantar', 'klart')),
  add constraint todos_label_check
    check (label is null or label in ('idv', 'kod', 'privat')),
  add constraint todos_source_check
    check (source in ('manual', 'mail', 'claude'));

update public.todos set status = 'klart' where done and status <> 'klart';

-- A mail thread should only ever become one card, however many triage
-- runs see it.
create unique index if not exists todos_source_ref_unique
  on public.todos (source, source_ref) where source_ref is not null;

create index if not exists todos_status_idx on public.todos (status, position);

create or replace function public.todos_sync_done_status()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.done and new.status <> 'klart' then
      new.status := 'klart';
    elsif new.status = 'klart' then
      new.done := true;
    end if;
  elsif new.status is distinct from old.status then
    new.done := (new.status = 'klart');
  elsif new.done is distinct from old.done then
    new.status := case when new.done then 'klart' else 'att_gora' end;
  end if;

  if new.done and new.done_at is null then
    new.done_at := now();
  elsif not new.done then
    new.done_at := null;
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists todos_sync_done_status on public.todos;
create trigger todos_sync_done_status
  before insert or update on public.todos
  for each row execute function public.todos_sync_done_status();
