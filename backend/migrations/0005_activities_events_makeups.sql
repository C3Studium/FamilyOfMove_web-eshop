-- Aktivity FOM podle UI účtu a webu: akce / jamy / výlety (přihlášení z účtu), náhrady za omluvené
-- tréninky (kredit → jiný trénink), nahrané dokumenty rodičů (posudek k táboru, formulář pojišťovny),
-- výpis plateb, faktura pro zaměstnavatele, informace k táboru.

create table if not exists act_event (
  id text primary key,
  title text not null,
  short text not null default '',
  kind text not null default 'jam' check (kind in ('jam','trip','show','training','other')),
  starts_on date not null,
  ends_on date,
  time_text text,
  place text not null default '',
  age_label text not null default '',
  note text not null default '',
  capacity smallint,
  price_text text not null default 'zdarma',
  members_only boolean not null default false,
  public boolean not null default true,
  state text not null default 'open' check (state in ('draft','open','closed','cancelled','finished')),
  photos_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists act_event_date on act_event (starts_on) where deleted_at is null;

create table if not exists act_event_signup (
  event_id text not null references act_event(id),
  child_id text not null references act_child(id),
  customer_id text not null,
  state text not null default 'joined' check (state in ('joined','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (event_id, child_id)
);

-- Kredit za včas omluvený trénink; zapíše se na jiný trénink (host v docházce trenéra).
create table if not exists act_makeup_credit (
  id text primary key,
  child_id text not null references act_child(id),
  customer_id text not null,
  source_session_id text not null references act_session(id),
  state text not null default 'available' check (state in ('available','booked','used','expired','revoked')),
  booked_session_id text references act_session(id),
  expires_on date not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists act_makeup_credit_once on act_makeup_credit (child_id, source_session_id) where state <> 'revoked';
create index if not exists act_makeup_credit_booked on act_makeup_credit (booked_session_id) where booked_session_id is not null;

alter table act_settings add column if not exists makeup_hours_before smallint not null default 2;
alter table act_settings add column if not exists makeup_valid_days smallint not null default 90;
alter table act_settings add column if not exists makeup_guests smallint not null default 4;

alter table act_document add column if not exists title text;
alter table act_document add column if not exists mime text;
alter table act_document drop constraint if exists act_document_kind_check;
alter table act_document add constraint act_document_kind_check check (kind in ('receipt','club_registration','camp_application','camp_info','insurance_confirmation',
  'attendance_sheet','checklist','camp_roster','export','statement','employer_invoice','upload','insurance_form'));

-- Otevřené tréninky = kroužek se sekcí `treninky` (bez přihlášky, platí se na místě).
