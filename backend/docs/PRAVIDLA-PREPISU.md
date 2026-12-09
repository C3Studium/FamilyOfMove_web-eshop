# Pravidla přepisu (pro každého, kdo přepisuje díl backendu do Rustu)

Cíl: Rust backend (`backend-rs/`) nahradí Medusu 2.18 (`backend/`) se **stejným API a stejnou
databází**. Díl se počítá jako hotový jen když je **ověřený proti Meduse** (stejný požadavek →
stejná odpověď, nebo test, který projde proti oběma). Váhy dílů: `backend-rs/PLAN.md`.

## Kde a jak
- Každý díl má vlastní worktree `C:\Users\ADMIN\Documents\GitHub\ValeEcom-v2-wt\<díl>` a větev
  `rs/<díl>`. Edituj a commituj jen tam. Nikdy push, nikdy merge — slučuje integrátor.
- Hlavní strom `C:\Users\ADMIN\Documents\GitHub\ValeEcom-v2` běží: lokální Postgres
  127.0.0.1:55432 (DB `eshop`), R2 :9900, Medusa dev :9000, Rust main :9300. Nezastavuj,
  nerestartuj, needituj. Na stejné DB pracují souběžně další agenti — vytvářej vlastní
  testovací data s jedinečným prefixem a po sobě je ukliď (admin API Medusy, místní admin
  `admin@localhost.test` / `local-admin-123`).
- Lokální FOM stack (55433, :9010, :9310) a repo `fom-web+eshop` nech být.
- Nikdy: repo `Lucia_Polanska_eshop-keramickazahrada`, produkce, Railway, skutečné R2/Supabase,
  skutečné e-maily, skutečná podání u České pošty, skutečné platby, iDoklad mimo test.
  Externí služby v testech mockuj (lokální mock server), nebo jen jejich sandbox, pokud je
  v `.env` výslovně testovací — a i tak raději mock.
- Žádní pod-agenti. Komentáře a dokumentace česky, ve stylu existujícího kódu.
- Commit s trailerem `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Na konci:
  `cargo build` bez nových varování, `cargo test` zeleně, všechny srovnávací sady zeleně.

## Překlad (Windows GNU, bez C překladače)
```sh
export PATH="/c/Users/ADMIN/Documents/GitHub/ValeEcom-v2/backend-rs/tools/dlltool-shim/target/release:$USERPROFILE/.cargo/bin:$PATH"
```
Žádné crates, které překládají C/asm (ring, aws-lc-rs, openssl-sys na Windows, zstd-sys,
libsqlite3-sys…). PDF/obrázky: čistý Rust, nebo vykreslení ve storefrontu (jako e-maily).

## Spuštění
`backend-rs/.env` (gitignore) ve worktree: `MEDUSA_URL=http://localhost:9000`,
`ENGINE_PORT=<tvůj port>`, a když díl zapisuje, `ENGINE_WRITE=1` (jen lokální DB).
E-maily: `STOREFRONT_INTERNAL_URL=http://127.0.0.1:<mock>` (vlastní mock), nikdy skutečné.

## Co už je (stav main) — stavěj na tom, nepiš znovu
- `config.rs` (env z backend/.env, `writes`, read-only spojení), `db::row_json` (řádek → JSON
  jako Medusa, časy v ms), `fields.rs` (parser `fields` přesně jako Medusa), `store::list_params`
  (limit/offset/order/filtry, chybové hlášky Medusy), `error.rs` (`ApiError` ve tvaru Medusy).
- `keys.rs` publishable klíč (+ prodejní kanály), `proxy.rs` (co Rust neumí → Medusa beze změny,
  `require_writes` = bez zápisu přepošli Meduse, `forward_parts`), hlavička `x-engine`.
- `auth/` — JWT/relace jako Medusa, `auth::context::authenticate` + `CUSTOMER` preset
  (`Extension<AuthContext>`, `actor_id()`), `ids.rs` (ULID s prefixy Medusy).
- `store/` — katalog (výrobky, ceny `pricing.rs` vč. ceníků, sklad `inventory.rs`, kategorie,
  kolekce), zákazníci a adresy, shop-status, recenze, historie cen.
- `email.rs` — odeslání e-mailu přes službu storefrontu (`POST /api/internal/email/send`,
  `Bearer SERVICE_PAIR_SECRET`); šablony a data stejné jako dnes v Meduse
  (`backend/src/modules/resend/templates.ts`, volání `createNotifications` v backendu).
- Srovnávací nástroje: `tools/engine-diff/diff.mjs` (katalog 602), `tools/engine-diff/corpus-extra.mjs`
  (191), `backend-rs/tools/smoke.mjs`, `backend-rs/tools/auth-check.mjs` (81). Nové díly přidají
  vlastní sadu v `backend-rs/tools/` a ta musí jít pustit proti Meduse i proti Rustu.

## Jak hledat pravdu
Medusa: `backend/node_modules/.pnpm/@medusajs+*` (routy `dist/api/**`, workflow `core-flows`,
moduly). Vlastní kód projektu: `backend/src/api/**`, `backend/src/workflows/**`,
`backend/src/subscribers/**`, `backend/src/jobs/**`, `backend/src/lib/**`, `middlewares.ts`.
Skutečné SQL Medusy jde vidět v `pg_stat_activity` (jen čtení). Medusa má chyby — když najdeš
bezpečnostní chybu, v Rustu ji neopakuj a nahlas ji; ostatní vlastnosti kopíruj přesně.

## Sdílené soubory
`main.rs`, `Cargo.toml`, `store/mod.rs`, `config.rs`, `error.rs` mění víc dílů — měň je co
nejméně a v hlášení je vyjmenuj, ať integrátor sloučí bez překvapení.
