# Admin API — co admin opravdu volá (pokrytí) a co už umí Rust

Díl 8 z `PLAN.md`, část 1: přihlášení správce a všechno, co admin UI **čte**;
část 2: objednávky a vlastní čtení; **část 3: zápisy**; **část 4: zbytek adminu**; **část 5: zápisy
modulů a poslední čtení**; **část 6: poslední zápisy a čtení**; **část 7: poslední čtení a zápisy bez Medusy**
a **část 8: poslední zápisy adminu bez Medusy** (oddíly hned níž). Co Rust neumí,
jde dál Meduse (proxy), viz „Co zbývá“.

## Část 8 — poslední zápisy adminu bez Medusy (`rs/feat-admin`, 7. 12.)

Prostředí: kopie `eshop_featadmin_test`, vlastní Medusa :9471 + mock :9472 (`--carriers`), Rust :9470.
Scénáře `tools/admin-write-scenarios-featadmin.mjs` (+ doplněné `-native-claims`, `-returns`,
`-carriers`, upravené `-7` u kolekcí a akcí, které dřív čekaly Medusu).

### Výsledek

| Oblast | Co | Ověření | Shodně |
|---|---|---|---|
| Sady | `POST /admin/bundled-products` (+ `GET /:id`), `PATCH`, `DELETE`, chyby definice, smazání komponenty / výrobku sady přes `DELETE /admin/products/:id` | `sady` | 6/6 |
| Akce | cílení na položky / dopravu, „kup X dostaneš Y“, nová kampaň v těle (rozpočet útrata / počet), existující kampaň s rozpočtem, `limit`; 10 chyb modulu | `akcefa`, `akce7` | akcefa 14/15 (1 = čas alarmu, opraveno v přípravku), akce7 2/2 |
| Kolekce | `POST` / `PATCH` s `product_ids` a `metadata`, `DELETE` kolekce s výrobky | `kolekcefa`, `katalog7` | kolekcefa 2/3 (pořadí výrobků v odpovědi — opraveno zápisem od posledního, znovu neověřeno), katalog7 6/6 |
| Ceny dopravy | první uložení (`ensureShippingSetup`: Křehké pryč, Balíkovna na adresu + dopis, přepnutí na vypočtenou) | `dopravafa` | 1/1 |
| Kurzy | zrušení termínu se zaplacenou kartou (ComGate), hotovost, nezaplacená | `carriers` (`--carriers`) | 1/1 |
| Reklamace a zrušení | víc zakázek (detail, strop, záloha podle řádku, 400 bez řádku), balíček po komponentách (detail, vrácení komponenty, chyba stropu) | `claimsfa` | 5/7 (2 = „Vrátit vše“ u odstoupení podle pořadí položek přípravku — scénáře přepnuty na reklamaci, znovu neověřeno) |
| Nativní reklamace / výměny / vratky | potvrzení s dopravou vratky (500 + osiřelá adresa), nové položky s `unit_price`, doprava vratky `custom_amount: null` | `nclaims`, `returns` | vratka `custom_amount: null` 1/1, `unit_price` 2/2, potvrzení s dopravou 0/2 (`updated_at` objednávky — opraveno, znovu neověřeno; soubor teď vlastní `rs/fwd-swaps`) |
| Stromy kategorií | seznam se stromem i bez `parent_category_id=null` (pořadí `created_at`, `rank` jen když je v polích) | srovnání GET (`admin-check` blok kategorií) | 12/12 tvarů (vč. 6 nových bez `parent_category_id=null`) |

### Co dál jde Meduse (a proč)

| Volání / zápis | Proč |
|---|---|
| žádosti reklamací v jiném jazyce než češtině (`return-requests/:id/*` u objednávky s `en`) | texty e-mailů a protokolu v angličtině (`email-copy.ts`: rozhodnutí, lhůty, způsob vrácení, dobropis, PDF protokolu) — rozsáhlé; nestihnuto |
| volby vratky / reklamace / výměny s **počítanou** cenou | cena z poskytovatele (`calculatePrice` ČP) při přidání dopravy |
| `custom_amount: null` u dopravy reklamace / výměny (odeslání i vratka mimo `/admin/returns`) | jen vratka má cestu `update_shipping_to_option`; u swaps nestihnuto |
| (vyřešeno) tvar mimo zod | od 7. 12. 400 `invalid_data` s krátkou hláškou v Rustu (rozhodnutí uživatele) |
| (vyřešeno) vratky s dotazem (`fields`…) | dotaz se nečte, odpověď výchozí (admin ho na zápisech neposílá) |
| `return-requests/:id/cancel-order` mimo `cancel_supported` (zakázka, expedice, dokončená, nezachycená karta) a `cancel-production` u smíšené objednávky se slevovým kódem | nestihnuto |
| kolekce: neexistující, kategorie neexistuje / patří jiné kolekci, obsazená adresa, neexistující výrobek | chyby až po nativním zápisu — kompenzace workflow (vrácení názvu, profilu, smazání kolekce) nezměřena |
| `/admin/claims/**`, `/admin/exchanges/**` | soubor `admin/write/swaps.rs` od 7. 12. vlastní `rs/fwd-swaps` (potvrzení s dopravou vratky a `unit_price` jsou hotové zde) |

### Pasti (naměřené)

- **Sady**: `replaceBundleItemsStep` volá `remoteLink.delete(previousLinks)` — odkazy starých položek
  zůstanou živé (ukazují na smazanou položku); `deleteBundledProductWorkflow` odkazy ruší měkce,
  položky a sadu natvrdo. `DELETE /admin/products/:id` ruší odkazy sady jen podle `product_id`
  (odkaz položky na pevnou variantu přežije).
- **Akce**: `promotion_application_method` nemá sloupec `description` (Rust ho dřív vkládal —
  chyba SQL, teď zahozeno jako MikroORM). Měna rozpočtu se hlídá jen u kampaně v těle.
- **Kolekce**: smazání kolekce s výrobky nechá výrobkům `collection_id` smazané kolekce; výrobky
  kolekce se čtou bez `ORDER BY` a Medusa je při založení zapisuje od posledního.
- **Doprava**: smazání „Křehké“ nechá její typ volby; přepnutí na vypočtenou cenu maže ceny sady
  natvrdo (sada zůstane).
- **Kategorie**: stránka se stromem jde podle `created_at` (seznam bez stromu podle `id`);
  `sortCategoriesByRank` porovnává `a.rank - b.rank` nad promítnutou entitou — bez `rank` v
  `fields` je to NaN a pořadí se nemění.
- **Reklamace**: „Vrátit vše“ u odstoupení se seříznutím na zbývá závisí na pořadí položek
  objednávky (u dvojčat přípravku jiné) — scénáře s víc zakázkami / balíčkem jsou reklamace.
- **Potvrzení reklamace / výměny s dopravou vratky**: kromě osiřelé adresy expedice zůstane i
  `updated_at` objednávky (u vratky ne).

## Část 7 — poslední čtení a zápisy bez Medusy (6. 12.)

Mimo oblasti `rs/carriers` (ČP, Zásilkovna, zrušení rezervace kurzu s vrácením, počet osob)
a `rs/returns` (nativní vratky/reklamace/výměny, okrajové případy zakázek).
Prostředí: kopie `eshop_admin7_test`, vlastní Medusa :9316 + mock :9317, Rust :9306.

### Výsledek

| Oblast | Co | Ověření | Shodně |
|---|---|---|---|
| Přehled | `operations/summary` (fáze, výroba, doplatky, sklad, e-maily, končící slevy, „Na řadě“ se všemi volbami, „Čeká na vás“), `operations/statistics` (všechna období, řada pro graf, nejprodávanější, košíky jako lidé), `operations/discounts` | admin-check + admin-write-check `prehled` (70 kódů → TimSort V8 přes 64 řádků) | admin-check `operations` 47/47; `prehled` 1/1 (slevy + Přehled se 70 kódy) |
| Stromy kategorií | `include_descendants_tree` / `include_ancestors_tree` na detailu i seznamu kořenů | admin-check | admin-check: všechny tvary z procházky shodně; seznam bez `parent_category_id=null` → Medusa |
| Drobná čtení | `made-to-order/orders/:id/notes`, `made-to-order/shipping-options`, `fulfillment-providers` (i `stock_location_id`), `translations/settings` (404 expressu) | admin-check | admin-check shodně (deník i s `production_order_id`, `stock_location_id`, 404 HTML) |
| `merchant-catalog/categories` | **záměrná odchylka**: Rust nezapisuje a vrací všechny kategorie celé | admin-check (pole, která Medusa vrátila, bez `updated_at`) | admin-check 3/3 (bez polí, která Medusa nevrátila, a bez `updated_at`) |
| Poukazy s ComGate | vystavení `payment: comgate` (+ e-mail s odkazem), akce `payment_link` (nový / znovu týž / e-mail / zaplacený → 400), vrácení přes bránu (modul plateb, vratka u ComGate) | admin-write-check `poukazy7` | 3/3 |
| Zakázky | zahájení výroby (synchronní e-mail Z3, vrácení fáze při selhání), výzva k doplatku (ComGate, znovu týž odkaz, poštovné/balné vlastní zásilky), zaplaceno na místě (`markPaymentCollectionAsPaid` jen při nativním dluhu, `made-to-order.balance-paid` se všemi odběrateli), cena po domluvě (záloha částkou/procentem, kolekce doplatku, e-mail s Potvrzením zakázky) | admin-write-check `zakazky7` | 6/6 (+ výměna dopravy → Medusa) |
| Kolekce merchant-catalog | `PATCH collections/:id` jako admin (název, adresa, kategorie, profil), `POST` (adresa z názvu, profil vždy, kategorie), `DELETE` (bez výrobků) | admin-write-check `katalog7` | 6/6 |
| Akce a ceníky | akce s pravidly (`rules`) a existující kampaní, pravidla ceníků (skupiny zákazníků) při založení i úpravě | admin-write-check `akce7`, `ceniky7` | 2/2, 1/1 |
| Kurzy | založení termínů (dny + čas, týdenní opakování v pražském čase, přeskočení obsazených), hromadná úprava (`terms/bulk`), zrušení termínu bez plateb kartou (e-mail `course-term-cancelled`), faktura k rezervaci (iDoklad, potvrzení s fakturou) | admin-write-check `kurzy7` | 8/8 |
| Texty e-mailů | náhled podob majitelky (`merchant-notification#…`, „Ostatní upozornění“) se vzorovou objednávkou (`email_variants.json` = `ADMIN_VARIANTS[].props`) | admin-write-check `emaily7` | 1/1 |
| iDoklad (oprava z dílu 6) | e-mail s fakturou: položky v pořadí řádků **téhož dotazu** jako `getOrderDetailWorkflow` (text z logu Postgresu, id jako literál) | admin-write-check `idoklad` | viz pasti |

Procházka adminu (141 stránek, Rust read-only na hlavní DB): **Rust 3 254 z 3 266 volání (99,63 %), Medusa 12** (po části 6: 99,2 %). Z nich oblasti paralelních větví 10 (`return-requests` 8 + `/:id/detail` 1 → `rs/returns`, `shipping-labels` 1 → `rs/carriers`) a 2× `orders/:id/preview` s rozpracovanou změnou objednávky (engine úprav) — **mimo `rs/carriers` a `rs/returns` 3 254 / 3 256 = 99,94 %**, ze vzorů rout, které díl 7 měl, odpovídá Rust na všechny.

