# backend-rs

Backend ValeEcom v Rustu. Běží **vedle Medusy nad stejnou databází** (a se stejným
Studiem), mluví stejným API (`/store/*`, později `/admin/*`, `/auth/*`). Co ještě
neumí, přepošle Meduse (`MEDUSA_URL`), takže storefront může mířit na Rust celý.

```
storefront ──► backend-rs :9300 ──(neumím)──► Medusa :9000
                    │                            │
                    └──────── Postgres ──────────┘   (stejná DB, Rust jen čte)
```

## Spuštění

```sh
# jednou: Rust (viz níž), pak
cp backend/.env backend-rs/.env        # nebo nic — chybějící se vezme z backend/.env
cd backend-rs
cargo run -- status                     # databáze, Medusa, Studio
cargo run -- check                      # schéma DB proti Meduse 2.18
cargo run                               # API na :9300
node tools/smoke.mjs                    # zkušební volání: Medusa vs Rust vedle sebe
node ../tools/engine-diff/diff.mjs --only=regions   # velký srovnávací test
```

## Bezpečnost

- Výchozí je **jen čtení**: každé spojení má `default_transaction_read_only = on`.
- `ENGINE_WRITE=1` povolí zápis jen nad místní databází; nad vzdálenou ještě
  `ENGINE_ALLOW_REMOTE_WRITE=1`.
- Schéma sdílené databáze vlastní Medusa. `migrate` ho nad ní nezmění, jen zkontroluje.

## Migrace

- `migrations/0002_reference_data.sql` — číselníky, které Medusa zakládá až při startu
  (měny, země bez regionu, poskytovatelé plateb/dopravy/notifikací/daní):
  `node tools/schema-snapshot.mjs --reference`.
- `migrations/0001_medusa_baseline.sql` — celé schéma Medusy 2.18 (182 tabulek,
  vč. záznamů jejích migrací), snímek z místní databáze. Pouští se jen do **prázdné**
  databáze (`ENGINE_WRITE=1 cargo run -- migrate`).
- `schema/medusa-schema.json` — tabulky a sloupce pro `check`.
- Obnovit snímek po aktualizaci Medusy: `node tools/schema-snapshot.mjs`.

## Hotové routy

| Routa | Stav |
|---|---|
| `GET /health` | Rust |
| `GET /store/regions`, `/store/regions/:id` | Rust (fields, order, limit/offset, q, filtry, chyby jako Medusa) |
| `GET /store/products`, `/store/products/:id` | Rust: filtry, `q`, kanály klíče, `calculated_price` (`store/pricing.rs`), `inventory_quantity` (`store/inventory.rs`), `*bundle`. `country_code`/`province`/`cart_id` (daně, košík), operátory u dat, filtry variant/možností a přihlášený zákazník při cenách pro skupiny → Medusa |
| `GET /store/product-categories`, `/:id` | Rust (`include_*_tree` → Medusa) |
| `GET /store/collections`, `/:id` | Rust |
| `GET /store/shop-status` | Rust (nastavení obchodu ze `store.metadata`) |
| `GET /store/products/:id/reviews` | Rust |
| `GET /store/price-history/reference` | Rust (§ 12a — nejnižší cena za 30 dní) |
| `GET /store/texty`, `/store/legal/facts`, `/store/legal/shipping-prices` | Rust (`store/texty.rs`). Texty obchodu = `assets/texty-obchodu.json` (generuje `pnpm texty` ve storefrontu ze `src/lib/texts.ts`), výchozí právní údaje = `assets/pravni-udaje.json`; v Rustu se nepřepisují; srovnání `node tools/texty-check.mjs` |
| `POST /auth/customer/emailpass` (+`/register`, `/reset-password`, `/update`) | Rust (`src/auth`) |
| `POST/DELETE /auth/session`, `POST /auth/token/refresh` | Rust |
| `POST /store/customers`, `GET/POST /store/customers/me`, `/me/addresses[/:id]` | Rust (`src/store/customers.rs`) |
| `/store/customers/by-email`, `resend-verification-email`, `verify-email`, `me/password`, `/store/password-reset` | Rust (vlastní routy projektu, `src/store/account.rs`) |
| `POST /auth/user/emailpass` (správce) | Rust |
| `/admin/*` čtení: nastavení, katalog (výrobky, varianty s cenami, kategorie…), sklad, ceníky, akce, zákazníci, `users/me`, `layouts`, `feature-flags`, `navod/klipy`, `workbench/test-mode`, `workbench/cms-config` | Rust (`src/admin`, obecně přes `admin/graph.rs`; seznam v `docs/admin-pokryti.md`) |
| `POST /store/carts`, `GET/POST /store/carts/:id`, `/line-items[/:line_id]`, `/promotions`, `/shipping-methods`, `/taxes`, `/customer` | Rust (`src/cart`) vč. akcí `buyget` (`promo.rs`), počítané dopravy ČP v tuzemsku i do zahraničí (`calc_shipping.rs`) a košíku s platební kolekcí (přepočet kolekce v `flows::refresh`) |
| `/store/carts/:id/line-items-custom`, `/line-items/:line_id/gift-voucher`, `/line-items/:line_id/brief`, `/drop-shipping`, `GET /metadata` | Rust (vlastní routy projektu) |
| `GET /store/shipping-options?cart_id=` | Rust (`is_return` → Medusa) |
| `POST /store/payment-collections`, `/:id/payment-sessions`, `GET /store/payment-providers`, `POST /store/carts/:id/payment-choice` | Rust (`src/checkout`) — neznámý poskytovatel a nestandardní `fields` → Medusa |
| `POST /store/carts/:id/complete`, `GET /payment-status`, `POST /hooks/payment/pp_comgate_comgate` | Rust (výchozí, bez přepínače) — i platby ComGate mimo košík (kurz, poukaz, záloha/doplatek zakázky); Meduse jen platba úpravy objednávky a doplatek kurzu po změně počtu osob |
| `POST /admin/payments/:id/capture`, `/refund`, `/admin/merchant-orders/:id/dobirka-paid`, `/pickup-paid`, `/refund-difference` | Rust (`admin/write/payments.rs`, `checkout/refunds.rs`) — vratky reklamací s dobropisem iDoklad a zrušení zakázky s vrácením Medusa |
| `POST /store/carts/:id/made-to-order-payment`, `GET/POST …/production-payment-mode` | Rust (záloha zakázky, `checkout/commission.rs`) |
| `POST /store/carts/:id/line-item-bundles`, `DELETE …/line-item-bundles/:bundle_id` | Rust (`cart/bundles.rs`) |
| `GET /store/bundle-products`, `/:id` | Rust (`store/bundle_products.rs`: obecný graf `admin/graph.rs` + `presentBundle`; komponenty mají `variants[].options[].option` celou — mapa identit MikroORM) |
| `POST /store/shipping-options/:id/calculate` | Rust (`cart/calc_route.rs`) |
| `GET /store/products/:id/production-profile` | Rust (`store/production_profile.rs`; bez profilu / vypnutý → `null`) |
| `POST /store/consent-log` | Rust (`store/consent_log.rs`): `consent_record`, 204 bez těla, strop 30/h podle `X-Forwarded-For` (poslední adresa, jako `req.ip` s `trust proxy = 1`; bez hlavičky klíč `consent_id`, protože server neběží s `ConnectInfo`) |
| `GET /store/comgate/methods` | Rust (`store/comgate_methods.rs`): ComGate `method.json`, paměť 5 min jako TS |
| `GET /auth/mfa/factors`, `GET /cloud/auth` | Rust (`auth/mod.rs`); zápisy MFA a přihlášení s druhým faktorem dál Medusa |
| všechno ostatní | přeposláno Meduse |

Mezery z celého testu (díl „gaps“): `node tools/gaps-check.mjs` — Medusa :9371 + mock :9373
(`checkout-stack.mjs`) a Rust :9374 nad kopií `eshop_gaps_test`; souhlas s cookies (odpověď,
řádky, deník, strop), metody ComGate (mock, paměť, chyby), profil zakázky s daty v kopii, MFA a Cloud.

Zápisové routy bez `ENGINE_WRITE=1` přepošle Rust Meduse (`proxy::require_writes`).
Košík: `node tools/cart-check.mjs` (248 kroků ve 39 scénářích, Medusa vs Rust + dokončení
košíku z Rustu v Meduse; Rust na :9303, jinak `--b=`).

### Admin

- Admin z Medusy (`/app`) jde otevřít přes Rust (`http://localhost:<ENGINE_PORT>/app`): proxy
  přepíše v souborech adminu zapečenou adresu backendu na adresu Rustu. Session Rustu
  (`POST /auth/session`) se u přeposlaných požadavků předá Meduse jako Bearer token.
- `ENGINE_PROXY_LOG=<soubor>` — záznam pokrytí (řádek JSON za požadavek, `src/proxylog.rs`).
- `ENGINE_NO_MEDUSA=1` — **režim bez Medusy**: nic se nepřepošle (router fallback, `require_writes`,
  `proxy::forward`/`forward_parts`, `Raw::forward` v admin/write, cart, checkout, `proxy_forward` v intl).
  Místo toho 501 `{"type":"not_ported","message":"POST /admin/x — Rust nemá"}`, v logu řádek
  `[no-medusa] POST /admin/x ← src/admin/write/products.rs:123` a záznam do `target/no-medusa.jsonl`
  (`ENGINE_NO_MEDUSA_LOG=<soubor>` jinam; `{ts, method, path, query, site}`). `site` = soubor:řádek, odkud
  se přeposílalo (`#[track_caller]` — nový obal přeposílání musí být také `#[track_caller]` a ne `async fn`,
  jinak ukáže na obal). Výchozí vypnuto.
- Co admin volá a co už umí Rust: `docs/admin-pokryti.md` (`tools/admin-crawl.mjs`,
  `tools/admin-coverage.mjs`). Srovnání s Medusou: `node tools/admin-check.mjs`.

### Admin díl 2 — objednávky a vlastní čtení

Ověření: `node tools/admin-orders-fixtures.mjs` (stavy objednávek přes API Medusy: vrácení
peněz, vratka požadovaná i přijatá, reklamace, výměna, rozpracovaná úprava, koncept; stav
v `target/admin-orders-fixtures.json`) a `node tools/admin-check.mjs --b=…` (spustí fixtures
sám, když chybí).

- **Objednávky** (`src/admin/orders.rs`): modul objednávek je společný se Store API
  (`store::orders::model::load_module`, `totals`), odkazy mezi moduly (zákazník, kanál,
  region, akce, platby, expedice, varianta/výrobek položky) skládá obecný `graph`.
- **Pořadí položek** Medusa neurčuje (dotaz bez `ORDER BY`): index `(order_id, version)`
  je vrací v pořadí řádků `order_item` (`ctid`) — po změně řádku (expedice, verze) se
  pořadí mění. Rust řadí podle `ctid`. Plán dotazu se ale může změnit se statistikami
  tabulek (s parametrem `version` občas podle `order_line_item`) — tohle jediné nejde
  napodobit spolehlivě.
- **Identitní mapa plateb**: jsou-li načtené platby i relace, platba ukazuje celou relaci
  a relace celou platbu (`payment: null`, když žádná není).
- **Odkaz bez cíle** (`customer`, `sales_channel`, `region`, `items.variant/product`)
  joiner nevloží vůbec; prázdná adresa (koncept) i prázdný cizí klíč vztahu `hasOne`
  (`return.claim_id`, `exchange_id`…) chybí.
- **Seznam** (SELECT_IN) má u dopravy z `order_shipping` jen klíče (`id`, `version`,
  `order_id`, `shipping_method_id`); detail celý řádek.
- **Neznámé parametry** seznam objednávek propustí (validátor je `ZodEffects`), koncepty ne.
- `fields` admina obsahuje `order_change`, `refundable_total`, `payment_status`,
  `fulfillment_status` — Medusa je tiše vynechá (stavy dopočítá workflow).
- **Náhled** (`/preview`) bez rozpracované změny = objednávka z modulu i s `raw_*` součty
  a transakcemi všech verzí; s rozpracovanou změnou (`pending`/`requested`) → Medusa.
- **Balné pod výrobkem** (`packagingUnderProductsInAdminOrder`) jen na detailu objednávky.
- **Tajný API klíč** (`Authorization: Basic sk_…` nebo base64 `sk_…:`): `scrypt(token, sůl,
  64)` jako `apiKeyModule.authenticate`, kontext `actor_type: "api-key"`.

Shodu hlídají `node ../tools/engine-diff/diff.mjs --b=…` (602 požadavků katalogu)
a `node ../tools/engine-diff/corpus-extra.mjs --b=…` (vlastní routy, detaily, parametry).

### Admin díl 3 — zápisy (`src/admin/write`)

Zápisy adminu v Rustu jen s `ENGINE_WRITE=1` (jinak Medusa). Každý handler ověří tělo
proti tvaru, který umí; cokoli jiného (neznámé pole, špatný typ, volby, které admin
nepoužívá) **přepošle Meduse beze změny** (`Raw::forward`) — i chyby validace tak zůstávají
Medusiny. Seznam zápisů, četnost a stav: `docs/admin-pokryti.md` (Část 3).

- `products.rs` — výrobek (založit, upravit, smazat), varianty a ceny (`updatePriceSets_`),
  `inventory.rs` / `stock.rs` — sklad, `pricelists.rs` — ceníky a sleva u výrobku,
  `promotions.rs` — slevové kódy, `customers.rs`, `taxonomy.rs` — kolekce a kategorie,
  `settings.rs` — `merchant-settings`, `workbench.rs` — příznaky Produkty+, `reviews.rs`,
  `merchant_orders.rs` — fáze v Denní práci.
- `events.rs` — události workflow a subscribery projektu (obnova obchodu, výchozí kanál,
  SKU, prodej bez skladu, úroveň skladu, profil dopravy, sleva, deník), `discountable.rs`.
- `mod.rs` — middleware deníku provozu a obnovy obchodu po zápisu, `redakce.rs` — čištění
  těla do deníku, `wdb.rs` — zápisy jako MikroORM (jen změněné sloupce, `upsert` odkazů).

Ověření: `node tools/admin-write-check.mjs` (Medusa :9316 vs Rust :9306 nad kopií DB —
odpověď, rozdíl celé databáze, volání mocku; návod v `docs/admin-pokryti.md`).

### Admin díl 4 — zbytek adminu

Čtení (`src/admin`): `merchant_orders.rs` — Objednávky+ / Denní práce (`merchant-orders`,
detail, odkazy na výrobky; řádek `toMerchantOrderRow`: brána odeslání, platba u pultu,
dobírka, peníze žádostí, důvod zrušení), `workbench.rs` — Produkty+ detail výrobku, sleva,
výprodej a seznam výprodejů (sklad = `getInventoryAlerts`), `operations.rs` —
`operations/emails`, `shipping-options` přes `graph` (alias `prices` přes link = `LinkVia`).

Zápisy (`src/admin/write`): `uploads.rs` — `POST /admin/uploads` (multipart → R2 jako
`minio-file`), `dokumenty.rs`, `variants.rs` — založení / smazání varianty a hodnoty možností
(`options/batch`), `products.rs` — i `manage_inventory: false` (odkazy na sklad se zruší),
`stock_batch.rs` — naskladnění dávkou + vrácení (paměť dávek v procesu, jako Medusa).

Obchod: provozní deník na celém `/store/*` (`store::orders::denik::zapisovac_obchod` v `main.rs`).
Joby: `course-attendance-sheet` (`jobs/courses.rs`) — PDF vykreslí obchod
(`storefront/src/lib/pdf/attendance-sheet.ts`, bajtově jako Medusa), uloží se do soukromého
bucketu pod klíčem s otiskem obsahu.

Ověření: `tools/admin-write-check.mjs` (scénáře `tools/admin-write-scenarios-4.mjs`),
`tools/admin-check.mjs` (blok „admin díl 4“), `tools/store-denik-check.mjs` (deník obchodu),
`tools/attendance-pdf-check.mjs` (PDF listiny Medusa = obchod), `tools/jobs-check` (job listiny;
`JOBS_CHECK_EXE` = release binárka).

### Admin díl 5 — zápisy modulů a poslední čtení

