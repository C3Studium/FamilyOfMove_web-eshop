# Celý test 1:1 — Rust proti Meduse

Běh: 2026-12-07 09:42 UTC · 20 min · `node backend-rs/tools/full-test/run.mjs`

Vygenerováno skriptem — needitovat ručně (přepíše se dalším během).

## Souhrn

- **Schéma:** backend-rs migrate vs. medusa db:migrate — shodné
- **Srovnání (A Medusa / B Rust bez Medusy):** kroky příběhu 147/150 shodně; 0 rozdílů, 0 chybí Medusa, 3 záměrných odchylek, 0 přesunuto do Studia
- **Joby:** 37/37 shodně; 0 rozdílů, 0 jen v Meduse, 0 přesunuto do Studia
  - DB „po objednávce hosta (ComGate)“: 178/178 tabulek shodně; mock shodně
  - DB „po košících hosta (zrušeno, částka, Zásilkovna, zahraničí)“: 178/178 tabulek shodně; mock shodně
  - DB „po objednávkách zákazníka“: 178/178 tabulek shodně; mock shodně
  - DB „po akcích zákazníka“: 178/178 tabulek shodně; mock shodně
  - DB „po akcích adminu“: 178/178 tabulek shodně; mock shodně
  - DB „po jobech (závěrečný stav)“: 178/178 tabulek shodně; mock shodně
  - DB „po záměrné odchylce (Medusa: objednávka s nedoplatkem navíc)“: 160/178 tabulek shodně (rozdíl: activity_event ≈, capture ≈, cart ≈, merchant_order_state ≈, notification ≈, order ≈, order_address ≈, order_cart ≈, order_item ≈, order_line_item ≈, order_payment_collection ≈, order_shipping ≈, order_shipping_method ≈, order_summary ≈, order_transaction ≈, payment ≈, payment_collection ≈, payment_session ≈); mock 13 jen A / 0 jen B
- **Rust sám — příběh:** 152/152 požadavků prošlo; 0 „Medusa chybí“, 0 jiná chyba, 0 přesunuto do Studia → příběh dokončen bez Medusy
- **Rust sám — joby:** 37/37 doběhly, 0 jen v Meduse, 0 chyba
- **Storefront nad Rustem:** 11/11 kroků prošlo; e-mailů v outboxu 5
- **Admin bez Medusy:** 139 stránek, 3268 volání; selže 0 požadavků na 0 routách; přesunuto do Studia 3 rout

## 1. Čistý začátek

| | Krok | Poznámka |
|---|---|---|
| ✓ | medusa db:migrate | 82 s |
| ✓ | pnpm seed (seed.ts) | 11 s |
| ✓ | místní admin | admin@localhost.test |
| ✓ | testovací katalog (engine-diff/catalog.mjs, 60 výrobků) | 7 s |
| ✓ | doprava (ČP 4 druhy, zahraničí, Zásilkovna), sleva u výrobku, 3 poukazy, 2 kódy, 2 termíny kurzů |  |
| ✓ | kopie eshop_full_medusa, eshop_full_rust, eshop_full_alone (TEMPLATE eshop_full_seed) |  |
| ✓ | backend-rs migrate (prázdná DB) | Použito: 0001_medusa_baseline, 0002_reference_data |
| ✓ | backend-rs check nad eshop_full_seed | Schéma Medusy 2.18.0: tabulek čekám 182, v databázi 182 (navíc vlastních 0), migrací Medusy 234/234 · Schéma OK |
| ✓ | backend-rs check nad eshop_full_rsmig | Schéma Medusy 2.18.0: tabulek čekám 182, v databázi 183 (navíc vlastních 1), migrací Medusy 234/234 · Schéma OK |
| ✓ | schéma: Medusa db:migrate = backend-rs migrate | tabulky, sloupce, typy, NULL, výchozí hodnoty, indexy, omezení |

## 2. Srovnání: Medusa :9351 ↔ Rust :9352 (bez Medusy)

