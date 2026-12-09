# Lokální databáze a R2

Vlastní Postgres a vlastní „Cloudflare R2" přímo v počítači — bez Dockeru, bez účtů
a bez internetu. Backend i Studio přes ně jedou **stejnou cestou jako v produkci**:
Medusa ukládá fotky přes R2 proměnné, Studio přes S3 a Postgres. Jen adresy míří
na `127.0.0.1`.

| | Sandbox (`backend/sandbox`) | Lokální databáze a R2 (`local/`) |
| --- | --- | --- |
| K čemu | testy, zkušební objednávky | běžný vývoj |
| Data | zahazují se (`reset`) | zůstávají mezi spuštěními |
| Fotky | disk backendu | lokální R2 (jako produkce) |
| Studio | — | vlastní databáze `studio` + bucket `cms-media` |
| Nastavení | vlastní, mimo `.env` | `backend/.env`, `storefront/.env.local` |

Obojí jde pustit zároveň — každé má své porty.

## Co běží

```
node local/stack.mjs start
```

| Služba | Adresa | Přístup |
| --- | --- | --- |
| Postgres 17 | `127.0.0.1:55432` | `eshop` / `eshop-local` |
| — databáze Medusy | `postgres://eshop:eshop-local@127.0.0.1:55432/eshop` | |
| — databáze Studia | `postgres://eshop:eshop-local@127.0.0.1:55432/studio` | |
| R2 (S3 API) | `http://127.0.0.1:9900` | klíč `local-r2`, tajemství `local-r2-secret` |
| — bucket fotek obchodu | `http://127.0.0.1:9900/eshop-media/<soubor>` | čtení bez přihlášení |
| — bucket Studia | `http://127.0.0.1:9900/cms-media/<soubor>` | čtení bez přihlášení |
| — soukromé doklady | `eshop-private` | jen s podpisem, jako R2 bez veřejné domény ([BEZPECNOST.md](BEZPECNOST.md)) |

Nic z toho není tajné: poslouchá jen na `127.0.0.1` a platí jen v tomhle počítači.
Data leží v `local/.data/` (v `.gitignore`).

Postgres jsou opravdové binárky Postgresu 17 z npm (`embedded-postgres`), stažené
pro váš systém při `npm install` — Windows x64, macOS (Intel i Apple), Linux x64 a arm64.
Vyzkoušené je to na Windows 11; na macOS a Linuxu jde o tytéž balíčky pro jiný systém.

## Poprvé (asi 10 minut)

Předpoklad: kroky 0–2 ze [SETUP.md](SETUP.md) (Node, pnpm, `pnpm install` v backendu
a storefrontu).

### 1. Instalace a spuštění

```sh
cd local && npm install && cd ..      # jednou — stáhne Postgres pro tenhle systém
node local/stack.mjs start            # nechat běžet ve vlastním okně
```

Poprvé založí databázový cluster, databáze `eshop` a `studio` a oba buckety.
Ukončení: **Ctrl+C** v tom okně, nebo `node local/stack.mjs stop` odjinud.

### 2. Nastavení `.env`

V druhém okně:

```sh
node local/stack.mjs env --write
```

Zapíše do `backend/.env` a `storefront/.env.local` (chybějící soubor založí ze šablony):

- adresy lokální databáze a R2 (`DATABASE_URL`, `R2_*`, `CMS_S3_*`, `NEXT_PUBLIC_MEDIA_HOST`, `CMS_MEDIA_HOST`)
- do **prázdných** polí výchozí hodnoty pro vývoj: tajemství (`JWT_SECRET`, …),
  adresy `localhost`, společná tajemství stejná v obou souborech, přihlášení do Studia
  (vypíše ho — e-mail `studio@localhost.test` a vygenerované heslo)

Vyplněné hodnoty nechá být a řekne, které to byly. Přepsat je i tak: `--force`.
Bez `--write` jen vypíše, co by zapsal.

### 3. Backend

```sh
cd backend
npx medusa db:migrate                                # tabulky Medusy
pnpm seed                                            # regiony CZ+SK, doprava, ukázkové výrobky
npx medusa user -e admin@localhost.test -p local-admin-123
pnpm dev                                             # http://localhost:9000/app
```

`pnpm seed` jde pustit znovu, nic nezdvojí. Bez ukázkových výrobků: `pnpm seed bez-ukazek` (bez pomlček — `medusa exec` je nepředá).

### 4. Studio

