-- Testovací rodina pro místní zkoušky aktivit (NE na produkci). Opakovatelné.
-- Rodiče jsou v databázi e-shopu (customer), děti a přihlášky v databázi aktivit (lokálně tatáž).
insert into customer (id, email, first_name, last_name, phone, has_account, created_at, updated_at) values
  ('cus_demo_testova', 'jana.testova@rodic.test', 'Jana', 'Testová', '+420 600 000 001', true, now(), now()),
  ('cus_demo_zkusebni', 'petr.zkusebni@rodic.test', 'Petr', 'Zkušební', '+420 600 000 002', true, now(), now())
on conflict (id) do nothing;

insert into act_child (id, customer_id, first_name, last_name, birth_date, insurer_code, health_note, contacts, consent_photo, consent_alone) values
  ('achild_demo_ema', 'cus_demo_testova', 'Ema', 'Testová', '2017-03-14', '111', 'Alergie na pyl', '[{"name":"Babička Věra","rel":"babička","tel":"+420 600 000 011"}]', true, false),
  ('achild_demo_tomas', 'cus_demo_testova', 'Tomáš', 'Testový', '2013-06-02', '111', null, '[]', true, true),
  ('achild_demo_anna', 'cus_demo_zkusebni', 'Anna', 'Zkušební', '2016-11-20', '207', null, '[{"name":"Petr Zkušební","rel":"táta","tel":"+420 600 000 002"}]', false, false),
  ('achild_demo_jakub', 'cus_demo_zkusebni', 'Jakub', 'Zkušební', '2012-01-09', '201', 'Astma, inhalátor v batohu', '[]', true, true)
on conflict (id) do nothing;

insert into act_registration (id, no, kind, customer_id, child_id, group_id, slot_ids, plan, period, state) values
  ('areg_demo_ema', 'PK-2026-9001', 'club', 'cus_demo_testova', 'achild_demo_ema', 'agrp_zacatecnici', '{aslot_zac_st,aslot_zac_ct}', 'term', 'h1', 'submitted'),
  ('areg_demo_anna', 'PK-2026-9002', 'club', 'cus_demo_zkusebni', 'achild_demo_anna', 'agrp_zacatecnici', '{aslot_zac_st}', 'term', 'h1', 'submitted'),
  ('areg_demo_tomas', 'PK-2026-9003', 'club', 'cus_demo_testova', 'achild_demo_tomas', 'agrp_pokrocili', '{aslot_pok_st}', 'year', 'year', 'submitted'),
  ('areg_demo_jakub', 'PK-2026-9004', 'club', 'cus_demo_zkusebni', 'achild_demo_jakub', 'agrp_pokrocili', '{aslot_pok_st,aslot_pok_ct}', 'term', 'h1', 'submitted')
on conflict (id) do nothing;

insert into act_registration (id, no, kind, customer_id, child_id, camp_id, state, price_minor, application, insured_no) values
  ('areg_demo_tab_ema', 'PT-2027-9001', 'camp', 'cus_demo_testova', 'achild_demo_ema', 'acamp_stedronin_2027', 'prereg', 750000,
   '{"child":{"first":"Ema","last":"Testová","born":"2017-03-14","insurer":"111","swimmer":"yes","tshirt":"134"},"parents":[{"name":"Jana Testová","phone":"+420 600 000 001","email":"jana.testova@rodic.test"}],"health":{"allergies":"pyl","medication":"","restrictions":"","diet":"","note":""},"consents":{"terms":true,"health_processing":true,"photo":true,"share":true},"docs":{"posudek":true}}',
   '1703145678'),
  ('areg_demo_tab_jakub', 'PT-2027-9002', 'camp', 'cus_demo_zkusebni', 'achild_demo_jakub', 'acamp_stedronin_2027', 'prereg', 750000,
   '{"child":{"first":"Jakub","last":"Zkušební","born":"2012-01-09","insurer":"201","swimmer":"partly","tshirt":"S"},"parents":[{"name":"Petr Zkušební","phone":"+420 600 000 002","email":"petr.zkusebni@rodic.test"}],"health":{"allergies":"","medication":"inhalátor","restrictions":"","diet":"","note":"astma"},"consents":{"terms":true,"health_processing":true,"photo":true,"share":true},"docs":{}}',
   '1201095678')
on conflict (id) do nothing;

-- Trenéři táboru a skupin pro zkoušku trenéra (trener@lipa.test vede Začátečníky).
insert into act_camp_staff (camp_id, staff_id) select 'acamp_stedronin_2027', id from act_staff where email = 'trener@lipa.test' on conflict do nothing;

-- Minulé tréninky bez docházky (vznikly před opravou generátoru) pryč.
delete from act_session se where se.on_date < current_date and se.state <> 'held' and se.closed_at is null
  and not exists (select 1 from act_attendance a where a.session_id = se.id);