Čtení (`src/admin`): `wb.rs` — Produkty+ seznam a statistiky, Sklad (+ statistiky), slevy
u výrobků, kontrola obchodu; `wb_orders.rs` — Objednávky a Zákazníci v Produkty+ (seznamy,
statistiky, detail zákazníka s kódy a newsletterem, e-maily zákazníka), Slevy a kampaně;
`mto_read.rs` — zakázky objednávky, profil výrobku, stav faktur iDokladu (bez volání);
`courses.rs` — termíny, žádosti o zrušení a o místo; `native.rs` — úrovně skladu položky,
přání u výrobku, sady (`bundle` v `graph`), ceny dopravy ČP, osiřelé účty; `ops.rs` —
`operations/catalog-health`, `provoz`, `payments`.

Zápisy (`src/admin/write`): `vyprodeje.rs` (srovnání = `jobs::vyprodej::run`),
`gift_vouchers.rs` (vystavení, úprava, akce; ComGate → Medusa), `texty.rs` (texty obchodu přes
`settings::apply_patch`), `courses.rs`
(termín, zpráva účastníkům, rezervace), `made_to_order.rs` (akce zakázky s e-maily, zápis dílny).

Ověření: `tools/admin-write-check.mjs` (scénáře `tools/admin-write-scenarios-5.mjs`; volby
scénáře navíc `ignoreCalls`), `tools/admin-check.mjs` (blok „admin díl 5“, `--a=http://localhost:9316`
nad kopií), `tools/admin-voucher-pdf-check.mjs` (PDF poukazu z Medusy = z Rustu). Pasti a co zbývá:
`docs/admin-pokryti.md` (Část 5).

### Admin díl 6 — poslední zápisy a čtení

Čtení (`src/admin`): `promo_rules.rs` — pravidla akcí s popisky (`/admin/promotions/:id/:rule_type`,
`getRuleAttributesMap`, skrytá pravidla měny a „kup X“), `line_items.rs` — položky objednávky
ve všech verzích (`/admin/orders/:id/line-items`). `graph.rs`: odkazy mezi moduly (`Link`)
v pořadí řádků tabulky odkazu (dotaz tvaru Medusy) — pořadí platebních kolekcí objednávky.
`wb.rs`: provedení a kategorie v Produkty+ / `operations/products` dotazem tvaru MikroORM.

Zápisy (`src/admin/write`): `email_texty.rs` (texty e-mailů, katalog šablon ze služby obchodu),
`intl.rs` (doprava do zahraničí: stav, kalkulačka, uložení se založením zóny a volby, ceník,
zkušební e-mail), `merchant_catalog.rs` (kolekce, sezónní výběry — čtení i zápis),
`batch_stage.rs` (hromadná fáze v Objednávkách+), `loyalty.rs` (slevový kód z karty zákazníka,
poděkování, náhled), `idoklad.rs` (vystavit fakturu / označit uhrazenou s důvodem —
`checkout::invoice::*_outcome`), `shipping_rates.rs` (ceny dopravy podle druhu),
`courses.rs` (+ žádost o místo: schválit / zamítnout).

Ověření: `tools/admin-write-check.mjs` (scénáře `tools/admin-write-scenarios-6.mjs`;
`AW_DUMP=<soubor>` zapíše u rozdílu obě strany celé), `tools/admin-check.mjs` (blok „admin
díl 6“). Pasti a co zbývá: `docs/admin-pokryti.md` (Část 6).

### Admin díl 7 — poslední čtení a zápisy bez Medusy

Čtení (`src/admin`): `ops7.rs` — Přehled (`operations/summary`, `statistics`, `discounts`;
řazení slev TimSortem V8 — `jsort.rs`, přepis `array-sort.tq` i s galopováním), `reads7.rs` —
deník výroby (`made-to-order/orders/:id/notes`), volby dopravy zakázky, `fulfillment-providers`,
`translations/settings` (404 expressu, v 2.18 neexistuje); `catalog.rs` — stromy kategorií
(`include_descendants_tree` / `include_ancestors_tree`: celé entity z identitní mapy, seznam
jen s kořeny); `write/merchant_catalog.rs` — `GET merchant-catalog/categories` (**záměrně
bez zápisu** a s celými kategoriemi, Medusa zapisuje `updated_at` a část kategorií vrací bez polí).

Zápisy (`src/admin/write`): `made_to_order/money.rs` — zahájení výroby (synchronní e-mail Z3),
výzva k doplatku (ComGate), zaplaceno na místě (`markPaymentCollectionAsPaid`,
`made-to-order.balance-paid` se všemi odběrateli), cena po domluvě (bez výměny dopravy);
`gift_vouchers.rs` — platba poukazu ComGate (vystavení, `payment_link`, vrácení přes bránu);
`merchant_catalog.rs` — kolekce `POST` / `PATCH` / `DELETE`; `email_texty.rs` — náhled podob
majitelky (`email_variants.json`); `promotions.rs` — pravidla akce a existující
kampaň; `pricelists.rs` — pravidla ceníku; `courses.rs` — založení termínů (dny + čas,
týdenní opakování v pražském čase), hromadná úprava, zrušení termínu bez plateb kartou,
faktura k rezervaci (iDoklad). `checkout/invoice.rs`: položky faktury v pořadí řádků
dotazu `getOrderDetailWorkflow` (`invoice_order.sql`, text z logu Postgresu);
rozpis plateb zakázky (`commissionPaymentsText`) jako TS.

Ověření: `tools/admin-write-check.mjs` (scénáře `tools/admin-write-scenarios-7.mjs`),
`tools/admin-check.mjs` (blok „admin díl 7“). Pasti a co zbývá: `docs/admin-pokryti.md` (Část 7).

### Pasti katalogu (proč je kód, jak je)

- **Tvar vnořených entit** = serializace MikroORM v Meduse: nenačtený vztah k jednomu
  je `{id}`, načtený celý; vztah na typ, který je výš v cestě, chybí (cyklus). Kategorie
  vnořená ve výsledku má `products` jen tehdy, když je sama ve výsledku. Viz `store/catalog.rs`.
- **Pořadí vnořených kolekcí** (varianty, výrobky v kategorii / kolekci) Medusa neřadí —
  určuje ho plán dotazu. Proto se ptáme dotazem stejného tvaru se stejnými literály
  (`catalog::lit_list`), jinak se pořadí liší podle počtu výrobků na stránce.
- **`q` u kategorií** filtruje i připojeného rodiče (`parent_category` je `null`, když slovu nevyhoví).
- **Filtr kanálů** u seznamu výrobků jen když existuje víc než jeden prodejní kanál;
  u detailu vždy.
- **`category_id`** bere jen přímé kategorie a nekontroluje `is_active`/`is_internal`
  (výchozí filtr Medusy se kvůli předchozí transformaci parametrů nikdy neuplatní).
- Detail neexistující kategorie vrací Medusa `200 {}`, ne 404 — Rust stejně.

### Pasti košíku (`src/cart`)

- **`buyget`** (`promo.rs`, `compute-actions/buy-get.js`): položky od nejdražšího řádku,
  spotřebované kusy se sdílí mezi akcemi (`eligibleBuyItemMap`), sleva bez `is_tax_inclusive`.
  Srovnávače Medusy nejsou konzistentní (shoda = -1), proto `promo::js_sort` napodobuje
  `Array.prototype.sort` z V8 (běh + binární vkládání) — na pořadí shod pak záleží stejně.
- **Počítaná doprava** (`calc_shipping.rs`): jen poskytovatel ČP; dostane položky se stejným
  profilem dopravy jako volba (balné ne). Zahraničí bez ceny = výjimka → 500 u `calculate` a
  u přidání dopravy; přepočet košíku (přidání zboží) chybu spolkne a dopravu nechá.
  Tabulka ČP je `jobs/cp_kalkulacka.json` (tatáž jako u jobu `cp-cenik-zive`).
- **Název dopravy do zahraničí** = vybraná služba ČP (`internationalRenameFor`): srovná se při
  čtení košíku (`project::sync_packaging`, i s právě otiskovanými razítky hmotnosti).
- **`calculate`** počítá i u pevné volby ČP (jako Medusa); jiný poskytovatel, neznámá volba
  nebo košík = 500. Volbu ke košíku nekontroluje (zóna, profil).
- **Balíčky** (`bundles.rs`): sklad se v kroku přípravy nekontroluje (graf nenačítá
  `inventory_quantity`), až při přidání; `bundle_group_id` je náhodné UUID; DELETE vrací
  košík jako `query.graph` `["*", "items.*"]` (adresy jen `{id}`).

- **Tvar odpovědi** (`view.rs`): entity modulu košíku mají jen vyžádaná pole (bez
  automatického `id`; doprava `id` má vždy), odkaz do jiného modulu přidá rodiči cizí
  klíč a cíli `id` a chybějící cíl v odpovědi není vůbec; adresa, která chybí, je `null`.
- **Součty** jen když je ve `fields` součet košíku; pak i položky, dopravy, slevy a daně
  dostanou součty a `raw_*`. Čísla jako bignumber.js (`bn.rs`): dělení na 20 desetin,
  `raw` = `toPrecision(20)` bez nul. Částka z `numeric` se bere z přesného `raw_*`.
- **JSON sloupce se při úpravě slučují** (MikroORM `mergeObjects`): `metadata` košíku,
  položky i adresy — nové klíče přes staré na nejvyšší úrovni, `{}` nic, `null` vynuluje.
- **Adresa bez `id`** při úpravě košíku = nová adresa (stará zůstane osiřelá).
- **Změna regionu smaže položky s vlastní cenou** — a obchod přidává všechno přes
  `line-items-custom` (vlastní cena), takže změna země košík vyprázdní. Stejně jako Medusa.
- **GET košíku zapisuje**: balné, razítka zásilky, `no_promo` u poukazu (`project.rs`,
  `syncPackagingOnCartRead`). Bez `ENGINE_WRITE` se takové čtení přepošle Meduse.
- **Pořadí položek** Medusa neurčuje (fyzické umístění řádků po zápisech) —
  `cart-check` porovnává pole seřazená podle obsahu.
- Odchylky od Medusy (bezpečnost): `DELETE …/line-items/:id` smaže jen položku vlastního
  košíku; kanál z těla musí patřit publishable klíči.

### Přihlášení

- JWT (HS256, `JWT_SECRET`, `JWT_EXPIRES_IN`) a hesla (scrypt-kdf, logN 15) jsou
  stejné jako v Meduse — token i heslo z jednoho backendu platí na druhém.
- Session (`connect.sid`, podpis `COOKIE_SECRET`) drží Rust v paměti. Medusa je má
  v paměti svého procesu (bez `REDIS_URL`) — sdílet nejdou. Cookie, kterou Rust nezná,
  se přepošle Meduse; cookie z Rustu Medusa nezná. Obchod používá Bearer token.
- Middleware pro další routy: `auth::context::authenticate` s `CUSTOMER`
  (`Extension<AuthContext>` → `actor_id`).
- E-maily (ověření adresy, obnova hesla, vítejte) Rust neposílá — předá je obchodu
  na `{STOREFRONT_INTERNAL_URL|STOREFRONT_PUBLIC_URL}/api/internal/email/send`
  s `SERVICE_PAIR_SECRET` (`src/email.rs`).
- Ověření proti Meduse: `node tools/auth-check.mjs` (Rust s
  `STOREFRONT_INTERNAL_URL=http://127.0.0.1:9399`, mock e-mailů spustí skript).

## Obchod bez Medusy (`rs/fwd-store`, 7. 12.)

Košík, pokladna, přihlášení, zákazník a vlastní routy obchodu už nic nepřeposílají Meduse.

- **Zápis vypnutý** (`ENGINE_WRITE` chybí): zápisové routy košíku, pokladny a nové routy mají
  `proxy::require_writes` jako `route_layer` (jedno místo místo `should_forward` v každém
  handleru). `GET /store/carts/:id` bez zápisu jen nesrovná balné, `GET /store/customers/me`
  nezapíše poslední návštěvu.
- **Neobvyklý vstup** → `ApiError::Invalid` (400): `fields` mimo model košíku / objednávky /
  platební kolekce, `is_return` a `$and/$or` u voleb dopravy, `fields`/`order` poskytovatelů
  plateb mimo `id`/`is_enabled`, špatné `limit`/`order` u recenzí. Cesty `orders`/`carts`/`order`/`cart`
  ve `fields` košíku se tiše zahodí jako v Meduse (`DisallowedFieldFilter`, `view::selection`).
- **Doprava bez profilu** (`requireShippableCart`): kusu bez profilu dopravy přidělí výchozí
  profil, jinak výběr dopravy odmítne českou větou.
- **Neznámý poskytovatel platby** → 500 jako `retrieveProvider` v Meduse.
- **MFA**: identita s druhým faktorem se nepřihlásí (401) — Rust MFA neumí a v obchodě ho nikdo nemá;
  session vydaná Medusou → 401 (Medusa už není).
- **Nové routy** (`src/store/public.rs`, přepis 1:1 z TS): `POST /store/contact` (i `kind:
  order_change`), `POST /store/customers/delete-account`, `POST /store/customers/me/password/token`,
  `POST /store/reviews`, `POST /store/reviews/:id/report`, `GET /store/customers/me/reviews`,
  `GET /store/promotions/:code`, `POST /store/restock-subscriptions`, `POST /store/variants/:id/price`,
  `GET /store/navod/klipy`, `GET /store/documents/:key`, `GET|POST /email-optout`, `GET /key-exchange`,
  `GET /shop-version`, `GET /hooks/parovani`, `POST /hooks/provoz`.
- Zbývá: `GET /store/studio-preview` (náhled Studia, `lib/studio-preview.ts`), katalog
  (`products`/`categories`/`collections` fallbacky → `rs/fwd-catalog`), newsletter (→ Studio),
  dárkové poukazy/kurzy/zakázky (`rs/fwd-mto`), oblíbené a poptávky (`rs/feat-store`).

## Zbytek obchodu bez Medusy (`rs/rest-store`, 7. 12.)

- **Nové routy** (přepis 1:1 z TS): `GET /store/gift-vouchers/:id` (stránka poukazu; nezaplacený
  poukaz s platbou ComGate se hned ověří u brány a zachytí), `GET /store/gift-vouchers/:id/pdf`
  (PDF přes vykreslení ve storefrontu, `vouchers::customer_pdf`), `GET /store/gift-voucher-codes/:code`
  (`src/store/orders/gift_vouchers.rs`); `GET /store/studio-preview` (`src/store/studio_preview.rs`,
  `lib/studio-preview.ts`: ukázková data, `?customer=1` token zákazníka na 15 min, `?cart=1`
  ukázkový košík přes `cart::routes::custom_add_to_cart` — bez `ENGINE_WRITE` `cart_id: null`).
- **`GET /store/courses/reservations/:id`** — otevřená online platba / doplatek: dotaz na bránu
  (nejvýš 1× za 2 s), zachycení (`jobs::courses::check_reservation_payment` / `check_supplements`),
  pak čekání 300–1000 ms na „zaplaceno“; `pending_change` a `gateway_status` jako TS. Zachycuje
  se jen s `ENGINE_WRITE` (jinak to dožene dohled).
- **Katalog**: `created_at` / `updated_at` i s operátory (`$eq $ne $gt $gte $lt $lte`) u výrobků,
  kategorií a kolekcí (katalog obchodu posílá `created_at[$gte]` u Novinek); přihlášený zákazník
  = ceny pro jeho skupiny (`customer.groups.id` v `pricing::calculate_for_groups`); neznámé
  `order` → 400 `Order field x is not valid`; `is_giftcard` mimo true/false → 400; jiný vnořený
  parametr u kolekcí/kategorií → 400; detail kolekce/kategorie s filtrem → 400 jako zod.
- **Dál přes Medusu (obchod ani Studio je neposílá)**: výrobky s `country_code`/`province`/`cart_id`
  (daně), `variants[…]`/`option_id`/`option_value_id`, `deleted_at`, `$and`/`$or`; kategorie se
  stromy (`include_*_tree`), `parent_category_id=null`, `deleted_at`; `$and`/`$or` u kolekcí.
  Nevolané routy `GET /store/merchant-catalog`, `GET /store/products/wishlist`,
  `POST /store/comgate/init` nepřepsány (fallback).

## Pokladna (`src/checkout`)

