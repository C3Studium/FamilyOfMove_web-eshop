-- Seed FOM (spec §8): spolek, sezóna 2026/27, parkourový kroužek se skupinami, tábory 2027, pojišťovny 2026.
-- Pouští se ručně (ne v migraci), opakovatelně (pevná id, ON CONFLICT DO NOTHING / UPDATE nastavení).
-- Tréninky ze slotů vygeneruje backend (POST /admin/activities/jobs/generate-sessions nebo job).

insert into act_settings (id, org_name, org_ico, org_address, org_registry, org_email, org_web, bank_account, bank_name, vat_note,
                          signer_role, coach_qualification, checklist_template)
values ('fom', 'Family of move, z.s.', '06262112', 'Otavská 1072, 397 01 Písek',
        'L 7340 vedená u Krajského soudu v Českých Budějovicích', 'info@familyofmove.cz', 'familyofmove.cz',
        '2501267570/2010', 'Fio banka', 'Spolek není plátcem DPH.', 'předseda spolku',
        'Trenéři spolku Family of move vedou tréninky parkouru dětí a mládeže.',
        '[{"id":"space","label":"Kontrola prostoru a překážek"},{"id":"mats","label":"Dopadové plochy a žíněnky"},
          {"id":"firstaid","label":"Lékárnička na místě"},{"id":"warmup","label":"Rozcvička"},
          {"id":"attendance","label":"Docházka zapsaná"},{"id":"cleanup","label":"Úklid a zamčení"}]')
on conflict (id) do update set
  org_name = excluded.org_name, org_ico = excluded.org_ico, org_address = excluded.org_address, org_registry = excluded.org_registry,
  org_email = excluded.org_email, org_web = excluded.org_web, bank_account = excluded.bank_account, bank_name = excluded.bank_name,
  vat_note = excluded.vat_note, checklist_template = excluded.checklist_template, updated_at = now();

update act_season set current = false where current and id <> 'aseas_2026_27';
insert into act_season (id, code, title, starts_on, ends_on, h1_starts_on, h1_ends_on, h2_starts_on, h2_ends_on, lessons_start_on, registration_open, current)
values ('aseas_2026_27', '2026/27', 'Sezóna 2026/27', '2026-09-01', '2027-06-30', '2026-09-01', '2027-01-31', '2027-02-01', '2027-06-30', '2026-09-23', true, true)
on conflict (id) do nothing;

insert into act_closure (id, season_id, from_on, to_on, label) values
  ('aclo_podzim_2026', 'aseas_2026_27', '2026-10-29', '2026-10-30', 'Podzimní prázdniny'),
  ('aclo_vanoce_2026', 'aseas_2026_27', '2026-12-23', '2027-01-03', 'Vánoční pauza'),
  ('aclo_jarni_2027', 'aseas_2026_27', '2027-02-15', '2027-02-21', 'Jarní prázdniny')
on conflict (id) do nothing;

insert into act_club (id, title, key, description, prices, insurable)
values ('aclub_parkour_pisek', 'Parkourový kroužek Písek', 'krouzky',
        'Pravidelné tréninky parkouru pro děti v Písku.',
        '{"1":{"term":200000,"year":400000},"2":{"term":370000,"year":740000}}', true)
on conflict (id) do nothing;

insert into act_group (id, club_id, season_id, name, level, age_label, age_min, age_max, venue_name, venue_short, capacity, state, sort)
values
  ('agrp_zacatecnici', 'aclub_parkour_pisek', 'aseas_2026_27', 'Začátečníci', 'Začátečník', '6–10 let', 6, 10,
   'ZŠ Edvarda Beneše a MŠ Písek, Mírové nám. 1466, Písek', 'Písek · ZŠ E. Beneše', 12, 'open', 1),
  ('agrp_pokrocili', 'aclub_parkour_pisek', 'aseas_2026_27', 'Pokročilí', 'Pokročilý', '10–15 let', 10, 15,
   'ZŠ Edvarda Beneše a MŠ Písek, Mírové nám. 1466, Písek', 'Písek · ZŠ E. Beneše', 12, 'open', 2)
on conflict (id) do nothing;

insert into act_group_slot (id, group_id, weekday, starts_time, ends_time) values
  ('aslot_zac_st', 'agrp_zacatecnici', 3, '16:00', '17:00'),
  ('aslot_zac_ct', 'agrp_zacatecnici', 4, '16:00', '17:00'),
  ('aslot_pok_st', 'agrp_pokrocili', 3, '17:00', '18:00'),
  ('aslot_pok_ct', 'agrp_pokrocili', 4, '17:00', '18:00')
on conflict (id) do nothing;

insert into act_camp (id, title, short, kind, starts_on, ends_on, place, address, age_min, age_label, capacity, price_minor,
                      state, includes, cancellation_tiers, tshirt_sizes, required_docs, info_sections)
values
  ('acamp_stedronin_2027', 'Parkour camp Štědronín 2027', 'T1', 'residential', '2027-07-17', '2027-07-24', 'Štědronín',
   'Rekreační středisko Štědronín', 9, 'od 9 let', 34, 750000, 'prereg',
   'Ubytování, strava 5× denně, program a trenéři, tričko FOM.',
   '[{"days_before":14,"fee_percent":80},{"days_before":7,"fee_percent":60},{"days_before":3,"fee_percent":30}]',
   '{"122","134","146","158","XS","S","M"}',
   '[{"key":"posudek","title":"Posudek o zdravotní způsobilosti","note":"platný 2 roky"},
     {"key":"bezinfekcnost","title":"Prohlášení o bezinfekčnosti","note":"podepsat v den odjezdu"},
     {"key":"prukaz","title":"Kopie kartičky pojišťovny"}]',
   '[]'),
  ('acamp_primestsky_2027', 'Příměstský tábor Písek 2027', 'P1', 'day', '2027-07-05', '2027-07-09', 'Písek',
   'Písek', 8, 'od 8 let', 20, 450000, 'draft', 'Program 8:00–16:00, oběd a svačiny, trenéři.',
   '[]', '{}', '[]', '[]')
on conflict (id) do nothing;
update act_camp set daily_time = '8:00–16:00' where id = 'acamp_primestsky_2027' and daily_time is null;

insert into act_insurer (code, short, name, amount_minor, how, year, active) values
  ('111', 'VZP', 'Všeobecná zdravotní pojišťovna ČR', 200000, 'Příspěvek na pohybové aktivity dětí; žádost s naším potvrzením.', 2026, true),
  ('201', 'VoZP', 'Vojenská zdravotní pojišťovna ČR', 100000, 'Žádost na pobočce nebo online s naším potvrzením.', 2026, true),
  ('205', 'ČPZP', 'Česká průmyslová zdravotní pojišťovna', 70000, 'Kroužky; u pobytů vlastní formulář pojišťovny.', 2026, true),
  ('207', 'OZP', 'Oborová zdravotní pojišťovna', 100000, 'Proplácí 50 % z dokladu.', 2026, true),
  ('209', 'ZPŠ', 'Zaměstnanecká pojišťovna Škoda', 80000, 'Žádost s naším potvrzením.', 2026, true),
  ('211', 'ZPMV', 'Zdravotní pojišťovna ministerstva vnitra ČR', 150000, 'Žádost s naším potvrzením.', 2026, true),
  ('213', 'RBP', 'RBP, zdravotní pojišťovna', 100000, 'Žádost s naším potvrzením (částka neověřena).', 2026, true)
on conflict (code) do nothing;