| | Krok | Poznámka |
|---|---|---|
| ✓ | DB „po objednávce hosta (ComGate)“: 178/178 tabulek shodně |  |
| ✓ | mock „po objednávce hosta (ComGate)“: A 18 / B 18 volání |  |
| ✓ | DB „po košících hosta (zrušeno, částka, Zásilkovna, zahraničí)“: 178/178 tabulek shodně | + 2 měkce smazaných odkazů po kompenzaci Medusy |
| ✓ | mock „po košících hosta (zrušeno, částka, Zásilkovna, zahraničí)“: A 35 / B 35 volání |  |
| ✓ | DB „po objednávkách zákazníka“: 178/178 tabulek shodně | + 2 měkce smazaných odkazů po kompenzaci Medusy |
| ✓ | mock „po objednávkách zákazníka“: A 25 / B 25 volání |  |
| ✓ | DB „po akcích zákazníka“: 178/178 tabulek shodně | + 2 měkce smazaných odkazů po kompenzaci Medusy |
| ✓ | mock „po akcích zákazníka“: A 13 / B 13 volání |  |
| ✓ | DB „po akcích adminu“: 178/178 tabulek shodně | + 2 měkce smazaných odkazů po kompenzaci Medusy |
| ✓ | mock „po akcích adminu“: A 28 / B 28 volání |  |
| ✓ | DB „po jobech (závěrečný stav)“: 178/178 tabulek shodně | + 2 měkce smazaných odkazů po kompenzaci Medusy |
| ✓ | mock „po jobech (závěrečný stav)“: A 13 / B 13 volání |  |
| ✓ | DB „po záměrné odchylce (Medusa: objednávka s nedoplatkem navíc)“: 160/178 tabulek shodně (18 jen následkem záměrné odchylky) | activity_event ≈ (A 332/B 329), capture ≈ (A 7/B 6), cart ≈ (A 8/B 8), merchant_order_state ≈ (A 7/B 6), notification ≈ (A 77/B 74), order ≈ (A 7/B 6), order_address ≈ (A 14/B 12), order_cart ≈ (A 8/B 6), order_item ≈ (A 58/B 56), order_line_item ≈ (A 21/B 19), order_payment_collection ≈ (A 9/B 7), order_shipping ≈ (A 17/B 16), order_shipping_method ≈ (A 7/B 6), order_summary ≈ (A 17/B 16) · + 2 měkce smazaných odkazů po kompenzaci Medusy · ≈ ComGate: ověřená cena musí sedět s relací (Medusa zachytí i nedoplatek a založí objednávku) |
| ✓ | mock „po záměrné odchylce (Medusa: objednávka s nedoplatkem navíc)“: A 15 / B 2 volání (≈ záměrná odchylka) | jen A: GET /ext/api.idoklad.cz/v3/IssuedInvoices/Default ×1, GET /ext/payments.comgate.cz/v2.0/payment/transId/<trans#223>.json ×1, GET /ext/api.idoklad.cz/v3/Reports/IssuedInvoice/7001/Pdf ×1, PUT /ext/api.idoklad.cz/v3/IssuedDocumentPayments/FullyPay/7001 ×1, GET /ext/api.idoklad.cz/v3/Countries ×1, GET /ext/api.idoklad.cz/v3/Contacts ×1, HEAD /ext/admin.obchod.test/admin/soubory ×2, GET /ext/api.idoklad.cz/v3/PaymentOptions ×1, POST /ext/api.idoklad.cz/v3/IssuedInvoices ×1, POST /ext/api.idoklad.cz/v3/Contacts ×1, POST /api/internal/email/send ×2 |
| ✓ | kroky příběhu: 147/150 shodně | rozdíl 0, chybí Medusa 0, záměrné odchylky 3, přesunuto do Studia 0 |
| ✓ | joby: 37/37 shodně | rozdíl 0, jen v Meduse 0 |

## 3a. Rust sám (:9353) — týž příběh

| | Krok | Poznámka |
|---|---|---|
| ✓ | požadavků příběhu: 152, bez Medusy prošlo 152 | chybí Medusa 0 (404/503/502), jiná chyba 5xx 0, přesunuto do Studia 0 |
| ✓ | joby: 37/37 doběhly v Rustu | jen v Meduse 0, chyba 0 |
| ✓ | příběh dokončen bez Medusy | ano |

## 3b. Storefront :8150 nad Rustem bez Medusy (Playwright)

