# Nový e-shop krok za krokem

Od stažení šablony po první ostrou objednávku. Kroky 1–4 jdou bez jediného účtu
u cizí služby; ostatní služby se zapínají postupně a každá chybějící se jen vypne.

## 0. Co je potřeba v počítači

| Nástroj | Verze | K čemu |
| --- | --- | --- |
| Node.js | 22 nebo 24 (`>=20 <25`) | vše |
| pnpm | 10.11.1 (`corepack enable`) | instalace balíků |
| Git | — | — |
| Railway CLI | poslední | nasazení |
| Token GitHub Packages (`read:packages`) | — | privátní balík `@c3studium/valecms` |

Token uložte do `~/.npmrc`:

```
//npm.pkg.github.com/:_authToken=VAS_TOKEN
```

## 1. Kopie šablony

1. Na GitHubu **Use this template** (nebo stáhnout ZIP), nový **privátní** repozitář.
2. Vyplnit `shop.config.json` a spustit:

```sh
node scripts/setup.mjs            # nasucho
node scripts/setup.mjs --write    # zapíše název, doménu, e-mail, telefon, jméno, adresu, IČO
```

3. Nahradit `storefront/public/` (logo, favicon, `og-default.jpg`) a `backend/public/logo.svg`,
   ikonu adminu v `backend/src/lib/admin-branding.ts`.

Testy zůstávají se zástupnými hodnotami („Demo Shop“, `eshop.example`). Po přejmenování
jich pár, které kontrolují text e-mailů, selže — opravte v nich očekávanou hodnotu.

## 2. Instalace

```sh
cd backend && pnpm install
cd ../storefront && pnpm install
cd ../backend/sandbox && npm install
```

## 3. Spustit všechno lokálně (bez účtů)

Sandbox má vestavěný Postgres, zachytávač e-mailů a maketu ComGate. Nic z něj neodejde ven.

```sh
cd backend/sandbox
node run-all.mjs start --storefront
```

| Co | Adresa |
| --- | --- |
| Obchod | http://localhost:8100/cz |
| Backend | http://localhost:9100/health |
| Admin (start s `--admin`) | http://localhost:9100/app — `admin@sandbox.test` / `sandbox-admin-123` |
| Zachycené e-maily a maketa brány | http://127.0.0.1:54400/ |

```sh
node smoke-order.mjs                                              # zkušební objednávka
node smoke-order.mjs --provider=comgate --shipping=cz_address     # kartou
node run-all.mjs stop
```

## 4. Vývoj s lokální databází a R2

Pro běžnou práci: Postgres a R2 přímo v počítači, bez Dockeru a bez účtů. Data
zůstávají mezi spuštěními a fotky jdou stejnou cestou jako v produkci.
Celý postup: **[LOKALNE.md](LOKALNE.md)**. Zkráceně:

```sh
cd local && npm install && cd ..
node local/stack.mjs start                            # vlastní okno
node local/stack.mjs env --write                      # backend/.env + storefront/.env.local

cd backend
npx medusa db:migrate
pnpm seed                                             # regiony CZ+SK, doprava, ukázkové výrobky
npx medusa user -e vas@email.cz -p heslo              # účet do adminu
pnpm dev                                              # http://localhost:9000/app

cd storefront && pnpm dev                             # http://localhost:8000/cz
```

Proti jiné databázi (např. kopii z Railway): `cp backend/.env.template backend/.env`,
`cp storefront/.env.template storefront/.env.local`, vyplnit aspoň povinnou část
([PROMENNE.md](PROMENNE.md); tajemství `openssl rand -hex 32`) a dál stejně od `db:migrate`.

## 5. Studio (texty a fotky webu)

1. Založit projekt na Supabase (EU), vyplnit `NEXT_PUBLIC_SUPABASE_URL`,
   `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CMS_*`.
2. Tabulky: `storefront/migrations/migrations-postgres.sql` do Supabase SQL editoru
   a veřejný bucket `cms-media` ve Storage.
3. Naplnit výchozími texty (každý skript je bez `--write` jen nasucho):

```sh
cd storefront
node --import ./scripts/lib/ts-register.mjs scripts/seed-texts.mjs --write
node --import ./scripts/lib/ts-register.mjs scripts/seed-buttons.mjs --write
node --import ./scripts/lib/ts-register.mjs scripts/seed-faq.mjs --write --i-know-this-is-production
node --import ./scripts/lib/ts-register.mjs scripts/seed-legal.mjs --write --i-know-this-is-production
```

4. `/studio` na webu, přihlášení `CMS_ADMIN_EMAIL` / `CMS_ADMIN_PASSWORD`.
   Kontrola napojení: `scripts/verify-cms.mjs`, `scripts/audit-cms.mjs`.

Bez Studia web funguje dál — ukazuje výchozí texty z komponent.

## 6. Nasazení

`docs/RAILWAY.md` — Postgres, Redis, backend, storefront a všechny úspory paměti a dat.

## 7. Cizí služby

Pořadí, ve kterém dávají smysl. Co přesně kde vyplnit: `docs/INTEGRACE.md`.

1. Cloudflare R2 (fotky) → 2. Resend (e-maily) → 3. ComGate (platby, nejdřív `COMGATE_TEST=1`)
→ 4. iDoklad (faktury, nejdřív zkušební agenda) → 5. Česká pošta (nejdřív b2b-test)
→ 6. Mapy.com, Google, Ahrefs.

## 8. Nastavení v administraci

- **Právní údaje** — jméno, IČO, sídlo, kontakty. Samy se propíšou do podmínek, faktur, e-mailů.
- **Doprava a platba** — ceny, dobírka, zahraničí. Volby vzniknou až prvním uložením.
- **Emaily** a **Příjemci e-mailů** — texty a adresy upozornění.
- **Texty obchodu** — věty v košíku, pokladně, u výrobku.
- **Kurzy / Poukazy / Zakázky** — zapnout, nebo nechat vypnuté.

## 9. Právní dokumenty

`storefront/src/lib/legal/documents/*/2026-01-01.ts` jsou **vzor, ne právní rada**. Před spuštěním:

1. Projít s právníkem; změnit datum verze na den spuštění.
2. Doplnit údaje v administraci — co chybí, se na stránce ukáže jako `[[DOPLNIT]]`.
3. `pnpm legal:build` (storefront musí běžet) a `pnpm legal:upload` — vydá PDF a znění zamkne.

## 10. Návrh webu

`docs/NAVRH.md`. Obchod je teď drátěný model: funkce hotové, vzhled žádný.

## 11. Před spuštěním

- [ ] `grep -rn "eshop.example\|Demo Shop\|Alex Novak" backend/src storefront/src` nic nevrátí
- [ ] `docs/TEXTY-K-UPRAVE.md` projité
- [ ] zkušební objednávka kartou, převodem u pultu, dobírkou; zrušení, reklamace
- [ ] faktura v iDokladu, štítek České pošty (jen b2b-test)
- [ ] `COMGATE_TEST=0`, ostrá agenda iDokladu, notifikační URL v portálu ComGate
- [ ] `robots.txt`, `sitemap.xml`, přesměrování ze starého webu (`lib/seo/legacy-wordpress*`)
- [ ] limit útraty na Railway nastavený s rezervou — po dosažení se vypne i obchod