### Co dál jde Meduse (a proč)

| Volání / zápis | Proč |
|---|---|
| `product-categories?include_*_tree` **bez** `parent_category_id=null` | táž kategorie je na stránce i ve stromu jiné jako jeden objekt identitní mapy; Medusa ji pak vrací poškozenou (bez dětí, pořadí podle zpracování) — admin tvar neposílá |
| zakázky: poptávka → objednávka (`commission-inquiries/:id/create-order`) | `createOrderWorkflow` + `order.placed` + `initialize-merchant-order` + cena po domluvě — celá pokladna mimo košík; nestihnuto |
| zakázky: cena po domluvě **s výměnou dopravy** (`shipping_option_id`) | `applyShippingChoice` mění metodu dopravy hotové objednávky (data volby, ČP) |
| sady (`bundled-products` založit / upravit / smazat) | výrobek sady přes `createProductsWorkflow` / `deleteProductsWorkflow` s háčky balíčků (Rust mazání balíčku a jeho položek posílá Meduse už od dílu 3) |
| kurzy: zrušení termínu s rezervací zaplacenou kartou | automatické vrácení přes ComGate (`refundCourseReservation`) patří `rs/carriers` |
| `orders/:id/preview` s rozpracovanou změnou (2 volání) | výpočet akcí změny (`applyChangesToOrder`) — engine úprav, ne díl 7 |
| akce: cílení na položky / dopravu, „kup X dostaneš Y“, nová kampaň v těle, rozpočet za útratu | validace metody (`allocation`, `max_quantity`, měna rozpočtu) — admin je používá výjimečně |
| `merchant-catalog/collections` `POST` s výrobky / `metadata`, `DELETE` kolekce s výrobky | odpojení výrobků (`updateCollections` / smazání) — admin je nevolá |
| první uložení `shipping-rates` (`ensureShippingSetup`) | jednorázové založení voleb dopravy při prvním uložení obchodu |

### Ověření celku (6. 12.)

engine-diff 602/602, corpus-extra 456/456, smoke 10/10 (Rust read-only na hlavní DB), cargo test
171/171 (`JOBS_TEST_DATABASE_URL=…/eshop_admin7_jobs`), admin-check nad kopií 2 468 požadavků — rozdíly
jen `workflows-executions` (čas bez zóny, vlastní Medusa s `TZ=UTC`, prostředí). Celý
`admin-write-check` přerušen po 158 scénářích (koordinátor ho pustí na main): rozdíly mimo díl 7 —
**otevřené, už z dílu 3/4** („zveřejnit výrobek bez SKU“ — SKU doplní až subscriber `product-sku`
Medusy po odpovědi; „zachytit platbu (platba při odběru)“ — e-mail s fakturou jen u Medusy), dál
„zrušit (dobírka, neodesláno)“, „vypnout správu skladu“ (2×), „výprodej: úprava“ (stav kopie DB po
předchozích scénářích, samostatně neověřeno) a ERR scénářů `claims`/`fulfil` bez `AW_MOCK` (mock
těchto sad má výchozí port :9342 — pouštět s `AW_MOCK=http://127.0.0.1:9317`).

### Pasti (naměřené)

- **`operations/discounts`**: srovnávač `ends_in_days` dává pro dvě `null` vždy 1 — výsledek je
  dán průběhem TimSortu ve V8 (běhy, binární vkládání, `minGallop`, galopování). `jsort::v8_sort`
  je přepis `third_party/v8/builtins/array-sort.tq`; test se 70 kódy jde přes 64 prvků (sloučení běhů).
- **`summary.shop.active_selections`** počítá končící výběry (proměnná `endingSelections`) — kopírováno.
- **Strom kategorií**: děti jsou celé entity (všechny sloupce + `category_children`), nepromítnuté
  podle `fields`; předci celé entity s `parent_category` (kořen `null`); stránka se po načtení
  seřadí podle `rank` (stabilně).
- **`merchant-catalog/categories`** v Meduse: MikroORM při čtení pošle
  `update product_category … updated_at` pro všechny načtené kategorie a kategorie přiřazené ke
  kolekci vrací jen s `id`, rodičem, dětmi, výrobky a `updated_at`. Rust záměrně nezapisuje.
- **Zahájení výroby**: e-mail jde synchronně; když notifikace chybí nebo má stav `failure`,
  fáze i `production_started_at` se vrátí a akce končí 400 (Z3).
- **Zaplaceno na místě** u objednávky s nativní částkou 0 (cena po domluvě) nezakládá kolekci —
  dotahuje jen žádost o platbu zakázky; událost `made-to-order.balance-paid` má tři odběratele
  (e-mail + doplatková faktura, zvonek a e-mail majitelce `mn:balpaid:<žádost>`, deník) —
  **nález:** doplatek zaplacený přes ComGate (`checkout::webhook::reconcile_made_to_order`) v Rustu
  pouští jen první (bez zvonku majitelce a deníku) — neopraveno, patří pokladně.
- **Rozpis plateb zakázky** (`commissionPaymentsText`) v e-mailu „Doplatek přijat“ a ve faktuře
  doplatku byl v Rustu zástupný (`deposit_invoice`, bez `totalPaid`, nuly jako „0,00 Kč“) — opraveno.
- **Faktura — pořadí položek**: všechny dotazy Medusy (log Postgresu) vracejí položky ve fyzickém
  pořadí; Medusa přesto jednou poslala e-mail s položkou doběrečného napřed (stejná data, jiný běh) —
  přeuspořádání vzniká v hydrataci MikroORM (entita položky načtená dřív ve stejném kontextu), ne
  v SQL. Rust posílá týž text dotazu a bere pořadí řádků; běh `idoklad` je u Medusy nedeterministický.
- **Poukaz s ComGate**: kolekce poukazu nemá objednávku (`createPaymentCollections` napřímo),
  vrácení jde přes `paymentModule.refundPayment` (bez `refundPaymentWorkflow`).
- **Pravidla ceníku** při úpravě: `upsertWithReplace` staré řádky smaže natvrdo, `rules_count` přepočítá.
- **Alarm z chyby**: dvě odpovědi 400 na téže cestě v jednom scénáři — Medusa druhý alarm sloučí
  (klíč dne), Rust ho zapíše do deníku podruhé (`provoz::hlidka`, mimo díl 7). Scénáře mají jednu
  chybu na cestu.
- **Kurzy — výskyty**: `utcFromPragueWallClock` dvojím odhadem posunu (i přes změnu času na podzim/jaře),
  nejvýš 60 výskytů; termín se stejným (ořezaným) názvem ve stejný okamžik se přeskočí.

## Část 6 — poslední zápisy a čtení (6. 12.)

Mimo oblasti `rs/claims` (vratky, reklamace, výměny, vrácení s dobropisem, zrušení zaplacené
objednávky a zakázky s vrácením) a `rs/edits` (úpravy s penězi, kurzy z obchodu, ČP, Zásilkovna).
Prostředí: kopie `eshop_admin6_test`, vlastní Medusa :9316 + mock :9317, Rust :9306.

### Výsledek

| Oblast | Co | Ověření | Shodně |
|---|---|---|---|
| Pořadí v seznamech | provedení a kategorie v `workbench/products` a `operations/products` (dotaz tvaru MikroORM), platební kolekce objednávky (`graph` Link = pořadí řádků odkazu) | admin-write-check `poradi` + admin-check (objednávky se 3 kolekcemi, řádek odkazu posunutý) | 1/1, orders 1055/1055 |
| Texty e-mailů | `GET/POST email-texty` (katalog ze služby obchodu, 503 bez ní), `POST email-texty/nahled` (běžné šablony; podoby majitelky → Medusa) | admin-write-check `emaily` | 3/3 |
| Doprava do zahraničí | `GET international-shipping` (stav, náhled, kalkulačka), `POST` (první uložení založí zónu, volbu, typ, pravidla, sadu cen, geo zóny), `cenik` GET/POST, `cenik/zkusebni-email` | admin-write-check `zahranici` | 5/5 |
| Akce — pravidla | `GET promotions/:id/rules|target-rules|buy-rules` (popisky hodnot, skrytá pravidla) | admin-write-check `akce` | 1/1 (15 odpovědí) |
| Katalog | `merchant-catalog/collections` (+ `/:id`), `orders/:id/line-items` | admin-write-check `katalog` | 1/1 |
| Sezónní výběry | čtení, `POST`, `PATCH`, `DELETE` | admin-write-check `vybery` | 2/2 |
| Objednávky+ | `workbench/orders/batch-stage` | admin-write-check `davka` | 2/2 |
| Zákazníci+ | `loyalty-code`, `thank-you`, `loyalty-code/preview` | admin-write-check `vernost` | 4/4 |
| iDoklad | `idoklad/orders/:id/issue`, `mark-paid` (stav + důvod) | admin-write-check `idoklad` | odpovědi, DB i volání iDokladu shodně; e-mail s fakturou nese objednávku s položkami v jiném pořadí (plán dotazu, sdílený `checkout::invoice::load_order`) |
| Kurzy | `courses/reservation-requests/:id` (schválit / zamítnout) | admin-write-check `kurzy6` | 1/1 |
| Ceny dopravy | `POST shipping-rates` (dorovnané volby; první dorovnání → Medusa) | admin-write-check `doprava6` | 1/1 |
| Zakázky | akce `remind_balance` (e-mail `payment-pending` s klíčem kliknutí) | admin-write-check `zakazky6` | 2/2 |
| Obchod | `/store/legal/shipping-prices`: volby a regiony podle id (stránkování MikroORM řadí) | texty-check | 17/17 |

Procházka adminu (141 stránek, 3 248 volání, Rust read-only na hlavní DB): **Rust 3 223 (99,2 %),
Medusa 25** (po části 5: 98,6 %). Z toho oblasti paralelních větví 9 (`return-requests` 7 +
`/:id/detail`, `shipping-labels`) → mimo ně **99,5 %**.

### Co dál jde Meduse (z procházky)

| Volání | Routa | Proč |
|---|---|---|
| 4 + 2 | `product-categories` se stromy (`include_descendants_tree` / `include_ancestors_tree`) | strom MikroORM (`buildProductCategoriesWithTree`) vkládá do rodiče/dětí celé entity z identitní mapy (sourozenci, `mpath`, `deleted_at`) — nenapodobeno |
| 2 + 2 + 1 | `operations/summary`, `statistics`, `discounts` | přehledy (600 / 320 / 220 řádků TS), `discounts` s nekonzistentním řazením V8 — nestihnuto |
| 1 | `merchant-catalog/categories` | čtení v Meduse zapisuje (`update product_category`) a vrací kategorie zčásti bez polí — schválně Medusa |
| 1 + 1 | `made-to-order/orders/:id/notes` (GET), `made-to-order/shipping-options` | malé čtení — nestihnuto |
| 1 + 1 | `translations/settings`, `fulfillment-providers` | nativní Medusa (vzácné) |

Zápisy, které dál jdou Meduse (mimo paralelní větve): zakázky — zahájení výroby (synchronní
e-mail Z3), výzva k doplatku (ComGate), zaplaceno mimo bránu, cena po domluvě, poptávka →
objednávka; poukazy s ComGate (platební odkaz, vrácení přes bránu); kurzy — založení termínů
(i hromadně), zrušení termínu a rezervace, faktura; akce s pravidly a kampaně (zápis), pravidla
ceníků, sady (založit / upravit / smazat), kolekce merchant-catalog (zápis), první dorovnání
`shipping-rates`, podoby majitelky v náhledu e-mailu.

