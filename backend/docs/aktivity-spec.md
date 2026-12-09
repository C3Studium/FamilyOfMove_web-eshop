# Aktivity: návrh modulu (kroužky, tábory, workshopy)

Návrh ke schválení. Popisuje modul **aktivit** v `backend-rs` pro Family of move, z.s. (FOM):
kroužky, tábory, workshopy a akce. Je to jen návrh, kód tu není. Stav k 5. 12. 2026.

Modul nemá protějšek v Meduse. Vlastní tabulky `act_*` ve stejné databázi, zákazníky (rodiče)
bere z Medusy (`customer`), peníze vybírá přes **vlastního obchodníka ComGate** a doklady vystavuje
sám. Je obecný: stejný modul má jednou nahradit i kurzy šablony (Keramická zahrada).

---

## 0. Rozhodnutí v kostce

| # | Rozhodnutí | Proč |
|---|---|---|
| R1 | Aktivity **nejsou výrobky Medusy** (dnes na WordPressu jsou to produkty WooCommerce). Mají vlastní model: program → nabídka (skupina, turnus, termín) → výskyty (tréninky). | Kroužek není zboží: má rozvrh, docházku, náhrady, předpisy po pololetích, „zaplaceno do“. V košíku e-shopu by se z toho stal Frankenstein. |
| R2 | Rodina = **domácnost** (`act_household`) navázaná 1:1 na `customer.id` z Medusy. Děti = **účastníci** (`act_participant`). Údaje rodiče (jméno, e-mail, telefon, IČO) se **nekopírují**, čtou se z `customer`. | Zadání: nezdvojovat. Domácnost smí vzniknout i **bez** zákazníka (import stávajících členů); připojí se po přihlášení se stejným ověřeným e-mailem. |
| R3 | Peníze ve **haléřích** (`amount_minor bigint` + `currency`). Storefront dostane navíc `amount` v korunách, protože jeho typy (`Charge.amount`) jsou v Kč. | Zadání + ComGate počítá v haléřích. |
| R4 | **Platební profil** (`act_payment_profile`) = brána + účet + doklady. FOM má profil `activities` (vlastní obchodník ComGate, účet Fio 2501267570/2010). E-shop jednou dostane profil `eshop` nad stejným rozhraním. | Oddělený obchodník je přání majitele. Další poskytovatelé = další implementace stejného traitu. |
| R5 | **Variabilní symbol vydává backend** a je jedinečný (`act_charge.vs`). Storefront ho dnes odvozuje z čísla předpisu a dochází ke kolizím (viz §17). | Párování převodů musí být jednoznačné. |
| R6 | Zápis do sdílené databáze jen pro modul aktivit: **vlastní role Postgresu** s právy jen na `act_*` a vlastní pool. Zbytek `backend-rs` zůstává jen pro čtení. Migrace `act_*` se pouští i nad sdílenou DB (dnešní `migrate.rs` je nad sdílenou DB přeskakuje, to se změní). | Dnešní pojistka (`ENGINE_WRITE` jen lokálně) je správná pro díly, které Medusa vlastní. Tabulky aktivit Medusa nevlastní, takže je nemá kdo jiný zapisovat. |
| R7 | Docházku zapisují trenéři **na telefonu ve Studiu** (ValeCMS). Dnešní verze 2.1.0-alpha.0 to zvládne bez změn knihovny jako samostatná stránka `/studio/dochazka` za přihlášením Studia. Plné začlenění do menu Studia potřebuje doplnit ValeCMS (§12). | Studio už trenéři mají (spolek má 4 členy a všichni jsou trenéři). |
| R8 | Pro pojišťovny **klub skoro nikde nevyplňuje formulář pojišťovny**. Rodič žádá online sám a přikládá doklad o úhradě. Jádrem je proto **dobrý doklad / potvrzení o úhradě** s poli, která chtějí všechny pojišťovny. Pro VZP vzniká rozvržení podle jejího vzoru. Nahrání cizího formuláře zůstává jen pro výjimky (typicky tábory). | Rešerše 2026 (§11). Storefront dnes u ČPZP, ZPŠ a RBP předpokládá „vlastní formulář pojišťovny“, a to nesedí. |
| R9 | Obsah (texty, fotky, popisy aktivit) zůstává ve **Studiu**. Provozní data (skupiny, časy, kapacity, ceny, volná místa) jsou v **backendu**. Storefront obojí skládá. | Dnes je obojí natvrdo v `FomChrome/activities.ts`. |
| R10 | Jeden **obecný modul** pro FOM i pro kurzy šablony. Druh nabídky (`club`, `camp`, `workshop`, `event`, `course`, `open`) se liší jen strategií ceny, storna a plateb. Kurzy šablony se převedou až později (§13). | Kurzy z Medusy (`course_*`) mají stejné jádro: termíny, kapacita, čekací listina, platba, připomínky, prezenční listina. |

---

## 1. Z čeho návrh vychází

### 1.1 FOM dnes (familyofmove.cz, export WordPressu `import/familyofmove`, 4. 12. 2026)

- **Spolek** Family of move, z.s., Otavská 1072, 397 01 Písek, IČ 06262112, spisová značka L 7340
  u Krajského soudu v Českých Budějovicích, **neplátce DPH**, účet Fio 2501267570/2010.
  Má 4 členy a všichni jsou lektoři (trenérské licence III. třídy od Sokola, kurz zdravotníka,
  kurz vedoucích dětského kolektivu).
- **Kroužek** se koná v ZŠ Edvarda Beneše a MŠ Písek, Mírové nám. 1466. Ve **středu a čtvrtek**
  je od 16:00 do 17:00 skupina pro začátečníky a od 17:00 do 18:00 pro pokročilé. Lekce začínají
  23. 9. 2026. Jednou týdně stojí kroužek 2000 Kč za pololetí nebo 4000 Kč za rok, dvakrát týdně
  3700 / 7400 Kč. První lekce je zdarma. Ve WooCommerce je to jeden variabilní produkt se 24
  variantami (čas × pololetí / rok / „druhé pololetí“). Papírová přihláška se nosí na první hodinu.
  Storno: „Peníze vracíme pouze ze závažných důvodů či zdravotních problémů.“
- **Tábory**: pobytový Štědronín (17.–24. 7. 2027, od 9 let, 7500 Kč) jako **předběžná registrace,
  „zatím neplaťte“**, a příměstský Písek (2026: 6.–10. 7., od 8 let, 4500 Kč, 8:00–16:00). Platí
  sleva pro členy kroužku a omezená kapacita. Storno je na webu doslova: „zrušení registrace
  2 týdny před začátkem tábora – 80 % poplatku, 1 týden – 60 % poplatku, 3 dny – 30 % poplatku“
  (výklad je nejasný, viz otázka O1).
- **Workshopy**: čtyřhodinový trénink pod hlavičkou FOM, nebo lektoři FOM na akci, kterou
  pořádá někdo jiný (školy, spolky, party). Cena se domlouvá.
- Platí se převodem (VS = číslo objednávky Woo). Merch je ve zvláštním e-shopu (Medusa).

### 1.2 Storefront FOM (`fom-web+eshop/storefront/src`)

Účet rodiče už má celé UI nad **ukázkovými daty**:
`modules/account/FomAccount/` (typy `types.ts`, data `demoData.ts`, stav `useArea.ts`,
rodičovský `Shell.tsx`) a stránky `/account`, `/account/deti`, `/account/treninky`,
`/account/platby`, `/account/pojistovny`, `/account/orders` (záložka „Tábory a akce“) a
`/account/nastaveni`. Veřejná nabídka je v `modules/layout/FomChrome/activities.ts` +
`ActivityDialog.tsx`. Přihláška tam vede na kontaktní formulář (`/podpora?aktivita=…&termin=…`).
Přehled všech míst, kde ukázka zastupuje backend, je v §7.2.

### 1.3 Kurzy šablony (Medusa, `ValeEcom-v2/backend/src/modules/course`)

Termín (`course_term`), rezervace (`course_reservation`) s cenou vždy ze serveru, kapacita
pod zámkem řádku (`SELECT … FOR UPDATE`), čekací listina, samostatná platební kolekce ComGate,
automatická refundace s pojistkou `refunded_at`, idempotentní e-maily s klíči
(`course-reminder:{id}`), joby (expirace, připomínky, konec termínu), prezenční listina v PDF.
Tyhle vzory se přebírají (§13).

### 1.4 `backend-rs`

- Běží vedle Medusy nad stejnou databází a co neumí, přepošle (`proxy.rs`). Spojení jsou
  `default_transaction_read_only = on`.
- Přihlášení zákazníka je hotové (`src/auth/*`, JWT i session zaměnitelné s Medusou,
  `authenticate(CUSTOMER)` → `AuthContext.actor_id()` = `customer.id`).
- E-maily jdou přes storefront (`src/email.rs`):
  `POST /api/internal/email/send` s `Bearer SERVICE_PAIR_SECRET`, tělo
  `{template, to, data, locale?, idempotency_key?, attachments?}`.
- Identifikátory jako Medusa (`src/ids.rs`, `<prefix>_<ULID>`).
- `migrate.rs` dnes nad sdílenou DB **nic nepouští** (vrací `SharedWithMedusa`). Pro `act_*` je
  potřeba druhá kniha migrací (§3.4).

---

## 2. Slovník a aktéři

| Česky | Anglicky (kód) | Význam |
|---|---|---|
| Spolek, pořadatel | `organization` | Kdo aktivity provozuje a vystavuje doklady (FOM). V šabloně třeba Keramická zahrada. |
| Program | `program` | Druh aktivity: „Parkourový kroužek Písek“, „Pobytový tábor“, „Workshop“. Nese obsahový klíč pro Studio. |
| Nabídka | `offering` | Konkrétní věc, do které se hlásí: skupina kroužku na sezónu, turnus tábora, termín workshopu, akce, kurz. |
| Sezóna, pololetí | `season`, `term` | Školní rok 2026/27; pololetí H1 (září–leden) a H2 (únor–červen). |
| Rozvrhový slot | `schedule_slot` | „Středa 16:00–17:00“ v rámci nabídky. |
| Výskyt, trénink | `occurrence` | Jeden konkrétní trénink v kalendáři (`2026-12-09 16:00`). |
| Volno | `closure` | Kdy se netrénuje (prázdniny, svátky, akce školy). |
| Domácnost, „klan“ | `household` | Rodina navázaná na účet rodiče (Medusa `customer`). |
| Účastník, dítě | `participant` | Kdo cvičí. Většinou dítě, u kurzů i dospělý. |
| Přihláška, zápis | `enrolment` | Účastník v nabídce (kroužek, tábor, workshop, akce). |
| Zkušební lekce | `trial` | První trénink zdarma. |
| Čekací listina, náhradník | `waitlist` | Plná nabídka. |
| Předregistrace | `preregistered` | Zápis na tábor bez platby („zatím neplaťte“). |
| Plán platby | `plan` | Pololetí / celý rok, frekvence 1× / 2× týdně. |
| Předpis (platba) | `charge` | Co je potřeba zaplatit: číslo, VS, částka, splatnost, období („kryje do“). |
| Zaplaceno do | `paid_till` | Konec období, které kryjí zaplacené předpisy dítěte. |
| Platba | `payment` | Jedna transakce (karta / ComGate, převod, hotovost). |
| Doklad | `document` | Potvrzení o přijetí platby, faktura (škole), dobropis, potvrzení pro pojišťovnu. |
| Omluvenka | `excuse` | Rodič omluví trénink. Včas omluvený trénink dá náhradu. |
| Náhrada, kredit | `makeup_credit` | Právo přijít na jiný trénink. |
| Náhradní trénink | `makeup_booking` | Zápis kreditu na konkrétní výskyt. |
| Docházka | `attendance` | Byl / chyběl / omluven (zapisuje trenér). |
| Žádost pro pojišťovnu | `insurance_claim` | Vystavení potvrzení o úhradě pro zdravotní pojišťovnu. |
| Pojišťovna, program pojišťovny | `insurer`, `insurer_program` | Kód 111…213 a roční pravidla příspěvku. |
| Objednatel | `client_org` | Škola nebo organizace, která si objednává workshop a dostává fakturu. |
| Trenér, lektor | `staff` (role `coach`) | Uživatel Studia, vede skupiny. |

**Aktéři a co smí**

| Aktér | Kde | Co smí |
|---|---|---|
| Rodič | storefront, účet | Své děti, souhlasy, přihlášky, omluvy, náhrady, platby, doklady, žádosti pro pojišťovny, export a smazání svých dat. |
| Dítě (účastník) | — | Nepřihlašuje se. Data o něm spravuje rodič. |
| Trenér | Studio, telefon | Docházka a soupisky **svých** skupin, kontakty v nouzi, zdravotní poznámky svých dětí (čtení se zapisuje do auditu), zrušení tréninku, zpráva rodičům skupiny. |
| Správce (majitel / pokladník) | Studio | Všechno: nabídky, zařazování, ceny, předpisy, ruční platby, vratky, doklady, pojišťovny, exporty, trenéři. |
| Škola / objednatel | e-mail, platební odkaz | Poptávka, nabídka, potvrzení termínu, faktura. Bez účtu. |
| Systém | joby, webhooky | Připomínky, upomínky, párování převodů, doklady, uzávěrky. |

---

## 3. Architektura a hranice

### 3.1 Kde to běží

```
storefront (Next) ──/api/obchod──► backend-rs :9300 ──(neumím)──► Medusa
   │  /store/activities/*  (rodič: JWT / session Medusy)       │
   │  /api/aktivity-studio/* ──► /admin/activities/* (trenér, správce; podepsaný token ze Studia)
   │  /api/internal/email/send ◄── backend-rs (e-maily aktivit)
   ▼
 Studio (ValeCMS) ── /studio/dochazka (telefon), /studio/shop/... (správa)
ComGate (obchodník AKTIVITY) ──notifikace──► backend-rs /hooks/activities/comgate/{profile}
Fio API ◄── job párování převodů
```

Rust modul `src/activities/` se dělí na `model` (čisté typy a výpočty), `db` (dotazy), `store`
(routy rodiče), `admin` (routy Studia), `hooks`, `jobs`, `providers` (brány, banka, doklady,
PDF, úložiště) a `email`.

### 3.2 Přihlášení a oprávnění

- **Rodič**: `/store/activities/*` jde přes publishable key (`keys::require_publishable_key`)
  a `auth::context::authenticate(CUSTOMER)`. Domácnost se hledá podle
  `act_household.customer_id = actor_id`. Veřejné routy (nabídka, pojišťovny, zkušební lekce,
  poptávka workshopu) chtějí jen publishable key.
- **Trenér / správce**: Studio neumí podepsat nic, čemu by Rust věřil, a storefront ano.
  Storefrontová routa `/api/aktivity-studio/[...path]` ověří session Studia přes
  `getSessionUser` (veřejný export ValeCMS, FOM ho už používá v `/api/studio/ukazka`) a pošle
  požadavek dál s hlavičkami:
  - `authorization: Bearer <SERVICE_PAIR_SECRET>`: volá storefront,
  - `x-activities-staff: <token>`: kdo je přihlášený ve Studiu. Token má formát
    `base64url(payload).base64url(hmacSha256)` stejně jako `admin-bridge-token`, tajemství je
    `ACTIVITIES_STAFF_SECRET`. Obsahuje `{sub: studio_user_id, email, name, role, aud:
    "activities", exp ≤ 300 s}`.
  Backend najde `act_staff` podle `studio_user_id`, záložně podle e-mailu. Neznámý uživatel
  Studia dostane 403. Role `coach` vidí jen nabídky z `act_offering_staff`.
- **Webhooky**: ComGate se neověřuje tělem, ale dotazem zpět (protokol v2.0, stejně jako
  e-shop, viz §10.2). Fio se jen stahuje.

### 3.3 Zápis do sdílené databáze

- Nová proměnná `ACTIVITIES_DATABASE_URL` s rolí `rs_activities`:
  - `GRANT SELECT, INSERT, UPDATE, DELETE` na `act_*` a jejich sekvence,
  - `GRANT SELECT` na `customer`, `customer_address`, `auth_identity`, `provider_identity`
    (jméno, e-mail, IČO z `metadata.ico`, ověřený e-mail).
  - Na nic dalšího práva nemá, takže ani chyba v kódu nepřepíše data Medusy.
- Bez proměnné modul běží jen pro čtení a zápisové routy vrací 503 („aktivity jsou jen pro
  čtení“). To je režim pro srovnávací testy.