| | Krok | Poznámka |
|---|---|---|
| ✓ | next build (vlastní NEXT_DIST_DIR) | 106 s |
| ✓ | storefront běží (next start) |  |
| ✓ | domovská stránka | Demo Shop (15.7 s) |
| ✓ | kategorie | undefined — 15 odkazů na výrobky (15.6 s) |
| ✓ | výrobek → do košíku | přidáno (200) (30.6 s) |
| ✓ | košík | Miska v košíku (15.5 s) |
| ✓ | pokladna: adresa, osobní odběr, platba při vyzvednutí | osobní odběr: address → delivery → note → payment → review (81.5 s) |
| ✓ | objednat → potvrzení | /cz/order/order_01M97YSM515KMR292MFBNR3VPA/confirmed (16.6 s) |
| ✓ | výrobek ve slevě → do košíku | přidáno (200) (30.3 s) |
| ✓ | pokladna: Česká pošta, ComGate | ComGate: address → delivery → note → payment → review (84 s) |
| ✓ | zaplatit (mock ComGate) → potvrzení | /cz/order/order_01M97YXMBJ8KNX8XSY559K7JR1/confirmed (17.9 s) |
| ✓ | účet: registrace | /cz/account (62.7 s) |
| ✓ | účet: objednávky | 0 objednávek v účtu (15.3 s) |
| ✓ | e-maily z Rustu přes storefront (EMAIL_DRY_RUN=1): 5 v outboxu | C:\Users\ADMIN\Documents\GitHub\ValeEcom-v2\backend-rs\target\full-test\outbox |
| · | zablokovaná volání prohlížeče ven: 1 hostů | payments.comgate.cz ×3 |

## 3c. Admin /app přes Rust bez Medusy (admin-crawl.mjs)

| | Krok | Poznámka |
|---|---|---|
| ✓ | admin prošel: 139 stránek, 3268 volání API |  |
| ✓ | požadavků adminu, které bez Medusy selžou: 0 (0 rout) | soubory /app vydává mock (přesunuto do Studia); přesunuto do Studia: 3 požadavků na 3 routách |

## Srovnání — podrobně

Značky: ✓ shodně · ✗ rozdíl (nebo Rust bez Medusy routu neumí) · ≈ záměrná odchylka (bezpečnostní oprava, důvod v řádku) · → přesunuto do Studia (newsletter, soubory adminu — není selhání)