### Pasti (naměřené)

- **Pořadí bez `order by`** (provedení, kategorie výrobku, platební kolekce): rozhoduje plán dotazu.
  Index vrací řádky podle kořene HOT řetězce, sekvenční čtení podle `ctid` — po `UPDATE` se liší.
  Rust posílá přesně týž text dotazu se seznamem literálů (`persistent(false)`), text ověřený
  v logu Postgresu (`alter database … set log_min_duration_statement = 0`). Důkaz pro provedení:
  s `enable_seqscan = off` staré `order by ctid` DIFF, nové OK.
- **Remote joiner u odkazu** skládá cíle v pořadí řádků tabulky odkazu, ne cílového dotazu
  (ten je `order by id`).
- **`merchant-catalog/categories` čtení zapisuje**: MikroORM při `GET` pošle `update product_category
  set parent_category_id = case …` (+ `updated_at`) a první kategorie vrací bez polí — Rust to
  nekopíruje, routa zůstává Meduse.
- **`query.graph` s `*` a filtrem podle id** u kategorií v kolekci načte jen `id` (+ výrobky).
- **`PostSeasonalSelectionSchema.partial()`** nechá výchozí hodnoty: `PATCH` bez `publication_status`
  vrátí výběr do konceptu, bez `items` smaže všechny položky. Krok založení `on_end` nepředá.
- **Data volby dopravy** (`updateShippingOptions`) se slučují do hloubky: objekty po klíčích,
  pole a `null` přepíší. Geo zóny `deleteGeoZones` natvrdo. Workflow založí sadu cen i u
  počítané ceny.
- **Chyba z workflow není `Error`**: hromadná fáze proto u nepovoleného přechodu píše
  „Neznámá chyba.“, ne hlášku přechodu.
- **`UNEXPECTED_STATE`** → 500 `{type: "unexpected_state", message}` i s textem (ne „An unknown error“).
- **Pořadí položek sezónního výběru** Medusa neurčuje (jednou podle `display_order`, jindy v pořadí
  vložení) — scénář srovnává seřazené.
- **Mock iDokladu** dává každé straně doklad 7001 → e-mail `invoice:7001` druhá strana správně
  neposílá; scénář záznam po první straně maže.

## Část 5 — zápisy modulů a poslední čtení (5.–6. 12.)

Mimo oblast `rs/fulfil2` (vratky, reklamace, výměny, úpravy objednávek, vrácení peněz
z reklamací a odstoupení s dobropisem, expedice a štítky, zrušení zakázky s vrácením).

### Výsledek

Prostředí jako v části 3: kopie DB `eshop_admin5_test` (`tools/checkout-db.mjs`), vlastní
Medusa :9316 + mock :9317 (`tools/checkout-stack.mjs`), Rust :9306. Zápisy
`tools/admin-write-check.mjs` (scénáře části 5: `tools/admin-write-scenarios-5.mjs`),
čtení `tools/admin-check.mjs --a=http://localhost:9316` (blok „admin díl 5“).

| Oblast | Co | Ověření | Shodně |
|---|---|---|---|
| Produkty+ seznamy | `workbench/products` (druhy, archiv, hledání, stránkování jako JS `slice`), `…/statistics`, `workbench/inventory` (+ `statistics`), `workbench/product-sales`, `workbench/storefront-check` | admin-check | 52/52 + 1 |
| Objednávky / Zákazníci | `workbench/orders` (fáze, druh, výroba, hledání i podle názvu výrobku, dluží), `…/statistics`, `workbench/customers` (lidé = záznamy podle e-mailu + hosté podle jména a telefonu), `…/statistics`, `…/:id`, `…/:id/emails`, `workbench/discounts` | admin-check | ✓ (workbench celkem 110/110) |
| Zakázky a iDoklad (čtení) | `made-to-order/orders/:id` (peníze `commissionMoney`, zadání po kusech), `made-to-order/products/:id`, `idoklad/orders/:id` (jen uložený stav, iDoklad se nevolá) | admin-check | 39/39 (2 schválně → Medusa) |
| Kurzy, newsletter | `courses/terms` (+ `/:id`), `cancellation-requests`, `reservation-requests`; `newsletter/subscribers`, `campaigns`, `campaigns/:key/stats` | admin-check | 9/9, 4/4 |
| Drobná čtení | `inventory-items/:id/location-levels`, `products/:id/wishlist`, `bundled-products` (entity `bundle`/`bundle_item` v `graph`), `shipping-rates`, `osirele-ucty`, `texty`, `operations/catalog-health`, `operations/provoz`, `operations/payments`, `operations/products`, `customer-groups?customers[id]=` | admin-check | ✓ |
| Výprodeje | `workbench/vyprodeje` založit / upravit / smazat (srovnání = job `sync-vyprodeje`) | admin-write-check | 6/6 |
| Dárkové poukazy | vystavení (hotově / převodem, e-mail s PDF), úprava, akce (zaplaceno, nezaplaceno, poslat, uplatnit, vrátit uplatnění, vrátit peníze, zrušit, obnovit) | admin-write-check + `tools/admin-voucher-pdf-check.mjs` | 8/8, PDF bajtově 4/4 |
| Texty obchodu | `POST /admin/texty` (povinné značky, délka, razítko změny) | admin-write-check | 3/3 |
| Newsletter | uložení konceptu (`sanitizeDraftBlocks`), rozesílka blokové kampaně (jen mock), chyby obsahu | admin-write-check + `tools/admin-newsletter-key-check.mjs` | 5/5 (klíč kampaně = JS otisk) |
| Kurzy | úprava termínu (kapacita, ceny, stav, čekatelé), zpráva účastníkům, úprava rezervace | admin-write-check | 4/4 |
| Zakázky | akce `confirm_specification`, `set_internal_note`, `adjust_surcharge` (+ kolekce doplatku), `notify_surcharge`, `announce_delay`, `complete_production` (potvrzení zakázky v PDF) s e-maily zákazníkovi; nový zápis dílny (`commission-message`); výrobní profil výrobku (`PATCH`/`DELETE made-to-order/products/:id`) | admin-write-check | 10/10 |

Procházka adminu (141 stránek, 3 248 volání, Rust na hlavní DB jen se čtením):
**Rust 3 201 (98,6 %), Medusa 47** (po části 4: 96,4 %). Z toho oblast `rs/fulfil2`
9 volání (`return-requests` 7 + `/:id/detail`, `shipping-labels`). Po procházce přibyly
v Rustu ještě `operations/payments`, `operations/products` a `customer-groups?customers[id]=`
(+6 volání → odhad 98,8 %).

Celé běhy (6. 12.): `admin-write-check` díl 3+4+5 v jednom běhu 97/102 — 5 rozdílů jsou
časování (minuta v textu alarmu, odložená obnova obchodu, výchozí prodej bez skladu)
a sloučený alarm u scénáře plateb; při samostatném opakování 4 z nich sedí (zbývá text
alarmu s minutou u konceptů newsletteru z části 4). `admin-check` celý: 2 327 požadavků,
Rust 2 244, shodně 2 228 — rozdíly: `workflows-executions` (10; čas bez zóny: vlastní
Medusa běží s `TZ=UTC`, Rust posouvá podle pásma stroje — prostředí, ne kód), náhled
objednávky s rozpracovanou změnou (pořadí transakcí, oblast úprav) a pořadí kategorií
jednoho výrobku po zápisech testů (Medusa řadí podle plánu dotazu, ani id, ani `ctid`).

### Co dál jde Meduse (z procházky, mimo `rs/fulfil2`)

| Volání | Routa | Proč zatím ne |
|---|---|---|
| 6 + 2 | `international-shipping` (+ `cenik`) | kalkulačka ČP pro všechny země (`cp-kalkulacka`, `buildData`, kurzy ČNB) — v Rustu jen pro košík |
| 6 | `product-categories` se stromy (`include_descendants_tree`, `include_ancestors_tree`) | stromy kategorií Medusy |
| 6 | `promotions/:id/rules|buy-rules|target-rules` | `getRuleAttributesMap` + popisky hodnot pravidel |
| 2 + 2 + 1 | `operations/summary`, `statistics`, `discounts` | přehledy (600 / 320 / 220 řádků TS; `discounts` řadí nekonzistentním porovnáním — výsledek závisí na algoritmu řazení V8) |
| 1 + 1 + 1 | `merchant-catalog/categories`, `collections`, `seasonal-selections` | `query.graph` s `*` nad moduly projektu |
| 1 | `email-texty` | katalog šablon ze služby obchodu |
| 1 + 1 + 1 + 1 | `translations/settings`, `fulfillment-providers`, `/auth/mfa/factors`, `/cloud/auth` | nativní Medusa (vzácné) |

Zápisy, které dál jdou Meduse: zakázky — zahájení výroby, doplatky (výzva, připomínka,
zaplaceno mimo bránu), cena po domluvě s e-mailem, zrušení,
poptávka → objednávka; poukazy s platbou ComGate (odkaz,
vrácení přes bránu); kurzy — založení termínů (opakování v Praze), zrušení termínu
a rezervace, žádosti o místo (schválit / zamítnout), faktura; sezónní výběry a jejich
sleva, akce s pravidly a kampaně, pravidla ceníků, sady (založit / upravit / smazat),
`email-texty`, doprava do zahraničí (nastavení, ceník), iDoklad (vystavit, zaplaceno —
Rust `ensure_invoice` nevrací stav/důvod, který routa ukazuje), `shipping-rates` zápis,
`operations/*`, akce Zákazníci+ (věrnostní kód, poděkování), `workbench/orders/batch-stage`.

### Pasti (naměřené)

- **`variants.prices` v `query.graph`**: první cena v Kč je základní (bez ceníku), i když
  je cena slevového ceníku starší — Rust řadí `price_list_id is not null, id`. Kategorie
  výrobku a provedení v pořadí řádků (`ctid`), ne podle id.
- **`String(date)`**: kde Medusa srovnává `String(order.created_at)` s ISO textem, je to
  „Sat Dec 05 2026 …“ ≥ „2025-…“ vždy — statistiky prodejů za 30 a 365 dní jsou v Meduse
  totožné (všech načtených 1000 objednávek). Rust totéž (`wb_orders::js_date_str`).
- **Částečná pole dopravy**: `query.graph` s `shipping_methods.name` (bez `amount`) počítá
  `total` bez poštovného a odkaz `shipping_option` se bez `shipping_option_id` nenačte —
  statistiky objednávek mají `pickup_share` vždy 0. Rust napodobuje.
- **`workbench/discounts`**: dotaz na objednávky (`total` bez `version`) v Meduse vždy spadne
  a route chybu spolkne → statistika kódů prázdná, `orders_scanned: 0`. Rust totéž.
- **`take: 0`** v modulech = žádný řádek (ne „bez omezení“).
- **Odkaz bez cíle** (`items.product_variant` u sady bez pevného provedení) joiner nevloží.
- **Alarm z chyby** (stav ≥ 400): Medusa druhý stejný alarm sloučí — u chybových scénářů
  se zvonek (`notification`) nesrovnává, čas v textu alarmu se maskuje.