Platební kolekce a relace (modul plateb Medusy), poskytovatelé projektu — ComGate
(`pp_comgate_comgate`), dobírka (`pp_dobirka_ceska-posta`, doběrečné), platba při
vyzvednutí (`pp_osobni-odber_pickup`), systémová platba jen za 0 Kč — dokončení košíku
(`completeCartWorkflow`: zámek, idempotence přes `order_cart`, háček projektu
`validate-dobirka`, objednávka, rezervace vč. backorder, odkazy, použití akcí, autorizace,
transakce) a oznámení ComGate (`processPaymentWorkflow`).

```sh
node tools/checkout-db.mjs        # kopie eshop → eshop_checkout (srovnání zapisuje)
node tools/checkout-stack.mjs     # mock :9319 + vlastní Medusa :9318 (guard.cjs, bez jobů)
# Rust :9308 nad eshop_checkout s proměnnými, které vypíše checkout-stack.mjs
node tools/checkout-check.mjs     # 31 scénářů: odpovědi, stav DB, e-maily, iDoklad, zakázky, poukazy, kurzy, zachycení, text PDF
```

- **Vedlejší účinky** (`checkout/effects.rs`, po odpovědi): deník `order.placed` /
  `payment.captured`, souhlas s OP, zvonek + e-mail majitelce se souhrnem objednávky
  a listem pro dílnu (PDF, `workshop.rs`), fáze objednávky, uplatnění poukazu,
  e-mail zákazníkovi `order-placed` s PDF Potvrzení objednávky / zakázky, OP a poučením
  a protokolem glazury (`confirmation.rs`, `documents.rs`, `legal.rs`), zakázky
  z kolekce pokladny + platební požadavky + kolekce doplatku (`commission.rs`), faktura
  iDoklad včetně zálohové (`invoice.rs`), název zahraniční dopravy (`shipping_name.rs`),
  adresa výdejny Balíkovny a obnovení obchodu po rezervacích (`pickup.rs`).
  Dál (díl „platby“): koupě poukazu v košíku a platba za poukaz (`vouchers.rs`:
  `syncPurchasedVouchers`, slevový kód poukazu s kampaní, e-mail s PDF poukazu — shrnutí
  + list k tisku), `clearance-sold-out`, `vyprodej-sync` (2,5 s po objednávce),
  `reconcile-merchant-order`, „Platba přijata“ (> 5 min po objednávce, ne u doplatku),
  „Doplatek přijat“ + doplatková faktura (`made-to-order.balance-paid`), `loyalty-code-auto`
  (akce s pravidlem `customer.id`, kampaní a rozpočtem 1 použití) — `captured.rs`,
  zaplacená rezervace kurzu (`courses.rs`: faktura iDoklad, pozvánka PDF, potvrzení, zpráva).
  Odběratelé jedné platby běží za sebou (opakované oznámení brány je vydá znovu).
  **CHECKOUT_RUST už není** — dokončení, oznámení, `payment-status` i smiřovací joby jsou
  v Rustu vždy (bez `ENGINE_WRITE` se jen přeposílá).
- **PDF dokladů vykresluje storefront** (`POST /api/internal/pdf/render`,
  `storefront/src/lib/pdf/` = kopie `backend/src/lib/potvrzeni-zakazky/pdf.ts`,
  `workshop-sheet/pdf.ts`, `gift-voucher-pdf.ts` a `course-invitation.ts`): data skládá
  Rust, kreslí stejný kód pdf-lib jako Medusa. Kopie poukazu a pozvánky ověřuje
  `node tools/pdf-copies-check.mjs` (stejný vstup → stejné bajty, 8/8).
  Důvod: PDF je deterministické a jeho sha256 drží neměnnost uloženého dokladu (nová
  verze jen při jiném obsahu) — jiný vykreslovač by i u stejné smlouvy dal jiné bajty.
  Ověřeno: kopie ve storefrontu dává bajt po bajtu totéž co backend.
- **Zakázka v pokladně**: `POST /store/carts/:id/made-to-order-payment` a
  `GET/POST /store/carts/:id/production-payment-mode` v Rustu (`commission.rs`,
  `commissionCharge`): míchaný košík platí hned běžné zboží + poštovné + zálohu,
  čistá zakázka poštovné až v doplatku.
- **Chyba Medusy (ne bezpečnostní, Rust ji neopakuje):** souběžné subscribery
  `order.placed` / `payment.captured` zapisují metadata objednávky celá — faktura iDoklad
  přepíše adresu právě uloženého PDF potvrzení (ztracený zápis podle časování). Rust
  zapisuje metadata sloučením (`metadata || patch`). `checkout-check` to počítá zvlášť.
- **Platby ComGate mimo košík** (kurz, poukaz, záloha / doplatek zakázky, doplatek úpravy
  objednávky) zaúčtuje Rust stejnou cestou jako košík (`webhook::capture_and_reconcile`).
  Meduse předá ověřené oznámení jen u doplatku kurzu po změně počtu osob
  (`applyPaidCourseChange`) — `webhook::medusa_owned`.
- **Zachycení z administrace** (`admin/write/payments.rs`): `/admin/payments/:id/capture`,
  `dobirka-paid`, `pickup-paid`. Chyba Medusy (kopírovaná): `captured_by` se do
  zachycení nezapíše (model má `created_by`).
- **Vrácení peněz z administrace** (`/admin/payments/:id/refund`, `checkout/refunds.rs`):
  vratka (`refund`, `created_by`, důvod, poznámka) pod zámkem platby, poskytovatel (ComGate
  `/refund.json` s `refId` = id vratky a součtem v `refundedAmountMinor`; odběr/dobírka jen
  značka v `data`), transakce `-částka` + souhrn verze, dobropisová řádka objednávky změnou
  `credit_line` (`CREDIT_LINE_ADD` → nová verze — `order_change.rs` je **kopie**
  `order_engine/change.rs` z `rs/fulfil`, po sloučení smazat), `payment.refunded` (deník,
  e-mail „Peníze vráceny“). Vrácení rozdílu po úpravě objednávky (`refund-difference`,
  `metadata.refund_due`) kartou nebo k ručnímu vrácení, e-mail `order-refunded`. Vrácení peněz k žádostem
  (reklamace, odstoupení) s dobropisem iDokladu je v Rustu (`src/claims`, díl „claims“ níž).
  Zrušení zakázky s vrácením (`/store/made-to-order/:id/cancel`, job `watch-production-deadlines`
  vč. Z6) taky, i u objednávky s dalším zbožím a vrácení z adminu u objednávek se zakázkou
  (strop zakázky, záloha; díl „returns“).
- **Bezpečnost (odchylka od Medusy):** ověřená cena ComGate musí sedět s relací, jinak
  se nic nezachytí. Medusa zachytí celou částku relace i při jiné ceně u brány.
- Relace se mažou natvrdo (jako `paymentSessionService_.delete`); `payment` relace
  v odpovědi je `null`, dokud není platba.

## Joby a integrace (`src/jobs`, `src/provoz`, `src/integrations`)

```sh
cargo run -- jobs                         # co umí Rust, rozvrh, další běh; co zůstává v Meduse
ENGINE_WRITE=1 cargo run -- job <název>   # pustí job hned (zámek + deník); JOBS_NOW=… = „teď“ pro test
ENGINE_WRITE=1 cargo run -- scheduler     # jen plánovač
JOBS=1 ENGINE_WRITE=1 cargo run           # API + plánovač; JOBS_ONLY=a,b / JOBS_EXCLUDE=a,b
```

- **Rozvrh** = `config.schedule` z Medusy (cron, UTC). **Jedna instance**: běh drží
  `pg_try_advisory_lock` na spojení po celou dobu; termín, ke kterému už je v deníku
  běh (`activity_event`, akce `job:<název>`), se znovu nepustí. Medusa zámek nezná —
  job, který plánuje Rust, se v Meduse musí vypnout (`JOBS_ONLY`).
- **Deník a alarmy** jako `sUlohou`: každý běh řádek v deníku, pád = `chyba` + zvonek
  vývojáři + fronta souhrnu (`send-provozni-alarmy`).
- **Notifikace** (`provoz/notify.rs`) dělají totéž co notifikační modul Medusy (řádek
  `notification`, klíč idempotence, `pending → success/failure`); e-mail jde službě obchodu
  s `texts`, `legal_facts` a denním stropem jako `modules/resend/service.ts`.
- **Zaplacená platba ComGate**: zaúčtuje pokladna v Rustu (`checkout::webhook::capture_verified`)
  — košík i kurz, poukaz, záloha/doplatek zakázky; ověřené oznámení Meduse
  `POST /hooks/payment/pp_comgate_comgate {transId}` jen u úpravy objednávky a doplatku kurzu.
- **Klienti služeb** (ComGate, ČNB, iDoklad, ČP nAPI + sledování, Zásilkovna, Svix): typovaní,
  s časovým limitem, bez opakování tam, kde ho nemá TS; testy jen proti místnímu mocku.
  nAPI ČP volá jen `b2b-test` nebo localhost — produkce až s `CP_ALLOW_PRODUCTION=1`.

### Ověření proti Meduse (`tools/jobs-check`)

```sh
# jednou: vlastní DB (jméno musí končit _jobs/_test) a schéma
#   create database eshop_jobs;  backend-rs/.env: DATABASE_URL=…/eshop_jobs
ENGINE_WRITE=1 cargo run -- migrate
# worktree bez node_modules: TS joby z backendu hlavního stromu (žádná junction)
JOBS_CHECK_BACKEND=<hlavní strom>/backend node tools/jobs-check/check.mjs [--only=<část názvu>] [--dump]
cargo test                                  # testy jobů běží nad touž DB (po jednom)
```

Pro každý scénář: čistá DB + výchozí data → `medusa exec` (TS job, `TZ=UTC`, zastavený
čas, `guard.cjs` přesměruje každé volání ven na mock) → stav tabulek a volání mocku →
totéž pro `backend-rs job` → porovnání bez id a časů.

Scénáře: `scenarios.mjs` (díl 1), `scenarios2.mjs` (díl 2), `scenarios3.mjs` (provozní hlídka).
Volby scénáře: `env` (`{MOCK}` = adresa mocku, i v tělech `replies`), `replies[].query` (podřetězec
dotazu), `ignoreExt` / `ignoreCalls` (volání, která dělá jen jedna strana), `ignoreTemplates`,
`onceRoutes` (dotaz, který TS opakuje uvnitř workflow). Telemetrie CLI Medusy se nesrovnává.

Z Rustu běží všech 37 jobů (`watch-production-deadlines` díl „claims“; `REMAINING_IN_MEDUSA` je prázdné).

### Provozní hlídka (`jobs/provoz_hlidka.rs`)

`watch-provoz` (14 kontrol z `lib/provozni-hlidka/kontroly.ts`, rozbitá → alarm do fronty) a
`send-provozni-souhrn` (deník za den + verdikty + fronta, úklid deníku po 30 dnech). Obchod
(`/api/healthcheck`, `/api/revalidate`, `/api/parovani`) na `STOREFRONT_PUBLIC_URL`, Resend
`GET {RESEND_API_URL|https://api.resend.com}/domains` (`RESEND_API_URL` jen pro testy).

- `fulfillment_status` objednávky `query.graph` nevrací — „Odeslání zásilek“ v Meduse bere každou
  zaplacenou objednávku s dopravou jako neodeslanou (rozhodují fáze Denní práce). Rust totéž.
- Text chyby `fetch` jako v Node („fetch failed“, u limitu „The operation was aborted due to
  timeout“) — podpis alarmu, a tedy klíč notifikace, je stejný.
- „Kontrola sama spadla“: místo zásobníku JS řetěz příčin (záměrný rozdíl, jen text).

### Pasti jobů

- **`medusa exec` odběratele NAČÍTÁ** (lokální event bus): události z workflow v TS běhu
  spustí odběratele (`made-to-order.balance-paid` → e-mail). Rust události vydat neumí — kde
  je v Meduse vydává ověřené oznámení ComGate, volá ho Rust; jinak je dohánějí joby
  (`sync-discountable`, `sync-vyprodeje`) a obnovu obchodu dělá job sám (`products::revalidate_storefront`).
- **JSON sloupce modulů se slučují** (`shipping_option.data`, `customer.metadata`, …): `||`,
  ne přepis. U `customer.metadata` klíč s hodnotou `""` zmizí.
- **`deleteProductsWorkflow`**: skladové položky (bez rezervací, jinak chyba) i úrovně, vazby
  variant (ceny se sadou), kanály, profily, balíčky, obrázky, varianty, výhradní možnosti (s hodnotami
  a vazbou) — vše měkce; sdílené možnosti zůstávají.
- **`updatePriceSets` (ceny variant)**: smaže VŠECHNY základní ceny sady (bez ceníku) a založí
  nové; ceny z ceníků zůstanou. `batchPriceListPrices` staré ceny ceníku měkce maže.
- **`link.create`** = upsert na dvojici klíčů — měkce smazaná vazba ožije s novým id.
- **`region_country`** se při `truncate … cascade` (reset testovací DB) vyprázdní — scénáře si
  země zakládají samy.
- **Načtení bez relace nese `{id}`** (MikroORM): `reservation.term` je pravdivé i bez `relations` —
  viz chyba Medusy v `courses.rs` (e-mail „Platba neprošla“ z dohledu kurzů nikdy neodejde).
- **BigNumber pole bez `raw_*`** shodí načtení entity v TS (`Invalid BigNumber value`) — fixtury
  zakázek vyplňují `raw_*` (`prodOrder` ve `scenarios2.mjs`).

- `total` objednávky Medusa počítá z položek (`decorateCartTotals`), ne z `order_summary`.
- Medusa čte množství skladu z `raw_*` (BigNumber); data bez `raw_*` vypadají jako 0.
- `cancelBeginOrderEdit` hlídá zrušenou objednávku jen přes `canceled_at`, ne `status`;
  smazání doplatkové kolekce smaže měkce i relace a platby (kaskáda modelu).
- Řádek e-mailu z `items.*` nemá `total` — částka položky v e-mailu „Platba neprošla“ je
  `0,00 Kč` (tak to dělá i Medusa).
- JS `a || b` v datech e-mailu: `null` vs. chybějící klíč záleží na tom, jestli existuje adresa.
- Medusa při opakování nezdařené notifikace (klíč s `failure`) pošle e-mail a pak spadne na
  update neexistujícího řádku; Rust přepíše původní řádek.

## Rust na Windows

```powershell
Invoke-WebRequest https://win.rustup.rs/x86_64 -OutFile $env:TEMP\rustup-init.exe
& $env:TEMP\rustup-init.exe -y --default-host x86_64-pc-windows-gnu --profile minimal
```

Toolchain GNU nepotřebuje Visual Studio Build Tools. Závislosti jsou vybrané tak,
aby nepřekládaly C (žádné `ring`/`aws-lc`): TLS přes SChannel (Windows) / OpenSSL (Docker).

### Překlad bez MinGW (`dlltool`)

Minimální GNU toolchain nemá assembler, takže jeho `dlltool` selže („could not create
import library“). Náhrada je v `tools/dlltool-shim` (čistý Rust):

```sh
cd backend-rs/tools/dlltool-shim && cargo build --release && cd ../..
export PATH="$(pwd)/tools/dlltool-shim/target/release:$PATH"   # PowerShell: $env:Path = "...;$env:Path"
cargo build
```

Po změně shimu `cargo clean` — importní knihovny se jinak nepřestaví. Shim dává jménu
DLL v každé knihovně jinou velikost písmen: bez toho GNU ld při dvou `raw-dylib`
knihovnách téže DLL (windows-sys 0.61 + chrono) vezme popisovač jen z jedné a binárka
spadne hned při startu (0xc0000005, skok na nenavázaný import `TlsGetValue`).

### Objednávky zákazníka (díl 7)

Ověření: `node tools/orders-fixtures.mjs` (testovací objednávky přes Store API Medusy,
stav v `target/orders-fixtures.json`, `--cleanup` uklidí staré) a
`node tools/orders-check.mjs --b=http://localhost:9304`.

- **Součty** = `decorateCartTotals` nad bignumber.js: dělení na 20 desetinných míst
  (ROUND_HALF_UP), `raw_x.value` = `toPrecision(20)` bez koncových nul, číslo ve
  JSONu |x| ≤ 0,0001 → 0. Spouští je jen součtové pole objednávky ve `fields`.
- **Verze**: položky / doprava / souhrn / dobropisy jen ve verzi `order.version`,
  slevy ve verzi řádku. Položky seřazené podle id řádku (`ordli_…`).