| | Fáze | Krok | A | B | První rozdíl |
|---|---|---|---|---|---|
| ✓ | Host: katalog a hledání | regiony | 200 | 200 |  |
| ✓ | Host: katalog a hledání | kategorie | 200 | 200 |  |
| ✓ | Host: katalog a hledání | kolekce | 200 | 200 |  |
| ✓ | Host: katalog a hledání | výpis výrobků (ceny, sklad) | 200 | 200 |  |
| ✓ | Host: katalog a hledání | detail výrobku ve slevě | 200 | 200 |  |
| ✓ | Host: katalog a hledání | detail zakázkového výrobku | 200 | 200 |  |
| ✓ | Host: katalog a hledání | hledání „miska“ | 200 | 200 |  |
| ✓ | Host: katalog a hledání | stav obchodu | 200 | 200 |  |
| ✓ | Host: katalog a hledání | texty obchodu | 200 | 200 |  |
| ✓ | Host: katalog a hledání | právní údaje | 200 | 200 |  |
| ✓ | Host: katalog a hledání | historie ceny (§ 12a) | 200 | 200 |  |
| ✓ | Host: katalog a hledání | termíny kurzů | 200 | 200 |  |
| ✓ | Host: katalog a hledání | profil zakázky výrobku (zakázkový / běžný) | 200,200 | 200,200 |  |
| ✓ | Host: katalog a hledání | platební metody ComGate | 200 | 200 |  |
| ✓ | Host: katalog a hledání | souhlas s cookies (deník souhlasů) | 204 | 204 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: nový košík | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: přidat sale ×1 | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: přidat regular ×2 | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: poukaz 300 Kč | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: košík (balné, sleva, poukaz) | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: e-mail a adresa | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: volby dopravy | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: doprava cp-address | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: poskytovatelé plateb | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: platební kolekce | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: platba pp_comgate_comgate | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: ComGate hlásí PAID | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: oznámení ComGate PAID | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: stav platby | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: dokončit (po oznámení) | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: objednávka z košíku (po oznámení) | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: objednávka (host) | 200 | 200 |  |
| ✓ | Host: košík → ComGate zaplaceno | G: samoobsluha (token) | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: nový košík | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: přidat cat1 ×1 | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: e-mail a adresa | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: doprava balikovna | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: platební kolekce | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: platba pp_comgate_comgate | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: ComGate hlásí CANCELLED | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: oznámení ComGate CANCELLED | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: dokončit po zrušení | 400 | 400 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | X: stav platby | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: nový košík | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: přidat cat2 ×1 | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: e-mail a adresa | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: doprava packeta_pickup | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: platební kolekce | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: platba pp_comgate_comgate | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: ComGate hlásí PAID | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | Z: dokončit (zaplaceno) | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: nový košík | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: přidat regular ×1 | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: e-mail a adresa | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: volby dopravy SK | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: výpočet ceny do zahraničí | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: doprava cp-international | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: platební kolekce | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: platba pp_comgate_comgate | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: ComGate hlásí PAID | 200 | 200 |  |
| ✓ | Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí | I: dokončit (EUR, zaplaceno) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | registrace (identita) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | registrace (zákazník) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | přihlášení | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | můj účet | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | účet: profilová fotka | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | účet: oblíbené (bez seznamu) | 404 | 404 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | nová adresa | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: nový košík | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: přidat regular ×1 | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: přidat cat1 ×1 | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: e-mail a adresa | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: doprava cp-address | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: volba dobírky | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: platební kolekce | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: platba pp_dobirka_ceska-posta | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: dokončit (dobírka) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: nový košík | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: přidat sale ×1 | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: e-mail a adresa | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: doprava personal-pickup | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: platební kolekce | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: platba pp_osobni-odber_pickup | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: dokončit (osobní odběr) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: nový košík | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: přidat mto ×1 | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: přidat regular ×1 | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: e-mail a adresa | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: doprava cp-address | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: platba zakázky (záloha) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: platba pp_comgate_comgate | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: ComGate hlásí PAID | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: oznámení ComGate PAID | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: objednávka z košíku (po oznámení) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | moje objednávky | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: detail objednávky | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: samoobsluha (token) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: položky pro úpravu | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: úprava objednávky — doběrečné (odmítnuto) | 400 | 400 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: úprava objednávky — náhled | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | D: úprava objednávky — uložit | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: položky | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: samoobsluha (token) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: reklamace | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | P: žádosti objednávky | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | Z: odstoupení (formulář) | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: poznámka k zakázce | 201 | 201 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: dorovnání doplatku (nic otevřeného) | 200,200 | 200,200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | M: deník zakázky | 200 | 200 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | kurz: čekací listina | 201 | 201 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | kurz: rezervace (platba na místě) | 201 | 201 |  |
| ✓ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | kurz: potvrzení rezervace | 400 | 400 |  |
| ≈ | Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz | kurz: moje rezervace | 200 | 200 | Rezervace hosta se k účtu páruje podle e-mailu jen u ověřeného e-mailu (Medusa i neověřený → cizí rezervace) |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | admin přihlášení | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | seznam objednávek | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | hledání objednávek (e-mail) | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | Denní práce (seznam) | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | P: detail objednávky | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | P: fáze „Připravujeme“ | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | P: zaplaceno při vyzvednutí | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | P: vyzvednuto | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | D: fáze „K odeslání“ | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | D: štítek ČP (podání) | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | D: štítek ČP (čtení) | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | D: předáno dopravci | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | D: dobírka zaplacena | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | G: platby objednávky | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | G: vrátit 100 Kč | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | žádosti o vrácení / reklamace | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | P: detail žádosti | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | P: schválit reklamaci (výměna) | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | P: detail žádosti po schválení | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | žádosti — všechny stavy | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | výrobek: úprava | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | výrobek: cena varianty | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | výrobek: sklad | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | slevový kód: založit | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | nastavení obchodu | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | poukazy (admin) | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | štítky mimo obchod (admin) | 200 | 200 |  |
| ✓ | Admin: objednávky, platby, expedice, vratky, katalog | kurzy (admin) | 200 | 200 |  |
| ✓ | Záměrná odchylka: ComGate hlásí jinou částku | W: nový košík | 200 | 200 |  |
| ✓ | Záměrná odchylka: ComGate hlásí jinou částku | W: přidat cat1 ×1 | 200 | 200 |  |
| ✓ | Záměrná odchylka: ComGate hlásí jinou částku | W: e-mail a adresa | 200 | 200 |  |
| ✓ | Záměrná odchylka: ComGate hlásí jinou částku | W: doprava cp-address | 200 | 200 |  |
| ✓ | Záměrná odchylka: ComGate hlásí jinou částku | W: platební kolekce | 200 | 200 |  |
| ✓ | Záměrná odchylka: ComGate hlásí jinou částku | W: platba pp_comgate_comgate | 200 | 200 |  |
| ✓ | Záměrná odchylka: ComGate hlásí jinou částku | W: ComGate hlásí PAID (100) | 200 | 200 |  |
| ≈ | Záměrná odchylka: ComGate hlásí jinou částku | W: oznámení PAID s jinou částkou | 200 | 400 | ComGate: ověřená cena musí sedět s relací (Medusa zachytí i nedoplatek) |
| ≈ | Záměrná odchylka: ComGate hlásí jinou částku | W: objednávka z košíku (po oznámení) | 200 | 200 | ComGate: ověřená cena musí sedět s relací (Medusa zachytí i nedoplatek) |