- Lokálně stačí `ENGINE_WRITE=1` (jeden pool).

### 3.4 Migrace

- Dnešní `MIGRATIONS` se rozdělí na `BASELINE` (snímek Medusy, jen do prázdné DB) a
  `OWNED`, což jsou migrace modulů Rustu: `act_0001_core`, `act_0002_money`… Ty se pouští **i
  nad sdílenou DB** do knihy `rs_migrations` (Medusa ji nezná a nevadí jí).
- `cargo run -- migrate --owned` potřebuje `ACTIVITIES_DATABASE_URL`, nebo lokálně
  `ENGINE_WRITE=1`. `check` dál hlásí `act_*` jako „navíc vlastních“, není to chyba.
- Každá migrace je jedna transakce, jen dopředu. Odstranění sloupce až o vydání později.

### 3.5 Společné konvence

- **Id**: `<prefix>_<ULID>` (`src/ids.rs`). Prefixy: `aorg`, `apro` (program), `aoff`
  (nabídka), `aslt`, `aocc`, `ahh` (domácnost), `apar` (účastník), `aenr`, `atri`,
  `acrd` (kredit), `amkb`, `aexc`, `achg`, `apay`, `aref`, `adoc`, `aclm`, `astf`, `acli`
  (objednatel). Lidská čísla (`P-2027-018`, `D-2026-0001`, `R-2026-031`) vydává
  `act_sequence` pod zámkem řádku.
- **Čas**: data `date`, hodiny `time`, okamžiky `timestamptz`. Rozvrh se počítá v
  `Europe/Prague` (crate `chrono-tz`, čistý Rust). Den v týdnu se v DB ukládá jako **ISO
  1 = pondělí … 7 = neděle**. Serializace ho převádí na tvar storefrontu (účet má
  `0 = neděle`, veřejná nabídka `0 = pondělí`, viz §17).
- **Měkké mazání**: `deleted_at` u kmenových tabulek (programy, nabídky, účastníci, domácnosti,
  trenéři). Jedinečné indexy jsou `WHERE deleted_at IS NULL`. **Peníze a doklady se nikdy
  nemažou**, jen stornují (`void`).
- **Audit**: každý zápis jde do `act_audit` (§4.12), každý e-mail přes `act_notification`
  s klíčem idempotence.
- **Idempotence**: zápisové routy berou hlavičku `idempotency-key`. Platby, refundace a
  doklady mají jedinečné klíče v DB.

---

## 4. Datový model

Zápis: `sloupec typ [omezení]`. Všude navíc platí `created_at timestamptz not null default now()`
a `updated_at timestamptz not null default now()`. Kde je uvedeno, přibývá `deleted_at
timestamptz`.

### 4.1 Pořadatel, sezóny, místa

**act_organization** (deleted_at)
`id text pk` · `code text unique` (`fom`) · `name text` · `legal_form text` (`z.s.`) ·
`ico text` · `dic text null` · `vat_payer bool not null default false` · `registry_note text`
(„L 7340 vedená u KS v Českých Budějovicích“) · `address_street, address_city, address_zip text` ·
`email, phone, web text` · `signer_name text`, `signer_role text` (statutární zástupce) ·
`signature_file_key text null`, `stamp_file_key text null` (obrázky v soukromém úložišti) ·
`coach_qualification text null` (věta do potvrzení pro pojišťovny) ·
`default_payment_profile_id text` · `timezone text default 'Europe/Prague'`.

**act_season**: `id` · `organization_id fk` · `code text` (`2026/27`) · `starts_on date` ·
`ends_on date` · `unique(organization_id, code)`.

**act_term**: `id` · `season_id fk` · `code text` (`H1`, `H2`) · `title text` („1. pololetí“) ·
`starts_on date` · `ends_on date` · `check(starts_on <= ends_on)`.

**act_venue** (deleted_at): `id` · `organization_id` · `name` („ZŠ Edvarda Beneše — tělocvična“) ·
`address text` · `map_url text null` · `note text null`.

**act_closure**: `id` · `organization_id` · `offering_id text null` (null = celý spolek) ·
`venue_id text null` · `from_on date` · `to_on date` · `label text` („Vánoční pauza“) ·
`check(from_on <= to_on)`.

### 4.2 Programy, nabídky, rozvrh

**act_program** (deleted_at)
`id` · `organization_id` · `kind text check in ('club','camp','workshop','event','course','open')` ·
`key text` (obsahový klíč pro Studio a storefront: `krouzky`, `tabory`, `akce`…) · `title text` ·
`insurable_type text null check in ('krouzek','kurz','clenstvi','tabor','permanentka','jine')` ·
`age_min smallint null`, `age_max smallint null` · `status text check in ('draft','active','archived')`.

**act_offering** (deleted_at)
`id` · `program_id fk` · `season_id fk null` · `term_id fk null` · `code text` (`ST16`, `T1-2027`) ·
`title text` („Středa 16:00 · začátečníci“) · `level text null` · `venue_id fk null` ·
`starts_on date` · `ends_on date` · `capacity int null` (null = bez omezení) ·
`trial_seats smallint default 2` (zkušební lekce na jeden výskyt) · `waitlist bool default true` ·
`age_min/age_max smallint null` · `registration_opens_at timestamptz null` ·
`members_open_at timestamptz null` (členové o týden dřív, FAQ) ·
`registration_closes_at timestamptz null` · `pricing_kind text check in
('plan_matrix','fixed','tiered_party','quote','free')` · `deposit_minor bigint null` ·
`deposit_due_days smallint null` · `balance_due_days_before smallint null` ·
`cancellation_policy_id fk null` · `prereg_mode text check in ('none','hold_seat','no_hold')` ·
`payment_methods text[]` (`card`, `transfer`, `cash`) · `payment_profile_id fk null` ·
`public bool default true` · `status text check in ('draft','published','closed','cancelled','finished')` ·
`note_public text null` (co s sebou) · `note_internal text null`.

**act_schedule_slot**: `id` · `offering_id fk` · `iso_weekday smallint check 1..7` ·
`starts_time time` · `ends_time time` · `venue_id fk null` · `valid_from date null` ·
`valid_to date null`. Skupina se dvěma tréninky týdně má dva sloty.

**act_occurrence**: `id` · `offering_id fk` · `slot_id fk null` (null = mimořádný) ·
`kind text check in ('regular','extra','makeup','open','camp_day','event')` ·
`on_date date` · `starts_at timestamptz` · `ends_at timestamptz` · `venue_id fk null` ·
`makeup_seats smallint default 0` (kolik náhradníků se vejde, výchozí = kapacita − zapsaní) ·
`status text check in ('scheduled','cancelled','held')` · `cancel_reason text null` ·
`attendance_closed_at timestamptz null` · `attendance_closed_by text null` ·
`unique(offering_id, slot_id, on_date)`. Výskyty se generují jobem (§8) a volna je ruší.

**act_staff** (deleted_at): `id` · `organization_id` · `studio_user_id text null unique` ·
`email text` · `name text` · `phone text null` · `role text check in ('coach','admin','accountant')` ·
`active bool`.
**act_offering_staff**: `offering_id fk` · `staff_id fk` · `role text check in ('lead','assistant')` ·
`pk(offering_id, staff_id)`.

### 4.3 Ceny, slevy, storno

**act_price**: `id` · `offering_id fk null` · `program_id fk null` (jedno z nich) ·
`plan text check in ('term','year','once','per_visit')` · `frequency smallint null` (1 / 2 za týden) ·
`party_tier text null` (`single`, `pair`, `group`, `child` u kurzů) · `group_min smallint null` ·
`amount_minor bigint not null check (>= 0)` · `currency char(3) default 'CZK'` ·
`valid_from date null`, `valid_to date null`.
FOM: kroužek 1× pololetí 200 000, 1× rok 400 000, 2× pololetí 370 000, 2× rok 740 000.

**act_discount_rule**: `id` · `scope_offering_id / scope_program_id null` ·
`kind text check in ('member','sibling','early','manual_code')` · `amount_minor bigint null` ·
`percent numeric(5,2) null` · `valid_from/valid_to` · `conditions jsonb` (např. `{"member_of_program":"krouzky","season":"2026/27"}`) ·
`stackable bool default false`.

**act_cancellation_policy**: `id` · `title` · `refund_mode text check in ('percent_fee','none_except_serious')`.
**act_cancellation_tier**: `policy_id fk` · `min_days_before smallint` · `fee_percent numeric(5,2)` ·
`pk(policy_id, min_days_before)`. Poplatek se bere z prvního řádku, pro který platí
`days_before >= min_days_before`, řazeno sestupně.

### 4.4 Domácnost, děti, souhlasy

**act_household** (deleted_at)
`id` · `organization_id` · `customer_id text null unique` (Medusa `customer.id`, bez FK, protože
tabulku vlastní Medusa; nočně ji kontroluje job integrity) · `invite_email citext null`
(import před založením účtu) · `name text null` („Klan Novákových“) · `notify jsonb not null`
(`{remind, sms, pay, camps, news}` jako `Notifications` ve storefrontu) ·
`billing_mode text check in ('person','company') default 'person'` (firma = IČO z
`customer.metadata.ico`) · `anonymized_at timestamptz null`.

**act_guardian** (druhý rodič, později): `household_id` · `customer_id` · `role text` ·
`can_pay bool`. Ve verzi 1 se nepoužívá.

**act_participant** (deleted_at)
`id` · `household_id fk` · `first_name text` · `last_name text` · `birth_date date` ·
`color text` · `text_color text` · `insurer_code text null fk act_insurer` ·
`health_note_enc bytea null` (šifrováno, §5) · `health_note_set bool generated` (jen příznak
pro soupisku) · `health_updated_at timestamptz null` · `contacts jsonb not null default '[]'`
(`[{name, rel, tel}]`, kontakty v nouzi) · `anonymized_at timestamptz null`.
**Číslo pojištěnce ani rodné číslo se neukládá.** Žádný z dokladů ho nepotřebuje, viz §11.

**act_consent** (jen přidávání)
`id` · `participant_id fk null` · `household_id fk` ·
`kind text check in ('photo','leave_alone','insurance_share','health_processing','terms_activities','camp_terms')` ·
`granted bool` · `text_version text` (verze znění ze Studia, právní dokumenty) ·
`decided_at timestamptz` · `decided_by text` (customer id / staff id) · `ip inet null` ·
`user_agent text null`. Platný je poslední řádek pro (participant, kind). Storefront zná
`photo`, `alone` → `leave_alone` a `share` → `insurance_share`.

**act_requirement**: `id` · `offering_id / program_id` ·
`kind text check in ('health_fitness','infection_free','insurance_card_copy','other')` ·
`title text` · `due_days_before smallint` · `valid_months smallint null` (posudek 24).
**act_participant_document**: `id` · `participant_id` · `requirement_id` ·
`file_key text` (soukromé úložiště) · `mime text` · `uploaded_at` · `valid_until date null` ·
`verified_by text null` · `verified_at null` · `purge_after date not null`.

### 4.5 Přihlášky, zkušební lekce, čekací listina

**act_enrolment** (deleted_at)
`id` · `offering_id fk` · `participant_id fk null` (u kurzu šablony smí být null s `seats > 1`) ·
`household_id fk` · `kind text check in ('regular','camp','workshop','event','course')` ·
`state text` (§6) · `seats smallint default 1` · `plan text null` (`term`, `year`) ·
`frequency smallint null` · `slot_ids text[]` (které sloty dítě chodí) ·
`starts_on date null` · `ends_on date null` · `renew bool default true` ·
`wanted_text text null` („Kam chce chodit“ z formuláře) · `source text check in ('web','import','staff')` ·
`trial_id fk null` · `waitlist_position int null` · `offer_expires_at timestamptz null` ·
`withdraw_requested_at null` · `withdraw_reason text null` · `cancel_reason text null` ·
`terms_version text null` · `price_snapshot jsonb` (cena a slevy v okamžiku zápisu) ·
`unique(offering_id, participant_id) where deleted_at is null and state not in ('cancelled','withdrawn')`.

**act_trial**: `id` · `occurrence_id fk` · `participant_id fk null` · `household_id fk null` ·
`guest jsonb null` (`{child_first, child_age, parent_name, email, phone}` u hosta) ·
`state text check in ('requested','booked','attended','no_show','cancelled','converted','declined')` ·
`created_at`.

### 4.6 Omluvy, náhrady, docházka

**act_excuse**: `id` · `occurrence_id fk` · `participant_id fk` · `created_by text` ·
`created_at` · `cancelled_at null` · `on_time bool` (≥ `EXCUSE_CUTOFF` = 2 h před začátkem) ·
`credit_id fk null` · `unique(occurrence_id, participant_id) where cancelled_at is null`.

**act_makeup_credit**: `id` · `participant_id` · `offering_id` (odkud) · `source text check in
('excuse','cancelled_by_org','manual')` · `source_id text` · `earned_at` · `expires_on date`
(konec pololetí, FAQ) · `state text check in ('available','reserved','used','expired','revoked')`.

**act_makeup_booking**: `id` · `occurrence_id fk` · `participant_id fk` · `credit_id fk unique` ·
`state text check in ('booked','cancelled','attended','no_show')`.

**act_attendance**: `occurrence_id fk` · `participant_id fk` · `role text check in
('regular','makeup','trial','event')` · `status text check in ('present','absent','excused','excused_late')` ·
`recorded_by text` (staff id / `system`) · `client_mark_id uuid null` · `client_recorded_at
timestamptz null` · `server_recorded_at timestamptz` · `pk(occurrence_id, participant_id)`.
Historie změn jde do `act_audit`.

### 4.7 Peníze

**act_payment_profile**: `id` · `organization_id` · `code text unique` (`activities`, `eshop`) ·
`gateway text check in ('comgate','none')` · `credentials_env_prefix text` (`COMGATE_ACTIVITIES`) ·
`test_mode bool` · `allowed_methods text` (předává se ComGate, viz §10.2) ·
`bank_account text` · `iban text` · `bank_feed text null check in ('fio')` ·
`bank_feed_env text null` (`FIO_ACTIVITIES_TOKEN`) · `document_issuer_id fk` ·
`vs_scheme text default 'kind_yy_seq5'`.

**act_charge** (předpis, nikdy se nemaže)
`id` · `no text unique` (`P-2027-018`) · `vs text unique check (vs ~ '^[0-9]{1,10}$')` ·
`organization_id` · `payment_profile_id` · `household_id fk null` · `client_org_id fk null`
(škola) · `participant_id fk null` (null = za domácnost, např. členský příspěvek) ·
`enrolment_id fk null` · `kind text check in ('club_fee','membership','camp_deposit','camp_balance','camp_full','workshop','event','cancellation_fee','manual')` ·
`title text`, `subtitle text` · `amount_minor bigint check (> 0)` · `currency char(3)` ·
`discount_minor bigint default 0` · `due_on date` · `covers_from date null` ·
`covers_to date null` (storefront `extends`) · `insurable bool` · `state text check in
('open','partially_paid','paid','void','refunded','partially_refunded')` ·
`paid_minor bigint default 0` · `paid_at timestamptz null` · `dunning_level smallint default 0` ·
`void_reason text null` · `issued_by text`.
„Po splatnosti“ se neukládá, počítá se jako `state in (open, partially_paid) and due_on < today`.

**act_payment**: `id` (zároveň `refId` pro ComGate) · `payment_profile_id` · `household_id null` ·
`client_org_id null` · `method text check in ('card','wallet','bank_transfer','cash','other')` ·
`provider text check in ('comgate','fio','manual')` · `provider_ref text null` (transId,
id pohybu Fio) · `amount_minor` · `currency` · `state text check in ('created','pending','paid','cancelled','expired','failed')` ·
`redirect_url text null` · `paid_at null` · `raw jsonb` · `idempotency_key text unique null` ·
`unique(provider, provider_ref)`.

**act_payment_allocation**: `payment_id` · `charge_id` · `amount_minor` · `pk(payment_id, charge_id)`.
Jedna platba smí zaplatit víc předpisů („Zaplatit vše“). Převod se může rozpadnout.

**act_refund**: `id` · `payment_id fk` · `charge_id fk null` · `amount_minor` · `reason text` ·
`state text check in ('requested','processing','done','failed','manual')` ·
`provider_ref text null` · `idempotency_key text unique` · `requested_by text` ·
`bank_account_for_refund text null` (u převodu).