- **Stavy** (`payment_status`, `fulfillment_status`) počítá workflow nad oříznutým
  výsledkem — položky ovlivní stav expedice jen když jsou ve výstupu.
- **Odkaz na variantu / výrobek** přidá k položce `variant_id` / `product_id`;
  varianta bez `items.variant.product` nese výrobek jen jako `{id}`.
- **Soukromé doklady**: odpověď Rustu se nepřečte znovu jako JSON (serde_json bez
  `float_roundtrip` posouvá poslední číslici) — podpis přepisuje jen řetězce.
- **Přístup**: detail objednávky, `self-service` (token!), deník a stav zakázky
  stačí znát id objednávky — stejně jako v Meduse; viz hlášení dílu 7.

### Zápisy objednávek zákazníka (díl „zápisy objednávek“)

Ověření: vlastní kopie DB + vlastní Medusa s mockem, Rust nad touž kopií:

```sh
node tools/checkout-db.mjs --to=eshop_orderwrites_test
node tools/checkout-stack.mjs --mock-port=9342 --medusa-port=9341 \
     --db=postgres://eshop:eshop-local@127.0.0.1:55432/eshop_orderwrites_test
# Rust :9304 (DATABASE_URL=…/eshop_orderwrites_test, MEDUSA_URL=http://localhost:9341,
#   ENGINE_WRITE=1, STOREFRONT_INTERNAL_URL=http://127.0.0.1:9342 + proměnné z checkout-stack)
# druhý Rust s ORDER_ACCESS_STRICT=1 (např. ENGINE_PORT=9314) pro přísný režim
node tools/order-writes-check.mjs [--only=claims] [--strict=http://localhost:9314] [--dump]
```

Každý scénář založí dvě stejné objednávky (prefix `rs-ow+<čas>-`), na jednu pošle požadavky
Meduse, na druhou Rustu, a porovná odpověď, stav DB (deník zakázky, žádosti, rezervace kurzů,
nové řádky `notification` a `activity_event`) a e-maily na mocku (šablona, adresát, data).

| Routa | Stav |
|---|---|
| `POST /store/made-to-order/:orderId/notes` | Rust — zápis do deníku zakázky, zvonek + e-mail majitelce (`mn:cust-msg:<id zápisu>`) |
| `POST /store/orders/:id/request-tweak` | Rust — prosba o úpravu (přihlášený vlastník, jedna za 24 h) |
| `POST /store/orders/:id/claims/:claimId/tracking` | Rust — číslo vrácené zásilky (jen schválená žádost) |
| `GET/POST /store/orders/:id/claims`, `POST /store/return-requests`, `POST /store/withdrawals` | Rust (`claims/`) — pravidla § 1837 / 14 dnů od převzetí / jedna otevřená žádost, fotky do R2, protokol PDF, potvrzení zákazníkovi, upozornění majitelce (i urgentní „poškozeno přepravou“). **Auto-zrušení** (§ 13.1: odstoupení / vrácení nezaplacené a neodeslané objednávky) pozná Rust předem a celý požadavek předá Meduse (`cancelOrderWorkflow` + subscribery) |
| `POST /store/made-to-order/media` | Rust — fotky k zakázce (veřejný bucket, klíč `slug-ULID.ext`) |
| `POST /store/courses/waitlist` | Rust — žádost o místo na plném termínu |
| `POST /store/courses/reservations/:id/cancel` | dveřník Rust; pozdní zrušení (< 24 h = žádost k posouzení) Rust, skutečné zrušení (vrácení peněz, čekatelé) Medusa |
| `POST /store/courses/reservations/:id/edit` | dveřník Rust (oprava neověřeného e-mailu), úprava počtu osob Medusa |
| `POST /store/made-to-order/:orderId/reconcile-balance` | přísný dveřník Rust, pak Medusa |
| úprava objednávky (`edit`, `guest-edit`, `guest-edit/catalog`, `delivery`), zrušení zakázky (`made-to-order/:id/cancel`, náhledy `balance` / `cancellation` u zakázky), založení a potvrzení rezervace kurzu, `documents` | Medusa (Rust je nedefinuje nebo předá) |

- **Deník HTTP** (`denik.rs` = `zapisovacProvozu` + `teloProDenik`): každý zápis na těchto
  routách a čtení s 5xx → `activity_event` (cesta s `:id`, `customer:<id>` u rout s
  přihlášením, tělo bez citlivých polí). Požadavek předaný Meduse zapíše Medusa sama.
- **Protokol PDF** (`claims/protocol.rs`): vlastní zapisovač PDF s vloženým fontem Sansation
  (`assets/*.ttf`, `Type0`/`Identity-H`, `ToUnicode`) — obsah a rozvržení jako pdf-lib, bajty jiné.
- **Úložiště** (`upload.rs`): `PUT` do R2/MinIO s podpisem SigV4 jako modul `minio-file`.
- **E-maily se soukromými doklady**: odkaz `…/admin/soubory?klic=` jde ven podepsaný na 7 dní
  (`private_files::sign_email_data`, jako `resolvePrivateUrls` v resend službě); v řádku
  `notification` zůstává trvalá adresa. Platí pro všechny e-maily z Rustu (`provoz/notify.rs`).
- **Pořadí položek** objednávky v textech reklamace = fyzické pořadí řádků `order_item` (ctid),
  jako `query.graph` bez řazení.

#### `ORDER_ACCESS_STRICT=1` (přístup k objednávce)

Výchozí chování je jako v Meduse (obchod na něm stojí): kdo zná id objednávky, dostane přes
`GET /store/orders/:id/self-service` token k e-mailu (úprava, reklamace, zrušení zakázky)
a zakázkové routy (`made-to-order/:id/notes|balance|media|reconcile-balance`) nechtějí nic.
S `ORDER_ACCESS_STRICT=1`:

- `/self-service` vydá token jen **přihlášenému vlastníkovi** objednávky, nebo hostovi s
  `?cart_id=` košíku, ze kterého objednávka vznikla (`order_cart`), nejvýš 24 h po objednání
  (= dokončení pokladny). Jinak 404. Host jinak token dostává jen v e-mailu.
  **Obchod musí na potvrzovací stránce posílat `cart_id`.**
- zakázkové routy chtějí vlastníka, nebo platný token objednávky (`?token=` / `token`
  v těle); jinak 401. `made-to-order/media` s `order_id` totéž (s `cart_id` stačí košík).

#### Záměrné odchylky od Medusy

- Rezervace kurzu (`cancel`, `edit`): Medusa pustí přihlášeného zákazníka k cizí rezervaci,
  když se shoduje e-mail účtu — i neověřený. Rust páruje e-mail jen s
  `metadata.email_verified = true` (jako `me/course-reservations`); jinak 404.

### Vyřízení objednávek (díl „fulfil“): změny objednávky, expedice, úpravy zákazníkem

Ověření: kopie DB + vlastní Medusa s mockem (`checkout-db.mjs --to=eshop_fulfil_test`,
`checkout-stack.mjs --mock-port=9342 --medusa-port=9341 --db=…/eshop_fulfil_test`), Rust :9304 nad
kopií, pak `admin-write-check.mjs --a=http://localhost:9341 --b=http://localhost:9304
--mock=http://127.0.0.1:9342 --db=…/eshop_fulfil_test` (scénáře `admin-write-scenarios-fulfil.mjs`)
a `order-writes-check.mjs --db=…/eshop_fulfil_test --only=edit`.

- **Modul změn objednávky** (`src/order_engine/change.rs`): `order_change` + akce
  (`FULFILL_ITEM`, `SHIP_ITEM`, `DELIVER_ITEM`, `CANCEL_ITEM_FULFILLMENT`, `CREDIT_LINE_ADD`),
  potvrzení = **nová verze objednávky** (`applyChangesToOrder`): nové řádky `order_item` všech
  položek (s cenou z položky — verze 1 je má prázdné), slevy položek a dopravy ve verzi,
  `order_shipping` (kopie i se starým `created_at`), dobropisy (nový s
  `metadata.created_in_version`), `order_summary` (`original_order_total` = před akcemi,
  `credit_line_total` jen z dobropisů přidaných akcí), `order.version`.
- **Expedice** (`order_engine/fulfillment.rs`): `createOrderFulfillmentWorkflow` (položky podle
  rezervací, sklad − a rezervace pryč / menší, data poskytovatele: Česká pošta bez nAPI
  a osobní odběr jen zaznamenají `mode: "manual"`, výchozí váha 2,5 kg), `createOrderShipment`
  (`shipped_at`, `marked_shipped_by`, štítky, množství u variant se skladovými položkami jako
  bignumber → v `details` řetězec), doručení, zrušení expedice (sklad + a rezervace zpět
  s `allow_backorder` varianty), zrušení objednávky (rezervace, zrušení nezachycených plateb
  dobírky / odběru — `data.canceled`, dobropis 0 jako změna `credit_line`, kolekce `canceled`).
- **Odběratelé** (`order_engine/events.rs`): `shipment.created` → balné a doběrečné vyskladněné
  a odeslané (další dvě verze objednávky), fáze Odesláno (`reconciled: true`), faktura iDoklad
  u dobírky (`checkout::invoice::ensure_invoice`, zdroj `handover`), e-mail „odesláno“ (klíč
  `ship:<objednávka>` sdílený s fází) / u odběru „máte u sebe“, deník, výprodej;
  `delivery.created`, `order.fulfillment_canceled` (→ Připravujeme), `order.canceled`
  (→ Zrušeno, e-mail `order-cancelled`, deník).
- **Denní práce** (`admin/write/merchant_orders.rs`): `PATCH stage=shipped` (brána A2
  `evaluateShipGate`, fáze, pak odeslání už zabalené zásilky), `handover_confirmed`
  (`confirmMerchantHandoverWorkflow`), `POST /admin/merchant-orders/mark-shipped`.
- **Úprava objednávky zákazníkem** (`store/orders/edit.rs`): kontext stránky úpravy, mini obchod,
  celá brána `runCustomerEdit` (chyby) a **náhled** změn počtu / odebrání (zahozená změna
  `edit` s akcemi `ITEM_UPDATE` vč. balného, měkce smazaná — jako Medusa).

Další díl (`rs/fulfil2`):

- **Dokumenty** (`store/orders/documents.rs`): `GET /store/orders/:id/documents`.
- **Změna doručení** (`store/orders/delivery.rs`): adresa / výdejna Balíkovny — nový řádek
  `order_address` (Medusa starý nechá viset), metadata výdejny (`""` maže), typ výdejny
  z widgetu nebo z API widgetu ČP, dobírka do boxu odmítnuta, zvonek majitelce.
- **Uložení úpravy zákazníkem** (`edit.rs`): změny počtu / odebrání u objednávky placené kartou,
  když se peníze hned nehýbou (beze změny, nebo rozdíl k vrácení přes schválenou žádost
  `uprava` v Reklamacích): změna `pending` + `ITEM_UPDATE` → potvrzení (nová verze), rezervace
  znovu (smazat u odebraných a změněných, nové = počet − vyskladněno, bez kontroly zásoby),
  `metadata.customer_edits`, zvonek + e-mail majitelce, e-mail `order-edited`. **Zrušení
  rozpracované úpravy**: změna + nezaplacená kolekce doplatku (odkaz, kolekce, relace měkce).
- **Sledování zásilek ČP** (`order_engine/parcel.rs`, `admin/write/tracking.rs`,
  `jobs/watch_parcel_tracking.rs`): číselník, plánovač, účinky (brána → Odesláno → shipment
  `cp-tracking` → odběratelé, e-mail majitelce o fázi, převzato = `completed`, upozornění)
  — widget (start / refresh / reset / simulate) i job touž cestou.
- **Štítek** (`admin/write/label.rs`): GET celý (výdejna, předvolby balíku, uložený štítek,
  štítek z expedice), POST bez kompletních přístupů.

Pořád Medusa (Rust požadavek pošle dál, dřív než cokoli zapíše): nativní vratky / reklamace /
výměny v adminu (díl „returns“, rozpracovaný) a poslední admin zápisy (díl 7). Zrušení zaplacené
objednávky, vrácení z reklamací, zrušení zakázky, podání u ČP, vícekusové PDF, Zásilkovna a peníze
kurzů už dělá Rust (díly „claims“ a „carriers“ níž).

### Úpravy s pohybem peněz a rezervace kurzů (díl „edits“)

Ověření: `admin-write-check.mjs --only=edits` (scénáře `admin-write-scenarios-edits.mjs`: celá změna
DB, odpověď, volání ComGate / e-mailů / PDF), kopie DB + vlastní Medusa s mockem jako u dílu fulfil.

- **Úprava objednávky** (`store/orders/edit.rs`, `edit_add.rs`, `order_engine/edit.rs`): doplatek
  kartou (kolekce na rozdíl + relace ComGate s `order_change_id`; zaplacení potvrdí změnu —
  `on_edit_paid` v `payment.captured`, zvonek `customer-edit-paid`, e-mail „Objednávka upravena“),
  dobírka a odběr (`createOrUpdateOrderPaymentCollection` zruší autorizovanou kolekci a založí novou,
  `repairPaymentsAfterEdit` na ní znovu autorizuje platbu „při převzetí“ na nový součet), přidání a
  výměna (řádek z varianty a ceny regionu, balné k novému výrobku), přepočet poštovného, sleva z kódu
  přepočítaná po každém kroku (`computeAdjustmentsForPreview`, `skip_usage_limit_checks`).
- **Rezervace kurzu** (`store/orders/course_book.rs`): `POST /store/courses/reservations` (souhlasy,
  návnada, limit, termín pod zámkem, cena ze serveru; na místě → potvrzení s pozvánkou PDF a OP,
  online → samostatná kolekce + relace ComGate), `/:id/confirm` (potvrzení výjimky), `/:id/pay`
  (živý odkaz znovu, po zrušené platbě nový; doplatek po změně osob — díl „carriers“).
- **Chyby Medusy (kopírované, nahlášené):** náhled úpravy nechává nové řádky `order_line_item` i novou
  dopravu (`order_shipping_method` + `order_shipping` ve verzi úpravy) — po uložené úpravě
  s přepočteným poštovným má objednávka **dvě dopravy** (osiřelou z náhledu a novou);
  `cancelBeginOrderEdit` posílá `deleteOrderShippingMethods` id akcí místo id dopravy, takže
  zrušená úprava dopravu nesmaže.

### Dopravci a peníze kurzů (díl „carriers“)

Ověření: `checkout-stack.mjs --carriers` (Medusa i Rust dostanou všech šest `BALIKOVNA_API_*`
a `PACKETA_API_KEY` — vymyšlené; ČP na host `napi.cp.mock`, Medusa přes `guard.cjs`, Rust rovnou na
mock), pak `admin-write-check.mjs --carriers` (scénáře `admin-write-scenarios-carriers.mjs`; bez
`--carriers` se přeskočí) a `cart-check.mjs` (pravidla cen dopravy). Mock hraje nAPI: ověří podpis
`CP-HMAC-SHA256` (záznam volání nese `sig`), vrátí čísla zásilek od resetu a PDF štítku se stránkou na
balík; odmítnutí řídí hmotnost z widgetu (13.13 = `responseCode` 19/261 s HTTP 200, 14.14 = HTTP 400,
15.15 = bez čísla zásilky, 16.16 = odmítnutí bez detailu). Zásilkovna: XML `createPacket` /
`cancelPacket`, výdejna 9999 = odmítnuto, 8888 = storno odmítnuto. Nic skutečného se nevolá.

- **Štítek ČP** (`admin/write/label.rs`, `order_engine/carriers.rs`): POST s přístupy = celé
  `generateCpLabelWorkflow` (volby widgetu do metadat se sloučením — `""` klíč maže, zámek
  `merchant-order:<id>`, brána A2, razítko dobírky, expedice s podáním přes nAPI, `?test=1` zkušební
  výdejna), kopie PDF do soukromého úložiště, metadata `cp_label_*`, sledování zásilky (`parcel::ensure`),
  zvonek + e-mail majitelce. Podání = `sestavPodani` (adresa / výdejna, firma + `aditionAddress`,
  telefon, udaná cena, dobírka s VS, služby 7 / velikost / 11 / 41 / 70, vícekusová zásilka v
  `multipartParcelData`, váha rovným dílem). ČP nikdy nevyhodí — selhání = `mode: "manual"` s
  `carrier_error`. Nativní `POST /admin/orders/:id/fulfillments` podává stejně; zrušení podané expedice
  jen zaloguje (storno v nAPI není).