- **PDF**: Rust kreslí PDF službou obchodu, Medusa v procesu — volání `/api/internal/pdf/render`
  se ve scénářích přeskakuje (`ignoreCalls`), bajty ověřuje `admin-voucher-pdf-check.mjs`
  (stejný poukaz z Medusy a z Rustu → stejný otisk v klíči souboru).
- **Pořadí volání mocku**: `em_mock_<n>` v `notification.external_id` se liší, když Rust
  volá navíc kreslení PDF — maskuje se.

## Část 4 — zbytek adminu (5. 12.)

Mimo akce objednávek (`rs/fulfil`: úpravy, vratky, reklamace, expedice) a platby
(`rs/payments`: zachycení, vrácení, poukazy a kurzy s platbou).

### Výsledek

| Oblast | Co | Ověření | Shodně |
|---|---|---|---|
| Objednávky+ (čtení) | `merchant-orders` (+ `?stage`, `?category`), `/:id`, `/:id/product-links` | admin-check | 110/114 v Rustu (4 = pořadí dvou položek se stejným `created_at` v seznamu — plán dotazu Medusy, i u `/admin/orders`) |
| Produkty+ (čtení) | `workbench/products/:id`, `…/sale`, `…/vyprodej`, `workbench/vyprodeje` | admin-check | 38/38 |
| Doprava, dokumenty, e-maily | `shipping-options` (alias `prices` přes link), `dokumenty`, `operations/emails` | admin-check | 7/7 (+1 → Medusa: `is_return`), 1/1, 16/16 |
| Soubory | `POST /admin/uploads` (multipart → R2 jako `minio-file`) | admin-write-check | 2/2 (1 schválně → Medusa) |
| Dokumenty | `POST /admin/dokumenty` | admin-write-check | 5/5 (2 → Medusa) |
| Varianty | `options/batch` (hodnoty), `POST …/variants`, `DELETE …/variants/:id`, `manage_inventory: false` (i hromadně) | admin-write-check | 6/6 (1 schválně → Medusa) |
| Sklad | `workbench/inventory/add-stock-batch` + `…/undo` (paměť dávek v procesu) | admin-write-check | 1/1 (dávka, opakování, 409, vrácení, opakované vrácení, 404, 400) |
| Deník obchodu | middleware `/store/*` (`zapisovacProvozu`) | `tools/store-denik-check.mjs` | 11/11 řádků |
| Prezenční listina | job `course-attendance-sheet` (PDF vykreslí obchod) | jobs-check 1/1, `tools/attendance-pdf-check.mjs` 3/3 bajtově | ✓ |
| Další čtení | `workbench/materials`, `gift-vouchers/limits`, `made-to-order/products` | admin-check | 1/1, 1/1, 3/3 |
| Poukazy | `POST /admin/gift-vouchers/limits` (metadata výrobku, bez události) | admin-write-check | 2/2 (1 → Medusa) |
| Newsletter | `GET /admin/newsletter/drafts`, `DELETE …/drafts/:id` (uložení konceptu → Medusa) | admin-write-check | 1/1 |
| Zakázky | `PATCH/DELETE /admin/made-to-order/notes/:id` | admin-write-check | shodně kromě minuty v textu alarmu (scénář přes hranici minuty) |
| Celkem `admin-write-check` | díl 3 + díl 4 v jednom běhu | 61 scénářů | 59/61 — 2 rozdíly z dílu 3: SKU po zveřejnění (Rust doplnil `ES-…` před znovunačtením — subscribery teď běží až po odpovědi, viz `events.rs`), zachycení platby (obě strany Medusa, iDoklad volaný jen u A — mimo díl 4) |

Procházka adminu (141 stránek, 3 266 volání, Rust na hlavní DB jen se čtením):
**Rust 3 148 (96,4 %), Medusa 118** (po části 3: 93,4 %).

### Co dál jde Meduse (z procházky, podle četnosti)

| Volání | Routa | Proč zatím ne |
|---|---|---|
| 8 + 1 | `return-requests` (+ `/:id/detail`) | řádek nese `planClaimCase` + `productionBlockOf` (`lib/claims/case.ts`, 750 řádků) — stejné jádro potřebuje `rs/fulfil` na reklamace; čtení až s ním |
| 6 + 2 | `international-shipping` (+ `cenik`) | kalkulačka ČP je ve větvi `rs/rest` (`cart/calc_shipping.rs`) — po sloučení |
| 5 | `workbench/products`, 5 `workbench/orders` (+ statistiky), 4 `workbench/inventory`, 3+3 `workbench/customers/*`, 2 `workbench/discounts`, `product-sales`, `storefront-check` | Produkty+ / Objednávky+ seznamy a statistiky (350–600 řádků každý) |
| 7 + 3 | `made-to-order/orders/:id`, `made-to-order/products/:id` | čtení zakázek |
| 6 | `idoklad/orders/:id` | čte uložené doklady (bez volání iDokladu) |
| 4 | `orders/:id/line-items`, 3 `inventory-items/:id/location-levels`, 2 `orders/:id/preview` s rozpracovanou změnou (engine úprav = `rs/fulfil`) | Medusa |
| 6 | `promotions/:id/rules|buy-rules|target-rules` | `getRuleAttributesMap` + dotazy na hodnoty pravidel |
| 4 + 2 + 3 | `product-categories/:id`, `product-categories` (stromy), `customer-groups` (filtry) | stromy kategorií, `$or` |
| 1–2 | `operations/*` (summary, statistics, payments, products, provoz, catalog-health, discounts), `osirele-ucty`, `shipping-rates`, `shipping-labels`, `courses/*`, `newsletter/*`, `merchant-catalog/*`, `bundled-products`, `texty`, `email-texty`, `products/:id/wishlist` | malé čtecí routy |

Zápisy, které dál jdou Meduse (z úkolu části 4): výprodeje (`workbench/vyprodeje` — Rust má
srovnání jako job `sync-vyprodeje`, chybí založení/úprava/smazání), sezónní výběry, akce
s pravidly a kampaně, pravidla ceníků, moduly projektu (vratky mimo peníze, zakázky — zadání,
fáze, nový zápis, cena po domluvě, poptávky → objednávka, poukazy (kromě mezí), kurzy — termíny, kapacita,
docházka, zprávy, newsletter (kromě seznamu a smazání konceptu), sady, texty obchodu, `email-texty`, nastavení dopravy do
zahraničí, iDoklad, nastavení štítků ČP, akce Produkty+ s cenou po domluvě, `operations/*`).

### Pasti (naměřené)

- **Paměť dávek naskladnění je v procesu** (`RestockBatchRegistry`): vrátit jde jen dávku,
  kterou uložil tentýž backend — proto Rust vyřizuje dávku i vrácení. Medusa u `CONFLICT`
  česky psanou hlášku přepíše obecnou (`invalid_state_error`, „The request conflicted…“) —
  Rust posílá tutéž.
- **`validateAndTransformBody` je přísný**: neznámé pole = 400 (`dokumenty`) → Rust posílá Meduse.
- **Událost s polem `{id}`** = jedna zpráva na položku: obnova obchodu po `product-variant.updated`
  dvou variant běží dvakrát (Rust dřív jednou na celou událost).
- **`shipping-options`**: s výchozími poli MikroORM přidá k načteným vztahům i `service_zone_id`
  a `shipping_profile_id`; `prices` je alias přes link (`price_set_link.price_set.prices`).
- **Objednávky+**: pořadí položek v seznamu (náhledy) se u položek se stejným `created_at` liší
  podle plánu dotazu Medusy (stejně jako u `/admin/orders` v části 2).
- **Prezenční listina**: `formatKc` = `Intl` cs-CZ (Node seskupuje i čtyřmístná čísla);
  řazení jmen `localeCompare("cs")` dává interpunkci (pomlčka u řádku bez jména) před písmena.
- **Cizí agenti na :9316**: `admin-write-check` ostatních dílů má výchozí A = :9316 — když ho
  někdo pustí bez `--a`, zapisuje do kopie DB tohoto dílu (šum v rozdílu DB). Opakovat.

## Část 3 — zápisy (5. 12.)

### Jak se měřilo

1. **Kde admin zapisuje**: všechna volání `sdk.client.fetch(…, {method: POST|PATCH|DELETE})`
   v rozšíření projektu (`backend/src/admin/**`, 61 různých zápisů, 140 míst v kódu) + nativní
   akce adminu Medusy, které projekt používá (výrobek, varianty, sklad, ceníky, akce, zákazníci,
   objednávky). Četnost = počet míst v UI × jak často je majitelka dělá (provozní deník
   `activity_event` v místní DB zapisuje každý zápis adminu jako `POST /admin/…`).
2. **Skutečné akce přes Rust**: `tools/admin-write-check.mjs` (+ `admin-write-scenarios.mjs`)
   pošle tytéž akce s tělem, jaké posílá admin UI, jednou Meduse a jednou Rustu (:9306,
   `ENGINE_PROXY_LOG` zapisuje, kdo odpověděl). Srovnává se **odpověď, celý rozdíl databáze
   (snímek všech tabulek před a po akci — nové, smazané i změněné řádky) a volání ven**
   (e-maily, obnova obchodu) na mocku. Přípravek (výrobek, zákazník, objednávka…) vzniká pro
   každou stranu zvlášť přes Medusu s jedinečnou předponou. Prostředí: kopie DB
   (`eshop_admin3_test`, `tools/checkout-db.mjs`), vlastní Medusa :9316 a mock :9317
   (`tools/checkout-stack.mjs`, pojistka `guard.cjs` — nic nejde ven).

```sh
node tools/checkout-db.mjs --to=eshop_admin3_test
node tools/checkout-stack.mjs --mock-port=9317 --medusa-port=9316 --db=postgres://eshop:eshop-local@127.0.0.1:55432/eshop_admin3_test
target/release/backend-rs.exe                 # .env: ENGINE_PORT=9306, ENGINE_WRITE=1, kopie DB, MEDUSA_URL=:9316, mock
node tools/admin-write-check.mjs [--only=…] [--verbose]
```

### Výsledek: `admin-write-check` 47/47 (46 v jednom běhu na release binárce + poptávky zvlášť)

| Oblast | Zápisy (routa) | Scénářů | Rust shodně |
|---|---|---|---|
| výrobky | založit, upravit (stav, texty, zařazení, fotky, profil dopravy), SKU po zveřejnění, smazat, varianta (ceny, SKU, rozměry), varianty hromadně | 12 | 12 (1 schválně → Medusa) |
| Produkty+ | `workbench/products/:id/flags` | 3 | 3 (1 → Medusa) |
| sklad | `inventory-items/:id/location-levels/:loc`, `workbench/inventory/add-stock` (+/−) | 3 | 3 |
| kolekce, kategorie | `collections/:id`, `product-categories/:id` | 2 | 2 |
| nastavení | `merchant-settings` (Doprava a platba, Dovolená, oznámení, texty e-mailů, právní údaje) | 5 | 5 (2 → Medusa) |
| recenze | `reviews/status` (i e-mail autorovi) | 2 | 2 |
| zákazníci | `customers/:id` úprava, smazání | 2 | 2 |
| slevové kódy | `promotions` založit, `promotions/:id` stav, smazat | 3 | 3 |
| ceníky a slevy | `price-lists` (+ `/:id`), `workbench/products/:id/sale`, přepočet po změně ceny, smazání výrobku se slevou | 7 | 7 |
| objednávky | `merchant-orders/:id` fáze working / shipping / payment_problem / cancelled; nepovolený přechod a zachycení platby → Medusa | 6 | 6 (2 → Medusa) |
| e-maily | `notifications/:id/retry` | 1 | 1 |
| poptávky | `commission-inquiries/:id/status` (+ čtení seznamu a počtů, ověřeno i se starými oznámeními bez `data.inquiry`) | 1 | 1 |