### Kontrolní body

**po objednávce hosta (ComGate)** — DB 178/178 tabulek shodně; mock A 18 / B 18 volání

**po košících hosta (zrušeno, částka, Zásilkovna, zahraničí)** — DB 178/178 tabulek shodně (+ 2 měkce smazaných odkazů po kompenzaci Medusy, nesrovnává se); mock A 35 / B 35 volání

**po objednávkách zákazníka** — DB 178/178 tabulek shodně (+ 2 měkce smazaných odkazů po kompenzaci Medusy, nesrovnává se); mock A 25 / B 25 volání

**po akcích zákazníka** — DB 178/178 tabulek shodně (+ 2 měkce smazaných odkazů po kompenzaci Medusy, nesrovnává se); mock A 13 / B 13 volání

**po akcích adminu** — DB 178/178 tabulek shodně (+ 2 měkce smazaných odkazů po kompenzaci Medusy, nesrovnává se); mock A 28 / B 28 volání

**po jobech (závěrečný stav)** — DB 178/178 tabulek shodně (+ 2 měkce smazaných odkazů po kompenzaci Medusy, nesrovnává se); mock A 13 / B 13 volání

**po záměrné odchylce (Medusa: objednávka s nedoplatkem navíc)** — DB 160/178 tabulek shodně (+ 2 měkce smazaných odkazů po kompenzaci Medusy, nesrovnává se); mock A 15 / B 2 volání · ≈ ComGate: ověřená cena musí sedět s relací (Medusa zachytí i nedoplatek a založí objednávku)

