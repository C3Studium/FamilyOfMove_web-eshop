# Historie, záloha a ruční objednávka pro Studio (10. 12. 2026)

Plán „Studio sides and history“ (rozhodnutí D4–D6 Matěje 10. 12.). Studio volá stejné adresy
jako zbytek adminu (token Studia, `STUDIO_SHARED_SECRET` / `ACTIVITIES_SHARED_SECRET`).

## Společný tvar řádku historie

`{ items: [...], count, limit, offset }`, řádek:
`{ id, at, actor: { id, name }, action, label, entity, entity_id, title, before, after, restorable }`.
Nejnovější první. Filtry: `from`/`to` (RRRR-MM-DD = pražský den, `to` včetně; nebo ISO),
`entity` (čárkami), `actor` (přesné id), `q` (název, akce, id, kdo), `limit` (50, max 500), `offset`.
Špatné datum = 400 „Neplatné datum „…“ (čekám RRRR-MM-DD).“

## Obchod

- `GET /admin/audit` — tabulka `shop_audit` (migrace 0010). Zapisuje ji vrstva `admin::audit::zapis`
  nad každým úspěšným POST/DELETE adminu. Stav před a po čte stejnými GET routami adminu
  (s přihlášením volajícího), jen pole, která jdou vrátit:
  - `product` (POST `/admin/products/{id}`, příznaky `workbench/products/{id}/flags`): název, podtitul,
    popis, handle, stav, slevitelnost, náhled, kolekce, metadata, kategorie;
  - `variant` / `price` (POST `…/variants/{id}`, `…/variants/batch`): název, SKU, sklad ano/ne,
    prodej bez skladu, základní ceny; změna jen cen = `price`;
  - `category`, `text` (`/admin/texty`: uložené texty + vypnuté věty), `discount`
    (slevový kód `promotions/{id}`: kód, stav, automatická; sleva u výrobku `workbench/products/{id}/sale`).
  Ostatní zápisy jsou jen záznam s tělem požadavku v `after` (hesla a tokeny „•••“): `order`,
  `payment`, `stock`, `customer`, `voucher`, `settings`, vytvoření a smazání čehokoli.
- `POST /admin/audit/{id}/restore` — jen `restorable` řádky. Když se věc od zápisu změnila
  (stav ≠ `after`), 409 „Mezitím se to změnilo — otevřete a upravte ručně.“ a nic se nezapíše.
  Jinak zapíše `before` běžnou routou (kontroly, obnova obchodu) s hlavičkou `x-audit-restore`;
  vznikne řádek `action: "restore"`, `restored_from`, který jde vrátit taky. Metadata a texty se
  slučují, proto co přibylo, se maže prázdnou hodnotou. Objednávky, platby, sklad → 422.
- `GET /admin/export` — jen majitel (Studio role `owner`, nebo přímé přihlášení do adminu; Studio
  `admin` = 403 „Zálohu smí stáhnout jen majitel.“). `{ exported_at, catalog: { products, variants
  (ceny, sklad), categories, discounts: { promotions, price_lists } }, orders: [ zákazník, adresy,
  položky, doprava, součty, platby ], counts, note }`, soubor `obchod-zaloha-RRRR-MM-DD.json`.
  Řádek historie `export` „Záloha obchodu“.
- `POST /admin/orders/manual` — viz níž.

### Ruční objednávka

```json
{ "customer": { "email": "…", "name": "Jana Nováková", "phone": "…?", "address": { "address_1", "city", "postal_code", "company?", "country_code?" } },
  "items": [{ "variant_id": "…", "quantity": 2, "unit_price": 390 }],
  "shipping": { "method_id": "so_…?", "price": 0 },
  "payment": { "method": "cash|transfer|card_terminal", "state": "paid|pending" },
  "note": "…?", "notify": false }
```

Jde cestou webu: košík s klíčem webu, položky, adresa, doprava, platba systémovým poskytovatelem
(založená přímo — web ji nad 0 Kč nepustí), dokončení. Výsledek je běžná objednávka: číslo,
rezervace skladu, balné, fáze, upozornění majitelce. `unit_price` = vlastní cena řádku, cena
dopravy se drží přes `cart_shipping_method.metadata.manual_amount` (píše jen server). Bez
`method_id` = osobní odběr; doprava na adresu chce adresu; Balíkovna ručně nejde.
`state: "paid"` = zachycení platby (`/admin/payments/{id}/capture`) → faktura stávající cestou.
`notify: false` = bez potvrzení zákazníkovi (`metadata.manual_order.notify`, `checkout::effects`).
Odpověď `{ order: { id, display_id, number, total, currency_code }, payment: { method, state,
label, vs (převod = číslo objednávky), account, capture_error }, shipping, notified }`.
Chyby 422 `{ type: "invalid", field, message }` česky, chyby obchodu `{ type: "store", step, message }`.
Řádek historie `manual_order` „Objednávka #N“.

## Aktivity

- `GET /admin/activities/audit` — z `act_audit`, čitelné názvy („Začátečníci · 17. 12.“,
  „PK-2026-0009 · Ema Testová“), `before: null`, `after` = zapsaná změna, zdraví „•••“,
  čtení zdravotních údajů vynechané, `restorable: false`. Jen správci (trenér 403).
- `GET /admin/activities/export` — jen majitel; bez zdraví, souhlasů, kontaktů dalších osob
  a čísel pojištěnců; dítě = jméno, narození, rodič. Viz `src/activities/history.rs`.