`expectMedusa` scénáře (neplatné tělo, nepovolený přechod) ověřují, že Rust takový zápis
**pošle Meduse** a výsledek (chyba, deník, alarm) je stejný.

### Seznam zápisů adminu podle četnosti a důležitosti

Míst v UI = kolikrát volání stojí v `backend/src/admin/**`; deník = počet řádků v místní DB
(převážně testy a agenti — ukazuje, co se opravdu volá, ne provoz majitelky).

| Zápis | Míst v UI | Deník | Důležitost | Teď |
|---|---|---|---|---|
| `POST /admin/products/:id` (stav, název, popis, zařazení, fotky, profil dopravy, metadata) | 25 | – | ★★★ denně | **Rust** |
| `POST /admin/workbench/products/:id/flags` (přepínače Produkty+) | 18 | – | ★★★ | **Rust** (`price_on_request: true` → Medusa) |
| `PATCH /admin/merchant-orders/:id` (fáze v Denní práci) | 7 | 33¹ | ★★★ denně | **Rust**: working, shipping (doprava), payment_problem, received, cancelled, shipped (+ odeslání zabalené zásilky), předání dopravci (větev `rs/fulfil`); Medusa: vyzvednutí (zachycení platby), shipping u odběru, nezaplacené (brána A2) |
| `POST /admin/merchant-settings` (Doprava a platba, Dovolená, oznámení, e-maily) | 6 | – | ★★★ | **Rust**; právní údaje a texty obchodu → Medusa |
| `POST /admin/uploads` (fotky do R2) | 5 | – | ★★★ | Medusa (soubory) |
| `POST /admin/products` (Nový produkt) | 1 + nativní | 448 | ★★★ | **Rust** (možnosti „název + hodnoty“, ceny bez pravidel) |
| `DELETE /admin/products/:id` | 4 | 198 | ★★ | **Rust** (balíček / položka balíčku → Medusa) |
| `POST /admin/products/:id/variants/:id` (ceny, SKU, rozměry) | 2 + nativní | – | ★★★ | **Rust** (`manage_inventory: false` → Medusa) |
| `POST /admin/products/:id/variants/batch` (prodej bez skladu hromadně) | 3 | – | ★★ | **Rust** (`update`; `create`/`delete` → Medusa) |
| `POST /admin/inventory-items/:id/location-levels/:id` | nativní | 66 | ★★★ | **Rust** |
| `POST /admin/workbench/inventory/add-stock` (Sklad: doplnit/odebrat) | 1 | – | ★★★ | **Rust** |
| `POST /admin/collections/:id`, `POST /admin/product-categories/:id` (Rozdělení: název, pořadí v menu, obrázek) | 4 + 3 | – | ★★ | **Rust** (rank / rodič kategorie → Medusa) |
| `POST/DELETE /admin/workbench/products/:id/sale` (sleva u výrobku) | 4 + 2 | – | ★★ | **Rust** (při běžícím výprodeji → Medusa) |
| `POST/DELETE /admin/price-lists[/:id]` | 1 + nativní | 6 | ★ | **Rust** (pravidla skupin zákazníků → Medusa) |
| `POST /admin/promotions`, `POST/DELETE /admin/promotions/:id` (slevové kódy) | 2 + nativní | 228 / 253 | ★★ | **Rust** pro kód na objednávku (%, pevná částka); pravidla, cílení, kampaně → Medusa |
| `POST/DELETE /admin/customers/:id` | 1 + nativní | 255 (DELETE) | ★ | **Rust** (host; účet s identitou ano) |
| `POST /admin/reviews/status` (moderace) | 1 | – | ★★ | **Rust** (i e-mail autorovi) |
| `POST /admin/workbench/vyprodeje[/:id]`, `DELETE …` (výprodeje) | 4 + 2 + 1 | – | ★★ | Medusa |
| `POST /admin/products/:id/options/batch`, `POST/DELETE …/variants[/:id]` | 4 + 2 + 2 | – | ★★ | Medusa |
| `PATCH /admin/made-to-order/products/:id`, `…/orders/:id/actions`, poznámky | 3 + 2 + 2 | 8 | ★★ | Medusa |
| `GET/POST /admin/merchant-orders/:id/label`, `GET/POST …/tracking` | 1–2 každé | – | ★★★ | **Rust** (`rs/fulfil2`: sledování celé, štítek bez přístupů a GET; podání u ČP přes nAPI a dělení PDF vícekusové zásilky → Medusa) |
| `POST /admin/orders/:id/fulfillments`, `…/shipments`, `…/mark-as-delivered`, `…/fulfillments/:id/cancel`, `POST /admin/orders/:id/cancel`, `POST /admin/merchant-orders/mark-shipped` | nativní | 16 / – / 12 / 33 | ★★ | **Rust** (`rs/fulfil`; zrušení se zachycenou platbou a s poukazy `rs/claims`; nAPI ČP → Medusa) |
| `POST /admin/payments/:id/capture`, `…/refund` | nativní | 15 / 2 | ★★ | Medusa (díl plateb) |
| vratky, reklamace, výměny (`/admin/returns|claims|exchanges/**`), náhled rozpracované změny (`/admin/orders/:id/preview`) | nativní | 2–4 každé | ★ | **Rust** (`rs/returns`: `order_engine/{preview,returns,swaps}.rs`; potvrzení s dopravou vratky = vratná expedice u poskytovatele, volby s počítanou cenou, nové položky s vlastní cenou → Medusa) |
| úpravy objednávky v adminu (`/admin/order-edits/**`) | nativní | 2–4 | ★ | Medusa |
| `return-requests/:id/*` (rozhodnutí, vrácení peněz, dobropis) | modul Reklamace | – | ★★ | **Rust** (`src/claims`, větev `rs/claims`): decide, received, resolve, cancel, refund-account, refund, credit-note, cancel-order, `cancel-production` (`rs/returns`, i objednávka s dalším zbožím); Medusa: vrácení u objednávek se zakázkou, cizí jazyk, komponenty balíčků |
| `gift-vouchers` (+ `/:id/actions`, `limits`) | 1–2 | 36 / 26 | ★★ | Medusa |
| `bundled-products`, `merchant-catalog/*` (sezónní výběry), `courses/*`, `newsletter/*`, `texty`, `email-texty`, `dokumenty`, `international-shipping/cenik`, `shipping-rates`, `shipping-labels`, `idoklad/*`, `commission-inquiries/:id/create-order`, `navod/klipy` | 1–2 | – | ★–★★ | Medusa (`commission-inquiries/:id/status` a `notifications/:id/retry` už **Rust**) |
| nastavení Medusy (regiony, daně, doprava, sklady, API klíče, uživatelé) | nativní | 25–55 | ★ (jednorázové) | Medusa |

¹ v deníku jako `merchant-order.stage-changed` (událost).

### Co dělá Rust u každého zápisu navíc (vedlejší účinky jako Medusa)

- **Provozní deník** (`zapisovacProvozu`, middleware `/admin/*`): po odpovědi řádek
  `activity_event` s přečištěným tělem (`write/redakce.rs` = `redakce.ts`), u chyby stav
  `chyba` + alarm. Jen pro odpovědi Rustu — přeposlané zapisuje Medusa.
- **Obnova obchodu** (`obnovaObchoduPoZapisu`): po úspěšném zápisu za 700 ms jedno
  `{"everything": true}` na `/api/revalidate`.
- **Události a subscribery** (`write/events.rs`): `product.created/updated/deleted`,
  `product-variant.*`, `inventory-level.*`, `product-collection/category.*` → revalidate
  (cesty katalogu, sklad sloučeně po 2 s), menu (1,5 s), `product-shop-defaults` (kanál,
  ASCII adresa), `product-sku` (ES-…), `sync-discountable`, `default-backorder`,
  `default-inventory-level`, `default-shipping-profile`, `product-sale-refresh`,
  `provoz-events`; háček `productsUpdated` (název balíčku).
  `merchant-order.stage-changed` → deník, e-mail zákazníkovi (`order-preparing`,
  `order-ready`), zvonek + e-mail majitelce.
- **Výprodeje** (`vyprodej-sync`) Rust po zápisu nespouští — srovná je job `sync-vyprodeje`
  (větev `rs/jobs2`, v Meduse taky jako pojistka). Výrobek v kategorii s běžícím
  výprodejem se tak do výprodeje dostane až s jobem (do 15 min), ne hned.

### Pasti zápisů (naměřené)

- **Obrázky** výrobku mimo nový seznam se mažou **natvrdo**; ceny varianty bez `id` se
  vždy založí znovu a staré se smažou natvrdo (i se stejnou částkou) — `updatePriceSets_`.
- **Varianta** dostane `updated_at` při každé úpravě (i jen cen) — `upsertWithReplace`;
  výrobek jen při skutečné změně (MikroORM).
- **Odkazy modulů** (`link.create`) jsou `upsert` přes dvojici klíčů: znovu nastavený
  profil dopravy dostane **nové `id`**, `created_at` zůstane.
- **Smazání** výrobku i ceníku je měkké; ceník smaže jen své ceny. Smazání slevového kódu
  nechá metodu slevy (`promotion_application_method`) být.
- **Příznaky** (`flags`) vrátí `metadata` i s prázdnými texty, v DB je `mergeMetadata`
  smaže — odpověď a uložený stav se liší (tak to dělá Medusa).
- **Sleva u výrobku** při každé změně ceny varianty založí **nový** ceník a starý smaže.
- `merchant_order_state` má holý ULID bez předpony; událost fáze vydá workflow i bez změny.

## Jak se měřilo

1. Rust (`:9306`) s `ENGINE_PROXY_LOG=<soubor>` zapisuje za každý požadavek jeden řádek
   JSON: metoda, cesta s parametry, vzor routy (id → `:id`), stav, ms, kdo odpověděl
   (`x-engine`). Statické soubory `/app/*` se nezapisují (`src/proxylog.rs`).
2. Admin (`/app`) se servíruje přes Rust: proxy v souborech adminu přepíše zapečenou
   adresu backendu (`__BACKEND_URL__` = `backendUrl` z `medusa-config` = `http://localhost:9000`)
   na adresu, přes kterou prohlížeč přišel — admin pak volá Rust, ne Medusu. Platí pro
   vývojový (vite, `/app/@vite/env`) i sestavený admin (`assets/*.js`).
3. Přihlášení v adminu: `POST /auth/user/emailpass` → `POST /auth/session` (cookie
   `connect.sid`, session v paměti Rustu). Požadavky, které Rust přepošle Meduse, dostanou
   tentýž kontext jako `Authorization: Bearer` (Medusa session Rustu nezná) — admin tak
   funguje celý, i se zápisy.
