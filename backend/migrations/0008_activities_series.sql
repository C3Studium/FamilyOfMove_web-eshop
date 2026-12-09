-- Tréninky jako řady (9. 12. 2026): slot skupiny = jeden den řady; řada = sloty se stejným series_id.
-- Sloty se upravují na místě (přihlášky dětí odkazují na id slotů), platnost od–do drží historii.
alter table act_group_slot add column if not exists series_id text;
alter table act_group_slot add column if not exists valid_from date;
alter table act_group_slot add column if not exists valid_to date;
alter table act_group_slot add column if not exists venue text;
alter table act_group_slot add column if not exists coach_staff_id text;
alter table act_group_slot add column if not exists note text;
-- Dosavadní sloty: jedna řada na skupinu a stejný čas (st + čt 16–17 = jedna řada).
update act_group_slot
   set series_id = 'aser_' || substr(md5(group_id || '|' || starts_time::text || '|' || ends_time::text), 1, 22)
 where series_id is null;
create index if not exists act_group_slot_series_idx on act_group_slot(series_id);

alter table act_session add column if not exists series_id text;
alter table act_session add column if not exists venue text;
alter table act_session add column if not exists coach_staff_id text;
alter table act_session add column if not exists overridden boolean not null default false;
update act_session se set series_id = sl.series_id from act_group_slot sl where se.slot_id = sl.id and se.series_id is null;
create index if not exists act_session_date_idx on act_session(on_date);
create index if not exists act_session_series_idx on act_session(series_id);

-- Smazaný trénink z řady se při dalším generování nesmí vrátit.
create table if not exists act_session_skip (
  slot_id text not null,
  on_date date not null,
  created_at timestamptz not null default now(),
  primary key (slot_id, on_date)
);

-- Barva skupiny v kalendáři Studia.
alter table act_group add column if not exists color text not null default '';
update act_group set color = (array['#2F6FEB','#E0782B','#1F9D6B','#B544C7','#D23B3B','#7A6A2E'])[1 + (abs(hashtext(id)) % 6)] where color = '';

-- Vlastní účet staršího dítěte na webu (pozvánka od rodiče).
alter table act_child add column if not exists account_email text;
alter table act_child add column if not exists account_customer_id text;
alter table act_child add column if not exists account_invited_at timestamptz;
create unique index if not exists act_child_account_customer_idx on act_child(account_customer_id) where account_customer_id is not null and deleted_at is null;
create index if not exists act_child_account_email_idx on act_child(lower(account_email)) where account_email is not null;