```sh
node local/stack.mjs studio-db          # tabulky Studia do databáze studio (opakovatelné)

cd storefront
node --import ./scripts/lib/ts-register.mjs scripts/seed-texts.mjs --write
node --import ./scripts/lib/ts-register.mjs scripts/seed-buttons.mjs --write
node --import ./scripts/lib/ts-register.mjs scripts/seed-faq.mjs --write
node --import ./scripts/lib/ts-register.mjs scripts/seed-legal.mjs --write
```

Seedy samy poznají, že databáze je lokální (`Cíl: Postgres (…, lokální)`), a nechtějí
`--i-know-this-is-production`.

### 5. Obchod

```sh
cd storefront
pnpm dev                                # http://localhost:8000/cz, Studio na /studio
```

Backend musí běžet dřív — obchod si od něj při startu vyzvedne publishable key.

## Každý den

```sh
node local/stack.mjs start              # okno 1
cd backend && pnpm dev                  # okno 2
cd storefront && pnpm dev               # okno 3
```

## Příkazy

| Příkaz | Co udělá |
| --- | --- |
| `node local/stack.mjs start` | spustí Postgres i R2 v popředí |
| `node local/stack.mjs stop` | zastaví běžící instanci z jiného okna |
| `node local/stack.mjs status` | běží? kolik tabulek a souborů |
| `node local/stack.mjs env` | vypíše řádky do `.env` (`--write` zapíše, `--force` přepíše) |
| `node local/stack.mjs studio-db` | tabulky Studia (po aktualizaci ValeCMS znovu) |
| `node local/stack.mjs reset --yes` | smaže všechna lokální data (jen když neběží) |
| `cd local && npm test` | lokální R2 proti skutečným klientům obchodu (`minio`, ValeCMS) |

## Prohlížení dat

- **Databáze:** libovolný klient (TablePlus, DBeaver, `psql`) na
  `postgres://eshop:eshop-local@127.0.0.1:55432/eshop` (nebo `/studio`).
- **Soubory:** adresu ukáže administrace u fotky; otevřít v prohlížeči.
  Na disku jsou v `local/.data/r2/<bucket>/o/` pojmenované otiskem klíče — ručně se
  v nich nehrabejte, mažte přes administraci nebo `reset`.

## Co lokální R2 umí a co ne

Umí to, co obchod opravdu používá: nahrát, stáhnout, údaje o souboru, smazat, výpis
s předponou, podepsané odkazy. Zápis, mazání a výpis **kontrolují podpis** (AWS
Signature V4) — špatný klíč selže stejně jako na skutečném R2. Čtení je veřejné jako
u veřejného bucketu s vlastní doménou.

Neumí vícedílné nahrání (soubory nad 64 MB), kopírování objektů, verze ani
životní cyklus. Na to odpoví `501 NotImplemented`. Je to vývojový nástroj, ne úložiště
pro ostrá data.

## Jiné porty

```sh
LOCAL_PG_PORT=55433 LOCAL_R2_PORT=9901 node local/stack.mjs start
LOCAL_PG_PORT=55433 LOCAL_R2_PORT=9901 node local/stack.mjs env --write --force
```

Stejné proměnné u obou příkazů — `env` zapisuje porty, se kterými běží.

## Zpátky na skutečné služby

Přepsat v `.env` hodnoty z `env --write` skutečnými (R2 z Cloudflaru, `DATABASE_URL`
z Railway — viz [PROMENNE.md](PROMENNE.md)). Lokální data zůstanou v `local/.data/`,
dokud je nesmažete.

## Když něco nejde

| Hláška | Co s tím |
| --- | --- |
| `Už běží` | jiné okno ho drží — `node local/stack.mjs stop` |
| `Postgres se nespustil (port 55432 obsazený?)` | jiný program na portu → [Jiné porty](#jiné-porty); detaily v `local/.data/postgres.log` |
| `Chybí balíčky` | `cd local && npm install` |
| fotky v obchodě se neukazují | po změně `NEXT_PUBLIC_MEDIA_HOST` restartovat `pnpm dev` ve storefrontu (Next čte povolené domény fotek při startu) |
| `SignatureDoesNotMatch` / `InvalidAccessKeyId` | klíče v `.env` neodpovídají — `node local/stack.mjs env --write --force` |
| přihlášení do Studia nejde | `CMS_ADMIN_EMAIL` a `CMS_ADMIN_PASSWORD` ve `storefront/.env.local`; tabulky přes `studio-db` |
| v pokladně chybí platba kartou | ComGate se bez `COMGATE_MERCHANT` a `COMGATE_SECRET` nezapne; zkoušet kartou jde v sandboxu (maketa brány) |
| e-maily nechodí | bez `RESEND_API_KEY` se neposílají — e-maily zkoušet v sandboxu (zachytávač) |
