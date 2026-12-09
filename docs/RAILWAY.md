# Nasazení na Railway a úspory

## Nasazení

1. Vyplnit `REPO` v `.railway/railway.ts` (a názvy služeb, když chcete jiné —
   `MEDUSA_INTERNAL_URL` míří na službu `backend`).
2. `npm install` v kořeni, `railway login`, `railway init`, `railway link`.
3. `railway config plan` → zkontrolovat → `railway config apply`.
4. V Railway doplnit tajné proměnné (`docs/PROMENNE.md`) a domény.
5. Backend nasadit jako první; teprve pak storefront (při sestavení si z backendu bere publishable key).
6. Po prvním spuštění backendu jednou `pnpm seed bez-ukazek` proti databázi (regiony CZ+SK,
   sklad, doprava, kategorie — bez ukázkových výrobků), nebo vše založit v administraci.
   Opakovaný seed nic nezdvojí a nezapíná ani nevypíná zkušební režim.

> **`railway.json` nepoužívat.** Nové služby ho nečtou a stávajícím ho Railway
> podle své dokumentace přestane číst 1. 1. 2027. Všechno je v `.railway/railway.ts`;
> totéž jde naklikat v nastavení služeb.

`.railway/railway.ts` je kontrolovaný jen proti typům balíku `railway` — poprvé
vždy projděte výstup `railway config plan`, než dáte `apply`.

## Co šablona šetří

Změřeno na obchodě, ze kterého šablona vznikla: z ~32 $ na ~16 $ měsíčně. Paměť byla
77 % účtu, odchozí data 17 %.

| Opatření | Kde | Proč |
| --- | --- | --- |
| Storefront jako jeden proces | `scripts/run-next-with-storefront-env.js` | bez npm a obalu ~100 MB |
| `MALLOC_ARENA_MAX=2` | obě služby | Linux vrací nepoužitou paměť |
| `MEDUSA_WORKER_MODE=shared` | backend | místo druhé služby pro worker |
| Soukromá síť | `MEDUSA_INTERNAL_URL` | data mezi službami zdarma; neodpoví-li, zůstane veřejná adresa |
| Katalog v paměti, obnova událostí | `lib/data/products.ts`, `subscribers/revalidate-storefront.ts` | žádné čtení každou minutu; změna ceny i skladu se propíše hned |
| Zmenšené fotky 31 dní, strop 400 MB | `next.config.mjs` | jeden originál se nepřepočítává dokola |
| Fotky v kvalitě 90 | `qualities`, komponenty | zhruba polovina proti 100 |
| `Cache-Control` pro `/assets`, `/fonts` | `next.config.mjs` | míň dotazů |
| Smyšlené adresy = prázdná 404 | `middleware.ts`, `[countryCode]/layout.tsx` | roboti nestahují celé stránky |
| Robot Mety na trénování ven, vyhledávací bez fotek | `lib/util/blocked-bots.ts` | náhledy odkazů, Google, Seznam, Bing a AI vyhledávače dál mohou |
| Oblíbené jen přihlášeným | `lib/data/customer.ts` | žádný dotaz za každého návštěvníka |
| Nasazuje se jen změněná část | `watchPatterns` | každé nasazení maže keš fotek |
| Fotky na R2 za Cloudflare | `modules/minio-file` | odchozí data zdarma |

## Měření

```sh
railway usage projects --project <projekt> --json
railway metrics -s Storefront --since 24h --raw --json --memory --network --cpu
railway logs -s Backend --lines 2000 | grep "\[pamet\]"
```

Obě služby píšou každých 10 minut řádek `[pamet]` (halda × mimo haldu × RSS). Orientačně:
storefront 0,25–0,5 GB, backend 0,6–0,75 GB. Strop haldy (`--max-old-space-size`)
backendu nepomůže: samotná Medusa drží ~330 MB a nižší strop by ji shodil uprostřed objednávky.

Další krok pro vytíženější web: DNS domény přes Cloudflare (proxy = keš fotek a statiky zdarma).