4. `tools/admin-crawl.mjs` (Playwright, bez hlavy) se přihlásí a projde všechny sekce menu
   (Medusa i rozšíření projektu `backend/src/admin/routes/**`, 65 stránek), u seznamů otevře
   detail (1–5 řádků), detail výrobku (nativní `/products/:id`, vlastní `/produkt/:id`)
   a variantu. Jen čte — kliká na odkazy a řádky, ne na tlačítka.
5. `tools/admin-coverage.mjs <log>…` udělá souhrn a tabulku, `--save=tools/admin-pokryti.json`
   uloží odlišné požadavky (346) jako vstup srovnání `tools/admin-check.mjs`.

```sh
cd backend-rs
ENGINE_PROXY_LOG=target/log.jsonl cargo run          # Rust :9306 (backend-rs/.env)
node tools/admin-crawl.mjs                          # procházka adminu přes Rust
node tools/admin-coverage.mjs target/log.jsonl --md # tabulka
node tools/admin-check.mjs                          # Medusa :9000 vs Rust :9306
```

## Souhrn

Procházka 130 stránek adminu (6 360 volání API; dvě procházky — po sekcích menu a detaily):

| | rout | volání |
|---|---|---|
| celkem odlišných | **144** | 6 360 |
| čtení (GET) | 141 | 6 357 |
| zápis | 3 (`POST /auth/user/emailpass`, `POST /auth/session`, `POST /admin/newsletter/preview` — náhled, nic neukládá) | 3 |
| standardní Medusa | 70 | 5 856 (92 %) |
| vlastní projektu (`backend/src/api/admin/**`) | 71 z 143 v kódu (89 jich má GET) | 496 |
| `/auth/*` | 3 | 5 |

Proč tolik volání standardních rout: **každé načtení stránky** adminu Medusy 2.18 pustí ~30
dotazů napřed — `users/me`, `stores`, `feature-flags`, `layouts/*`, `notifications`
(zvonek) a hlavně předvyplnění globálního hledání (`?q=&limit=3&fields=…` na 17 seznamech:
`api-keys` ×2, `sales-channels`, `regions`, `stock-locations`, `product-tags`, `product-types`,
`orders`, `products`, `product-variants`, `customers`, `customer-groups`, `product-categories`,
`collections`, `inventory-items`, `promotions`, `campaigns`, `price-lists`, `return-reasons`,
`tax-regions`, `users`, `shipping-profiles`). To je 85 % všech volání.

Nejčastější vlastní routy: `navod/klipy` (57 — otazníky s GIFy na každé stránce),
`merchant-orders` (32), `merchant-settings` (28), `workbench/test-mode` (20),
`gift-vouchers` (16), `merchant-orders/backfill` (16), `workbench/cms-config` (16),
`workbench/products/:id` (15), `international-shipping` (12), `return-requests` (11),
`reviews` (11), `workbench/products` (11), `commission-inquiries` (10), `workbench/orders` (10),
`workbench/vyprodeje` (10).

**Po části 1 (140 stránek, 3 259 volání): Rust 2 836 (87 %), Medusa 423.**

**Po části 2 (5. 12., 141 stránek, 3 274 volání, i se stavy objednávek z
`tools/admin-orders-fixtures.mjs`): Rust odpověděl na 3 051 (93,2 %), Medusa na 223** —
jen vlastní routy projektu, které Rust ještě neumí (`merchant-orders` 16, `workbench/products/:id`
15, `workbench/vyprodeje` 11, `shipping-options` 8, `return-requests` 8, …), náhled objednávky
s rozpracovanou úpravou (2) a stromy kategorií. Jediná chyba ≥ 500 je `email-texty` 503 přímo
z Medusy (i dřív). Shoda: `tools/admin-check.mjs` — 1 319 požadavků, Rust odpověděl na 1 131,
shodně 1 130 (zbylá 1 = pořadí variant v `products?q=x y`, mění se podle plánu dotazu
i u Rustu z main), tajný API klíč a přihlášení 22/22.

**Po části 3 (5. 12., stejná procházka, 141 stránek, 3 264 volání): Rust 3 047 (93,4 %),
Medusa 217** — čtení se v části 3 nepřidávala (zápisy přednostně); zbývající čtení viz
„Co zbývá“ (nejčastější `merchant-orders` 16, `workbench/products/:id` 15,
`workbench/vyprodeje` 11, `shipping-options` 8, `return-requests` 8, `operations/emails` 7).

Medián odezvy GET (část 1):
Rust 1 ms, Medusa 25 ms (p95 10 ms / 167 ms). Žádná chyba navíc. Po routách viz sloupec
„Teď odpovídá“ v tabulce níž, shodu odpovědí `tools/admin-check.mjs`.

## Co Rust umí (část 1)

Přihlášení:
- `POST /auth/user/emailpass` — stejná identita emailpass jako zákazník, token
  `actor_type: "user"`, `app_metadata.user_id`; token je **bajtově stejný tvar** jako z Medusy
  (HS256, stejné nároky a platnost) — token z Medusy platí v Rustu a naopak (ověřeno).
- `authenticate("user", ["session", "bearer", "api-key"])` pro `/admin/*`: session Rustu,
  Bearer (i z Medusy); tajný API klíč (`Basic sk_…`) a session vydaná Medusou → přepošle se
  Meduse; `Bearer sk_…` → stejná rada jako Medusa; `/admin/feature-flags` bez přihlášení.
- registrace / obnova hesla správce, MFA → Medusa.

Čtení (obecně přes `src/admin/graph.rs` — `query.graph` v Rustu):

| Oblast | Routy |
|---|---|
| účet | `users/me`, `users`, `users/:id`, `invites`, `invites/:id` |
| nastavení | `stores`, `stores/:id`, `regions`, `regions/:id`, `currencies`, `currencies/:code`, `sales-channels`, `sales-channels/:id`, `stock-locations`, `stock-locations/:id` (i fulfillment sety, zóny, možnosti dopravy), `shipping-profiles`, `tax-regions`, `tax-rates`, `return-reasons`, `refund-reasons`, `price-preferences`, `api-keys`, `api-keys/:id`, `workflows-executions`, `notifications`, `feature-flags`, `plugins`, `layouts/configurations`, `layouts/:zone/configuration` |
| katalog | `products`, `products/:id`, `products/:id/variants`, `products/:id/variants/:id`, `product-variants`, `product-categories`, `product-categories/:id` (stromy → Medusa), `collections`, `product-tags`, `product-types` (vše i `/:id`) |
| sklad | `inventory-items`, `inventory-items/:id`, `reservations`, `reservations/:id` |
| ceny a akce | `price-lists`, `price-lists/:id`, `price-lists/:id/prices`, `promotions`, `promotions/:id` (i podle kódu), `campaigns`, `campaigns/:id` |
| zákazníci | `customers`, `customers/:id`, `customer-groups`, `customer-groups/:id` |
| vlastní | `navod/klipy`, `workbench/test-mode`, `workbench/cms-config` |

Parametry jako Medusa: `fields` (`+`, `-`, `*`, náhrada výchozích), `limit`/`offset`
(výchozí podle validátoru každé routy), `order` (`-x`; neznámý sloupec → Medusa),
`q` (každé slovo zvlášť, OR přes `.searchable()` sloupce a prohledávané vztahy),
filtry (rovnost, pole, `$eq/$ne/$gt/$gte/$lt/$lte/$like/$ilike`, `null`), filtry přes
odkazy (`sales_channel_id`, `location_id`, `publishable_key_id`, `customers[id]`,
`category_id`, `tag_id`, `price_list_id`…), počty, chyby (`Unrecognized fields`,
`Expected type: 'number'`, hlášky „nenalezeno“ — i `200 {}`, kde je Medusa vrací).
Co neumí (`$and`, `$or`, `$contains`, `option_id`, filtry `variants[…]`, stromy kategorií,
řazení přes vztahy) → celý požadavek Meduse.

Srovnání: **`tools/admin-check.mjs` — 857 požadavků (346 ze záznamu + varianty filtrů,
polí, stránkování, řazení, `q`, chyb a detailů), Rust odpověděl na 652, shodně 652;
přihlášení a tokeny 12/12.** Zbytek (205) přeposlal Meduse.

## Pasti (proč je kód, jak je)

- **Tvar entit = serializace Medusy**, ne řádek tabulky: nenačtený vztah „k jednomu“ uvnitř
  modulu je `{id}` (nebo `null`), kolekce chybí, vztah na typ výš v cestě se vynechá.
  Holé jméno vztahu ve `fields` (`…,collection`) = jen `{id}`, u kolekce nic.
- **Odkazy mezi moduly** (link tabulky) vrací joiner vždy s klíčem cíle (`sales_channels.name`
  → i `id`); `promotion.campaign` a `price.price_set` se chovají stejně a přidají i cizí klíč
  (`campaign_id`, `price_set_id`). Záznamy linku (`variant.inventory_items`) spojuje podle
  `variant_id`, ne `id`.
- **`with_deleted`** validátor přijme všude, použijí ho jen výrobky.
- **Výchozí řazení**: `id ASC` (moduly), oznámení `-created_at` (výchozí hodnota validátoru),
  kategorie `id, rank`.
- **`q`**: u `shipping-profiles` a `price-preferences` ho Medusa přijme a nepoužije;
  u rezervací hledá i v položce skladu, u variant ve výrobku; u kategorií filtruje i načteného
  rodiče (nevyhoví → `parent_category: null`), děti ne.
- **Výrobky**: neznámé parametry validátor propustí (200, ne 400). Možnosti jsou v 2.18
  sdílené (`product_product_option`), hodnoty se filtrují na povolené pro výrobek.
  Obrázky varianty = obecné obrázky výrobku + přiřazené (pod výrobkem v pořadí `rank`,
  samostatně podle `id`). Ceny variant = `price_set.prices` **bez cen ceníků** v pevném tvaru
  `{id, amount, currency_code, min/max_quantity, variant_id, created_at, updated_at, rules}`.
  Hodnota možnosti u varianty ukazuje celou možnost, když se načetla u výrobku (identitní mapa).
- **`reserved_quantity` / `stocked_quantity`** položky skladu jsou „lazy“ vzorce: spočtou se
  jen vyjmenované; u `*inventory` jsou `null`.
- **`timestamp without time zone`** (`workflow_execution`): node-postgres ho čte jako místní čas
  serveru — Medusa tedy vrací čas posunutý o pásmo. Rust stejně (`db.rs`).
- Čísla z JSON sloupců: `serde_json` s `float_roundtrip`, jinak se liší poslední číslice.
- `currencies?fields=id` → položky `null` (měna nemá `id`), detail 404.

## Hotovo v části 2

- **Objednávky**: `orders` (seznam, `q`, filtry, řazení), `orders/:id` (+ `?version=`, součty,
  platby, expedice, akce, zákazník, kanál, region, varianty a výrobky položek, balné pod
  výrobkem), `orders/:id/preview` (bez rozpracované změny), `orders/:id/changes`,
  `orders/:id/delay` (projekt), `draft-orders` (+ `/:id`), `returns`, `claims`, `exchanges`
  (podle `order_id`, stavu…). Pasti viz README (pořadí položek, identitní mapa plateb…).
- **Vlastní**: `merchant-settings`, `merchant-orders/backfill`, `gift-vouchers` (+ `q`,
  `order_id`, `used_in_order_id`), `reviews`, `return-requests/counts`.