**act_bank_tx**: `id` · `payment_profile_id` · `bank_tx_id text` · `booked_on date` ·
`amount_minor` · `vs text null` · `ss text null` · `ks text null` · `counter_account text null` ·
`counter_name text null` · `message text null` · `state text check in ('matched','unmatched','ignored','partial','overpaid')` ·
`payment_id fk null` · `unique(payment_profile_id, bank_tx_id)`.

### 4.8 Doklady

**act_document_issuer**: `id` · `organization_id` · `kind text check in ('builtin','idoklad','fakturoid')` ·
`credentials_env_prefix text null` · `series jsonb` (řady: `{"receipt":"D","invoice":"F","credit":"V","insurance":"R"}`).

**act_document**: `id` · `organization_id` · `issuer_id` · `kind text check in
('receipt','invoice','credit_note','refund_receipt','insurance_confirmation','statement','attendance_sheet')` ·
`number text` · `unique(organization_id, kind, number)` · `charge_id / payment_id / claim_id / client_org_id null` ·
`household_id null` · `participant_id null` · `facts jsonb` (zmrazená data, ze kterých PDF
vzniklo: jména, částky, IČO, období) · `file_key text` · `sha256 text` ·
`provider_ref text null` (id v iDokladu) · `issued_at` · `voided_at null` · `void_reason null`.
Doklad se **znovu nevykresluje z živých dat**. PDF vzniká z `facts`, takže pozdější změna
jména nebo IČO doklad nezmění.

### 4.9 Zdravotní pojišťovny

**act_insurer**: `code text pk` (`111`…`213`) · `short` · `name` · `active bool`.
**act_insurer_program** (rok po roce, spravuje se ve Studiu):
`id` · `insurer_code fk` · `year smallint` · `title text` · `max_amount_minor bigint null` ·
`share_percent numeric null` (OZP 50 %) · `age_min/age_max smallint null` ·
`activity_types text[]` (`krouzek`, `tabor`…) · `doc_window_days smallint null` ·
`issued_from date null` · `apply_until date null` · `channels text` (věta pro rodiče) ·
`template text check in ('generic','vzp','upload')` · `requires_org_form bool` ·
`source_url text` · `verified_at date` · `uncertain bool`.

**act_insurance_claim**: `id` · `no text unique` (`R-2026-031`) · `participant_id fk` ·
`insurer_code fk` · `program_id fk null` · `year smallint` ·
`mode text check in ('confirmation','org_form')` · `uploaded_form_key text null` ·
`state text check in ('issued','awaiting_club','in_review','rejected','cancelled')` ·
`document_id fk null` · `requested_at` · `issued_at null` · `nudged_at null` ·
`reject_reason text null`.
**act_insurance_claim_charge**: `claim_id` · `charge_id` · `pk`.

### 4.10 Workshopy pro školy

**act_client_org** (deleted_at): `id` · `name` · `ico text null` · `dic text null` · `address` ·
`contact_name` · `email` · `phone`.
**act_engagement**: `id` · `client_org_id` · `program_id` · `offering_id fk null` (vznikne po
potvrzení) · `requested_dates text` · `participants_estimate smallint` · `place text` ·
`quote_minor bigint null` · `quote_note text` · `state text check in
('inquiry','quoted','confirmed','delivered','invoiced','paid','cancelled')` · `pay_token_hash text null`.

### 4.11 Pošta a úlohy

**act_notification**: `key text pk` (idempotence: `act-remind:{household}:{date}`) ·
`template text` · `to_email text` · `household_id null` · `status text check in ('sent','dry_run','skipped','failed')` ·
`provider_id text null` · `sent_at` · `error text null`.
**act_job_run**: `job text` · `started_at` · `finished_at` · `ok bool` · `stats jsonb`.
Souběh hlídá `pg_try_advisory_lock(hashtext(job))`.
**act_sequence**: `organization_id` · `series text` · `year smallint` · `last int` · `pk(...)`.

### 4.12 Audit

**act_audit** (jen přidávání, `id bigserial`): `at` · `actor_kind text check in
('customer','staff','system','webhook')` · `actor_id text` · `actor_label text` ·
`action text` (`enrolment.place`, `charge.void`, `health.read`, `attendance.mark`…) ·
`entity text` · `entity_id text` · `household_id text null` · `diff jsonb` · `ip inet null` ·
`request_id text`.

---

## 5. Osobní údaje a GDPR

| Údaj | Kategorie | Kdo vidí | Uložení | Doba |
|---|---|---|---|---|
| Jméno a datum narození dítěte | běžný (dítě = zvýšená ochrana) | rodič, trenér skupiny, správce | prostý text | po dobu členství + 3 roky (historie docházky, doklady), pak anonymizace |
| Zdravotní poznámka (alergie, astma) | **zvláštní kategorie (čl. 9 GDPR)** | rodič, trenéři dítěte, správce. Každé zobrazení se zapisuje do auditu (`health.read`) | šifrováno v aplikaci (AES-256-GCM, crate `aes-gcm`, čistý Rust, klíč `ACTIVITIES_DATA_KEY`), do soupisky jde jen příznak | do konce sezóny, kdy dítě přestane chodit, + 1 měsíc |
| Posudek o zdravotní způsobilosti, prohlášení o bezinfekčnosti | zvláštní kategorie | správce, hlavní vedoucí tábora | soukromé úložiště, krátké podepsané odkazy | podle zákona 258/2000 Sb. pro zotavovací akce; navrhuji smazat 6 měsíců po táboře (**ověřit s právníkem**) |
| Pojišťovna (kód) | běžný | rodič, správce | prostý text | jako dítě |
| Číslo pojištěnce, RČ | — | — | **neukládá se** | — |
| Kontakty v nouzi | běžný | trenér skupiny, správce | prostý text | jako dítě |
| Souhlasy | důkaz | správce | jen přidávání | 3 roky po odvolání nebo ukončení |
| Doklady, předpisy, platby | účetní | rodič, správce, pokladník | navždy (storno, ne mazání) | podle účetních předpisů (**5 nebo 10 let, ověřit s účetní**) |
| Nahraný formulář pojišťovny | běžný + datum narození | rodič, správce | soukromé úložiště | 90 dní po vystavení |

- **Právní základ**: smlouva (přihláška) pro jméno, rozvrh a platby. Zdravotní poznámka je
  **výslovný souhlas** (`health_processing`) zapsaný při vyplnění. Bez souhlasu pole nejde
  uložit. Fotky se řídí souhlasem `photo` a trenér ho vidí na soupisce.
