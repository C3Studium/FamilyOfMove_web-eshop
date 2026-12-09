# AGENTS.md

Šablona e-shopu C3 Studio. Nejdřív `README.md` a `docs/SETUP.md`.

## Pravidla

- Tajné hodnoty nikdy do gitu; v `.env.template` jen názvy.
- Zkoušet v sandboxu (`backend/sandbox`) nebo proti lokální databázi a R2 (`local/`, docs/LOKALNE.md), ne proti ostré databázi. Podání u České pošty je nevratné: jen b2b-test.
- `pnpm seed` je jeden seed pro lokál, první nasazení i sandbox (`seedShop(…, { sandbox: true })`); sandbox testy spoléhají na názvy „Sandbox — …“.
- `.next` přepisuje běžící `next dev`; zkušební build do vlastní složky:
  `NEXT_DIST_DIR=.next-check pnpm run build`, potom složku smazat a vrátit `tsconfig.json`.
- Před commitem `pnpm typecheck && pnpm test:unit` (backend) a `npx tsc --noEmit` (storefront).
- Peníze, sklad a stav objednávky drží Medusa; texty a fotky webu Studio; jedna věc nikdy v obou.
- Znění právního dokumentu, podle kterého někdo nakoupil, se nemění — nové datum = nový soubor.
- Vlastní moduly mají migrace; názvy hlídá test `migration-names`.

## Časté pasti

- `query.graph`: množství je na `items.detail`, ne na `items.quantity`; částky bývají BigNumber objekt.
- Medusa metadata slučuje — klíč nesmaže vynecháním, jen prázdnou hodnotou.
- Poskytovatele platby resolvovat přes platební modul, ne z kontejneru aplikace (`lib/payment-provider-status.ts`).
- Proměnné na Railway platí až po dalším nasazení.
- `medusa exec` neumí argumenty s pomlčkami.
- Git Bash přepisuje argumenty začínající `/` — `MSYS_NO_PATHCONV=1`.

## Testování v prohlížeči (valecms browser)

Most k prohlížeči přes Chrome DevTools Protocol. Spouští se ze `storefront/`:

```sh
npx valecms browser --url=http://localhost:8000/cz --no-open
npx valecms browser --headless --no-open      # bez okna
npx valecms browser status
npx valecms browser guide
npx valecms browser stop
```

Když okno používá člověk, příkazy neposílat.

## Testování na iPhonu (valecms devices)

Most do Safari přes USB (zapnutý Web Inspector). Produkční build vystavit do sítě a otevřít:

```sh
NEXT_DIST_DIR=.next-ios NEXT_PUBLIC_BASE_URL=http://IP:4700 node scripts/run-next-with-storefront-env.js build
NEXT_DIST_DIR=.next-ios NEXT_PUBLIC_BASE_URL=http://IP:4700 node scripts/run-next-with-storefront-env.js start -H 0.0.0.0 -p 4700
npx valecms devices --no-open --yes
npx valecms devices open http://IP:4700/cz
```

Cookies košíku mají `secure` — přes `http://` košík nejde, košík a pokladnu zkoušet na https.
Výšku a scroll nikdy nepočítat z `innerHeight` ani `dvh`: lišta Safari je mění při každém posunu.