- **Vícekusová zásilka**: `labelPerParcel` kreslí storefront (`document: "label-parcel"`,
  `storefront/src/lib/pdf/label-parcel.ts` = kopie smyčky pdf-lib), Rust si bere stránky po jedné
  (stránka mimo rozsah = 404 → konec). Bajty shodné až na čas vzniku, který pdf-lib razítkuje do
  zkomprimovaného proudu objektů (`admin-write-check` proudy rozbalí a čas vynechá).
- **Zásilkovna** (`carriers.rs`, `integrations/packeta.rs`): expedice = `createPacket` (XML jako
  `xml2js` Builder, prázdná hodnota `<x/>`), data `packeta_packet_id` / `packeta_barcode`; zrušení
  expedice = `cancelPacket`. Chyby jako v Meduse: bez klíče 400 `not_allowed`, bez výdejny 400
  `invalid_data`, odmítnutí 500 `unexpected_state`. Kopírovaná chyba Medusy: po odmítnutém podání
  zůstane osiřelý `fulfillment_address`; po odmítnutém stornu se `inventory_level` jen „dotkne“
  (`updated_at`, kompenzace workflow).
- **Kurzy** (`store/orders/course_money.rs`, `course_writes.rs`, `checkout/courses.rs`): skutečné zrušení
  rezervace zákazníkem (atomicky, vrácení všeho zachyceného přes `paymentModule.refundPayment` —
  vratka pod zámkem, ComGate `/refund.json`, stav kolekce —, `refunded_at`, e-mail se správným
  příběhem peněz, čekatelé, zvonek); změna počtu osob: méně / na místě hned (vrácení rozdílu,
  záznam `refund`), víc u zaplacené = rozpracovaná změna (`course_payment_request` `supplement`, vlastní
  kolekce + relace ComGate, e-mail „zbývá doplatit“); náhled `/edit/preview`, zahození `/edit/discard`,
  `/pay` u zaplacené s doplatkem = `ensureCourseSupplementLink`. Zaplacený doplatek (oznámení ComGate)
  = `applyPaidCourseChange` (plný termín → doplatek zpět + urgentní zpráva), faktura iDoklad na
  doplatek, potvrzení „Doplatek přijat“. Webhook už nic Meduse nepředává.
- **Pravidla cen dopravy** (`cart/shipping.rs`, `cart/pricing.rs`): kontext ceny voleb jako
  `listShippingOptionsForCart*` — pole košíku se součty, `item_total` / `total` jako čísla; číselné
  hodnoty se porovnávají operátorem pravidla (`eq` / `gt` / `gte` / `lt` / `lte`), řetězce jen
  rovností (`calculatePrices` v Meduse). „Zdarma od X“ tedy platí v seznamu voleb i při přidání dopravy.

Pasti (díl fulfil2, naměřené):
- Subscribery `order.placed` (adresa výdejny, PDF potvrzení, souhlas s podmínkami) v Meduse
  zapisují metadata objednávky souběžně a jeden zápis se ztratí — u každé objednávky jiný.
  Srovnávací sady proto dvojčatům nechají jen společné klíče metadat.
- `cart-check` bere DB z `backend-rs/.env` — ve worktree je to kopie, ne DB hlavní Medusy :9000
  (výrobek „není v DB“ → `/admin/inventory-items/undefined`). `--db=` nebo vlastní Medusa worktree.

Pasti (naměřené):
- **Každá expedice, odeslání, doručení i zrušení = nová verze objednávky** se všemi řádky.
  Odeslání u dobírky přidá ještě dvě verze (balné a doběrečné vyskladněné, pak odeslané).
- `order_change.created_by` je u nativní expedice `null` (route ho workflow nepředá), u odeslání
  přihlášený správce.
- Zrušení objednávky bez zaplacení i tak založí změnu `credit_line` s dobropisem 0.
- Zrušení expedice vrátí objednávku do „Připravujeme“ — a pošle zákazníkovi e-mail
  „Připravujeme“ (`working:<objednávka>`), pokud ho ještě nedostal.
- `admin-write-check`: pořadí položek objednávky a řádků faktury iDoklad jde z přípravku
  (dvojčata ho mají každé jiné) — srovnává se seřazené; `ordering` akcí jde ze sekvence; úroveň
  skladu sdílí obě strany — srovnává se změna (`deltaTables`); token iDokladu se nesrovnává.

### Reklamace a zrušení — peníze (díl „claims“, `src/claims`)

Ověření: stejné prostředí jako „fulfil“ (kopie DB `eshop_claims_test`, `checkout-stack.mjs
--mock-port=9342 --medusa-port=9341`, Rust :9304), pak `admin-write-check.mjs --only=claims`
(scénáře `admin-write-scenarios-claims.mjs`) a `pdf-copies-check.mjs` (protokol bajtově).

- **Zrušení objednávky se zachycenou platbou** (`POST /admin/orders/:id/cancel`,
  `order_engine::fulfillment::cancel_order`): pojistka projektu `requireRefundedBeforeCancel`
  (400, dokud zbývá zachyceno − vráceno, `claims::money`), pak `cancelOrderWorkflow`:
  `refundCapturedPaymentsWorkflow` → **množné** `refundPaymentsWorkflow`
  (`checkout::refunds::refund_payments`: celý zbytek každé zachycené platby, transakce s
  `reference_id` = **id platby**, chyba brány zrušení nezastaví, žádné `payment.refunded`) a
  **jedna** dobropisová řádka na součet skutečně vrácených částek (změřeno proti Meduse).
- **Poukazy při zrušení** (`claims::vouchers`, odběratel `order.canceled`): uplatněné částky
  zpět na poukaz, koupené poukazy zrušené (zaplacené = spotřebované natrvalo), upozornění
  majitelce u už uplatněných.
- **Žádosti** (`claims::routes`): `decide` (i se „Schválit a vrátit peníze“ a „…a zrušit
  objednávku“), `received`, `resolve`, `cancel`, `refund-account`, `refund`,
  `refunds/:refundId/credit-note`, `cancel-order`. Vrácení peněz (`claims::refund`) =
  `refundClaim`: stopa v `refund_history` napřed, karta přes `refundPaymentWorkflow` po platbách
  se zbytkem (+ `payment.refunded`), záznam na žádosti s potvrzením ComGate, zneplatnění
  koupených poukazů, **dobropis iDokladu za každou refundaci**
  (`checkout::invoice::issue_credit_note_for_refund`, `buildCreditNoteItems`: plný / spárovaný /
  jeden řádek), protokol, jeden e-mail (`return-resolved` / `order-refunded`).
- **Protokol** kreslí obchod (`claim-protocol`, kopie `generateProtocolPdf`) — platí i pro
  protokol při založení žádosti. `pdf-copies-check` hlídá bajtovou shodu (pdf-lib zapisuje čas
  vytvoření, check ho zastaví).
- **Zakázky** (`claims::production`): náhled zrušení (`GET /store/made-to-order/:id/cancellation`),
  zrušení zákazníkem (`POST …/cancel`, `cancelCommissionByCustomer`: žádost `zruseni_zakazky`,
  vrácení nad zálohu, záloha k zakázce, výrobní příkaz `cancelled`, objednávka zrušená, nebo se
  ponechanou zálohou dokončená, protokol, e-mail `commission-cancelled`, upozornění majitelce)
  a job `watch-production-deadlines` (`jobs/production_deadlines.rs`) vč. větve Z6 —
  order-writes-check `mto-cancel`, jobs-check (termíny, doplatky, Z6).
- Pořád Medusa (Rust předá dřív, než cokoli zapíše): žádosti k objednávkám v jiném jazyce než
  češtině, komponenty balíčků v košíku vrácení, vrácení u objednávky s víc zakázkami bez
  `production_order_id` (součet zakázek), zrušení objednávky s nezachycenou platbou u brány nebo
  s nezrušenou expedicí. (Díl „returns“ dodělal: strop zakázky a vrácení zálohy, `cancel-production`,
  zrušení zakázky v objednávce s dalším zbožím i v jobu Z6, `balance` u zakázky, nativní vratky,
  reklamace a výměny — oddíl „Nativní vratky…“.)

Pasti (naměřené):
- `updateReturnRequests` vrací entitu MikroORM: `refund_amount` (`numeric`) načtený z DB je
  **řetězec** (`"3637"`), právě zapsaný zůstává číslem.
- Chyba ComGate při vrácení k žádosti: workflow vyhodí prostý objekt, Medusa ho do hlášky
  zapíše jako „[object Object]“ — Rust to kopíruje (jen text pro majitelku).
- Potvrzení změny objednávky (`applyChangesToOrder`) přepíše i souhrn **staré** verze
  (`raw_pending_difference` = přesný součet) a `original_order_total` uloží jako JS číslo —
  rozdíl vidět jen u slev s desetinným zbytkem (`order_engine::change`).
- `syncVoucherPromotion`: metoda akce se zapíše, jen když se hodnota liší.
- Zrušení objednávky ze žádosti: odběratelé `order.canceled` v Meduse doběhnou dřív, než volající
  žádost uzavře (e-mail „Objednávka zrušena“ u zrušení zakázky odejde) a fázi Zrušeno zapíše
  route i odběratel souběžně — `merchant-order.stage-changed` dvakrát, autor fáze náhodně.
- Vrácení v přípravku přes Medusu občas ztratí `metadata.refund_history` (souběžné zápisy
  metadat) — chyba Medusy, Rust zapisuje sloučením; přípravky ji obnovují.

### Nativní vratky, reklamace a výměny (díl „returns“)

Ověření: kopie DB `eshop_returns_test`, `checkout-stack.mjs --mock-port=9382 --medusa-port=9381`, Rust
:9334, pak `admin-write-check.mjs --only=returns,nclaims,mtocancel` (scénáře
`admin-write-scenarios-returns.mjs`, `…-native-claims.mjs`, `…-mto.mjs`) a
`order-writes-check.mjs --only=mto-mixed,mto-balance`.

- **Náhled změny** (`order_engine/preview.rs` = `previewOrderChange`): `order_preview` každého kroku
  i `GET /admin/orders/:id/preview` s rozpracovanou změnou — akce přehrané nad položkami
  (`change::run`) a připsané k objektu (`actions`, `amount` dopočtená operací), `order_change`
  s entitou objednávky (`order_item` + `item`, `order_shipping` + `shipping_method`, souhrn jako
  pole), nové dopravy / položky z řádku DB, součty a `getSummaryFromOrder`.
- **Vratky** (`order_engine/returns.rs`, `admin/write/returns.rs`): založení, položky, doprava,
  potvrzení (řádky `return_item`, nová verze, platební kolekce, `order.return_requested` → e-mail
  „Vrácení schváleno“ `return-approved:<vratka>`), přijetí (`RECEIVE_*`, sklad +, `partially_received`
  / `received`), zrušení rozpracované / přijímání / celé vratky (`CANCEL_RETURN_ITEM`).
- **Reklamace a výměny** (`order_engine/swaps.rs`, `admin/write/swaps.rs`): `WRITE_OFF_ITEM`,
  vracené položky (vratka se založí s prvním kusem), nové položky (řádek z varianty s cenou regionu),
  doprava, potvrzení (`claim_items` / `exchange_items`, rezervace nových položek s dopravou odeslání),
  zrušení (`REINSTATE_ITEM` / `ITEM_REMOVE`, rezervace pryč, vratka zrušená).
- **Zakázky** (`claims/cancel_production.rs`): `POST /admin/return-requests/:id/cancel-production`
  celé `cancelProductionForClaim` — i objednávka s dalším zbožím (řádek zakázky a jeho balné pryč
  nativní úpravou objednávky, otevřená kolekce doplatku smazaná). Tutéž cestu teď jde zrušení zakázky
  zákazníkem i job Z6 (záměrná odchylka „zrušte ručně“ zrušena). `GET /store/made-to-order/:id/balance`
  u objednávky se zakázkou (`buildCommissionViews`) v Rustu.
- **Potvrzení vratky s dopravou vratky**: poskytovatelé projektu (ČP, odběr, Zásilkovna) vratnou
  expedici neumí — Medusa vrátí 500 a v DB nechá osiřelý `fulfillment_address` (adresa skladu);
  Rust totéž. Jiný poskytovatel → Medusa.
- Pořád Medusa (Rust předá dřív, než cokoli zapíše): u vratek zrušení vratky s expedicí, volby
  dopravy s počítanou cenou, `custom_amount: null`, tělo mimo validátor nebo s `fields`. Žádosti
  k objednávkám v jiném jazyce než češtině a komponenty balíčků v košíku vrácení.
- **Reklamace a výměny bez Medusy** (díl „fwd-swaps“, 7. 12.): `admin/write/swaps.rs` nic
  nepřeposílá (44 → 0). Nově: detail `GET /admin/claims/:id` a `/admin/exchanges/:id`
  (`refetchEntity`, `fields`; filtry dotazu reklamace přijme a nepoužije), `fields` u všech zápisů
  (`return` u potvrzení jen když výběr nese `return_id`), potvrzení s dopravou vratky (jako vratky:
  500 + osiřelá `fulfillment_address`), `custom_amount: null` (cena volby, `is_custom_amount: false`),
  nové položky s `unit_price` (`is_custom_price`), `allow_backorder` u výměny (přijme, nepoužije),
  doprava vratky bez vratky (= doprava odeslání, `return` v odpovědi chybí), `reason_id` / `metadata`
  přijaté a nepoužité jako v Meduse, potvrzení bez kontroly těla (route Medusy nemá validátor),
  zrušení s nezrušenou vratnou expedicí = „All fulfillments must be canceled…“. Opravy odpovědí
  podle rout Medusy: úprava dopravy vratky vrací reklamaci / výměnu (ne vratku), smazání vracené
  položky reklamace jen `{order_preview}` (Medusa hledá vratku podle id reklamace).
  Záměrně jinak: neplatné tělo / neznámý parametr dotazu = 400 s vlastní krátkou hláškou; filtry
  dotazu u zápisů (`status`, `created_at`… — admin je neposílá) = 400; volba bez pevné ceny v měně
  objednávky = 400 (počítané volby v obchodě nejsou); vypnutý zápis = 503. Ověřeno přímými voláními
  nad kopií DB (oba druhy, všechny routy); srovnávací sady poběží po sloučení.
- **Vrácení peněz u zakázky** (`claims/refund.rs`): strop zakázkového řádku (zaplaceno a nevráceno,
  `buildClaimOrderItems`) a `scope: "deposit"` (řádek „Záloha zakázky“, zápis `deposit_refunded`).

Výsledky (6. 12.): admin-write-check returns 30/30, nclaims 17/17, mtocancel 7/7, claims 30/30;
order-writes-check mto (mto-cancel, mto-mixed, mto-balance) 33/33. Srovnání zápisů potřebuje
`AW_MOCK=http://127.0.0.1:<mock>` (platba kartou v přípravcích jde na mock ComGate).

Pasti (změřeno proti Meduse):
- `refundClaim` posílá do dobropisu objednávku načtenou PŘED vrácením peněz — „plný dobropis“
  (stará pole `idoklad_credit_note_*`) se posuzuje proti původnímu součtu, ne proti součtu po
  dobropisové řádce (`issue_credit_note_for_refund_at`).
- Úprava nebo měkké smazání akce změny **vynuluje `return_id`** (háček `onInit_OrderChangeAction`
  s nenačtenou změnou); v náhledu (změna načtená) je `return_id` zpátky. I nepovedená úprava
  (náhled ji odmítne) akci přepíše — kompenzace.
- `decorateCartTotals` mění souhrn objednávky v paměti: `pending_difference` = součet − vyžádané
  vratky − transakce. Projeví se v náhledu (`order_change.order.summary`), v platební kolekci po
  potvrzení vratky a v souhrnu **staré** verze při potvrzení (MikroORM ho zapíše).
- `DELETE /admin/returns/:id/dismiss-items/:action_id` volá v Meduse odebrání vyžádané položky —
  u akce přijetí vždy 500; Rust totéž.