- **Tajný API klíč** (`Basic sk_…` i base64 `sk_…:`) ověřuje Rust (`scrypt` jako Medusa).

## Co zbývá (po části 3)

Zápisy: viz sloupec „Teď“ v seznamu zápisů výš — hlavně expedice, zásilky a štítky ČP,
zachycení a vrácení plateb (`payment.captured` → faktura iDoklad, věrnostní kód, kurzy,
poukazy), zrušení a úpravy objednávek, vratky/reklamace, výprodeje, zakázky, poukazy,
kurzy, texty obchodu (`shop_texts`, `/admin/texty`), nahrávání fotek (`uploads`).
Čtení: jako po části 2 níž, bez `commission-inquiries` (+ `counts`), které jsou teď v Rustu.

## Co zbývalo po části 2, podle četnosti

1. **Vlastní čtení projektu s logikou**: `merchant-orders` (+ `/:id`, `product-links`;
   `label` a `tracking` se ptají České pošty → zůstanou Meduse, dokud nebude klient ČP
   v Rustu), `workbench/products/:id` (+ `sale`, `vyprodej`), `workbench/vyprodeje`,
   `workbench/*` ostatní, `return-requests` (seznam s penězi `enrichWithMoney`),
   `operations/*`, `made-to-order/*`, `idoklad/orders/:id` (jen čte uložené doklady, iDoklad
   nevolá — ověřit), `international-shipping` (+ `cenik`), `commission-inquiries` (+ `counts`,
   rozbor textu oznámení), `dokumenty`, `osirele-ucty`, `shipping-rates`, `shipping-labels`,
   `courses/*`, `newsletter/*`, `merchant-catalog/*` (GET kategorií **zapisuje** — viz nález),
   `bundled-products`, `texty`, `email-texty`, `products/:id/wishlist`.
2. Medusa: `shipping-options` (ceny a pravidla), `orders/:id/line-items`, `promotions/:id/*-rules`,
   `inventory-items/:id/location-levels`, stromy kategorií (`include_*_tree`),
   `fulfillment-providers`, `payments/payment-providers`, `tax-providers`, náhled objednávky
   s rozpracovanou změnou (výpočet akcí `applyChangesToOrder`).
3. **Zápisy** (dnes proxy): výrobky, varianty, ceny, sklad, objednávky (expedice, zásilky,
   vratky, úpravy), zákazníci, nastavení a vlastní POST/DELETE routy projektu.
4. Drobnosti: ETag/304, deník provozu (`zapisovacProvozu` zapisuje i GET s chybou ≥ 500).

## Co zbývalo po části 1 (archiv)

1. **Objednávky** (186 volání hledání při každém načtení + seznam, detail, panely):
   seznam vždy vrací `items.*` s `detail` (order_item podle verze objednávky), `payment_status`
   a `fulfillment_status` (`getLastPaymentStatus` / `getLastFulfillmentStatus`); detail potřebuje
   součty objednávky (`decorateOrderTotals`: položky, doprava, slevy, daně, kredity, BigNumber),
   `orders/:id/preview`, `orders/:id/changes`, `returns`/`claims`/`exchanges?order_id=`,
   úpravu odpovědi projektu (`packagingUnderProductsInAdminOrder` — balné pod výrobkem).
   `draft-orders` totéž.
2. **Vlastní čtení projektu** podle četnosti: `merchant-orders` (+ `/:id`, `label`, `tracking`,
   `product-links`, `backfill`), `merchant-settings` (parser výchozích hodnot
   `lib/merchant-settings.ts`), `gift-vouchers`, `international-shipping`, `return-requests`
   (+ `counts`), `reviews`, `commission-inquiries` (+ `counts`), `workbench/*` (products, orders,
   inventory, customers, statistics, vyprodeje, discounts, materials, storefront-check),
   `operations/*` (summary, statistics, emails, payments, products, provoz, catalog-health,
   discounts), `made-to-order/*`, `idoklad/orders/:id`, `orders/:id/delay`, `dokumenty`,
   `osirele-ucty`, `shipping-rates`, `shipping-labels`, `courses/*`, `newsletter/*`,
   `merchant-catalog/*`, `bundled-products`, `texty`, `email-texty`, `products/:id/wishlist`.
3. **Zápisy** (admin je dnes posílá Meduse přes proxy): úpravy výrobků, variant, cen, skladu,
   objednávek (fulfillment, zásilky, vrácení, úpravy), zákazníků, nastavení; workflow Medusy
   a vlastní zápisové routy (`backend/src/api/admin/**` POST/DELETE). Proti tomu stejné
   srovnání se zápisem do vlastních testovacích dat.
4. Drobnosti: tajný API klíč (`Basic sk_…`, `apiKeyModule.authenticate`), `shipping-options`
   (ceny ze sady cen a pravidla), `fulfillment-providers`, `payments/payment-providers`,
   `tax-providers`, stromy kategorií, ETag/304 (Medusa posílá `W/"…"` z express, admin to
   jen šetří přenosem), deník provozu (`zapisovacProvozu` zapisuje i GET s chybou ≥ 500).

## Tabulka rout

