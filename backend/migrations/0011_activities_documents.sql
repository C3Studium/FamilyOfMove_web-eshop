-- Dokumenty aktivit: vyplněná přihláška i bez účtu (údaje z poptávky) a číselník příspěvků
-- pojišťoven, který jednou za měsíc (nebo tlačítkem ve Studiu) kontroluje Workbot.

alter table act_inquiry add column if not exists application jsonb;

alter table act_insurer add column if not exists form_url text;
alter table act_insurer add column if not exists form_title text not null default '';
alter table act_insurer add column if not exists kinds text[] not null default '{}';
alter table act_insurer add column if not exists age_label text not null default '';
alter table act_insurer add column if not exists conditions text not null default '';
alter table act_insurer add column if not exists deadline text not null default '';
alter table act_insurer add column if not exists check_status text not null default 'new';
alter table act_insurer add column if not exists check_note text not null default '';
alter table act_insurer add column if not exists check_hash text;
alter table act_insurer add column if not exists check_found jsonb not null default '{}';
alter table act_insurer add column if not exists checked_at timestamptz;
alter table act_insurer add column if not exists changed_at timestamptz;

-- Běhy Workbota (kontrola pojišťoven): kdy, co zjistil, záznam kroků.
create table if not exists act_bot_run (
  id text primary key,
  bot text not null,
  trigger text not null default 'schedule' check (trigger in ('schedule','manual')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  result jsonb not null default '{}',
  log jsonb not null default '[]'
);
create index if not exists act_bot_run_bot_idx on act_bot_run (bot, started_at desc);
