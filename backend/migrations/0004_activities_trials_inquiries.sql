-- Aktivity FOM, doplněk z webu familyofmove.cz:
--  * první hodina zdarma (zkušební trénink) — dítě se na tréninku ukáže trenérovi jako host,
--  * poptávky (workshop 4 h pro školu / firmu / oslavu, dotaz k táboru, ostatní).

create table if not exists act_trial (
  id text primary key,
  customer_id text,                      -- přihlášený rodič (jinak host z webu)
  child_id text references act_child(id),
  parent_name text not null default '',
  email citext not null,
  phone text not null default '',
  child_name text not null default '',
  child_born date,
  group_id text not null references act_group(id),
  session_id text references act_session(id),
  on_date date not null,
  state text not null default 'requested' check (state in ('requested','confirmed','attended','no_show','cancelled','converted')),
  note text,
  note_internal text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists act_trial_session on act_trial (session_id);
create index if not exists act_trial_date on act_trial (on_date);
-- Jedno zkušební místo na dítě a skupinu (podle e-mailu a jména dítěte), zrušené se nepočítá.
create unique index if not exists act_trial_once on act_trial (group_id, email, lower(child_name)) where state <> 'cancelled';

create table if not exists act_inquiry (
  id text primary key,
  no text not null unique,               -- D-2026-0004 (poptávka)
  kind text not null default 'workshop' check (kind in ('workshop','camp','club','other')),
  name text not null default '',
  email citext not null,
  phone text not null default '',
  organization text,                     -- škola, firma, oslava…
  wish_date text,                        -- termín přáním (volný text: „květen, dopoledne“)
  people integer,
  place text,
  message text not null default '',
  state text not null default 'new' check (state in ('new','replied','agreed','done','cancelled')),
  note_internal text,
  customer_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists act_inquiry_state on act_inquiry (state, created_at desc);