- **Výmaz účtu**: storefront dnes volá `deleteAccount` (Medusa). Nově nejdřív
  `DELETE /store/activities/household`. Domácnost a děti se anonymizují (jméno → „Smazaný
  účastník #…“, datum narození → rok, zdraví a kontakty smazat, dokumenty smazat), doklady a
  předpisy zůstanou se zmrazenými `facts`. Noční job zachytí domácnosti, jejichž `customer`
  zmizel nebo má `deleted_at`.
- **Export dat** (`Stáhnout moje data` v Nastavení): JSON a PDF s dětmi, souhlasy, přihláškami,
  docházkou, předpisy a doklady.
- **Offline v telefonu trenéra**: soupiska se ukládá do IndexedDB **bez zdravotních poznámek**
  (jen příznak). Poznámka se načítá online po klepnutí, záznam se maže po uzavření docházky.
- Do `localStorage` nejde nic osobního. Dnes tam storefront ukládá i děti skutečných účtů,
  viz §17.

---

## 6. Toky a stavové automaty

### 6.1 Kroužek: zkušební lekce → přihláška → zařazení → platby → zaplaceno do

```
TRIAL:  requested ─► booked ─► attended ─► converted (vznikla přihláška)
                          │         └────► declined
                          ├────► no_show
                          └────► cancelled
ENROLMENT (club):
 applied ─► placed ─► active ─► ended (konec sezóny / plánu)
    │         │         ├─► withdraw_requested ─► withdrawn
    │         │         └─► suspended (vážně po splatnosti, rozhodne správce) ─► active
    │         └─► cancelled (před začátkem)
    └─► waitlisted ─► offered ─► placed │ expired
```

1. **Zkušební lekce.** Okno aktivity → „Přijď si to zkusit“ → vybrat výskyt (nejbližší 4 týdny
   podle věku, `trial_seats` na výskyt). Host vyplní jméno a věk dítěte, jméno, e-mail a
   telefon rodiče. Přihlášený vybere dítě. Vznikne `act_trial(booked)` a e-mail
   `activity-trial-confirmed`. Trenér vidí dítě na soupisce s odznakem „zkouška“. Kdo přijde
   bez ohlášení, toho trenér zapíše na místě („+ zkouška“) a vznikne `trial(attended)` jen se
   jménem.
2. **Po lekci** trenér označí docházku. Den nato odejde `activity-trial-followup` s odkazem
   „Pokračovat — vyplnit přihlášku“. Odkaz otevře registraci nebo přihlášení a v účtu
   předvyplněné dítě.
3. **Přihláška** (účet → Děti → Přidat dítě / „Přihlásit na kroužek“): dítě (jméno, datum
   narození, pojišťovna, zdraví se souhlasem, kontakty v nouzi), souhlasy (foto, odchod sám,
   pojišťovna), skupina nebo „Zatím nevím, poraďte“, plán (pololetí / rok) a frekvence (1× / 2×
   týdně). Souhlas s **Podmínkami aktivit** (právní dokument ve Studiu, verze se uloží).
   Nahrazuje papírovou přihlášku. Vznikne `enrolment(applied)`, `act_consent`,
   `activity-application-received` a upozornění správci.
4. **Zařazení** (správce nebo hlavní trenér ve Studiu, „Přihlášky“): vybere nabídku a sloty a
   **zkontroluje kapacitu pod zámkem řádku nabídky**. Plná skupina = `waitlisted` s pořadím.
   Pak `placed` + předpisy (§6.2) + e-mail `activity-placed` (skupina, rozvrh, trenér, kontakt,
   předpisy, QR platba).
5. **Aktivní**: první předpis zaplacen, nebo správce označí „platí později“. Do té doby je dítě
   na soupisce s odznakem „nezaplaceno“. Trenér ho pustí, rozhodnutí je lidské.
6. **Odhlášení** (účet → dítě → „Odhlásit z kroužku“): `withdraw_requested` s důvodem →
   správce rozhodne o vratce (FOM: „jen ze závažných důvodů“, otázka O2) → `withdrawn`,
   `ends_on`. Případná refundace podle §6.7.

### 6.2 Plán plateb a „zaplaceno do“

- **Pololetí** = jeden předpis na pololetí, `covers_from/to` = hranice pololetí. **Rok** = jeden
  předpis na celou sezónu, `covers_to` = 30. 6.
- **Splatnost**: při zařazení za 14 dní (nastavení). Pro další pololetí vystaví předpis job
  **30 dní před začátkem pololetí** (u `renew = true`) se splatností k prvnímu dni pololetí + 14
  dní. FOM má tedy na H2 2026/27 předpis kolem 1. 1. 2027 se splatností 15. 2. 2027.
- **Nástup v průběhu pololetí**: výchozí je plná cena. Poměrná sleva po měsících je volba
  nabídky (`act_discount_rule kind=manual`). O tom rozhodne majitel (O2).
- **Zaplaceno do** (`paid_till`) = nejvyšší `covers_to` z **zaplacených** předpisů aktivní
  přihlášky. Storefront ho čte u dítěte (`Kid.paidTill`) a u nezaplaceného předpisu ukazuje
  `extends`.
- **Členský příspěvek spolku** (ukázka: 300 Kč za rodinu a rok) = předpis `membership` za
  domácnost. Jestli ho FOM vybírá, je otázka O3.

### 6.3 Týdenní rozvrh a volna

- Výskyty se generují ze slotů na celé pololetí dopředu (job, §8). `act_closure` výskyty v tom
  rozmezí **zruší** (`cancelled`, důvod = popis volna). Rodiče, kterých se to týká, dostanou
  e-mail jen u změn kratších než 7 dní předem.
- **Zrušení tréninku trenérem** (nemoc, škola zavřela tělocvičnu): Studio → výskyt → „Odpadá“
  → `cancelled` → e-mail `activity-session-cancelled` (a SMS, když je zapnutá, až bude
  poskytovatel). Všem zapsaným se připíše kredit `cancelled_by_org` (navrženo, potvrdí
  majitel v O2).
- Storefront dnes skládá kalendář sám ze `slots` a `daysOff`. API mu je dodá (`Kid.slots`,
  `daysOff`), takže `sessionsBetween` zůstane. Zrušené výskyty jdou navíc do
  `daysOff` dítěte jako jednodenní volno.

### 6.4 Docházka (trenér na telefonu)

```
occurrence: scheduled ─► (trénink) ─► held (docházka uzavřena) │ cancelled
attendance: (nic) ─► present │ absent │ excused │ excused_late
```

1. Trenér otevře `/studio/dochazka`. Uvidí **Dnes**: své výskyty (a včerejší neuzavřené).
2. Klepne na skupinu a dostane soupisku: děti seřazené podle jména a věku, odznaky
   **omluveno** (předvyplněno), **náhradník**, **zkouška**, **nezaplaceno / po splatnosti**,
   **zdraví** (klepnutím se zobrazí poznámka, jen online, zapíše se audit), **odchází sám /
   čeká na rodiče**, **bez souhlasu s focením**. Tlačítko pro volání kontaktu v nouzi.
3. Klepnutí přepíná přítomen ⇄ chybí. Tlačítko „Všichni ostatní přítomni“. „+ zkouška“ pro
   nové dítě.
4. „Uzavřít docházku“ → `held`. Kdo nemá záznam, je `absent`. Uzavřenou docházku jde do 7 dnů
   opravit, později jen správce.
5. **Bez signálu (tělocvična)**: soupiska dnešních výskytů se stáhne při otevření stránky a
   uloží do IndexedDB. Každé klepnutí je záznam `{client_mark_id (uuid), occurrence_id,
   participant_id, status, client_recorded_at}` ve frontě. Odesílá se po obnovení spojení
   (`PUT …/attendance` dávkou). Server je idempotentní podle `client_mark_id`. Při rozporu
   vyhrává novější `client_recorded_at` a změna jde do auditu. Stránka ukazuje „3 záznamy
   čekají na odeslání“.
6. **Omluva vs. docházka**: omluva po uzavření docházky se už nepřijme. Trenér, který omluvené
   dítě označí jako přítomné, má přednost: kredit z omluvy se zruší, pokud ještě nebyl použit.
7. Za 2 hodiny po konci tréninku bez uzavřené docházky přijde trenérovi upozornění. Ráno jde
   správci souhrn neuzavřených.

### 6.5 Omluvy a náhrady

```
excuse:  (klik rodiče) ─► on_time (≥ 2 h předem) ─► credit available
                       └► late (< 2 h)          ─► bez kreditu (docházka excused_late)
credit:  available ─► reserved (zapsán na náhradu) ─► used (byl) │ available (náhrada zrušena / trenér zrušil)
         available ─► expired (konec pololetí) │ revoked (omluva vzata zpět)
```

- Omlouvat jde jen budoucí výskyty a jen do začátku. Omluvu jde vzít zpět do začátku a jen
  tehdy, když kredit ještě nebyl použit. Pravidlo „do 2 hodin“ je dnes ve storefrontu jako
  text (`trainings/index.tsx`, FAQ), backend ho vynucuje (`EXCUSE_CUTOFF_MINUTES = 120` na
  programu).
- **Náhrada**: nabídnou se výskyty jiných skupin stejného programu, které věkem a úrovní sedí
  (`age_min/max`, `level`), mají volno a jsou do `expires_on` kreditu. Volno = kapacita −
  zapsaní + omluvení − náhradníci (+ `makeup_seats` u otevřených tréninků). Zápis běží pod
  zámkem řádku výskytu. Zrušit náhradu jde do 2 hodin předem a kredit se vrátí.
- Kredit platí do konce pololetí (FAQ: „do konce pololetí“).

### 6.6 Tábor

```
 (otevřeno) ─► preregistered ─► awaiting_payment ─► confirmed (záloha) ─► paid ─► attended
                   │                  │                  │                 └─► no_show
                   │                  └─► expired (nezaplaceno do lhůty + milost) ─► místo dalšímu
                   └─► waitlisted ─► offered (48 h) ─► awaiting_payment │ expired
 kdykoli před začátkem: cancel_requested ─► cancelled (poplatek dle tabulky, vratka zbytku)
 pořadatel zruší turnus: cancelled_by_org ─► vratka 100 %
```

1. **Otevření**: `members_open_at` (členové kroužku o týden dřív, FAQ) a pak
   `registration_opens_at`. Členství = aktivní přihláška v programu `krouzky` v aktuální
   sezóně.
2. **Předregistrace** (FOM 2027: „zatím neplaťte“): `prereg_mode = hold_seat` drží místo, ale
   kapacita se kontroluje už teď. Když správce otevře platby („Otevřít platby turnusu“),
   všechny předregistrace přejdou do `awaiting_payment` a vzniknou předpisy. Odejde
   `activity-camp-payment-open`.
3. **Záloha vs. celá částka**: nabídka s `deposit_minor` vytvoří dva předpisy:
   `camp_deposit` (splatnost za `deposit_due_days`) a `camp_balance` (splatnost
   `balance_due_days_before` dní před začátkem). Bez zálohy vzniká jeden `camp_full`. Rodič
   smí vždy zaplatit všechno najednou („Zaplatit vše“).
4. **Slevy** se počítají při vzniku předpisu a ukládají do `price_snapshot`: člen kroužku
   (pevná částka nebo %), sourozenec (O4), kód. Pořadí: člen → sourozenec → kód. Bez
   kombinování, pokud pravidlo nemá `stackable`.
5. **Dokumenty**: požadavky turnusu (`act_requirement`: posudek o zdravotní způsobilosti platí
   2 roky, prohlášení o bezinfekčnosti, kopie kartičky pojišťovny). Nahrává se v účtu (úkol
   „Nahraj posudek“ na Přehledu je dnes ukázka). Připomínky chodí 14 a 7 dní předem a správce
   má přehled chybějících.
6. **Kapacita a čekací listina**: zápis pod zámkem řádku nabídky. Uvolněné místo dostane
   **první** čekající jako nabídku na 48 hodin (`offered` + `offer_expires_at`) a e-mail
   `activity-waitlist-offer`. Kurzy šablony místa nedrží, tábor ano, protože jde o vysoké
   částky a rodiny plánují.
7. **Storno rodičem**: poplatek = `fee_percent` × cena podle `act_cancellation_tier` a počtu
   dní do začátku. Vratka = zaplaceno − poplatek (§6.7). Výklad tabulky FOM je nejasný (O1).
   Navrhuji: víc než 14 dní předem storno zdarma (nebo propadne záloha), od 14 dní 30 %, od 7
   dní 60 %, od 3 dní 80 %. Řádky se nastaví podle odpovědi.
8. **Info před táborem**: X dní předem (FOM: měsíc pobytový, 14 dní příměstský) odejde
   `activity-camp-info` s textem ze Studia (program, sraz, co s sebou) a s chybějícími
   dokumenty.
9. **Soupiska tábora** (Studio): účastníci, platby, dokumenty, zdraví (audit), kontakty,
   souhlasy, velikost trička (jestli bude potřeba, je to pole přihlášky definované na
   nabídce, `act_offering.form_fields jsonb`, verze 2).

### 6.7 Platby, vratky, upomínky

```
charge:  open ─► partially_paid ─► paid ─► partially_refunded ─► refunded
           └─► void (storno předpisu, jen nezaplacený)
payment: created ─► pending (přesměrováno na ComGate) ─► paid │ cancelled │ expired │ failed
         (převod) ─► paid (spárováno)
refund:  requested ─► processing ─► done │ failed ─► manual
```

- **Kartou nebo peněženkou** (účet → Platby → Zaplatit): `POST
  /store/activities/charges/{no}/pay` → `act_payment(created)` → ComGate `POST /v2.0/payment.json`
  na obchodníka profilu `activities` s `refId = apay_…`, `price` v haléřích a návratovými
  adresami `{storefront}/account/platby?platba={id}&vysledek=paid|cancelled|pending` → odpověď
  `{redirect_url}`. Storefront přesměruje a `PayingOverlay` zůstane jako mezistav.
- **Potvrzení**: notifikace ComGate → ověření dotazem `GET /v2.0/payment/transId/{transId}.json`
  (Basic auth obchodníka profilu) → `PAID` → v jedné transakci `payment.paid`,
  `allocation`, `charge.paid_minor`, `state`, `paid_at` → přepočet `paid_till`, stavu přihlášky
  (`placed → active`, `awaiting_payment → confirmed / paid`) → vydání dokladu (§6.8) → e-mail
  `activity-payment-received`. Opakovaná notifikace nic nezdvojí. Návratová stránka nic
  nezapisuje, jen se zeptá na stav. Job `comgate-reconcile` doptá visící platby.
- **Převodem**: předpis má účet, částku, **VS** (backend), zprávu pro příjemce a **QR Platbu**
  (řetězec SPD `SPD*1.0*ACC:{IBAN}*AM:{částka}*CC:CZK*X-VS:{vs}*MSG:{no}` posílá API, storefront
  z něj kreslí QR místo dnešního zástupného `QrCode seed`). Job Fio stahuje pohyby a páruje:
  přesná shoda VS + částky → `paid`. Shoda VS s jinou částkou → `partial` / `overpaid` a
  fronta „K vyřešení“ ve Studiu. Bez VS → nespárováno, správce přiřadí ručně.
- **Hotově / ručně** (správce ve Studiu): „Zaplaceno hotově“ → `payment(manual, cash)` →
  doklad.
- **Vratka**: platba kartou → ComGate `POST /v2.0/refund.json` (částečná smí, pojistka
  idempotence jako v e-shopu: `idempotency_key` + součet vrácených ≤ zaplacené). Převod nebo
  hotovost → `refund(manual)`, rodič zadá účet (formulář v účtu), správce pošle a označí.
  Doklad o vrácení (`refund_receipt`).
- **Upomínky**: 7 dní před splatností a v den splatnosti (podle `notify.pay`, jak slibuje
  Nastavení) → po splatnosti +3 dny (`dunning_level 1`) a +14 dní (`2`) → +30 dní souhrn
  správci (`3`, rozhodne o `suspended`). Nikdy se nic nevyřazuje automaticky.
- **Faktura na firmu (FKSP, benefity)**: domácnost s `billing_mode = company` a IČO v
  `customer.metadata.ico` (Nastavení už ho ukládá) dostane místo potvrzení o platbě **fakturu**
  se splatností. Platí se převodem na VS faktury.

### 6.8 Doklady

- Spolek není plátce DPH. Ke každé přijaté platbě vydá **Potvrzení o přijetí platby**
  (`receipt`, řada `D-2026-0001`): pořadatel (název, sídlo, IČ, spisová značka, „Nejsme plátci
  DPH“), plátce (jméno rodiče, u firmy název a IČO), za co (účastník, nabídka, období),
  částka, datum úhrady, způsob a reference (VS nebo transId), číslo předpisu, vystavil.
  **Doklad je zároveň použitelný pro pojišťovny**: obsahuje jméno dítěte a druh aktivity, s
  `insurance_share` i datum narození. Rodiči tak často ani nemusí žádat o zvláštní potvrzení.
- **Faktura** (`invoice`, řada `F`): workshopy pro školy a firmy, splatnost, VS.
- **Roční výpis plateb** (`statement`): „Výpis za rok PDF“ v Platbách.
- **Vydavatel** (trait `DocumentIssuer`): `builtin` (vlastní číslování + PDF v Rustu) je
  výchozí pro FOM. `idoklad` použije stejný modul iDokladu jako e-shop, ale jinou agendu
  (pokud spolek iDoklad má). `fakturoid` přijde později. Volba je otázka O5.

### 6.9 Workshopy a akce

- **Veřejný workshop a akce** (jam, výlet, ukázkový trénink): `offering(kind=workshop|event)` s
  pevnou cenou nebo zdarma, kapacitou a jedním výskytem. Přihlášení jako tábor bez zálohy.
  Akce „jen pro členy zdarma“ = `price 0` + podmínka členství. „Přihlásit / Odhlásit“ ve
  storefrontu (`toggleJoin`) = enrolment `event` (`active` ⇄ `cancelled`).
- **Pro školu (B2B)**:
  `inquiry` (formulář „Poptat akci“: kdo, IČO, kontakt, místo, počet dětí, termíny) →
  `quoted` (správce zadá cenu a poznámku, odejde `activity-workshop-quote` s odkazem
  „Potvrdit termín“ a tokenem bez přihlášení) → `confirmed` (vznikne `offering` a výskyt, trenéři
  dostanou termín do docházky) → `delivered` (trenér uzavře docházku, stačí počet dětí) →
  `invoiced` (faktura objednateli, splatnost 14 dní, VS) → `paid` (Fio) │ `cancelled`.
- **Lektoři na cizí akci**: stejné, jen `place` = adresa objednatele a fakturuje se lektorné.

### 6.10 Pojišťovny

```
claim (confirmation): (průvodce) ─► issued (PDF hned)
claim (org_form):     (nahraje formulář) ─► awaiting_club ─► in_review ─► issued (správce nahraje potvrzený) │ rejected
```

1. Průvodce v účtu (dnešní `ClaimWizard`): dítě → pojišťovna (předvyplněná) → které platby
   (zaplacené `insurable` předpisy toho roku) → způsob.
2. **Potvrzení** (`mode=confirmation`, většina případů): backend ověří souhlas `insurance_share`,
   úplná data (datum narození) a **lhůtu programu pojišťovny** (`doc_window_days`,
   `apply_until`, §11). Pak vydá `insurance_confirmation` (řada `R`) se šablonou `vzp` nebo
   `generic` a vrátí PDF. „Poslat na e-mail“ = `activity-insurance-issued`.
3. **Formulář pojišťovny** (`mode=org_form`, jen kde `requires_org_form`, typicky tábory):
   rodič nahraje PDF nebo fotku. Správce ve Studiu vidí vedle sebe nahraný formulář a
   **předvyplněný list** (všechny údaje, které formulář chce, připravené ke zkopírování).
   Podepíše a orazítkuje (tisk a sken, verze 2: razítko a podpis vložené do PDF na zadané
   souřadnice), nahraje → `issued` → e-mail. „Urgovat“ v účtu = `nudge` a připomínka
   pokladníkovi, jednou za 2 pracovní dny.
4. **Chytré připomínky**: pro každou zaplacenou `insurable` platbu dítěte s pojišťovnou se
   spočítá **poslední den, kdy se o příspěvek dá požádat** = min(`paid_at` + `doc_window_days`,
   `apply_until`). 14 dní předtím odejde `activity-insurance-deadline`, pokud žádost ještě
   není. Přehled v účtu ukazuje „Můžeš čerpat až X Kč do D. M.“.
5. **Rok platby rozhoduje**: programy se vážou na kalendářní rok úhrady. Roční kurzovné
   zaplacené v září 2026 se dá uplatnit jen za rok 2026 (u ČPZP do 30. 11.!). Účet to rodičům
   při volbě plánu řekne jednou větou („Pololetní platba v únoru = příspěvek i za rok 2027“).

### 6.11 Upozornění rodičům

Přepínače v Nastavení (`act_household.notify`) jsou závazné: `remind` → `activity-session-reminder`
(den předem v 18:00, jedna zpráva za domácnost a den), `sms` (jen zrušení na poslední chvíli,
až bude poskytovatel), `pay` → připomínky před splatností (upomínky po splatnosti chodí
vždy), `camps` → oznámení o otevření táborů o týden dřív, `news` → newsletter (ValeCMS,
mimo modul).

### 6.12 Začátek a konec sezóny

- **Import stávajících členů** (jednorázově, FOM 2026/27): CSV z exportu Woo a papírových
  přihlášek (dítě, datum narození, e-mail rodiče, skupina, plán, zaplaceno do) → domácnosti
  s `invite_email`, děti, přihlášky `active`, zaplacené předpisy s `source=import` a **bez**
  dokladu (ty už rodiče mají). Rodič dostane `activity-account-invite`: „založte si účet se
  stejným e-mailem“. Po přihlášení se domácnost připojí.
- **Pokračování na další sezónu** (červen): `activity-season-renewal` = potvrď pokračování
  (skupina podle věku a úrovně, plán) nebo odhlas. Bez odpovědi do 31. 8. se přihláška ukončí
  k 30. 6.
- **Konec pololetí**: kredity propadnou, přihlášky s `plan=term` a `renew=false` skončí.

---

## 7. API

Konvence: JSON, chyby `{type, message}` jako zbytek `backend-rs` (`error.rs`). Data ve tvaru
storefrontu jsou **`YYYY-MM-DD`** (storefront je převede funkcí `D()` na místní `Date`).
Okamžiky jsou ISO 8601.

### 7.1 Store, rodič (`/store/activities/*`, publishable key + přihlášení)

| Metoda a cesta | Účel |
|---|---|
| `GET /store/activities/account` | Celý `AccountDataSet` + stav (viz níž). Jediné volání pro `Shell`. |
| `POST /store/activities/participants` | Přidat dítě (`KidSheet`). Volitelně rovnou přihláška `{wanted_offering_id \| wanted_text, plan, frequency}`. |
| `PATCH /store/activities/participants/{id}` | Upravit dítě (jméno, datum narození, pojišťovna, zdraví, kontakty). |
| `PUT /store/activities/participants/{id}/consents` | `{photo?, alone?, share?}` → nové řádky `act_consent`. |
| `POST /store/activities/participants/{id}/documents` | Nahrát dokument k požadavku (multipart, max 10 MB, PDF/JPG/PNG/HEIC). |
| `POST /store/activities/enrolments` | Přihláška na kroužek, tábor, workshop nebo akci `{offering_id, participant_id, plan?, frequency?, slot_ids?, terms_version}`. |
| `POST /store/activities/enrolments/{id}/withdraw` | Žádost o odhlášení `{reason}`. |
| `POST /store/activities/enrolments/{id}/cancel` | Storno tábora / akce: náhled poplatku `?preview=1`, potvrzení bez něj. |
| `POST /store/activities/waitlist/{id}/accept` | Přijmout nabídnuté místo. |
| `POST /store/activities/excuses` | `{participant_id, date}` nebo `{occurrence_id, participant_id}` → `{credit: bool}`. |
| `DELETE /store/activities/excuses/{id}` | Vzít omluvu zpět. |
| `POST /store/activities/makeups/{occurrence_id}/bookings` | `{participant_id}` → spotřebuje kredit. |
| `DELETE /store/activities/makeups/{booking_id}` | Zrušit náhradu. |
| `POST /store/activities/charges/{no}/pay` | `{charges?: [no…], method: "card"\|"wallet"}` → `{payment_id, redirect_url}`. |
| `GET /store/activities/payments/{id}` | Stav po návratu z ComGate (`paid\|pending\|cancelled`). |
| `POST /store/activities/refund-account` | Číslo účtu pro vratku převodem. |
| `GET /store/activities/documents/{id}.pdf` | Doklad, potvrzení, výpis (jen vlastník). |
| `GET /store/activities/statements/{year}.pdf` | Výpis plateb za rok. |
| `POST /store/activities/insurance-claims` | Průvodce: `{participant_id, insurer_code, charges[], mode}` (+ multipart soubor u `org_form`) → `InsuranceRequest` + `document_url`. |
| `POST /store/activities/insurance-claims/{no}/nudge` | „Urgovat“. |
| `POST /store/activities/insurance-claims/{no}/email` | „Poslat na e-mail“. |
| `PUT /store/activities/household/notifications` | Přepínače upozornění. |
| `PATCH /store/activities/household` | Název klanu, fakturace na firmu. |
| `GET /store/activities/export` | Export dat (JSON). |
| `DELETE /store/activities/household` | Před smazáním účtu (§5). |
| `GET /store/activities/calendar.ics?token=…` | Kalendář rodiny (osobní token, bez přihlášení, jde vložit do Google nebo Apple kalendáře). Nahrazuje dnešní tlačítko „….ics“ u akcí. |

**Veřejné** (jen publishable key):

| Metoda a cesta | Účel |
|---|---|
| `GET /store/activities/offer` | Nabídka ve tvaru `activities.ts`: `Record<ActivityKey, Plan>` (`weekly.groups[]`, `dated.terms[]`, `offer.offers[]`) + `free` (volná místa) a ceny jako text i v haléřích. Obsah (popisy, fotky) zůstává ve Studiu. |
| `GET /store/activities/insurers` | Pojišťovny a letošní programy (`Insurer[]`). |
| `POST /store/activities/trials` | Zkušební lekce (host nebo přihlášený). Honeypot a omezení počtu jako `/store/contact`. |
| `POST /store/activities/inquiries` | Poptávka workshopu nebo akce (`act_engagement(inquiry)`). |
| `GET/POST /store/activities/engagements/{id}?token=…` | Objednatel potvrdí nabídku, stáhne fakturu, zaplatí. |

**Tvar `GET /store/activities/account`** (kompatibilní s `types.ts`):

```jsonc
{
  "dataset": {            // = AccountDataSet, data jako "YYYY-MM-DD"
    "today": "2026-12-05",
    "household": "Klan Novákových",
    "kids": [{ "id": "apar_…", "first": "Ema", "last": "Nováková", "born": "2017-03-14",
               "color": "#FDF202", "textColor": "#111",
               "group": "Středa 16:00 · začátečníci", "level": "…", "coach": "…", "coachTel": "…",
               "place": "ZŠ Edvarda Beneše, Písek", "slots": [{ "d": 3, "from": "16:00", "to": "17:00" }],
               "since": "září 2024", "insurer": "111", "paidTill": "2027-01-31", "plan": "Pololetí",
               "health": "…",            // jen rodiči, dešifrováno
               "contacts": [...], "consents": { "photo": true, "alone": false, "share": true },
               "attendance": [1, 1, 0, "o", ...],
               "wantedGroup": null,
               "enrolments": [{ "id": "aenr_…", "state": "active", "offering_id": "…" }] }],   // navíc
    "insurers": [{ "code": "111", "short": "VZP", "name": "…", "amount": 2000, "how": "…", "ownForm": false,
                   "deadline": "2026-12-31", "source": "https://…" }],                           // navíc
    "charges": [{ "no": "P-2027-018", "kid": "apar_…", "title": "…", "sub": "…", "amount": 2000,
                  "due": "2027-02-15", "paid": null, "method": null, "insurable": true, "extends": "2027-06-30",
                  "vs": "12700018", "spd": "SPD*1.0*…", "state": "open", "document_id": null }],   // navíc vs, spd, state
    "requests": [{ "no": "R-2026-031", "kid": "…", "insurer": "205", "charge": "P-2026-113",
                   "status": "wait", "date": "2026-11-24", "text": "…" }],
    "registrations": [{ "id": "aenr_…", "from": "2027-07-17", "to": "2027-07-24", "title": "…", "place": "…",
                        "kid": "…", "status": ["Předregistrace", "w"], "note": "…", "camp": true }],
    "daysOff": [{ "from": "2026-12-23", "to": "2027-01-03", "label": "Vánoční pauza" }],
    "makeups": [{ "id": "aocc_…", "date": "2026-12-09", "from": "16:00", "to": "17:00", "title": "…",
                  "place": "…", "forKids": ["apar_…"], "free": 3 }],
    "bank": { "account": "2501267570/2010", "bankName": "Fio banka", "holder": "Family of move, z.s." },
    "club": { "name": "Family of move, z.s.", "ico": "06262112", "city": "Písek", "signer": "…" }
  },
  "state": {              // = Changes z useArea, ale ze serveru
    "excused": ["apar_…-2026-12-09"],      // id výskytu ve tvaru storefrontu `${kid}-${YYYY-MM-DD}`
    "booked": { "aocc_…": "apar_…" },
    "credits": { "apar_…": 1 },
    "joined": ["aenr_…"],
    "done": ["task_…"],
    "notif": { "remind": true, "sms": false, "pay": true, "camps": true, "news": false }
  },
  "tasks": [{ "id": "…", "title": "Nahraj posudek…", "sub": "…", "urgent": false, "done": false,
              "action": { "kind": "upload", "requirement_id": "…" } }]   // dnes natvrdo v overview/index.tsx
}
```

Akce vrací `{dataset, state}` znovu (nebo jen dotčené části s `revision`). Storefront si tak
nemusí nic počítat dvakrát.

### 7.2 Co ve storefrontu nahrazuje ukázku → endpoint

| Místo ve storefrontu (FOM) | Dnes | Nově |
|---|---|---|
| `Shell.tsx`: `dataset = user.mode === "full" ? demoAccountData : emptyAccountData` | ukázka | `GET /store/activities/account` (server ve `layout.tsx` vedle `loadOrders`) |
| `useArea.ts` → `localStorage fom-acc-st:<mode>` (`Changes`) | prohlížeč | `state` z API. Každá akce níž je jedno volání. |
| `useArea.toggleExcuse(id, kid)` | lokálně ±1 kredit | `POST /excuses` / `DELETE /excuses/{id}` |
| `useArea.book(makeupId, kid)` / `unbook` | lokálně | `POST /makeups/{occ}/bookings` / `DELETE /makeups/{booking}` |
| `useArea.pay(no)` + `Shell.payCharge(no, wallet)` (čekání 1,1 s) | předstírá | `POST /charges/{no}/pay` → přesměrování na ComGate → návrat `/account/platby?platba=…` → `GET /payments/{id}` |
| `useArea.addRequest(r)` (`ClaimWizard`) | lokálně | `POST /insurance-claims` (+ soubor) |
| `insurance` → „Urgovat“ / „Poslat na e-mail“ (jen toast) | toast | `POST /insurance-claims/{no}/nudge` / `/email` |
| `useArea.markDone(id)` (úkoly na Přehledu, natvrdo `t1…t4`, `n1…n3`) | lokálně | `tasks` z API. Akce podle `kind` (nahrát dokument, zaplatit, pojišťovna). |
| `useArea.toggleJoin(id)` (akce v Objednávkách → Tábory a akce) | lokálně | `POST /enrolments` / `POST /enrolments/{id}/cancel` |
| `useArea.addKid` / `updateKid` (`KidSheet`) | lokálně | `POST /participants` / `PATCH /participants/{id}` |
| `useArea.setConsent` | lokálně | `PUT /participants/{id}/consents` |
| `useArea.setNotif` (Nastavení) | lokálně | `PUT /household/notifications` |
| `kids/index.tsx` „Odhlásit z kroužku“ (toast) | toast | `POST /enrolments/{id}/withdraw` |
| `Shell.download(what)` (Doklad, Potvrzení, Výpis plateb, Export dat, Dokumenty k táboru, Fotky z akce, `.ics`) | toast „(ukázka)“ | `GET /documents/{id}.pdf`, `/statements/{year}.pdf`, `/export`, `/calendar.ics`. Fotky z akce = odkaz na galerii ze Studia. |
| `payments/index.tsx` `vs(no)` = číslice z čísla předpisu | odvozené | `charge.vs` z API |
| `payments/index.tsx` `<QrCode seed>` | zástupný obrázek | QR z `charge.spd` |
| `demoData.INSURERS` (částky „orientační“) | natvrdo | `dataset.insurers` z `act_insurer_program` |
| `demoData.GROUPS` (výběr v KidSheet) | natvrdo | nabídky z `GET /store/activities/offer` (krouzky) |
| `demoData.base.bank/club` | smyšlené (IČO 22 81 61 23) | z `act_organization` + platebního profilu |
| `FomChrome/activities.ts` `GROUPS`, `TERMS`, `OPEN`, `JAMS`, `OFFERS` | natvrdo, smyšlené | `GET /store/activities/offer`. Texty karet (`lead`, `desc`, `img`, `facts`, `perk`) ze Studia. |
| `ActivityDialog` → `signUpHref` → `/podpora?aktivita=…&termin=…` | kontaktní formulář | Kroužek: `POST /trials` nebo přihláška v účtu. Tábor: `POST /enrolments`. Akce na poptávku: `POST /inquiries`. Kontaktní formulář zůstane na dotazy. |
| `modules/home/Activities/data.ts` `FALLBACK` (ceny „od 1 900 Kč“) | natvrdo | cena „od“ z `offer` |
| `account/layout.tsx` + `demo-session.ts` (`NEXT_PUBLIC_DEMO`) | předváděcí účet | zůstává pro ukázky. Zkušební data „Novákovi“ dá i seed backendu (§14). |

Úprava storefrontu je tím malá: v `Shell` místo výběru ukázky použít data z API, v `useArea`
nahradit `patch(...)` voláním API (optimistická změna a návrat k datům serveru) a přidat
převod textových dat na `Date`. Typy v `types.ts` zůstanou, přibudou jen nepovinná pole
(`vs`, `spd`, `state`, `document_id`, `enrolments`, `deadline`).

### 7.3 Admin a Studio (`/admin/activities/*`, jen přes `/api/aktivity-studio` s podepsaným tokenem)

| Oblast | Endpointy |
|---|---|
| Trenér: dnes | `GET /admin/activities/me/today` (výskyty trenéra dnes a včera neuzavřené) · `GET /admin/activities/occurrences/{id}/roster` (soupiska s odznaky) · `PUT /admin/activities/occurrences/{id}/attendance` (dávka `{marks:[{client_mark_id, participant_id, status, client_recorded_at}]}`) · `POST …/close` · `POST …/walk-in-trial` · `GET /admin/activities/participants/{id}/health` (audit `health.read`) · `POST /admin/activities/occurrences/{id}/cancel` · `POST /admin/activities/offerings/{id}/message` (zpráva rodičům skupiny) |
| Nabídky a rozvrh | CRUD `programs`, `offerings`, `slots`, `closures`, `venues`, `prices`, `discount-rules`, `cancellation-policies`, `requirements` · `POST /offerings/{id}/publish` · `POST /offerings/{id}/open-payments` (předregistrace → platby) · `POST /seasons/{id}/rollover` |
| Přihlášky | `GET /enrolments?state=applied\|waitlisted…` · `POST /enrolments/{id}/place` `{offering_id, slot_ids}` · `/waitlist-offer` · `/withdraw-decide` · `/cancel` · `POST /trials/{id}/convert` · `POST /imports/members` (CSV, náhled `?dry_run=1`) |
| Soupisky a exporty | `GET /offerings/{id}/roster` (+ `.csv`, `.pdf` prezenční listina jako u kurzů) · `GET /offerings/{id}/attendance.csv` · tábor: `GET /offerings/{id}/camp-sheet.pdf` (účastníci, zdraví, kontakty, dokumenty) |
| Peníze | `GET /charges?state=open&overdue=1` · `POST /charges` (ruční předpis) · `POST /charges/{id}/void` · `POST /charges/{id}/mark-paid` `{method: cash\|transfer, paid_on}` · `GET /bank-tx?state=unmatched` · `POST /bank-tx/{id}/match` `{charge_ids}` · `POST /payments/{id}/refund` `{amount_minor, reason}` · `GET /payments/summary?from&to` · export pro účetní `GET /exports/accounting.csv?year=` |
| Doklady | `GET /documents?kind=&from=` · `POST /documents/{id}/void` · `POST /charges/{id}/reissue` |
| Pojišťovny | `GET /insurance-claims?state=awaiting_club` · `GET /insurance-claims/{id}/prefill.pdf` (předvyplněný list) · `POST /insurance-claims/{id}/issue` (multipart potvrzený formulář) · `/reject` · CRUD `insurer-programs` |
| Workshopy | `GET /engagements` · `POST /engagements/{id}/quote` · `/confirm` · `/deliver` · `/invoice` |
| Trenéři | CRUD `staff` · přiřazení k nabídkám |
| Přehled | `GET /admin/activities/dashboard` (přihlášky ke zpracování, neuzavřené docházky, po splatnosti, nespárované převody, žádosti pojišťoven, volná místa) |

### 7.4 Webhooky a interní routy

| Cesta | Kdo volá | Co dělá |
|---|---|---|
| `POST /hooks/activities/comgate/{profile_code}` | ComGate (obchodník aktivit) | Notifikace. Ověření dotazem zpět, idempotentní zápis, odpověď 200. Notifikační URL se nastavuje v portálu ComGate **u obchodníka aktivit** (v e-shopu se na to už jednou zapomnělo). |
| `POST /internal/activities/jobs/{job}` | jen `SERVICE_PAIR_SECRET` | Ruční spuštění jobu (provoz, testy). |

---

## 8. Joby

Běží v procesu `backend-rs` (`tokio::time::interval`), každý pod
`pg_try_advisory_lock`, zapisuje `act_job_run` a e-maily jen s klíčem idempotence. Časy jsou
v `Europe/Prague`.

| Job | Kdy | Co |
|---|---|---|
| `occurrences-materialize` | denně 02:10 | Výskyty na 120 dní dopředu (nejdál do konce pololetí). Nová volna výskyty zruší. Zrušení méně než 7 dní předem dostanou rodiče e-mailem. |
| `session-reminders` | každých 15 min | V 18:00 den předem `activity-session-reminder` domácnostem s `notify.remind`. Klíč `act-remind:{household}:{date}`. |
| `payment-reminders` | denně 08:00 | Splatnost za 7 dní a dnes (`notify.pay`) → `activity-payment-reminder`. Po splatnosti +3 a +14 dní → `activity-payment-overdue`. +30 dní → do souhrnu správci. |
| `comgate-reconcile` | každých 10 min | Platby `pending` starší 10 min → dotaz na stav. `created` starší 24 h → `expired`. |
| `bank-feed` | každých 15 min | Fio `GET https://fioapi.fio.cz/v1/rest/last/{token}/transactions.json` (Fio dovoluje 1 dotaz za 30 s) → `act_bank_tx` → párování. |
| `documents-issue` | každých 10 min | Zaplacené předpisy bez dokladu (výpadek PDF nebo iDokladu) → vydat. Chyba jednou zprávou vývojáři. |
| `term-rollover` | denně 03:00 | 30 dní před pololetím předpisy pokračujícím (`renew`) a e-mail `activity-charge-issued`. |
| `term-end` | denně 03:10 | Konec pololetí: kredity `expired`, přihlášky bez pokračování `ended`. Konec sezóny: `activity-season-renewal` (v červnu). |
| `attendance-nudge` | každou hodinu | Výskyt skončil před 2 h a docházka není uzavřená → upozornění trenérovi. V 7:00 souhrn správci. |
| `waitlist-and-holds` | každou hodinu | Prošlé nabídky místa → další čekající. Nezaplacené zálohy po splatnosti + 3 dny milosti → upozornění, po dalších 7 dnech uvolnit místo (nastavení nabídky, správce o tom ví předem). |
| `camp-info` | denně 09:00 | Info před táborem. Chybějící dokumenty 14 a 7 dní předem. |
| `insurance-deadlines` | týdně v pondělí 09:00 | Lhůty pojišťoven do 14 dní bez žádosti → `activity-insurance-deadline`. |
| `admin-digest` | denně 07:00 | Souhrn správci (přihlášky, neuzavřené docházky, po splatnosti, nespárované převody, žádosti pojišťoven, chybějící dokumenty). |
| `gdpr-retention` | denně 03:30 | Zdravotní poznámky a dokumenty po lhůtě, nahrané formuláře po 90 dnech, anonymizace (§5). |
| `integrity` | denně 04:00 | Domácnosti bez platného `customer`, předpisy s nesedícím součtem alokací, výskyty bez trenéra. Zpráva vývojáři. |

---

## 9. E-maily

Všechny přes `POST /api/internal/email/send` (`src/email.rs`, stejná smlouva jako zbytek).
Šablony se doplní do registru storefrontu (`lib/email/registry.ts`) jako `activity-*`.
`idempotency_key` = klíč z `act_notification`. Jazyk `cs`.

| Šablona | Kdy | Hlavní `data` |
|---|---|---|
| `activity-trial-confirmed` | zkušební lekce zapsána | dítě, kdy, kde, co s sebou, trenér, zrušit (odkaz s tokenem) |
| `activity-trial-followup` | den po lekci | odkaz na přihlášku |
| `activity-account-invite` | import členů | odkaz na registraci se stejným e-mailem, děti |
| `activity-application-received` | přihláška podána | dítě, přání skupiny, co bude dál |
| `activity-placed` | zařazeno | skupina, rozvrh, místo, trenér + telefon, předpisy (číslo, částka, splatnost, VS, QR/SPD, odkaz zaplatit) |
| `activity-waitlist-joined` / `activity-waitlist-offer` | náhradník / uvolněné místo | pořadí, platnost nabídky (48 h), odkaz přijmout |
| `activity-charge-issued` | nový předpis (pokračování, tábor) | předpis + platební údaje |
| `activity-payment-reminder` | před splatností / v den splatnosti (`variant: before\|due`) | předpisy, odkaz |
| `activity-payment-overdue` | upomínka (`level: 1\|2`) | předpisy, odkaz, kontakt |
| `activity-payment-received` | po zaplacení | co je zaplaceno, zaplaceno do, doklad (příloha nebo odkaz) |
| `activity-refund` | vratka | částka, způsob, doklad o vrácení |
| `activity-session-reminder` | den předem 18:00 | zítřejší tréninky domácnosti (dítě, čas, místo), náhrady, odkaz omluvit |
| `activity-session-cancelled` | trénink odpadá | který, proč, kredit na náhradu |
| `activity-camp-preregistered` | předregistrace | turnus, „zatím neplaťte“, kdy se otevřou platby |
| `activity-camp-payment-open` | platby otevřeny | záloha / celá částka, splatnosti, slevy |
| `activity-camp-confirmed` | záloha nebo celá platba přijata | turnus, zbývá doplatit |
| `activity-camp-info` | X dní před táborem | program, sraz, co s sebou (text ze Studia), chybějící dokumenty |
| `activity-camp-documents-missing` | 14 a 7 dní předem | seznam dokumentů, odkaz nahrát |
| `activity-camp-cancelled` | storno rodičem nebo pořadatelem (`by: parent\|org`) | poplatek, vratka, doklad |
| `activity-insurance-issued` | potvrzení vystaveno | pojišťovna, jak požádat (věta z programu), PDF |
| `activity-insurance-deadline` | lhůta za 14 dní | dítě, pojišťovna, částka až, poslední den |
| `activity-insurance-rejected` | formulář nejde potvrdit | důvod |
| `activity-workshop-quote` / `activity-workshop-confirmed` / `activity-invoice-issued` | B2B | termín, cena, odkaz s tokenem, faktura |
| `activity-season-renewal` | červen | dítě, návrh skupiny, plán, odkazy pokračovat / odhlásit |
| `activity-message` | trenér nebo správce píše rodičům skupiny | předmět, text (Markdown), odesílatel |
| `merchant-notification` (stávající) | správci: nová přihláška, žádost pojišťovny, nespárovaný převod | `{kind: "activities.*", …}` |
| `activity-admin-digest` | denně | souhrn (§8) |

---

## 10. Poskytovatelé

### 10.1 Traity

```rust
trait PaymentGateway {        // comgate (aktivity, později e-shop), "none"
    async fn create(&self, p: &CreatePayment) -> Result<Created>;            // redirect_url, provider_ref
    async fn status(&self, provider_ref: &str) -> Result<GatewayStatus>;     // PAID | PENDING | CANCELLED | AUTHORIZED
    async fn refund(&self, provider_ref: &str, amount_minor: i64, idem: &str) -> Result<RefundOutcome>;
    fn notification_ref(&self, body: &Form) -> Option<String>;               // jen transId, pravdu řekne status()
}
trait BankFeed { async fn fetch(&self, cursor: Option<&str>) -> Result<(Vec<BankTx>, String)>; }   // fio
trait DocumentIssuer { async fn issue(&self, d: &DocumentDraft) -> Result<Issued>; async fn void(&self, d: &Issued) -> Result<()>; }  // builtin | idoklad | fakturoid
trait PdfRenderer { fn render(&self, template: DocTemplate, facts: &Value) -> Result<Vec<u8>>; }
trait FileStore { async fn put(&self, key, bytes, mime); async fn signed_url(&self, key, ttl); async fn delete(&self, key); }  // S3 API (R2 / MinIO), soukromý bucket
trait Notifier { async fn email(&self, e: Email) -> Result<Sent>; async fn sms(&self, to, text) -> Result<Sent>; }   // e-mail přes storefront, SMS později
```

Každý profil (`act_payment_profile`) vybírá bránu, bankovní kanál a vydavatele dokladů.
Tajemství jsou v proměnných prostředí podle `credentials_env_prefix`
(`COMGATE_ACTIVITIES_MERCHANT`, `COMGATE_ACTIVITIES_SECRET`, `COMGATE_ACTIVITIES_TEST`,
`FIO_ACTIVITIES_TOKEN`), v DB nikdy. Profil `eshop` může později ukázat na dnešní `COMGATE_*`
e-shopu, až Rust převezme pokladnu (díl 6 v `PLAN.md`).

### 10.2 ComGate (obchodník aktivit)

- API v2.0 (`https://payments.comgate.cz/v2.0`), Basic auth `merchant:secret` profilu,
  `POST /payment.json` (`price` v haléřích, `curr: CZK`, `refId: apay_…`, `label`,
  `method`, `email`, `url_paid / url_cancelled / url_pending`, `test` podle profilu),
  `GET /payment/transId/{id}.json` a `POST /refund.json`. Stejné chování jako
  `backend/src/modules/comgate/service.ts`: notifikace je jen upozornění, rozhoduje dotaz
  zpět. Rozpor těla s ověřenou odpovědí = zahodit. `refId` musí začínat `apay_`.
- Metody: karta + Apple/Google Pay. Splátky, odložené platby a bankovní tlačítka podle
  rozhodnutí v e-shopu (pravidla seskupení metod převzít).
- Zkouška bez ComGate: maketa v Rustu (axum na náhodném portu) se stejnými třemi cestami.
  Pak testovací režim obchodníka (`test=true`).

### 10.3 Fio

Token jen pro čtení z internetbankingu. Stahuje se `last` (posun kurzoru dělá Fio). Při
výpadku se jde po datech (`periods/{od}/{do}`). Jiné banky: další `BankFeed`, nebo import
souboru (CSV, GPC/ABO).

### 10.4 PDF a úložiště

- PDF v čistém Rustu (kandidát `krilla`: text s diakritikou, vložené písmo, obrázky. **Ověřit
  překlad na Windows GNU bez C**). Šablony: potvrzení o přijetí platby, faktura, doklad o
  vrácení, výpis, potvrzení pro pojišťovnu (`generic`, `vzp`), prezenční listina, list tábora,
  předvyplněný list pro formulář pojišťovny. Písmo stejné jako u prezenční listiny kurzů
  (Sansation) nebo písmo FOM.
- Záložní varianta, kdyby Rust PDF nestačilo: vykreslovat ve storefrontu jako e-maily
  (`/api/internal/pdf/render`) a v Rustu jen ukládat. Rozhodnutí padne v kroku 5 (§14).
- Soubory: soukromý bucket (R2, stejný účet jako e-shop, jiný bucket), klíče
  `activities/{org}/{kind}/{yyyy}/{id}`, podepsané odkazy na 5 minut. Podpis SigV4 v čistém
  Rustu (`hmac` + `sha2`).

---

## 11. Zdravotní pojišťovny (rešerše 5. 12. 2026)

### 11.1 Co z rešerše plyne pro návrh

1. **Žádá rodič, ne klub.** VZP: „Žádat lze pouze prostřednictvím aplikace Moje VZP.“ ČPZP:
   aplikace Zdraví v mobilu, Elektronická přepážka, pobočka, pošta nebo datová schránka. VoZP:
   Klientský portál, Zdraví na klik. ZPŠ: formulář „Žádost o příspěvek na zdravotní programy“,
   který vyplňuje **pojištěnec nebo rodič** (RČ, účet). Klub na něm nic nepotvrzuje. OZP:
   VITAKARTA. Klub dodává **doklad o úhradě**.
2. **Co musí doklad obsahovat** (průnik pravidel):
   - VZP obecně: název dokladu, rozsah a předmět plnění, datum vystavení nebo úhrady, cena v
     Kč, IČ a název poskytovatele (nebo razítko), označení pojištěnce. Není-li úhrada z
     dokladu jednoznačně patrná, je potřeba výpis z účtu nebo potvrzení banky.
   - VZP vzor „Potvrzení o úhradě pravidelné pohybové/sportovní aktivity“: jméno a příjmení
     dítěte, datum narození, druh aktivity (kroužek / kurz / členství v oddíle / permanentka /
     ostatní), název aktivity, datum úhrady, částka v Kč, datum vystavení, název, IČ, sídlo
     nebo razítko, jméno a podpis odpovědné osoby.
   - ČPZP: jméno pojištěnce, datum narození nebo RČ, účel, cena, datum, potvrzení o
     zaplacení, číslo dokladu, údaje o vystaviteli. Česky a v Kč.

   → **Jeden univerzální doklad** s poli: dítě (jméno, datum narození), druh aktivity
   (zaškrtávací pole jako VZP), název aktivity, období, datum úhrady, částka, způsob a
   reference úhrady (VS / transId, „úhrada jednoznačně patrná“), číslo dokladu, datum
   vystavení, pořadatel (název, IČ, sídlo, razítko), odpovědná osoba (jméno, podpis), věta o
   kvalifikovaném trenérovi. Rodné číslo **není potřeba nikde**, datum narození stačí všem.
3. **Lhůty se liší a hlídá je systém.** VZP: doklad s datem úhrady od 1. 1. 2026 a ne starší
   než 6 měsíců (stránka pro děti; obecné podmínky říkají 3 měsíce, takže je tu **rozpor**),
   žádost do 31. 12. 2026. ČPZP: doklad vystavený 1. 1.–30. 11. 2026, podaný do 30. 11. 2026 a
   do 3 měsíců od vystavení. ZPŠ: SPORT junior jen 2. 2.–1. 12. 2026, doklady do 3 měsíců.
   VoZP: do 90 dnů od data na dokladu, elektronicky do 31. 12. → `act_insurer_program`.
4. **Formulář pojišťovny potvrzovaný pořadatelem** je výjimka (ČPZP „Potvrzení o účasti na
   organizovaném pobytu“ s razítkem a podpisem, RBP v minulosti potvrzení pořadatele u
   příměstských táborů) → `requires_org_form` u programu a režim `org_form`.
5. **Částky se mění každý rok** a demo storefrontu je má špatně (VZP 500 Kč v ukázce, ve
   skutečnosti až 2000 Kč). Data patří do tabulky spravované ve Studiu s odkazem na zdroj a
   datem ověření, ne do kódu.

### 11.2 Programy 2026 (seed `act_insurer_program`)

| Kód | Pojišťovna | Dětský příspěvek 2026 | Jak žádá rodič, lhůty | Doklad od klubu | Jistota |
|---|---|---|---|---|---|
| 111 | VZP | až **2000 Kč** pro děti do 18 let (pohyb a dentální hygiena dohromady, max 2 žádosti). Pravidelná aktivita 1–18 let, permanentka 15–18. | jen Moje VZP, do 31. 12. 2026. Úhrada od 1. 1. 2026, doklad ne starší 6 měsíců (dětská stránka). | doklad nebo vzor „Potvrzení o úhradě pravidelné pohybové/sportovní aktivity“, šablona `vzp` | vysoká (oficiální); rozpor 6 / 3 měsíce |
| 111 | VZP 2027 | 2000 Kč dětem do 18 let (tisková zpráva 1. 10. 2026) | podmínky 2027 zatím nevyšly | totéž | střední |
| 201 | VoZP | Program POHYB: pohybové aktivity dětí až **1000 Kč**, plavání 700, sportovně rekreační pobyty 1000, helma 500, sportovní prohlídka 500. Max 3 různé příspěvky za rok. | Klientský portál, Zdraví na klik, datová schránka do 31. 12., papír do 30. 11. Do 90 dnů od dokladu. | doklad o úhradě | střední (věk a náležitosti na stránce chybí) |
| 205 | ČPZP | děti do 17 let roční limit až **1500 Kč**. Sportovní kroužky až **700 Kč** (nově 2026). Letní tábory jen do 30. 9. 2026. | Zdraví v mobilu, E-přepážka, pobočka, pošta, datová schránka (ne e-mail). Doklad vystavený 1. 1.–30. 11. 2026, do 3 měsíců. | doklad (náležitosti výše). U pobytů formulář ČPZP „Potvrzení o účasti na organizovaném pobytu“ (razítko a podpis). | vysoká pro náležitosti, střední pro částky |
| 207 | OZP | kupón na sportovní aktivity 6–14 let: **50 % účtenky, max 1000 Kč** za rok. Tábory a pobyty za kredity v aplikaci VITAKARTA. | VITAKARTA (Kupony) nebo formulář s účtenkou na pobočce | účtenka / doklad | střední |
| 209 | ZPŠ | SPORT junior (do 18 let) **800 Kč** (podle sekundárního zdroje) | žádost vyplní rodič. SPORT se proplácí 2. 2.–1. 12. 2026, doklady do 3 měsíců. | doklad o zaplacení (pokladní doklad, paragon, potvrzení, faktura + výpis) | vysoká pro postup, nízká pro částku |
| 211 | ZP MV ČR | děti do 18 let: „Preventivní vyšetření a podpora pohybu“ až **1500 Kč** v součtu na vybrané položky. „Dětské sportovní léto“ 500 Kč. | ePobočka / eKomunikace | doklad | nízká (konkrétní položka pro kroužky nepotvrzena) |
| 213 | RBP | dětský program 2026 na oficiálním webu nenalezen. Sekundární zdroj: až 1000 Kč, „Září v pohybu“. | ? | ? (dřív potvrzení pořadatele u příměstských táborů) | **nízká, ověřit** |

Do první verze stačí šablony `vzp` + `generic` a seed 2027, až pojišťovny podmínky vydají
(obvykle v lednu). Pojišťovny, na kterých FOM záleží nejvíc, určí otázka O6.

---

## 12. Studio (ValeCMS 2.1.0-alpha.0): obrazovky trenéra a správy

### 12.1 Co ValeCMS 2.1.0-alpha.0 už umí (ověřeno ve zdroji a v nainstalovaném balíčku)

| Schopnost | Kde | Využití pro aktivity |
|---|---|---|
| Přihlášení, session `cms_session`, role `admin` / `owner` / `member` | `server/auth.js`, `server/users.js` (`ROLES = ['owner','member']`) | Trenéři jako uživatelé Studia |
| **`getSessionUser(req)` jako veřejný export** `@c3studium/valecms/server` | `server/index.js` | FOM ho už používá v `app/api/studio/ukazka/route.ts`. Na tom stojí most `/api/aktivity-studio` a stránka `/studio/dochazka`. |
| Vlastní stránky vedle Studia | Next: statická routa přebije `app/studio/[[...path]]` (stejně jako `/studio/preview`) | `/studio/dochazka` jako samostatná stránka za přihlášením Studia **bez změny knihovny** |
| Telefonní rozvržení Studia (zásuvka navigace, `@include t.stacked`) | `studio/shell/Shell.module.scss` | Správa jde na telefonu otevřít, ale tabulky na to stavěné nejsou |
| API klíče pro volání ze serverů (`requireKey`, Nastavení → API klíče) | `server/handlers/apiKeyAuth.js` | Backend může hlásit události do Studia (jako dnes `/api/cms/shop/order`) |
| Moduly obsahu `defineModule` (záložky `groups`, `hideable`, `editable={false}`), `defineComponent` | `module`, `component` | **Obsah aktivit**: typ `aktivita` (klíč = `act_program.key`, perex, popis, fotky, fakta, „co s sebou“, info před táborem) |
| Formuláře `defineForm` + Zprávy (vlákna, odpovědi, CSV, webhook) | `form/define`, `server/forms.js` | Dotazy z Podpory (dnes `/store/contact` s tématem uvnitř textu) |
| Blog (`module/blog`, blok „akce“ s .ics, blok „přihláška“) | `module/blog` | Aktuality FOM (dnes natvrdo v `lib/data/news.ts`) |
| Recenze s frontou ke schválení (`reviews: true`) | `schemas/review.js` | Recenze klubu (už zapojené: `lib/data/club-reviews.ts`) |
| Právní dokumenty s verzemi | `legal` | **Podmínky aktivit** (kroužky, tábory, storno) + verze do `act_consent.text_version` |
| E-maily `defineMails`, Resend, náhledy | `server/mails.js` | Studio píše vlastní znění. E-maily aktivit jdou přes storefront (§9). |
| Body rozšíření `registerInput`, `registerKind`, `registerStatsSource` | `studio/index.js` | Vlastní vstup pole ve formuláři dokumentu. Na celé obrazovky se nehodí. |
| Rozpracované (**necommitnuté**) obrazovky obchodu `views/shop/*` (Přehled, Objednávky, Reklamace, Štítky, Produkty, **Kurzy**, **Kroužky** se záložkami Přihlášky / Náhradníci, Poukazy, Slevy, Zákazníci, Statistiky, Nastavení) s ukázkovými daty | `valecms` větev `feature/pravni-dokumenty`, pracovní strom | **Přesně místo pro správu aktivit.** Chybí jim zdroj dat. Pozor, v nainstalovaném 2.1.0-alpha.0 nejsou. |

Větev `feature/studio-modules` (0.1.55–0.1.56: víc typů pod jednou položkou menu, záložky nad
seznamem) je už celá v 2.1.0-alpha.0 (je předkem `HEAD`). Nic dalšího z ní nečeká.

### 12.2 Obrazovka trenéra: `/studio/dochazka` (verze 1, bez změny ValeCMS)

- **Soubor** ve storefrontu FOM: `app/studio/dochazka/page.tsx` (serverová: `getSessionUser`.
  Bez session přesměruje na `/studio`, kde je přihlášení. Pak vykreslí klientskou aplikaci) +
  `app/api/aktivity-studio/[...path]/route.ts` (most, §3.2) + `public/studio-dochazka.webmanifest`
  + service worker se scope `/studio/dochazka` (offline shell).
- **Rozvržení** (mobil, palec): nahoře „Dnes · středa 9. 12.“. Karty výskytů (skupina, čas,
  místo, počet dětí, stav docházky). Klepnutí otevře soupisku: velké řádky 56 px, jméno + věk,
  odznaky (§6.4), vpravo přepínač ✓ / – (omluvení předvyplnění, šedě). Dole lepicí lišta:
  „Všichni ostatní přítomni“, „+ zkouška“ a „Uzavřít docházku (12/14)“. Indikátor „offline · 3
  čekají“.
- **Další záložky**: „Skupiny“ (moje nabídky, soupiska s kontakty, „Napsat rodičům“, „Odpadá“) a
  „Týden“ (výskyty dalších 7 dní).
- **Velikost**: první vykreslení bez knihoven Studia (je mimo jeho shadow root). Styly vlastní.
  Cíl je pod 100 kB JS, protože tělocvična mívá špatný signál.
- **Kdo smí**: uživatel Studia, který má `act_staff`. Pro FOM stačí: 4 členové spolku =
  trenéři = uživatelé Studia (`owner` / `member`).

### 12.3 Obrazovky správy (Studio → E-shop, rozšíření rozpracovaného `views/shop`)

Menu `SHOP_MENU` dostane skupinu **„Aktivity“** (místo dnešních položek Kurzy a Kroužky):

| Položka | Záložky | Obsah |
|---|---|---|
| **Kroužky** (`clubs`) | Skupiny · Přihlášky · Náhradníci · Zkoušky | Skupiny se zaplněností (metr jako v ukázce), trenér, rozvrh. Detail: soupiska, docházka (mřížka děti × data), „Odpadá“, „Napsat rodičům“, prezenční listina PDF. Přihlášky: „Zařadit“ (výběr skupiny a slotů), „Nabídnout místo“, „Připomenout platbu“. |
| **Tábory** (`camps`) | Turnusy · Přihlášky · Náhradníci · Dokumenty | Turnus: kapacita, předregistrace → „Otevřít platby“, zálohy a doplatky, slevy, storno tabulka, chybějící dokumenty, list tábora PDF. |
| **Akce a workshopy** (`events`) | Akce · Poptávky škol | Jamy, ukázkové tréninky (kapacita, kdo jde). Poptávky: nabídka ceny → potvrzení → faktura. |
| **Docházka** (`attendance`) | Dnes · Neuzavřené · Přehled | Totéž co telefon trenéra + přehled docházky po skupinách a dětech (procenta). |
| **Platby aktivit** (`act-payments`) | K úhradě · Po splatnosti · Nespárované převody · Vratky · Doklady | Hromadné upomínky, „Zaplaceno hotově“, ruční spárování převodu, vratka (karta automaticky, převod ručně), storno dokladu, export pro účetní (CSV za rok). |
| **Pojišťovny** (`insurers`) | Žádosti · Programy pojišťoven | Žádosti „čeká na klub“: náhled nahraného formuláře vedle předvyplněného listu, „Nahrát potvrzený“, „Vrátit“. Programy: tabulka §11.2 po letech (částka, věk, lhůty, šablona, zdroj, ověřeno). |
| **Nastavení aktivit** (`act-settings`) | Spolek · Sezóny a volna · Místa · Ceny a slevy · Storno · Trenéři · Platby | Údaje spolku pro doklady (podpis, razítko), pololetí, prázdniny, ceny po plánech, pravidla slev, storno tabulky, trenéři a jejich skupiny, platební profil (stav ComGate a Fio, bez tajemství). |

Obsah aktivit (popisy, fotky, info před táborem) zůstává v sekci **Web** jako dokumenty
modulu `aktivita`. Správa nabídky na ně odkazuje („Upravit popis na webu“).

### 12.4 Co je potřeba doplnit do ValeCMS (udržuje majitel)

| # | Doplnit | Proč | Nutné pro |
|---|---|---|---|
| V1 | **Commitnout a vydat `views/shop`** (dnes jen v pracovním stromu) a dát mu **zdroj dat**. Konfigurace `shop: { api: '/api/studio-shop' }`, nebo serverový handler `/api/cms/shop/proxy/*`, který ověří session a pošle dál s podepsaným tokenem (formát jako `admin-bridge-token`). Obrazovky pak volají `GET /admin/activities/...`. | Bez zdroje dat jsou obrazovky jen ukázka. | správu ve Studiu (verze 1b) |
| V2 | **Role `coach` (trenér)**: `ROLES += 'coach'`. Owner ji smí přidělit. Shell trenérovi ukáže jen Docházku (a „Moje skupiny“). **Serverové handlery dokumentů ho musí odmítnout** (`requireUser` dnes pustí každého přihlášeného). | Šablona bude mít trenéry, kteří nemají měnit web. FOM to nepotřebuje hned (trenéři = členové spolku). | šablonu, FOM později |
| V3 | **Mobilní režim jedné obrazovky + offline**: manifest a service worker pro vybrané cesty Studia, pomůcka „fronta změn“ (IndexedDB, idempotentní klíče, „čeká N“). | Docházka v tělocvičně bez signálu uvnitř Studia. Do té doby to řeší samostatná stránka §12.2. | docházku uvnitř Studia |
| V4 | **Obrazovky registrované projektem** (`registerView({ id, title, icon, group, roles, component })`) | Kdyby některá obrazovka byla jen pro jeden web. Doporučení: aktivity dělat obecně v knihovně (jsou v šabloně), takže V4 není nutné. | volitelné |
| V5 | **Zvonek z backendu**: endpoint s API klíčem `POST /api/cms/notify` → položka v aktivitě a zvonku Studia („Nová přihláška: Ema N.“) | Dnes umí jen záznam objednávky do statistik. | upozornění správci (jinak jen e-mail) |
| V6 | **Prohlížeč soukromých dokumentů**: zobrazení PDF nebo obrázku z podepsané adresy backendu, bez uložení do Médií | Posudky a formuláře pojišťoven nesmí do veřejné knihovny médií. | pojišťovny, tábory |
| V7 | **Hromadná zpráva skupině** přes Zprávy / outbox Studia s adresáty z backendu (`recipients` místo formuláře) | „Napsat rodičům“ by měl vzhled a historii odpovědí jako Zprávy. Bez toho to pošle backend šablonou `activity-message`. | volitelné |
| V8 | Proces: po přidání `*.module.scss` pustit `scripts/generate-style-index.mjs`, jinak je obrazovka bez stylů (TODO.md) | Past, která už jednou vyšla ve vydání | vždy |

---

## 13. Jeden modul pro FOM i kurzy šablony

| Kurzy šablony (Medusa) | Aktivity |
|---|---|
| `course_term` (jeden termín) | `act_offering(kind=course)` + jeden `act_occurrence` |
| `price_single`, `price_two`, `group_min` + `price_group_per_person`, `price_child`, `child_max_age`, `volume_pricing_enabled` | `act_price` s `party_tier` (`single`, `pair`, `group`, `child`), `pricing_kind=tiered_party` (logika `pricing.ts` se přepíše 1:1, testy převezmou případy) |
| `course_reservation` (`party_size`, `children`, kontakt bez účtu) | `act_enrolment(kind=course, seats, participant_id null)` + host v `guest jsonb`. Přihlášený = `household_id`. |
| `payment_method online \| on_site` | `payment_methods` nabídky, `cash` = na místě |
| `cancel_reason`, samoobsluha 48 h / 24 h, žádost o zrušení | `act_cancellation_policy` (hodiny), stav `cancel_requested` |
| `course_waitlist` (místo se nedrží) | `act_waitlist` s `hold=false` |
| `course_payment_request` (doplatek, vratka po změně počtu osob) | další `act_charge` / `act_refund` k přihlášce |
| iDoklad faktura | `DocumentIssuer::idoklad` |
| prezenční listina PDF | `attendance_sheet` |

**Postup**: ve verzi 1 se kurzy **nepřevádí** (Medusa je dál obsluhuje a fungují). Převod
přijde, až Rust převezme pokladnu e-shopu: skript `course_*` → `act_*`, srovnávací test API
(`/store/courses/*` přes adaptér na `/store/activities/*?kind=course`) a pak vypnutí modulu v
Meduse. Obrazovka Kurzy ve Studiu (`views/shop`) bude nad stejným API.

---

## 14. Rozsah a pořadí stavby

### 14.1 Verze 1 (cíl: přihlášky a platby na 2. pololetí 2026/27 a registrace táborů 2027)

- **1a (do pololetí, předpis H2 kolem 1. 1. 2027)**: nabídka, účet (děti, souhlasy, přihlášky),
  zařazení, předpisy a „zaplaceno do“, ComGate aktivit, převod s VS a QR, ruční platby,
  potvrzení o přijetí platby, e-maily plateb, import stávajících členů, tábory 2027
  (předregistrace, kapacita, čekací listina, otevření plateb, záloha / doplatek, sleva člena,
  storno), Studio: Přihlášky, Platby (nad mostem, i bez V1 jako samostatná stránka
  `/studio/aktivity`).
- **1b (únor)**: rozvrh a volna, docházka na telefonu, omluvy a náhrady, připomínky tréninků,
  potvrzení pro pojišťovny (`vzp`, `generic`) a lhůty, Fio párování.

### 14.2 Později

Workshopy pro školy a faktury (do té doby ručně), iDoklad / Fakturoid, SMS, druhý rodič,
sourozenecká sleva (podle O4), razítko vložené do cizího PDF, role trenér ve ValeCMS (V2),
docházka uvnitř Studia offline (V3), převod kurzů šablony (§13), otevřené tréninky placené po
návštěvě (permanentky).

### 14.3 Pořadí stavby a ověření (každý krok bez Medusy)

Testy: `cargo test` (čisté výpočty) + integrační testy proti místnímu Postgresu (`local/`
stack, prázdná DB → `migrate` baseline + `act_*`, každý test ve vlastním schématu) +
napodobeniny ComGate, Fio a e-mailové služby (axum na náhodném portu). Nic nesahá na
produkci, e-maily jdou na `dry_run`.

| # | Krok | Ověření |
|---|---|---|
| 1 | Kniha migrací pro vlastní moduly (`OWNED`), role a pool `rs_activities`, kostra `src/activities` | `migrate` nad prázdnou i sdílenou kopií DB. `check` zůstane OK. Role `rs_activities` neumí `UPDATE customer` (test očekává chybu oprávnění). |
| 2 | Model: sezóny, nabídky, sloty, volna a generátor výskytů (čistá funkce) | Jednotkové testy: přechod letního času, volna přes víkend, 2 sloty týdně, pololetí přes Nový rok, ISO den ↔ tvar storefrontu. |
| 3 | Domácnost, děti, souhlasy, šifrování zdraví, `GET /store/activities/account` | **Smluvní test**: seed „Novákovi“ podle `demoData.ts` → odpověď API po převodu dat se rovná `demoAccountData` (skript Node 24 načte `demoData.ts` přímo, typy odstraní sám) kromě polí, která ukázka nemá. Auth testy: cizí domácnost = 404. |
| 4 | Veřejná nabídka `GET /store/activities/offer` + zkušební lekce | Tvar odpovídá `Plan` z `activities.ts`. Kapacita zkoušek pod souběhem (2 vlákna, poslední místo). |
| 5 | Přihláška → zařazení → předpisy, plány, „zaplaceno do“, VS, SPD. PDF dokladu (rozhodnutí Rust / storefront). | Jednotkové: ceník 1× / 2×, pololetí / rok, VS jedinečný a ≤ 10 číslic, SPD validní. Souběh o poslední místo. Zlatý soubor PDF (hash textu). |
| 6 | ComGate profil aktivit: platba, návrat, webhook, reconcile, vratky | Maketa: zaplaceno, zrušeno, notifikace dvakrát, notifikace s podvrženou částkou (zahodit), refundace částečná a opakovaná (nikdy víc než zaplaceno). Pak testovací obchodník ComGate. |
| 7 | Storefront přepnutí za příznakem `NEXT_PUBLIC_ACTIVITIES_API=1` | `tsc`, ruční průchod účtem (Přehled, Děti, Platby) proti místnímu backendu. Playwright e2e na zaplacení přes maketu. |
| 8 | Tábory: předregistrace, otevření plateb, záloha / doplatek, slevy, čekací listina s nabídkou, storno tabulka | Jednotkové: poplatky na hranách dní, sleva člena. Integrační: uvolnění místa → nabídka → vypršení → další. |
| 9 | Import členů (CSV) + pozvánky + připojení domácnosti po přihlášení | Náhled `dry_run`, duplicitní e-mail, připojení jen ověřeným e-mailem. |
| 10 | Studio most `/api/aktivity-studio` + obrazovky Přihlášky a Platby | Token: prošlý, cizí `aud`, neznámý uživatel = 403. Trenér nevidí cizí skupinu. |
| 11 | Docházka (`/studio/dochazka`), omluvy, náhrady, kredity | Jednotkové: hranice 2 h, propadnutí kreditu, souběh náhrad. Offline fronta: stejné `client_mark_id` dvakrát, starší záznam nepřepíše novější. Ruční test na iPhonu (`valecms devices`) s vypnutou sítí. |
| 12 | Joby + e-maily (registr šablon ve storefrontu) | Každý job dvakrát po sobě = jeden e-mail (klíče). Náhledy šablon v administraci e-mailů. |
| 13 | Pojišťovny: programy, potvrzení `vzp` + `generic`, lhůty, `org_form` | Jednotkové: výpočet posledního dne pro každou pojišťovnu ze seedu. Vizuální kontrola PDF proti vzoru VZP. |
| 14 | Fio párování | Maketa výpisu: přesná shoda, jiná částka, bez VS, duplicitní pohyb. |
| 15 | GDPR: export, výmaz, retence, audit čtení zdraví | Po výmazu zůstanou doklady s `facts`, osobní údaje zmizí. |

---

## 15. Co storefront FOM čeká od backendu mimo aktivity

Prošel jsem celý `fom-web+eshop/storefront/src` proti `ValeEcom-v2/storefront/src`. Obsahem se liší
79 souborů (dalších asi 170 jen konci řádků CRLF / LF), 25 složek a souborů je jen ve FOM. Šablona
má navíc kurzy, výrobu a „o mně“, které FOM vypustil. Většina rozdílů je nový vzhled nad stejnými daty (`FomCart`,
`FomCheckout`, `FomStore`, `FomProduct`, `FomResult` volají tytéž `@lib/data/*` jako šablona).
Tohle jsou schopnosti, které FOM potřebuje a šablonový backend je nemá nebo je má jinak:

| # | Co | Kde ve FOM | Dnes | Potřeba |
|---|---|---|---|---|
| A1 | **Aktivity** | `FomAccount/*`, `FomChrome/activities.ts`, `ActivityDialog`, `home/Activities` | ukázka | tento dokument |
| A2 | **Aktuality (blog)** | `lib/data/news.ts` („ZATÍM ZKUŠEBNÍ DATA V KÓDU“), `app/(main)/aktuality`, `modules/blog`, `app/sitemap.ts` | natvrdo | typ blogu ValeCMS (`module/blog`, už ve 2.1.0-alpha.0). Backend obchodu nic. |
| A3 | **Strukturovaný kontakt** | `modules/support/ContactForm/submit.ts` + `prefill.ts` (témata Kroužky a tréninky / Tábory / Platby a pojišťovny…) | `POST /store/contact` s tématem, předmětem a číslem objednávky **vloženými do textu zprávy** | buď `/store/contact` rozšířit o `topic`, `subject`, `order`, `activity` (a směrovat dotazy na aktivity jinam než na e-shop), nebo formulář ValeCMS (`defineForm` + Zprávy s odpověďmi). Přihlášky na aktivity přes kontaktní formulář skončí (A1). |
| A4 | **Firemní fakturace (IČO)** | Nastavení: `customer.metadata.ico`, „faktury na firmu (FKSP)“ | uloží se, nic ho nečte | aktivity: `billing_mode=company` (§6.7). E-shop by ho měl brát do faktury iDokladu, ověřit. |
| A5 | **Smazání účtu včetně aktivit** | `settings/index.tsx` → `deleteAccount` | maže jen Medusu | `DELETE /store/activities/household` před smazáním (§5) |
| A6 | **Odkazy v e-mailech bez kódu země** | `middleware.ts` + `lib/util/shop-path.ts`: `/cz/…` → 308 na `/…` | backend skládá `/cz/…` (`backend/src/lib/storefront-url.ts`) | přepínač `STOREFRONT_COUNTRY_IN_PATH=0` pro `storefront-url` (Medusa i Rust), jinak každý odkaz z e-mailu přesměrovává |
| A7 | **Staré adresy produktů aktivit** | `lib/seo/legacy-wordpress.ts`: `/produkt/<slug>` → `LEGACY_PRODUCTS` nebo `/store` | `/produkt/parkourovy-krouzek/` a tábory spadnou na **`/store`** | doplnit mapu: kroužek → `/#aktivita-krouzky`, tábory → `/#aktivita-tabory` |
| A8 | **Předváděcí backend** | `storefront/demo/mock-backend.mjs`, `serve.mjs` (Store API bez DB) | jen katalog a košík | přidat `/store/activities/*` z ukázky Novákových, ať ukázka klientovi funguje i v účtu |
| A9 | **Sponzoři, tisk, tým** | `home/Proof/data.ts` („sponzoři ještě nejsou ve Studiu“), `home/Team/data.ts` | bloky Studia, prázdné = „ukázka“ | jen obsah ve Studiu, backend nic |
| A10 | **Recenze klubu** | `lib/data/club-reviews.ts` (`reviews: true`) | čte schválené ze Studia | jak je rodiče píší: ověřit veřejné odeslání recenze ValeCMS. Případně po táboře poslat e-mail „ohodnoťte“ (šablona `activity-review-request`, později). |
| A11 | **Analytika obchodu** | ani FOM, ani šablona nevolají `trackCart` / `trackCheckout` / `trackOrder` (`@c3studium/valecms/insight`). Subscriber `valecms-order` v backendu není. | Studio → Statistiky → Obchod nemá data | zapojit podle `SYSTEMY.md` („E-shop (Medusa)“), u aktivit událost „přihláška“ a „platba“ |
| A12 | **Hledání aktivit** | `FomChrome/Search.tsx` (Enter na „Tábory“ otevře okno aktivity) | podle klíčových slov v kódu | z `GET /store/activities/offer` (názvy skupin a turnusů) |
| A13 | **Stav „ověřený e-mail“** | `account/layout.tsx` → `customer.metadata.email_verified` | existuje v šabloně | aktivity připojují importované domácnosti **jen** k ověřenému e-mailu |

FOM je naopak **pozadu za šablonou** v několika opravách. Stojí za to je stáhnout, než
FOM poběží ostře: proxy `/api/obchod/[...path]` vrací u 204 tělo (šablona to opravila 2. 12.,
záznam souhlasu s cookies jinak padá na 500) a backend nemá `lib/verify-customer-password.ts`
(v šabloně zatím necommitnuté). Backend FOM má navíc zapnutý modul kurzů Medusy, který storefront
FOM už nepoužívá (stránky kurzů vypustil). Vypnout přepínačem `courses_enabled: false` v
nastavení obchodu (`lib/courses-enabled.ts`), jinak jdou rezervace kurzů dál přes API.

## 16. Změny ve FOM, které stojí za převzetí do šablony

| Soubor (FOM `storefront/src/…`) | Proč |
|---|---|
| `lib/data/products.ts` | Odstraněné ladicí `console.log("Headers:", headers)` a `"Next options:"`. Šablona vypisuje hlavičky (s publishable key) do logu u každého výpisu produktů. |
| `lib/util/viewport-guard.ts` | Posluchač `scroll` běží jen při zvedání lišty a klávesnici. Dřív četl `innerHeight` v každém snímku i na počítači a vynucoval rozvržení. |
| `lib/helpers/lenis.ts` (+ `use-scroll-lock.ts`, `scrollWithLenis.ts`) | Lenis ≥ 1.3 si bere `window.lenis` pro sebe. Šablona na `window.lenis` spoléhá a rozbije se, jakmile Lenis přidá. |
| `lib/util/shop-path.ts` + `middleware.ts` (jeden trh, adresy bez `/cz`) | Pro jednojazyčné české obchody (většina klientů) jako volba šablony. Middleware se přitom nemusí ptát backendu na regiony. |
| `lib/util/theme.ts` (+ `FomChrome/ThemeSwitch.tsx`) | Světlý / tmavý vzhled se skriptem před prvním vykreslením (bez probliknutí) |
| `lib/util/css-length.ts` | Délka z CSS proměnné i pro `calc()`, `max()` a `svh` (parseFloat dával `NaN`) |
| `modules/account/FomAccount/` (vzor `Shell` + `context` + `useArea`, sekce jako skutečné routy pod jedním layoutem, `demo-session.ts`) | Stav účtu přežije přechody mezi sekcemi. Předváděcí účet za `NEXT_PUBLIC_DEMO` se hodí k prodeji šablony. Rodinný účet (děti, souhlasy, tréninky, platby) je obecná část pro kurzy a kroužky. |
| `modules/layout/FomChrome/activities.ts` + `ActivityDialog.tsx` | Obecný prohlížeč nabídky: týdenní skupiny, kalendář termínů, nabídka na poptávku, měsíční mřížka, slova pro volná místa. Po napojení na `/store/activities/offer` poslouží šabloně pro kurzy i kroužky. |
| `modules/support/ContactForm/prefill.ts` | Předvyplnění tématu a předmětu z adresy (`?tema=`, `?aktivita=`, `?termin=`) |
| `lib/data/club-reviews.ts` + `reviews: true` | Recenze firmy (ne výrobku) ze Studia s frontou ke schválení. Šablona má `reviews: false`. |
| `modules/checkout/FomCheckout/data.ts` (a `FomCart`) | Data pokladny jedním serverovým voláním, oddělená od vykreslení. Pokladna se pak dá převléct pro dalšího klienta bez sahání do logiky. |
| `modules/common/FomNotFound` | Jedna stránka „nenalezeno“ pro všechny skupiny rout (web, košík, pokladny) s textem ze Studia |
| `providers/PerformanceProvider.tsx`, `motion/tier.ts`, `lib/hooks/use-shaders-enabled.ts` | Jedno místo, které rozhoduje, kolik efektů zařízení unese (GPU, jádra, šetřič dat, hlídač). Má smysl, až šablona dostane pohyb. |
| `storefront/demo/` (`mock-backend.mjs`, `serve.mjs`, `catalog.mjs`) | Ukázka webu klientovi bez databáze a bez závislostí |
| `package.json`: `@c3studium/valecms` 2.1.0-alpha.0 | Šablona je na 2.0.0-beta.25. Analytika, SEO stránek, stránky ze souborů, `defineComponent`. |

Úklid ve FOM: v kořeni `storefront/` jsou prázdné soubory z rozbitých příkazů
(`Number(c.hasAttribute('data-fom-off'))).join('')`, `b.offsetParent).click()`,
`x.getAttribute('href')`, `{}`). V šabloně se totéž už jednou uklízelo.

---

## 17. Co je ve storefrontu překvapivé nebo chybné

1. **Děti skutečných účtů jsou v `localStorage` pod jedním klíčem.** `Shell` dává skutečnému
   účtu `emptyAccountData` a `useArea` ukládá změny pod `fom-acc-st:${user.mode}`, tedy
   `fom-acc-st:real` **pro všechny skutečné účty v prohlížeči**. Přidané děti (se zdravotní
   poznámkou) se po odhlášení a přihlášení jiného rodiče na stejném počítači ukážou jemu.
   Data navíc nikdy neodejdou na server. Než bude API, mělo by přidávání dětí u skutečného účtu
   být vypnuté.
2. **VS se odvozuje z čísla předpisu** (`no.replace(/\D/g, "")`). `P-2027-018` a `T-2027-018`
   dají stejný VS, `T-2027-004A` (záloha) a `T-2027-004B` (doplatek) taky (`2027004`). → R5.
3. **Dvě kódování dnů v týdnu**: účet `Slot.d` má `0 = neděle` (JS `getDay`), veřejná nabídka
   `Weekday` má `0 = pondělí`. → v DB ISO, převod v serializaci.
4. **Ukázková data neodpovídají skutečnosti**: IČO „22 81 61 23“ (skutečné 06262112), účet
   „2400123456/2010“ (skutečný 2501267570/2010), skupiny v Praze, Teens a Open tréninky,
   kroužek „ZŠ J. K. Tyla“ v pondělí za 1900 Kč (skutečně ZŠ Edvarda Beneše, středa a čtvrtek,
   2000 / 3700 Kč za pololetí), tábory 3900 / 6900 Kč (skutečně 4500 / 7500 Kč).
5. **Tři různé zálohy a storna**: okno tábora „Záloha 1 000 Kč drží místo“, FAQ „víc než 30 dní
   předem vrátíme vše kromě zálohy 500 Kč“, demo předpis záloha 2000 Kč a web 80 / 60 / 30 %.
   → O1.
6. **Pojišťovny v ukázce**: VZP 500 Kč (skutečně až 2000 Kč). ČPZP, ZPŠ a RBP „chtějí vlastní
   formulář pojišťovny“ (ČPZP i ZPŠ ve skutečnosti berou doklad o úhradě a formulář ZPŠ
   vyplňuje rodič). „Pojišťovna přispívá jednou za kalendářní rok“ (`requestThisYear`), ale VZP
   dovoluje dvě žádosti nad 1000 Kč. → §11.
7. **`paidTill`** v `useArea` bere **první** zaplacený předpis s `extends` (`find`), ne
   nejpozdější. Se dvěma zaplacenými pololetími ukáže špatné datum. Backend posílá hotové
   `paidTill`.
8. **Přihláška na aktivitu je kontaktní formulář** (`signUpHref` → `/podpora?aktivita=…`) a
   „volná místa jsou orientační“. Nic se nerezervuje.
9. **Staré adresy produktů kroužku a táborů** z WordPressu vedou na `/store` (A7).
10. **Úkoly na Přehledu jsou natvrdo** (`t1`…`t4` včetně „Zaplať členský příspěvek 300 Kč“ a
    „Nahraj posudek“), stejně jako „Souhlas s focením … podepsáno 2. 9.“.
11. **E-mailová služba storefrontu** (`/api/internal/email/send`), na kterou se modul
    odkazuje, je zatím jen ve worktree `rs/emails` šablony. Ve FOM není. FOM ji musí převzít,
    než aktivity začnou posílat poštu.
12. **`migrate.rs`** nad sdílenou DB nepustí žádnou migraci Rustu (R6, §3.4).

---

## 18. Otevřené otázky pro majitele

| # | Otázka | Proč na ní záleží |
|---|---|---|
| O1 | **Storno a záloha táborů**: znamená „2 týdny před – 80 % poplatku“, že si spolek nechá 80 %, nebo že vrátí 80 %? Co platí víc než 2 týdny předem? Jaká je záloha (web 1000, FAQ 500, demo 2000 Kč), nebo se platí celé? Drží předregistrace místo, a do kdy? | `act_cancellation_tier`, `deposit_minor`, `prereg_mode` |
| O2 | **Kroužek v průběhu**: nástup v půli pololetí za plnou cenu, nebo poměrně? Odhlášení („jen ze závažných důvodů“) s vratkou poměrnou, nebo bez? Zrušený trénink ze strany spolku dává náhradu všem? | předpisy, vratky, kredity |
| O3 | **Členský příspěvek spolku** (v ukázce 300 Kč za rodinu a rok): vybírá se? Jsou děti členy spolku? Kdo je „člen“ pro slevu na tábor, každé dítě s kroužkem v sezóně? | předpis `membership`, sleva, potvrzení „členství v oddíle“ pro pojišťovny |
| O4 | **Slevy**: kolik je sleva člena na tábory? Je sourozenecká sleva (kroužek, tábor)? | `act_discount_rule` |
| O5 | **Peníze a doklady**: má spolek už smlouvu s ComGate pro aktivity (merchant ID, testovací přístup)? Smí se k účtu Fio 2501267570/2010 vydat token API jen pro čtení? Doklady vlastním číslováním v systému, nebo vede spolek účetnictví v programu (iDoklad, Pohoda…), kam mají jít? | profil `activities`, `DocumentIssuer` |
| O6 | **Pojišťovny**: u kterých pojišťoven jsou děti nejčastěji (podle toho pořadí šablon)? Kdo podepisuje potvrzení (statutár, jméno) a smí se použít naskenovaný podpis a razítko? | šablony, `signer_name`, obrázky |
| O7 | **Trenéři**: budou docházku zapisovat všichni 4? Mají na telefonu vidět zdravotní poznámky a telefony rodičů? Kolik dětí na trenéra (FAQ: max 12)? | role, soupiska, kapacita |
| O8 | **Zkušební lekce**: rezervovat online na konkrétní den (kolik na trénink), nebo „prostě přijď“? Smí ji objednat i host bez účtu? | `trial_seats`, veřejný endpoint |
| O9 | **Převod dnešních členů 2026/27**: importovat z objednávek Woo + papírových přihlášek (kdo připraví tabulku), nebo nechat rodiče na 2. pololetí přihlásit znovu online? Totéž pro předregistrace Štědronín 2027. | krok 9, termín 1a |

---

## Zdroje

**Zdravotní pojišťovny**

- VZP, děti, pohybové aktivity 2026: https://www.vzp.cz/pojistenci/vyhody-a-prispevky/odmena-za-prevenci/pohyb-a-dentalni-hygiena/deti
- VZP, podmínky čerpání 2026 (náležitosti dokladu, lhůty): https://www.vzp.cz/pojistenci/vyhody-a-prispevky/podminky
- VZP, vzor „Potvrzení o úhradě pravidelné pohybové/sportovní aktivity“: https://media.vzpstatic.cz/media/Default/formulare/potvrzeni-o-uhrade-pravidelne-pohybove-sportovni-aktivity.pdf
- VZP, Fond prevence 2027 (tisková zpráva 1. 10. 2026): https://www.vzp.cz/o-nas/aktuality/fond-prevence-vzp-2027-pro-klienty-je-pripraveno-temer-2-6-miliardy-korun
- VoZP, přehled a lhůty: https://www.vozp.cz/ · příspěvky pro děti: https://www.vozp.cz/prispevky-na-prevenci-pro-deti
- ČPZP, preventivní programy 2026 (náležitosti dokladu, kanály, lhůty): https://www.cpzp.cz/programy · děti: https://www.cpzp.cz/preventivni-programy/1
- OZP, benefity 2026 (kupón 6–14 let, VITAKARTA): https://www.ozp.cz/benefity · https://www.ozp.cz/benefity/kupon-na-sportovni-aktivity
- ZPŠ, Žádost o příspěvek na zdravotní programy 2026 (podmínky, lhůty): https://www.zpskoda.cz/sites/default/files/form26_programy_interactive.pdf
- ZPŠ, SPORT junior 800 Kč (sekundární): https://www.skrblik.cz/finance/pojisteni/zdravotni/pojistovna-skoda/
- ZP MV ČR, leták Bonusy 2026: https://www.zpmvcr.cz/sites/www.zpmvcr.cz/files/casopis/Letak_FP_2026_1Q_brezen_web.pdf
- RBP, dokumenty programů (2026 dětský program nepotvrzen): https://www.rbp213.cz/systemfiles/file/1785739756nekou-sportuji-obecn-informace.docx · sekundární přehled: https://energozrouti.cz/clanek/jak-ziskat-prispevek-na-detske-krouzky

**FOM**

- Web a produkty WordPressu: `fom-web+eshop/import/familyofmove/web/{pages,products}.json` (staženo 4. 12. 2026)

**Kód**

- Storefront FOM: `fom-web+eshop/storefront/src`
- Šablona: `ValeEcom-v2/storefront/src`, `ValeEcom-v2/backend/src/modules/{course,comgate}`, `docs/kurzy-system.md`
- ValeCMS: `valecms` (2.1.0-alpha.0, pracovní strom s `src/studio/views/shop/*`)
- Smlouva e-mailové služby: `ValeEcom-v2-wt/emails/storefront/src/lib/email/http.ts`, `backend-rs/src/email.rs`