- `cancelReturnRequestWorkflow` maže dopravu podle id **akcí** (ne metod) — doprava zůstane.
- Odpovědi: `POST …/cancel` vratky / reklamace / výměny = `{}` (workflow nic nevrací); položky
  vratky nesou `detail` (řádek `order_item` aktuální verze) a `item: {id}`.

### Celé srovnání zápisů po sloučení (díl „awcfix“, 6. 12.)

Celý `admin-write-check` nad main (všechny scénáře za sebou) ukázal rozdíly, které po jednom
neprojdou nebo vzniknou až pořadím scénářů. Rust:
- **Odeslání expedice** (`POST …/fulfillments/:id/shipments`): odpověď se čte před spuštěním
  odběratelů `shipment.created` — `settle-service-lines` jinak stihl založit další verzi a
  `shipping_methods[].detail` ukázal `order_shipping` pozdější verze.
- **Faktura u dobírky při odeslání** (`order_engine/events.rs`): `idoklad-invoice` běží před
  `settle-service-lines`. V Meduse odběratelé běží souběžně a faktura načte objednávku hned po
  odeslání zboží (`partially_shipped`, verze před balným a doběrečným) — e-mail s fakturou ji nese.
- `GET /admin/merchant-catalog/collections?q=` v Rustu (fulltext Medusy: `title ilike %slovo%`
  pro každé slovo); neplatný `limit` dál hlásí validátor Medusy.

Srovnávač (`admin-write-check.mjs` a scénáře) — co bylo vlastností běhu, ne rozdílem:
- Mock iDokladu dává každé faktuře `Id` 7001 → e-mail `invoice:7001` poslala jen strana, která
  byla v kopii DB první (`createNotifications` podle klíče). Před přípravkem každé strany se starý
  záznam klíče maže; e-mail s fakturou se tak srovnává ve všech scénářích plateb.
- Obnova obchodu `{"everything": true}` (700 ms po posledním zápisu) se srovná jen jako přítomná —
  kolik se jich sloučí, záleží na rychlosti odpovědí. Klíč souboru `faktura-…-<ULID>.pdf`, id
  e-mailu mocku (`em_mock_<n>`) a položky objednávky v datech e-mailu (fyzické pořadí řádků
  dvojčete) se normalizují; zvonky „Nefunguje: …“ neposouvají čísla zástupců ostatních zvonků.
- Alarmy: víc stejných chyb v jedné akci při prvním výskytu klíče dne (`mn:hlidka…:<den>`) —
  souběžné zvonky narazí na jedinečný `idempotency_key`, `posliAlarm` chybu spolkne a řádek
  fronty `alarm:ve-fronte` chybí (Medusa nad novým klíčem změřeně jednou 2, jindy 3 řádky ze 3
  chyb). Medusa nic neslučuje a Rust má tutéž logiku; ve srovnání jen nový klíč potká vždy A.
  Scénáře s opakovanou chybou pošlou tutéž chybu Meduse předem v přípravku (`warmAlarm`).
- Přípravky: kód poukazu jedinečný i po 10. scénáři (dřív `slice(-8)` uřízl stranu), možnost
  vratky jako zástupce (`extraIds`), Medusa přípravků z `MEDUSA_URL` za běhu místo pevného portu
  (i v `--carriers`), `store.metadata` založené předem u textů e-mailů (v čerstvé kopii null — celé
  `merchant_settings` by zapsala jen první strana; Rust z null zapíše totéž, ověřeno).
- Zásilkovna, zrušení expedice: `confirmation_pdf_*` v metadatech objednávky přípravku občas ztratí
  souběžní odběratelé `order.placed` Medusy (jednou A, jindy B); akce metadata nemění — klíče se
  v odpovědi nesrovnávají jako u claims/returns.

### Celé srovnání zápisů bez Medusy (díl „awcfix2“, 7. 12.)

Celý `admin-write-check` nad main po odstranění přeposílání (38 nálezů). Rust:
- **Reklamace / výměna s dopravou vratky** (`order_engine/swaps.rs › confirm_then_compensate`): Medusa
  workflow potvrzení projde a spadne až na vratné expedici; kompenzace vrátí jen část. Rust teď totéž:
  potvrdí, řádky reklamace/výměny a vratky natvrdo pryč, `undoLastChange` (změna zpět bez `confirmed_at`,
  `confirmed_by` zůstane, akce `applied: false`, souhrn/položky/doprava nové verze měkce pryč, verze
  objednávky o jednu níž), vratka zůstane `requested`. S dopravou odeslání (rezervace) zatím chyba 500
  s vlastní hláškou — scénář na to není.
- **Denní práce „vyzvednuto a zaplaceno“**: `payment.captured` (faktura s e-mailem) až po celém workflow —
  faktura vidí objednávku `completed` s odeslaným zbožím jako Medusa (události kroků se vydají na konci).
- Kolekce s `product_ids` při založení jedním UPDATE nad `id = any(…)` (`upsertMany_` → `nativeUpdateMany`),
  pořadí výrobků ve výpisu (fyzické) pak jako v Meduse; úprava dál po jednom pozpátku.
- Deník: tělo `[]` = bez těla (`Object.keys([]).length` = 0). E-mail „Vrácení schváleno“: položky vratky
  v pořadí řádků (`ctid`), ne podle id.

Srovnávač:
- **Záměrný řez** (`cut: true`, 14 scénářů): neplatný vstup = 400 `invalid_data` s vlastní hláškou Rustu —
  srovná se stav, zbytek těla, databáze, deník a volání, ne `message` (a `type`, když ho vlastní routa
  Medusy nevrací). `expectMedusa` je pryč: Rust odpovídá vždy sám; bývalé chybové scénáře mají
  `errorAlarms` (zvonek a řádky `alarm:` se nesrovnávají jako dřív).
- Dvojčata v přípravku (řádky lišící se jen id — stav fáze dvou objednávek, e-mail ke každé): zástupce
  podle toho, na co odkazují (`tokenMap`), ne podle náhodné části ULID; `ignoreChangedIds` pro tabulky,
  kde ani odkazy nerozliší (sady cen, hodnoty možností, profil dopravy při mazání výrobku).
- Fyzické pořadí bez ORDER BY v celém běhu (hodnoty možností, varianty dávky, hodnoty pravidel akce —
  Medusa i Rust čtou stejně, přípravek každé strany leží jinde v tabulce): `sortArrays`.
- Alarm dne předem přes Medusu (fotka zákazníka, chyby poptávky → objednávka) — víc chyb nad novým klíčem
  Medusa náhodně ztratí řádek fronty. Katalog šablon e-mailů nahřátý i na straně pod testem. Sada: chvíle
  mezi dvěma úpravami (`sync-discountable` doběhne na pozadí). Zásilkovna createPacket: `confirmation_pdf_*`
  přípravku se nesrovnává (souběžní odběratelé `order.placed` Medusy).
- Chyby srovnávače: `MEDUSA` v kurzech (`--carriers`), přípravek cen dopravy (jen platné volby ČP, které
  kopie zná; mazání v pořadí cizích klíčů), mock při obřím záznamu volání nespadne (příčina pádu
  `Invalid string length` v celém běhu nenalezena — do logu stacku píše, která volání to byla).
- Zůstává: „poptávka → objednávka, Česká pošta“ — Medusa e-mail majitelce `mn:new-order` někdy nepošle
  (odběratel `order.placed` čte platební kolekci souběžně s krokem 5 routy; nezaplacená = „problém
  platby“ = bez e-mailu); Rust ho pošle vždy. Samostatně projde.

## Celý test 1:1 (`tools/full-test`)

```sh
node backend-rs/tools/full-test/run.mjs                 # vše: seed → srovnání → Rust sám → storefront → admin
node backend-rs/tools/full-test/run.mjs --skip-seed     # nad existujícím eshop_full_seed (kopie se obnoví)
node backend-rs/tools/full-test/run.mjs --phases=compare,alone   # jen některé fáze
```

Výsledek: `docs/full-test-report.md` (+ `target/full-test/*.json`, logy procesů v `target/full-test/logs`).
Porty: Medusa :9351, Rust :9352 (srovnání), Rust :9353 (sám), mock :9354, storefront :8150
(`NEXT_DIST_DIR=.next-fulltest`). Databáze `eshop_full_seed` → kopie `eshop_full_medusa`,
`eshop_full_rust`, `eshop_full_alone` (TEMPLATE), `eshop_full_rsmig` pro `backend-rs migrate`.

1. **Čistý začátek** — `medusa db:migrate`, `seed.ts`, místní admin, katalog (`engine-diff/catalog.mjs`)
   a data obchodu přes admin API (ČP čtyři druhy + do zahraničí + Zásilkovna, sleva u výrobku,
   poukazy, slevové kódy, termíny kurzů); `backend-rs migrate` na prázdné DB musí dát stejné schéma.
2. **Srovnání** — Medusa A vs. Rust B (B **bez** `MEDUSA_URL`: co Rust neumí, je 404 a rozdíl):
   příběh `story.mjs` krok po kroku (odpověď), kontrolní body celé DB (`dbstate.mjs`) a volání
   mocku, pak každý job jednou. Nová id se párují podle místa v odpovědi (`normalize.mjs › pairing`).
3. **Rust sám** — týž příběh + joby na :9353; storefront (Playwright, prohlížeč jen na localhost);
   admin `/app` přes Rust (`admin-crawl.mjs`, soubory adminu vydá mock `/__nomedusa` z Medusy).

**Dva celé testy vedle sebe** (`--port-offset=N`, výchozí 0 = beze změny): posune všechny porty
(Medusa, Rust, mock, storefront) o N a databázím dá příponu `_oN` (`eshop_full_seed_o100`…;
pojistka `assertOwnDb` je pustí). `--exe=<cesta>` = kopie přeloženého backendu, ať běžící test
nebrání dalšímu `cargo build`. Rychlé kolo jen obchodu nad existujícím seedem:

```sh
node backend-rs/tools/full-test/run.mjs --phases=seed --port-offset=100          # jednou
node backend-rs/tools/full-test/run.mjs --phases=storefront --port-offset=100 --reuse-storefront-build \
  --exe=backend-rs/target/<kopie>.exe
```

**Pokladna ve storefrontu (3b) — zaseknutý přechod Reactu, ne backend** (změřeno 6. 12. 2026,
`rs/sfalone`): obě pokladny („osobní odběr“ i „Česká pošta, ComGate“) padaly na tom, že po
uložení dopravy (serverová akce) nebo po „Pokračovat“ (`router.push`) obchod nepostoupil. Odpověď
RSC od Nextu přišla celá a rychle, požadavky na Rust doběhly 2xx se správným tělem (košík
s `shipping_methods`), ale React přechod nedokončil: v kořeni zůstala dráha přechodu `suspended`
bez `pinged`, všechny thenables, na které render čekal, byly splněné, a další přechody se na
stavu routeru zaplétají s ní — od té chvíle stojí každé kliknutí (Next 15.5.21, React
19.2.0-canary-0bdb9206-20250818). **Stejně nad Medusou**: tentýž build obchodu s Medusou
(`eshop_full_medusa_o100`) na portu Rustu se zasekl na týchž krocích (doprava, poznámka → platba);
přímé načtení adresy dalšího kroku funguje nad oběma. Průchod (`storefront.mjs › checkout`) proto
krok zopakuje po obnovení stránky a když stojí i tak, načte přímo adresu, o kterou si router
řekl (GET s hlavičkou `rsc`), resp. kam přesměrovala serverová akce (`x-action-redirect`); počty
jsou v poznámce kroku. Platba se vybírá jako v obchodě dnes: doplňková dlaždice
(`button[data-group=extra]`, „Zaplatíte při vyzvednutí“) + „Pokračovat k přehledu“, ComGate
dlaždice skupiny → metoda → `confirm-comgate-payment-button` (dřív hledal text „kart|ComGate“
a tlačítko, které u ComGate není). Výsledek: storefront 3b 11/11 (obě pokladny až na potvrzení
objednávky, ComGate přes mock zaplacená, 6 e-mailů v outboxu).

Všechny větve jsou sloučené v main — každý rozdíl je skutečný (✗), včetně routy, kterou Rust bez
Medusy neumí („chybí Medusa“). Jediná výjimka je `deliberate` = záměrná odchylka (bezpečnostní
oprava, důvod u kroku): kroky s ní se počítají zvlášť (≈) a fáze `afterJobs` (ComGate s jinou
částkou) běží až po jobech — kontrolní bod za ní připíše odchylce jen řádky a volání, které
přibyly proti předchozímu bodu. Kategorie „studio“ (→, `owners.mjs › isStudio`) = záměrně
přesunuto do ValeCMS Studia: `/admin/newsletter/**`, `/store/newsletter/**`, `/hooks/newsletter`
a soubory adminu `GET /app/**` — bez Medusy se čekají, zpráva je ukáže zvlášť („Přesunuto do
Studia“) a do selhání se nepočítají. Nic skutečného se nevolá: Medusa jde ven přes
`jobs-check/guard.cjs`, Rust přes `*_API_URL` / `EXTERNAL_MOCK_URL`. `FULLTEST_EXE=<kopie>`
spustí kopii binárky (překlad mezitím nezamkne spuštěný server).

Pasti testu (změřené, `story.mjs`):
- Položky jedné objednávky vznikají ve stejné milisekundě — řazení podle id je na každé straně
  jiné (náhodná část ULID). Příběh vybírá položky podle varianty / názvu (`lineIds`), nikdy
  podle pořadí id.
- Odběratelé `shipment.created` (vyskladnění balného a doběrečného = nová verze objednávky)
  doběhnou až po odpovědi; další akce nad touž objednávkou hned za nimi v Meduse závodí o verzi
  (transakce na verzi 5, souhrn verze 6 bez platby) — po „předáno dopravci“ se čeká 2 s.
- Pozvánka na kurz je `pozvanka-<sha8>.pdf` z obsahu PDF (nese id rezervace) — otisk se
  normalizuje jako u ostatních dokladů.

### Mezery celého testu (díl „ftgaps“)

Celý test na main 6. 12. ukázal routy, které Rust neuměl, a rozdíly po akcích zákazníka/adminu:
- `GET /admin/return-requests` (`claims/list.rs`) — filtr stavu/druhu/objednávky/hledání,
  `enrichWithMoney` (peníze ze všech žádostí objednávky, výchozí částka, odeslání, případ
  `classifyClaimCase`, zakázka); entita s `refund_amount` řetězcem jako MikroORM.
- `GET /admin/return-requests/:id/detail` (`claims/detail.rs`) — `buildClaimDetail` +
  `planClaimCase` (kroky, akce), položky a košík „vrátit vše“ sdílené s vrácením peněz
  (`claims::refund`), stav plateb/expedice jako `getLast*Status`. Meduse: balíčky
  (rozpis komponent) a objednávka s víc zakázkami.
- `GET /admin/shipping-labels` a `/:id` (`admin/write/shipping_labels.rs`) — seznam a štítek
  s PDF (po balících přes storefront); podání, prázdný štítek a hledání Balíkoven v dílu „feat-store“.
- `PATCH /admin/merchant-orders/:id {stage: "pickup_collected"}` — `completePersonalPickupWorkflow`
  (zámek, jen osobní odběr, zachycení, expedice, shipment, fáze Odesláno s `reconcile`,
  `completeOrderWorkflow`); neplatný stav = 400 „Neplatný stav objednávky.“.
- Deník: Medusa 2.18 dává celému `/store` volitelné přihlášení zákazníka (`applyAuthMiddleware`)
  → `customer:<id>` i u košíku a plateb. `customer.created` jen z `createCustomersWorkflow`
  (registrace), ne u hosta. ComGate oznámení před dokončením košíku = `payment.captured` dvakrát
  (`capturePaymentWorkflow` + `emit-capture-on-order-placed`) → dva řádky deníku. Zastavený čas
  jobu (`JOBS_NOW`) jde i do času řádku deníku (jako `Date` v `medusa exec`).
- Nová verze objednávky: řádky `order_item` se zakládají seřazené podle `item_id` (Medusa) —
  pořadí čte `query.graph` (položky v e-mailech, pořadí akcí expedice).
- Odeslání (`createOrderShipmentWorkflow`) nahradí štítky expedice seznamem z požadavku
  (`labels ?? []`) — štítek z podání ČP po předání dopravci zmizí.
- Souhrn staré verze při nové verzi: `pending_difference` v epsilonu = 0, jinak číslo i `raw`
  z přesné hodnoty (MikroORM zapíše obojí).