| | Tabulka | řádků A | řádků B | jen A | jen B | Proč (nejbližší řádek) |
|---|---|---|---|---|---|---|
| ≈ | activity_event | 332 | 329 | 5 | 2 | action: A="order.placed" B="alarm:ve-fronte"; detail: A=null B={"klic":"mn:hlidkaplatbaPOSThookspaymentppcomgatecomgate-729a16ed16:2026-12-07","popis":"Co selhalo: Platba · POST /hooks/payment/pp_comgate; kind: A="objednavka" B="alarm"; ref_id: A="<order>" B=null |
| ≈ | capture | 7 | 6 | 1 | 0 | jen A 1×: {"amount":1393,"created_at":"<čas>","created_by":null,"deleted_at":null,"id":"<capt>","metadata":null,"payment_id":"<pay>","raw_amount":{"precision":20,"value":"1393"},"updated_at":"<čas>"} |
| ≈ | cart | 8 | 8 | 1 | 1 | completed_at: A="<čas>" B=null |
| ≈ | merchant_order_state | 7 | 6 | 1 | 0 | jen A 1×: {"attention_reason":null,"created_at":"<čas>","deleted_at":null,"id":"<id>","internal_note":null,"order_id":"<order>","requires_attention":false,"stage":"received","stage_changed_at":"<čas>","stage_changed_by":null,"stage_history":[],"updated_at":"<čas>"} |
| ≈ | notification | 77 | 74 | 4 | 1 | data: A={"description":"Jana Nováková · 1 393,00 Kč · 1 položka","title":"Nová zaplacená objednávka #8"} B={"description":"Co selhalo: Platba · POST /hooks/payment/pp_comgate_comgate\nCizí služba: ComGate\nKdy: <datum>\n\nCo je špatně:\nodpověď 40; idempotency_key: A="mn:new-order:<order>" B="mn:hli |
| ≈ | order | 7 | 6 | 1 | 0 | jen A 1×: {"billing_address_id":"<ordaddr>","canceled_at":null,"created_at":"<čas>","currency_code":"czk","custom_display_id":null,"customer_id":"<cus>","deleted_at":null,"display_id":8,"email":"full-mxd341fg-host@obchod.test","id":"<order>","is_draft_order":false,"loca |
| ≈ | order_address | 14 | 12 | 2 | 0 | jen A 2×: {"address_1":"Na Příkopě 1","address_2":null,"city":"Praha","company":null,"country_code":"cz","created_at":"<čas>","customer_id":null,"deleted_at":null,"first_name":"Jana","id":"<ordaddr>","last_name":"Nováková","metadata":null,"phone":"+420777000111","postal |
| ≈ | order_cart | 8 | 6 | 1 | 0 | jen A 1×: {"cart_id":"<cart>","created_at":"<čas>","deleted_at":null,"id":"<ordercart>","order_id":"<order>","updated_at":"<čas>"} |
| ≈ | order_item | 58 | 56 | 2 | 0 | jen A 2×: {"compare_at_unit_price":null,"created_at":"<čas>","deleted_at":null,"delivered_quantity":0,"fulfilled_quantity":0,"id":"<orditem>","item_id":"<ordli>","metadata":{"ship_class":"male","ship_fragile":false,"ship_weight_g":2447},"order_id":"<order>","quantity":1 |
| ≈ | order_line_item | 21 | 19 | 2 | 0 | jen A 2×: {"compare_at_unit_price":2254,"created_at":"<čas>","deleted_at":null,"id":"<ordli>","is_custom_price":false,"is_discountable":true,"is_giftcard":false,"is_tax_inclusive":false,"metadata":{"ship_class":"male","ship_fragile":false,"ship_weight_g":2447},"product_ |
| ≈ | order_payment_collection | 9 | 7 | 1 | 0 | jen A 1×: {"created_at":"<čas>","deleted_at":null,"id":"<ordpay>","order_id":"<order>","payment_collection_id":"<pay_col>","updated_at":"<čas>"} |
| ≈ | order_shipping | 17 | 16 | 1 | 0 | jen A 1×: {"claim_id":null,"created_at":"<čas>","deleted_at":null,"exchange_id":null,"id":"<ordspmv>","order_id":"<order>","return_id":null,"shipping_method_id":"<ordsm>","updated_at":"<čas>","version":1} |
| ≈ | order_shipping_method | 7 | 6 | 1 | 0 | jen A 1×: {"amount":119,"created_at":"<čas>","data":{"service_code":"DR"},"deleted_at":null,"description":null,"id":"<ordsm>","is_custom_amount":false,"is_tax_inclusive":true,"metadata":null,"name":"Česká pošta — na adresu","raw_amount":{"precision":20,"value":"119"},"s |
| ≈ | order_summary | 17 | 16 | 1 | 0 | jen A 1×: {"created_at":"<čas>","deleted_at":null,"id":"<ordsum>","order_id":"<order>","totals":{"accounting_total":1393,"credit_line_total":0,"current_order_total":1393,"original_order_total":1393,"paid_total":1393,"pending_difference":0,"raw_accounting_total":{"precis |
| ≈ | order_transaction | 8 | 7 | 1 | 0 | jen A 1×: {"amount":1393,"claim_id":null,"created_at":"<čas>","currency_code":"czk","deleted_at":null,"exchange_id":null,"id":"<ordtrx>","order_id":"<order>","raw_amount":{"precision":20,"value":"1393"},"reference":"capture","reference_id":"<capt>","return_id":null,"upd |
| ≈ | payment | 8 | 7 | 1 | 0 | jen A 1×: {"amount":1393,"canceled_at":null,"captured_at":"<čas>","created_at":"<čas>","currency_code":"czk","data":{"amount":"1","billing_city":"Praha","billing_postal_code":"11000","billing_street":"Na Příkopě 1","cart_id":"<cart>","country_code":"cz","curr":"CZK","cu |
| ≈ | payment_collection | 9 | 9 | 1 | 1 | authorized_amount: A=1393 B=null; captured_amount: A=1393 B=null; completed_at: A="<čas>" B=null; raw_authorized_amount: A={"precision":20,"value":"1393"} B=null |
| ≈ | payment_session | 9 | 9 | 1 | 1 | authorized_at: A="<čas>" B=null; data: A={"amount":"1","billing_city":"Praha","billing_postal_code":"11000","billing_street":"Na Příkopě 1","cart_id":"<cart>","country_code":"cz","c B={"amount":"1393","billing_city":"Praha","billing_postal_code":"11000","billing_street":"Na Příkopě 1","cart_id":"<ca |

- ≈ volání jen A: GET /ext/api.idoklad.cz/v3/IssuedInvoices/Default ×1, GET /ext/payments.comgate.cz/v2.0/payment/transId/<trans#223>.json ×1, GET /ext/api.idoklad.cz/v3/Reports/IssuedInvoice/7001/Pdf ×1, PUT /ext/api.idoklad.cz/v3/IssuedDocumentPayments/FullyPay/7001 ×1, GET /ext/api.idoklad.cz/v3/Countries ×1, GET /ext/api.idoklad.cz/v3/Contacts ×1, HEAD /ext/admin.obchod.test/admin/soubory ×2, GET /ext/api.idoklad.cz/v3/PaymentOptions ×1, POST /ext/api.idoklad.cz/v3/IssuedInvoices ×1, POST /ext/api.idoklad.cz/v3/Contacts ×1, POST /api/internal/email/send ×2

### Joby

| | Job | A | B | Volání A/B | Rozdíl |
|---|---|---|---|---|---|
| ✓ | abandoned-cart-notification | ok | ok | 0/0 |  |
| ✓ | backfill-inventory-levels | ok | ok | 0/0 |  |
| ✓ | close-finished-sales | ok | ok | 0/0 |  |
| ✓ | cms-heartbeat | ok | ok | 1/1 |  |
| ✓ | course-attendance-sheet | ok | ok | 0/0 |  |
| ✓ | course-awaiting-payment-email | ok | ok | 0/0 |  |
| ✓ | course-reminders | ok | ok | 0/0 |  |
| ✓ | cp-cenik-zive | ok | ok | 0/0 |  |
| ✓ | expire-course-payments | ok | ok | 0/0 |  |
| ✓ | expire-customer-edits | ok | ok | 0/0 |  |
| ✓ | finish-course-terms | ok | ok | 0/0 |  |
| ✓ | check-restock | ok | ok | 0/0 |  |
| ✓ | log-memory | ok | ok | 0/0 |  |
| ✓ | privacy-retention | ok | ok | 0/0 |  |
| ✓ | reconcile-balance-payments | ok | ok | 0/0 |  |
| ✓ | reconcile-course-payments | ok | ok | 0/0 |  |
| ✓ | reconcile-gift-voucher-payments | ok | ok | 0/0 |  |
| ✓ | reconcile-checkout-payments | ok | ok | 0/0 |  |
| ✓ | record-price-history | ok | ok | 0/0 |  |
| ✓ | request-reviews | ok | ok | 0/0 |  |
| ✓ | retire-sold-out-clearance | ok | ok | 0/0 |  |
| ✓ | send-daily-summary | ok | ok | 1/1 |  |
| ✓ | send-provozni-alarmy | ok | ok | 1/1 |  |
| ✓ | send-provozni-souhrn | ok | ok | 4/4 |  |
| ✓ | send-weekly-summary | ok | ok | 1/1 |  |
| ✓ | settle-sold-clearance | ok | ok | 0/0 |  |
| ✓ | srovnani-zarazeni | ok | ok | 0/0 |  |
| ✓ | sync-currency-prices | ok | ok | 1/1 |  |
| ✓ | sync-discountable | ok | ok | 0/0 |  |
| ✓ | sync-vyprodeje | ok | ok | 0/0 |  |
| ✓ | watch-failed-emails | ok | ok | 0/0 |  |
| ✓ | watch-parcel-tracking | ok | ok | 1/1 |  |
| ✓ | watch-price-drops | ok | ok | 0/0 |  |
| ✓ | watch-production-deadlines | ok | ok | 0/0 |  |
| ✓ | watch-provoz | ok | ok | 3/3 |  |
| ✓ | watch-return-deadlines | ok | ok | 0/0 |  |
| ✓ | watch-stock-levels | ok | ok | 1/1 |  |

## Rust sám — podrobně

| | Fáze | Krok | Routa | Stav | Odpověď |
|---|---|---|---|---|---|
| ✓ | | ostatních 152 požadavků prošlo | | | |

| | Job | Výsledek |
|---|---|---|
| ✓ | abandoned-cart-notification | ok |
| ✓ | backfill-inventory-levels | ok |
| ✓ | close-finished-sales | ok |
| ✓ | cms-heartbeat | ok |
| ✓ | course-attendance-sheet | ok |
| ✓ | course-awaiting-payment-email | ok |
| ✓ | course-reminders | ok |
| ✓ | cp-cenik-zive | ok |
| ✓ | expire-course-payments | ok |
| ✓ | expire-customer-edits | ok |
| ✓ | finish-course-terms | ok |
| ✓ | check-restock | ok |
| ✓ | log-memory | ok |
| ✓ | privacy-retention | ok |
| ✓ | reconcile-balance-payments | ok |
| ✓ | reconcile-course-payments | ok |
| ✓ | reconcile-gift-voucher-payments | ok |
| ✓ | reconcile-checkout-payments | ok |
| ✓ | record-price-history | ok |
| ✓ | request-reviews | ok |
| ✓ | retire-sold-out-clearance | ok |
| ✓ | send-daily-summary | ok |
| ✓ | send-provozni-alarmy | ok |
| ✓ | send-provozni-souhrn | ok |
| ✓ | send-weekly-summary | ok |
| ✓ | settle-sold-clearance | ok |
| ✓ | srovnani-zarazeni | ok |
| ✓ | sync-currency-prices | ok |
| ✓ | sync-discountable | ok |
| ✓ | sync-vyprodeje | ok |
| ✓ | watch-failed-emails | ok |
| ✓ | watch-parcel-tracking | ok |
| ✓ | watch-price-drops | ok |
| ✓ | watch-production-deadlines | ok |
| ✓ | watch-provoz | ok |
| ✓ | watch-return-deadlines | ok |
| ✓ | watch-stock-levels | ok |

## Storefront nad Rustem — podrobně

Pozn.: zaseknutá pokladna (přechod Reactu po serverové akci nebo `router.push` nedoběhl, stejně nad Medusou i Rustem) byla vada obchodu: React 19.2 canary v Next 15.5 ztratí ping uvnitř viditelné hranice Suspense z `checkout/loading.tsx`; pokladna ho od 7. 12. 2026 nemá. Záchrana průchodu (F5, přímé načtení) zůstává jako pojistka — počty u kroků pokladny, `--no-recovery` ji vypne. Pokladnu přes API pokrývá příběh (2, 3a).

| | Krok | Poznámka |
|---|---|---|
| ✓ | domovská stránka | Demo Shop |
| ✓ | kategorie | undefined — 15 odkazů na výrobky |
| ✓ | výrobek → do košíku | přidáno (200) |
| ✓ | košík | Miska v košíku |
| ✓ | pokladna: adresa, osobní odběr, platba při vyzvednutí | osobní odběr: address → delivery → note → payment → review |
| ✓ | objednat → potvrzení | /cz/order/order_01M97YSM515KMR292MFBNR3VPA/confirmed |
| ✓ | výrobek ve slevě → do košíku | přidáno (200) |
| ✓ | pokladna: Česká pošta, ComGate | ComGate: address → delivery → note → payment → review |
| ✓ | zaplatit (mock ComGate) → potvrzení | /cz/order/order_01M97YXMBJ8KNX8XSY559K7JR1/confirmed |
| ✓ | účet: registrace | /cz/account |
| ✓ | účet: objednávky | 0 objednávek v účtu |

## Admin bez Medusy — požadavky, které selžou

Žádné.

Přesunuto do Studia (není selhání):

| Routa | Kolikrát |
|---|---|
| `GET /admin/newsletter/campaigns` | 1 |
| `GET /admin/newsletter/drafts` | 1 |
| `GET /admin/newsletter/subscribers` | 1 |

## Routy, které pořád potřebují Medusu

Žádné.

## Přesunuto do Studia — 3 rout

Záměrně mimo Rust i Medusu (newsletter a soubory adminu přebírá ValeCMS Studio) — nepočítá se jako selhání.

| Routa | Kolikrát | Kde |
|---|---|---|
| `GET /admin/newsletter/campaigns` | 1 | admin |
| `GET /admin/newsletter/drafts` | 1 | admin |
| `GET /admin/newsletter/subscribers` | 1 | admin |