Sloupec „Teď odpovídá“ = kdo odpověděl při stejné procházce přes Rust po části 2 (5. 12., 141 stránek, 3 274 volání).
| # | Metoda | Routa | Volání | Typ | Druh | Stavy | Teď odpovídá |
|---|---|---|---|---|---|---|---|
| 1 | GET | `/admin/layouts/:zone/configuration` | 493 | čtení | Medusa | 200×80 304×413 | Rust |
| 2 | GET | `/admin/api-keys` | 377 | čtení | Medusa | 200×11 304×366 | Rust |
| 3 | GET | `/admin/sales-channels` | 224 | čtení | Medusa | 200×12 304×212 | Rust |
| 4 | GET | `/admin/regions` | 203 | čtení | Medusa | 200×9 304×194 | Rust |
| 5 | GET | `/admin/stock-locations` | 199 | čtení | Medusa | 200×10 304×189 | Rust |
| 6 | GET | `/admin/product-tags` | 198 | čtení | Medusa | 200×7 304×191 | Rust |
| 7 | GET | `/admin/product-types` | 198 | čtení | Medusa | 200×7 304×191 | Rust |
| 8 | GET | `/admin/orders` | 197 | čtení | Medusa | 200×15 304×182 | Rust |
| 9 | GET | `/admin/products` | 196 | čtení | Medusa | 200×10 304×186 | Rust |
| 10 | GET | `/admin/product-categories` | 195 | čtení | Medusa | 200×10 304×185 | Rust 94 / Medusa 2 |
| 11 | GET | `/admin/collections` | 194 | čtení | Medusa | 200×8 304×186 | Rust |
| 12 | GET | `/admin/customer-groups` | 193 | čtení | Medusa | 200×9 304×184 | Rust 92 / Medusa 3 |
| 13 | GET | `/admin/shipping-profiles` | 190 | čtení | Medusa | 200×5 304×185 | Rust |
| 14 | GET | `/admin/customers` | 189 | čtení | Medusa | 200×10 304×179 | Rust |
| 15 | GET | `/admin/inventory-items` | 188 | čtení | Medusa | 200×6 304×182 | Rust |
| 16 | GET | `/admin/promotions` | 188 | čtení | Medusa | 200×9 304×179 | Rust |
| 17 | GET | `/admin/feature-flags` | 187 | čtení | Medusa | 200×3 304×184 | Rust |
| 18 | GET | `/admin/return-reasons` | 187 | čtení | Medusa | 200×7 304×180 | Rust |
| 19 | GET | `/admin/campaigns` | 186 | čtení | Medusa | 200×7 304×179 | Rust |
| 20 | GET | `/admin/price-lists` | 186 | čtení | Medusa | 200×5 304×181 | Rust |
| 21 | GET | `/admin/tax-regions` | 186 | čtení | Medusa | 200×6 304×180 | Rust |
| 22 | GET | `/admin/users` | 186 | čtení | Medusa | 200×5 304×181 | Rust |
| 23 | GET | `/admin/users/me` | 185 | čtení | Medusa | 200×3 304×182 | Rust |
| 24 | GET | `/admin/layouts/configurations` | 183 | čtení | Medusa | 200×3 304×180 | Rust |
| 25 | GET | `/admin/notifications` | 183 | čtení | Medusa | 200×12 304×171 | Rust |
| 26 | GET | `/admin/product-variants` | 183 | čtení | Medusa | 200×3 304×180 | Rust |
| 27 | GET | `/admin/stores` | 165 | čtení | Medusa | 200×3 304×162 | Rust |
| 28 | GET | `/admin/navod/klipy` | 64 | čtení | vlastní | 200×3 304×61 | Rust |
| 29 | GET | `/admin/merchant-orders` | 32 | čtení | vlastní | 200×10 304×22 | Medusa |
| 30 | GET | `/admin/merchant-settings` | 29 | čtení | vlastní | 200×3 304×26 | Rust |
| 31 | GET | `/admin/products/:id` | 21 | čtení | Medusa | 200×12 304×9 | Rust |
| 32 | GET | `/admin/returns` | 21 | čtení | Medusa | 200×18 304×3 | Rust |
| 33 | GET | `/admin/workbench/test-mode` | 20 | čtení | vlastní | 200×2 304×18 | Rust |
| 34 | GET | `/admin/price-lists/:id/prices` | 18 | čtení | Medusa | 200×12 304×6 | Rust |
| 35 | GET | `/admin/gift-vouchers` | 16 | čtení | vlastní | 200×14 304×2 | Rust |
| 36 | GET | `/admin/merchant-orders/backfill` | 16 | čtení | vlastní | 200×2 304×14 | Rust |
| 37 | GET | `/admin/workbench/cms-config` | 16 | čtení | vlastní | 200×2 304×14 | Rust |
| 38 | GET | `/admin/workbench/vyprodeje` | 16 | čtení | vlastní | 200×3 304×13 | Medusa |
| 39 | GET | `/admin/workbench/products/:id` | 15 | čtení | vlastní | 200×3 304×12 | Medusa |
| 40 | GET | `/admin/reviews` | 14 | čtení | vlastní | 200×7 304×7 | Rust |
| 41 | GET | `/admin/reservations` | 13 | čtení | Medusa | 200×10 304×3 | Rust |
| 42 | GET | `/admin/international-shipping` | 12 | čtení | vlastní | 200×6 304×6 | Medusa |
| 43 | GET | `/admin/return-requests` | 11 | čtení | vlastní | 200×10 304×1 | Medusa |
| 44 | GET | `/admin/workbench/products` | 11 | čtení | vlastní | 200×4 304×7 | Medusa |
| 45 | GET | `/admin/commission-inquiries` | 10 | čtení | vlastní | 200×2 304×8 | Medusa |
| 46 | GET | `/admin/shipping-options` | 10 | čtení | Medusa | 200×3 304×7 | Medusa |
| 47 | GET | `/admin/workbench/orders` | 10 | čtení | vlastní | 200×6 304×4 | Medusa |
| 48 | GET | `/admin/dokumenty` | 9 | čtení | vlastní | 200×3 304×6 | Medusa |
| 49 | GET | `/admin/operations/emails` | 9 | čtení | vlastní | 200×9 | Medusa |
| 50 | GET | `/admin/made-to-order/orders/:id` | 8 | čtení | vlastní | 200×6 304×2 | Medusa |
| 51 | GET | `/admin/orders/:id` | 8 | čtení | Medusa | 200×7 304×1 | Rust |
| 52 | GET | `/admin/workbench/inventory` | 8 | čtení | vlastní | 200×2 304×6 | Medusa |
| 53 | GET | `/admin/claims` | 7 | čtení | Medusa | 200×6 304×1 | Rust |
| 54 | GET | `/admin/exchanges` | 7 | čtení | Medusa | 200×6 304×1 | Rust |
| 55 | GET | `/admin/idoklad/orders/:id` | 7 | čtení | vlastní | 200×6 304×1 | Medusa |
| 56 | GET | `/admin/merchant-orders/:id` | 7 | čtení | vlastní | 200×6 304×1 | Medusa |
| 57 | GET | `/admin/merchant-orders/:id/product-links` | 7 | čtení | vlastní | 200×6 304×1 | Medusa |
| 58 | GET | `/admin/operations/statistics` | 7 | čtení | vlastní | 200×7 | Medusa |
| 59 | GET | `/admin/orders/:id/delay` | 7 | čtení | vlastní | 200×6 304×1 | Rust |
| 60 | GET | `/admin/orders/:id/changes` | 7 | čtení | Medusa | 200×6 304×1 | Rust |
| 61 | GET | `/admin/orders/:id/preview` | 7 | čtení | Medusa | 200×6 304×1 | Rust 5 / Medusa 2 |
| 62 | GET | `/admin/plugins` | 7 | čtení | Medusa | 200×2 304×5 | Rust |
| 63 | GET | `/admin/price-preferences` | 7 | čtení | Medusa | 200×4 304×3 | Rust |
| 64 | GET | `/admin/made-to-order/products` | 6 | čtení | vlastní | 200×2 304×4 | Medusa |
| 65 | GET | `/admin/product-categories/:id` | 6 | čtení | Medusa | 200×4 304×2 | Rust 2 / Medusa 4 |
| 66 | GET | `/admin/sales-channels/:id` | 6 | čtení | Medusa | 200×2 304×4 | Rust |
| 67 | GET | `/admin/workbench/materials` | 6 | čtení | vlastní | 200×1 304×5 | Medusa |
| 68 | GET | `/admin/workbench/products/:id/sale` | 6 | čtení | vlastní | 200×3 304×3 | Medusa |
| 69 | GET | `/admin/workbench/products/:id/vyprodej` | 6 | čtení | vlastní | 200×3 304×3 | Medusa |
| 70 | GET | `/admin/commission-inquiries/counts` | 5 | čtení | vlastní | 200×3 304×2 | Medusa |
| 71 | GET | `/admin/inventory-items/:id` | 5 | čtení | Medusa | 200×3 304×2 | Rust |
| 72 | GET | `/admin/operations/summary` | 5 | čtení | vlastní | 200×5 | Medusa |
| 73 | GET | `/admin/osirele-ucty` | 5 | čtení | vlastní | 200×3 304×2 | Medusa |
| 74 | GET | `/admin/workbench/storefront-check` | 5 | čtení | vlastní | 200×5 | Medusa |
| 75 | GET | `/admin/campaigns/:id` | 4 | čtení | Medusa | 200×2 304×2 | Rust |
| 76 | GET | `/admin/currencies` | 4 | čtení | Medusa | 200×2 304×2 | Rust |
| 77 | GET | `/admin/international-shipping/cenik` | 4 | čtení | vlastní | 200×2 304×2 | Medusa |
| 78 | GET | `/admin/merchant-orders/:id/label` | 4 | čtení | vlastní | 200×3 304×1 | – |
| 79 | GET | `/admin/merchant-orders/:id/tracking` | 4 | čtení | vlastní | 200×3 304×1 | – |
| 80 | GET | `/admin/price-lists/:id` | 4 | čtení | Medusa | 200×2 304×2 | Rust |
| 81 | GET | `/admin/promotions/:id` | 4 | čtení | Medusa | 200×2 304×2 | Rust |
| 82 | GET | `/admin/refund-reasons` | 4 | čtení | Medusa | 200×4 | Rust |
| 83 | GET | `/admin/return-requests/counts` | 4 | čtení | vlastní | 200×2 304×2 | Rust |
| 84 | GET | `/admin/shipping-rates` | 4 | čtení | vlastní | 200×2 304×2 | Medusa |
| 85 | GET | `/admin/stock-locations/:id` | 4 | čtení | Medusa | 200×2 304×2 | Rust |
| 86 | GET | `/admin/workbench/discounts` | 4 | čtení | vlastní | 200×2 304×2 | Medusa |
| 87 | GET | `/admin/customers/:id` | 3 | čtení | Medusa | 200×2 304×1 | Rust |
| 88 | GET | `/admin/inventory-items/:id/location-levels` | 3 | čtení | Medusa | 200×2 304×1 | Medusa |
| 89 | GET | `/admin/made-to-order/products/:id` | 3 | čtení | vlastní | 200×3 | Medusa |
| 90 | GET | `/admin/products/:id/variants` | 3 | čtení | Medusa | 200×3 | Rust |
| 91 | GET | `/admin/products/:id/variants/:id` | 3 | čtení | Medusa | 200×3 | Rust |
| 92 | GET | `/admin/products/:id/wishlist` | 3 | čtení | vlastní | 200×3 | Medusa |
| 93 | GET | `/admin/translations/settings` | 3 | čtení | Medusa | 404×3 | Medusa |
| 94 | GET | `/admin/workbench/customers/:id` | 3 | čtení | vlastní | 200×2 304×1 | Medusa |
| 95 | GET | `/admin/workbench/customers/:id/emails` | 3 | čtení | vlastní | 200×2 304×1 | Medusa |
| 96 | POST | `/auth/session` | 3 | zápis | auth | 200×3 | Rust |
| 97 | POST | `/auth/user/emailpass` | 3 | zápis | auth | 200×3 | Rust |
| 98 | GET | `/admin/api-keys/:id` | 2 | čtení | Medusa | 200×1 304×1 | Rust |
| 99 | GET | `/admin/bundled-products` | 2 | čtení | vlastní | 200×2 | Medusa |
| 100 | GET | `/admin/collections/:id` | 2 | čtení | Medusa | 200×1 304×1 | Rust |
| 101 | GET | `/admin/courses/cancellation-requests` | 2 | čtení | vlastní | 200×2 | Medusa |
| 102 | GET | `/admin/courses/reservation-requests` | 2 | čtení | vlastní | 200×2 | Medusa |
| 103 | GET | `/admin/courses/terms` | 2 | čtení | vlastní | 200×2 | Medusa |
| 104 | GET | `/admin/courses/terms/:id` | 2 | čtení | vlastní | 200×2 | Medusa |
| 105 | GET | `/admin/draft-orders` | 2 | čtení | Medusa | 200×2 | Rust |
| 106 | GET | `/admin/email-texty` | 2 | čtení | vlastní | 503×2 | Medusa |
| 107 | GET | `/admin/gift-vouchers/limits` | 2 | čtení | vlastní | 200×2 | Medusa |
| 108 | GET | `/admin/merchant-catalog/categories` | 2 | čtení | vlastní | 200×2 | Medusa |
| 109 | GET | `/admin/merchant-catalog/collections` | 2 | čtení | vlastní | 200×2 | Medusa |
| 110 | GET | `/admin/merchant-catalog/seasonal-selections` | 2 | čtení | vlastní | 200×2 | Medusa |
| 111 | GET | `/admin/newsletter/campaigns` | 2 | čtení | vlastní | 200×2 | Medusa |
| 112 | GET | `/admin/newsletter/drafts` | 2 | čtení | vlastní | 200×2 | Medusa |
| 113 | GET | `/admin/newsletter/subscribers` | 2 | čtení | vlastní | 200×2 | Medusa |
| 114 | GET | `/admin/operations/catalog-health` | 2 | čtení | vlastní | 200×2 | Medusa |
| 115 | GET | `/admin/operations/discounts` | 2 | čtení | vlastní | 200×2 | Medusa |
| 116 | GET | `/admin/operations/payments` | 2 | čtení | vlastní | 200×2 | Medusa |
| 117 | GET | `/admin/operations/products` | 2 | čtení | vlastní | 200×2 | Medusa |
| 118 | GET | `/admin/operations/provoz` | 2 | čtení | vlastní | 200×2 | Medusa |
| 119 | GET | `/admin/promotions/:id/buy-rules` | 2 | čtení | Medusa | 200×1 304×1 | Medusa |
| 120 | GET | `/admin/promotions/:id/rules` | 2 | čtení | Medusa | 200×1 304×1 | Medusa |
| 121 | GET | `/admin/promotions/:id/target-rules` | 2 | čtení | Medusa | 200×1 304×1 | Medusa |
| 122 | GET | `/admin/regions/:id` | 2 | čtení | Medusa | 200×1 304×1 | Rust |
| 123 | GET | `/admin/reservations/:id` | 2 | čtení | Medusa | 200×1 304×1 | Rust |
| 124 | GET | `/admin/shipping-labels` | 2 | čtení | vlastní | 200×2 | Medusa |
| 125 | GET | `/admin/texty` | 2 | čtení | vlastní | 200×2 | Medusa |
| 126 | GET | `/admin/users/:id` | 2 | čtení | Medusa | 200×1 304×1 | Rust |
| 127 | GET | `/admin/workbench/customers` | 2 | čtení | vlastní | 200×2 | Medusa |
| 128 | GET | `/admin/workbench/customers/statistics` | 2 | čtení | vlastní | 200×2 | Medusa |
| 129 | GET | `/admin/workbench/inventory/statistics` | 2 | čtení | vlastní | 200×2 | Medusa |
| 130 | GET | `/admin/workbench/orders/statistics` | 2 | čtení | vlastní | 200×2 | Medusa |
| 131 | GET | `/admin/workbench/product-sales` | 2 | čtení | vlastní | 200×2 | Medusa |
| 132 | GET | `/admin/workbench/products/statistics` | 2 | čtení | vlastní | 200×2 | Medusa |
| 133 | GET | `/admin/workflows-executions` | 2 | čtení | Medusa | 200×2 | Rust |
| 134 | GET | `/admin/workflows-executions/:id` | 2 | čtení | Medusa | 200×2 | Rust |
| 135 | GET | `/auth/mfa/factors` | 2 | čtení | auth | 200×2 | Medusa |
| 136 | GET | `/admin/fulfillment-providers` | 1 | čtení | Medusa | 200×1 | Medusa |
| 137 | GET | `/admin/invites` | 1 | čtení | Medusa | 200×1 | – |
| 138 | GET | `/admin/made-to-order/orders/:id/notes` | 1 | čtení | vlastní | 200×1 | – |
| 139 | GET | `/admin/made-to-order/shipping-options` | 1 | čtení | vlastní | 200×1 | – |
| 140 | POST | `/admin/newsletter/preview` | 1 | zápis | vlastní | 500×1 | – |
| 141 | GET | `/admin/payments/payment-providers` | 1 | čtení | Medusa | 200×1 | – |
| 142 | GET | `/admin/tax-providers` | 1 | čtení | Medusa | 200×1 | – |
| 143 | GET | `/admin/tax-rates` | 1 | čtení | Medusa | 200×1 | Rust |
| 144 | GET | `/admin/tax-regions/:id` | 1 | čtení | Medusa | 200×1 | Rust |