- Slevy položek jen aktuální verze (`order_line_item_adjustment.version`) v e-mailu „platba
  vrácena / přijata“, v náhledu objednávky a v součtech pro seznamy (`provoz::order_totals`).
- `sync-currency-prices`: po zápisu cen přepočet slevy u výrobku za každou variantu
  (`product-sale-refresh`), ne až při další změně.
- Storefront bez Medusy (nález `rs/sfalone`, `store/orders/me.rs`, `writes.rs`):
  `GET /store/customers/me/photo` (`{photo: {url, updated_at} | null}`), `GET
  /store/customers/me/wishlists` (seznam + položky + varianta `*`, žádný = 404 „No wishlist
  found for customer“), `POST /store/made-to-order/:id/reconcile-balance` celé
  (`reconcileOrderBalance`: bez zakázky / bez otevřeného doplatku `{status: "none"}`, jinak
  dotaz brány, zaplaceno = `processPaymentWorkflow` + `markBalanceRequestPaid` +
  `made-to-order.balance-paid`, zrušeno = žádost `expired` s důvodem). Nahrání a smazání fotky
  a zápisy oblíbených: díl „feat-store“ níž.

### Účet zákazníka, štítky bez objednávky, poptávka → objednávka (díl „feat-store“)

Poslední routy, které Rust předával Meduse (storefront i admin pak běží bez Medusy):
- **Oblíbené** (`store/orders/me_writes.rs`): `POST /store/customers/me/wishlists` (seznam —
  už existující v jakémkoli kanálu = 404 „Customer already has a wishlist“), `POST …/items
  {variant_id}` (bez seznamu 404, jiný kanál seznamu = 500 jako obyčejné `Error` ve workflow,
  varianta už v seznamu / mimo kanál klíče = 400, neexistující varianta = 500 jako TypeError
  Medusy, špatné tělo = holé `{message: "Invalid request body"}`), `DELETE …/items/:id`
  (měkké smazání), `POST …/share` (JWT `{wishlist_id}`, `JWT_EXPIRES_IN`), `GET
  /store/wishlists/:token`. Varianta v odpovědi nese `product: {id}` (odkaz MikroORM) — i čtení
  `GET /store/customers/me/wishlists`. **Záměrná oprava**: Medusa sdílený token jen dekóduje
  (`jwt.decode`), Rust ověří podpis a platnost — cizí/vymyšlený token = 400 „Invalid token“.
- **Profilová fotka** (`me_writes.rs`): `POST /store/customers/me/photo {data}` — base64 jako
  `Buffer.from` v Node (obě abecedy, neplatné znaky přeskočí, `=` končí), nejvýš 1 MB, typ podle
  bajtů (JPEG / PNG / WEBP), soubor `profil.<přípona>` do veřejného úložiště, řádek
  `customer_photo`, starý soubor pryč až po uložení; tělo nad 2 MB = 413 `request entity too
  large` (`bodyParser`). `DELETE` — soubor, pak řádek natvrdo.
- **Štítky bez objednávky** (`admin/write/shipping_labels.rs`, `shipping_label_form.rs`):
  `POST /admin/shipping-labels` — formulář jako zod 4.2 (chyba typu / `.int()` / výčtu ověření
  ukončí a `superRefine` se nespustí, chyba rozsahu jen „ušpiní“; hlášky odduplikované a spojené
  mezerou), `cod_vs` = `9` + vteřiny, stejný `request_key` = uložený štítek (rozpracovaný = 409
  s hláškou error handleru Medusy), řádek `sending` PŘED voláním pošty, jedno volání nAPI
  (`carriers::podani_ze_stitku` — balíky každý se svou váhou a velikostí, `sestav_podani` má nově
  `kusy`), `done` / `failed` / `unknown` jako `submitShippingLabel`, e-mail `parcel-registered`
  po uložení. Produkce nAPI jen s `CP_ALLOW_PRODUCTION=1` (`integrations::ceska_posta::call`).
  `POST …/blank` — PDF kreslí storefront (`document: "label-blank"`, `storefront/src/lib/pdf/
  label-blank.ts` + `label-blank/` = kopie `blank-pdf.ts`, rozložení, obrázků a písma Liberation;
  bez času vzniku → bajty shodné). `GET …/points?q=` — seznam Balíkoven od pošty (12 h v paměti,
  při výpadku poslední stažený, `unavailable`), hledání a řazení jako `searchPoints`
  (`localeCompare(…, "cs")` = `jobs::watches::cs_compare`).
- **Cena po domluvě s výměnou dopravy** (`made_to_order/shipping.rs`): `send_agreed_price`
  s `shipping_option_id` nejdřív `applyShippingChoice` (neznámá volba = 404 a cena se neposílá,
  stejná volba = nic, bez dopravy = nová metoda za 0 Kč ve verzi objednávky, víc metod = 400,
  jinak název + volba + `data` SLOUČENÁ se starými a vždy `fragile` / `personal_pickup`).
- **Poptávka → objednávka** (`admin/write/inquiry_order.rs`, `POST /admin/commission-inquiries/
  :id/create-order`): formulář (první hláška zod; anglická → obecná česká), poptávka (404 /
  422 duplicitní), volba dopravy (odběr / ČP na adresu v Česku), plán (`planInquiryOrder`:
  jméno, adresa, poštovné z ceníku `domestic_price`, fotky jen z poptávky, záloha 1–50 %),
  objednávka jako `createOrderWorkflow` (host podle e-mailu / účet se stejným e-mailem, řádek
  bez varianty za 0 Kč `is_custom_price`, doprava za 0 Kč), snímková kolekce + odkaz, stav
  objednávky a zakázka hned, poptávka „Vyřízeno“ s odkazem, `order.placed` po odpovědi,
  poznámka pro dílnu nebo `sendAgreedPrice` (`money::send_agreed_price_mail` vrací, zda e-mail
  odešel). Odchylka: selhání založení zakázky Medusa řeší zrušením objednávky, Rust vrátí
  tutéž chybu bez zrušení (jen výpadek DB). Daně a slevy se nepočítají (region obchodu je bez
  daní, řádek nejde slevit) — obchod s daňovým regionem by potřeboval `updateOrderTaxLinesWorkflow`.

Ověření: `admin-write-check.mjs` (scénáře `admin-write-scenarios-featstore.mjs`, oblasti
`wishlist`, `photo`, `zakazky-doprava`, `poptavka`; `stitky` jen s `--carriers`). Stack
s úložištěm: `backend/.env` ve worktree (místní R2 :9900 — Medusa i Rust nahrávají do téhož).
- **Poptávka ze stránky Výroba** (`store/orders/inquiry.rs`, `POST /store/commission-inquiries`):
  honeypot `website` → tiché `{ok: true}`, schéma (první česká hláška, jinak obecná), fotky
  (typ podle bajtů, 6 MB / kus, 9 MB dohromady, soukromé úložiště `poptavka-<název>`),
  omezovač v paměti (e-mail a IP 3 / 10 min, obchod 8 / h a 20 / den → 429), zvonek + e-mail
  majitelce (`reply_to`, `images` — nová pole `MerchantNotification`), vyplněná pole k položce
  zvonku, potvrzení `commission-inquiry-received` (cs / en podle země). IP = poslední adresa
  `X-Forwarded-For`, jinak „unknown“ (Rust adresu spojení nezná).
- Bez přeposílání Meduse: nečitelné tělo nebo holá hodnota místo objektu = 400
  „Tělo požadavku není platný JSON objekt.“ (Medusa vrací hlášku parseru JSON); neznámá akce
  zakázky = 400 „Neplatná akce zakázky.“, neznámý stav poptávky = 400. Jediné, co v těchto
  routách zůstává Meduse: akce zakázky `cancel` (zrušení s vrácením peněz, jiný díl).
  a zápisy oblíbených dál Medusa.

### Poslední zápisy adminu bez Medusy (díl „feat-admin“)

Co Rust do 7. 12. posílal Meduse a teď umí sám (`admin-write-check`, scénáře
`tools/admin-write-scenarios-featadmin.mjs` + doplněné `-native-claims`, `-returns`, `-carriers`):
- **Sady** (`admin/write/bundles.rs`): `POST /admin/bundled-products` (kontrola definice
  `validateBundleDefinitionStep` s hláškami Medusy, výrobek sady přes `create_product` s výchozím
  kanálem obchodu a `metadata.is_bundle`, sada a položky s id bez předpony, odkazy `link_…`),
  `PATCH` (záznam sady jen zadaná pole, výrobek `update_product` + háček názvu, položky nahradit),
  `DELETE` (odkazy měkce, výrobek `delete_product`, položky a sada natvrdo), `GET /:id`.
  **Naměřené pasti:** `replaceBundleItemsStep` → `remoteLink.delete(previousLinks)` odkazy starých
  položek nezmění (zůstanou živé na smazanou položku) — Rust je nechává. Smazání výrobku
  (`DELETE /admin/products/:id`) měkce zruší odkazy sady podle `product_id` (sada↔výrobek,
  položka↔výrobek), odkaz položky na pevnou variantu ne (Medusa ho nekaskáduje).
- **Akce** (`admin/write/promotions.rs`): celé `createPromotions_` — cílení na položky a dopravu
  (`allocation`, `max_quantity`, `target_rules` → `application_method_target_rules`), „kup X
  dostaneš Y“ (`buy_rules` → `application_method_buy_rules`), nová kampaň v těle (+ rozpočet
  za útratu / za počet), `limit`; chyby modulu 400/404 s textem Medusy
  (`validateApplicationMethodAttributes`, kampaň nenalezena, měna rozpočtu nové kampaně).
  Pasti: `description` metody tabulka nemá (zahodí se); měnu rozpočtu Medusa hlídá jen u nové
  kampaně, u `campaign_id` s rozpočtem za útratu ne. Tvar mimo zod, obsazený kód / identifikátor
  kampaně → Medusa.
- **Kolekce merchant-catalog**: `POST`/`PATCH` s `product_ids` (výrobky dostanou / ztratí
  `collection_id`, po jednom od posledního — výpis kolekce čte výrobky bez `ORDER BY`) a
  `metadata` (sloučení, `null` vymaže); `DELETE` kolekce s výrobky — **výrobky Medusa nemění**
  (`collection_id` dál ukazuje na smazanou kolekci), Rust také ne.
- **První uložení cen dopravy** (`shipping_rates.rs` `ensure_setup`): „Křehké“ smazat
  (volba, pravidla, odkaz na sadu cen, ceny a sada měkce; typ volby zůstává), Balíkovna na
  adresu a dopis jako kopie šablony (typ, pravidla šablony, prázdná sada cen), přepnutí na
  vypočtenou cenu (data s `rates`, ceny sady natvrdo pryč), pak `writeRates`.
- **Stromy kategorií bez `parent_category_id=null`** (`catalog.rs` `tree_page`): naměřeno —
  stránka seznamu se stromem se čte **ve fyzickém pořadí řádků** (`limit`/`offset` nad ním)
  a `sortCategoriesByRank` ji seřadí jen tehdy, když je `rank` mezi poli (jinak srovnání NaN =
  beze změny). Táž kategorie je na stránce promítnutá podle `fields` a ve stromu nadřízené celá.
- **Kurzy**: zrušení termínu se zaplacenou kartou — vrácení přes ComGate po jedné
  (`course_money::refund_reservation` z `rs/carriers`), e-maily podle výsledku,
  `paid_online` / `refunds` v odpovědi.
- **Reklamace a zrušení**: objednávka s víc zakázkami (`production::aggregate_blocks`,
  `load_claim`: detail i strop vrácení ze součtu, záloha bez `production_order_id` podle řádku
  žádosti, jinak 400), balíček po komponentách (`claims/bundle.rs`: `splitUnitShare`, zdroje
  z modulu sad s cenami variant v regionu objednávky, komponenty v detailu i v košíku vrácení).
- **Nativní reklamace/výměny a vratky**: potvrzení s dopravou vratky u poskytovatele projektu
  (500 + osiřelá `fulfillment_address` jako u vratky), nové položky s vlastní `unit_price`,
  `custom_amount: null` u dopravy vratky (cena pevné volby znovu, `is_custom_amount: false`).
- **Chyby bez Medusy**: obsazený kód akce („Promotion with code: …, already exists.“, i při úpravě),
  obsazený identifikátor kampaně v těle, úprava neexistující akce („Promotion id not found: …“),
  úprava / smazání neexistující sady („Bundle id not found: …“); `refund::needs_medusa` zrušen.
  Tvar těla mimo zod (akce, sady, kolekce, vratky, žádosti, ceny dopravy) → 400 `invalid_data` s krátkou
  hláškou (rozhodnutí uživatele: ne text zodu); dotaz `fields` u vratek se nečte (výchozí odpověď).
  Co dál jde Meduse (jazyk žádostí,
  vypnutý zápis, zrušení objednávky mimo `cancel_supported`, chyby kategorií / adresy kolekcí): `docs/admin-pokryti.md` část 8.
  Nativní reklamace/výměny (`swaps.rs`) od 7. 12. vlastní `rs/fwd-swaps`.

### Zakázky, kurzy a poukazy bez přeposílání (díl „fwd-mto“, 7. 12.)

Soubory `admin/write/{courses,made_to_order,gift_vouchers,vouchers}.rs`,
`store/orders/{made_to_order,course_*}.rs` už Meduse nic neposílají (55 → 0 přeposlání):
- **Kurzy**: „zaplaceno na místě“ s `notify` → potvrzení `course-reservation-confirmed`
  (`variant: paid`, klíč `course-paid-onsite:<id>`, pozvánka PDF, faktura když je); `note`
  jiného typu než text = 500 jako TS (`body.note?.trim` TypeError).
- **Zakázky v adminu**: akce `cancel` (`cancelProductionStage` se `seller`, `assertNoMoneyLeft`
  napřed; objednávka s jinou zakázkou / zbožím zůstává a zmizí jen otevřená kolekce doplatku
  té zakázky, jinak fáze Zrušeno → `cancelOrderWorkflow` + `order.canceled` → zbylé zachycené
  peníze do `metadata.refund_due` `mto_cancelled`); neexistující poznámka 404 modulu; neznámá
  akce 400. Výměnu dopravy u ceny po domluvě dělá `made_to_order/shipping.rs` (feat-store).
- **Zrušení zakázky zákazníkem** i u objednávky v cizím jazyce: e-mail `commission-cancelled`
  v jazyce objednávky (částky, časy, název výrobku `localizedCommissionTitle`, způsob vrácení
  `refundMethodLabelIn` — `claims::admin::refund_method_label_in`); neznámá relace = nepřihlášený.
- **Nové routy** (`store/orders/pay_links.rs`, `course_book::pay_from_email`):
  `GET /kurzy/rezervace/:id/zaplatit` a `GET /made-to-order/:id/pay-balance` (odkazy z e-mailů,
  bez publishable klíče; přesměrování 303/302 na ComGate nebo do obchodu s důvodem),
  `GET /store/made-to-order/:id/pay-balance`, `POST /store/gift-vouchers/:id/pay`,
  `GET /store/made-to-order/payment-session/:id`. Odkaz na doplatek = `money::ensure_balance_payment_link`
  (`ensureBalancePaymentLink`: jen záloha s `castka=zaloha`, živý odkaz znovu, klíč podle částky).
- Neplatná těla → 400 `invalid_data` s krátkou českou hláškou (ne text zod).
- `GET /admin/made-to-order/orders` (seznam) nikdo nevolá → nepřepsáno.

Ověřeno jen přímými voláními na debug Rust s `ENGINE_NO_MEDUSA=1` (0× `[no-medusa]`); srovnání
s Medusou proběhne po sloučení.
### Zápisy objednávek bez Medusy (díl „fwd-orders“, 7. 12.)

