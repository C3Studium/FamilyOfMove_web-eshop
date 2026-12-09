-- Aktivity spolku (FOM): kroužky, tábory, děti, přihlášky, docházka, peníze, doklady, pojišťovny.
-- Vlastní modul Rustu (tabulky act_*), Medusa o něm neví. Spec: docs/aktivity-spec.md §1.
-- Částky v haléřích (bigint, *_minor). Id `<prefix>_<ULID>` zakládá Rust.

create extension if not exists citext;

-- ── 1.1 spolek a nastavení ───────────────────────────────────────────────────
create table if not exists act_settings (
  id text primary key default 'fom',
  org_name text not null default '',
  org_ico text not null default '',
  org_address text not null default '',
  org_registry text not null default '',
  org_email text not null default '',
  org_phone text not null default '',
  org_web text not null default '',
  signer_name text not null default '',
  signer_role text not null default '',
  coach_qualification text not null default '',
  bank_account text not null default '',
  bank_iban text not null default '',
  bank_name text not null default '',
  vat_note text not null default '',
  payment_due_days smallint not null default 14,
  reminder_days_before smallint not null default 3,
  overdue_days smallint[] not null default '{3,14}',
  checklist_template jsonb not null default '[]',
  notify_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists act_staff (
  id text primary key,
  email citext not null unique,
  name text not null,
  phone text,
  qualification text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists act_season (
  id text primary key,
  code text not null unique,
  title text not null,
  starts_on date not null,
  ends_on date not null,
  h1_starts_on date, h1_ends_on date, h2_starts_on date, h2_ends_on date,
  lessons_start_on date,
  registration_open boolean not null default false,
  current boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists act_season_one_current on act_season (current) where current;

-- ── 1.2 kroužky ──────────────────────────────────────────────────────────────
create table if not exists act_club (
  id text primary key,
  title text not null,
  key text not null default 'krouzky',
  description text,
  prices jsonb not null default '{}',
  insurable boolean not null default true,
  terms_version text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists act_group (
  id text primary key,
  club_id text not null references act_club(id),
  season_id text not null references act_season(id),
  name text not null,
  level text,
  age_label text not null default '',
  age_min smallint, age_max smallint,
  venue_name text not null default '',
  venue_short text not null default '',
  capacity smallint,
  auto_confirm boolean not null default false,
  waitlist boolean not null default true,
  public boolean not null default true,
  state text not null default 'draft' check (state in ('draft','open','closed','archived')),
  checklist jsonb,
  sort smallint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists act_closure (
  id text primary key,
  season_id text references act_season(id),
  group_id text references act_group(id),
  from_on date not null,
  to_on date not null,
  label text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists act_group_slot (
  id text primary key,
  group_id text not null references act_group(id),
  weekday smallint not null check (weekday between 1 and 7),
  starts_time time not null,
  ends_time time not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists act_group_staff (
  group_id text not null references act_group(id),
  staff_id text not null references act_staff(id),
  role text not null default 'lead' check (role in ('lead','assistant')),
  created_at timestamptz not null default now(),
  primary key (group_id, staff_id)
);

create table if not exists act_session (
  id text primary key,
  group_id text not null references act_group(id),
  slot_id text references act_group_slot(id),
  on_date date not null,
  starts_time time not null,
  ends_time time not null,
  state text not null default 'scheduled' check (state in ('scheduled','cancelled','held')),
  cancel_reason text,
  checklist jsonb not null default '[]',
  note text,
  closed_at timestamptz,
  closed_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (group_id, slot_id, on_date)
);
create index if not exists act_session_date on act_session (on_date);

-- ── 1.3 tábory ───────────────────────────────────────────────────────────────
create table if not exists act_camp (
  id text primary key,
  title text not null,
  short text not null default '',
  kind text not null default 'residential' check (kind in ('residential','day')),
  starts_on date not null,
  ends_on date not null,
  daily_time text,
  place text not null default '',
  address text not null default '',
  age_min smallint, age_max smallint,
  age_label text not null default '',
  capacity smallint not null default 0,
  price_minor bigint not null default 0,
  member_price_minor bigint,
  deposit_minor bigint,
  deposit_due_days smallint not null default 7,
  balance_due_on date,
  full_payment_after date,
  state text not null default 'draft' check (state in ('draft','prereg','open','closed','finished','cancelled')),
  registration_opens_at timestamptz,
  includes text not null default '',
  info_sections jsonb not null default '[]',
  info_send_days_before smallint not null default 14,
  required_docs jsonb not null default '[]',
  cancellation_tiers jsonb not null default '[]',
  tshirt_sizes text[] not null default '{}',
  insurable boolean not null default true,
  terms_version text,
  public boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists act_camp_staff (
  camp_id text not null references act_camp(id),
  staff_id text not null references act_staff(id),
  role text not null default 'coach',
  created_at timestamptz not null default now(),
  primary key (camp_id, staff_id)
);

-- ── 1.4 děti a přihlášky ─────────────────────────────────────────────────────
create table if not exists act_child (
  id text primary key,
  customer_id text not null,
  first_name text not null,
  last_name text not null,
  birth_date date not null,
  color text not null default '',
  text_color text not null default '',
  insurer_code text,
  insured_mask text,
  level text,
  health_note text,
  contacts jsonb not null default '[]',
  consent_photo boolean not null default false,
  consent_alone boolean not null default false,
  consent_share boolean not null default true,
  consents_log jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index if not exists act_child_customer on act_child (customer_id) where deleted_at is null;

create table if not exists act_registration (
  id text primary key,
  no text not null unique,
  kind text not null check (kind in ('club','camp')),
  customer_id text not null,
  child_id text not null references act_child(id),
  group_id text references act_group(id),
  slot_ids text[] not null default '{}',
  plan text check (plan in ('term','year')),
  period text check (period in ('h1','h2','year')),
  camp_id text references act_camp(id),
  state text not null check (state in ('submitted','prereg','waitlist','confirmed','cancel_requested','cancelled','ended')),
  waitlist_pos int,
  price_minor bigint not null default 0,
  price_note text,
  renew boolean not null default true,
  application jsonb not null default '{}',
  insured_no text,
  purge_after date,
  terms_version text,
  note_parent text,
  note_internal text,
  cancel_reason text,
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create unique index if not exists act_registration_club_once on act_registration (child_id, group_id)
  where state not in ('cancelled','ended') and deleted_at is null and group_id is not null;
create unique index if not exists act_registration_camp_once on act_registration (child_id, camp_id)
  where state <> 'cancelled' and deleted_at is null and camp_id is not null;
create index if not exists act_registration_customer on act_registration (customer_id);

create table if not exists act_attendance (
  session_id text not null references act_session(id),
  child_id text not null references act_child(id),
  status text not null check (status in ('present','absent','excused')),
  source text not null check (source in ('coach','parent','admin')),
  recorded_by text not null default '',
  recorded_at timestamptz not null default now(),
  primary key (session_id, child_id)
);

-- ── 1.5 peníze ───────────────────────────────────────────────────────────────
create table if not exists act_payment (
  id text primary key,
  customer_id text not null,
  charge_ids text[] not null default '{}',
  amount_minor bigint not null,
  method text not null,
  provider text not null,
  trans_id text unique,
  state text not null default 'created' check (state in ('created','pending','paid','cancelled','failed')),
  redirect_url text,
  paid_at timestamptz,
  raw jsonb not null default '{}',
  refunded_minor bigint not null default 0,
  created_by text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists act_charge (
  id text primary key,
  no text not null unique,
  vs text not null unique,
  kind text not null check (kind in ('club_term','club_year','camp_deposit','camp_balance','camp_full','membership','manual')),
  customer_id text not null,
  child_id text references act_child(id),
  registration_id text references act_registration(id),
  title text not null,
  subtitle text not null default '',
  amount_minor bigint not null check (amount_minor > 0),
  due_on date not null,
  covers_from date, covers_to date,
  insurable boolean not null default true,
  state text not null default 'open' check (state in ('open','paid','void','refunded')),
  paid_at timestamptz,
  paid_method text check (paid_method in ('card','wallet','transfer','cash')),
  payment_id text references act_payment(id),
  reminders jsonb not null default '[]',
  void_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists act_charge_customer on act_charge (customer_id);

create table if not exists act_refund (
  id text primary key,
  payment_id text not null references act_payment(id),
  charge_id text references act_charge(id),
  amount_minor bigint not null,
  reason text not null default '',
  state text not null check (state in ('done','failed','manual')),
  provider_ref text,
  created_by text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ── 1.6 doklady, pojišťovny, pomocné ─────────────────────────────────────────
create table if not exists act_document (
  id text primary key,
  kind text not null check (kind in ('receipt','club_registration','camp_application','camp_info','insurance_confirmation','attendance_sheet','checklist','camp_roster','export')),
  number text,
  customer_id text, child_id text, registration_id text, charge_id text, payment_id text,
  group_id text, session_id text, camp_id text,
  facts jsonb not null default '{}',
  file_key text not null default '',
  sha256 text not null default '',
  issued_at timestamptz not null default now(),
  voided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists act_document_customer on act_document (customer_id);

create table if not exists act_insurer (
  code text primary key,
  short text not null,
  name text not null,
  amount_minor bigint not null default 0,
  how text not null default '',
  own_form boolean not null default false,
  year smallint not null,
  source_url text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists act_insurance_request (
  id text primary key,
  no text not null unique,
  customer_id text not null,
  child_id text not null references act_child(id),
  insurer_code text not null,
  charge_ids text[] not null default '{}',
  mode text not null default 'pdf' check (mode in ('pdf','form')),
  form_file_key text,
  status text not null default 'wait' check (status in ('wait','done','rejected')),
  document_id text references act_document(id),
  text text not null default '',
  reject_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists act_sequence (
  series text not null,
  year smallint not null,
  last int not null default 0,
  primary key (series, year)
);

create table if not exists act_audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  entity text not null,
  entity_id text not null default '',
  diff jsonb not null default '{}'
);
