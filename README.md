# E-Shop Template

Šablona e-shopu C3 Studio: Medusa 2.18 s vlastní administrací, Next.js 15 a vestavěné Studio
(ValeCMS). Všechny funkce hotové, vzhled obchodu je drátěný model — návrh se dělá přes něj.

```sh
# nejrychlejší vyzkoušení, bez účtů u cizích služeb
cd backend && pnpm install && cd ../storefront && pnpm install
cd ../backend/sandbox && npm install && node run-all.mjs start --storefront
# obchod http://localhost:8100/cz
```

| Dokument | O čem |
| --- | --- |
| [docs/SETUP.md](docs/SETUP.md) | **nový projekt krok za krokem** |
| [docs/LOKALNE.md](docs/LOKALNE.md) | lokální databáze a R2 pro vývoj (bez Dockeru) |
| [docs/BEZPECNOST.md](docs/BEZPECNOST.md) | soukromé doklady, uzavřené obchodní API, zapnutí |
| [docs/INTEGRACE.md](docs/INTEGRACE.md) | knihovny, služby, API, webhooky |
| [docs/PROMENNE.md](docs/PROMENNE.md) | všechny proměnné prostředí |
| [docs/RAILWAY.md](docs/RAILWAY.md) | nasazení a úspory na Railway |
| [docs/FUNKCE.md](docs/FUNKCE.md) | co všechno obchod umí |
| [docs/NAVRH.md](docs/NAVRH.md) | jak navrhovat nad drátěným modelem |
| [docs/TEXTY-K-UPRAVE.md](docs/TEXTY-K-UPRAVE.md) | texty, které zůstaly z původního oboru |
| [backend/sandbox/README.md](backend/sandbox/README.md) | lokální sandbox a testy |

## Struktura

```
backend/      Medusa — moduly, workflow, úlohy, e-maily, administrace
  sandbox/    lokální kopie všeho (Postgres, e-maily, maketa ComGate)
storefront/   Next.js — obchod, účet, pokladna, Studio na /studio
local/        lokální Postgres a R2 pro vývoj (node local/stack.mjs start)
tools/navod/  nahrávač GIF návodů k administraci
.railway/     infrastruktura jako kód
scripts/      setup.mjs — pojmenuje šablonu podle shop.config.json
```

## Kontroly

```sh
cd backend && pnpm typecheck && pnpm test:unit
cd storefront && npx tsc --noEmit && pnpm build
```