Zápisová strana objednávek v adminu už nic nepřeposílá (`admin/write/{fulfil,merchant_orders,
payments,batch_stage,label,order_misc}.rs`, `order_engine/fulfillment.rs`); jediná výjimka je
režim bez `ENGINE_WRITE` (Rust nad sdílenou DB vedle Medusy nezapisuje).
- Nativní expedice / odeslání / doručení / zrušení expedice a objednávky: větve, které dřív šly
  Meduse, vrací chyby workflow Medusy (`Order id not found: …`, `Fulfillment id not found`,
  `Fulfillment with id … not found in the order`, `Shipment has already been created`,
  `Cannot deliver an already canceled fulfillment`, profil / sklad / rezervace / úroveň skladu,
  `Cannot cancel a completed order…`, `All fulfillments must be canceled…`). Na expedici
  a odeslání je brána A2 (`requireShipGate`: 404 „Objednávka nebyla nalezena.“ / 400 důvod) —
  dřív v Rustu chyběla. Zrušení s nezachycenou platbou u brány = `cancelPayment` poskytovatele
  (ComGate). Ruční poskytovatel `manual_` = `{}`; jiný neregistrovaný = 500.
  Záměrná odchylka: objednávka bez dopravy a bez `shipping_option_id` → 400 (Medusa by vzala
  první libovolnou možnost dopravy).
- Neplatné tělo / dotaz (`?foo=`) → 400 `invalid_data` s krátkou vlastní hláškou; pole odpovědi,
  která čtecí strana objednávky neumí (stavy plateb), dají výchozí detail.
- `POST /admin/orders/:id` (`updateOrderWorkflow`; poznámka pro dílnu z widgetu, `tools/navod`):
  e-mail, adresy (nový řádek `order_address`, `{...stará, ...změna}`), jazyk, metadata
  (sloučení, `""` maže), změny `update_order` (potvrzené, verze beze změny), host k e-mailu
  (`findOrCreateCustomerStep`). Překlady při změně jazyka: modul v 2.18 není → jen záznam.
- `PATCH /admin/merchant-orders/:id`: nepovolený přechod 400 s hláškou workflow, neexistující
  objednávka dostane stav, `shipped` s bránou A2 a odesláním zabalené zásilky u všech dopravců,
  `handover_confirmed` / `pickup_collected` celé, `shipping` u osobního odběru = e-mail
  `order-ready-pickup` (provozovna z Právních údajů, doplatek `pickupOutstanding`, číslo účtu,
  vytištěný poukaz). `mark-shipped` a `batch-stage` s výsledky po objednávkách (chyba workflow
  = „Označení se nepodařilo.“ / „Neznámá chyba.“ jako Medusa).
- Platby: `refund` 404 `Payment id not found` / `RefundReason id not found`.
- Nové routy: `POST /admin/merchant-orders/:id/review-request` (prosba o recenzi teď, sdílené
  s jobem `request-reviews` přes `jobs::reviews::send_review_request`), `GET|POST
  /admin/idoklad/webhooks` (stav, `subscribe`, `test` = podepsané doručení na
  `BACKEND_PUBLIC_URL/hooks/idoklad`), `GET /admin/payments/payment-providers`.
- Nativní routy Medusy, které nikdo nevolá (procházka adminu, storefront, Studio, nástroje):
  úpravy objednávky v adminu (`/admin/order-edits/**`, `order-changes/:id`), `mark-as-paid`,
  `credit-lines`, `transfer`, `archive`, `complete`, `export`, `payment-collections`,
  `/admin/fulfillments/**`, `GET /admin/payments(/:id)` — nepřepsané (nativní karty jsou jen
  v režimu expert). `/hooks/idoklad` Rust nemá (cíl akce `test`).
### Objednávky bez Medusy — čtení (díl „fwd-orders2“, 7. 12.)

Žádné přeposílání Meduse v `admin/orders.rs`, `admin/line_items.rs`, `admin/wb_orders.rs`,
`admin/merchant_orders.rs` a `store/orders/{mod,custom,documents,edit,writes,model}.rs`
(30 → 0). Nové routy (`admin/order_reads.rs`): `GET /admin/search` (Ctrl+K: číslo
objednávky, `q` modulu objednávek, poukaz podle kódu, zásilka ČP, rezervace kurzu, výrobek),
`GET /admin/inventory-alerts`, `GET /admin/workbench/orders/:orderId` (rozbalený řádek
Objednávek+), `GET /admin/merchant-orders/:orderId/self-service`,
`GET /admin/orders/:id/workshop-sheet` (PDF z `checkout::workshop`).

- `fields` objednávky: součtové pole bez spouštěče (`discount_subtotal`, `item_discount_total`,
  `shipping_discount_total`) se vynechá jako v Meduse (`shouldIncludeTotals`);
  `pending_difference` / `refundable_amount` jen spustí součty; `items.quantity` v detailu bez
  `*items` se vynechá (položky zůstanou). Vztah, který Rust na objednávce nezná (`*returns`…),
  `$and`/`$or`, neznámé operátory, řazení přes vztah, filtr `total` → **400 `invalid_data`**
  (admin ani obchod je neposílají). Seznam v obchodě řadí podle libovolného sloupce objednávky.
- Expert (`?expert=1`) Objednávek+ (`raw` = řádek `query.graph`), Zákazníků+ (`records`)
  a Slev+ (`raw` akce).
- Úprava objednávky zákazníkem: zbytek spadlého náhledu se uklidí a úprava pokračuje
  (`cancelBeginOrderEditWorkflow`); když by přepočet slevy sebral slevu nezměněnému řádku,
  plán se zopakuje bez přepočtu (`carryPromotions: false`) — Medusa navíc nechá v DB smazanou
  první změnu, Rust ji nezakládá. Zápisy úprav a `reconcile-balance` hlídá `require_writes`
  v routeru; dokumenty bez `ENGINE_WRITE` potvrzení vyrobí, ale adresu neuloží.
- Relace, kterou Rust nezná (dřív vydaná Medusou), = nepřihlášený zákazník (`optional_customer`).
- `merchant-orders`: `limit`/`offset` jako `asPositiveInt` (`limit=0` → prázdná stránka),
  neexistující objednávka 404 `Order id not found`; náhled změny objednávky bez objednávky
  404 `Order with id: … was not found`, neznámá akce rozpracované změny 501.
- Nepřeneseno (nikdo nevolá): převody objednávek obchodu (`/store/orders/:id/transfer/*`,
  formulář ve storefrontu vypnutý), `GET /admin/orders/:id/shipping-options`.
### Katalog bez Medusy (díl „fwd-products“, 7. 12.)

Výrobky, varianty, možnosti, ceníky a kategorie už nic nepřeposílají (`src/admin/write/products.rs`,
`variants.rs`, `pricelists.rs`, `taxonomy.rs`, `inventory_items.rs`, čtení `catalog.rs`, `pricing.rs`).
Jádro `write/prodmod.rs` = přepis `ProductModuleService` / `ProductRepository` / `normalizePrices`
a `updatePriceSets_` (2.18): možnosti výrobku (`addProductOptionToProduct_` s kontrolou výlučnosti,
odebrání s kontrolou variant, povolené hodnoty, nové hodnoty), varianty (`createVariants_` +
sklad/`inventory_items` + sada cen, `updateVariants_`, mazání s kontrolou rezervací), ceny s pravidly
(`price_rule`, `rules_count`) a množstvím, slučování podle `hashPrice`.

- `POST /admin/products` — i existující možnosti `{id, value_ids}`, `ranks`, ceny s pravidly,
  `inventory_items`, `variant_rank` výchozí 0; `POST /admin/products/:id` — i `option_ids`,
  `variants` (`deepUpdate`: chybějící varianty natvrdo pryč, nové bez skladu, `upsertVariantPrices`),
  `metadata: {}` přiřadí; `variants/batch` — `create` / `update` / `delete`; `options/batch` —
  `add` / `remove` / `update`; `DELETE` výrobku i se sadou (jako `rs/feat-admin`).
- Kategorie: `POST /admin/product-categories` (nová), `POST /:id` i s `rank` a `parent_category_id`
  (přeskládání sourozenců, `mpath` potomků), `DELETE /:id` (nová; s dětmi `not_allowed`, subscriber
  `zarazeni-po-smazani-kategorie` = `jobs::catalog::srovnani_zarazeni`). **Záměrná oprava**: Medusa při
  přesunu kategorie do kořene zapíše `mpath = ""` (strom se rozbije), Rust dá `mpath` = vlastní id.
- `POST /admin/inventory-items/:id` (nová; hranice upozornění v Produkty+ Sklad).
- Sleva u výrobku: samotné `enabled`, výprodej (`not_allowed`), chyby z `PostProductSaleSchema`.
- Chyby: neplatné tělo = 400 `invalid_data` s krátkou českou hláškou (ne text zodu); chyby modulu
  texty Medusy; chyby Postgresu (`23505`, `23503`, `23502`) jako `dbErrorMapper`
  (`wdb::medusa_db_error`: „Product with handle: x, already exists.“, „You tried to set
  relationship …“). Čtení s tvarem dotazu, který Rust neumí (`$and`/`$or`, `variants[…]`,
  `option_id`, řazení přes vztah) = 400 místo Medusy.
- Zbývá: seznam kategorií se stromem bez `parent_category_id=null` (`rs/feat-admin`), `POST/DELETE
  /admin/collections` (mimo zadání), import/export výrobků, `product-options`, `product-tags`,
  `product-types`, `price-preferences` zápisy, `price-lists/:id/prices/batch` a `/products`,
  obrázky variant, `variants/:id/inventory-items` — nikdo je nevolá (admin projektu, procházka
  adminu, nástroje), Rust na ně odpoví fallbackem.

### Zbytky přeposílání po feat-admin (díl „leftovers“, 7. 12.)

Přeloženo z TS, ověřeno jen přímými voláními (srovnání s Medusou na main):
- **Žádosti reklamací v cizím jazyce** (`claims/copy.rs` = `lib/claims/email-copy.ts`, jen `en` —
  e-maily jdou česky nebo anglicky): `loadClaimEmailContext` (jazyk + překlady názvů řádků),
  předměty, způsob vyřízení, lhůty, způsob vrácení peněz, řádky košíku vrácení, dobropis, datum
  `formatEmailDate` (en-GB), protokol v jazyce objednávky (výsledek, řádky refundací, „No. “).
  Platí pro `decide`, `received`, `resolve`, `refund` (`order-refunded` vč. `paidFor`) a
  `sendResolvedEmail` všech volajících.
- **Zrušení objednávky ze žádosti** bez `cancel_supported`: zakázky se uzavřou (chyba → věta
  do zprávy), nativní zrušení s chybami `cancelValidateOrder` (dokončená, nezrušená expedice →
  zpráva „nepodařilo se zrušit nativně (…)“), nezachycená platba ComGate přes `cancelPayment`.
- **`cancel-production` se slevovým kódem**: `Ok(None)` nikdy nevznikal — úprava bez
  `carry_over_promotions` slevy jen přenáší; `cancel_for_claim` vrací rovnou výsledek.
- **Vratky**: počítaná cena dopravy vratky (`fetchShippingOptionForOrderWorkflow` → `calculatePrice`
  ČP nad řádky objednávky; jiný poskytovatel / pevná volba bez ceny = 500), `custom_amount: null`
  bez ceny v ceníku sady = 500 bez zápisu, potvrzení s dopravou vratky u každého poskytovatele
  (registrovaní jsou jen ti projektu; metoda bez volby → potvrzení bez expedice), zrušení vratky s
  nezrušenou expedicí = 400 „All fulfillments must be canceled before canceling a return“.
- **Kolekce merchant-catalog**: PATCH neexistující = 404 `ProductCollection id not found: …`,
  obsazená adresa = 400 `Product collection with handle: …, already exists.` (nic se nezapíše),
  chyby kategorií (`One or more selected product categories do not exist.`, `Category … is already
  assigned to another collection.`, zdvojená = `Collection category assignment with category_id: …,
  already exists.`) s kompenzací: úprava — profil zpět, název/adresa/`metadata` zpět (`metadata`
  sloučením, nové klíče zůstanou), **výrobky zůstanou přeřazené**, u zdvojené kategorie stará
  přiřazení smazaná; založení — kolekce i profil pryč, výrobky z `product_ids` bez kolekce.
  Kompenzace odvozená z kódu workflow (nezměřeno).
- Mimo díl (`rs/fwd-swaps`): `confirm_with_return_shipping` `Ok(false)` teď znamená „metoda bez
  volby“ (ne „cizí poskytovatel“) a `returns::cancel` vrací `()` (expedice = 400).
### Admin bez Medusy — nastavení, sklad, kolekce, dotazy (díl „fwd-catalog“, 7. 12.)

Soubory dílu už nic nepřeposílají (`write/merchant_catalog.rs`, `vyprodeje.rs`, `intl.rs`, `stock.rs`,
`stock_batch.rs`, `inventory.rs`, `reviews.rs`, `workbench.rs`, `customers.rs`, `settings.rs`, `uploads.rs`,
`loyalty.rs`, `email_texty.rs`, `texty.rs`, `dokumenty.rs`; čtení `mod.rs`, `query.rs`, `special.rs`,
`pricing.rs`, `wb.rs`, `operations.rs`, `ops.rs`, `ops7.rs`, `workbench.rs`). Neplatné tělo = 400
`invalid_data` (krátká hláška, u vlastních rout projektu hláška TS), chyby modulů texty Medusy (naměřené).

- Nové routy: `GET`/`POST /admin/shipping-options/:id` (`write/shipping_options.rs`; úprava cen ze stránky
  Doprava a platba — `updatePriceSets`: cena s `id` přepsat, bez `id` založit, ostatní natvrdo pryč,
  `region_id` = měna regionu + pravidlo; jiná pole než `prices`/`name` = 400), `GET /admin/storefront-bridge`
  (podepsaný odkaz, `signAdminBridgeToken`), `GET /admin/workbench/stahnout` (fotka z úložiště jako příloha),
  `POST /admin/workbench/zkusebni-emaily`, `POST /admin/workbench/vyprodej-preview` (`jobs::vyprodej::preview`),
  `POST /admin/merchant-catalog/seasonal-selections/:id/discount` (ceník akce: založit / přejmenovat) —
  `src/admin/misc.rs`.
- Dotazy adminu (`query.rs`): `$and`/`$or`, `$in`/`$nin`/`$re` u data a čísla (neznámý operátor zmizí jako
  v `createOperatorMap`), operátor u textového filtru = 400 (`Expected type: 'string, array' … '[object
  Object]'`), `a.b=` = `a[b]=` (qs `allowDots`), pole booleanů = 400, pole dat/čísel, `customers[$in]`,
  řazení přes vztah (`order_sql_ent`), záporný `limit`/`offset` a neznámý sloupec v `order` = 500 jako
  Medusa; `status` u reklamací/výměn a `is_return`/`admin_only` u možností dopravy = 500 (Medusa 2.18 na
  nich padá, `query::broken`), `stock_location_id` u možností dopravy = zóny sad místa. `Unsupported`
  zbývá jen pro filtry `proxied` (výrobky, objednávky).
- Kolekce merchant-catalog: `product_ids` (opačné pořadí zápisu z `rs/feat-admin`), `metadata`
  (`mergeMetadata`), chyby kategorií, obsazený `handle`, neexistující kolekce (`ProductCollection id not
  found: …`); smazání kolekce s výrobky (výrobkům zůstane `collection_id`, naměřeno). Sezónní výběry:
  `handle` obsazený / nenalezeno texty Medusy, detail ignoruje dotaz (routa nemá validátor).
- Sklad: jediné skladové místo jinak chyba TS (`resolveRestockLocation`), úroveň chybí = 404 „Item … is
  not stocked at location …“. Příznaky Produkty+: `price_on_request: true` zapne/založí profil zakázky
  (+ `metadata.made_to_order`). Zákazník: kolize e-mailu („Customer with email: …, has_account: …“),
  smazání neexistujícího = 200, účet bez identity = 404 „Auth identity not found“. Recenze: neexistující =
  „Review with id "…" not found“. Nastavení: `shop_texts`/`shop_texts_off` i přes `merchant-settings`,
  razítka = 400. Nahrávání: bez souborů 400, jiné pole 500. Přehled `operations/provoz?kontroly=1`
  (`spust_kontroly`), Produkty+ a Sklad `expert=1` (`raw`).
- Zbývá (ne můj díl): `write/batch_stage.rs` (hromadná fáze; odeslání u osobního odběru je v
  `merchant_orders.rs`, `rs/fwd-orders`), `native.rs` sady (`rs/feat-admin`). Jádrové routy Medusy, které
  nikdo nevolá (regiony, daně, uživatelé, pozvánky, API klíče, místa skladu, profily dopravy…), se podle
  pokynu nepřepisovaly — odpoví fallback.
